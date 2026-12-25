import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import QRCode from 'qrcode';
import { HumanProfileSchema, type AppSettingsPublic, type AuthStatus, type HumanProfile, type LanStatus } from '@z/shared';
import { transaction } from '../db/database.js';
import { hashPin, hashToken, newPin, randomSecret, signSession, verifyPin, verifySession, verifyToken } from '../utils/crypto.js';
import { HttpError } from '../utils/errors.js';
import { LoginRateLimiter, type LoginRateLimiterOptions } from '../utils/loginRateLimiter.js';
import type { SseHub } from './sseHub.js';

function lanIp(): string | undefined {
  const candidates = Object.values(os.networkInterfaces()).flatMap(list => list ?? [])
    .filter(addr => addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.'))
    .map(addr => addr.address);
  return candidates.find(ip => /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(ip)) ?? candidates[0];
}

interface Settings {
  lan_enabled: boolean;
  lan_pin_hash: string;
  lan_pin_plain: string;
  lan_pair_token: string;
  session_secret: string;
  server_port: number;
  human_profile: HumanProfile;
}

export class SettingsService {
  private readonly loginLimiter: LoginRateLimiter;

  constructor(
    private readonly db: DatabaseSync,
    private readonly sse: SseHub,
    loginRateLimit?: LoginRateLimiterOptions,
  ) {
    this.loginLimiter = new LoginRateLimiter(loginRateLimit);
  }

  async initialize(port: number) {
    if (!this.db.prepare("SELECT 1 FROM app_settings WHERE key='session_secret'").get()) {
      const pin = newPin();
      const hash = await hashPin(pin);
      transaction(this.db, () => {
        this.set('human_profile', { displayName: '我', avatar: '🌱' });
        this.set('lan_enabled', false);
        this.replaceCredentials(pin, hash);
      });
    }
    this.setPort(port);
  }

  private read<K extends keyof Settings>(key: K): Settings[K] {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key=?').get(key);
    if (!row) throw new Error('Missing application setting: ' + key);
    return JSON.parse(String(row.value_json)) as Settings[K];
  }

  private set<K extends keyof Settings>(key: K, value: Settings[K]) {
    this.db.prepare(`INSERT INTO app_settings(key, value_json, updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`)
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  private replaceCredentials(pin: string, hash: string) {
    this.set('lan_pin_plain', pin);
    this.set('lan_pin_hash', hash);
    this.set('lan_pair_token', randomSecret());
    this.set('session_secret', randomSecret());
  }

  private notify() {
    this.sse.broadcast({ type: 'settings.updated', data: this.publicSettings(false) });
  }

  get lanEnabled() { return this.read('lan_enabled'); }
  get humanProfile() { return this.read('human_profile'); }
  get port() { return this.read('server_port'); }
  setPort(port: number) { this.set('server_port', port); }

  publicSettings(loopback: boolean): AppSettingsPublic {
    return {
      humanProfile: this.humanProfile, lanEnabled: this.lanEnabled, serverPort: this.port,
      ...(loopback ? { lanPinPlain: this.read('lan_pin_plain'), lanPairToken: this.read('lan_pair_token') } : {}),
    };
  }

  updateProfile(patch: Partial<HumanProfile>) {
    this.set('human_profile', HumanProfileSchema.parse({ ...this.humanProfile, ...patch }));
    this.notify();
  }

  setLanEnabled(enabled: boolean) {
    this.set('lan_enabled', enabled);
    if (!enabled) this.loginLimiter.resetAll();
    this.notify();
  }

  async resetPin() {
    let pin = newPin();
    while (pin === this.read('lan_pin_plain')) pin = newPin();
    const hash = await hashPin(pin);
    transaction(this.db, () => this.replaceCredentials(pin, hash));
    this.loginLimiter.resetAll();
    this.sse.close();
  }

  validSession(cookie: string | undefined) {
    return verifySession(cookie, this.read('session_secret'));
  }

  authStatus(isLoopback: boolean, cookie: string | undefined): AuthStatus {
    const lanEnabled = this.lanEnabled;
    const authenticated = isLoopback || (lanEnabled && this.validSession(cookie));
    return { isLoopback, lanEnabled, authenticated, requiresPin: lanEnabled && !authenticated };
  }

  async login(input: { pin: string } | { pairToken: string }, clientKey = 'unknown') {
    const attempt = this.loginLimiter.begin(clientKey, 'pin' in input ? 'pin' : 'pairToken');
    if (!attempt.allowed) {
      throw new HttpError(
        429,
        `尝试次数过多，请 ${attempt.retryAfterSeconds} 秒后再试`,
        'LOGIN_RATE_LIMITED',
        { 'Retry-After': String(attempt.retryAfterSeconds) },
      );
    }
    let succeeded = false;
    try {
      const secret = this.read('session_secret');
      const valid = 'pin' in input
        ? await verifyPin(input.pin, this.read('lan_pin_hash'))
        : verifyToken(input.pairToken, hashToken(this.read('lan_pair_token')));
      if (!valid || secret !== this.read('session_secret')) {
        throw new HttpError(401, 'PIN 或配对令牌无效');
      }
      succeeded = true;
      return signSession(secret);
    } finally {
      attempt.finish(succeeded);
    }
  }

  async qr(): Promise<LanStatus> {
    const ip = lanIp();
    if (!ip) return { enabled: this.lanEnabled, url: null };
    const url = `http://${ip}:${this.port}/`;
    const qrDataUrl = await QRCode.toDataURL(url + '#pairToken=' + this.read('lan_pair_token'));
    return { enabled: this.lanEnabled, url, qrDataUrl };
  }
}
