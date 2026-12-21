class ThreatDetector {
  constructor() {
    this.failedAttempts = new Map();
    this.requestTracker = new Map(); // ip -> [timestamps]
    this.anomalyScores = new Map(); // ip -> score
    this.suspiciousPatterns = [];
    this.blockedIPs = new Set();
    this.thresholds = {
      failedLoginAttempts: 5,
      failedLoginWindow: 15 * 60 * 1000, // 15 minutes
      rapidRequests: 100,
      rapidRequestWindow: 60 * 1000, // 1 minute
      // Impossible-travel tuning: minimum time delta (ms) used when computing
      // implied travel speed, and the distance (km) below which a location
      // change is treated as benign (e.g. same-city VPN switches).
      minTravelTimeDeltaMs: 1000,
      impossibleTravelDistanceKm: 100
    };

    // Periodically prune inactive IPs so memory stays bounded under
    // continuous unique-IP traffic. unref() keeps the timer from holding
    // the event loop open.
    this.cleanupInterval = setInterval(
      () => this.cleanupInactiveIPs(),
      10 * 60 * 1000 // 10 minutes
    );
    if (typeof this.cleanupInterval.unref === 'function') {
      this.cleanupInterval.unref();
    }
  }

  recordRequest(ipAddress) {
    const now = Date.now();

    if (!this.requestTracker.has(ipAddress)) {
      this.requestTracker.set(ipAddress, []);
    }

    const timestamps = this.requestTracker.get(ipAddress);
    timestamps.push(now);

    // Keep only timestamps inside the evaluation window.
    const recentTimestamps = timestamps.filter(
      t => now - t < this.thresholds.rapidRequestWindow
    );

    if (recentTimestamps.length === 0) {
      // No recent traffic for this IP: drop the key entirely.
      this.requestTracker.delete(ipAddress);
      this.anomalyScores.delete(ipAddress);
    } else {
      this.requestTracker.set(ipAddress, recentTimestamps);
    }

    return recentTimestamps.length;
  }

  cleanupInactiveIPs() {
    const now = Date.now();
    const window = this.thresholds.rapidRequestWindow;

    for (const [ip, timestamps] of this.requestTracker) {
      const newest = timestamps.length > 0 ? timestamps[timestamps.length - 1] : 0;
      if (newest === 0 || now - newest >= window) {
        this.requestTracker.delete(ip);
        this.anomalyScores.delete(ip);
      }
    }

    // Prune anomaly scores for IPs no longer being tracked.
    for (const ip of this.anomalyScores.keys()) {
      if (!this.requestTracker.has(ip)) {
        this.anomalyScores.delete(ip);
      }
    }
  }

  stopCleanup() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  recordFailedLogin(userId, ipAddress) {
    const key = `${userId}:${ipAddress}`;
    const now = Date.now();

    if (!this.failedAttempts.has(key)) {
      this.failedAttempts.set(key, []);
    }

    const attempts = this.failedAttempts.get(key);
    attempts.push(now);

    // Clean old attempts
    const validAttempts = attempts.filter(
      t => now - t < this.thresholds.failedLoginWindow
    );
    this.failedAttempts.set(key, validAttempts);

    if (validAttempts.length >= this.thresholds.failedLoginAttempts) {
      this.blockIP(ipAddress, 'Excessive failed login attempts');
      return { blocked: true, reason: 'Too many failed attempts' };
    }

    return { blocked: false };
  }

  /**
   * Compute the great-circle distance in km between two { lat, lng } points.
   * Returns null when either point is missing or invalid.
   */
  calculateDistanceKm(from, to) {
    if (!from || !to) return null;
    const { lat: lat1, lng: lng1 } = from;
    const { lat: lat2, lng: lng2 } = to;
    if (![lat1, lng1, lat2, lng2].every(v => typeof v === 'number' && Number.isFinite(v))) {
      return null;
    }

    const toRad = deg => (deg * Math.PI) / 180;
    const R = 6371; // Earth radius in km
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  /**
   * Detect impossible travel between two logins.
   * Same-timestamp (or sub-second) logins are clamped to a minimum time floor
   * so the implied speed is always finite, and only flagged when the distance
   * exceeds the configured threshold.
   */
  detectImpossibleTravel(previousLogin, currentLogin) {
    if (!previousLogin || !currentLogin) return null;

    const distanceKm = this.calculateDistanceKm(
      previousLogin.location,
      currentLogin.location
    );
    if (distanceKm === null) return null;

    const rawDeltaMs = Math.abs(
      (currentLogin.timestamp ?? 0) - (previousLogin.timestamp ?? 0)
    );
    const deltaMs = Math.max(rawDeltaMs, this.thresholds.minTravelTimeDeltaMs);
    const speedKmh = distanceKm / (deltaMs / (60 * 60 * 1000));

    if (!Number.isFinite(speedKmh)) {
      return null;
    }

    console.log(
      `[ThreatDetector] impossible-travel check: distance=${distanceKm.toFixed(2)}km ` +
        `delta=${rawDeltaMs}ms (clamped=${deltaMs}ms) speed=${speedKmh.toFixed(2)}km/h`
    );

    if (distanceKm <= this.thresholds.impossibleTravelDistanceKm) {
      return null;
    }

    return {
      type: 'IMPOSSIBLE_TRAVEL',
      severity: 'HIGH',
      message: 'Impossible travel detected between logins',
      distanceKm,
      deltaMs,
      speedKmh
    };
  }

  detectAnomalousActivity(userId, activity) {
    const threats = [];

    // Detect rapid location changes
    if (activity.previousLocation && activity.currentLocation) {
      if (activity.previousLocation !== activity.currentLocation) {
        threats.push({
          type: 'LOCATION_CHANGE',
          severity: 'MEDIUM',
          message: 'Unusual location change detected'
        });
      }
    }

    // Detect impossible travel when both logins carry location + timestamp data
    if (activity.previousLogin && activity.currentLogin) {
      const travelThreat = this.detectImpossibleTravel(
        activity.previousLogin,
        activity.currentLogin
      );
      if (travelThreat) {
        threats.push(travelThreat);
      }
    }

    // Detect unusual access times
    const hour = new Date().getHours();
    if (hour < 6 || hour > 22) {
      threats.push({
        type: 'UNUSUAL_TIME',
        severity: 'LOW',
        message: 'Access outside normal hours'
      });
    }

    // Detect large transactions
    if (activity.amount && activity.amount > 10000) {
      threats.push({
        type: 'LARGE_TRANSACTION',
        severity: 'MEDIUM',
        message: 'Unusually large transaction detected'
      });
    }

    return threats;
  }

  blockIP(ipAddress, reason) {
    this.blockedIPs.add(ipAddress);
    this.suspiciousPatterns.push({
      type: 'IP_BLOCKED',
      ipAddress,
      reason,
      timestamp: new Date().toISOString()
    });
  }

  isIPBlocked(ipAddress) {
    return this.blockedIPs.has(ipAddress);
  }

  unblockIP(ipAddress) {
    this.blockedIPs.delete(ipAddress);
  }

  getSuspiciousPatterns() {
    return this.suspiciousPatterns;
  }

  clearOldPatterns(olderThanHours = 24) {
    const cutoff = Date.now() - olderThanHours * 60 * 60 * 1000;
    this.suspiciousPatterns = this.suspiciousPatterns.filter(
      p => new Date(p.timestamp).getTime() > cutoff
    );
  }
}

export default new ThreatDetector();
