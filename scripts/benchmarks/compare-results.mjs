#!/usr/bin/env node
/**
 * CI Performance Benchmark Comparison Tool
 * Tracking ID: ISSUE-373
 *
 * Compares current benchmark results against baseline to detect regressions.
 * Flags regressions exceeding 10% threshold and fails CI build if detected.
 *
 * Usage:
 *   node scripts/benchmarks/compare-results.mjs <current.json> <baseline.json>
 */

import fs from 'fs';
import path from 'path';

const REGRESSION_THRESHOLD = 0.10; // 10%

/**
 * Load and parse a k6 summary JSON file.
 */
function loadSummary(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  return JSON.parse(content);
}

/**
 * Extract key metrics from k6 summary data.
 */
function extractMetrics(summary) {
  const metrics = {};

  // HTTP request duration
  if (summary.metrics?.http_req_duration) {
    metrics.http_req_duration_p95 = summary.metrics.http_req_duration.values['p(95)'];
    metrics.http_req_duration_p99 = summary.metrics.http_req_duration.values['p(99)'];
  }

  // Payment latency
  if (summary.metrics?.payment_latency_ms) {
    metrics.payment_latency_p95 = summary.metrics.payment_latency_ms.values['p(95)'];
    metrics.payment_latency_p99 = summary.metrics.payment_latency_ms.values['p(99)'];
  }

  // Balance query latency
  if (summary.metrics?.balance_query_latency_ms) {
    metrics.balance_query_latency_p95 = summary.metrics.balance_query_latency_ms.values['p(95)'];
  }

  // Ledger stream latency
  if (summary.metrics?.ledger_stream_latency_ms) {
    metrics.ledger_stream_latency_p95 = summary.metrics.ledger_stream_latency_ms.values['p(95)'];
  }

  // Error rate
  if (summary.metrics?.transaction_error_rate) {
    metrics.error_rate = summary.metrics.transaction_error_rate.values.rate;
  }

  // Throughput
  if (summary.metrics?.transactions_submitted && summary.state?.testRunDurationMs) {
    const totalTransactions = summary.metrics.transactions_submitted.values.count;
    const durationSeconds = summary.state.testRunDurationMs / 1000;
    metrics.throughput_tps = totalTransactions / durationSeconds;
  }

  return metrics;
}

/**
 * Compare two metric values and determine if there's a regression.
 */
function compareMetric(current, baseline, metricName) {
  const diff = current - baseline;
  const percentChange = (diff / baseline) * 100;

  // For latency metrics, increase is bad
  // For throughput, decrease is bad
  // For error rate, increase is bad
  let isRegression = false;

  if (metricName.includes('throughput')) {
    // Lower throughput is a regression
    isRegression = percentChange < -REGRESSION_THRESHOLD * 100;
  } else {
    // Higher latency or error rate is a regression
    isRegression = percentChange > REGRESSION_THRESHOLD * 100;
  }

  return {
    current,
    baseline,
    diff,
    percentChange,
    isRegression,
  };
}

/**
 * Compare current benchmark results against baseline.
 */
function compareResults(currentPath, baselinePath) {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('📊 PERFORMANCE BENCHMARK COMPARISON');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  const current = loadSummary(currentPath);
  const baseline = loadSummary(baselinePath);

  const currentMetrics = extractMetrics(current);
  const baselineMetrics = extractMetrics(baseline);

  console.log(`Current:  ${path.basename(currentPath)}`);
  console.log(`Baseline: ${path.basename(baselinePath)}\n`);

  const regressions = [];
  const improvements = [];
  const stable = [];

  // Compare each metric
  for (const metricName of Object.keys(currentMetrics)) {
    if (!(metricName in baselineMetrics)) {
      console.log(`⚠️  Metric ${metricName} not found in baseline, skipping`);
      continue;
    }

    const comparison = compareMetric(
      currentMetrics[metricName],
      baselineMetrics[metricName],
      metricName
    );

    const result = {
      metric: metricName,
      ...comparison,
    };

    if (comparison.isRegression) {
      regressions.push(result);
    } else if (Math.abs(comparison.percentChange) > 5) {
      improvements.push(result);
    } else {
      stable.push(result);
    }
  }

  // Print results
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('📈 COMPARISON RESULTS');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  if (regressions.length > 0) {
    console.log('❌ REGRESSIONS DETECTED:\n');
    for (const r of regressions) {
      console.log(`  ${r.metric}`);
      console.log(`    Baseline:  ${r.baseline.toFixed(2)}`);
      console.log(`    Current:   ${r.current.toFixed(2)}`);
      console.log(`    Change:    ${r.percentChange > 0 ? '+' : ''}${r.percentChange.toFixed(2)}%`);
      console.log(`    Status:    🚨 REGRESSION (exceeds ${REGRESSION_THRESHOLD * 100}% threshold)\n`);
    }
  }

  if (improvements.length > 0) {
    console.log('✅ IMPROVEMENTS:\n');
    for (const r of improvements) {
      console.log(`  ${r.metric}`);
      console.log(`    Baseline:  ${r.baseline.toFixed(2)}`);
      console.log(`    Current:   ${r.current.toFixed(2)}`);
      console.log(`    Change:    ${r.percentChange > 0 ? '+' : ''}${r.percentChange.toFixed(2)}%`);
      console.log(`    Status:    ✨ Improved\n`);
    }
  }

  if (stable.length > 0) {
    console.log('📊 STABLE (within ±5%):\n');
    for (const r of stable) {
      console.log(`  ${r.metric}: ${r.percentChange > 0 ? '+' : ''}${r.percentChange.toFixed(2)}%`);
    }
    console.log('');
  }

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  if (regressions.length > 0) {
    console.log(`❌ FAIL: ${regressions.length} regression(s) detected\n`);
    process.exit(1);
  } else {
    console.log('✅ PASS: No significant performance regressions detected\n');
    process.exit(0);
  }
}

// ── CLI Entry Point ─────────────────────────────────────────────────────────
if (process.argv.length < 4) {
  console.error('Usage: node compare-results.mjs <current.json> <baseline.json>');
  process.exit(1);
}

const [, , currentPath, baselinePath] = process.argv;

try {
  compareResults(currentPath, baselinePath);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
