import type { Context, Env } from './types';
import { now, uuid, readBytes } from './core';
import { hmac, sha256, base64url, randomToken, timingSafeEqual, parseJwt, signRs256, verifyJwtSignature, secret } from './crypto';
import * as guard from './guard';
import * as repo from './oauth-repository';
import * as repository from './repository';
import * as device from './device';
import * as deviceRepo from './device-repository';
import { accessTokenLifetime, amailOfflineGrant } from './oauth-policy';
export { secret };
export const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
export type Fields = Map<string, string>;
type Claims = Record<string, unknown>;
type IssuanceConfig = readonly [
    issuer: string,
    kid: string,
    key: string,
    jwks: {
        keys: Claims[];
    }
];
interface SignedTokens {
    access: string;
    id: string;
    scope: string;
    expires: number;
}
const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const REFRESH_ATTEMPT = 'amail_refresh_attempt';
const byteLength = (value: string): number => new TextEncoder().encode(value).length;
const required = (fields: Fields, name: string): string | null => fields.get(name) || null;
export const nowSeconds = now;
export const randomSecret = randomToken;
export const correlationId = uuid;
export const issuer = (env: Env): string => typeof env.ISSUER === 'string' ? env.ISSUER : 'https://identity.moesegfault.dev';
export const loginOrigin = guard.loginOrigin;
export const authorizationResumeUri = (base: string, id: string): string => `${base}/v1/oauth/authorization-transactions/${id}/resume`;
export function configSeconds(env: Env, name: string, fallback: number, max: number): number {
    const wire = env[name];
    const value = typeof wire === 'string' && /^[+-]?\d+$/.test(wire) ? Number(wire) : NaN;
    return Number.isSafeInteger(value) && value > 0 && value <= max ? value : fallback;
}
export function issuanceConfig(env: Env): IssuanceConfig | null {
    if (env.OAUTH_ENABLED !== 'true' || typeof env.ISSUER !== 'string' || typeof env.OIDC_ACTIVE_KID !== 'string' || typeof env.OIDC_PRIVATE_KEY_PKCS8 !== 'string' || typeof env.PUBLIC_JWKS !== 'string')
        return null;
    try {
        const set = JSON.parse(env.PUBLIC_JWKS) as {
            keys: Claims[];
        };
        if (!Array.isArray(set.keys) || !set.keys.some(key => key.kid === env.OIDC_ACTIVE_KID && key.alg === 'RS256' && key.kty === 'RSA' && typeof key.n === 'string' && typeof key.e === 'string' && !['d', 'p', 'q', 'dp', 'dq', 'qi'].some(name => name in key)))
            return null;
        return [env.ISSUER, env.OIDC_ACTIVE_KID, env.OIDC_PRIVATE_KEY_PKCS8, set];
    }
    catch {
        return null;
    }
}
export const isEnabled = (env: Env): boolean => issuanceConfig(env) !== null;
function responseJson(value: unknown, status: number, type: string, correlation: string): Response {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-moesegfault-correlation-id': correlation } });
}
export const jsonResponse = (value: unknown, status: number, correlation: string): Response => responseJson(value, status, 'application/json; charset=utf-8', correlation);
export const oauthProblem = (code: string, description: string, status: number, correlation: string): Response => jsonResponse({ error: code, error_description: description }, status, correlation);
function protocolProblem(code: string, title: string, status: number, correlation: string): Response { return responseJson({ type: `urn:moesegfault:problem:${code}`, title, status, code, correlation_id: correlation }, status, 'application/problem+json; charset=utf-8', correlation); }
function publicJson(value: unknown, correlation: string): Response { const response = jsonResponse(value, 200, correlation); response.headers.set('access-control-allow-origin', '*'); return response; }
function redirect(location: string, correlation: string, cookie?: string): Response {
    const headers = new Headers({ location, 'cache-control': 'no-store', 'x-moesegfault-correlation-id': correlation });
    if (cookie)
        headers.append('set-cookie', cookie);
    return new Response(null, { status: 302, headers });
}
export function appendQuery(base: string, items: ReadonlyArray<readonly [
    string,
    string
]>): string { const url = new URL(base); for (const [key, value] of items)
    url.searchParams.append(key, value); return url.href; }
function authorizationError(uri: string, error: string, state: string, base: string, correlation: string): Response { return redirect(appendQuery(uri, [['error', error], ['state', state], ['iss', base]]), correlation); }
function bearerError(code: string, description: string, status: number, correlation: string): Response { const response = oauthProblem(code, description, status, correlation); response.headers.set('www-authenticate', `Bearer realm="userinfo", error="${code}"`); return response; }
export function uniqueFields(input: string, max: number): Fields {
    const out: Fields = new Map();
    for (const [key, value] of new URLSearchParams(input)) {
        if (out.size >= max || !key || out.has(key))
            throw new Error('invalid_request');
        out.set(key, value);
    }
    return out;
}
export function onlyFields(fields: Fields, allowed: readonly string[]): boolean { return [...fields.keys()].every(key => allowed.includes(key)); }
export async function readForm(request: Request): Promise<Fields> {
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded')
        throw new Error('invalid_request');
    return uniqueFields(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readBytes(request, 16 * 1024)), 20);
}
export function canonicalScopes(input: string): string | null {
    if (byteLength(input) > 1024)
        return null;
    const values = input.split(' ');
    return values.every(v => /^[A-Za-z0-9._:-]+$/.test(v)) && new Set(values).size === values.length ? values.join(' ') : null;
}
export function authorizationRedirectAllowed(client: repo.OAuthClient, requested: string, registrations: readonly repo.RedirectRegistration[]): boolean {
    return registrations.some(r => r.match_mode === 'exact' ? r.redirect_uri === requested : client.client_type === 'native' && r.match_mode === 'native_loopback_any_port' && loopbackRedirectMatches(r.redirect_uri, requested));
}
export function loopbackRedirectMatches(registered: string, requested: string): boolean {
    try {
        const a = new URL(registered), b = new URL(requested);
        const tail = (wire: string): string | null => { if (!wire.startsWith('http://'))
            return null; const offset = wire.indexOf('/', 7); return offset < 0 ? null : wire.slice(offset); };
        return a.protocol === 'http:' && b.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(a.hostname) && a.hostname === b.hostname && a.username === b.username && a.password === b.password && tail(registered) === tail(requested) && !registered.includes('#') && !requested.includes('#');
    }
    catch {
        return false;
    }
}
export async function authenticatedSession(request: Request, env: Env): Promise<repository.CurrentSession | null> {
    const wire = guard.cookie(request, guard.SESSION_COOKIE);
    return wire === null ? null : repository.currentSession(env.DB, await hmac(secret(env, 'SESSION_PEPPER'), wire), now());
}
export async function discovery({ env, correlationId: c }: Context): Promise<Response> {
    const config = issuanceConfig(env);
    if (!config)
        return oauthProblem('temporarily_unavailable', 'OIDC issuance is not configured', 503, c);
    const [base] = config;
    return publicJson({ issuer: base, authorization_endpoint: `${base}/v1/oauth/authorizations`, token_endpoint: `${base}/v1/oauth/tokens`, revocation_endpoint: `${base}/v1/oauth/revocations`, userinfo_endpoint: `${base}/v1/oidc/user-claims`, jwks_uri: `${base}/.well-known/jwks.json`, end_session_endpoint: `${base}/v1/oidc/logout-requests`, authorization_response_iss_parameter_supported: true, response_types_supported: ['code'], response_modes_supported: ['query'], device_authorization_endpoint: `${base}/v1/oauth/device-authorizations`, grant_types_supported: ['authorization_code', 'refresh_token', GRANT_TYPE], amail_refresh_recovery_supported: true, subject_types_supported: ['pairwise'], id_token_signing_alg_values_supported: ['RS256'], scopes_supported: ['openid', 'profile', 'offline_access'], token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'], token_endpoint_auth_signing_alg_values_supported: ['RS256', 'ES256'], code_challenge_methods_supported: ['S256'], claims_supported: ['sub', 'name', 'preferred_username'] }, c);
}
export async function jwks({ env, correlationId: c }: Context): Promise<Response> { const config = issuanceConfig(env); return config ? publicJson(config[3], c) : oauthProblem('temporarily_unavailable', 'OIDC signing keys are not configured', 503, c); }
export async function authorize({ request, env, correlationId: c }: Context): Promise<Response> {
    const config = issuanceConfig(env);
    if (!config)
        return oauthProblem('temporarily_unavailable', 'OIDC issuance is not configured', 503, c);
    const [base] = config;
    if ((request.headers.has('sec-fetch-mode') && request.headers.get('sec-fetch-mode') !== 'navigate') || (request.headers.has('sec-fetch-dest') && request.headers.get('sec-fetch-dest') !== 'document'))
        return protocolProblem('invalid_request', 'Authorization requires a top-level navigation', 400, c);
    let fields: Fields;
    try {
        fields = uniqueFields(new URL(request.url).search.slice(1), 12);
    }
    catch {
        return protocolProblem('invalid_request', 'Malformed authorization request', 400, c);
    }
    if (!onlyFields(fields, ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method', 'prompt']))
        return protocolProblem('invalid_request', 'Unexpected authorization parameter', 400, c);
    const clientId = required(fields, 'client_id'), uri = required(fields, 'redirect_uri'), responseType = required(fields, 'response_type'), scope = required(fields, 'scope'), state = required(fields, 'state'), nonce = required(fields, 'nonce'), challenge = required(fields, 'code_challenge'), method = required(fields, 'code_challenge_method');
    if (!clientId || !uri || !responseType || !scope || !state || !nonce || !challenge || !method)
        return protocolProblem('invalid_request', 'Missing authorization parameter', 400, c);
    let validUri = false;
    try {
        new URL(uri);
        validUri = !uri.includes('#');
    }
    catch { /* Wire validation below preserves the protocol-specific response. */ }
    if (byteLength(clientId) > 255 || byteLength(uri) > 2048 || !validUri || byteLength(state) < 8 || byteLength(state) > 1024 || byteLength(nonce) < 8 || byteLength(nonce) > 1024 || responseType !== 'code' || method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
        return protocolProblem('invalid_request', 'Invalid authorization parameter', 400, c);
    const client = await repo.client(env.DB, clientId);
    if (!client || !authorizationRedirectAllowed(client, uri, await repo.redirectRegistrations(env.DB, clientId)))
        return protocolProblem('invalid_redirect_uri', 'Client or redirect URI is invalid', 400, c);
    const canonical = canonicalScopes(scope);
    if (!canonical || canonical.split(' ')[0] !== 'openid' || !await repo.scopesAllowed(env.DB, clientId, canonical.split(' ')))
        return authorizationError(uri, 'invalid_scope', state, base, c);
    const prompt = fields.get('prompt');
    if (prompt !== undefined && !['none', 'login', 'select_account'].includes(prompt))
        return authorizationError(uri, 'invalid_request', state, base, c);
    const session = await authenticatedSession(request, env);
    if (prompt === 'none' && !session)
        return authorizationError(uri, 'login_required', state, base, c);
    const reuse = prompt === 'login' || prompt === 'select_account' ? null : session, id = uuid(), timestamp = now();
    await repo.insertAuthorizationTransaction(env.DB, id, clientId, uri, canonical, state, nonce, challenge, reuse?.principal_id ?? null, reuse?.session_id ?? null, timestamp, timestamp + 300);
    return redirect(reuse ? authorizationResumeUri(base, id) : appendQuery(`${loginOrigin(env)}/login`, [['tx', id]]), c);
}
export async function resume({ request, env, params, correlationId: c }: Context): Promise<Response> {
    const config = issuanceConfig(env);
    if (!config)
        return oauthProblem('temporarily_unavailable', 'OIDC issuance is not configured', 503, c);
    const [base] = config, id = params.id;
    const tx = id ? await repo.authorizationTransaction(env.DB, id) : null;
    if (!tx)
        return protocolProblem('invalid_transaction', 'Invalid authorization transaction', 404, c);
    const session = await authenticatedSession(request, env);
    if (!session)
        return redirect(appendQuery(`${loginOrigin(env)}/login`, [['tx', id!]]), c);
    if (tx.state !== 'authenticated' || tx.expires_at <= now() || tx.principal_id !== session.principal_id || tx.identity_session_id !== session.session_id)
        return protocolProblem('invalid_transaction', 'Authorization transaction cannot be resumed', 409, c);
    const code = randomToken(), digest = await hmac(secret(env, 'AUTHORIZATION_CODE_PEPPER'), code), timestamp = now();
    try {
        if (!await repo.issueAuthorizationCode(env.DB, tx, uuid(), digest, session.session_id, session.principal_id, timestamp, timestamp + configSeconds(env, 'AUTHORIZATION_CODE_TTL_SECONDS', 60, 600)))
            return protocolProblem('transaction_consumed', 'Authorization transaction was already consumed', 409, c);
    }
    catch (error) {
        if ((await repo.authorizationTransaction(env.DB, id!))?.state === 'completed')
            return protocolProblem('transaction_consumed', 'Authorization transaction was already consumed', 409, c);
        throw error;
    }
    return redirect(appendQuery(tx.redirect_uri, [['code', code], ['state', tx.state_value], ['iss', base]]), c);
}
function audienceOne(claims: Claims): string | null { return typeof claims.aud === 'string' ? claims.aud : Array.isArray(claims.aud) && claims.aud.length === 1 && typeof claims.aud[0] === 'string' ? claims.aud[0] : null; }
export async function authenticateClientAt(db: D1Database, clientId: string, fields: Fields, audience: string): Promise<repo.OAuthClient> {
    const client = await repo.client(db, clientId);
    if (!client)
        throw new Error('unknown client');
    return authenticateRegisteredClientAt(db, client, fields, audience);
}
async function authenticateRegisteredClientAt(db: D1Database, client: repo.OAuthClient, fields: Fields, audience: string): Promise<repo.OAuthClient> {
    const clientId = client.client_id;
    if (client.client_type === 'native' && client.token_endpoint_auth_method === 'none') {
        if (fields.has('client_assertion') || fields.has('client_assertion_type'))
            throw new Error('native assertion not accepted');
        return client;
    }
    if (fields.get('client_assertion_type') !== ASSERTION_TYPE)
        throw new Error('missing assertion type');
    const parsed = parseJwt(fields.get('client_assertion') ?? ''), kid = parsed.header.kid, alg = parsed.header.alg;
    if (typeof kid !== 'string' || typeof alg !== 'string')
        throw new Error('missing assertion key');
    const key = await repo.clientKey(db, clientId, kid);
    if (!key || key.algorithm !== alg || !await verifyJwtSignature(parsed, alg, key.public_jwk_json))
        throw new Error('invalid assertion signature');
    const claims = parsed.claims, timestamp = now(), exp = claims.exp, iat = claims.iat, jti = claims.jti, aud = claims.aud;
    if (claims.iss !== clientId || claims.sub !== clientId || !(aud === audience || (Array.isArray(aud) && aud.includes(audience))) || typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= timestamp || exp > timestamp + 300 || typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat > timestamp + 60 || iat < timestamp - 300 || typeof jti !== 'string' || !jti)
        throw new Error('invalid assertion claims');
    await repo.recordClientAssertion(db, clientId, await sha256(jti), exp);
    return client;
}
export async function authenticateClient(db: D1Database, clientId: string, fields: Fields, base: string, _env?: Env): Promise<repo.OAuthClient> { return authenticateClientAt(db, clientId, fields, `${base}/v1/oauth/tokens`); }
async function verifyOurJwt(wire: string, env: Env, requireAccess: boolean): Promise<Claims> {
    const parsed = parseJwt(wire);
    if (parsed.header.alg !== 'RS256' || typeof parsed.header.kid !== 'string')
        throw new Error('wrong signing algorithm');
    const set = JSON.parse(String(env.PUBLIC_JWKS)) as {
        keys: Claims[];
    }, key = set.keys.find(key => key.kid === parsed.header.kid);
    if (!key || !await verifyJwtSignature(parsed, 'RS256', JSON.stringify(key)))
        throw new Error('invalid signature');
    const claims = parsed.claims;
    if (claims.iss !== issuer(env) || claims.token_use !== (requireAccess ? 'access' : 'id') || audienceOne(claims) === null || (requireAccess && (typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || claims.exp <= now())))
        throw new Error('invalid token claims');
    return claims;
}
async function pairwise(db: D1Database, env: Env, g: repo.TokenGrant, timestamp: number): Promise<string> {
    const subject = base64url(await hmac(secret(env, 'PAIRWISE_SUBJECT_KEY'), `v${g.subject_salt_revision}\0${g.sector_identifier}\0${g.principal_id}`));
    return repo.ensurePairwiseSubject(db, g.sector_identifier, g.principal_id, subject, g.subject_salt_revision, timestamp);
}
async function signTokens(key: string, kid: string, base: string, sub: string, g: repo.TokenGrant, sid: string, nonce: string | null, timestamp: number, idTtl: number): Promise<SignedTokens> {
    let amr: unknown = [];
    try {
        amr = JSON.parse(g.amr_json);
    }
    catch { /* Malformed historical AMR projects to an empty list. */ }
    const accessTtl = accessTokenLifetime(g.client_id, idTtl);
    const access = { iss: base, sub, aud: g.client_id, client_id: g.client_id, scope: g.scope, iat: timestamp, exp: timestamp + accessTtl, jti: crypto.randomUUID(), token_use: 'access' };
    const id: Claims = { iss: base, sub, aud: g.client_id, sid, iat: timestamp, exp: timestamp + idTtl, auth_time: g.authenticated_at, amr, acr: g.acr, token_use: 'id' };
    if (g.scope.split(' ').includes('profile')) {
        id.name = g.display_name;
        id.preferred_username = g.username;
    }
    if (nonce !== null)
        id.nonce = nonce;
    return { access: await signRs256(key, kid, access), id: await signRs256(key, kid, id), scope: g.scope, expires: accessTtl };
}
function tokenResponse(tokens: SignedTokens, refresh: string | null, c: string): Response {
    const response = jsonResponse({ access_token: tokens.access, token_type: 'Bearer', expires_in: tokens.expires, scope: tokens.scope, id_token: tokens.id, ...(refresh !== null ? { refresh_token: refresh } : {}) }, 200, c);
    response.headers.set('pragma', 'no-cache');
    return response;
}
async function newRefresh(env: Env, scope: string): Promise<{
    wire: string;
    family: repo.RefreshFamily;
} | null> {
    if (!scope.split(' ').includes('offline_access'))
        return null;
    const wire = randomToken();
    return { wire, family: [uuid(), uuid(), await hmac(secret(env, 'REFRESH_TOKEN_PEPPER'), wire)] };
}
const inactiveSession = (g: repo.TokenGrant, timestamp: number): boolean => g.session_revoked_at !== null || g.session_idle_expires_at <= timestamp || g.session_absolute_expires_at <= timestamp;
async function exchangeCode(ctx: Context, client: repo.OAuthClient, fields: Fields, config: IssuanceConfig): Promise<Response> {
    const { env, correlationId: c } = ctx, [base, kid, key] = config, code = fields.get('code'), uri = fields.get('redirect_uri'), verifier = fields.get('code_verifier');
    if (code === undefined || uri === undefined || verifier === undefined)
        return oauthProblem('invalid_request', 'Missing authorization-code parameter', 400, c);
    if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier))
        return oauthProblem('invalid_grant', 'PKCE verification failed', 400, c);
    const digest = await hmac(secret(env, 'AUTHORIZATION_CODE_PEPPER'), code), g = await repo.authorizationCode(env.DB, digest), timestamp = now(), challenge = base64url(await sha256(verifier));
    if (!g || g.client_id !== client.client_id || g.redirect_uri !== uri || g.expires_at <= timestamp || inactiveSession(g, timestamp) || !timingSafeEqual(challenge, g.code_challenge))
        return oauthProblem('invalid_grant', 'Authorization code is invalid', 400, c);
    const subject = await pairwise(env.DB, env, g, timestamp), sid = await repo.ensureClientSessionId(env.DB, g.client_id, g.identity_session_id, `csid_${crypto.randomUUID()}`, timestamp), refresh = await newRefresh(env, g.scope);
    try {
        await repo.consumeCode(env.DB, g, await sha256(`${client.client_id}\0${code}\0${verifier}`), refresh?.family ?? null, timestamp, timestamp + configSeconds(env, 'REFRESH_TOKEN_TTL_SECONDS', 2592000, 31536000));
    }
    catch {
        return oauthProblem('invalid_grant', (await repo.authorizationCode(env.DB, digest)) ? 'Authorization authority is no longer active' : 'Authorization code was already consumed', 400, c);
    }
    const tokens = await signTokens(key, kid, base, subject, g, sid, g.nonce, timestamp, configSeconds(env, 'TOKEN_TTL_SECONDS', 300, 300));
    return tokenResponse(tokens, refresh?.wire ?? null, c);
}
function activeRefreshAuthority(g: repo.RefreshGrant, timestamp: number, offline: boolean): boolean {
    return g.client_state === 'enabled' && g.principal_state === 'active' && g.family_revoked_at === null &&
        g.token_expires_at > timestamp && g.absolute_expires_at > timestamp && g.session_revoked_at === null &&
        (offline || !inactiveSession(g, timestamp));
}
const invalidRefresh = (c: string): Response => oauthProblem('invalid_grant', 'Refresh token is invalid', 400, c);

async function advanceRefresh(ctx: Context, g: repo.RefreshGrant, previousDigest: Uint8Array,
    successorDigest: Uint8Array, recoverable: boolean, offline: boolean): Promise<Response | null> {
    const { env: { DB: db }, correlationId: c } = ctx;
    const timestamp = now();
    if (g.token_state === 'active') {
        if (!activeRefreshAuthority(g, timestamp, offline))
            return invalidRefresh(c);
        try {
            await repo.rotateRefresh(db, g, uuid(), successorDigest, timestamp, offline);
            return null;
        }
        catch (error) {
            const current = await repo.refreshGrant(db, previousDigest);
            if (!current)
                return invalidRefresh(c);
            if (current.token_state === 'active') {
                if (!activeRefreshAuthority(current, now(), offline))
                    return invalidRefresh(c);
                throw error;
            }
            g = current;
        }
    }
    if (recoverable) {
        const replacement = await repo.refreshReplacement(db, g.refresh_token_id, successorDigest, now(), offline);
        if (replacement)
            return replacement.usable === 1 ? null : invalidRefresh(c);
    }
    await repo.revokeFamilyForReuse(db, g.refresh_token_family_id, now());
    return oauthProblem('invalid_grant', 'Refresh-token reuse detected', 400, c);
}

async function exchangeRefresh(ctx: Context, client: repo.OAuthClient, fields: Fields, config: IssuanceConfig): Promise<Response> {
    const { env, correlationId: c } = ctx, [base, kid, key] = config;
    const wire = fields.get('refresh_token'), attempt = fields.get(REFRESH_ATTEMPT);
    if (wire === undefined)
        return oauthProblem('invalid_request', 'refresh_token is required', 400, c);
    const offline = amailOfflineGrant(client.client_id);
    if (attempt !== undefined && (client.client_type !== 'native' || client.token_endpoint_auth_method !== 'none' || !/^[0-9a-f]{32}$/.test(attempt)))
        return oauthProblem('invalid_request', 'Invalid refresh attempt', 400, c);
    const pepper = secret(env, 'REFRESH_TOKEN_PEPPER');
    const digest = await hmac(pepper, wire);
    const g = await repo.refreshGrant(env.DB, digest);
    if (!g || g.client_id !== client.client_id)
        return invalidRefresh(c);

    // The rotation already commits the replacement link and digest. The same attempt
    // regenerates the same wire token without retaining plaintext or extending the grant.
    const successor = attempt === undefined ? randomToken() :
        base64url(await hmac(pepper, `amail-refresh-successor:v1\0${client.client_id}\0${wire}\0${attempt}`));
    const denied = await advanceRefresh(ctx, g, digest, await hmac(pepper, successor), attempt !== undefined, offline);
    if (denied)
        return denied;

    const timestamp = now();
    const subject = await pairwise(env.DB, env, g, timestamp);
    const sid = await repo.ensureClientSessionId(env.DB, g.client_id, g.identity_session_id, `csid_${crypto.randomUUID()}`, timestamp);
    return tokenResponse(await signTokens(key, kid, base, subject, g, sid, null, timestamp, configSeconds(env, 'TOKEN_TTL_SECONDS', 300, 300)), successor, c);
}
async function exchangeDevice(ctx: Context, client: repo.OAuthClient, fields: Fields, config: IssuanceConfig): Promise<Response> {
    const { env, correlationId: c } = ctx, [base, kid, key] = config;
    if (client.device_authorization_enabled !== 1)
        return oauthProblem('unauthorized_client', 'Device authorization is not enabled for this client', 400, c);
    const wire = fields.get('device_code');
    if (!wire)
        return oauthProblem('invalid_request', 'device_code is required', 400, c);
    const timestamp = now(), poll = await deviceRepo.poll(env.DB, await device.digest(env, 'device-code', wire), client.client_id, timestamp);
    if (!poll)
        return oauthProblem('invalid_grant', 'Device code is invalid for this client', 400, c);
    if (poll.expires_at <= timestamp)
        return oauthProblem('expired_token', 'Device authorization has expired', 400, c);
    if (poll.state === 'denied')
        return oauthProblem('access_denied', 'The user denied this request', 400, c);
    if (poll.state === 'consumed')
        return oauthProblem('invalid_grant', 'Device authorization was already consumed', 400, c);
    if (poll.slow_down !== 0) {
        const response = oauthProblem('slow_down', 'Increase the polling interval by five seconds', 400, c);
        response.headers.set('retry-after', String(poll.poll_interval));
        return response;
    }
    if (poll.state === 'pending')
        return oauthProblem('authorization_pending', 'The user has not approved this request', 400, c);
    const g = await deviceRepo.grant(env.DB, poll.id);
    if (!g)
        return oauthProblem('invalid_grant', 'Device authorization is no longer active', 400, c);
    if (g.client_id !== client.client_id || g.expires_at <= timestamp || inactiveSession(g, timestamp))
        return oauthProblem('invalid_grant', 'The authorizing session is no longer active', 400, c);
    const subject = await pairwise(env.DB, env, g, timestamp), sid = await repo.ensureClientSessionId(env.DB, g.client_id, g.identity_session_id, `csid_${crypto.randomUUID()}`, timestamp), refresh = await newRefresh(env, g.scope);
    // Key availability must be established before consuming this one-shot human authorization.
    const tokens = await signTokens(key, kid, base, subject, g, sid, null, timestamp, configSeconds(env, 'TOKEN_TTL_SECONDS', 300, 300));
    const familyExpires = timestamp + configSeconds(env, 'REFRESH_TOKEN_TTL_SECONDS', 2592000, 31536000);
    const expires = amailOfflineGrant(g.client_id) ? familyExpires : Math.min(familyExpires, g.session_absolute_expires_at);
    if (!await deviceRepo.consume(env.DB, g, refresh?.family ?? null, now(), expires))
        return oauthProblem('invalid_grant', 'Device authorization was consumed or revoked', 400, c);
    console.log('device_authorization_consumed', { correlation_id: c, authorization_id: g.id, client_id: client.client_id });
    return tokenResponse(tokens, refresh?.wire ?? null, c);
}
export async function token(ctx: Context): Promise<Response> {
    const { request, env, correlationId: c } = ctx, config = issuanceConfig(env);
    if (!config)
        return oauthProblem('temporarily_unavailable', 'OIDC issuance is not configured', 503, c);
    let fields: Fields;
    try {
        fields = await readForm(request);
    }
    catch {
        return oauthProblem('invalid_request', 'Malformed token request', 400, c);
    }
    const grant = fields.get('grant_type'), allowed = grant === 'authorization_code' ? ['grant_type', 'code', 'redirect_uri', 'code_verifier', 'client_id', 'client_assertion_type', 'client_assertion'] : grant === GRANT_TYPE ? ['grant_type', 'device_code', 'client_id', 'client_assertion_type', 'client_assertion'] : grant === 'refresh_token' ? ['grant_type', 'refresh_token', REFRESH_ATTEMPT, 'client_id', 'client_assertion_type', 'client_assertion'] : [];
    if (allowed.length && !onlyFields(fields, allowed))
        return oauthProblem('invalid_request', 'Unexpected token parameter', 400, c);
    const id = fields.get('client_id');
    if (id === undefined)
        return oauthProblem('invalid_request', 'client_id is required', 400, c);
    const registered = await repo.client(env.DB, id);
    if (!registered)
        return oauthProblem('invalid_client', 'Client authentication failed', 401, c);
    let client: repo.OAuthClient;
    try {
        client = await authenticateRegisteredClientAt(env.DB, registered, fields, `${config[0]}/v1/oauth/tokens`);
    }
    catch {
        return oauthProblem('invalid_client', 'Client authentication failed', 401, c);
    }
    if (grant === 'authorization_code')
        return exchangeCode(ctx, client, fields, config);
    if (grant === 'refresh_token')
        return exchangeRefresh(ctx, client, fields, config);
    if (grant === GRANT_TYPE)
        return exchangeDevice(ctx, client, fields, config);
    return oauthProblem('unsupported_grant_type', 'Unsupported grant type', 400, c);
}
export async function revoke({ request, env, correlationId: c }: Context): Promise<Response> {
    let fields: Fields;
    try {
        fields = await readForm(request);
    }
    catch {
        return oauthProblem('invalid_request', 'Malformed revocation request', 400, c);
    }
    if (!onlyFields(fields, ['token', 'token_type_hint', 'client_id', 'client_assertion_type', 'client_assertion']))
        return oauthProblem('invalid_request', 'Unexpected revocation parameter', 400, c);
    const id = fields.get('client_id'), wire = fields.get('token');
    if (id === undefined || wire === undefined)
        return oauthProblem('invalid_request', 'token and client_id are required', 400, c);
    try {
        await authenticateClient(env.DB, id, fields, issuer(env));
    }
    catch {
        return oauthProblem('invalid_client', 'Client authentication failed', 401, c);
    }
    await repo.revokeByRefreshDigest(env.DB, await hmac(secret(env, 'REFRESH_TOKEN_PEPPER'), wire), id, now());
    return new Response(null, { status: 200, headers: { 'cache-control': 'no-store', 'x-moesegfault-correlation-id': c } });
}
export async function userinfo({ request, env, correlationId: c }: Context): Promise<Response> {
    const authorization = request.headers.get('authorization'), match = authorization?.match(/^Bearer ([^\t\n\v\f\r ]+)$/i);
    if (!match)
        return bearerError('invalid_token', 'Bearer token is required', 401, c);
    let claims: Claims;
    try {
        claims = await verifyOurJwt(match[1]!, env, true);
    }
    catch {
        return bearerError('invalid_token', 'Access token is invalid', 401, c);
    }
    const scopes = typeof claims.scope === 'string' ? claims.scope.split(' ') : [];
    if (!scopes.includes('openid'))
        return bearerError('insufficient_scope', 'openid scope is required', 403, c);
    const id = audienceOne(claims);
    if (typeof claims.sub !== 'string' || id === null || claims.client_id !== id)
        return bearerError('invalid_token', 'Access token is invalid', 401, c);
    const output: Claims = { sub: claims.sub };
    if (scopes.includes('profile')) {
        const pid = await repo.principalForClientSubject(env.DB, id, claims.sub), profile = pid ? await repository.principal(env.DB, pid) : null;
        if (profile) {
            output.name = profile.display_name;
            output.preferred_username = profile.username;
        }
    }
    return jsonResponse(output, 200, c);
}
export async function logoutGet(ctx: Context): Promise<Response> {
    let fields: Fields;
    try {
        fields = uniqueFields(new URL(ctx.request.url).search.slice(1), 4);
        if (!onlyFields(fields, ['id_token_hint', 'post_logout_redirect_uri', 'state']))
            throw new Error('invalid_request');
    }
    catch {
        return protocolProblem('invalid_request', 'Malformed logout request', 400, ctx.correlationId);
    }
    return logout(ctx, fields);
}
export async function logoutPost(ctx: Context): Promise<Response> {
    let fields: Fields;
    try {
        fields = await readForm(ctx.request);
    }
    catch {
        return protocolProblem('invalid_request', 'Malformed logout request', 400, ctx.correlationId);
    }
    if (!onlyFields(fields, ['id_token_hint', 'post_logout_redirect_uri', 'state']))
        return protocolProblem('invalid_request', 'Unexpected logout parameter', 400, ctx.correlationId);
    return logout(ctx, fields);
}
function legacyUuid(value: string): boolean {
    const normalized = value.startsWith('urn:uuid:') ? value.slice(9) : value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value;
    return /^[0-9a-f]{32}$/i.test(normalized) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalized);
}
async function logout({ request, env, correlationId: c }: Context, fields: Fields): Promise<Response> {
    let client: string | null = null, sid: string | null = null;
    const hint = fields.get('id_token_hint');
    if (hint !== undefined) {
        let claims: Claims | null = null;
        try {
            claims = await verifyOurJwt(hint, env, false);
        }
        catch { /* Invalid ID-token hints fall back to the authoritative current cookie session. */ }
        if (claims) {
            client = audienceOne(claims);
            if (client !== null && typeof claims.sid === 'string') {
                sid = await repo.sessionForClientSid(env.DB, client, claims.sid);
                if (sid === null && legacyUuid(claims.sid))
                    sid = claims.sid;
            }
        }
    }
    sid ??= (await authenticatedSession(request, env))?.session_id ?? null;
    if (sid !== null)
        await repo.logoutSession(env.DB, sid, now());
    const cookie = guard.clearSessionCookie(), uri = fields.get('post_logout_redirect_uri');
    if (uri !== undefined) {
        if (client === null)
            return protocolProblem('invalid_redirect_uri', 'A valid id_token_hint is required for redirect', 400, c);
        if (!await repo.exactPostLogoutRedirect(env.DB, client, uri))
            return protocolProblem('invalid_redirect_uri', 'Post-logout redirect URI is invalid', 400, c);
        const state = fields.get('state');
        return redirect(state === undefined ? uri : appendQuery(uri, [['state', state]]), c, cookie);
    }
    const response = jsonResponse({ logged_out: true }, 200, c);
    response.headers.append('set-cookie', cookie);
    return response;
}
