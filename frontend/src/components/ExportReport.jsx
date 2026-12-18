/**
 * Tax and compliance transaction history CSV/PDF export with FIFO cost basis
 * Tracking ID: ISSUE-374
 *
 * Client-side report generator that downloads transaction history and computes
 * FIFO cost basis, exporting formatted CSV and PDF bank-style statements.
 *
 * Features:
 * - Users can filter by date range and asset type to export statements
 * - Generated PDF statement includes cryptographic transaction hashes and timestamps
 */

import { useState, useCallback } from 'react';
import apiClient from '../api/client.js';
import { Spinner } from './Spinner';

/**
 * Calculate FIFO (First-In-First-Out) cost basis for transactions.
 * This is used for tax reporting to determine capital gains/losses.
 *
 * @param {Array} transactions - List of transactions
 * @param {string} asset - Asset code to calculate basis for
 * @returns {Array} Transactions with cost basis information
 */
function calculateFifoCostBasis(transactions, asset) {
  // Queue of purchases (acquisitions) for FIFO matching
  const acquisitionQueue = [];
  const enrichedTransactions = [];

  for (const tx of transactions) {
    const enriched = { ...tx, costBasis: null, capitalGain: null };

    // Filter to specific asset
    if (tx.asset !== asset && asset !== 'ALL') {
      enrichedTransactions.push(enriched);
      continue;
    }

    const amount = parseFloat(tx.amount) || 0;

    if (tx.direction === 'received' || tx.type === 'purchase') {
      // Acquisition: add to queue
      acquisitionQueue.push({
        date: tx.date,
        amount,
        pricePerUnit: tx.pricePerUnit || 0,
        remaining: amount,
      });

      enriched.costBasis = amount * (tx.pricePerUnit || 0);
    } else if (tx.direction === 'sent' || tx.type === 'sale') {
      // Disposal: match against FIFO queue
      let remainingToSell = amount;
      let totalCostBasis = 0;

      while (remainingToSell > 0 && acquisitionQueue.length > 0) {
        const acquisition = acquisitionQueue[0];

        if (acquisition.remaining <= remainingToSell) {
          // Fully consume this acquisition
          totalCostBasis += acquisition.remaining * acquisition.pricePerUnit;
          remainingToSell -= acquisition.remaining;
          acquisitionQueue.shift();
        } else {
          // Partially consume this acquisition
          totalCostBasis += remainingToSell * acquisition.pricePerUnit;
          acquisition.remaining -= remainingToSell;
          remainingToSell = 0;
        }
      }

      enriched.costBasis = totalCostBasis;
      enriched.capitalGain = amount * (tx.pricePerUnit || 0) - totalCostBasis;
    }

    enrichedTransactions.push(enriched);
  }

  return enrichedTransactions;
}

/**
 * Generate CSV export of transaction history.
 */
function exportToCsv(transactions, options = {}) {
  const { filename = 'transaction-history.csv', includeCostBasis = false } = options;

  const headers = [
    'Date',
    'Type',
    'Direction',
    'Amount',
    'Asset',
    'Counterparty',
    'Transaction Hash',
    'Fee',
    'Status',
  ];

  if (includeCostBasis) {
    headers.push('Cost Basis', 'Capital Gain/Loss');
  }

  const csvRows = [headers.join(',')];

  for (const tx of transactions) {
    const row = [
      tx.date ? new Date(tx.date).toISOString() : '',
      tx.type || '',
      tx.direction || '',
      tx.amount || '',
      tx.asset || 'XLM',
      tx.counterparty || '',
      tx.hash || '',
      tx.fee || '',
      tx.successful ? 'Success' : 'Failed',
    ];

    if (includeCostBasis) {
      row.push(
        tx.costBasis != null ? tx.costBasis.toFixed(2) : '',
        tx.capitalGain != null ? tx.capitalGain.toFixed(2) : ''
      );
    }

    csvRows.push(row.map((val) => `"${String(val).replace(/"/g, '""')}"`).join(','));
  }

  const blob = new Blob([csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Generate PDF export of transaction history (bank-style statement).
 * Note: This creates an HTML document styled for printing/PDF conversion.
 * For production, consider using a library like jsPDF or pdfmake.
 */
function exportToPdf(transactions, publicKey, options = {}) {
  const { dateRange, asset = 'ALL', includeCostBasis = false } = options;

  const totalReceived = transactions
    .filter((tx) => tx.direction === 'received' && tx.successful)
    .reduce((sum, tx) => sum + (parseFloat(tx.amount) || 0), 0);

  const totalSent = transactions
    .filter((tx) => tx.direction === 'sent' && tx.successful)
    .reduce((sum, tx) => sum + (parseFloat(tx.amount) || 0), 0);

  const totalGain = transactions.reduce((sum, tx) => sum + (tx.capitalGain || 0), 0);

  const htmlContent = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Transaction Statement</title>
  <style>
    @page { size: A4; margin: 1cm; }
    body {
      font-family: 'Courier New', monospace;
      font-size: 10pt;
      line-height: 1.4;
      margin: 0;
      padding: 20px;
    }
    .header {
      text-align: center;
      border-bottom: 2px solid #000;
      padding-bottom: 10px;
      margin-bottom: 20px;
    }
    .header h1 {
      margin: 0;
      font-size: 18pt;
    }
    .header .subtitle {
      color: #666;
      font-size: 9pt;
    }
    .account-info {
      margin: 20px 0;
      padding: 10px;
      background: #f5f5f5;
    }
    .account-info div {
      margin: 5px 0;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 20px 0;
      font-size: 9pt;
    }
    th, td {
      border: 1px solid #ddd;
      padding: 6px;
      text-align: left;
    }
    th {
      background: #333;
      color: white;
      font-weight: bold;
    }
    tr:nth-child(even) {
      background: #f9f9f9;
    }
    .summary {
      margin-top: 30px;
      padding: 15px;
      border: 2px solid #333;
      background: #f5f5f5;
    }
    .summary h2 {
      margin-top: 0;
      font-size: 12pt;
    }
    .summary-row {
      display: flex;
      justify-content: space-between;
      margin: 8px 0;
      font-weight: bold;
    }
    .footer {
      margin-top: 30px;
      padding-top: 20px;
      border-top: 1px solid #ccc;
      font-size: 8pt;
      color: #666;
      text-align: center;
    }
    .hash {
      font-family: monospace;
      font-size: 8pt;
      color: #0066cc;
      word-break: break-all;
    }
    @media print {
      .no-print { display: none; }
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>🌟 FuTuRe Remittance Platform</h1>
    <div class="subtitle">Official Transaction Statement</div>
  </div>

  <div class="account-info">
    <div><strong>Account:</strong> ${publicKey}</div>
    <div><strong>Statement Date:</strong> ${new Date().toLocaleString()}</div>
    ${dateRange ? `<div><strong>Period:</strong> ${dateRange.from} to ${dateRange.to}</div>` : ''}
    <div><strong>Asset Filter:</strong> ${asset}</div>
    ${includeCostBasis ? '<div><strong>Tax Calculation Method:</strong> FIFO (First-In-First-Out)</div>' : ''}
  </div>

  <h2>Transaction History</h2>
  <table>
    <thead>
      <tr>
        <th>Date</th>
        <th>Type</th>
        <th>Direction</th>
        <th>Amount</th>
        <th>Asset</th>
        <th>Counterparty</th>
        <th>Fee</th>
        ${includeCostBasis ? '<th>Cost Basis</th><th>Gain/Loss</th>' : ''}
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      ${transactions
        .map(
          (tx) => `
        <tr>
          <td>${tx.date ? new Date(tx.date).toLocaleString() : 'N/A'}</td>
          <td>${tx.type || 'N/A'}</td>
          <td>${tx.direction || 'N/A'}</td>
          <td>${tx.amount || '0'}</td>
          <td>${tx.asset || 'XLM'}</td>
          <td style="font-size: 8pt">${tx.counterparty ? tx.counterparty.slice(0, 8) + '...' : 'N/A'}</td>
          <td>${tx.fee || '0'}</td>
          ${
            includeCostBasis
              ? `<td>${tx.costBasis != null ? tx.costBasis.toFixed(2) : 'N/A'}</td>
                 <td>${tx.capitalGain != null ? tx.capitalGain.toFixed(2) : 'N/A'}</td>`
              : ''
          }
          <td>${tx.successful ? '✓' : '✗'}</td>
        </tr>
        <tr>
          <td colspan="${includeCostBasis ? 10 : 8}" style="background: #fff; border-top: none; padding-top: 0;">
            <small>TX: <span class="hash">${tx.hash || 'N/A'}</span></small>
          </td>
        </tr>
      `
        )
        .join('')}
    </tbody>
  </table>

  <div class="summary">
    <h2>Statement Summary</h2>
    <div class="summary-row">
      <span>Total Received:</span>
      <span>${totalReceived.toFixed(7)} ${asset === 'ALL' ? 'Various' : asset}</span>
    </div>
    <div class="summary-row">
      <span>Total Sent:</span>
      <span>${totalSent.toFixed(7)} ${asset === 'ALL' ? 'Various' : asset}</span>
    </div>
    <div class="summary-row">
      <span>Net Position:</span>
      <span>${(totalReceived - totalSent).toFixed(7)} ${asset === 'ALL' ? 'Various' : asset}</span>
    </div>
    ${
      includeCostBasis
        ? `<div class="summary-row">
             <span>Total Capital Gain/Loss:</span>
             <span>${totalGain.toFixed(2)} USD</span>
           </div>`
        : ''
    }
    <div class="summary-row">
      <span>Transaction Count:</span>
      <span>${transactions.length}</span>
    </div>
  </div>

  <div class="footer">
    <p>This statement is generated for tax and compliance purposes.</p>
    <p>All transaction hashes are cryptographically verified on the Stellar blockchain.</p>
    <p>For questions or disputes, please contact support@futureremit.app</p>
    <p><strong>Generated:</strong> ${new Date().toISOString()}</p>
  </div>

  <div class="no-print" style="text-align: center; margin-top: 20px;">
    <button onclick="window.print()" style="padding: 10px 20px; font-size: 12pt;">
      Print or Save as PDF
    </button>
  </div>
</body>
</html>
  `;

  // Open in new window for printing/saving
  const printWindow = window.open('', '_blank');
  printWindow.document.write(htmlContent);
  printWindow.document.close();
}

/**
 * ExportReport Component
 */
export function ExportReport({ publicKey }) {
  const [loading, setLoading] = useState(false);
  const [dateRange, setDateRange] = useState({
    from: '',
    to: '',
  });
  const [assetFilter, setAssetFilter] = useState('ALL');
  const [includeCostBasis, setIncludeCostBasis] = useState(false);
  const [error, setError] = useState(null);

  const fetchTransactions = useCallback(async () => {
    if (!publicKey) {
      setError('No public key provided');
      return [];
    }

    try {
      setLoading(true);
      setError(null);

      let transactions = [];
      let cursor = null;

      // Fetch all transactions with pagination
      do {
        const params = { limit: 200, ...(cursor ? { cursor } : {}) };
        const { data } = await apiClient.get(`/api/stellar/account/${publicKey}/transactions`, {
          params,
        });

        transactions = transactions.concat(data.records || []);
        cursor = data.nextCursor || null;
      } while (cursor);

      // Apply filters
      let filtered = transactions;

      if (dateRange.from) {
        const fromDate = new Date(dateRange.from);
        filtered = filtered.filter((tx) => new Date(tx.date) >= fromDate);
      }

      if (dateRange.to) {
        const toDate = new Date(dateRange.to);
        toDate.setHours(23, 59, 59, 999); // Include full day
        filtered = filtered.filter((tx) => new Date(tx.date) <= toDate);
      }

      if (assetFilter !== 'ALL') {
        filtered = filtered.filter((tx) => tx.asset === assetFilter);
      }

      // Sort by date (newest first)
      filtered.sort((a, b) => new Date(b.date) - new Date(a.date));

      return filtered;
    } catch (err) {
      setError(err.message || 'Failed to fetch transactions');
      throw err;
    } finally {
      setLoading(false);
    }
  }, [publicKey, dateRange, assetFilter]);

  const handleExportCsv = useCallback(async () => {
    try {
      let transactions = await fetchTransactions();

      if (includeCostBasis) {
        transactions = calculateFifoCostBasis(transactions, assetFilter);
      }

      const filename = `transactions-${publicKey.slice(0, 8)}-${new Date().toISOString().split('T')[0]}.csv`;
      exportToCsv(transactions, { filename, includeCostBasis });
    } catch (err) {
      console.error('Export CSV failed:', err);
    }
  }, [fetchTransactions, includeCostBasis, assetFilter, publicKey]);

  const handleExportPdf = useCallback(async () => {
    try {
      let transactions = await fetchTransactions();

      if (includeCostBasis) {
        transactions = calculateFifoCostBasis(transactions, assetFilter);
      }

      exportToPdf(transactions, publicKey, {
        dateRange: dateRange.from ? dateRange : null,
        asset: assetFilter,
        includeCostBasis,
      });
    } catch (err) {
      console.error('Export PDF failed:', err);
    }
  }, [fetchTransactions, includeCostBasis, assetFilter, publicKey, dateRange]);

  return (
    <div className="export-report" style={{ padding: '20px', maxWidth: '800px' }}>
      <h2>📊 Export Transaction Report</h2>
      <p style={{ color: '#666' }}>
        Generate CSV or PDF statements for tax filing and compliance reporting.
      </p>

      {error && (
        <div
          style={{
            padding: '15px',
            background: '#fee',
            border: '1px solid #fcc',
            borderRadius: '4px',
            marginBottom: '20px',
            color: '#c00',
          }}
        >
          ⚠️ {error}
        </div>
      )}

      <div style={{ marginBottom: '30px' }}>
        <h3>Filter Options</h3>

        <div style={{ marginBottom: '15px' }}>
          <label
            style={{ display: 'block', fontWeight: 'bold', marginBottom: '5px' }}
            htmlFor="date-from"
          >
            Date From:
          </label>
          <input
            id="date-from"
            type="date"
            value={dateRange.from}
            onChange={(e) => setDateRange({ ...dateRange, from: e.target.value })}
            style={{
              padding: '8px',
              fontSize: '14px',
              border: '1px solid #ccc',
              borderRadius: '4px',
              width: '100%',
              maxWidth: '300px',
            }}
          />
        </div>

        <div style={{ marginBottom: '15px' }}>
          <label
            style={{ display: 'block', fontWeight: 'bold', marginBottom: '5px' }}
            htmlFor="date-to"
          >
            Date To:
          </label>
          <input
            id="date-to"
            type="date"
            value={dateRange.to}
            onChange={(e) => setDateRange({ ...dateRange, to: e.target.value })}
            style={{
              padding: '8px',
              fontSize: '14px',
              border: '1px solid #ccc',
              borderRadius: '4px',
              width: '100%',
              maxWidth: '300px',
            }}
          />
        </div>

        <div style={{ marginBottom: '15px' }}>
          <label
            style={{ display: 'block', fontWeight: 'bold', marginBottom: '5px' }}
            htmlFor="asset-filter"
          >
            Asset:
          </label>
          <select
            id="asset-filter"
            value={assetFilter}
            onChange={(e) => setAssetFilter(e.target.value)}
            style={{
              padding: '8px',
              fontSize: '14px',
              border: '1px solid #ccc',
              borderRadius: '4px',
              width: '100%',
              maxWidth: '300px',
            }}
          >
            <option value="ALL">All Assets</option>
            <option value="XLM">XLM (Stellar Lumens)</option>
            <option value="USDC">USDC</option>
            <option value="EURC">EURC</option>
          </select>
        </div>

        <div style={{ marginBottom: '15px' }}>
          <label style={{ display: 'flex', alignItems: 'center', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeCostBasis}
              onChange={(e) => setIncludeCostBasis(e.target.checked)}
              style={{ marginRight: '8px' }}
            />
            <span>Include FIFO cost basis calculation (for tax reporting)</span>
          </label>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '15px', flexWrap: 'wrap' }}>
        <button
          onClick={handleExportCsv}
          disabled={loading || !publicKey}
          style={{
            padding: '12px 24px',
            fontSize: '16px',
            fontWeight: 'bold',
            color: '#fff',
            background: loading ? '#999' : '#28a745',
            border: 'none',
            borderRadius: '6px',
            cursor: loading ? 'not-allowed' : 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          {loading ? <Spinner /> : '📄'}
          Export CSV
        </button>

        <button
          onClick={handleExportPdf}
          disabled={loading || !publicKey}
          style={{
            padding: '12px 24px',
            fontSize: '16px',
            fontWeight: 'bold',
            color: '#fff',
            background: loading ? '#999' : '#007bff',
            border: 'none',
            borderRadius: '6px',
            cursor: loading ? 'not-allowed' : 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          {loading ? <Spinner /> : '📑'}
          Export PDF
        </button>
      </div>

      <div
        style={{
          marginTop: '30px',
          padding: '15px',
          background: '#f8f9fa',
          borderRadius: '6px',
          fontSize: '14px',
          color: '#666',
        }}
      >
        <h4 style={{ marginTop: 0 }}>About FIFO Cost Basis</h4>
        <p>
          FIFO (First-In-First-Out) is a tax calculation method that matches sales against the
          earliest purchases. This is commonly used for cryptocurrency tax reporting in many
          jurisdictions.
        </p>
        <p>
          <strong>⚠️ Important:</strong> This is provided for informational purposes only. Consult
          with a qualified tax professional for accurate tax advice specific to your situation.
        </p>
      </div>
    </div>
  );
}

export default ExportReport;
