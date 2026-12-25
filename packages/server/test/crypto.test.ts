import { expect, it } from 'vitest';
import { randomSecret, hashPin, hashToken, hmacSha256, newPin, signSession,
  verifyPin, verifySession, verifyToken } from '../src/utils/crypto.js';

it('issues unique pairing tokens and checks only the full SHA-256 digest', () => {
  const token = randomSecret();
  expect(token).toMatch(/^[\w-]{40,}$/);
  expect(token).not.toBe(randomSecret());
  expect(hashToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  expect(verifyToken(token, hashToken(token))).toBe(true);
  expect(verifyToken(token + 'x', hashToken(token))).toBe(false);
  expect(verifyToken(token, '')).toBe(false);
  expect(hmacSha256('key', 'The quick brown fox jumps over the lazy dog'))
    .toBe('f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8');
});

it('salts PIN hashes and preserves leading zeros', async () => {
  expect(newPin()).toMatch(/^\d{6}$/);
  const hash = await hashPin('012345');
  expect(hash).not.toBe(await hashPin('012345'));
  expect(await verifyPin('012345', hash)).toBe(true);
  expect(await verifyPin('112345', hash)).toBe(false);
  expect(await verifyPin('012345', 'invalid')).toBe(false);
});

it('rejects expired, modified and re-keyed sessions', () => {
  const signed = signSession('one', 150);
  expect(verifySession(signed, 'one', 120)).toBe(true);
  expect(verifySession(signed, 'one', 150)).toBe(false);
  expect(verifySession(signed + '.', 'one', 120)).toBe(false);
  expect(verifySession(signed.replace('150.', '190.'), 'one', 120)).toBe(false);
  expect(verifySession(signed, 'two', 120)).toBe(false);
});
