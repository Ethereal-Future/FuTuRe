import kycCollector from './kycCollector.js';
import sanctionsChecker from './sanctionsChecker.js';

// Risk scoring: produces a 0–100 score (higher = riskier).
const RISK_WEIGHTS = {
  LARGE_TX: 30,
  STRUCTURING: 40,
  VELOCITY: 30,
  NEAR_THRESHOLD: 25,
  UNVERIFIED_USER: 25,
  HIGH_RISK_JURISDICTION: 35,
  GEO_MISMATCH: 20,
  GRAPH_1HOP: 30,
  GRAPH_2HOP: 15,
};

const THRESHOLDS = {
  VELOCITY_LIMIT: 10000,
  RAPID_TX_COUNT: 5,
  VELOCITY_WINDOW_MS: 24 * 60 * 60 * 1000,
};

const HIGH_RISK_JURISDICTIONS = new Set([
  'KP', 'IR', 'SY', 'CU', 'MM', 'AF', 'YE', 'LY', 'SO', 'SS', 'SD', 'VE',
]);

const GRAPH_MAX_HOPS = 2;
const GRAPH_RECENT_TX_LIMIT = 200;

// Documented neutral defaults used when a signal is missing/invalid.
const SIGNAL_DEFAULTS = {
  amount: 0,
  timestamp: 0,
  senderId: '',
  counterpartyCountry: '',
  senderCountry: '',
};

function toFiniteNumber(value, fallback = 0) {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function clampScore(value) {
  const num = toFiniteNumber(value, 0);
  return Math.min(100, Math.max(0, num));
}

function normalizeWeights(weights) {
  const entries = Object.entries(weights || {});
  const sanitized = {};
  for (const [k, v] of entries) {
    sanitized[k] = toFiniteNumber(v, 0);
  }
  const sum = Object.values(sanitized).reduce((a, b) => a + b, 0);
  // Validate weight configuration: if weights are expressed as fractions they must sum to 1.
  // For point-based weights (legacy) we keep them as-is but still require a positive finite sum.
  if (!Number.isFinite(sum) || sum <= 0) {
    throw new Error('Invalid risk weights: sum must be a positive finite number');
  }
  const isFractional = sum > 0 && sum <= 1.000001;
  if (isFractional && Math.abs(sum - 1) > 0.000001) {
    throw new Error(`Invalid risk weights: fractional weights must sum to 1 (got ${sum})`);
  }
  return { weights: sanitized, sum, isFractional };
}

// Lazily resolved optional dependencies so the scorer can run standalone.
async function loadOptional(modulePath) {
  try {
    const mod = await import(modulePath);
    return mod.default || mod;
  } catch {
    return null;
  }
}

const RISK_LEVELS = [
  { label: 'LOW', max: 30 },
  { label: 'MEDIUM', max: 60 },
  { label: 'HIGH', max: 80 },
  { label: 'CRITICAL', max: 100 },
];

class RiskScorer {
  async scoreTransaction(tx, amlAlerts = []) {
    const safeTx = tx && typeof tx === 'object' ? tx : {};
    const { weights: safeWeights, isFractional } = normalizeWeights(RISK_WEIGHTS);
    let score = 0;
    const factors = [];
    const addFactor = (name, weight, detail, meta = {}) => {
      const safeWeight = toFiniteNumber(weight, 0);
      if (!safeWeight) return;
      const contribution = isFractional ? safeWeight * 100 : safeWeight;
      score += contribution;
      factors.push({
        name,
        weight: safeWeight,
        contribution: toFiniteNumber(contribution, 0),
        detail,
        ...meta,
      });
    };

    // AML rule contributions
    for (const alert of (Array.isArray(amlAlerts) ? amlAlerts : [])) {
      const ruleId = alert?.ruleId || 'AML_ALERT';
      const fallbackWeight = 10;
      const weight = Object.prototype.hasOwnProperty.call(safeWeights, ruleId)
        ? safeWeights[ruleId]
        : fallbackWeight;
      addFactor(ruleId, weight, alert?.message || 'AML rule triggered', { source: 'aml' });
    }

    // KYC status contribution (missing sender treated as unverified/default-risk signal)
    const senderId = safeTx.senderId ?? SIGNAL_DEFAULTS.senderId;
    let verified = false;
    try {
      verified = senderId ? await kycCollector.isVerified(senderId) : false;
    } catch {
      verified = false; // missing/errored KYC signal degrades to documented default (unverified)
    }
    if (!verified) addFactor('UNVERIFIED_USER', 20, 'Sender KYC not verified or unavailable', { source: 'kyc', defaulted: !senderId });

    // Sanctions contribution
    let record = null;
    try {
      record = senderId ? await kycCollector.getKYCRecord(senderId) : null;
    } catch {
      record = null;
    }
    if (record) {
      try {
        const sanctioned = await sanctionsChecker.check(record.fullName, record.nationality);
        if (sanctioned && sanctioned.hit) addFactor('SANCTIONS_HIT', 50, 'Sender matched sanctions list', { source: 'sanctions' });
      } catch {
        // missing sanctions signal degrades to neutral default (no hit)
      }
    }

    // (a) Transaction velocity in the 24h window
    const velocity = await this._evaluateVelocity({ ...safeTx, senderId, amount: toFiniteNumber(safeTx.amount, SIGNAL_DEFAULTS.amount) });
    for (const f of velocity) addFactor(f.name, f.weight, f.detail, { source: 'velocity' });

    // (b) Geographic anomaly rules
    const geo = await this._evaluateGeography(safeTx, record);
    for (const f of geo) addFactor(f.name, f.weight, f.detail, { source: 'geography' });

    // (c) 2-hop counterparty graph exposure to high-risk addresses
    const graph = await this._evaluateCounterpartyGraph(safeTx);
    for (const f of graph) addFactor(f.name, f.weight, f.detail, { source: 'graph' });

    score = clampScore(score);
    const level = RISK_LEVELS.find(l => score <= l.max)?.label || 'CRITICAL';

    return { score, level, factors };
  }

  async _evaluateVelocity(tx) {
    const factors = [];
    const txStore = await loadOptional('../models/transactionStore.js');
    const now = Date.now();
    const windowStart = now - THRESHOLDS.VELOCITY_WINDOW_MS;

    let recent = [];
    try {
      if (txStore && typeof txStore.findRecentBySender === 'function') {
        recent = await txStore.findRecentBySender(tx.senderId, windowStart);
      } else if (txStore && typeof txStore.findBySender === 'function') {
        recent = (await txStore.findBySender(tx.senderId)) || [];
      }
    } catch {
      recent = []; // missing velocity signal degrades to neutral default
    }
    recent = (Array.isArray(recent) ? recent : []).filter(t => {
      const ts = new Date(t?.timestamp || t?.createdAt || 0).getTime();
      return Number.isFinite(ts) && ts >= windowStart;
    });

    const count = recent.length + 1;
    const totalAmount = recent.reduce((sum, t) => sum + toFiniteNumber(t?.amount, 0), 0) + toFiniteNumber(tx?.amount, 0);

    if (count > THRESHOLDS.RAPID_TX_COUNT) {
      factors.push({
        name: 'VELOCITY',
        weight: toFiniteNumber(RISK_WEIGHTS.VELOCITY, 0),
        detail: `${count} transactions in 24h window (limit ${THRESHOLDS.RAPID_TX_COUNT})`,
      });
    }
    if (totalAmount > THRESHOLDS.VELOCITY_LIMIT) {
      factors.push({
        name: 'VELOCITY_AMOUNT',
        weight: toFiniteNumber(RISK_WEIGHTS.VELOCITY, 0),
        detail: `24h total amount ${totalAmount} exceeds limit ${THRESHOLDS.VELOCITY_LIMIT}`,
      });
    }
    return factors;
  }

  async _evaluateGeography(tx, senderRecord) {
    const factors = [];
    const safeTx = tx && typeof tx === 'object' ? tx : {};
    const senderCountry = String(senderRecord?.nationality || senderRecord?.country || SIGNAL_DEFAULTS.senderCountry).toUpperCase();
    const counterpartyCountry = String(safeTx.counterpartyCountry || safeTx.recipientCountry || safeTx.country || SIGNAL_DEFAULTS.counterpartyCountry).toUpperCase();

    if (senderCountry && HIGH_RISK_JURISDICTIONS.has(senderCountry)) {
      factors.push({
        name: 'HIGH_RISK_JURISDICTION',
        weight: RISK_WEIGHTS.HIGH_RISK_JURISDICTION,
        detail: `Sender jurisdiction ${senderCountry} is high-risk`,
      });
    }
    if (counterpartyCountry && HIGH_RISK_JURISDICTIONS.has(counterpartyCountry)) {
      factors.push({
        name: 'HIGH_RISK_JURISDICTION',
        weight: RISK_WEIGHTS.HIGH_RISK_JURISDICTION,
        detail: `Counterparty jurisdiction ${counterpartyCountry} is high-risk`,
      });
    }
    if (senderCountry && counterpartyCountry && senderCountry !== counterpartyCountry) {
      factors.push({
        name: 'GEO_MISMATCH',
        weight: RISK_WEIGHTS.GEO_MISMATCH,
        detail: `Sender (${senderCountry}) and counterparty (${counterpartyCountry}) jurisdictions differ`,
      });
    }
    return factors;
  }

  async _evaluateCounterpartyGraph(tx) {
    const factors = [];
    const safeTx = tx && typeof tx === 'object' ? tx : {};
    const txStore = await loadOptional('../models/transactionStore.js');
    const blocklist = await loadOptional('./blocklist.js');

    const isHighRiskAddress = async (address) => {
      if (!address) return false;
      if (blocklist && typeof blocklist.isBlocked === 'function') {
        if (await blocklist.isBlocked(address)) return true;
      }
      if (blocklist && typeof blocklist.check === 'function') {
        const res = await blocklist.check(address);
        if (res && (res.blocked || res.hit)) return true;
      }
      const sanctioned = await sanctionsChecker.check(address);
      return Boolean(sanctioned && sanctioned.hit);
    };

    const getNeighbors = async (address) => {
      if (!txStore || typeof txStore.findRecentByAddress !== 'function') return [];
      const recent = (await txStore.findRecentByAddress(address, GRAPH_RECENT_TX_LIMIT)) || [];
      const neighbors = new Set();
      for (const t of recent) {
        if (t.senderId === address && t.recipientId) neighbors.add(t.recipientId);
        if (t.recipientId === address && t.senderId) neighbors.add(t.senderId);
      }
      return [...neighbors];
    };

    const start = safeTx.recipientId || safeTx.counterpartyAddress || safeTx.senderId;
    if (!start) return factors;

    // BFS up to GRAPH_MAX_HOPS
    let frontier = [start];
    const visited = new Set([start]);
    let hitHop = null;

    for (let hop = 1; hop <= GRAPH_MAX_HOPS && frontier.length > 0; hop++) {
      const next = [];
      for (const addr of frontier) {
        const neighbors = await getNeighbors(addr);
        for (const n of neighbors) {
          if (visited.has(n)) continue;
          visited.add(n);
          if (await isHighRiskAddress(n)) {
            hitHop = hop;
            break;
          }
          next.push(n);
        }
        if (hitHop) break;
      }
      if (hitHop) break;
      frontier = next;
    }

    if (hitHop === 1) {
      factors.push({
        name: 'GRAPH_1HOP',
        weight: RISK_WEIGHTS.GRAPH_1HOP,
        detail: 'Direct counterparty is a known high-risk address',
      });
    } else if (hitHop === 2) {
      factors.push({
        name: 'GRAPH_2HOP',
        weight: RISK_WEIGHTS.GRAPH_2HOP,
        detail: 'Counterparty within 2 hops of a known high-risk address',
      });
    }
    return factors;
  }

  async scoreUser(userId) {
    const factors = [];
    let record = null;
    try {
      record = userId ? await kycCollector.getKYCRecord(userId) : null;
    } catch {
      record = null;
    }
    if (!record) {
      return { score: 50, level: 'MEDIUM', reason: 'No KYC on file', factors: [{ name: 'MISSING_KYC', weight: 50, contribution: 50, detail: 'No KYC record on file; default medium risk' }] };
    }

    let score = 0;

    if (record.status !== 'APPROVED') {
      score += 30;
      factors.push({ name: 'UNVERIFIED_USER', weight: 30, contribution: 30, detail: 'KYC not approved' });
    }

    try {
      const sanctioned = await sanctionsChecker.check(record.fullName, record.nationality);
      if (sanctioned && sanctioned.hit) {
        score += 50;
        factors.push({ name: 'SANCTIONS_HIT', weight: 50, contribution: 50, detail: 'User matched sanctions list' });
      }
    } catch {
      // missing sanctions signal degrades to neutral default
    }
    score = clampScore(score);
    const level = RISK_LEVELS.find(l => score <= l.max)?.label || 'CRITICAL';

    return { score, level, factors };
  }
}

export default new RiskScorer();
