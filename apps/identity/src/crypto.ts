import type { Env } from './types';
export type Bytes = Uint8Array | ArrayBuffer | number[];
const encoder = new TextEncoder();
export function bytes(value: Bytes | string): Uint8Array {
    if (typeof value === 'string')
        return encoder.encode(value);
    return value instanceof Uint8Array ? value : new Uint8Array(value);
}
export function base64url(value: Bytes): string {
    const data = bytes(value);
    let result = '';
    for (let offset = 0; offset < data.length; offset += 0x8000)
        result += String.fromCharCode(...data.subarray(offset, offset + 0x8000));
    return btoa(result).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unbase64url(value: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1)
        throw new Error('Invalid base64url');
    const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
    const result = Uint8Array.from(decoded, c => c.charCodeAt(0));
    if (base64url(result) !== value)
        throw new Error("Invalid base64url");
    return result;
}
export async function hmac(key: Bytes | string, value: Bytes | string): Promise<Uint8Array> {
    const imported = await crypto.subtle.importKey('raw', bytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', imported, bytes(value)));
}
export async function sha256(value: Bytes | string): Promise<Uint8Array> { return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(value))); }
export function randomToken(length = 32): string { return base64url(crypto.getRandomValues(new Uint8Array(length))); }
export function timingSafeEqual(a: Bytes | string, b: Bytes | string): boolean {
    const left = bytes(a), right = bytes(b);
    let result = left.length ^ right.length;
    for (let i = 0; i < left.length; i++)
        result |= left[i]! ^ (right[i] ?? 0);
    return result === 0;
}
export function secret(env: Env, name: string): string {
    const value = env[name];
    if (typeof value !== 'string' || value.length === 0)
        throw new Error(`Missing required secret ${name}`);
    return value;
}
export interface ParsedJwt {
    header: Record<string, unknown>;
    claims: Record<string, unknown>;
    signing_input: string;
    signature: Uint8Array;
}
export function parseJwt(wire: string): ParsedJwt {
    const parts = wire.split('.');
    if (parts.length !== 3)
        throw new Error('invalid compact JWT');
    return { header: JSON.parse(new TextDecoder().decode(unbase64url(parts[0]!))), claims: JSON.parse(new TextDecoder().decode(unbase64url(parts[1]!))), signing_input: `${parts[0]}.${parts[1]}`, signature: unbase64url(parts[2]!) };
}
export async function signRs256(pkcs8Wire: string, kid: string, claims: unknown): Promise<string> {
    const header = { alg: 'RS256', kid, typ: 'JWT' };
    const input = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(claims)))}`;
    const compact = pkcs8Wire.split(/\r?\n/).filter(line => !line.trimStart().startsWith('-----')).join('').replace(/\s/g, '');
    const keyBytes = Uint8Array.from(atob(compact.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('pkcs8', keyBytes, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    return `${input}.${base64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(input))))}`;
}
export async function verifyJwtSignature(parsed: ParsedJwt, algorithm: string, jwk: JsonWebKey | string): Promise<boolean> {
    const material = typeof jwk === 'string' ? JSON.parse(jwk) as JsonWebKey : jwk;
    if (algorithm !== 'RS256' && algorithm !== 'ES256')
        return false;
    const params = algorithm === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } : { name: 'ECDSA', namedCurve: 'P-256' };
    const key = await crypto.subtle.importKey('jwk', material, params, false, ['verify']);
    return crypto.subtle.verify(algorithm === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' }, key, parsed.signature, encoder.encode(parsed.signing_input));
}
export const utf8 = (value: string): Uint8Array => encoder.encode(value);
export const randomSecret = randomToken;
