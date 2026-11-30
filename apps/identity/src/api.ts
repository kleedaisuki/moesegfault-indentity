import type { Context, Env } from "./types";
import { json, problem, now, uuid, readJson, RequestError } from "./core";
import {
  hmac,
  sha256,
  secret,
  randomToken,
  timingSafeEqual,
  bytes,
} from "./crypto";
import * as guard from "./guard";
import { isEnabled as bindingsEnabled } from "./bindings";
import { isEnabled as oauthEnabled } from "./oauth";
import * as repository from "./repository";
import * as accountRepository from "./account-repository";
import * as oauthRepository from "./oauth-repository";
import { finishAuthenticatorRegistration } from "./account";
import { authorize } from "./registration-email";
import {
  normalizeUsername,
  normalizeEmail,
  normalizeMobile,
  PolicyError,
  trimUnicode,
} from "./domain";
import { seal, open } from "./ceremony-state";
import {
  startRegistration as registrationOptions,
  startAuthentication as authenticationOptions,
  verifyRegistration,
  verifyAuthentication,
  decodeBytes,
  rpId,
} from "./webauthn";
import type {
  RegistrationState,
  AuthenticationState,
  RegistrationCredentialWire,
  AuthenticationCredentialWire,
  PasskeyCredential,
} from "./webauthn";

const dateTime = (value: number): string =>
  new Date(value * 1000).toISOString().replace(".000Z", "Z");
const loginOrigin = (env: Env): string =>
  String(env.LOGIN_ORIGIN || "https://login.moesegfault.dev");
const count = (value: string): number => [...value].length;
const fail = (
  ctx: Context,
  status: number,
  code: string,
  title: string,
): Response => problem(status, code, title, ctx.correlationId);
function reply(
  ctx: Context,
  data: unknown,
  status = 200,
  cookie?: string,
  publicResponse = false,
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": publicResponse ? "*" : loginOrigin(ctx.env),
  };
  if (!publicResponse) {
    headers["access-control-allow-credentials"] = "true";
    headers.vary = "Origin";
  }
  if (cookie) headers["set-cookie"] = cookie;
  return json(data, status, ctx.correlationId, headers);
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new RequestError(400, "Invalid JSON request");
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string")
    throw new RequestError(400, "Invalid JSON request");
  return value;
}
function nullableString(value: unknown): string | null {
  return value == null ? null : string(value);
}
function strings(value: unknown, fallback: string[] = []): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || !value.every((x) => typeof x === "string"))
    throw new RequestError(400, "Invalid JSON request");
  return value;
}
function unknownKeys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new RequestError(400, "Invalid JSON request");
}
async function input(ctx: Context): Promise<Record<string, unknown>> {
  return record(await readJson(ctx.request));
}
function invalidInput(ctx: Context, error: unknown): Response {
  if (error instanceof RequestError)
    return fail(ctx, error.status, "invalid_request", error.message);
  if (error instanceof PolicyError)
    return fail(ctx, 400, "invalid_request", "Invalid registration request");
  throw error;
}
function mutation(ctx: Context): Response | null {
  if (Number(ctx.request.headers.get("content-length")) > 65536)
    return fail(ctx, 415, "invalid_request", "JSON content type is required");
  const origin = ctx.request.headers.get("origin");
  if (
    origin !== loginOrigin(ctx.env) &&
    origin !==
      String(ctx.env.ACCOUNT_ORIGIN || "https://account.moesegfault.dev")
  )
    return fail(ctx, 403, "invalid_request", "Origin is not allowed");
  if (
    ctx.request.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  )
    return fail(ctx, 415, "invalid_request", "JSON content type is required");
  if (ctx.request.headers.get("sec-fetch-site") === "cross-site")
    return fail(ctx, 403, "invalid_request", "Invalid browser request context");
  if (!ctx.request.headers.has("x-moesegfault-csrf"))
    return fail(ctx, 403, "invalid_request", "CSRF validation failed");
  return null;
}
async function browserCsrf(ctx: Context): Promise<boolean> {
  const browser = guard.cookie(ctx.request, guard.BROWSER_COOKIE);
  return (
    !!browser &&
    timingSafeEqual(
      ctx.request.headers.get("x-moesegfault-csrf") || "",
      await guard.sessionCsrfToken(browser, secret(ctx.env, "CSRF_PEPPER")),
    )
  );
}
async function currentSession(
  ctx: Context,
): Promise<repository.CurrentSession | null> {
  const wire = guard.cookie(ctx.request, guard.SESSION_COOKIE);
  return wire
    ? repository.currentSession(
        ctx.env.DB,
        await hmac(secret(ctx.env, "SESSION_PEPPER"), wire),
        now(),
      )
    : null;
}
async function transactionSecrets(
  ctx: Context,
  tx: {
    csrf_digest: Uint8Array | number[];
    browser_binding_digest: Uint8Array | number[];
  },
): Promise<boolean> {
  const browser = guard.cookie(ctx.request, guard.BROWSER_COOKIE);
  const csrf = ctx.request.headers.get("x-moesegfault-csrf");
  if (!browser || !csrf) return false;
  const pepper = secret(ctx.env, "TRANSACTION_PEPPER");
  return (
    timingSafeEqual(await hmac(pepper, csrf), bytes(tx.csrf_digest)) &&
    timingSafeEqual(
      await hmac(pepper, browser),
      bytes(tx.browser_binding_digest),
    )
  );
}
function transactionProblem(
  ctx: Context,
  tx: { state: string; expires_at: number },
  recovery = false,
): Response | null {
  if (recovery && tx.state !== "pending")
    return fail(
      ctx,
      409,
      "transaction_consumed",
      "Transaction has already been consumed",
    );
  if (now() >= tx.expires_at)
    return fail(ctx, 410, "transaction_expired", "Transaction has expired");
  if (tx.state !== "pending")
    return fail(
      ctx,
      409,
      "transaction_consumed",
      "Transaction has already been consumed",
    );
  return null;
}
async function transactionBinding(ctx: Context): Promise<{
  csrf: string;
  browserDigest: Uint8Array;
  csrfDigest: Uint8Array;
}> {
  const browser = guard.cookie(ctx.request, guard.BROWSER_COOKIE);
  if (!browser) throw new RequestError(403, "Browser context is required");
  const csrf = randomToken();
  const pepper = secret(ctx.env, "TRANSACTION_PEPPER");
  return {
    csrf,
    browserDigest: await hmac(pepper, browser),
    csrfDigest: await hmac(pepper, csrf),
  };
}
function registrationWire(value: unknown): RegistrationCredentialWire {
  const wire = record(value);
  const response = record(wire.response);
  return {
    id: string(wire.id),
    raw_id: string(wire.raw_id),
    type: string(wire.type),
    response: {
      client_data_json: string(response.client_data_json),
      attestation_object: string(response.attestation_object),
      transports: strings(response.transports),
    },
  };
}
function authenticationWire(value: unknown): AuthenticationCredentialWire {
  const wire = record(value);
  const response = record(wire.response);
  return {
    id: string(wire.id),
    raw_id: string(wire.raw_id),
    type: string(wire.type),
    response: {
      client_data_json: string(response.client_data_json),
      authenticator_data: string(response.authenticator_data),
      signature: string(response.signature),
      user_handle: nullableString(response.user_handle),
    },
  };
}
const requestDigest = (
  credential: RegistrationCredentialWire | AuthenticationCredentialWire,
): Promise<Uint8Array> => sha256(JSON.stringify(credential));
export async function newRecoveryCodes(
  pepper: string,
  count = 8,
): Promise<{ codes: string[]; rows: repository.NewRecoveryCode[] }> {
  const codes: string[] = [];
  const rows: repository.NewRecoveryCode[] = [];
  for (let i = 0; i < count; i++) {
    const publicId = uuid();
    const token = randomToken();
    codes.push(`${publicId}.${token}`);
    rows.push({
      recovery_code_id: uuid(),
      public_id: publicId,
      secret_digest: await hmac(pepper, token),
    });
  }
  return { codes, rows };
}

export async function health(ctx: Context): Promise<Response> {
  let d1 = "unavailable";
  try {
    if (
      (await ctx.env.DB.prepare("SELECT 1 AS healthy").first<number>(
        "healthy",
      )) === 1
    )
      d1 = "ok";
  } catch {}
  return reply(
    ctx,
    {
      status: d1 === "ok" ? "ok" : "degraded",
      version: "0.2.0",
      checks: { d1 },
    },
    200,
    undefined,
    true,
  );
}
export async function capabilities(ctx: Context): Promise<Response> {
  return reply(ctx, {
    passkeys: true,
    passwords: true,
    authentication_methods: ["password", "passkey", "federated"],
    mfa_ready: true,
    registration: true,
    authentication: true,
    sessions: true,
    account_read: true,
    recovery: true,
    bindings: bindingsEnabled(ctx.env),
    oauth_issuance: oauthEnabled(ctx.env),
    audit_archive: true,
    api_revision: 2,
  });
}
export async function registrationPolicy(ctx: Context): Promise<Response> {
  const policy = await repository.registrationPolicy(ctx.env.DB);
  return policy
    ? reply(ctx, policy, 200, undefined, true)
    : fail(ctx, 500, "internal_error", "Registration policy is unavailable");
}
export async function browserContext(ctx: Context): Promise<Response> {
  const origin = ctx.request.headers.get("origin");
  if (
    origin !== loginOrigin(ctx.env) &&
    origin !==
      String(ctx.env.ACCOUNT_ORIGIN || "https://account.moesegfault.dev")
  )
    return fail(ctx, 403, "invalid_request", "Origin is not allowed");
  const browser =
    guard.cookie(ctx.request, guard.BROWSER_COOKIE) ?? randomToken();
  return reply(
    ctx,
    {
      csrf_token: await guard.sessionCsrfToken(
        browser,
        secret(ctx.env, "CSRF_PEPPER"),
      ),
      csrf_expires_at: dateTime(now() + 300),
      has_identity_session: !!(await currentSession(ctx)),
    },
    200,
    guard.browserCookie(browser),
  );
}
export async function preflight(ctx: Context): Promise<Response> {
  const origin = ctx.request.headers.get("origin");
  if (
    origin !== loginOrigin(ctx.env) &&
    origin !==
      String(ctx.env.ACCOUNT_ORIGIN || "https://account.moesegfault.dev")
  )
    return fail(ctx, 403, "invalid_request", "Origin is not allowed");
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers":
        "content-type, x-moesegfault-csrf, idempotency-key",
      "access-control-max-age": "600",
      vary: "Origin",
      "x-moesegfault-correlation-id": ctx.correlationId,
    },
  });
}
interface StoredMobile {
  country_calling_code: string;
  national_number: string;
  normalized: string;
}
interface StoredRegistration {
  username: string;
  display_name: string;
  email: string;
  email_normalized: string;
  email_verification_token: string | null;
  mobile: StoredMobile | null;
  status_message: string | null;
  favorite_character: string | null;
  interests: string[];
  user_handle: number[];
  authenticator_label: string;
  locale: string;
  state: RegistrationState;
  policy_revision: number;
}
export async function startRegistration(ctx: Context): Promise<Response> {
  const rejected = mutation(ctx);
  if (rejected) return rejected;
  if (!(await browserCsrf(ctx)))
    return fail(ctx, 403, "invalid_request", "CSRF validation failed");
  let body: Record<string, unknown>;
  let username: string;
  let displayName: string;
  let email: string;
  let emailNormalized: string;
  let proof: string | null;
  let label: string;
  let locale: string;
  let profile: Record<string, unknown>;
  let mobile: StoredMobile | null = null;
  try {
    body = await input(ctx);
    username = normalizeUsername(string(body.username));
    displayName = trimUnicode(string(body.display_name));
    email = string(body.email);
    proof = nullableString(body.email_verification_token);
    label = trimUnicode(string(body.authenticator_label));
    locale = body.locale === undefined ? "zh-CN" : string(body.locale);
    profile = body.profile === undefined ? {} : record(body.profile);
    unknownKeys(profile, ["status_message", "favorite_character", "interests"]);
    nullableString(body.registration_capability);
    nullableString(profile.status_message);
    nullableString(profile.favorite_character);
    strings(profile.interests);
    if (body.mobile != null) {
      const mobileInput = record(body.mobile);
      unknownKeys(mobileInput, ["country_calling_code", "national_number"]);
      string(mobileInput.country_calling_code);
      string(mobileInput.national_number);
    }
    if (!displayName || count(displayName) > 80)
      return fail(ctx, 400, "invalid_request", "Invalid registration request");
  } catch (error) {
    return invalidInput(ctx, error);
  }
  try {
    emailNormalized = normalizeEmail(email);
  } catch {
    return fail(ctx, 400, "invalid_request", "Invalid email address");
  }
  if (!(await authorize(ctx.request, ctx.env, emailNormalized, proof)))
    return fail(
      ctx,
      403,
      "email_verification_required",
      "Verify your email before creating an account",
    );
  if (body.mobile != null) {
    try {
      const value = record(body.mobile);
      unknownKeys(value, ["country_calling_code", "national_number"]);
      const calling = string(value.country_calling_code),
        national = string(value.national_number);
      if (!calling.startsWith("+") || !/^[0-9]*$/.test(national))
        throw new Error();
      mobile = {
        country_calling_code: calling,
        national_number: national,
        normalized: normalizeMobile(calling, national),
      };
    } catch {
      return fail(ctx, 400, "invalid_request", "Invalid mobile number");
    }
  }
  let interests: string[];
  let status: string | null;
  let favorite: string | null;
  try {
    interests = strings(profile.interests);
    status = nullableString(profile.status_message);
    favorite = nullableString(profile.favorite_character);
  } catch (error) {
    return invalidInput(ctx, error);
  }
  if (
    interests.length > 20 ||
    interests.some((v) => !v || count(v) > 40) ||
    (status !== null && count(status) > 100) ||
    (favorite !== null && count(favorite) > 100)
  )
    return fail(ctx, 400, "invalid_request", "Invalid profile fields");
  if (!label || count(label) > 80)
    return fail(ctx, 400, "invalid_request", "Invalid authenticator label");
  if (
    new TextEncoder().encode(locale).length < 2 ||
    new TextEncoder().encode(locale).length > 35
  )
    return fail(ctx, 400, "invalid_request", "Invalid locale");
  const invite =
    typeof body.registration_capability === "string"
      ? body.registration_capability
      : null;
  const dot = invite?.indexOf(".") ?? -1;
  const invitePublic = invite && dot >= 0 ? invite.slice(0, dot) : null;
  const inviteDigest =
    invite && dot >= 0
      ? await hmac(
          secret(ctx.env, "REGISTRATION_PEPPER"),
          invite.slice(dot + 1),
        )
      : null;
  const decision = await repository.registrationDecision(
    ctx.env.DB,
    invitePublic,
    inviteDigest,
    now(),
  );
  if (!decision)
    return fail(
      ctx,
      403,
      "registration_disabled",
      "Registration is not available",
    );
  let binding: Awaited<ReturnType<typeof transactionBinding>>;
  try {
    binding = await transactionBinding(ctx);
  } catch (error) {
    return invalidInput(ctx, error);
  }
  const handle = crypto.getRandomValues(new Uint8Array(32));
  const { publicKey, state } = registrationOptions(
    ctx.env,
    handle,
    username,
    displayName,
  );
  const id = uuid();
  const timestamp = now();
  const stored: StoredRegistration = {
    username,
    display_name: displayName,
    email: trimUnicode(email),
    email_normalized: emailNormalized,
    email_verification_token: proof,
    mobile,
    status_message: status,
    favorite_character: favorite,
    interests,
    user_handle: [...handle],
    authenticator_label: label,
    locale,
    state,
    policy_revision: decision.policy_revision,
  };
  const envelope = await seal(
    stored,
    secret(ctx.env, "TRANSACTION_STATE_KEY"),
    id,
    "account_registration",
  );
  await repository.insertWebauthnTransaction(
    ctx.env.DB,
    id,
    "account_registration",
    null,
    decision.capability_id,
    await sha256(state.challenge),
    binding.browserDigest,
    binding.csrfDigest,
    rpId(ctx.env),
    loginOrigin(ctx.env),
    envelope,
    decision.policy_revision,
    timestamp,
    timestamp + 300,
  );
  return reply(
    ctx,
    {
      transaction_id: id,
      csrf_token: binding.csrf,
      public_key: publicKey,
      expires_at: dateTime(timestamp + 300),
    },
    201,
  );
}
export async function finishRegistration(ctx: Context): Promise<Response> {
  const rejected = mutation(ctx);
  if (rejected) return rejected;
  const tx = await repository.webauthnTransaction(
    ctx.env.DB,
    ctx.params.id || "",
  );
  if (!tx) return fail(ctx, 404, "invalid_transaction", "Invalid transaction");
  if (tx.kind === "authenticator_addition")
    return finishAuthenticatorRegistration(ctx, tx);
  if (tx.kind !== "account_registration" || tx.principal_id !== null)
    return fail(ctx, 404, "invalid_transaction", "Invalid transaction");
  const issue = transactionProblem(ctx, tx);
  if (issue) return issue;
  if (!(await transactionSecrets(ctx, tx)))
    return fail(ctx, 403, "invalid_transaction", "Invalid transaction");
  let wire: RegistrationCredentialWire;
  try {
    wire = registrationWire((await input(ctx)).credential);
  } catch (error) {
    return invalidInput(ctx, error);
  }
  const digest = await requestDigest(wire);
  const stored = await open<StoredRegistration>(
    tx.request_json,
    secret(ctx.env, "TRANSACTION_STATE_KEY"),
    tx.transaction_id,
    tx.kind,
  );
  if (
    !timingSafeEqual(await sha256(stored.state.challenge), tx.challenge_digest)
  )
    return fail(ctx, 409, "invalid_transaction", "Invalid transaction");
  let credential: PasskeyCredential;
  try {
    credential = await verifyRegistration(ctx.env, stored.state, wire);
  } catch {
    await repository.commitWebauthnFailure(
      ctx.env.DB,
      tx,
      digest,
      uuid(),
      ctx.correlationId,
      now(),
    );
    return fail(
      ctx,
      400,
      "authentication_failed",
      "Credential verification failed",
    );
  }
  const principalId = crypto.randomUUID(),
    identifierId = uuid(),
    emailId = uuid(),
    mobileId = stored.mobile ? uuid() : null,
    authenticatorId = uuid(),
    sessionId = uuid(),
    sessionWire = randomToken(),
    timestamp = now();
  const recovery = await newRecoveryCodes(
    secret(ctx.env, "RECOVERY_CODE_PEPPER"),
  );
  const proof = await authorize(
    ctx.request,
    ctx.env,
    stored.email_normalized,
    stored.email_verification_token,
  );
  if (!proof)
    return fail(
      ctx,
      403,
      "email_verification_required",
      "Email proof expired or was already used",
    );
  await repository.commitRegistration(
    ctx.env.DB,
    tx,
    digest,
    principalId,
    new Uint8Array(stored.user_handle),
    stored.display_name,
    stored.locale,
    identifierId,
    stored.username,
    emailId,
    stored.email,
    stored.email_normalized,
    proof,
    mobileId,
    stored.mobile?.country_calling_code ?? null,
    stored.mobile?.national_number ?? null,
    stored.mobile?.normalized ?? null,
    stored.status_message,
    stored.favorite_character,
    JSON.stringify(stored.interests),
    authenticatorId,
    credential.id,
    credential.public_key_cose,
    credential.counter,
    credential.aaguid,
    JSON.stringify(credential.transports),
    stored.authenticator_label,
    sessionId,
    await hmac(secret(ctx.env, "SESSION_PEPPER"), sessionWire),
    uuid(),
    recovery.rows,
    uuid(),
    ctx.correlationId,
    timestamp,
  );
  const createdAt = dateTime(timestamp);
  return reply(
    ctx,
    {
      account: {
        principal_id: principalId,
        lifecycle_state: "active",
        profile: { display_name: stored.display_name, locale: stored.locale },
        identifiers: [
          {
            identifier_id: identifierId,
            kind: "username",
            value: stored.username,
            is_primary: true,
            verification_state: "verified",
            verified_at: createdAt,
            created_at: createdAt,
            updated_at: createdAt,
          },
          {
            identifier_id: emailId,
            kind: "email",
            value: stored.email,
            is_primary: true,
            verification_state: "verified",
            verified_at: createdAt,
            created_at: createdAt,
            updated_at: createdAt,
          },
        ],
        created_at: createdAt,
        updated_at: createdAt,
      },
      authenticator: {
        authenticator_id: authenticatorId,
        label: stored.authenticator_label,
        transports: credential.transports,
        backup_eligible: false,
        backup_state: false,
        is_current: true,
        created_at: createdAt,
        last_used_at: null,
        revoked_at: null,
      },
      recovery_codes: recovery.codes,
      csrf_token: await guard.sessionCsrfToken(
        sessionWire,
        secret(ctx.env, "CSRF_PEPPER"),
      ),
      csrf_expires_at: dateTime(timestamp + 43200),
    },
    201,
    guard.sessionCookie(sessionWire),
  );
}
interface StoredAuthentication {
  state: AuthenticationState;
  policy_revision: number;
  initiating_session_id: string | null;
}
export async function startAuthentication(ctx: Context): Promise<Response> {
  const rejected = mutation(ctx);
  if (rejected) return rejected;
  let body: Record<string, unknown>;
  let purpose: string;
  let authorizationId: string | null;
  try {
    body = await input(ctx);
    unknownKeys(body, ["purpose", "authorization_transaction_id"]);
    purpose = string(body.purpose);
    authorizationId = nullableString(body.authorization_transaction_id);
  } catch (error) {
    return invalidInput(ctx, error);
  }
  if (purpose !== "login" && purpose !== "step_up")
    return fail(ctx, 400, "invalid_request", "Invalid authentication purpose");
  if (purpose === "step_up" && authorizationId !== null)
    return fail(
      ctx,
      400,
      "invalid_request",
      "Step-up cannot resume an OAuth authorization",
    );
  if (!(await browserCsrf(ctx)))
    return fail(ctx, 403, "invalid_request", "CSRF validation failed");
  let principalId: string | null = null,
    sessionId: string | null = null,
    userHandle: Uint8Array | undefined;
  let credentials: Uint8Array[] = [];
  if (purpose === "step_up") {
    const session = await currentSession(ctx);
    if (!session)
      return fail(
        ctx,
        401,
        "authentication_failed",
        "Authentication is required",
      );
    const identity = await accountRepository.additionIdentity(
      ctx.env.DB,
      session.principal_id,
    );
    if (!identity)
      return fail(
        ctx,
        401,
        "authentication_failed",
        "Authentication is required",
      );
    principalId = session.principal_id;
    sessionId = session.session_id;
    credentials = identity.credential_ids.map((id) => bytes(id));
    userHandle = bytes(identity.user_handle);
  }
  let binding: Awaited<ReturnType<typeof transactionBinding>>;
  try {
    binding = await transactionBinding(ctx);
  } catch (error) {
    return invalidInput(ctx, error);
  }
  const { publicKey, state } = authenticationOptions(
    ctx.env,
    credentials,
    userHandle,
  );
  const id = uuid(),
    timestamp = now(),
    kind = purpose === "step_up" ? "step_up" : "authentication";
  const stored: StoredAuthentication = {
    state,
    policy_revision: 1,
    initiating_session_id: sessionId,
  };
  const envelope = await seal(
    stored,
    secret(ctx.env, "TRANSACTION_STATE_KEY"),
    id,
    kind,
  );
  await repository.insertWebauthnTransaction(
    ctx.env.DB,
    id,
    kind,
    principalId,
    null,
    await sha256(state.challenge),
    binding.browserDigest,
    binding.csrfDigest,
    rpId(ctx.env),
    loginOrigin(ctx.env),
    envelope,
    1,
    timestamp,
    timestamp + 300,
  );
  if (
    kind === "authentication" &&
    authorizationId !== null &&
    !(await oauthRepository.linkWebauthnAuthorization(
      ctx.env.DB,
      authorizationId,
      id,
      timestamp,
    ))
  )
    return fail(
      ctx,
      400,
      "invalid_transaction",
      "Authorization transaction is invalid",
    );
  return reply(
    ctx,
    {
      transaction_id: id,
      csrf_token: binding.csrf,
      public_key: publicKey,
      expires_at: dateTime(timestamp + 300),
    },
    201,
  );
}
function credentialFromRow(row: repository.CredentialRow): PasskeyCredential {
  const aaguid = bytes(row.aaguid);
  if (aaguid.length !== 16) throw new Error("Invalid stored AAGUID");
  return {
    id: bytes(row.credential_id),
    public_key_cose: bytes(row.public_key_cose),
    counter: row.sign_count,
    transports: JSON.parse(row.transports_json) as string[],
    aaguid,
  };
}
async function authenticationResponse(
  ctx: Context,
  row: repository.CredentialRow,
  sessionId: string,
  sessionWire: string,
  timestamp: number,
  authorizationId: string | null = null,
): Promise<Response> {
  const account = await accountRepository.account(ctx.env.DB, row.principal_id);
  if (!account) throw new Error("Authenticated principal disappeared");
  const response: Record<string, unknown> = {
    account: {
      principal_id: account.principal_id,
      lifecycle_state: account.lifecycle_state,
      profile: {
        display_name: account.display_name,
        avatar_url: null,
        locale: account.locale,
      },
      identifiers: account.identifiers.map((identifier) => ({
        identifier_id: identifier.identifier_id,
        kind: identifier.kind,
        value: identifier.value,
        created_at: dateTime(identifier.created_at),
        updated_at: dateTime(identifier.updated_at),
      })),
      created_at: dateTime(account.created_at),
      updated_at: dateTime(account.updated_at),
    },
    session: {
      session_id: sessionId,
      authentication_method: "passkey",
      authenticator_id: row.authenticator_id,
      binding_id: null,
      amr: ["passkey"],
      acr: "urn:moesegfault:acr:passkey-uv",
      is_current: true,
      authenticated_at: dateTime(timestamp),
      last_seen_at: dateTime(timestamp),
      expires_at: dateTime(timestamp + 2592000),
      revoked_at: null,
    },
    csrf_token: await guard.sessionCsrfToken(
      sessionWire,
      secret(ctx.env, "CSRF_PEPPER"),
    ),
    csrf_expires_at: dateTime(timestamp + 43200),
  };
  if (authorizationId)
    response.authorization_resume_uri = `${String(ctx.env.ISSUER || "https://identity.moesegfault.dev")}/v1/oauth/authorization-transactions/${encodeURIComponent(authorizationId)}/resume`;
  return reply(ctx, response, 200, guard.sessionCookie(sessionWire));
}
export async function finishAuthentication(ctx: Context): Promise<Response> {
  const rejected = mutation(ctx);
  if (rejected) return rejected;
  const tx = await repository.webauthnTransaction(
    ctx.env.DB,
    ctx.params.id || "",
  );
  if (!tx) return fail(ctx, 404, "invalid_transaction", "Invalid transaction");
  const stepUp = tx.kind === "step_up";
  if (
    (!stepUp && (tx.kind !== "authentication" || tx.principal_id !== null)) ||
    (stepUp && !tx.principal_id)
  )
    return fail(ctx, 404, "invalid_transaction", "Invalid transaction");
  const issue = transactionProblem(ctx, tx);
  if (issue) return issue;
  if (!(await transactionSecrets(ctx, tx)))
    return fail(ctx, 403, "invalid_transaction", "Invalid transaction");
  let stored: StoredAuthentication | undefined;
  if (stepUp) {
    stored = await open<StoredAuthentication>(
      tx.request_json,
      secret(ctx.env, "TRANSACTION_STATE_KEY"),
      tx.transaction_id,
      tx.kind,
    );
    if (
      !timingSafeEqual(
        await sha256(stored.state.challenge),
        tx.challenge_digest,
      ) ||
      !stored.initiating_session_id
    )
      return fail(ctx, 409, "invalid_transaction", "Invalid transaction");
    const session = await currentSession(ctx);
    if (!session)
      return fail(
        ctx,
        401,
        "authentication_failed",
        "Authentication is required",
      );
    if (
      session.session_id !== stored.initiating_session_id ||
      session.principal_id !== tx.principal_id
    )
      return fail(ctx, 403, "invalid_transaction", "Invalid transaction");
  }
  let wire: AuthenticationCredentialWire;
  try {
    wire = authenticationWire((await input(ctx)).credential);
  } catch (error) {
    return invalidInput(ctx, error);
  }
  const digest = await requestDigest(wire);
  const consumeFailure = async (): Promise<Response> => {
    if (stepUp)
      await accountRepository.commitStepUpFailure(
        ctx.env.DB,
        tx,
        digest,
        uuid(),
        ctx.correlationId,
        now(),
      );
    else
      await repository.commitWebauthnFailure(
        ctx.env.DB,
        tx,
        digest,
        uuid(),
        ctx.correlationId,
        now(),
      );
    return fail(
      ctx,
      401,
      "authentication_failed",
      "Credential verification failed",
    );
  };
  let credentialId: Uint8Array;
  try {
    if (wire.type !== "public-key" || wire.id !== wire.raw_id)
      return await consumeFailure();
    credentialId = decodeBytes(wire.id);
  } catch {
    return consumeFailure();
  }
  const row = await repository.credentialById(ctx.env.DB, credentialId);
  if (!row) return consumeFailure();
  if (
    stepUp &&
    (row.lifecycle_state !== "active" || row.principal_id !== tx.principal_id)
  )
    return consumeFailure();
  if (row.lifecycle_state !== "active")
    return fail(
      ctx,
      403,
      "principal_suspended",
      "Authentication is unavailable",
    );
  stored ??= await open<StoredAuthentication>(
    tx.request_json,
    secret(ctx.env, "TRANSACTION_STATE_KEY"),
    tx.transaction_id,
    tx.kind,
  );
  if (
    !timingSafeEqual(await sha256(stored.state.challenge), tx.challenge_digest)
  )
    return fail(ctx, 409, "invalid_transaction", "Invalid transaction");
  let outcome: { newCounter: number };
  const saved = credentialFromRow(row);
  try {
    outcome = await verifyAuthentication(ctx.env, stored.state, wire, saved);
  } catch {
    return consumeFailure();
  }
  const sessionId = uuid(),
    sessionWire = randomToken(),
    timestamp = now();
  const sessionDigest = await hmac(
    secret(ctx.env, "SESSION_PEPPER"),
    sessionWire,
  );
  if (stepUp) {
    await accountRepository.commitStepUp(
      ctx.env.DB,
      tx,
      stored.initiating_session_id!,
      digest,
      row,
      outcome.newCounter,
      sessionId,
      sessionDigest,
      uuid(),
      ctx.correlationId,
      timestamp,
    );
    return authenticationResponse(ctx, row, sessionId, sessionWire, timestamp);
  }
  await repository.commitAuthentication(
    ctx.env.DB,
    tx,
    digest,
    row,
    outcome.newCounter,
    sessionId,
    sessionDigest,
    uuid(),
    ctx.correlationId,
    timestamp,
  );
  const authorizationId = await oauthRepository.authenticateLinkedAuthorization(
    ctx.env.DB,
    tx.transaction_id,
    row.principal_id,
    sessionId,
    now(),
  );
  return authenticationResponse(
    ctx,
    row,
    sessionId,
    sessionWire,
    now(),
    authorizationId,
  );
}
export async function startRecovery(ctx: Context): Promise<Response> {
  const rejected = mutation(ctx);
  if (rejected) return rejected;
  if (!(await browserCsrf(ctx)))
    return fail(ctx, 403, "invalid_request", "CSRF validation failed");
  let code: string, label: string;
  try {
    const body = await input(ctx);
    code = string(body.recovery_code);
    label = trimUnicode(string(body.authenticator_label));
  } catch (error) {
    return invalidInput(ctx, error);
  }
  const dot = code.indexOf(".");
  if (dot < 0)
    return fail(
      ctx,
      400,
      "invalid_transaction",
      "Recovery material is invalid",
    );
  if (!label || count(label) > 80)
    return fail(ctx, 400, "invalid_request", "Invalid authenticator label");
  const identity = await repository.recoveryIdentity(
    ctx.env.DB,
    code.slice(0, dot),
    await hmac(secret(ctx.env, "RECOVERY_CODE_PEPPER"), code.slice(dot + 1)),
  );
  if (!identity)
    return fail(
      ctx,
      400,
      "invalid_transaction",
      "Recovery material is invalid",
    );
  const existing = await repository.activeCredentialIds(
    ctx.env.DB,
    identity.principal_id,
  );
  const { publicKey, state } = registrationOptions(
    ctx.env,
    bytes(identity.webauthn_user_handle),
    identity.username,
    identity.display_name,
    existing.map((value) => bytes(value)),
  );
  const id = uuid(),
    timestamp = now();
  const binding = await transactionBinding(ctx);
  const envelope = await seal(
    { state },
    secret(ctx.env, "TRANSACTION_STATE_KEY"),
    id,
    "recovery",
  );
  await repository.insertRecoveryTransaction(
    ctx.env.DB,
    id,
    identity,
    binding.browserDigest,
    binding.csrfDigest,
    await sha256(state.challenge),
    rpId(ctx.env),
    loginOrigin(ctx.env),
    label,
    envelope,
    uuid(),
    ctx.correlationId,
    timestamp,
    timestamp + 300,
  );
  return reply(
    ctx,
    {
      transaction_id: id,
      csrf_token: binding.csrf,
      public_key: publicKey,
      expires_at: dateTime(timestamp + 300),
    },
    201,
  );
}
export async function finishRecovery(ctx: Context): Promise<Response> {
  const rejected = mutation(ctx);
  if (rejected) return rejected;
  const tx = await repository.recoveryTransaction(
    ctx.env.DB,
    ctx.params.id || "",
  );
  if (!tx) return fail(ctx, 404, "invalid_transaction", "Invalid transaction");
  const issue = transactionProblem(ctx, tx, true);
  if (issue) return issue;
  if (!(await transactionSecrets(ctx, tx)))
    return fail(ctx, 403, "invalid_transaction", "Invalid transaction");
  let wire: RegistrationCredentialWire;
  try {
    wire = registrationWire((await input(ctx)).credential);
  } catch (error) {
    return invalidInput(ctx, error);
  }
  const digest = await requestDigest(wire);
  const consumeFailure = async (): Promise<Response> => {
    await repository.commitRecoveryFailure(
      ctx.env.DB,
      tx,
      digest,
      uuid(),
      ctx.correlationId,
      now(),
    );
    return fail(
      ctx,
      400,
      "authentication_failed",
      "Credential verification failed",
    );
  };
  if (wire.type !== "public-key" || wire.id !== wire.raw_id)
    return consumeFailure();
  const stored = await open<{ state: RegistrationState }>(
    tx.request_json,
    secret(ctx.env, "TRANSACTION_STATE_KEY"),
    tx.transaction_id,
    "recovery",
  );
  if (
    !timingSafeEqual(await sha256(stored.state.challenge), tx.challenge_digest)
  )
    return fail(ctx, 409, "invalid_transaction", "Invalid transaction");
  let credential: PasskeyCredential;
  try {
    credential = await verifyRegistration(ctx.env, stored.state, wire);
  } catch {
    return consumeFailure();
  }
  const timestamp = now(),
    authenticatorId = uuid(),
    sessionId = uuid(),
    sessionWire = randomToken(),
    recovery = await newRecoveryCodes(secret(ctx.env, "RECOVERY_CODE_PEPPER"));
  await repository.commitRecovery(
    ctx.env.DB,
    tx,
    digest,
    authenticatorId,
    credential.id,
    credential.public_key_cose,
    credential.counter,
    credential.aaguid,
    JSON.stringify(credential.transports),
    sessionId,
    await hmac(secret(ctx.env, "SESSION_PEPPER"), sessionWire),
    uuid(),
    recovery.rows,
    uuid(),
    ctx.correlationId,
    timestamp,
  );
  const principal = await repository.principal(ctx.env.DB, tx.principal_id);
  if (!principal) throw new Error("Recovered principal disappeared");
  return reply(
    ctx,
    {
      account: {
        principal_id: principal.principal_id,
        lifecycle_state: principal.lifecycle_state,
        profile: {
          display_name: principal.display_name,
          locale: principal.locale,
        },
        identifiers: [],
        created_at: dateTime(timestamp),
        updated_at: dateTime(timestamp),
      },
      authenticator: {
        authenticator_id: authenticatorId,
        label: tx.authenticator_label,
        transports: credential.transports,
        backup_eligible: false,
        backup_state: false,
        is_current: true,
        created_at: dateTime(timestamp),
        last_used_at: null,
        revoked_at: null,
      },
      session: {
        session_id: sessionId,
        authentication_method: "passkey",
        authenticator_id: authenticatorId,
        binding_id: null,
        amr: ["passkey", "recovery_code"],
        acr: "urn:moesegfault:acr:passkey-uv",
        is_current: true,
        authenticated_at: dateTime(timestamp),
        last_seen_at: dateTime(timestamp),
        expires_at: dateTime(timestamp + 2592000),
        revoked_at: null,
      },
      recovery_codes: recovery.codes,
      csrf_token: await guard.sessionCsrfToken(
        sessionWire,
        secret(ctx.env, "CSRF_PEPPER"),
      ),
      csrf_expires_at: dateTime(timestamp + 43200),
    },
    201,
    guard.sessionCookie(sessionWire),
  );
}
