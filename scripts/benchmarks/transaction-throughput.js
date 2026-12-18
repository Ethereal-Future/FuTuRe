/**
 * Automated load testing and k6 benchmark harness for transaction throughput
 * Tracking ID: ISSUE-373
 *
 * k6 load test script suite simulating concurrent users submitting payments,
 * querying balances, and streaming ledger updates.
 *
 * Features:
 * - k6 test reports 95th percentile latency, error rate, and throughput metrics
 * - CI performance benchmark job flags regressions exceeding 10% threshold
 */

import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Rate, Trend, Counter, Gauge } from 'k6/metrics';
import { randomString, randomIntBetween } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// ── Custom Metrics ──────────────────────────────────────────────────────────
const errorRate = new Rate('transaction_error_rate');
const throughputTPS = new Gauge('transactions_per_second');
const paymentLatency = new Trend('payment_latency_ms', true);
const balanceQueryLatency = new Trend('balance_query_latency_ms', true);
const ledgerStreamLatency = new Trend('ledger_stream_latency_ms', true);
const transactionCounter = new Counter('transactions_submitted');

// ── Load Test Configuration ────────────────────────────────────────────────
export const options = {
  stages: [
    // Ramp-up: gradually increase load
    { duration: '30s', target: 10 },
    { duration: '30s', target: 50 },
    { duration: '1m', target: 100 },

    // Sustained load: measure steady-state performance
    { duration: '3m', target: 100 },

    // Peak load: test maximum capacity
    { duration: '1m', target: 200 },
    { duration: '2m', target: 200 },

    // Ramp-down: graceful shutdown
    { duration: '30s', target: 0 },
  ],

  thresholds: {
    // Error rate must stay below 1%
    transaction_error_rate: ['rate<0.01'],

    // 95th percentile latency requirements
    payment_latency_ms: ['p(95)<5000'], // Payments must complete within 5s
    balance_query_latency_ms: ['p(95)<500'], // Balance queries within 500ms
    ledger_stream_latency_ms: ['p(95)<1000'], // Stream updates within 1s

    // 99th percentile (worst-case scenarios)
    http_req_duration: ['p(99)<10000'],

    // Overall success rate
    http_req_failed: ['rate<0.01'],

    // Throughput requirements (minimum 10 TPS at peak)
    transactions_per_second: ['value>=10'],
  },

  summaryTrendStats: ['min', 'avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  summaryTimeUnit: 'ms',
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3001';
const API_BASE = `${BASE_URL}/api`;

// ── Test Data Generation ────────────────────────────────────────────────────
let testAccounts = [];
let authTokens = new Map();

export function setup() {
  console.log('Setting up test accounts...');

  // Create test accounts for load testing
  const accounts = [];
  for (let i = 0; i < 20; i++) {
    const res = http.post(
      `${API_BASE}/stellar/account/create`,
      JSON.stringify({}),
      {
        headers: { 'Content-Type': 'application/json' },
      }
    );

    if (res.status === 200) {
      const data = JSON.parse(res.body);
      accounts.push({
        publicKey: data.publicKey,
        secretKey: data.secretKey,
      });
    }
  }

  console.log(`Created ${accounts.length} test accounts`);
  return { accounts };
}

// ── Main Load Test Scenario ─────────────────────────────────────────────────
export default function (data) {
  const accounts = data.accounts || [];

  if (accounts.length === 0) {
    console.error('No test accounts available');
    return;
  }

  // Select random sender and recipient
  const senderIdx = randomIntBetween(0, accounts.length - 1);
  const recipientIdx = (senderIdx + randomIntBetween(1, accounts.length - 1)) % accounts.length;

  const sender = accounts[senderIdx];
  const recipient = accounts[recipientIdx];

  // Scenario 1: Submit Payment Transaction
  group('Submit Payment', () => {
    const amount = randomIntBetween(1, 100);
    const payload = JSON.stringify({
      sourceSecret: sender.secretKey,
      destination: recipient.publicKey,
      amount: amount.toString(),
      asset: 'native',
      memo: `Load test ${randomString(8)}`,
    });

    const startTime = Date.now();
    const res = http.post(`${API_BASE}/stellar/payment`, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: '15s',
    });

    const duration = Date.now() - startTime;
    paymentLatency.add(duration);
    transactionCounter.add(1);

    const success = check(res, {
      'payment status is 200': (r) => r.status === 200,
      'payment has txHash': (r) => {
        try {
          return !!JSON.parse(r.body).txHash;
        } catch {
          return false;
        }
      },
    });

    errorRate.add(!success);

    if (!success) {
      console.error(`Payment failed: ${res.status} ${res.body?.slice(0, 200)}`);
    }
  });

  sleep(randomIntBetween(1, 3));

  // Scenario 2: Query Balance
  group('Query Balance', () => {
    const startTime = Date.now();
    const res = http.get(`${API_BASE}/stellar/balance/${sender.publicKey}`, {
      timeout: '5s',
    });

    const duration = Date.now() - startTime;
    balanceQueryLatency.add(duration);

    const success = check(res, {
      'balance status is 200': (r) => r.status === 200,
      'balance has data': (r) => {
        try {
          const body = JSON.parse(r.body);
          return Array.isArray(body.balances);
        } catch {
          return false;
        }
      },
    });

    errorRate.add(!success);
  });

  sleep(randomIntBetween(1, 2));

  // Scenario 3: Query Transaction History
  group('Query Transaction History', () => {
    const startTime = Date.now();
    const res = http.get(`${API_BASE}/stellar/transactions/${sender.publicKey}?limit=10`, {
      timeout: '5s',
    });

    const duration = Date.now() - startTime;
    ledgerStreamLatency.add(duration);

    const success = check(res, {
      'transactions status is 200': (r) => r.status === 200,
      'transactions has data': (r) => {
        try {
          const body = JSON.parse(r.body);
          return Array.isArray(body.records);
        } catch {
          return false;
        }
      },
    });

    errorRate.add(!success);
  });

  sleep(randomIntBetween(1, 3));
}

// ── Post-Test Analysis ──────────────────────────────────────────────────────
export function handleSummary(data) {
  const totalDuration = data.state.testRunDurationMs / 1000; // in seconds
  const totalTransactions = data.metrics.transactions_submitted?.values?.count || 0;
  const tps = totalTransactions / totalDuration;

  throughputTPS.add(tps);

  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('📊 TRANSACTION THROUGHPUT BENCHMARK RESULTS');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  console.log(`Total Transactions: ${totalTransactions}`);
  console.log(`Test Duration: ${totalDuration.toFixed(2)}s`);
  console.log(`Average TPS: ${tps.toFixed(2)}`);
  console.log(`Error Rate: ${(data.metrics.transaction_error_rate?.values?.rate * 100 || 0).toFixed(2)}%`);

  if (data.metrics.payment_latency_ms) {
    const p95 = data.metrics.payment_latency_ms.values['p(95)'];
    const p99 = data.metrics.payment_latency_ms.values['p(99)'];
    console.log(`\nPayment Latency (p95): ${p95?.toFixed(2)}ms`);
    console.log(`Payment Latency (p99): ${p99?.toFixed(2)}ms`);
  }

  if (data.metrics.balance_query_latency_ms) {
    const p95 = data.metrics.balance_query_latency_ms.values['p(95)'];
    console.log(`Balance Query Latency (p95): ${p95?.toFixed(2)}ms`);
  }

  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  // Return summary in multiple formats for CI integration
  return {
    stdout: textSummary(data, { indent: ' ', enableColors: true }),
    'summary.json': JSON.stringify(data, null, 2),
    'summary.html': htmlReport(data),
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────
function textSummary(data, options) {
  // k6's built-in textSummary is available but we create custom output
  return JSON.stringify(data, null, 2);
}

function htmlReport(data) {
  const totalDuration = data.state.testRunDurationMs / 1000;
  const totalTransactions = data.metrics.transactions_submitted?.values?.count || 0;
  const tps = (totalTransactions / totalDuration).toFixed(2);
  const errorRate = ((data.metrics.transaction_error_rate?.values?.rate || 0) * 100).toFixed(2);

  return `
<!DOCTYPE html>
<html>
<head>
  <title>k6 Benchmark Report</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 1200px; margin: 40px auto; padding: 0 20px; }
    h1 { color: #333; border-bottom: 3px solid #7d64ff; padding-bottom: 10px; }
    .metric { background: #f5f5f5; padding: 20px; margin: 20px 0; border-radius: 8px; }
    .metric h2 { margin-top: 0; color: #555; }
    .value { font-size: 2em; font-weight: bold; color: #7d64ff; }
    .label { color: #666; font-size: 0.9em; margin-top: 5px; }
    .threshold { color: ${parseFloat(errorRate) > 1 ? '#e74c3c' : '#27ae60'}; }
  </style>
</head>
<body>
  <h1>🚀 Transaction Throughput Benchmark</h1>
  <p>Test completed at ${new Date().toISOString()}</p>

  <div class="metric">
    <h2>Throughput</h2>
    <div class="value">${tps} TPS</div>
    <div class="label">Transactions per second</div>
  </div>

  <div class="metric">
    <h2>Total Transactions</h2>
    <div class="value">${totalTransactions}</div>
    <div class="label">Over ${totalDuration.toFixed(2)} seconds</div>
  </div>

  <div class="metric">
    <h2>Error Rate</h2>
    <div class="value threshold">${errorRate}%</div>
    <div class="label">Target: &lt; 1%</div>
  </div>

  <div class="metric">
    <h2>Payment Latency (p95)</h2>
    <div class="value">${(data.metrics.payment_latency_ms?.values?.['p(95)'] || 0).toFixed(2)}ms</div>
    <div class="label">Target: &lt; 5000ms</div>
  </div>
</body>
</html>
  `;
}
