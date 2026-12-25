import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
export const randomSecret = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const hmacSha256 = (secret: string, message: string) =>
  createHmac('sha256', secret).update(message).digest('hex');

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyToken(token: string, digest: string): boolean {
  return equal(hashToken(token), digest);
}

export const newPin = () => String(randomInt(1_000_000)).padStart(6, '0');

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const key = await derive(pin, salt, 32) as Buffer;
  return salt + '.' + key.toString('hex');
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  if (!/^\d{6}$/.test(pin) || !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(stored)) return false;
  const key = await derive(pin, stored.slice(0, 32), 32) as Buffer;
  return equal(key.toString('hex'), stored.slice(33));
}

export const SESSION_COOKIE = 'z_session';
export const LEGACY_SESSION_COOKIE = 'backyard_session';
export const cookieOptions = {
  httpOnly: true, sameSite: 'lax', path: '/', maxAge: 7 * 24 * 60 * 60,
} as const;

export function signSession(secret: string, expiresAt = Date.now() + cookieOptions.maxAge * 1000): string {
  const payload = expiresAt + '.' + randomSecret();
  return payload + '.' + hmacSha256(secret, payload);
}

export function verifySession(cookie: string | undefined, secret: string, now = Date.now()): boolean {
  if (!cookie) return false;
  const parts = cookie.split('.');
  if (parts.length !== 3 || !Number.isSafeInteger(Number(parts[0])) || Number(parts[0]) <= now) return false;
  return equal(parts[2]!, hmacSha256(secret, parts[0] + '.' + parts[1]));
}
