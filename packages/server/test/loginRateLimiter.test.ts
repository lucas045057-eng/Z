import { describe, expect, it } from 'vitest';
import { LoginRateLimiter } from '../src/utils/loginRateLimiter.js';

describe('LoginRateLimiter', () => {
  it('enforces per-IP lockout with exponential backoff up to maxLockoutMs', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({
      maxFailures: 3,
      baseLockoutMs: 10_000,
      maxLockoutMs: 35_000,
      windowMs: 600_000,
      now: () => now,
    });

    for (let i = 0; i < 3; i++) {
      const attempt = limiter.begin('192.168.1.10', 'pin');
      expect(attempt.allowed).toBe(true);
      if (attempt.allowed) attempt.finish(false);
    }

    expect(limiter.begin('192.168.1.10', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 10 });
    now += 4_100;
    expect(limiter.begin('192.168.1.10', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 6 });

    now += 5_900;
    const fourth = limiter.begin('192.168.1.10', 'pin');
    expect(fourth.allowed).toBe(true);
    if (fourth.allowed) fourth.finish(false);
    expect(limiter.begin('192.168.1.10', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 20 });

    now += 20_000;
    const fifth = limiter.begin('192.168.1.10', 'pin');
    expect(fifth.allowed).toBe(true);
    if (fifth.allowed) fifth.finish(false);
    expect(limiter.begin('192.168.1.10', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 35 });

    const other = limiter.begin('192.168.1.11', 'pin');
    expect(other.allowed).toBe(true);
    if (other.allowed) other.finish(true);
  });

  it('resets failure count after windowMs of inactivity and on successful login', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({
      maxFailures: 2,
      baseLockoutMs: 10_000,
      windowMs: 60_000,
      now: () => now,
    });

    for (let i = 0; i < 2; i++) {
      const attempt = limiter.begin('10.0.0.2', 'pin');
      expect(attempt.allowed).toBe(true);
      if (attempt.allowed) attempt.finish(false);
    }
    expect(limiter.begin('10.0.0.2', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 10 });

    now += 60_000;
    const first = limiter.begin('10.0.0.2', 'pin');
    expect(first.allowed).toBe(true);
    if (first.allowed) first.finish(false);
    const second = limiter.begin('10.0.0.2', 'pin');
    expect(second.allowed).toBe(true);
    if (second.allowed) second.finish(true);

    for (let i = 0; i < 2; i++) {
      const attempt = limiter.begin('10.0.0.2', 'pin');
      expect(attempt.allowed).toBe(true);
      if (attempt.allowed) attempt.finish(false);
    }
    expect(limiter.begin('10.0.0.2', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 10 });
  });

  it('caps concurrent in-flight bursts synchronously and serializes post-lockout retries', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({
      maxFailures: 3,
      baseLockoutMs: 15_000,
      windowMs: 600_000,
      now: () => now,
    });

    const a1 = limiter.begin('10.0.0.5', 'pin');
    const a2 = limiter.begin('10.0.0.5', 'pin');
    const a3 = limiter.begin('10.0.0.5', 'pin');
    expect(a1.allowed && a2.allowed && a3.allowed).toBe(true);

    expect(limiter.begin('10.0.0.5', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 15 });

    if (a1.allowed) { a1.finish(false); a1.finish(false); }
    if (a2.allowed) a2.finish(false);
    if (a3.allowed) a3.finish(false);

    now += 15_000;
    const retry1 = limiter.begin('10.0.0.5', 'pin');
    expect(retry1.allowed).toBe(true);
    expect(limiter.begin('10.0.0.5', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 15 });
    if (retry1.allowed) retry1.finish(true);

    const fresh1 = limiter.begin('10.0.0.5', 'pin');
    const fresh2 = limiter.begin('10.0.0.5', 'pin');
    expect(fresh1.allowed && fresh2.allowed).toBe(true);
    if (fresh1.allowed) fresh1.finish(true);
    if (fresh2.allowed) fresh2.finish(true);
  });

  it('enforces global PIN lockout across IPs while keeping QR pairToken available', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({
      maxFailures: 5,
      globalPinMaxFailures: 4,
      globalPinLockoutMs: 120_000,
      now: () => now,
    });

    for (let i = 0; i < 4; i++) {
      const attempt = limiter.begin(`192.168.1.${i + 1}`, 'pin');
      expect(attempt.allowed).toBe(true);
      if (attempt.allowed) attempt.finish(false);
    }

    expect(limiter.begin('192.168.1.99', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 120 });

    const qrAttempt = limiter.begin('192.168.1.99', 'pairToken');
    expect(qrAttempt.allowed).toBe(true);
    if (qrAttempt.allowed) qrAttempt.finish(true);

    expect(limiter.begin('192.168.1.99', 'pin')).toEqual({ allowed: false, retryAfterSeconds: 120 });
    now += 120_000;
    const recovered = limiter.begin('192.168.1.99', 'pin');
    expect(recovered.allowed).toBe(true);
    if (recovered.allowed) recovered.finish(true);
  });

  it('isolates stale in-flight failures across resetAll() and concurrent success', () => {
    const limiter = new LoginRateLimiter({ maxFailures: 2, baseLockoutMs: 60_000 });

    const c1 = limiter.begin('10.0.0.8', 'pin');
    const c2 = limiter.begin('10.0.0.8', 'pin');
    expect(c1.allowed && c2.allowed).toBe(true);
    if (c1.allowed) c1.finish(true);
    if (c2.allowed) c2.finish(false);

    const f1 = limiter.begin('10.0.0.8', 'pin');
    const f2 = limiter.begin('10.0.0.8', 'pin');
    expect(f1.allowed && f2.allowed).toBe(true);
    if (f1.allowed) f1.finish(false);

    limiter.resetAll();
    if (f2.allowed) f2.finish(false);

    const postReset1 = limiter.begin('10.0.0.8', 'pin');
    const postReset2 = limiter.begin('10.0.0.8', 'pin');
    expect(postReset1.allowed && postReset2.allowed).toBe(true);
    if (postReset1.allowed) postReset1.finish(true);
    if (postReset2.allowed) postReset2.finish(true);
  });

  it('evicts expired or oldest idle clients when reaching maxTrackedClients', () => {
    let now = 1_000_000;
    const limiter = new LoginRateLimiter({
      maxFailures: 1,
      baseLockoutMs: 5_000,
      windowMs: 10_000,
      maxTrackedClients: 2,
      now: () => now,
    });

    const a = limiter.begin('ip-1', 'pairToken');
    if (a.allowed) a.finish(false);
    now += 1_000;
    const b = limiter.begin('ip-2', 'pairToken');
    if (b.allowed) b.finish(false);

    const c = limiter.begin('ip-3', 'pairToken');
    expect(c.allowed).toBe(true);
    if (c.allowed) c.finish(false);

    expect(limiter.begin('ip-2', 'pairToken').allowed).toBe(false);
    const aAgain = limiter.begin('ip-1', 'pairToken');
    expect(aAgain.allowed).toBe(true);
    if (aAgain.allowed) aAgain.finish(true);
  });
});
