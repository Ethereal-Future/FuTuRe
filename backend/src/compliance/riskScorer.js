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
    let score = 0;
    const factors = [];
    const addFactor = (name, weight, detail) => {
      if (!weight) return;
      score += weight;
      factors.push({ name, weight, detail });
    };

    // AML rule contributions
    for (const alert of amlAlerts) {
      addFactor(alert.ruleId || 'AML_ALERT', RISK_WEIGHTS[alert.ruleId] || 10, alert.message || 'AML rule triggered');
    }

    // KYC status contribution
    const verified = await kycCollector.isVerified(tx.senderId);
    if (!verified) addFactor('UNVERIFIED_USER', 20, 'Sender KYC not verified');

    // Sanctions contribution
    const record = await kycCollector.getKYCRecord(tx.senderId);
    if (record) {
      const sanctioned = await sanctionsChecker.check(record.fullName, record.nationality);
      if (sanctioned.hit) addFactor('SANCTIONS_HIT', 50, 'Sender matched sanctions list');
    }

    // (a) Transaction velocity in the 24h window
    const velocity = await this._evaluateVelocity(tx);
    for (const f of velocity) addFactor(f.name, f.weight, f.detail);

    // (b) Geographic anomaly rules
    const geo = await this._evaluateGeography(tx, record);
    for (const f of geo) addFactor(f.name, f.weight, f.detail);

    // (c) 2-hop counterparty graph exposure to high-risk addresses
    const graph = await this._evaluateCounterpartyGraph(tx);
    for (const f of graph) addFactor(f.name, f.weight, f.detail);

    score = Math.min(Math.max(score, 0), 100);
    const level = RISK_LEVELS.find(l => score <= l.max)?.label || 'CRITICAL';

    return { score, level, factors };
  }

  async _evaluateVelocity(tx) {
    const factors = [];
    const txStore = await loadOptional('../models/transactionStore.js');
    const now = Date.now();
    const windowStart = now - THRESHOLDS.VELOCITY_WINDOW_MS;

    let recent = [];
    if (txStore && typeof txStore.findRecentBySender === 'function') {
      recent = await txStore.findRecentBySender(tx.senderId, windowStart);
    } else if (txStore && typeof txStore.findBySender === 'function') {
      recent = (await txStore.findBySender(tx.senderId)) || [];
    }
    recent = (recent || []).filter(t => {
      const ts = new Date(t.timestamp || t.createdAt || 0).getTime();
      return ts >= windowStart;
    });

    const count = recent.length + 1;
    const totalAmount = recent.reduce((sum, t) => sum + Number(t.amount || 0), 0) + Number(tx.amount || 0);

    if (count > THRESHOLDS.RAPID_TX_COUNT) {
      factors.push({
        name: 'VELOCITY',
        weight: RISK_WEIGHTS.VELOCITY,
        detail: `${count} transactions in 24h window (limit ${THRESHOLDS.RAPID_TX_COUNT})`,
      });
    }
    if (totalAmount > THRESHOLDS.VELOCITY_LIMIT) {
      factors.push({
        name: 'VELOCITY_AMOUNT',
        weight: RISK_WEIGHTS.VELOCITY,
        detail: `24h total amount ${totalAmount} exceeds limit ${THRESHOLDS.VELOCITY_LIMIT}`,
      });
    }
    return factors;
  }

  async _evaluateGeography(tx, senderRecord) {
    const factors = [];
    const senderCountry = (senderRecord?.nationality || senderRecord?.country || '').toUpperCase();
    const counterpartyCountry = (tx.counterpartyCountry || tx.recipientCountry || tx.country || '').toUpperCase();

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

    const start = tx.recipientId || tx.counterpartyAddress || tx.senderId;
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
    const record = await kycCollector.getKYCRecord(userId);
    if (!record) return { score: 50, level: 'MEDIUM', reason: 'No KYC on file' };

    let score = 0;

    if (record.status !== 'APPROVED') score += 30;

    const sanctioned = await sanctionsChecker.check(record.fullName, record.nationality);
    if (sanctioned.hit) score += 50;
    const level = RISK_LEVELS.find(l => score <= l.max)?.label || 'CRITICAL';

    return { score, level };
  }
}

export default new RiskScorer();
