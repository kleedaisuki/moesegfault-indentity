import { imageSize } from "image-size";
import * as domain from "./domain";
import type { Context, Env } from "./types";
import {
  json,
  problem,
  readJson,
  readBytes,
  RequestError,
  now,
  uuid,
  dateTime,
} from "./core";
import { hmac, secret, randomToken, sha256, timingSafeEqual } from "./crypto";
import * as guard from "./guard";
import * as repository from "./account-repository";
import { insertWebauthnTransaction } from "./repository";
import type { WebauthnTransactionRow } from "./repository";
import { hashPassword, verifyPassword } from "./password";
import { startRegistration, verifyRegistration } from "./webauthn";
import type { RegistrationState, RegistrationCredentialWire } from "./webauthn";
import { seal, open } from "./ceremony-state";
export {
  startContactVerification,
  completeContactVerification,
} from "./account-email";

type ObjectBody = Record<string, unknown>;
const MAX_AVATAR_BYTES = 10 * 1024 * 1024;
export function accountJson(
  ctx: Context,
  value: unknown,
  status = 200,
  cookie?: string,
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "access-control-allow-origin": guard.loginOrigin(ctx.env),
    "access-control-allow-credentials": "true",
    vary: "Origin",
  });
  if (cookie) headers.append("set-cookie", cookie);
  return json(value, status, ctx.correlationId, headers);
}
export function noContent(ctx: Context, cookie?: string): Response {
  const response = accountJson(ctx, null, 204, cookie);
  response.headers.delete("content-type");
  return response;
}
export function invalidRequest(ctx: Context, title: string): Response {
  return problem(400, "invalid_request", title, ctx.correlationId);
}
function authRequired(ctx: Context): Response {
  return problem(
    401,
    "authentication_failed",
    "Authentication is required",
    ctx.correlationId,
  );
}
function notFound(ctx: Context, title: string): Response {
  return problem(404, "not_found", title, ctx.correlationId);
}
function reauthRequired(ctx: Context): Response {
  return problem(
    403,
    "reauthentication_required",
    "Recent Passkey authentication is required",
    ctx.correlationId,
  );
}
function conflict(ctx: Context): Response {
  return problem(
    409,
    "identifier_conflict",
    "Username is already in use",
    ctx.correlationId,
  );
}
export function pathUuidV7(ctx: Context, name: string): string | null {
  const value = ctx.params[name];
  return value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      value,
    )
    ? value
    : null;
}
function validText(value: unknown, min: number, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = domain.trimUnicode(value),
    length = [...trimmed].length;
  return length >= min && length <= max ? trimmed : null;
}
export async function authenticate(
  ctx: Context,
): Promise<repository.AccountSession | null> {
  const wire = guard.cookie(ctx.request, guard.SESSION_COOKIE);
  if (!wire) return null;
  return repository.currentSession(
    ctx.env.DB,
    await hmac(secret(ctx.env, "SESSION_PEPPER"), wire),
    now(),
  );
}
export async function mutationSession(
  ctx: Context,
  body: "json" | "merge-patch" | "multipart" | "none",
): Promise<repository.AccountSession | Response> {
  const { request, env, correlationId } = ctx,
    max = body === "multipart" ? MAX_AVATAR_BYTES + 65536 : 65536;
  if (Number(request.headers.get("content-length")) > max)
    return problem(
      413,
      "invalid_request",
      "Request body is too large",
      correlationId,
    );
  if (!guard.allowedOrigin(env, request.headers.get("origin")))
    return problem(
      403,
      "invalid_request",
      "Origin is not allowed",
      correlationId,
    );
  if (request.headers.get("sec-fetch-site") === "cross-site")
    return problem(
      403,
      "invalid_request",
      "Invalid browser request context",
      correlationId,
    );
  if (!request.headers.has("x-moesegfault-csrf"))
    return problem(
      403,
      "invalid_request",
      "CSRF validation failed",
      correlationId,
    );
  const key = request.headers.get("idempotency-key");
  if (key === null) return invalidRequest(ctx, "Idempotency-Key is required");
  if (!/^[\x21-\x7e]{16,128}$/.test(key))
    return invalidRequest(ctx, "Invalid Idempotency-Key");
  const expected = {
    json: "application/json",
    "merge-patch": "application/merge-patch+json",
    multipart: "multipart/form-data",
    none: null,
  }[body];
  if (
    expected &&
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      expected
  )
    return problem(
      415,
      "invalid_request",
      "Invalid content type",
      correlationId,
    );
  const session = await authenticate(ctx),
    wire = guard.cookie(request, guard.SESSION_COOKIE);
  if (!session || !wire) return authRequired(ctx);
  if (
    !(await guard.validateSessionCsrf(
      request,
      wire,
      secret(env, "CSRF_PEPPER"),
    ))
  )
    return problem(
      403,
      "invalid_request",
      "CSRF validation failed",
      correlationId,
    );
  return session;
}
async function readObject(
  ctx: Context,
  allowed: string[],
  required: string[] = [],
): Promise<ObjectBody | Response> {
  try {
    const input = await readJson<unknown>(ctx.request);
    if (!input || typeof input !== "object" || Array.isArray(input))
      return invalidRequest(ctx, "Invalid JSON request");
    const record = input as ObjectBody;
    if (
      Object.keys(record).some((key) => !allowed.includes(key)) ||
      required.some((key) => !(key in record))
    )
      return invalidRequest(ctx, "Invalid JSON request");
    return record;
  } catch {
    return invalidRequest(ctx, "Invalid JSON request");
  }
}
export function recentPasskey(
  session: repository.AccountSession,
  time = now(),
): boolean {
  return (
    session.auth_method === "passkey" &&
    session.authenticator_id !== null &&
    session.authenticated_at <= time &&
    time - session.authenticated_at <= 300
  );
}
function recentEnrollment(
  session: repository.AccountSession,
  time = now(),
): boolean {
  return (
    ["password", "passkey"].includes(session.auth_method) &&
    session.authenticated_at <= time &&
    time - session.authenticated_at <= 300
  );
}
function avatarOrigin(env: Env): string {
  const value = String(env.AVATAR_PUBLIC_ORIGIN),
    url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("AVATAR_PUBLIC_ORIGIN must be an HTTPS origin");
  return value.replace(/\/$/, "");
}
export function identifierToWire(value: repository.IdentifierView): unknown {
  return {
    ...value,
    verified_at:
      value.verified_at === null ? null : dateTime(value.verified_at),
    created_at: dateTime(value.created_at),
    updated_at: dateTime(value.updated_at),
  };
}
function contactToWire(value: repository.IdentifierView): unknown {
  return {
    ...(identifierToWire(value) as ObjectBody),
    contact_id: value.identifier_id,
  };
}
function authenticatorToWire(value: repository.AuthenticatorView): unknown {
  return {
    ...value,
    created_at: dateTime(value.created_at),
    last_used_at:
      value.last_used_at === null ? null : dateTime(value.last_used_at),
    revoked_at: value.revoked_at === null ? null : dateTime(value.revoked_at),
  };
}
function sessionToWire(value: repository.SessionView): unknown {
  const { auth_method, ...row } = value;
  return {
    ...row,
    authentication_method: auth_method,
    authenticated_at: dateTime(value.authenticated_at),
    last_seen_at: dateTime(value.last_seen_at),
    expires_at: dateTime(value.expires_at),
    revoked_at: value.revoked_at === null ? null : dateTime(value.revoked_at),
  };
}
export function accountToWire(
  value: repository.AccountView,
  env: Env,
): unknown {
  return {
    principal_id: value.principal_id,
    lifecycle_state: value.lifecycle_state,
    profile: {
      bio: value.bio,
      status_message: value.status_message,
      pronouns: value.pronouns,
      favorite_character: value.favorite_character,
      interests: value.interests,
      links: value.links,
      profile_visibility: value.profile_visibility,
      display_name: value.display_name,
      avatar_url: value.avatar_r2_key
        ? avatarOrigin(env) + "/" + value.avatar_r2_key
        : null,
      locale: value.locale,
    },
    identifiers: value.identifiers.map(identifierToWire),
    created_at: dateTime(value.created_at),
    updated_at: dateTime(value.updated_at),
  };
}
async function sessionCsrf(ctx: Context): Promise<string> {
  const wire = guard.cookie(ctx.request, guard.SESSION_COOKIE);
  if (!wire) throw new Error("Authenticated account lost session cookie");
  return guard.sessionCsrfToken(wire, secret(ctx.env, "CSRF_PEPPER"));
}
export async function getSelf(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  const account = await repository.account(ctx.env.DB, session.principal_id);
  if (!account) return authRequired(ctx);
  return accountJson(ctx, {
    account: accountToWire(account, ctx.env),
    csrf_token: await sessionCsrf(ctx),
    csrf_expires_at: dateTime(now() + 43200),
  });
}
export async function updateSelf(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "merge-patch");
  if (session instanceof Response) return session;
  const allowed = [
      "display_name",
      "locale",
      "bio",
      "status_message",
      "pronouns",
      "favorite_character",
      "interests",
      "links",
      "profile_visibility",
    ],
    input = await readObject(ctx, allowed);
  if (input instanceof Response) return input;
  if (
    ["display_name", "locale"].some(
      (key) => input[key] != null && typeof input[key] !== "string",
    )
  ) {
    return invalidRequest(ctx, "Invalid JSON request");
  }
  const details: ObjectBody = {};
  for (const [key, limit] of [
    ["bio", 500],
    ["status_message", 100],
    ["pronouns", 40],
    ["favorite_character", 100],
  ] as const) {
    if (!(key in input)) continue;
    const value = input[key];
    if (
      value !== null &&
      (typeof value !== "string" || [...value].length > limit)
    )
      return invalidRequest(ctx, "Invalid profile fields");
    details[key] = value;
  }
  for (const [key, maxItems, maxLength] of [
    ["interests", 20, 40],
    ["links", 10, 2048],
  ] as const) {
    if (!(key in input)) continue;
    const value = input[key];
    if (
      !Array.isArray(value) ||
      value.length > maxItems ||
      value.some(
        (item) =>
          typeof item !== "string" ||
          item.length === 0 ||
          [...item].length > maxLength,
      )
    )
      return invalidRequest(ctx, "Invalid profile fields");
    if (key === "interests" && new Set(value).size !== value.length)
      return invalidRequest(ctx, "Invalid profile fields");
    if (key === "links")
      try {
        for (const item of value) new URL(item as string);
      } catch {
        return invalidRequest(ctx, "Invalid profile fields");
      }
    details[key] = value;
  }
  if ("profile_visibility" in input) {
    if (
      typeof input.profile_visibility !== "string" ||
      !["private", "members", "public"].includes(input.profile_visibility)
    )
      return invalidRequest(ctx, "Invalid profile fields");
    details.profile_visibility = input.profile_visibility;
  }
  const name =
      input.display_name == null ? null : validText(input.display_name, 1, 80),
    locale = input.locale == null ? null : validText(input.locale, 2, 35);
  if (
    (input.display_name != null && !name) ||
    (input.locale != null && !locale)
  )
    return invalidRequest(ctx, "Invalid profile fields");
  if (!name && !locale && Object.keys(details).length === 0)
    return invalidRequest(ctx, "At least one profile field is required");
  const account = await repository.updateAccount(
    ctx.env.DB,
    session.principal_id,
    name,
    locale,
    JSON.stringify(details),
    now(),
  );
  return account
    ? accountJson(ctx, accountToWire(account, ctx.env))
    : authRequired(ctx);
}
export async function scheduleSelfDeletion(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  if (!recentPasskey(session)) return reauthRequired(ctx);
  await repository.scheduleSelfDeletion(
    ctx.env.DB,
    session.principal_id,
    uuid(),
    ctx.correlationId,
    now(),
  );
  return noContent(ctx, guard.clearSessionCookie());
}
export async function listIdentifiers(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  return accountJson(ctx, {
    items: (await repository.identifiers(ctx.env.DB, session.principal_id)).map(
      identifierToWire,
    ),
  });
}
export async function listContacts(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  return accountJson(
    ctx,
    (await repository.identifiers(ctx.env.DB, session.principal_id))
      .filter((item) => ["email", "mobile"].includes(item.kind))
      .map(contactToWire),
  );
}
function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return domain.normalizeEmail(value);
  } catch {
    return null;
  }
}
function normalizeMobile(
  value: unknown,
): { normalized: string; calling: string; national: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as ObjectBody;
  if (
    Object.keys(input).some(
      (key) => !["country_calling_code", "national_number"].includes(key),
    ) ||
    typeof input.country_calling_code !== "string" ||
    typeof input.national_number !== "string"
  )
    return null;
  try {
    return {
      normalized: domain.normalizeMobile(
        input.country_calling_code,
        input.national_number,
      ),
      calling: input.country_calling_code,
      national: input.national_number,
    };
  } catch {
    return null;
  }
}
function normalizeUsername(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return domain.normalizeUsername(value);
  } catch {
    return null;
  }
}
export async function createContact(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "json");
  if (session instanceof Response) return session;
  const input = await readObject(
    ctx,
    ["kind", "email", "mobile", "is_primary"],
    ["kind"],
  );
  if (input instanceof Response) return input;
  if (input.is_primary !== undefined && typeof input.is_primary !== "boolean")
    return invalidRequest(ctx, "Invalid JSON request");
  let value: string,
    normalized: string,
    calling: string | null = null,
    national: string | null = null;
  if (input.kind === "email") {
    if ("mobile" in input) return invalidRequest(ctx, "Invalid JSON request");
    const email = normalizeEmail(input.email);
    if (!email) return invalidRequest(ctx, "Invalid email address");
    normalized = email;
    value = domain.trimUnicode(input.email as string);
  } else if (input.kind === "mobile") {
    if ("email" in input) return invalidRequest(ctx, "Invalid JSON request");
    const mobile = normalizeMobile(input.mobile);
    if (!mobile) return invalidRequest(ctx, "Invalid mobile number");
    normalized = mobile.normalized;
    value = normalized;
    calling = mobile.calling;
    national = mobile.national;
  } else return invalidRequest(ctx, "Invalid JSON request");
  try {
    const item = await repository.createContact(
      ctx.env.DB,
      session.principal_id,
      uuid(),
      input.kind,
      value,
      normalized,
      calling,
      national,
      input.is_primary === true,
      uuid(),
      ctx.correlationId,
      now(),
    );
    return item
      ? accountJson(ctx, contactToWire(item), 201)
      : authRequired(ctx);
  } catch (error) {
    if (String(error).toLowerCase().includes("unique constraint"))
      return conflict(ctx);
    throw error;
  }
}
export async function deleteContact(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  const id = pathUuidV7(ctx, "contact_id");
  if (id)
    await repository.deleteContact(
      ctx.env.DB,
      session.principal_id,
      id,
      uuid(),
      ctx.correlationId,
      now(),
    );
  return noContent(ctx);
}
export async function updateContact(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "merge-patch");
  if (session instanceof Response) return session;
  const id = pathUuidV7(ctx, "contact_id");
  if (!id) return notFound(ctx, "Contact was not found");
  const input = await readObject(ctx, ["email", "mobile", "is_primary"]);
  if (input instanceof Response) return input;
  if (input.is_primary != null && typeof input.is_primary !== "boolean")
    return invalidRequest(ctx, "Invalid JSON request");
  const current = (
    await repository.identifiers(ctx.env.DB, session.principal_id)
  ).find(
    (item) =>
      item.identifier_id === id && ["email", "mobile"].includes(item.kind),
  );
  if (!current) return notFound(ctx, "Contact was not found");
  if (
    (current.kind === "email" && input.mobile != null) ||
    (current.kind === "mobile" && input.email != null)
  )
    return invalidRequest(ctx, "Contact value does not match its kind");
  let value = current.value,
    normalized =
      current.kind === "email"
        ? (normalizeEmail(current.value) ?? current.value)
        : current.value,
    calling = current.country_calling_code,
    national = current.national_number,
    replaced = false;
  if (current.kind === "email" && input.email != null) {
    const email = normalizeEmail(input.email);
    if (!email) return invalidRequest(ctx, "Invalid contact value");
    value = domain.trimUnicode(input.email as string);
    normalized = email;
    calling = null;
    national = null;
    replaced = true;
  }
  if (current.kind === "mobile" && input.mobile != null) {
    const mobile = normalizeMobile(input.mobile);
    if (!mobile) return invalidRequest(ctx, "Invalid contact value");
    value = mobile.normalized;
    normalized = mobile.normalized;
    calling = mobile.calling;
    national = mobile.national;
    replaced = true;
  }
  if (!replaced && input.is_primary == null)
    return invalidRequest(ctx, "At least one contact field is required");
  const item = await repository.updateContact(ctx.env.DB, {
    principal_id: session.principal_id,
    identifier_id: id,
    kind: current.kind,
    value,
    normalized_value: normalized,
    calling_code: calling,
    national_number: national,
    is_primary: (input.is_primary as boolean) ?? current.is_primary,
    now: now(),
  });
  return accountJson(ctx, contactToWire(item));
}
export async function securityPosture(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  const db = ctx.env.DB;
  const row = await db
    .prepare(
      "SELECT (SELECT count(*) FROM password_credentials WHERE principal_id=?1) AS password_count,(SELECT count(*) FROM authenticators WHERE principal_id=?1 AND revoked_at IS NULL) AS passkey_count,(SELECT count(*) FROM identifiers WHERE principal_id=?1 AND kind='email' AND verification_state='verified') AS verified_email_count,(SELECT count(*) FROM identifiers WHERE principal_id=?1 AND kind='mobile' AND verification_state='verified') AS verified_mobile_count",
    )
    .bind(session.principal_id)
    .first<{
      password_count: number;
      passkey_count: number;
      verified_email_count: number;
      verified_mobile_count: number;
    }>();
  if (!row) throw new Error("Security posture projection missing");
  const methods = await db
      .prepare(
        "SELECT DISTINCT kind FROM mfa_methods WHERE principal_id=?1 AND state='active' ORDER BY kind",
      )
      .bind(session.principal_id)
      .all<{ kind: string }>(),
    mfa = methods.results.map((x) => x.kind),
    recommendations: string[] = [];
  if (row.verified_email_count === 0) recommendations.push("verify_email");
  if (row.passkey_count === 0) recommendations.push("add_passkey");
  if (mfa.length === 0) recommendations.push("add_second_factor");
  return accountJson(ctx, {
    password: row.password_count > 0,
    passkey_count: row.passkey_count,
    mfa_methods: mfa,
    verified_email_count: row.verified_email_count,
    verified_mobile_count: row.verified_mobile_count,
    recovery_ready: row.verified_email_count + row.verified_mobile_count > 0,
    recommendations,
  });
}
interface PreferencesRow {
  locale: string;
  theme: string;
  timezone: string;
  reduced_motion: number;
  compact_mode: number;
  notification_preferences_json: string;
}
async function readPreferences(
  db: D1Database,
  p: string,
): Promise<PreferencesRow> {
  const row = await db
    .prepare(
      "SELECT locale,theme,timezone,reduced_motion,compact_mode,notification_preferences_json FROM account_preferences WHERE principal_id=?1",
    )
    .bind(p)
    .first<PreferencesRow>();
  if (!row) throw new Error("Account preferences are missing");
  return row;
}
function preferencesJson(ctx: Context, row: PreferencesRow): Response {
  return accountJson(ctx, {
    locale: row.locale,
    theme: row.theme,
    timezone: row.timezone,
    reduced_motion: row.reduced_motion !== 0,
    compact_mode: row.compact_mode !== 0,
    notifications: JSON.parse(row.notification_preferences_json) as unknown,
  });
}
export async function getPreferences(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  return preferencesJson(
    ctx,
    await readPreferences(ctx.env.DB, session.principal_id),
  );
}
export async function updatePreferences(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "merge-patch");
  if (session instanceof Response) return session;
  const input = await readObject(ctx, [
    "locale",
    "theme",
    "timezone",
    "reduced_motion",
    "compact_mode",
    "notifications",
  ]);
  if (input instanceof Response) return input;
  if (
    (input.locale != null &&
      (typeof input.locale !== "string" ||
        new TextEncoder().encode(input.locale).length < 2 ||
        new TextEncoder().encode(input.locale).length > 35)) ||
    (input.theme != null &&
      (typeof input.theme !== "string" ||
        !["system", "light", "dark"].includes(input.theme))) ||
    (input.timezone != null &&
      (typeof input.timezone !== "string" ||
        input.timezone.length === 0 ||
        new TextEncoder().encode(input.timezone).length > 64)) ||
    ["reduced_motion", "compact_mode"].some(
      (key) => input[key] != null && typeof input[key] !== "boolean",
    ) ||
    (input.notifications != null &&
      (typeof input.notifications !== "object" ||
        Array.isArray(input.notifications) ||
        Object.values(input.notifications as ObjectBody).some(
          (value) => typeof value !== "boolean",
        )))
  )
    return invalidRequest(ctx, "Invalid account preferences");
  await ctx.env.DB.prepare(
    "UPDATE account_preferences SET locale=COALESCE(?2,locale),theme=COALESCE(?3,theme),timezone=COALESCE(?4,timezone),reduced_motion=COALESCE(?5,reduced_motion),compact_mode=COALESCE(?6,compact_mode),notification_preferences_json=COALESCE(?7,notification_preferences_json),updated_at=?8 WHERE principal_id=?1",
  )
    .bind(
      session.principal_id,
      input.locale ?? null,
      input.theme ?? null,
      input.timezone ?? null,
      input.reduced_motion == null ? null : +input.reduced_motion,
      input.compact_mode == null ? null : +input.compact_mode,
      input.notifications == null ? null : JSON.stringify(input.notifications),
      now(),
    )
    .run();
  return preferencesJson(
    ctx,
    await readPreferences(ctx.env.DB, session.principal_id),
  );
}
export async function putPassword(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "json");
  if (session instanceof Response) return session;
  const input = await readObject(
    ctx,
    ["current_password", "new_password"],
    ["new_password"],
  );
  if (input instanceof Response) return input;
  if (
    typeof input.new_password !== "string" ||
    [...input.new_password].length < 15 ||
    [...input.new_password].length > 128 ||
    /[\x00-\x1f\x7f-\x9f]/.test(input.new_password)
  )
    return invalidRequest(ctx, "Password must contain 15 to 128 characters");
  if (
    input.current_password != null &&
    typeof input.current_password !== "string"
  )
    return invalidRequest(ctx, "Invalid JSON request");
  const existing = await ctx.env.DB.prepare(
    "SELECT password_hash,password_version FROM password_credentials WHERE principal_id=?1",
  )
    .bind(session.principal_id)
    .first<{ password_hash: string; password_version: number }>();
  let proof: repository.PasswordChangeProof;
  if (existing) {
    if (
      typeof input.current_password !== "string" ||
      !(await verifyPassword(input.current_password, existing.password_hash))
    )
      return reauthRequired(ctx);
    proof = {
      kind: "current_password",
      hash: existing.password_hash,
      version: existing.password_version,
    };
  } else {
    if (!recentPasskey(session)) return reauthRequired(ctx);
    proof = { kind: "recent_passkey" };
  }
  const newHash = await hashPassword(input.new_password),
    old = guard.cookie(ctx.request, guard.SESSION_COOKIE);
  if (!old) throw new Error("Authenticated password mutation lost cookie");
  const replacement = randomToken(),
    pepper = secret(ctx.env, "SESSION_PEPPER");
  await repository.changePassword(ctx.env.DB, {
    session,
    initiating_digest: await hmac(pepper, old),
    proof,
    new_hash: newHash,
    replacement_session_id: uuid(),
    replacement_digest: await hmac(pepper, replacement),
    audit_id: uuid(),
    correlation_id: ctx.correlationId,
    now: now(),
  });
  return noContent(ctx, guard.sessionCookie(replacement));
}
export async function deletePassword(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  const db = ctx.env.DB,
    existing = await db
      .prepare(
        "SELECT password_hash,password_version FROM password_credentials WHERE principal_id=?1",
      )
      .bind(session.principal_id)
      .first();
  if (!existing) return noContent(ctx);
  if (!recentEnrollment(session))
    return problem(
      403,
      "reauthentication_required",
      "Recent authentication is required",
      ctx.correlationId,
    );
  const alternatives = await db
    .prepare(
      "SELECT (SELECT count(*) FROM authenticators WHERE principal_id=?1 AND revoked_at IS NULL)+(SELECT count(*) FROM identity_bindings WHERE principal_id=?1 AND revoked_at IS NULL AND authentication_enabled=1) AS count",
    )
    .bind(session.principal_id)
    .first<number>("count");
  if (!alternatives)
    return problem(
      409,
      "last_authentication_method",
      "Add a passkey or connected login before removing the password",
      ctx.correlationId,
    );
  await db
    .prepare("DELETE FROM password_credentials WHERE principal_id=?1")
    .bind(session.principal_id)
    .run();
  return noContent(ctx);
}
export async function listAuthorizations(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  const rows = await ctx.env.DB.prepare(
    "SELECT a.authorization_id,a.client_id,c.display_name,p.logo_url,a.scopes_json,a.granted_at,a.last_used_at FROM oauth_user_authorizations a JOIN oauth_clients c ON c.client_id=a.client_id LEFT JOIN oauth_client_presentation p ON p.client_id=a.client_id WHERE a.principal_id=?1 AND a.revoked_at IS NULL ORDER BY COALESCE(a.last_used_at,a.granted_at) DESC",
  )
    .bind(session.principal_id)
    .all<{
      authorization_id: string;
      client_id: string;
      display_name: string;
      logo_url: string | null;
      scopes_json: string;
      granted_at: number;
      last_used_at: number | null;
    }>();
  return accountJson(ctx, {
    items: rows.results.map(
      ({ scopes_json, granted_at, last_used_at, ...row }) => ({
        ...row,
        scopes: JSON.parse(scopes_json) as unknown,
        granted_at: dateTime(granted_at),
        last_used_at: last_used_at === null ? null : dateTime(last_used_at),
      }),
    ),
  });
}
export async function revokeAuthorization(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  const id = ctx.params.authorization_id;
  if (!id) return notFound(ctx, "Authorization was not found");
  const db = ctx.env.DB,
    p = session.principal_id,
    time = now(),
    grant = await db
      .prepare(
        "SELECT client_id FROM oauth_user_authorizations WHERE authorization_id=?1 AND principal_id=?2 AND revoked_at IS NULL",
      )
      .bind(id, p)
      .first<{ client_id: string }>();
  if (!grant) return noContent(ctx);
  await db.batch([
    db
      .prepare(
        "UPDATE oauth_user_authorizations SET revoked_at=?3,revocation_reason='account_revoked',updated_at=?3 WHERE authorization_id=?1 AND principal_id=?2 AND revoked_at IS NULL",
      )
      .bind(id, p, time),
    db
      .prepare(
        "UPDATE oauth_refresh_token_families SET revoked_at=?3,revocation_reason='account_revoked' WHERE principal_id=?1 AND client_id=?2 AND revoked_at IS NULL",
      )
      .bind(p, grant.client_id, time),
    db
      .prepare(
        "UPDATE oauth_authorization_codes SET revoked_at=?3 WHERE principal_id=?1 AND client_id=?2 AND revoked_at IS NULL",
      )
      .bind(p, grant.client_id, time),
    db
      .prepare(
        "UPDATE oauth_device_authorizations SET state='denied',principal_id=NULL,identity_session_id=NULL WHERE principal_id=?1 AND client_id=?2 AND state='approved'",
      )
      .bind(p, grant.client_id),
  ]);
  return noContent(ctx);
}
export async function createIdentifier(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "json");
  if (session instanceof Response) return session;
  const input = await readObject(ctx, ["kind", "value"], ["kind", "value"]);
  if (input instanceof Response) return input;
  const value =
    input.kind === "username" ? normalizeUsername(input.value) : null;
  if (!value) return invalidRequest(ctx, "Invalid username");
  if ((await repository.identifiers(ctx.env.DB, session.principal_id)).length)
    return conflict(ctx);
  try {
    const item = await repository.createIdentifier(
      ctx.env.DB,
      session.principal_id,
      uuid(),
      value,
      value,
      uuid(),
      ctx.correlationId,
      now(),
    );
    return item
      ? accountJson(ctx, identifierToWire(item), 201)
      : authRequired(ctx);
  } catch (error) {
    if (String(error).toLowerCase().includes("unique constraint"))
      return conflict(ctx);
    throw error;
  }
}
export async function updateIdentifier(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "json");
  if (session instanceof Response) return session;
  const id = pathUuidV7(ctx, "identifier_id");
  if (!id) return notFound(ctx, "Identifier was not found");
  const input = await readObject(ctx, ["kind", "value"], ["kind", "value"]);
  if (input instanceof Response) return input;
  const value =
    input.kind === "username" ? normalizeUsername(input.value) : null;
  if (!value) return invalidRequest(ctx, "Invalid username");
  try {
    const item = await repository.updateIdentifier(
      ctx.env.DB,
      session.principal_id,
      id,
      value,
      value,
      uuid(),
      ctx.correlationId,
      now(),
    );
    return item
      ? accountJson(ctx, identifierToWire(item))
      : notFound(ctx, "Identifier was not found");
  } catch (error) {
    if (String(error).toLowerCase().includes("unique constraint"))
      return conflict(ctx);
    throw error;
  }
}
export async function deleteIdentifier(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  const id = pathUuidV7(ctx, "identifier_id");
  if (id)
    await repository.deleteIdentifier(
      ctx.env.DB,
      session.principal_id,
      id,
      uuid(),
      ctx.correlationId,
      now(),
    );
  return noContent(ctx);
}
export async function listAuthenticators(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  return accountJson(ctx, {
    items: (
      await repository.authenticators(
        ctx.env.DB,
        session.principal_id,
        session.authenticator_id,
      )
    ).map(authenticatorToWire),
  });
}
export async function updateAuthenticator(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "merge-patch");
  if (session instanceof Response) return session;
  const id = pathUuidV7(ctx, "authenticator_id");
  if (!id) return notFound(ctx, "Authenticator was not found");
  const input = await readObject(ctx, ["label"], ["label"]);
  if (input instanceof Response) return input;
  const label = validText(input.label, 1, 80);
  if (!label) return invalidRequest(ctx, "Invalid authenticator label");
  const item = await repository.updateAuthenticatorLabel(
    ctx.env.DB,
    session.principal_id,
    id,
    label,
    session.authenticator_id,
  );
  return item
    ? accountJson(ctx, authenticatorToWire(item))
    : notFound(ctx, "Authenticator was not found");
}
export async function revokeAuthenticator(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  if (!recentEnrollment(session)) return reauthRequired(ctx);
  const id = pathUuidV7(ctx, "authenticator_id");
  if (!id) return noContent(ctx);
  const outcome = await repository.revokeAuthenticator(
    ctx.env.DB,
    session.principal_id,
    id,
    uuid(),
    ctx.correlationId,
    now(),
  );
  if (outcome === "last_authenticator")
    return problem(
      409,
      "last_authenticator",
      "The last authenticator cannot be revoked",
      ctx.correlationId,
    );
  return noContent(
    ctx,
    session.authenticator_id === id ? guard.clearSessionCookie() : undefined,
  );
}
export async function listSessions(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  return accountJson(ctx, {
    items: (
      await repository.sessions(
        ctx.env.DB,
        session.principal_id,
        session.session_id,
      )
    ).map(sessionToWire),
  });
}
export async function revokeSession(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  const id = pathUuidV7(ctx, "session_id");
  if (!id) return noContent(ctx);
  await repository.revokeSession(
    ctx.env.DB,
    session.principal_id,
    id,
    uuid(),
    ctx.correlationId,
    now(),
  );
  return noContent(
    ctx,
    id === session.session_id ? guard.clearSessionCookie() : undefined,
  );
}
export async function revokeAllSessions(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  await repository.revokeAll(
    ctx.env.DB,
    session.principal_id,
    uuid(),
    ctx.correlationId,
    now(),
  );
  return noContent(ctx, guard.clearSessionCookie());
}
export async function recoveryCodeStatus(ctx: Context): Promise<Response> {
  const session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  const status = await repository.recoveryCodeStatus(
    ctx.env.DB,
    session.principal_id,
  );
  return status
    ? accountJson(ctx, {
        ...status,
        generated_at: dateTime(status.generated_at),
      })
    : notFound(ctx, "Recovery codes were not found");
}
export async function rotateRecoveryCodes(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "json");
  if (session instanceof Response) return session;
  if (!recentPasskey(session)) return reauthRequired(ctx);
  const input = await readObject(ctx, []);
  if (input instanceof Response)
    return invalidRequest(ctx, "An empty JSON object is required");
  const time = now(),
    codes: string[] = [],
    rows: {
      recovery_code_id: string;
      public_id: string;
      secret_digest: Uint8Array;
    }[] = [];
  for (let i = 0; i < 8; i++) {
    const publicId = uuid(),
      wire = randomToken();
    codes.push(publicId + "." + wire);
    rows.push({
      recovery_code_id: uuid(),
      public_id: publicId,
      secret_digest: await hmac(secret(ctx.env, "RECOVERY_CODE_PEPPER"), wire),
    });
  }
  await repository.rotateRecoveryCodes(
    ctx.env.DB,
    session.principal_id,
    uuid(),
    rows,
    uuid(),
    ctx.correlationId,
    time,
  );
  return accountJson(
    ctx,
    {
      generated_at: dateTime(time),
      total_count: 8,
      remaining_count: 8,
      recovery_codes: codes,
    },
    201,
  );
}
interface StoredAddition {
  authenticator_label: string;
  initiating_session_id: string;
  state: RegistrationState;
}
export async function startAuthenticatorRegistration(
  ctx: Context,
): Promise<Response> {
  const session = await mutationSession(ctx, "json");
  if (session instanceof Response) return session;
  const input = await readObject(
    ctx,
    ["authenticator_label"],
    ["authenticator_label"],
  );
  if (input instanceof Response) return input;
  const label = validText(input.authenticator_label, 1, 80);
  if (!label) return invalidRequest(ctx, "Invalid authenticator label");
  const identity = await repository.additionIdentity(
    ctx.env.DB,
    session.principal_id,
  );
  if (!identity) return authRequired(ctx);
  if (
    identity.credential_ids.length
      ? !recentPasskey(session)
      : !recentEnrollment(session)
  )
    return reauthRequired(ctx);
  const ceremony = startRegistration(
      ctx.env,
      new Uint8Array(identity.user_handle),
      identity.username,
      identity.display_name,
      identity.credential_ids.map((id) => new Uint8Array(id)),
    ),
    id = uuid(),
    stored: StoredAddition = {
      authenticator_label: label,
      initiating_session_id: session.session_id,
      state: ceremony.state,
    };
  const envelope = await seal(
      stored,
      secret(ctx.env, "TRANSACTION_STATE_KEY"),
      id,
      "authenticator_addition",
    ),
    browser = guard.cookie(ctx.request, guard.BROWSER_COOKIE);
  if (!browser)
    return problem(
      403,
      "invalid_request",
      "Browser context is required",
      ctx.correlationId,
    );
  const csrf = randomToken(),
    pepper = secret(ctx.env, "TRANSACTION_PEPPER"),
    time = now();
  await insertWebauthnTransaction(
    ctx.env.DB,
    id,
    "authenticator_addition",
    identity.principal_id,
    null,
    await sha256(new Uint8Array(ceremony.state.challenge)),
    await hmac(pepper, browser),
    await hmac(pepper, csrf),
    String(ctx.env.WEBAUTHN_RP_ID || "login.moesegfault.dev"),
    guard.loginOrigin(ctx.env),
    envelope,
    1,
    time,
    time + 300,
  );
  return accountJson(
    ctx,
    {
      transaction_id: id,
      csrf_token: csrf,
      public_key: ceremony.publicKey,
      expires_at: dateTime(time + 300),
    },
    201,
  );
}
export async function finishAuthenticatorRegistration(
  ctx: Context,
  transaction: WebauthnTransactionRow,
): Promise<Response> {
  const time = now();
  if (
    transaction.kind !== "authenticator_addition" ||
    !transaction.principal_id
  )
    return notFound(ctx, "Invalid transaction");
  if (time >= transaction.expires_at)
    return problem(
      410,
      "transaction_expired",
      "Transaction has expired",
      ctx.correlationId,
    );
  if (transaction.state !== "pending")
    return problem(
      409,
      "transaction_consumed",
      "Transaction has already been consumed",
      ctx.correlationId,
    );
  if (
    !(await guard.validateTransactionSecrets(
      ctx.request,
      transaction.csrf_digest,
      transaction.browser_binding_digest,
      secret(ctx.env, "TRANSACTION_PEPPER"),
    ))
  )
    return problem(
      403,
      "invalid_transaction",
      "Invalid transaction",
      ctx.correlationId,
    );
  const stored = await open<StoredAddition>(
      transaction.request_json,
      secret(ctx.env, "TRANSACTION_STATE_KEY"),
      transaction.transaction_id,
      transaction.kind,
    ),
    session = await authenticate(ctx);
  if (!session) return authRequired(ctx);
  if (
    session.session_id !== stored.initiating_session_id ||
    session.principal_id !== transaction.principal_id
  )
    return problem(
      403,
      "invalid_transaction",
      "Invalid transaction",
      ctx.correlationId,
    );
  const input = await readObject(ctx, ["credential"], ["credential"]);
  if (input instanceof Response) return input;
  const credential = input.credential;
  if (
    !credential ||
    typeof credential !== "object" ||
    Array.isArray(credential)
  )
    return invalidRequest(ctx, "Invalid JSON request");
  let wire: RegistrationCredentialWire & {
    authenticator_attachment: string | null;
    client_extension_results: ObjectBody;
  };
  try {
    wire = registrationCredential(credential as ObjectBody);
  } catch {
    return invalidRequest(ctx, "Invalid JSON request");
  }
  const digest = await sha256(JSON.stringify(wire));
  if (
    !timingSafeEqual(
      await sha256(new Uint8Array(stored.state.challenge)),
      transaction.challenge_digest,
    )
  )
    return problem(
      409,
      "invalid_transaction",
      "Invalid transaction",
      ctx.correlationId,
    );
  let verified;
  try {
    if (
      wire.authenticator_attachment !== null &&
      !["platform", "cross-platform"].includes(wire.authenticator_attachment)
    ) {
      throw new Error("Invalid authenticator attachment");
    }
    verified = await verifyRegistration(ctx.env, stored.state, wire);
  } catch {
    await repository.commitAdditionFailure(
      ctx.env.DB,
      transaction,
      digest,
      uuid(),
      ctx.correlationId,
      time,
    );
    return problem(
      400,
      "authentication_failed",
      "Credential verification failed",
      ctx.correlationId,
    );
  }
  const id = uuid();
  await repository.commitAddition(
    ctx.env.DB,
    transaction,
    digest,
    id,
    verified,
    stored.authenticator_label,
    uuid(),
    ctx.correlationId,
    time,
  );
  const account = await repository.account(ctx.env.DB, session.principal_id),
    authenticator = (
      await repository.authenticators(
        ctx.env.DB,
        session.principal_id,
        session.authenticator_id,
      )
    ).find((item) => item.authenticator_id === id);
  if (!account || !authenticator)
    throw new Error("Created authenticator projection missing");
  return accountJson(
    ctx,
    {
      account: accountToWire(account, ctx.env),
      authenticator: authenticatorToWire(authenticator),
      csrf_token: await sessionCsrf(ctx),
      csrf_expires_at: dateTime(time + 43200),
    },
    201,
  );
}
function registrationCredential(
  wire: ObjectBody,
): RegistrationCredentialWire & {
  authenticator_attachment: string | null;
  client_extension_results: ObjectBody;
} {
  const allowed = [
    "id",
    "raw_id",
    "type",
    "authenticator_attachment",
    "response",
    "client_extension_results",
  ];
  if (
    Object.keys(wire).some((key) => !allowed.includes(key)) ||
    typeof wire.id !== "string" ||
    typeof wire.raw_id !== "string" ||
    typeof wire.type !== "string" ||
    (wire.authenticator_attachment != null &&
      typeof wire.authenticator_attachment !== "string") ||
    !wire.response ||
    typeof wire.response !== "object" ||
    Array.isArray(wire.response) ||
    !wire.client_extension_results ||
    typeof wire.client_extension_results !== "object" ||
    Array.isArray(wire.client_extension_results)
  ) {
    throw new Error("Invalid credential wire");
  }
  const response = wire.response as ObjectBody;
  if (
    Object.keys(response).some(
      (key) =>
        !["client_data_json", "attestation_object", "transports"].includes(key),
    ) ||
    typeof response.client_data_json !== "string" ||
    typeof response.attestation_object !== "string" ||
    (response.transports !== undefined &&
      (!Array.isArray(response.transports) ||
        response.transports.some((value) => typeof value !== "string")))
  ) {
    throw new Error("Invalid credential response");
  }
  return {
    id: wire.id,
    raw_id: wire.raw_id,
    type: wire.type,
    authenticator_attachment:
      (wire.authenticator_attachment as string | null) ?? null,
    response: {
      client_data_json: response.client_data_json,
      attestation_object: response.attestation_object,
      transports: (response.transports as string[] | undefined) ?? [],
    },
    client_extension_results: sortedJson(
      wire.client_extension_results,
    ) as ObjectBody,
  };
}
function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, sortedJson(item)]),
  );
}
interface AvatarImage {
  media_type: string;
  extension: string;
  width: number;
  height: number;
}
function validateAvatar(bytes: Uint8Array, declared: string): AvatarImage {
  let size: ReturnType<typeof imageSize>;
  try {
    size = imageSize(bytes);
  } catch {
    throw new Error("Unsupported or malformed avatar image");
  }
  const media: Record<string, [string, string]> = {
      avif: ["image/avif", "avif"],
      jpg: ["image/jpeg", "jpg"],
      png: ["image/png", "png"],
      webp: ["image/webp", "webp"],
    },
    type = size.type ? media[size.type] : undefined;
  if (!type) throw new Error("Avatar must be AVIF, JPEG, PNG, or WebP");
  if (declared && declared.toLowerCase() !== type[0])
    throw new Error("Avatar media type does not match its contents");
  if (!size.width || !size.height || size.width > 8192 || size.height > 8192)
    throw new Error("Avatar dimensions must be between 1 and 8192 pixels");
  if (size.width !== size.height)
    throw new Error("Avatar must be a square image");
  return {
    media_type: type[0],
    extension: type[1],
    width: size.width,
    height: size.height,
  };
}
export async function uploadAvatar(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "multipart");
  if (session instanceof Response) return session;
  let form: FormData;
  try {
    const bytes = await readBytes(ctx.request, MAX_AVATAR_BYTES + 65536);
    form = await new Request(ctx.request.url, {
      method: "POST",
      headers: ctx.request.headers,
      body: bytes,
    }).formData();
  } catch (error) {
    if (error instanceof RequestError && error.status === 413)
      return problem(
        413,
        "invalid_request",
        "Request body is too large",
        ctx.correlationId,
      );
    return invalidRequest(ctx, "Invalid multipart form data");
  }
  const file = form.get("avatar");
  if (!file || typeof file === "string")
    return invalidRequest(ctx, "A single avatar file is required");
  if (file.size === 0 || file.size > MAX_AVATAR_BYTES)
    return problem(
      413,
      "invalid_request",
      "Avatar must be between 1 byte and 10 MiB",
      ctx.correlationId,
    );
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size || bytes.length > MAX_AVATAR_BYTES)
    return problem(
      413,
      "invalid_request",
      "Avatar must be between 1 byte and 10 MiB",
      ctx.correlationId,
    );
  let image: AvatarImage;
  try {
    image = validateAvatar(bytes, file.type);
  } catch (error) {
    return invalidRequest(
      ctx,
      error instanceof Error
        ? error.message
        : "Unsupported or malformed avatar image",
    );
  }
  const time = now(),
    id = uuid(),
    key = "avatars/" + session.principal_id + "/" + id + "." + image.extension,
    digest = await sha256(bytes),
    bucket = ctx.env.AVATARS;
  const stored = await bucket.put(key, bytes, {
    httpMetadata: {
      contentType: image.media_type,
      cacheControl: "public, max-age=31536000, immutable",
      contentDisposition: "inline",
    },
    customMetadata: { avatar_id: id, principal_id: session.principal_id },
    sha256: digest,
    onlyIf: { etagDoesNotMatch: "*" },
  });
  if (!stored)
    throw new Error("Generated avatar object key unexpectedly exists");
  const db = ctx.env.DB,
    p = session.principal_id,
    old = await db
      .prepare(
        "SELECT r2_key FROM avatar_assets WHERE principal_id=?1 AND is_current=1",
      )
      .bind(p)
      .first<{ r2_key: string }>();
  try {
    await db.batch([
      db
        .prepare(
          "UPDATE avatar_assets SET state='deleted',is_current=0,updated_at=?2 WHERE principal_id=?1 AND is_current=1",
        )
        .bind(p, time),
      db
        .prepare(
          "INSERT INTO avatar_assets(avatar_id,principal_id,r2_key,media_type,byte_size,width,height,content_digest,state,is_current,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'ready',1,?9,?9)",
        )
        .bind(
          id,
          p,
          key,
          image.media_type,
          file.size,
          image.width,
          image.height,
          digest,
          time,
        ),
      db
        .prepare(
          "UPDATE human_profiles SET avatar_r2_key=?2,updated_at=?3 WHERE principal_id=?1",
        )
        .bind(p, key, time),
    ]);
  } catch (error) {
    try {
      await bucket.delete(key);
    } catch (cleanup) {
      console.error("avatar_compensation_failed", {
        avatar_id: id,
        correlation_id: ctx.correlationId,
        error: cleanup,
      });
    }
    throw error;
  }
  if (old)
    try {
      await bucket.delete(old.r2_key);
    } catch (error) {
      console.error("avatar_old_object_cleanup_failed", {
        avatar_id: id,
        correlation_id: ctx.correlationId,
        old_key: old.r2_key,
        error,
      });
    }
  return accountJson(
    ctx,
    {
      avatar_id: id,
      url: avatarOrigin(ctx.env) + "/" + key,
      media_type: image.media_type,
      width: image.width,
      height: image.height,
      updated_at: dateTime(time),
    },
    201,
  );
}
export async function deleteAvatar(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, "none");
  if (session instanceof Response) return session;
  const db = ctx.env.DB,
    p = session.principal_id,
    time = now(),
    old = await db
      .prepare(
        "SELECT r2_key FROM avatar_assets WHERE principal_id=?1 AND is_current=1",
      )
      .bind(p)
      .first<{ r2_key: string }>();
  await db.batch([
    db
      .prepare(
        "UPDATE avatar_assets SET state='deleted',is_current=0,updated_at=?2 WHERE principal_id=?1 AND is_current=1",
      )
      .bind(p, time),
    db
      .prepare(
        "UPDATE human_profiles SET avatar_r2_key=NULL,updated_at=?2 WHERE principal_id=?1",
      )
      .bind(p, time),
  ]);
  if (old)
    try {
      await ctx.env.AVATARS.delete(old.r2_key);
    } catch (error) {
      console.error("avatar_delete_cleanup_failed", {
        correlation_id: ctx.correlationId,
        old_key: old.r2_key,
        error,
      });
    }
  return noContent(ctx);
}
