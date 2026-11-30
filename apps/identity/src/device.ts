import type { Context, Env } from './types';
import { now, readJson, uuid } from './core';
import { hmac, secret } from './crypto';
import * as guard from './guard';
import * as oauth from './oauth';
import * as oauthRepository from './oauth-repository';
import * as repo from './device-repository';

export const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const LIFETIME = 600;
const USER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export async function start({ request, env, correlationId }: Context): Promise<Response> {
  const config = oauth.issuanceConfig(env);
  if (!config) return oauth.oauthProblem('temporarily_unavailable', 'OIDC issuance is not configured', 503, correlationId);
  let fields: Map<string, string>;
  try {
    fields = await oauth.readForm(request);
    if (!oauth.onlyFields(fields, ['client_id', 'scope', 'client_assertion_type', 'client_assertion'])) return invalidRequest(correlationId);
  } catch { return invalidRequest(correlationId); }
  const clientId = fields.get('client_id');
  if (clientId === undefined) return invalidRequest(correlationId);
  let client;
  try {
    client = await oauth.authenticateClientAt(env.DB, clientId, fields, `${config[0]}/v1/oauth/device-authorizations`);
  } catch { return oauth.oauthProblem('invalid_client', 'Client authentication failed', 401, correlationId); }
  if (client.device_authorization_enabled !== 1) return oauth.oauthProblem('unauthorized_client', 'Device authorization is not enabled for this client', 400, correlationId);
  const ip = request.headers.get('cf-connecting-ip');
  if (ip !== null) {
    const bucket = await digest(env, 'creation', `${clientId}:${ip}`);
    if (!await repo.reserveAttempt(env.DB, bucket, now(), 600, 1000)) {
      const response = oauth.oauthProblem('slow_down', 'Too many device authorization requests; retry later', 429, correlationId);
      response.headers.set('retry-after', String(600 - now() % 600));
      return response;
    }
  }
  const scope = oauth.canonicalScopes(fields.get('scope') ?? 'openid');
  if (!scope || !scope.split(' ').includes('openid')) return oauth.oauthProblem('invalid_scope', 'openid scope is required', 400, correlationId);
  if (!await oauthRepository.scopesAllowed(env.DB, clientId, scope.split(' '))) return oauth.oauthProblem('invalid_scope', 'The requested scopes are not registered for this client', 400, correlationId);
  const deviceCode = oauth.randomSecret();
  const userCode = randomUserCode();
  const time = now();
  await repo.insert(env.DB, uuid(), await digest(env, 'device-code', deviceCode), await digest(env, 'user-code', userCode), clientId, scope, time, time + LIFETIME);
  const formattedCode = formattedUserCode(userCode);
  const verificationUri = `${oauth.loginOrigin(env)}/device`;
  const complete = new URL(verificationUri);
  complete.searchParams.append('user_code', formattedCode);
  return oauth.jsonResponse({ device_code: deviceCode, user_code: formattedCode, verification_uri: verificationUri, verification_uri_complete: complete.toString(), expires_in: LIFETIME, interval: 5 }, 200, correlationId);
}

export async function lookup(context: Context): Promise<Response> {
  const { request, env, correlationId } = context;
  const session = await browserSession(context);
  if (session instanceof Response) return session;
  const input = await readDeviceJson(request, false);
  if (!input) return invalidRequest(correlationId);
  if (!await repo.reserveAttempt(env.DB, await digest(env, 'verification-lookup', session.principal_id), now(), 3600, 100)) return verificationLimited(correlationId);
  const code = normalizeUserCode(input.user_code);
  if (!code) return invalidCode(correlationId);
  const found = await repo.lookup(env.DB, await digest(env, 'user-code', code), now());
  if (!found) return invalidCode(correlationId);
  if (found.expires_at <= now()) return expired(correlationId);
  if (found.state !== 'pending') return invalidCode(correlationId);
  return oauth.jsonResponse({ user_code: formattedUserCode(code), client_id: found.client_id, client_name: found.client_name, scope: found.scope, state: found.state, expires_in: found.expires_at - now() }, 200, correlationId);
}

export async function decide(context: Context): Promise<Response> {
  const { request, env, correlationId } = context;
  const session = await browserSession(context);
  if (session instanceof Response) return session;
  const input = await readDeviceJson(request, true);
  if (!input || !input.decision) return invalidRequest(correlationId);
  if (!await repo.reserveAttempt(env.DB, await digest(env, 'verification-decision', session.principal_id), now(), 3600, 100)) return verificationLimited(correlationId);
  const code = normalizeUserCode(input.user_code);
  if (!code) return invalidCode(correlationId);
  const codeDigest = await digest(env, 'user-code', code);
  const found = await repo.lookup(env.DB, codeDigest, now());
  if (!found) return invalidCode(correlationId);
  if (found.expires_at <= now()) return expired(correlationId);
  if (!await repo.decide(env.DB, codeDigest, session.principal_id, session.session_id, input.decision, now())) return invalidCode(correlationId);
  console.log(`device_authorization_decided correlation_id=${correlationId} authorization_id=${found.id} client_id=${found.client_id} decision=${input.decision}`);
  return oauth.jsonResponse({ state: input.decision === 'approve' ? 'approved' : 'denied' }, 200, correlationId);
}

async function browserSession({ request, env, correlationId }: Context) {
  if (guard.validateBrowserMutation(request, env)) return oauth.oauthProblem('access_denied', 'Browser origin or request validation failed', 403, correlationId);
  const session = await oauth.authenticatedSession(request, env);
  if (!session) return oauth.oauthProblem('login_required', 'Sign in before reviewing the device request', 401, correlationId);
  const wire = guard.cookie(request, guard.SESSION_COOKIE) ?? '';
  if (!await guard.validateSessionCsrf(request, wire, secret(env, 'CSRF_PEPPER'))) return oauth.oauthProblem('access_denied', 'Session CSRF validation failed', 403, correlationId);
  return session;
}

interface DeviceInput { user_code: string; decision?: 'approve' | 'deny' }
async function readDeviceJson(request: Request, decision: boolean): Promise<DeviceInput | null> {
  try {
    const input = await readJson<unknown>(request, 1024);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    if (typeof record.user_code !== 'string') return null;
    const allowed = decision ? ['user_code', 'decision'] : ['user_code'];
    if (Object.keys(record).some(key => !allowed.includes(key))) return null;
    if (decision && record.decision !== 'approve' && record.decision !== 'deny') return null;
    return record as unknown as DeviceInput;
  } catch { return null; }
}

export async function digest(env: Env, purpose: string, value: string): Promise<Uint8Array> {
  return hmac(secret(env, 'AUTHORIZATION_CODE_PEPPER'), `${purpose}:${value}`);
}

export function randomUserCode(): string {
  let code = '';
  // Rejection sampling retains the Rust generator's uniform distribution.
  while (code.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte >= Math.floor(256 / USER_ALPHABET.length) * USER_ALPHABET.length) continue;
      code += USER_ALPHABET[byte % USER_ALPHABET.length];
      if (code.length === 8) return code;
    }
  }
  return code;
}

export function normalizeUserCode(input: string): string | null {
  const value = input.replace(/[\t\n\f\r -]/g, '').replace(/[a-z]/g, character => character.toUpperCase());
  return value.length === 8 && Array.from(value).every(character => USER_ALPHABET.includes(character)) ? value : null;
}
export function formattedUserCode(code: string): string { return `${code.slice(0, 4)}-${code.slice(4)}`; }
function invalidRequest(correlationId: string): Response { return oauth.oauthProblem('invalid_request', 'Malformed device authorization request', 400, correlationId); }
function invalidCode(correlationId: string): Response { return oauth.oauthProblem('invalid_grant', 'The device code is invalid or has already been decided', 400, correlationId); }
function expired(correlationId: string): Response { return oauth.oauthProblem('expired_token', 'The device authorization has expired; start again on your device', 400, correlationId); }
function verificationLimited(correlationId: string): Response {
  const response = oauth.oauthProblem('slow_down', 'Too many device verification attempts; try again in the next hour', 429, correlationId);
  response.headers.set('retry-after', String(3600 - now() % 3600));
  return response;
}
