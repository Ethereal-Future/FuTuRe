#![cfg(test)]

use super::{
    stream_payment, Error, PredictionMarket, PredictionMarketClient, MAX_BATCH_REDEEM_SIZE,
};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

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

// ── Stream payment overflow safety (#1715) ───────────────────────────────────

#[test]
fn test_stream_withdrawal_calculation_max_duration_does_not_panic() {
    let env = Env::default();
    let rate_per_second = u128::MAX;
    let elapsed_seconds = u64::MAX as u128;
    let remaining_balance = 1_000_000u128;

    let unlocked = stream_payment::calculate_unlocked_amount(
        &env,
        rate_per_second,
        elapsed_seconds,
        remaining_balance,
    );

    // Overflowing product must clamp to the remaining stream balance.
    assert_eq!(unlocked, remaining_balance);
}

#[test]
fn test_stream_withdrawal_calculation_high_rate_clamps_to_remaining() {
    let env = Env::default();
    let rate_per_second = u128::MAX / 2;
    let elapsed_seconds = 4u128;
    let remaining_balance = 500u128;

    let unlocked = stream_payment::calculate_unlocked_amount(
        &env,
        rate_per_second,
        elapsed_seconds,
        remaining_balance,
    );

    assert_eq!(unlocked, remaining_balance);
}

#[test]
fn test_stream_withdrawal_calculation_normal_case() {
    let env = Env::default();
    let unlocked = stream_payment::calculate_unlocked_amount(&env, 10u128, 5u128, 1_000u128);
    assert_eq!(unlocked, 50u128);
}

// ── Cancel stream refunds unspent tokens (#1716) ─────────────────────────────

#[test]
fn test_cancel_stream_refunds_unspent_tokens_to_sender() {
    let (env, client) = setup();
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);

    let rate_per_second = 10u128;
    let duration = 100u64;
    let total = rate_per_second * duration as u128;

    let stream_id = client.create_stream(&sender, &recipient, &rate_per_second, &duration);

    // Cancel immediately: nothing has vested, so the full amount is unspent.
    client.cancel_stream(&stream_id);

    let sender_balance = client.get_token_balance(&sender);
    assert_eq!(sender_balance, total);

    // Contract token balance must match the aggregate of remaining active streams.
    let active_total = client.get_active_stream_total();
    assert_eq!(client.get_token_balance(&client.address), active_total);
}
