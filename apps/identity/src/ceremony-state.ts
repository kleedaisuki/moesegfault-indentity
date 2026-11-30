import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { base64url, unbase64url, utf8 } from './crypto';
interface Envelope {
    version: number;
    algorithm: string;
    nonce: string;
    ciphertext: string;
}
const algorithm = 'XChaCha20-Poly1305';
const aad = (transactionId: string, kind: string): Uint8Array => utf8(`moesegfault.identity.ceremony-state.v1:${kind}:${transactionId}`);
function decodeKey(value: string): Uint8Array {
    const key = unbase64url(value);
    if (key.length !== 32)
        throw new Error('TRANSACTION_STATE_KEY must decode to 32 bytes');
    return key;
}
export function seal<T>(value: T, keyWire: string, transactionId: string, kind: string): string {
    const key = decodeKey(keyWire);
    const nonce = crypto.getRandomValues(new Uint8Array(24));
    const ciphertext = xchacha20poly1305(key, nonce, aad(transactionId, kind)).encrypt(utf8(JSON.stringify(value)));
    return JSON.stringify({ version: 1, algorithm, nonce: base64url(nonce), ciphertext: base64url(ciphertext) } satisfies Envelope);
}
function readEnvelope(json: string): Envelope {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid ceremony state envelope');
    const row = value as Record<string, unknown>;
    if (Object.keys(row).length !== 4 || Object.keys(row).some(key => !['version', 'algorithm', 'nonce', 'ciphertext'].includes(key)) ||
        row.version !== 1 || row.algorithm !== algorithm || typeof row.nonce !== 'string' || typeof row.ciphertext !== 'string') {
        throw new Error('Invalid ceremony state envelope');
    }
    return row as unknown as Envelope;
}
export function open<T>(envelopeJson: string, keyWire: string, transactionId: string, kind: string): T {
    const envelope = readEnvelope(envelopeJson);
    const key = decodeKey(keyWire);
    const nonce = unbase64url(envelope.nonce);
    if (nonce.length !== 24)
        throw new Error('Invalid ceremony state envelope');
    const ciphertext = unbase64url(envelope.ciphertext);
    const plaintext = xchacha20poly1305(key, nonce, aad(transactionId, kind)).decrypt(ciphertext);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext)) as T;
}
