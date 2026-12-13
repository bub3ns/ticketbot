'use strict';

/**
 * Ogranicznik częstotliwości (sliding window) odporny na wyczerpanie pamięci (bounded Map).
 */
class RateLimiter {
  constructor({ maxBuckets = 10000 } = {}) {
    this.buckets = new Map();
    this.maxBuckets = maxBuckets;
  }

  /**
   * Sprawdza i rejestruje akcję dla danego klucza.
   * @returns {{ allowed: boolean, retryAfterMs: number }}
   */
  consume(key, maxRequests, windowMs) {
    const now = Date.now();
    const cutoff = now - windowMs;

    let timestamps = this.buckets.get(key);
    if (timestamps) {
      timestamps = timestamps.filter((t) => t > cutoff);
    } else {
      if (this.buckets.size >= this.maxBuckets) {
        this.prune(now);
        // Jeśli nadal pełne, usuń najstarszy wpis (FIFO)
        if (this.buckets.size >= this.maxBuckets) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey !== undefined) this.buckets.delete(oldestKey);
        }
      }
      timestamps = [];
    }

    if (timestamps.length >= maxRequests) {
      const oldest = timestamps[0];
      const retryAfterMs = Math.max(0, oldest + windowMs - now);
      this.buckets.set(key, timestamps);
      return { allowed: false, retryAfterMs };
    }

    timestamps.push(now);
    this.buckets.set(key, timestamps);
    return { allowed: true, retryAfterMs: 0 };
  }

  prune(now = Date.now(), maxAgeMs = 15 * 60 * 1000) {
    const cutoff = now - maxAgeMs;
    for (const [key, list] of this.buckets.entries()) {
      const fresh = list.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, fresh);
      }
    }
  }
}

/**
 * Asynchroniczny mutex per-klucz (zapobiega race condition: podwójny ticket, podwójne losowanie, równoczesne zamykanie).
 */
class KeyedLock {
  constructor() {
    this.active = new Set();
  }

  isLocked(key) {
    return this.active.has(key);
  }

  async runExclusive(key, fn) {
    if (this.active.has(key)) {
      return { acquired: false, result: undefined };
    }
    this.active.add(key);
    try {
      const result = await fn();
      return { acquired: true, result };
    } finally {
      this.active.delete(key);
    }
  }
}

module.exports = { RateLimiter, KeyedLock };
