import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { bytes, hmac, unbase64url } from './crypto';
import type { Env } from './types';

export const KEY_REVISION = 1;
export const TEMPLATE_REVISION = 1;
export interface OutboxPayload { recipient: string; code: string }
export interface SealedPayload { ciphertext: Uint8Array; nonce: Uint8Array }

export function generateCode(): string {
  const zone = 0xffffffff - (0xffffffff % 100_000_000);
  const sample = new Uint32Array(1);
  do { crypto.getRandomValues(sample); } while (sample[0]! >= zone);
  return (sample[0]! % 100_000_000).toString().padStart(8, '0');
}

async function boundDigest(pepper: string | Uint8Array, domain: string, fields: string[]): Promise<Uint8Array> {
  const prefix = bytes(domain);
  const encoded = fields.map(bytes);
  const input = new Uint8Array(prefix.length + encoded.reduce((length, field) => length + 8 + field.length, 0));
  input.set(prefix);
  const view = new DataView(input.buffer);
  let offset = prefix.length;
  for (const field of encoded) {
    view.setBigUint64(offset, BigInt(field.length), false);
    input.set(field, offset + 8);
    offset += 8 + field.length;
  }
  return hmac(pepper, input);
}

export function codeDigest(pepper: string | Uint8Array, transaction: string, destination: string, code: string): Promise<Uint8Array> {
  return boundDigest(pepper, 'moesegfault.contact-verification.code.v1\0', [transaction, destination, code]);
}
export function destinationDigest(pepper: string | Uint8Array, destination: string): Promise<Uint8Array> {
  return boundDigest(pepper, 'moesegfault.contact-verification.destination.v1\0', [destination]);
}
export function maskEmail(destination: string): string {
  const index = destination.lastIndexOf('@');
  return index < 0 ? '***' : `${Array.from(destination.slice(0, index))[0] ?? ''}***@${destination.slice(index + 1)}`;
}

function decodeKey(wire: string): Uint8Array {
  let key: Uint8Array;
  try { key = unbase64url(wire); } catch { throw new Error('EMAIL_OUTBOX_KEY_V1 must be base64url'); }
  if (key.length !== 32) throw new Error('EMAIL_OUTBOX_KEY_V1 must decode to 32 bytes');
  return key;
}
function aad(outbox: string, transaction: string): Uint8Array {
  return bytes(`moesegfault.identity.email-outbox:outbox=${outbox}:transaction=${transaction}:key=${KEY_REVISION}:template=${TEMPLATE_REVISION}`);
}
export async function sealPayload(payload: OutboxPayload, keyWire: string, outbox: string, transaction: string): Promise<SealedPayload> {
  const key = decodeKey(keyWire);
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const plaintext = bytes(JSON.stringify({ recipient: payload.recipient, code: payload.code }));
  return { ciphertext: xchacha20poly1305(key, nonce, aad(outbox, transaction)).encrypt(plaintext), nonce };
}
export async function openPayload(ciphertext: Uint8Array | number[], nonce: Uint8Array | number[], keyWire: string, outbox: string, transaction: string): Promise<OutboxPayload> {
  const key = decodeKey(keyWire);
  try {
    const plaintext = xchacha20poly1305(key, bytes(nonce), aad(outbox, transaction)).decrypt(bytes(ciphertext));
    const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext));
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error();
    const value = payload as Record<string, unknown>;
    if (Object.keys(value).some(key => key !== 'recipient' && key !== 'code') || typeof value.recipient !== 'string' || typeof value.code !== 'string') throw new Error();
    return { recipient: value.recipient, code: value.code };
  } catch { throw new Error('invalid email outbox payload'); }
}

function bounded(env: Env, name: string, fallback: number, min: number, max: number): number {
  const wire = env[name];
  if (wire === undefined) return fallback;
  const value = typeof wire === 'string' && /^[+-]?\d+$/.test(wire) ? Number(wire) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return value;
}
export function emailPolicy(env: Env): { ttlSeconds: number; cooldownSeconds: number; hourlyLimit: number } {
  return {
    ttlSeconds: bounded(env, 'EMAIL_VERIFICATION_TTL_SECONDS', 600, 60, 600),
    cooldownSeconds: bounded(env, 'EMAIL_VERIFICATION_COOLDOWN_SECONDS', 60, 1, 600),
    hourlyLimit: bounded(env, 'EMAIL_VERIFICATION_HOURLY_LIMIT', 5, 1, 20),
  };
}
