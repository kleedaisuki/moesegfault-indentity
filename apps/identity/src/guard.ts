import type { Env } from './types';
import { base64url, hmac, timingSafeEqual, secret, bytes, type Bytes } from './crypto';
export const SESSION_COOKIE = '__Host-identity_session';
export const BROWSER_COOKIE = '__Host-identity_browser';
export function cookie(request: Request, name: string): string | null {
    for (const part of (request.headers.get('cookie') ?? '').split(';')) {
        const entry = part.trim();
        const split = entry.indexOf('=');
        if (split >= 0 && entry.slice(0, split) === name)
            return entry.slice(split + 1);
    }
    return null;
}
export const validIdempotencyKey = (value: string): boolean => /^[\x21-\x7e]{16,128}$/.test(value);
export const loginOrigin = (env: Env): string => typeof env.LOGIN_ORIGIN === 'string' ? env.LOGIN_ORIGIN : 'https://login.moesegfault.dev';
export const accountOrigin = (env: Env): string => typeof env.ACCOUNT_ORIGIN === 'string' ? env.ACCOUNT_ORIGIN : 'https://account.moesegfault.dev';
export function allowedOrigin(env: Env, origin: string | null | undefined): string | null { return allowedOriginFor(env, origin, 'paired_frontends'); }
export function allowedOriginFor(env: Env, origin: string | null | undefined, scope: 'login_only' | 'paired_frontends'): string | null {
    return origin === loginOrigin(env) || (scope === 'paired_frontends' && origin === accountOrigin(env)) ? origin : null;
}
export const fetchSiteAllowed = (site: string | null | undefined): boolean => site !== 'cross-site';
export function validateBrowserMutation(request: Request, env: Env): string | null {
    if (!allowedOrigin(env, request.headers.get('origin')))
        return 'origin';
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
        return 'content_type';
    if (!fetchSiteAllowed(request.headers.get('sec-fetch-site')))
        return 'fetch_metadata';
    if (!request.headers.has('x-moesegfault-csrf'))
        return 'csrf';
    return null;
}
export const browserCookieFor = (value: string, remainingSeconds: number): string => `${BROWSER_COOKIE}=${value}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(0, Math.min(600, remainingSeconds))}`;
export const browserCookie = (value: string): string => browserCookieFor(value, 600);
export const sessionCookie = (value: string): string => `${SESSION_COOKIE}=${value}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`;
export const clearSessionCookie = (): string => '__Host-identity_session=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
export async function sessionCsrfToken(wire: string, pepper: Bytes | string): Promise<string> { return base64url(await hmac(pepper, wire)); }
export async function validateSessionCsrf(request: Request, wire: string, pepper: Bytes | string): Promise<boolean> {
    const presented = request.headers.get('x-moesegfault-csrf');
    return presented !== null && timingSafeEqual(presented, await sessionCsrfToken(wire, pepper));
}
export async function validateBrowserCsrf(request: Request, pepper: Bytes | string | Env): Promise<boolean> {
    const wire = cookie(request, BROWSER_COOKIE);
    const key = typeof pepper === 'object' && !Array.isArray(pepper) && !(pepper instanceof Uint8Array) && !(pepper instanceof ArrayBuffer) ? secret(pepper, 'CSRF_PEPPER') : pepper as Bytes | string;
    return wire !== null && validateSessionCsrf(request, wire, key);
}
export async function validateTransactionSecrets(request: Request, csrfDigest: Bytes, browserDigest: Bytes, pepper: Bytes | string): Promise<boolean> {
    const csrf = request.headers.get('x-moesegfault-csrf'), browser = cookie(request, BROWSER_COOKIE);
    if (csrf === null || browser === null || bytes(csrfDigest).length !== 32 || bytes(browserDigest).length !== 32)
        return false;
    return timingSafeEqual(await hmac(pepper, csrf), csrfDigest) && timingSafeEqual(await hmac(pepper, browser), browserDigest);
}
