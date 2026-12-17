#![cfg(test)]

use super::{
    Error, PredictionMarket, PredictionMarketClient, MAX_BATCH_REDEEM_SIZE,
};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

const HOUR: u64 = 60 * 60;
const DAY: u64 = 24 * HOUR;
const THIRTY_DAYS: u64 = 30 * DAY;

fn setup() -> (Env, PredictionMarketClient<'static>) {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register_contract(None, PredictionMarket);
    let client = PredictionMarketClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    client.init(&admin, &treasury);
    (env, client)
}

/// Advance the mock ledger timestamp to `start + offset`.
fn advance_ledger(env: &Env, start: u64, offset: u64) {
    env.ledger().set_timestamp(start + offset);
}

fn market_ids(env: &Env, len: u32) -> Vec<u32> {
    let mut ids = Vec::new(env);
    for id in 0..len {
        ids.push_back(id);
    }
    ids
}

// ── Batch redeem size bound (#1261) ──────────────────────────────────────────

#[test]
fn test_batch_redeem_rejects_oversized_batch() {
    let (env, client) = setup();
    let redeemer = Address::generate(&env);
    let ids = market_ids(&env, MAX_BATCH_REDEEM_SIZE + 1);

    let err = client
        .try_batch_redeem(&redeemer, &ids)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, Error::InvalidAmount);
}

#[test]
fn test_batch_redeem_accepts_batch_at_limit() {
    let (env, client) = setup();
    let redeemer = Address::generate(&env);
    let ids = market_ids(&env, MAX_BATCH_REDEEM_SIZE);

    // None of these markets exist, so every entry is reported as a per-market
    // failure — but the batch itself must not be rejected by the size guard.
    let result = client.batch_redeem(&redeemer, &ids);
    assert_eq!(result.successes.len(), 0);
    assert_eq!(result.failures.len(), MAX_BATCH_REDEEM_SIZE);
    assert_eq!(result.failures.get(0).unwrap().error, Error::MarketNotFound);
}

// ── Stream payment vesting progression (#1717) ───────────────────────────────

#[test]
fn test_stream_vesting_progresses_with_ledger_timestamp() {
    let (env, client) = setup();
    let recipient = Address::generate(&env);
    let start = 1_000_000u64;
    advance_ledger(&env, start, 0);

    // 30-day stream paying 30_000 tokens total => 1_000 tokens per day.
    let total: i128 = 30_000;
    let duration: u64 = THIRTY_DAYS;
    let stream_id = client.create_stream(&recipient, &total, &duration);

    // Ticking before the first interval elapses must fail.
    let err = client.try_tick_stream(&stream_id).unwrap_err().unwrap();
    assert_eq!(err, Error::InvalidAmount);

    // 1 hour: 30_000 * 3_600 / 2_592_000 = 41 (integer division).
    advance_ledger(&env, start, HOUR);
    client.tick_stream(&stream_id);
    assert_eq!(client.stream_balance(&stream_id), 41);

    // 1 day: 30_000 * 86_400 / 2_592_000 = 1_000.
    advance_ledger(&env, start, DAY);
    client.tick_stream(&stream_id);
    assert_eq!(client.stream_balance(&stream_id), 1_000);

    // 30 days: fully vested => 30_000.
    advance_ledger(&env, start, THIRTY_DAYS);
    client.tick_stream(&stream_id);
    assert_eq!(client.stream_balance(&stream_id), total);
}

#[test]
fn test_stream_vesting_payouts_are_proportional() {
    let (env, client) = setup();
    let recipient = Address::generate(&env);
    let start = 5_000_000u64;
    advance_ledger(&env, start, 0);

    let total: i128 = 24_000;
    let duration: u64 = DAY;
    let stream_id = client.create_stream(&recipient, &total, &duration);

    // 1 hour of a 1-day stream => 24_000 / 24 = 1_000.
    advance_ledger(&env, start, HOUR);
    client.tick_stream(&stream_id);
    assert_eq!(client.stream_balance(&stream_id), 1_000);

    // 12 hours => 12_000.
    advance_ledger(&env, start, 12 * HOUR);
    client.tick_stream(&stream_id);
    assert_eq!(client.stream_balance(&stream_id), 12_000);

    // 1 day => fully vested.
    advance_ledger(&env, start, DAY);
    client.tick_stream(&stream_id);
    assert_eq!(client.stream_balance(&stream_id), total);
}
