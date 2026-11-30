import type { Context, Env, Handler } from './types';
import { now, problem, uuid } from './core';
import { base64url, bytes, hmac, secret, sha256, timingSafeEqual, type Bytes } from './crypto';
import * as guard from './guard';

type Caller = 'browser' | 'session';
type ReplayPolicy = 'replayable' | 'secret_result';
interface Lease { recordId: string; digest: Uint8Array }
interface RecordRow {
  idempotency_record_id: string;
  request_digest: Bytes;
  state: string;
  response_status: number | null;
  response_metadata_json: string | null;
  expires_at: number;
}
interface ReplaySnapshot {
  status: number;
  body: string | null;
  content_type: string | null;
  correlation_id: string | null;
  cors: boolean;
  retry_after: number | null;
  clear_session_cookie: boolean;
}
type Gate = { kind: 'execute'; lease: Lease } | { kind: 'replay'; snapshot: ReplaySnapshot } | { kind: 'conflict' } | { kind: 'in_progress' } | { kind: 'unavailable' };
type Boundary = 'ready' | 'defer' | Response;
const TTL = 86400;
const LIMIT = 65536;
const MERGE_PATCH = new Set(['updateSelf', 'updateMyPreferences', 'updateMyContact', 'updateSelfAuthenticator']);
const NO_MEDIA_TYPE = new Set(['scheduleSelfDeletion', 'deleteSelfIdentifier', 'deleteMyContact', 'revokeSelfAuthenticator', 'revokeSelfBinding', 'revokeAllSelfSessions', 'revokeSelfSession']);
const SECRET_FIELDS = new Set(['access_token', 'authorization_uri', 'csrf_token', 'id_token', 'recovery_code', 'recovery_codes', 'refresh_token', 'token']);
const INSERT = "INSERT INTO idempotency_records(idempotency_record_id,caller_fingerprint,operation,idempotency_key,request_digest,state,created_at,expires_at) VALUES(?1,?2,?3,?4,?5,'processing',?6,?7) ON CONFLICT(caller_fingerprint,operation,idempotency_key) DO UPDATE SET idempotency_record_id=excluded.idempotency_record_id,request_digest=excluded.request_digest,state='processing',response_status=NULL,response_metadata_json=NULL,result_reference=NULL,created_at=excluded.created_at,expires_at=excluded.expires_at,completed_at=NULL WHERE idempotency_records.expires_at<=excluded.created_at RETURNING idempotency_record_id";
const SELECT = "SELECT idempotency_record_id,request_digest,state,response_status,response_metadata_json,expires_at FROM idempotency_records WHERE caller_fingerprint=?1 AND operation=?2 AND idempotency_key=?3";
const FINISH = "UPDATE idempotency_records SET state=?2,response_status=?3,response_metadata_json=?4,result_reference=?5,completed_at=?6 WHERE idempotency_record_id=?1 AND request_digest=?7 AND state='processing'";

const boundaryProblem = (ctx: Context, title: string, status = 403, code = 'invalid_request'): Response => problem(status, code, title, ctx.correlationId);
function containsSecret(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsSecret);
  return Object.entries(value).some(([key, item]) => SECRET_FIELDS.has(key) || containsSecret(item));
}
function jsonContentType(value: string): boolean {
  const media = value.split(';')[0]?.trim();
  return media === 'application/json' || media === 'application/problem+json';
}
function validStatus(value: unknown): value is number { return typeof value === 'number' && Number.isInteger(value) && value >= 200 && value <= 599; }
function optionalString(value: unknown): value is string | null | undefined { return value === null || value === undefined || typeof value === 'string'; }
function safeSnapshot(value: unknown): value is ReplaySnapshot {
  if (value === null || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  if (!validStatus(item.status) || !optionalString(item.body) || !optionalString(item.content_type) || !optionalString(item.correlation_id) || typeof item.cors !== 'boolean') return false;
  if (item.clear_session_cookie !== undefined && typeof item.clear_session_cookie !== 'boolean') return false;
  if (item.retry_after !== null && item.retry_after !== undefined && (typeof item.retry_after !== 'number' || !Number.isInteger(item.retry_after) || item.retry_after < 0 || item.retry_after > TTL)) return false;
  if (typeof item.body !== 'string') return true;
  if (new TextEncoder().encode(item.body).length > LIMIT || typeof item.content_type !== 'string' || !jsonContentType(item.content_type)) return false;
  try { return !containsSecret(JSON.parse(item.body)); } catch { return false; }
}
async function capture(response: Response, policy: ReplayPolicy): Promise<ReplaySnapshot | null> {
  if (policy === 'secret_result' && response.status < 400) return null;
  const cookie = response.headers.get('set-cookie');
  if (cookie !== null && cookie !== guard.clearSessionCookie()) return null;
  let body: string | null = null;
  if (response.body !== null) {
    try {
      const data = await boundedBytes(response.clone());
      body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      if (containsSecret(JSON.parse(body))) return null;
    } catch { return null; }
  }
  const media = response.headers.get('content-type'), contentType = media && jsonContentType(media) ? media : null;
  if (body !== null && contentType === null) return null;
  const retry = response.headers.get('retry-after');
  const retryAfter = retry !== null && /^\+?\d+$/.test(retry) && Number(retry) <= 0xffffffff ? Number(retry) : null;
  return { status: response.status, body, content_type: contentType, correlation_id: response.headers.get('x-moesegfault-correlation-id'), cors: response.headers.has('access-control-allow-origin'), retry_after: retryAfter, clear_session_cookie: cookie !== null };
}
function replay(snapshot: ReplaySnapshot): Response {
  const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  if (typeof snapshot.content_type === 'string') {
    if (!jsonContentType(snapshot.content_type)) throw new Error('invalid stored idempotency content type');
    headers.set('content-type', snapshot.content_type);
  }
  if (typeof snapshot.correlation_id === 'string') headers.set('x-moesegfault-correlation-id', snapshot.correlation_id);
  if (snapshot.retry_after !== null && snapshot.retry_after !== undefined) headers.set('retry-after', String(snapshot.retry_after));
  if (snapshot.clear_session_cookie) headers.set('set-cookie', guard.clearSessionCookie());
  // Credentialed CORS belongs to the outer fetch boundary, including replayed responses.
  return new Response(snapshot.body ?? null, { status: snapshot.status, headers });
}
class TooLarge extends Error {}
async function boundedBytes(request: Request | Response): Promise<Uint8Array> {
  if (Number(request.headers.get('content-length')) > LIMIT) throw new TooLarge();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > LIMIT) {
        // Awaiting cancellation of one tee branch can wait forever for the original request.
        void reader.cancel().catch(() => undefined);
        throw new TooLarge();
      }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}
export async function requestDigest(request: Request): Promise<Uint8Array> {
  const url = new URL(request.url), withoutFragment = url.href.split('#')[0]!;
  const resource = url.pathname + (withoutFragment.includes('?') ? `?${url.search.slice(1)}` : '');
  const encoder = new TextEncoder();
  const frames = [request.method, resource, (request.headers.get('content-type') ?? '').trim().replace(/[A-Z]/g, value => value.toLowerCase())].map(value => encoder.encode(value));
  const domain = encoder.encode('moesegfault-idempotency-request-v1\0');
  const body = await boundedBytes(request.clone());
  const output = new Uint8Array(domain.length + body.length + frames.reduce((sum, frame) => sum + 8 + frame.length, 0));
  output.set(domain);
  let offset = domain.length;
  for (const frame of frames) {
    new DataView(output.buffer).setBigUint64(offset, BigInt(frame.length), false);
    offset += 8; output.set(frame, offset); offset += frame.length;
  }
  output.set(body, offset);
  return sha256(output);
}
async function callerFingerprint(request: Request, env: Env, caller: Caller): Promise<string | null> {
  const wire = guard.cookie(request, caller === 'browser' ? guard.BROWSER_COOKIE : guard.SESSION_COOKIE);
  if (wire === null) return null;
  const prefix = caller === 'browser' ? 'browser' : 'session';
  const pepper = secret(env, caller === 'browser' ? 'TRANSACTION_PEPPER' : 'SESSION_PEPPER');
  return `${prefix}:${base64url(await hmac(pepper, `idempotency/${prefix}/${wire}`))}`;
}
async function browserPreclaim(ctx: Context, operation: string): Promise<Boundary> {
  const { request, env, params } = ctx;
  const pepper = secret(env, 'TRANSACTION_PEPPER');
  let valid: boolean;
  if (['completeRegistrationTransaction', 'completeAuthenticationTransaction', 'completeRecoveryTransaction'].includes(operation)) {
    const id = params.id;
    if (!id) return 'defer';
    const recovery = operation === 'completeRecoveryTransaction';
    const query = recovery ? "SELECT csrf_digest,browser_binding_digest FROM recovery_transactions WHERE transaction_id=?1" : "SELECT kind,csrf_digest,browser_binding_digest FROM webauthn_transactions WHERE transaction_id=?1";
    const transaction = await env.DB.withSession('first-primary').prepare(query).bind(id).first<{ kind?: string; csrf_digest: Bytes; browser_binding_digest: Bytes }>();
    if (!transaction) return 'defer';
    if (['authenticator_addition', 'step_up'].includes(transaction.kind ?? '') && guard.cookie(request, guard.SESSION_COOKIE) === null) return 'defer';
    valid = await guard.validateTransactionSecrets(request, transaction.csrf_digest, transaction.browser_binding_digest, pepper);
  } else {
    valid = await guard.validateBrowserCsrf(request, secret(env, 'CSRF_PEPPER'));
  }
  return valid ? 'ready' : boundaryProblem(ctx, 'CSRF validation failed');
}
async function preclaim(ctx: Context, operation: string, caller: Caller): Promise<Boundary> {
  const { request, env } = ctx;
  if (!guard.allowedOriginFor(env, request.headers.get('origin'), caller === 'browser' ? 'login_only' : 'paired_frontends')) return boundaryProblem(ctx, 'Origin is not allowed');
  if (!guard.fetchSiteAllowed(request.headers.get('sec-fetch-site'))) return boundaryProblem(ctx, 'Invalid browser request context');
  const media = MERGE_PATCH.has(operation) ? 'application/merge-patch+json' : NO_MEDIA_TYPE.has(operation) ? null : 'application/json';
  if (media !== null && request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== media) return boundaryProblem(ctx, 'JSON content type is required', 415);
  if (!request.headers.has('x-moesegfault-csrf')) return boundaryProblem(ctx, 'CSRF validation failed');
  if (caller === 'browser') return browserPreclaim(ctx, operation);
  const wire = guard.cookie(request, guard.SESSION_COOKIE);
  if (wire === null) return 'defer';
  return await guard.validateSessionCsrf(request, wire, secret(env, 'CSRF_PEPPER')) ? 'ready' : boundaryProblem(ctx, 'CSRF validation failed');
}
async function begin(db: D1Database, fingerprint: string, operation: string, key: string, digest: Uint8Array, timestamp: number): Promise<Gate> {
  const id = uuid(), session = db.withSession('first-primary');
  const claimed = await session.prepare(INSERT).bind(id, fingerprint, operation, key, digest, timestamp, timestamp + TTL).first<string>('idempotency_record_id');
  if (claimed === id) return { kind: 'execute', lease: { recordId: id, digest } };
  const row = await session.prepare(SELECT).bind(fingerprint, operation, key).first<RecordRow>();
  if (!row) throw new Error('idempotency claim disappeared');
  if (row.expires_at <= timestamp) throw new Error('expired idempotency record was not reclaimed');
  if (bytes(row.request_digest).length !== 32 || !timingSafeEqual(row.request_digest, digest)) return { kind: 'conflict' };
  if (row.state === 'processing') return { kind: 'in_progress' };
  if (row.state !== 'completed' && row.state !== 'failed') throw new Error(`invalid idempotency state for record ${row.idempotency_record_id}`);
  if (!validStatus(row.response_status) || !row.response_metadata_json) return { kind: 'unavailable' };
  try {
    const snapshot: unknown = JSON.parse(row.response_metadata_json);
    return safeSnapshot(snapshot) && snapshot.status === row.response_status ? { kind: 'replay', snapshot } : { kind: 'unavailable' };
  } catch { return { kind: 'unavailable' }; }
}
async function finish(db: D1Database, lease: Lease, status: number, snapshot: ReplaySnapshot | null): Promise<void> {
  const result = await db.prepare(FINISH).bind(lease.recordId, status >= 400 ? 'failed' : 'completed', status, snapshot === null ? null : JSON.stringify(snapshot), snapshot === null ? 'unavailable' : null, now(), lease.digest).run();
  if (result.meta.changes !== 1) throw new Error('idempotency completion lost record ownership');
}
export async function run(ctx: Context, operation: string, caller: Caller, policy: ReplayPolicy, handler: Handler): Promise<Response> {
  const key = ctx.request.headers.get('idempotency-key');
  if (key === null) return boundaryProblem(ctx, 'Idempotency-Key is required', 400);
  if (!guard.validIdempotencyKey(key)) return boundaryProblem(ctx, 'Invalid Idempotency-Key', 400);
  const boundary = await preclaim(ctx, operation, caller);
  if (boundary instanceof Response) return boundary;
  if (boundary === 'defer') return handler(ctx);
  let digest: Uint8Array;
  try { digest = await requestDigest(ctx.request); }
  catch (error) { if (error instanceof TooLarge) return boundaryProblem(ctx, 'Request body is too large', 413); throw error; }
  const fingerprint = await callerFingerprint(ctx.request, ctx.env, caller);
  if (fingerprint === null) return handler(ctx);
  const gate = await begin(ctx.env.DB, fingerprint, operation, key, digest, now());
  if (gate.kind === 'replay') return replay(gate.snapshot);
  if (gate.kind === 'conflict') return boundaryProblem(ctx, 'Idempotency key was used for a different request', 409, 'idempotency_conflict');
  if (gate.kind === 'unavailable') return boundaryProblem(ctx, 'The one-time result cannot be replayed', 409, 'idempotency_result_unavailable');
  if (gate.kind === 'in_progress') {
    const response = boundaryProblem(ctx, 'The original request is still processing', 409, 'idempotency_in_progress');
    response.headers.set('retry-after', '1'); return response;
  }
  const lease = gate.lease;
  try {
    const response = await handler(ctx);
    const snapshot = await capture(response, policy);
    try { await finish(ctx.env.DB, lease, response.status, snapshot); }
    catch (error) { console.error('idempotency_completion_failed', { operation, record_id: lease.recordId, error: String(error) }); }
    return response;
  } catch (error) {
    try { await finish(ctx.env.DB, lease, 500, null); }
    catch (completionError) { console.error('idempotency_failure_completion_failed', { operation, record_id: lease.recordId, error: String(completionError) }); }
    throw error;
  }
}
export async function purgeExpired(db: D1Database, timestamp: number, limit: number): Promise<number> {
  const result = await db.prepare("DELETE FROM idempotency_records WHERE idempotency_record_id IN (SELECT idempotency_record_id FROM idempotency_records WHERE expires_at<=?1 ORDER BY expires_at,idempotency_record_id LIMIT ?2)").bind(timestamp, Math.max(1, Math.min(1000, Math.trunc(limit)))).run();
  return result.meta.changes;
}
