#![cfg(test)]

use super::{
    stream_payment, Error, PredictionMarket, PredictionMarketClient, MAX_BATCH_REDEEM_SIZE,
    Error, PredictionMarket, PredictionMarketClient, MAX_BATCH_REDEEM_SIZE,
};
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

// ── Multisig governance (#1742) ──────────────────────────────────────────────

fn multisig_setup(
    env: &Env,
    signers: &[Address],
    threshold: u32,
    timelock: u64,
) -> (Address, multisig_governance::MultisigGovernanceClient<'static>) {
    let contract_id = env.register_contract(None, multisig_governance::MultisigGovernance);
    let client = multisig_governance::MultisigGovernanceClient::new(env, &contract_id);
    let admin = Address::generate(env);
    let mut signer_vec = Vec::new(env);
    for signer in signers {
        signer_vec.push_back(signer.clone());
    }
    client.init(&admin, &signer_vec, &threshold, &timelock);
    (contract_id, client)
}

#[test]
fn test_multisig_proposal_approved_at_threshold() {
    let env = Env::default();
    env.mock_all_auths();
    let signers = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let (_, client) = multisig_setup(&env, &signers, 2, 0);
    let recipient = Address::generate(&env);

    let proposal_id = client.propose(&signers[0], &recipient, &1_000i128);
    client.approve(&signers[0], &proposal_id);
    assert!(!client.is_approved(&proposal_id));

    client.approve(&signers[1], &proposal_id);
    assert!(client.is_approved(&proposal_id));
}

#[test]
fn test_multisig_proposal_rejected_below_threshold() {
    let env = Env::default();
    env.mock_all_auths();
    let signers = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let (_, client) = multisig_setup(&env, &signers, 2, 0);
    let recipient = Address::generate(&env);

    let proposal_id = client.propose(&signers[0], &recipient, &1_000i128);
    client.approve(&signers[0], &proposal_id);

    let err = client.try_execute(&signers[0], &proposal_id).unwrap_err().unwrap();
    assert_eq!(err, Error::Unauthorized);
}

#[test]
fn test_multisig_duplicate_approval_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let signers = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let (_, client) = multisig_setup(&env, &signers, 2, 0);
    let recipient = Address::generate(&env);

    let proposal_id = client.propose(&signers[0], &recipient, &1_000i128);
    client.approve(&signers[0], &proposal_id);

    let err = client.try_approve(&signers[0], &proposal_id).unwrap_err().unwrap();
    assert_eq!(err, Error::AlreadyApproved);
    assert!(!client.is_approved(&proposal_id));
}

#[test]
fn test_multisig_execution_rejected_before_timelock_elapses() {
    let env = Env::default();
    env.mock_all_auths();
    let signers = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let timelock = DAY;
    let (_, client) = multisig_setup(&env, &signers, 2, timelock);
    let recipient = Address::generate(&env);
    let start = 1_000_000u64;
    advance_ledger(&env, start, 0);

    let proposal_id = client.propose(&signers[0], &recipient, &1_000i128);
    client.approve(&signers[0], &proposal_id);
    client.approve(&signers[1], &proposal_id);

    advance_ledger(&env, start, timelock - 1);
    let err = client.try_execute(&signers[0], &proposal_id).unwrap_err().unwrap();
    assert_eq!(err, Error::TimelockNotElapsed);
}

#[test]
fn test_multisig_execution_succeeds_after_timelock_elapses() {
    let env = Env::default();
    env.mock_all_auths();
    let signers = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let timelock = DAY;
    let (_, client) = multisig_setup(&env, &signers, 2, timelock);
    let recipient = Address::generate(&env);
    let start = 1_000_000u64;
    advance_ledger(&env, start, 0);

    let proposal_id = client.propose(&signers[0], &recipient, &1_000i128);
    client.approve(&signers[0], &proposal_id);
    client.approve(&signers[1], &proposal_id);

    advance_ledger(&env, start, timelock);
    client.execute(&signers[0], &proposal_id);
    assert!(client.is_executed(&proposal_id));
}

#[test]
fn test_multisig_rejected_while_paused() {
    let env = Env::default();
    env.mock_all_auths();
    let signers = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let (_, client) = multisig_setup(&env, &signers, 2, 0);
    let recipient = Address::generate(&env);

    let proposal_id = client.propose(&signers[0], &recipient, &1_000i128);
    client.approve(&signers[0], &proposal_id);
    client.approve(&signers[1], &proposal_id);

    client.pause(&signers[0]);
    let err = client.try_execute(&signers[0], &proposal_id).unwrap_err().unwrap();
    assert_eq!(err, Error::ContractPaused);
}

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
