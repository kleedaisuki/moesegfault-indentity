import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {test} from 'node:test';

const reference = process.env.IDENTITY_REFERENCE_URL;
const candidate = process.env.IDENTITY_CANDIDATE_URL;
const enabled = Boolean(reference && candidate);
const origin = 'http://localhost:5173';
const browser = 'identity-parity-fixed-browser-secret';
const session = 'identity-parity-fixed-session-secret';
const csrf = (secret: string): string => createHmac('sha256', 'parity-csrf-pepper').update(secret).digest('base64url');
const headers = [
  'content-type', 'cache-control', 'access-control-allow-origin',
  'access-control-allow-credentials', 'access-control-expose-headers',
  'access-control-allow-methods', 'access-control-allow-headers',
  'access-control-max-age', 'vary', 'www-authenticate', 'set-cookie', 'retry-after',
];

type Json = null | boolean | number | string | Json[] | {[key: string]: Json};
type Snapshot = {status: number; headers: Record<string, string | null>; body: Json};

function normalized(value: Json, key = ''): Json {
  if (key === 'correlation_id') {
    assert.match(String(value), /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i);
    return '<correlation-id>';
  }
  if (key === 'csrf_expires_at' || key === 'last_seen_at' || key === 'updated_at' || key === 'verified_at' && value !== null) {
    assert.ok(Number.isFinite(Date.parse(String(value))), `Invalid ${key}: ${String(value)}`);
    return '<runtime-timestamp>';
  }
  if (Array.isArray(value)) return value.map(item => normalized(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, normalized(item, name)]));
  return value;
}

async function snapshot(base: string, path: string, init: RequestInit = {}): Promise<Snapshot> {
  const response = await fetch(`${base}${path}`, {...init, redirect: 'manual', signal: AbortSignal.timeout(15000)});
  const text = await response.text();
  let body: Json = text;
  if (response.headers.get('content-type')?.includes('json') && text) body = JSON.parse(text) as Json;
  return {status: response.status, headers: Object.fromEntries(headers.map(name => [name, response.headers.get(name)])), body: normalized(body)};
}

async function parity(path: string, init: RequestInit = {}): Promise<Snapshot> {
  const expected = await snapshot(reference!, path, init);
  const actual = await snapshot(candidate!, path, init);
  assert.deepEqual(actual, expected, `${init.method ?? 'GET'} ${path}`);
  return actual;
}

const publicPaths = ['/healthz', '/v1/meta/capabilities', '/v1/registration-policy', '/v1/binding-providers', '/.well-known/openid-configuration', '/.well-known/jwks.json'];
for (const path of publicPaths) test(`public contract: ${path}`, {skip: !enabled && 'Set IDENTITY_REFERENCE_URL and IDENTITY_CANDIDATE_URL'}, async () => {
  await parity(path);
  await parity(path, {headers: {origin}});
});

test('browser context retains the existing browser binding and CSRF derivation', {skip: !enabled}, async () => {
  const result = await parity('/v1/browser-context', {headers: {origin, cookie: `__Host-identity_browser=${browser}`}});
  assert.equal(result.status, 200);
  assert.equal((result.body as Record<string, Json>).csrf_token, csrf(browser));
  await parity('/v1/browser-context');
  await parity('/v1/browser-context', {headers: {origin: 'https://foreign.example'}});
});

test('CORS preflight preserves credentials, methods, headers and disallowed-origin behavior', {skip: !enabled}, async () => {
  await parity('/v1/me', {method: 'OPTIONS', headers: {origin, 'access-control-request-method': 'PATCH'}});
  await parity('/v1/me', {method: 'OPTIONS', headers: {origin: 'https://foreign.example'}});
});

test('router fallback preserves unknown paths, unsupported methods and trailing slashes', {skip: !enabled}, async () => {
  for (const [method, path, status] of [['GET', '/missing', 404], ['HEAD', '/healthz', 405], ['POST', '/healthz', 405], ['GET', '/healthz/', 404], ['GET', '/v1/me/', 404]] as const) {
    assert.equal((await parity(path, {method})).status, status);
  }
});

const accountPaths = ['/v1/me', '/v1/principals/self', '/v1/me/contacts', '/v1/me/security', '/v1/me/preferences', '/v1/me/authorizations', '/v1/principals/self/identifiers', '/v1/principals/self/authenticators', '/v1/principals/self/sessions', '/v1/principals/self/recovery-codes', '/v1/principals/self/bindings'];
for (const path of accountPaths) test(`account contract: ${path}`, {skip: !enabled}, async () => {
  await parity(path, {headers: {origin}});
  const result = await parity(path, {headers: {origin, cookie: `__Host-identity_session=${session}`}});
  assert.equal(result.status, path.endsWith('/recovery-codes') ? 404 : 200);
});

test('anonymous mutation guard ordering and malformed JSON', {skip: !enabled}, async () => {
  const valid: Record<string, string> = {origin, cookie: `__Host-identity_browser=${browser}`, 'content-type': 'application/json', 'x-moesegfault-csrf': csrf(browser)};
  const cases: [string, Record<string, string>][] = [
    ['valid-boundary', valid],
    ['same-site', {...valid, 'sec-fetch-site': 'same-site'}],
    ['cross-site', {...valid, 'sec-fetch-site': 'cross-site'}],
    ['foreign-origin', {...valid, origin: 'https://foreign.example'}],
    ['missing-origin', {...valid, origin: ''}],
    ['invalid-csrf', {...valid, 'x-moesegfault-csrf': 'invalid'}],
    ['wrong-content-type', {...valid, 'content-type': 'text/plain'}],
  ];
  for (const [name, current] of cases) await parity('/v1/password/authentications', {method: 'POST', headers: {...current, 'idempotency-key': `parity-boundary-${name}`}, body: '{"malformed":}'});
});

test('OAuth disabled failures remain protocol-specific', {skip: !enabled}, async () => {
  for (const path of ['/v1/oauth/tokens', '/v1/oauth/revocations', '/v1/oauth/device-authorizations']) await parity(path, {method: 'POST', body: new URLSearchParams({grant_type: 'unsupported', client_id: 'unknown'})});
  for (const path of ['/v1/oauth/authorizations', '/v1/oidc/user-claims', '/v1/oidc/logout-requests']) await parity(path);
});

test('external binding management preserves the recent-Passkey boundary', {skip: !enabled}, async () => {
  const common = {origin, cookie: `__Host-identity_session=${session}`, 'x-moesegfault-csrf': csrf(session)};
  assert.equal((await parity('/v1/binding-providers', {headers: common})).status, 200);
  const creation: RequestInit = {method: 'POST', headers: {...common, 'content-type': 'application/json', 'idempotency-key': 'parity-binding-create-0001'}, body: JSON.stringify({provider_id: 'unknown'})};
  assert.equal((await parity('/v1/binding-transactions', creation)).status, 401);
  const deletion: RequestInit = {method: 'DELETE', headers: {...common, 'idempotency-key': 'parity-binding-revoke-0001'}};
  assert.equal((await parity('/v1/principals/self/bindings/01950000-0000-7000-8000-000000000003', deletion)).status, 401);
});

test('contact edit preserves verification, promotes within kind and deletes idempotently', {skip: !enabled}, async () => {
  const first = '/v1/me/contacts/01950000-0000-7000-8000-000000000001';
  const second = '/v1/me/contacts/01950000-0000-7000-8000-000000000002';
  const common = {origin, cookie: `__Host-identity_session=${session}`, 'x-moesegfault-csrf': csrf(session)};
  async function edit(path: string, key: string, data: unknown): Promise<Snapshot> {
    return parity(path, {method: 'PATCH', headers: {...common, 'content-type': 'application/merge-patch+json', 'idempotency-key': key}, body: JSON.stringify(data)});
  }
  const preserved = await edit(first, 'parity-contact-same-0001', {email: 'parity@example.test'});
  assert.equal(preserved.status, 200);
  assert.equal((preserved.body as Record<string, Json>).verification_state, 'verified');
  const promoted = await edit(second, 'parity-contact-promote-0001', {is_primary: true});
  assert.equal(promoted.status, 200);
  assert.equal((promoted.body as Record<string, Json>).is_primary, true);
  assert.equal((await edit(first, 'parity-contact-change-0001', {email: 'changed@example.test'})).status, 200);
  await parity('/v1/me/contacts', {headers: common});
  assert.equal((await edit('/v1/me/contacts/01950000-0000-7000-8000-000000000099', 'parity-contact-foreign-0001', {is_primary: true})).status, 404);
  const deletion: RequestInit = {method: 'DELETE', headers: {...common, 'idempotency-key': 'parity-contact-delete-0001'}};
  assert.equal((await parity(second, deletion)).status, 204);
  assert.equal((await parity(second, deletion)).status, 204);
  await parity('/v1/me/contacts', {headers: common});
});

test('profile edit, readback and idempotent replay use the existing authenticated session', {skip: !enabled}, async () => {
  const init: RequestInit = {method: 'PATCH', headers: {origin, cookie: `__Host-identity_session=${session}`, 'content-type': 'application/merge-patch+json', 'x-moesegfault-csrf': csrf(session), 'idempotency-key': 'parity-profile-edit-0001'}, body: JSON.stringify({display_name: '可莉 · TypeScript', bio: 'Identity parity fixture'})};
  assert.equal((await parity('/v1/me', init)).status, 200);
  assert.equal((await parity('/v1/me', init)).status, 200);
  await parity('/v1/me', {headers: {origin, cookie: `__Host-identity_session=${session}`}});
  await parity('/v1/me', {...init, body: JSON.stringify({display_name: 'different request'})});
});

test('contact verification keeps durable retry, cooldown, code attempts, atomic success and expiry', {skip: !enabled}, async () => {
  const common = {origin, cookie: `__Host-identity_session=${session}`, 'content-type': 'application/json', 'x-moesegfault-csrf': csrf(session)};
  const starting = '/v1/me/contacts/01950000-0000-7000-8000-000000000001/verification-transactions';
  const startInit: RequestInit = {method: 'POST', headers: {...common, 'idempotency-key': 'parity-email-start-0001'}, body: '{}'};
  const started: Record<string, Snapshot> = {};
  for (const [label, base] of [['reference', reference!], ['candidate', candidate!]]) {
    const value = await snapshot(base, starting, startInit);
    assert.equal(value.status, 201);
    const body = value.body as Record<string, Json>;
    assert.match(String(body.transaction_id), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    const remaining = Date.parse(String(body.expires_at)) - Date.now();
    assert.ok(remaining > 500000 && remaining <= 600000);
    assert.deepEqual(await snapshot(base, starting, startInit), value, 'Idempotency replays the same delivery transaction');
    started[label] = {...value, body: {...body, transaction_id: '<new-transaction>', expires_at: '<runtime-expiry>'}};
  }
  assert.deepEqual(started.candidate, started.reference);
  assert.equal((await parity(starting, {...startInit, headers: {...common, 'idempotency-key': 'parity-email-cooldown-0001'}})).status, 429);
  const completion = '/v1/me/contacts/01950000-0000-7000-8000-000000000004/verification-transactions/01950000-0000-7000-8000-000000000100/completion';
  const completeInit: RequestInit = {method: 'POST', headers: {...common, 'idempotency-key': 'parity-email-complete-0001'}, body: '{"code":"31415926"}'};
  assert.equal((await parity(completion, {...completeInit, headers: {...common, 'idempotency-key': 'parity-email-wrong-0001'}, body: '{"code":"00000000"}'})).status, 400);
  const completed = await parity(completion, completeInit);
  assert.equal(completed.status, 200);
  assert.equal((completed.body as Record<string, Json>).verification_state, 'verified');
  assert.equal((await parity(completion, completeInit)).status, 200);
  assert.equal((await parity(completion, {...completeInit, headers: {...common, 'idempotency-key': 'parity-email-consumed-0001'}})).status, 410);
  assert.equal((await parity('/v1/me/contacts/01950000-0000-7000-8000-000000000005/verification-transactions/01950000-0000-7000-8000-000000000101/completion', {...completeInit, headers: {...common, 'idempotency-key': 'parity-email-expired-0001'}})).status, 410);
});
