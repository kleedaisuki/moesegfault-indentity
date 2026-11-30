import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import type { Context, Env } from './types';
import { now, uuid } from './core';
import { base64url, unbase64url, sha256, hmac, timingSafeEqual, randomToken, secret, parseJwt, verifyJwtSignature } from './crypto';
import * as repo from './binding-repository';

const KEY = 'BINDING_PKCE_AEAD_KEY_V1';
const encoder = new TextEncoder();
interface Provider extends repo.RegistryProvider { discovery_endpoint: string; client_secret_binding: string; allowed_signing_algorithms: string[]; enabled: boolean }
interface ProtectedTransaction { provider_state: string; pkce_verifier: string; oidc_nonce: string }
class ProviderFailure extends Error {
  constructor(readonly temporary: boolean, reason: string) { super(reason); }
}
const fail = (reason: string): never => { throw new ProviderFailure(false, reason); };
const temporary = (reason: string): never => { throw new ProviderFailure(true, reason); };
const dateTime = (seconds: number): string => new Date(seconds * 1000).toISOString().replace('.000Z','Z');
const loginOrigin = (env: Env): string => typeof env.LOGIN_ORIGIN === 'string' ? env.LOGIN_ORIGIN : 'https://login.moesegfault.dev';
const accountOrigin = (env: Env): string => typeof env.ACCOUNT_ORIGIN === 'string' ? env.ACCOUNT_ORIGIN : 'https://account.moesegfault.dev';
function response(ctx: Context, value: unknown, status = 200): Response {
  const headers = new Headers({'cache-control':'no-store','access-control-allow-origin':loginOrigin(ctx.env),'access-control-allow-credentials':'true',vary:'Origin','x-moesegfault-correlation-id':ctx.correlationId});
  if (status !== 204) headers.set('content-type','application/json');
  return new Response(status === 204 ? null : JSON.stringify(value), {status,headers});
}
function problem(ctx: Context, code: string, title: string, status: number): Response {
  return new Response(JSON.stringify({type:`https://identity.moesegfault.dev/problems/${code}`,title,status,error_code:code,correlation_id:ctx.correlationId}),{status,headers:{'content-type':'application/problem+json','cache-control':'no-store','x-moesegfault-correlation-id':ctx.correlationId}});
}
const unavailable = (ctx: Context): Response => problem(ctx,'service_unavailable','External identity providers are not available',503);
function validHttps(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) throw new Error('Invalid configured HTTPS URL');
  return url;
}
function providerRegistry(env: Env): Provider[] {
  const wire = env.BINDING_PROVIDERS_JSON;
  if (wire === undefined) return [];
  if (typeof wire !== 'string') throw new Error('Invalid provider registry');
  const parsed: unknown = JSON.parse(wire);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some(key => key !== 'providers')) throw new Error('Invalid provider registry');
  const providers = (parsed as {providers?:unknown}).providers ?? [];
  if (!Array.isArray(providers) || providers.length > 16) throw new Error('Invalid provider registry');
  const ids = new Set<string>(), issuers = new Set<string>();
  const known = ['provider_id','display_name','issuer','discovery_endpoint','authorization_endpoint','token_endpoint','jwks_uri','client_id','client_secret_binding','scope','allowed_signing_algorithms','policy_revision','authentication_enabled','enabled'];
  return providers.map((input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key=>!known.includes(key))) throw new Error('Invalid provider configuration');
    const provider = {...input,authentication_enabled:(input as Provider).authentication_enabled ?? false,enabled:(input as Provider).enabled ?? false} as Provider;
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(provider.provider_id) || typeof provider.display_name !== 'string' || !provider.display_name.trim() || [...provider.display_name].length > 80 || typeof provider.client_id !== 'string' || !provider.client_id || encoder.encode(provider.client_id).length > 255 || !/^[A-Z0-9_]{1,128}$/.test(provider.client_secret_binding) || provider.client_secret_binding !== `BINDING_PROVIDER_${provider.provider_id.replace(/-/g,'_').toUpperCase()}_CLIENT_SECRET` || !Number.isSafeInteger(provider.policy_revision) || provider.policy_revision < 1 || typeof provider.scope !== 'string' || encoder.encode(provider.scope).length > 512 || !provider.scope.split(/[\t\n\f\r ]+/).includes('openid') || !Array.isArray(provider.allowed_signing_algorithms) || !provider.allowed_signing_algorithms.length || provider.allowed_signing_algorithms.some(alg=>alg!=='RS256' && alg!=='ES256') || typeof provider.enabled !== 'boolean' || typeof provider.authentication_enabled !== 'boolean') throw new Error('Invalid provider configuration');
    for (const field of ['issuer','discovery_endpoint','authorization_endpoint','token_endpoint','jwks_uri'] as const) validHttps(provider[field]);
    if (new URL(provider.issuer).search || ids.has(provider.provider_id) || issuers.has(provider.issuer)) throw new Error('Invalid provider configuration');
    ids.add(provider.provider_id); issuers.add(provider.issuer);
    return provider;
  });
}
export function isEnabled(env: Env): boolean {
  try { return typeof env[KEY] === 'string' && providerRegistry(env).some(provider => provider.enabled && typeof env[provider.client_secret_binding] === 'string'); } catch { return false; }
}
function cookie(request: Request, name: string): string | null {
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) { const index = pair.indexOf('='); if (pair.slice(0,index).trim() === name) return pair.slice(index+1); }
  return null;
}
async function authenticatedSession(ctx: Context, recentPasskey: boolean): Promise<repo.StepUpSession | null> {
  const wire = cookie(ctx.request,'__Host-identity_session');
  if (!wire) return null;
  const digest = await hmac(secret(ctx.env,'SESSION_PEPPER'),wire), time = now();
  return recentPasskey ? repo.recentPasskeySession(ctx.env.DB,digest,time,time-300) : repo.currentSession(ctx.env.DB,digest,time);
}
async function mutationBoundary(ctx: Context, json: boolean): Promise<Response | null> {
  const { request, env } = ctx;
  if (json && Number(request.headers.get('content-length')) > 65536) return problem(ctx,'invalid_request','Request body is too large',413);
  const origin = request.headers.get('origin');
  if (origin !== loginOrigin(env) && origin !== accountOrigin(env)) return problem(ctx,'invalid_request','Origin is not allowed',403);
  if (json && request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return problem(ctx,'invalid_request','JSON content type is required',415);
  if (request.headers.get('sec-fetch-site') === 'cross-site') return problem(ctx,'invalid_request','Invalid browser request context',403);
  const csrf = request.headers.get('x-moesegfault-csrf');
  if (!csrf) return problem(ctx,'invalid_request','CSRF validation failed',403);
  if (!/^[\x21-\x7e]{16,128}$/.test(request.headers.get('idempotency-key') ?? '')) return problem(ctx,'invalid_request','A valid Idempotency-Key is required',400);
  const wire = cookie(request,'__Host-identity_session');
  if (wire && !timingSafeEqual(csrf,base64url(await hmac(secret(env,'CSRF_PEPPER'),wire)))) return problem(ctx,'invalid_request','CSRF validation failed',403);
  return null;
}
function callbackUri(env: Env): string {
  const issuer = validHttps(secret(env,'ISSUER'));
  if (issuer.search) throw new Error('ISSUER must be a canonical HTTPS issuer URL');
  return new URL('/v1/binding-transactions/callback',issuer).href;
}
function transactionKey(env: Env): Uint8Array {
  const bytes = unbase64url(secret(env,KEY));
  if (bytes.length !== 32) throw new Error(`${KEY} must decode to 32 bytes`);
  return bytes;
}
function transactionAad(id: string, revision: number): Uint8Array { return encoder.encode(`moesegfault.identity.binding-transaction.v1:${revision}:${id}`); }
function sealTransaction(env: Env, id: string, value: ProtectedTransaction): {ciphertext:Uint8Array;nonce:Uint8Array} {
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  return {ciphertext:xchacha20poly1305(transactionKey(env),nonce,transactionAad(id,1)).encrypt(encoder.encode(JSON.stringify(value))),nonce};
}
function openTransaction(env: Env, tx: repo.BindingTransactionRow): ProtectedTransaction {
  if (tx.pkce_key_revision !== 1 || tx.pkce_verifier_nonce.length !== 24) throw new Error('Unsupported binding transaction key or nonce');
  const plain = xchacha20poly1305(transactionKey(env),new Uint8Array(tx.pkce_verifier_nonce),transactionAad(tx.transaction_id,tx.pkce_key_revision)).decrypt(new Uint8Array(tx.pkce_verifier_ciphertext));
  const value: unknown = JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(plain));
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 || ['provider_state','pkce_verifier','oidc_nonce'].some(key=>typeof (value as Record<string,unknown>)[key] !== 'string')) throw new Error('Invalid binding transaction plaintext');
  return value as ProtectedTransaction;
}
async function authorizationUri(provider: Provider, redirectUri: string, protectedValue: ProtectedTransaction): Promise<string> {
  const url = new URL(provider.authorization_endpoint);
  const fields = {response_type:'code',client_id:provider.client_id,redirect_uri:redirectUri,scope:provider.scope,state:protectedValue.provider_state,nonce:protectedValue.oidc_nonce,code_challenge:base64url(await sha256(protectedValue.pkce_verifier)),code_challenge_method:'S256'};
  for (const [key,value] of Object.entries(fields)) url.searchParams.append(key,value);
  return url.href;
}
export async function listProviders(ctx: Context): Promise<Response> {
  if (!await authenticatedSession(ctx,false)) return problem(ctx,'authentication_failed','Authentication is required',401);
  let providers: Provider[]; try { providers = providerRegistry(ctx.env); } catch { return unavailable(ctx); }
  const items = [];
  for (const provider of providers) if (provider.enabled && typeof ctx.env[provider.client_secret_binding] === 'string' && typeof ctx.env[KEY] === 'string' && await repo.providerConfigurationMatches(ctx.env.DB,provider)) items.push({provider_id:provider.provider_id,display_name:provider.display_name,authentication_enabled:provider.authentication_enabled});
  return response(ctx,{items});
}
export async function listSelf(ctx: Context): Promise<Response> {
  const session = await authenticatedSession(ctx,false);
  if (!session) return problem(ctx,'authentication_failed','Authentication is required',401);
  const items = (await repo.bindings(ctx.env.DB,session.principal_id)).map(binding=>{
    let label: unknown; try { label = (JSON.parse(binding.metadata_json) as Record<string,unknown>).display_label; } catch { label = null; }
    return {binding_id:binding.binding_id,provider_id:binding.provider_id,kind:'federated_human',display_label:typeof label === 'string' ? label : null,authentication_enabled:binding.authentication_enabled,created_at:dateTime(binding.created_at),last_authenticated_at:binding.last_authenticated_at === null ? null : dateTime(binding.last_authenticated_at)};
  });
  return response(ctx,{items});
}
export async function revokeSelf(ctx: Context): Promise<Response> {
  const boundary = await mutationBoundary(ctx,false); if (boundary) return boundary;
  const session = await authenticatedSession(ctx,true);
  if (!session) return problem(ctx,'reauthentication_required','Recent Passkey authentication is required',401);
  const bindingId = ctx.params.binding_id;
  if (!bindingId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bindingId)) return problem(ctx,'invalid_request','Invalid binding',400);
  const active = await repo.bindingActive(ctx.env.DB,session.principal_id,bindingId);
  if (active === null) return problem(ctx,'not_found','Binding was not found',404);
  if (!active) return response(ctx,null,204);
  const time = now();
  const committed = await repo.revokeBinding(ctx.env.DB,session.principal_id,bindingId,session.session_id,uuid(),ctx.correlationId,time,time-300);
  if (!committed && await repo.bindingActive(ctx.env.DB,session.principal_id,bindingId) !== false) return problem(ctx,'reauthentication_required','Recent Passkey authentication is required',401);
  return response(ctx,null,204);
}
async function replayTransaction(ctx: Context, provider: Provider, principalId: string, record: repo.IdempotencyResult, digest: Uint8Array, time: number): Promise<Response> {
  if (!timingSafeEqual(record.request_digest,digest)) return problem(ctx,'idempotency_conflict','Idempotency-Key was used for another request',409);
  const tx = record.result_reference ? await repo.transactionById(ctx.env.DB,record.result_reference,principalId,time) : null;
  if (!tx || tx.state !== 'pending' || tx.provider_id !== provider.provider_id || tx.policy_revision !== provider.policy_revision || tx.redirect_uri !== callbackUri(ctx.env)) return problem(ctx,'idempotency_result_unavailable','Idempotent result is unavailable',409);
  return response(ctx,{transaction_id:tx.transaction_id,provider_id:provider.provider_id,authorization_uri:await authorizationUri(provider,tx.redirect_uri,openTransaction(ctx.env,tx)),expires_at:dateTime(tx.expires_at)},201);
}
export async function createTransaction(ctx: Context): Promise<Response> {
  const boundary = await mutationBoundary(ctx,true); if (boundary) return boundary;
  const session = await authenticatedSession(ctx,true);
  if (!session) return problem(ctx,'reauthentication_required','Recent Passkey authentication is required',401);
  let input: {provider_id:string};
  try { const body: unknown = await ctx.request.json(); if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof (body as {provider_id?:unknown}).provider_id !== 'string') throw new Error(); input = body as {provider_id:string}; }
  catch { return problem(ctx,'invalid_request','Invalid JSON request',400); }
  let providers: Provider[]; try { providers=providerRegistry(ctx.env); } catch { return unavailable(ctx); }
  const provider = providers.find(value=>value.enabled && value.provider_id === input.provider_id);
  if (!provider) return problem(ctx,'not_found','Provider was not found',404);
  if (typeof ctx.env[provider.client_secret_binding] !== 'string' || typeof ctx.env[KEY] !== 'string') return unavailable(ctx);
  if (!await repo.providerConfigurationMatches(ctx.env.DB,provider)) return unavailable(ctx);
  const time = now(), key = ctx.request.headers.get('idempotency-key')!, digest = await sha256(JSON.stringify(input));
  const existing = await repo.idempotencyResult(ctx.env.DB,session.principal_id,key,time);
  if (existing) return replayTransaction(ctx,provider,session.principal_id,existing,digest,time);
  const id = uuid(), protectedValue = {provider_state:randomToken(),pkce_verifier:randomToken(),oidc_nonce:randomToken()}, sealed = sealTransaction(ctx.env,id,protectedValue), redirectUri = callbackUri(ctx.env);
  try { await repo.insertTransaction(ctx.env.DB,{transactionId:id,principalId:session.principal_id,providerId:provider.provider_id,identitySessionId:session.session_id,stateDigest:await sha256(protectedValue.provider_state),...sealed,keyRevision:1,csrfDigest:await hmac(secret(ctx.env,'TRANSACTION_PEPPER'),ctx.request.headers.get('x-moesegfault-csrf')!),redirectUri,policyRevision:provider.policy_revision,now:time,expiresAt:time+300,idempotencyRecordId:uuid(),idempotencyKey:key,requestDigest:digest}); }
  catch (error) { const replay = await repo.idempotencyResult(ctx.env.DB,session.principal_id,key,time); if (replay) return replayTransaction(ctx,provider,session.principal_id,replay,digest,time); throw error; }
  return response(ctx,{transaction_id:id,provider_id:provider.provider_id,authorization_uri:await authorizationUri(provider,redirectUri,protectedValue),expires_at:dateTime(time+300)},201);
}
function redirectCompletion(ctx: Context, status: string): Response {
  const target = new URL('/account/bindings',loginOrigin(ctx.env)); target.searchParams.append('binding',status);
  return new Response(null,{status:303,headers:{location:target.href,'cache-control':'no-store','x-moesegfault-correlation-id':ctx.correlationId}});
}
const unique = (query: URLSearchParams, name: string): string | null => query.getAll(name).length === 1 ? query.get(name) : null;
const consumeFailure = (ctx: Context, tx: repo.BindingTransactionRow, digest: Uint8Array, reason: string, time: number): Promise<void> => repo.commitCallbackFailure(ctx.env.DB,tx,digest,uuid(),ctx.correlationId,reason,time);
export async function callback(ctx: Context): Promise<Response> {
  const query = new URL(ctx.request.url).searchParams, state = unique(query,'state');
  if (!state || state.length < 32 || encoder.encode(state).length > 1024) return problem(ctx,'invalid_request','Invalid provider callback',400);
  const time = now(), tx = await repo.transactionByState(ctx.env.DB,await sha256(state),time,time-300);
  if (!tx) return problem(ctx,'invalid_transaction','Invalid or expired binding transaction',404);
  const digest = await sha256([...query].map(([key,value])=>`${key}=${value}`).join('&'));
  if (['code','iss','error'].some(name=>query.getAll(name).length>1)) { await consumeFailure(ctx,tx,digest,'duplicate_callback_parameter',time); return problem(ctx,'invalid_request','Invalid provider callback',400); }
  let providers: Provider[]; try { providers=providerRegistry(ctx.env); } catch { return unavailable(ctx); }
  const provider = providers.find(value=>value.enabled && value.provider_id === tx.provider_id);
  if (!provider || !await repo.providerConfigurationMatches(ctx.env.DB,provider) || provider.policy_revision !== tx.policy_revision || callbackUri(ctx.env) !== tx.redirect_uri) return unavailable(ctx);
  const issuer = unique(query,'iss');
  if (issuer !== null && issuer !== provider.issuer) { await consumeFailure(ctx,tx,digest,'issuer_mismatch',time); return redirectCompletion(ctx,'failed'); }
  if (unique(query,'error') !== null) { await consumeFailure(ctx,tx,digest,'provider_denied',time); return redirectCompletion(ctx,'cancelled'); }
  const code = unique(query,'code');
  if (!code || encoder.encode(code).length > 2048) { await consumeFailure(ctx,tx,digest,'invalid_callback',time); return problem(ctx,'invalid_request','Invalid provider callback',400); }
  const protectedValue = openTransaction(ctx.env,tx);
  if (!timingSafeEqual(protectedValue.provider_state,state)) return problem(ctx,'invalid_transaction','Invalid binding transaction',409);
  let subject: string;
  try { subject = await validateProviderCallback(provider,code,tx.redirect_uri,protectedValue,ctx.env); }
  catch (error) {
    if (!(error instanceof ProviderFailure)) throw error;
    if (error.temporary) { console.warn('binding_provider_temporarily_unavailable',{provider_id:provider.provider_id,reason:error.message,correlation_id:ctx.correlationId}); return unavailable(ctx); }
    await consumeFailure(ctx,tx,digest,error.message,time); return redirectCompletion(ctx,'failed');
  }
  const commitTime = now();
  try { await repo.commitBinding(ctx.env.DB,tx,uuid(),provider.issuer,subject,provider.authentication_enabled,digest,uuid(),ctx.correlationId,commitTime,commitTime-300); return redirectCompletion(ctx,'success'); }
  catch (error) {
    const message = String(error).toLowerCase();
    if (message.includes('binding_transaction_not_consumable') || message.includes('foreign key constraint')) return problem(ctx,'invalid_transaction','Binding transaction is no longer consumable',409);
    if (message.includes('unique constraint failed: identity_bindings.issuer, identity_bindings.subject')) { await consumeFailure(ctx,tx,digest,'binding_conflict',commitTime); return problem(ctx,'binding_conflict','External identity is already bound',409); }
    throw error;
  }
}
async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > limit) return temporary('provider_response_too_large');
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.length;
      if (size > limit) { await reader.cancel(); return temporary('provider_response_too_large'); }
      chunks.push(part.value);
    }
  } catch (error) { if (error instanceof ProviderFailure) throw error; return temporary('provider_response_body'); }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.length; }
  return bytes;
}
function requireJson(response: Response): void {
  const media = response.headers.get('content-type')?.split(';')[0]?.trim();
  if (media !== 'application/json' && media !== 'application/jwk-set+json') temporary('provider_response_content_type');
}
async function fetchJson(endpoint: string, limit: number): Promise<Uint8Array> {
  let response: Response;
  try { response = await fetch(endpoint,{headers:{accept:'application/json'},redirect:'manual'}); }
  catch { return temporary('provider_unavailable'); }
  if (response.status !== 200) return temporary('provider_unavailable');
  requireJson(response);
  return readLimited(response,limit);
}
async function validateProviderCallback(provider: Provider, code: string, redirectUri: string, protectedValue: ProtectedTransaction, env: Env): Promise<string> {
  let metadata: Record<string,unknown>;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(await fetchJson(provider.discovery_endpoint,32768)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid discovery document');
    metadata = value as Record<string,unknown>;
  }
  catch (error) { if (error instanceof ProviderFailure) throw error; return temporary('invalid_discovery_document'); }
  if (metadata.issuer !== provider.issuer || metadata.authorization_endpoint !== provider.authorization_endpoint || metadata.token_endpoint !== provider.token_endpoint || metadata.jwks_uri !== provider.jwks_uri || !Array.isArray(metadata.id_token_signing_alg_values_supported) || !provider.allowed_signing_algorithms.every(alg=>(metadata.id_token_signing_alg_values_supported as unknown[]).includes(alg))) return temporary('discovery_configuration_mismatch');
  // Fetch metadata and keys before spending the provider's one-time authorization code.
  const jwks = await fetchJson(provider.jwks_uri,131072);
  let clientSecret: string; try { clientSecret = secret(env,provider.client_secret_binding); } catch { return temporary('missing_client_secret'); }
  const form = new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:redirectUri,code_verifier:protectedValue.pkce_verifier});
  const encodeFormComponent = (value: string): string => new URLSearchParams({x:value}).toString().slice(2);
  const authorization = `Basic ${btoa(`${encodeFormComponent(provider.client_id)}:${encodeFormComponent(clientSecret)}`)}`;
  let response: Response;
  try { response = await fetch(provider.token_endpoint,{method:'POST',body:form.toString(),redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded',authorization,accept:'application/json'}}); }
  catch { return temporary('token_endpoint_unavailable'); }
  if (response.status >= 400 && response.status <= 499) return fail('code_exchange_rejected');
  if (response.status !== 200) return temporary('token_endpoint_unavailable');
  let token: unknown;
  try { requireJson(response); token = JSON.parse(new TextDecoder().decode(await readLimited(response,32768))); }
  catch { return fail('invalid_token_response'); }
  const wire = token && typeof token === 'object' ? (token as Record<string,unknown>).id_token : undefined;
  if (typeof wire !== 'string' || encoder.encode(wire).length > 16384) return fail('invalid_token_response');
  return validateIdToken(provider,wire,protectedValue.oidc_nonce,now(),jwks);
}
function validJwkForAlgorithm(jwk: unknown, algorithm: string): jwk is JsonWebKey & {kid:string} {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return false;
  const object = jwk as Record<string,unknown>;
  if (['d','p','q','dp','dq','qi','oth','k'].some(field=>field in object) || ('use' in object && object.use !== 'sig') || ('alg' in object && object.alg !== algorithm) || ('key_ops' in object && (!Array.isArray(object.key_ops) || !object.key_ops.includes('verify')))) return false;
  const nonempty = (name: string): boolean => typeof object[name] === 'string' && object[name] !== '';
  if (algorithm === 'RS256') return object.kty === 'RSA' && nonempty('n') && nonempty('e');
  return algorithm === 'ES256' && object.kty === 'EC' && object.crv === 'P-256' && nonempty('x') && nonempty('y');
}
async function validateIdToken(provider: Provider, wire: string, expectedNonce: string, time: number, jwksBytes: Uint8Array): Promise<string> {
  let parsed: ReturnType<typeof parseJwt>;
  try { parsed = parseJwt(wire); } catch { return fail('malformed_id_token'); }
  const header = parsed.header;
  if (!header || typeof header !== 'object' || Array.isArray(header)) return fail('malformed_id_token');
  if (['jku','x5u','jwk','crit'].some(field=>field in header) || ('typ' in header && header.typ !== 'JWT')) return fail('invalid_id_token_header');
  if (typeof header.alg !== 'string') return fail('invalid_id_token_header');
  if (!provider.allowed_signing_algorithms.includes(header.alg)) return fail('disallowed_id_token_algorithm');
  if (typeof header.kid !== 'string' || !header.kid || encoder.encode(header.kid).length > 255) return fail('invalid_id_token_header');
  let jwks: unknown;
  try { jwks = JSON.parse(new TextDecoder().decode(jwksBytes)); } catch { return fail('invalid_jwks'); }
  if (!jwks || typeof jwks !== 'object' || !Array.isArray((jwks as {keys?:unknown}).keys)) return fail('invalid_jwks');
  const keys = (jwks as {keys:unknown[]}).keys.filter(jwk=>validJwkForAlgorithm(jwk,header.alg as string) && jwk.kid === header.kid) as JsonWebKey[];
  if (keys.length !== 1) return fail('signing_key_unavailable');
  try { if (!await verifyJwtSignature(parsed,header.alg,keys[0]!)) return fail('invalid_id_token_signature'); }
  catch { return fail('invalid_id_token_signature'); }
  return validateClaims(parsed.claims,provider,expectedNonce,time);
}
function validateClaims(claims: Record<string,unknown>, provider: Provider, expectedNonce: string, time: number): string {
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return fail('invalid_id_token_claims');
  if (claims.iss !== provider.issuer) return fail('issuer_mismatch');
  const audience = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
  if (!Array.isArray(audience) || !audience.length || audience.some(value=>typeof value !== 'string' || !value) || !audience.includes(provider.client_id)) return fail('audience_mismatch');
  const authorizedParty = typeof claims.azp === 'string' ? claims.azp : null;
  if ((audience.length > 1 || authorizedParty !== null) && authorizedParty !== provider.client_id) return fail('authorized_party_mismatch');
  if (!Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) || (claims.exp as number) <= time-60 || (claims.iat as number) > time+60 || ('nbf' in claims && (!Number.isSafeInteger(claims.nbf) || (claims.nbf as number) > time+60))) return fail('id_token_time_invalid');
  if (typeof claims.nonce !== 'string' || !timingSafeEqual(claims.nonce,expectedNonce)) return fail('nonce_mismatch');
  if (typeof claims.sub !== 'string' || !claims.sub || encoder.encode(claims.sub).length > 512) return fail('invalid_subject');
  return claims.sub;
}
