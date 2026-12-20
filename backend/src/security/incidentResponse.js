import crypto from 'crypto';
import logger from '../config/logger.js';
import prisma from '../db/client.js';

const incidentLogger = logger.child({ component: 'incident-response' });

const SEVERITY_RANK = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4
};

const DEFAULT_DEDUPE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_QUIET_PERIOD_MS = 30 * 60 * 1000;

class IncidentResponse {
  constructor(options = {}) {
    this.responsePlaybooks = new Map();
    this.dedupeWindowMs = options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
    this.quietPeriodMs = options.quietPeriodMs ?? DEFAULT_QUIET_PERIOD_MS;
    this.notifier = options.notifier || (async (incident, reason) => {
      incidentLogger.warn('Security incident page', {
        incidentId: incident.id,
        type: incident.type,
        severity: incident.severity,
        reason
      });
    });
    this.setupDefaultPlaybooks();
  }

  /**
   * Build a stable fingerprint for a detection so repeated detections of the
   * same condition map to the same incident.
   */
  buildFingerprint(ruleId, principal) {
    const rule = ruleId || 'UNKNOWN_RULE';
    const who = principal || 'anonymous';
    return crypto
      .createHash('sha256')
      .update(`${rule}:${who}`)
      .digest('hex');
  }

  _severityRank(severity) {
    return SEVERITY_RANK[String(severity || '').toUpperCase()] || 0;
  }

  /**
   * Record a security detection. Repeated detections of the same condition
   * within the dedupe window are attached to the existing open incident as
   * updates instead of opening a new incident or paging again. A page is only
   * sent when the incident is first created or when severity increases.
   */
  async reportDetection({
    ruleId,
    principal,
    type,
    severity,
    description,
    affectedSystems = [],
    timestamp = new Date()
  }) {
    const fingerprint = this.buildFingerprint(ruleId, principal);
    const now = timestamp instanceof Date ? timestamp : new Date(timestamp);
    const windowStart = new Date(now.getTime() - this.dedupeWindowMs);

    const existing = await prisma.securityIncident.findFirst({
      where: {
        fingerprint,
        status: 'OPEN',
        lastOccurredAt: { gte: windowStart }
      },
      include: {
        actions: true,
        notes: true
      },
      orderBy: { lastOccurredAt: 'desc' }
    });

    if (!existing) {
      const incidentId = `INC-${crypto.randomBytes(16).toString('hex')}`;
      const playbook = this.responsePlaybooks.get(type);

      const created = await prisma.securityIncident.create({
        data: {
          incidentId,
          type,
          severity,
          description,
          affectedSystems,
          playbook: playbook?.actions || [],
          status: 'OPEN',
          fingerprint,
          occurrenceCount: 1,
          lastOccurredAt: now
        },
        include: {
          actions: true,
          notes: true
        }
      });

      const formatted = this._formatIncident(created);
      await this.notifier(formatted, 'created');
      return formatted;
    }

    const previousRank = this._severityRank(existing.severity);
    const newRank = this._severityRank(severity);
    const escalated = newRank > previousRank;

    const updated = await prisma.securityIncident.update({
      where: { incidentId: existing.incidentId },
      data: {
        occurrenceCount: (existing.occurrenceCount || 1) + 1,
        lastOccurredAt: now,
        updatedAt: now,
        ...(escalated ? { severity } : {})
      },
      include: {
        actions: true,
        notes: true
      }
    });

    await prisma.incidentNote.create({
      data: {
        incidentId: existing.id,
        content: `Occurrence #${updated.occurrenceCount}: ${description || type}`,
        timestamp: now
      }
    });

    const formatted = this._formatIncident(updated);
    if (escalated) {
      await this.notifier(formatted, 'escalated');
    }
    return formatted;
  }

  /**
   * Auto-resolve open incidents that have been quiet for longer than the
   * configured quiet period.
   */
  async autoResolveStaleIncidents(now = new Date()) {
    const cutoff = new Date(now.getTime() - this.quietPeriodMs);
    const stale = await prisma.securityIncident.findMany({
      where: {
        status: 'OPEN',
        lastOccurredAt: { lt: cutoff }
      }
    });

    const resolved = [];
    for (const incident of stale) {
      const updated = await prisma.securityIncident.update({
        where: { incidentId: incident.incidentId },
        data: {
          status: 'RESOLVED',
          resolvedAt: now,
          updatedAt: now
        },
        include: {
          actions: true,
          notes: true
        }
      });
      resolved.push(this._formatIncident(updated));
    }

    return resolved;
  }

  setupDefaultPlaybooks() {
    this.responsePlaybooks.set('UNAUTHORIZED_ACCESS', {
      severity: 'CRITICAL',
      actions: [
        'Block user account',
        'Revoke all active sessions',
        'Notify user',
        'Log security event',
        'Alert security team'
      ]
    });

    this.responsePlaybooks.set('DATA_BREACH', {
      severity: 'CRITICAL',
      actions: [
        'Isolate affected systems',
        'Preserve evidence',
        'Notify affected users',
        'Contact authorities',
        'Initiate forensics'
      ]
    });

    this.responsePlaybooks.set('MALWARE_DETECTED', {
      severity: 'CRITICAL',
      actions: [
        'Quarantine affected systems',
        'Scan all systems',
        'Update security definitions',
        'Review logs',
        'Restore from clean backup'
      ]
    });

    this.responsePlaybooks.set('DDoS_ATTACK', {
      severity: 'HIGH',
      actions: [
        'Enable rate limiting',
        'Activate DDoS protection',
        'Redirect traffic',
        'Monitor metrics',
        'Notify ISP'
      ]
    });
  }

  /**
   * Create a new security incident
   * Persists to database, replacing in-memory Map and JSON files (fixes #966)
   */
  async createIncident(type, severity, description, affectedSystems = []) {
    // Date.now() collides when concurrent requests arrive in the same
    // millisecond. Keep the readable prefix but use cryptographic entropy for
    // the unique database key.
    const incidentId = `INC-${crypto.randomBytes(16).toString('hex')}`;
    const playbook = this.responsePlaybooks.get(type);

    const incident = await prisma.securityIncident.create({
      data: {
        incidentId,
        type,
        severity,
        description,
        affectedSystems,
        playbook: playbook?.actions || [],
        status: 'OPEN'
      },
      include: {
        actions: true,
        notes: true
      }
    });

    return this._formatIncident(incident);
  }

  /**
   * Update an existing incident
   * Reads from and writes to database (fixes #966)
   */
  async updateIncident(incidentId, updates) {
    const incident = await prisma.securityIncident.findUnique({
      where: { incidentId },
      include: {
        actions: true,
        notes: true
      }
    });

    if (!incident) {
      throw new Error('Incident not found');
    }

    const updated = await prisma.securityIncident.update({
      where: { incidentId },
      data: {
        ...updates,
        updatedAt: new Date()
      },
      include: {
        actions: true,
        notes: true
      }
    });

    return this._formatIncident(updated);
  }

  /**
   * Mark an action as complete for an incident
   */
  async completeAction(incidentId, action) {
    const incident = await prisma.securityIncident.findUnique({
      where: { incidentId },
      include: {
        actions: true
      }
    });

    if (!incident) {
      throw new Error('Incident not found');
    }

    // Check if action already completed
    const existingAction = incident.actions.find(a => a.action === action);
    if (!existingAction) {
      await prisma.incidentAction.create({
        data: {
          incidentId: incident.id,
          action
        }
      });
    }

    // Check if all playbook actions are completed
    const completedActions = await prisma.incidentAction.findMany({
      where: { incidentId: incident.id }
    });

    const allActionsCompleted = incident.playbook.length > 0 && 
      completedActions.length === incident.playbook.length;

    if (allActionsCompleted && incident.status === 'OPEN') {
      await prisma.securityIncident.update({
        where: { incidentId },
        data: { status: 'RESOLVED' }
      });
    }

    return this.getIncident(incidentId);
  }

  /**
   * Add a note to an incident
   */
  async addNote(incidentId, content) {
    const incident = await prisma.securityIncident.findUnique({
      where: { incidentId }
    });

    if (!incident) {
      throw new Error('Incident not found');
    }

    await prisma.incidentNote.create({
      data: {
        incidentId: incident.id,
        content
      }
    });

    return this.getIncident(incidentId);
  }

  /**
   * Get a specific incident by ID
   * Reads from database (fixes #966)
   */
  async getIncident(incidentId) {
    const incident = await prisma.securityIncident.findUnique({
      where: { incidentId },
      include: {
        actions: true,
        notes: true
      }
    });

    if (!incident) {
      return null;
    }

    return this._formatIncident(incident);
  }

  /**
   * Get all open incidents
   * Reads from database (fixes #966)
   */
  async getOpenIncidents() {
    try {
      const incidents = await prisma.securityIncident.findMany({
        where: { status: 'OPEN' },
        include: {
          actions: true,
          notes: true
        },
        orderBy: { createdAt: 'desc' }
      });

      return incidents.map(incident => this._formatIncident(incident));
    } catch (error) {
      incidentLogger.error('Failed to get incidents', { error: error.message });
      return [];
    }
  }

  /**
   * Get incidents by status
   */
  async getIncidentsByStatus(status) {
    const incidents = await prisma.securityIncident.findMany({
      where: { status },
      include: {
        actions: true,
        notes: true
      },
      orderBy: { createdAt: 'desc' }
    });

    return incidents.map(incident => this._formatIncident(incident));
  }

  /**
   * Format incident for backward compatibility with previous API
   */
  _formatIncident(incident) {
    return {
      id: incident.incidentId,
      type: incident.type,
      severity: incident.severity,
      description: incident.description,
      affectedSystems: incident.affectedSystems,
      status: incident.status,
      fingerprint: incident.fingerprint,
      occurrenceCount: incident.occurrenceCount ?? 1,
      lastOccurredAt: incident.lastOccurredAt
        ? incident.lastOccurredAt.toISOString()
        : incident.createdAt.toISOString(),
      createdAt: incident.createdAt.toISOString(),
      updatedAt: incident.updatedAt.toISOString(),
      playbook: incident.playbook,
      completedActions: incident.actions?.map(a => a.action) || [],
      notes: incident.notes?.map(n => ({
        timestamp: n.timestamp.toISOString(),
        content: n.content
      })) || []
    };
  }
}

export { IncidentResponse };
export default new IncidentResponse();
