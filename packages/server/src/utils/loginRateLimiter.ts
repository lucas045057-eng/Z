export type LoginCredentialKind = 'pin' | 'pairToken';

export interface LoginRateLimiterOptions {
  maxFailures?: number;
  baseLockoutMs?: number;
  maxLockoutMs?: number;
  windowMs?: number;
  globalPinMaxFailures?: number;
  globalPinLockoutMs?: number;
  maxTrackedClients?: number;
  now?: () => number;
}

export type LoginAttemptResult =
  | { allowed: true; finish: (succeeded: boolean) => void }
  | { allowed: false; retryAfterSeconds: number };

interface Bucket {
  failures: number;
  inFlight: number;
  lastFailureAt: number;
  blockedUntil: number;
  generation: number;
}

function createBucket(): Bucket {
  return { failures: 0, inFlight: 0, lastFailureAt: 0, blockedUntil: 0, generation: 0 };
}

function retryAfter(remainingMs: number): number {
  return Math.max(1, Math.ceil(remainingMs / 1000));
}

export class LoginRateLimiter {
  private readonly maxFailures: number;
  private readonly baseLockoutMs: number;
  private readonly maxLockoutMs: number;
  private readonly windowMs: number;
  private readonly globalPinMaxFailures: number;
  private readonly globalPinLockoutMs: number;
  private readonly maxTrackedClients: number;
  private readonly now: () => number;
  private readonly clients = new Map<string, Bucket>();
  private globalPin = createBucket();
  private resetGeneration = 0;

  constructor(options: LoginRateLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.baseLockoutMs = options.baseLockoutMs ?? 60_000;
    this.maxLockoutMs = options.maxLockoutMs ?? 15 * 60_000;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.globalPinMaxFailures = options.globalPinMaxFailures ?? 20;
    this.globalPinLockoutMs = options.globalPinLockoutMs ?? 15 * 60_000;
    this.maxTrackedClients = options.maxTrackedClients ?? 1024;
    this.now = options.now ?? Date.now;
  }

  private isExpired(bucket: Bucket, currentTime: number): boolean {
    return bucket.inFlight === 0
      && currentTime >= bucket.blockedUntil
      && (bucket.failures === 0 || currentTime - bucket.lastFailureAt >= this.windowMs);
  }

  private pruneBucket(bucket: Bucket, currentTime: number) {
    if (bucket.failures > 0 && this.isExpired(bucket, currentTime)) {
      bucket.failures = 0;
      bucket.lastFailureAt = 0;
      bucket.blockedUntil = 0;
    }
  }

  private isBurstCapped(bucket: Bucket, limit: number): boolean {
    return bucket.failures < limit ? bucket.failures + bucket.inFlight >= limit : bucket.inFlight >= 1;
  }

  private evictIfNeeded(currentTime: number) {
    if (this.clients.size < this.maxTrackedClients) return;
    for (const [key, bucket] of this.clients) {
      if (this.isExpired(bucket, currentTime)) this.clients.delete(key);
    }
    if (this.clients.size < this.maxTrackedClients) return;
    for (const [key, bucket] of this.clients) {
      if (bucket.inFlight === 0) {
        this.clients.delete(key);
        return;
      }
    }
    const oldest = this.clients.keys().next().value;
    if (oldest !== undefined) this.clients.delete(oldest);
  }

  begin(clientKey: string, kind: LoginCredentialKind): LoginAttemptResult {
    const currentTime = this.now();
    let client = this.clients.get(clientKey);
    if (client && this.isExpired(client, currentTime)) {
      this.clients.delete(clientKey);
      client = undefined;
    }
    if (kind === 'pin') this.pruneBucket(this.globalPin, currentTime);

    const clientBlockedMs = client && currentTime < client.blockedUntil ? client.blockedUntil - currentTime : 0;
    const globalBlockedMs = kind === 'pin' && currentTime < this.globalPin.blockedUntil
      ? this.globalPin.blockedUntil - currentTime : 0;
    const blockedMs = Math.max(clientBlockedMs, globalBlockedMs);
    if (blockedMs > 0) return { allowed: false, retryAfterSeconds: retryAfter(blockedMs) };

    if (client && this.isBurstCapped(client, this.maxFailures)) {
      return { allowed: false, retryAfterSeconds: retryAfter(this.baseLockoutMs) };
    }
    if (kind === 'pin' && this.isBurstCapped(this.globalPin, this.globalPinMaxFailures)) {
      return { allowed: false, retryAfterSeconds: retryAfter(this.globalPinLockoutMs) };
    }

    if (!client) {
      this.evictIfNeeded(currentTime);
      client = createBucket();
      this.clients.set(clientKey, client);
    }

    const capturedClient = client;
    const capturedClientGen = capturedClient.generation;
    const capturedGlobal = kind === 'pin' ? this.globalPin : undefined;
    const capturedGlobalGen = capturedGlobal?.generation ?? 0;
    const capturedResetGen = this.resetGeneration;

    capturedClient.inFlight++;
    if (capturedGlobal) capturedGlobal.inFlight++;

    let finished = false;
    const finish = (succeeded: boolean) => {
      if (finished) return;
      finished = true;
      if (capturedClient.inFlight > 0) capturedClient.inFlight--;
      if (capturedGlobal && capturedGlobal.inFlight > 0) capturedGlobal.inFlight--;
      if (capturedResetGen !== this.resetGeneration) return;

      if (succeeded) {
        capturedClient.failures = 0;
        capturedClient.lastFailureAt = 0;
        capturedClient.blockedUntil = 0;
        capturedClient.generation++;
        if (capturedClient.inFlight === 0 && this.clients.get(clientKey) === capturedClient) {
          this.clients.delete(clientKey);
        }
        if (capturedGlobal) {
          capturedGlobal.failures = 0;
          capturedGlobal.lastFailureAt = 0;
          capturedGlobal.blockedUntil = 0;
          capturedGlobal.generation++;
        }
        return;
      }

      const completedAt = this.now();
      if (capturedClientGen === capturedClient.generation) {
        capturedClient.failures++;
        capturedClient.lastFailureAt = completedAt;
        if (capturedClient.failures >= this.maxFailures) {
          const exponent = Math.min(30, capturedClient.failures - this.maxFailures);
          const lockoutMs = Math.min(this.maxLockoutMs, this.baseLockoutMs * (2 ** exponent));
          capturedClient.blockedUntil = completedAt + lockoutMs;
        }
      } else if (
        capturedClient.inFlight === 0
        && capturedClient.failures === 0
        && this.clients.get(clientKey) === capturedClient
      ) {
        this.clients.delete(clientKey);
      }

      if (capturedGlobal && capturedGlobalGen === capturedGlobal.generation) {
        capturedGlobal.failures++;
        capturedGlobal.lastFailureAt = completedAt;
        if (capturedGlobal.failures >= this.globalPinMaxFailures) {
          capturedGlobal.blockedUntil = completedAt + this.globalPinLockoutMs;
        }
      }
    };

    return { allowed: true, finish };
  }

  resetAll() {
    this.resetGeneration++;
    this.clients.clear();
    this.globalPin = createBucket();
  }
}
