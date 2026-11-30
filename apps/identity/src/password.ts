import { argon2Digest } from "./password-kdf";
import { inputObject } from "./request-input";
import * as repository from "./repository";
import type { Context, Env } from "./types";
import * as registrationEmail from "./registration-email";
import {
  secret,
  base64url,
  randomToken as randomSecret,
  timingSafeEqual as equalBytes,
  hmac as hmacDigest,
} from "./crypto";
import { dateTime, now as nowSeconds, uuid as id } from "./core";
import { validateBrowserMutation, validateBrowserCsrf } from "./guard";
import {
  normalizeEmail,
  normalizeUsername,
  normalizeMobile,
  parseLoginIdentifier as loginIdentifier,
  validatePassword,
  trimUnicode,
} from "./domain";
export const PASSWORD_PARAMETERS =
  '{"algorithm":"argon2id","version":19,"memory_kib":19456,"iterations":2,"parallelism":1}';
const DUMMY_PASSWORD_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$c29tZS1maXhlZC1zYWx0$MeZ7LaoKcHj8oWkYckLpDrLFIW8VOfUCFSSqu2V9fcI";
const encoder = new TextEncoder();
interface PasswordIdentity {
  principal_id: string;
  password_hash: string;
  password_version: number;
  lifecycle_state: string;
}
interface Mobile {
  country_calling_code: string;
  national_number: string;
}
interface RegistrationInput {
  username: string;
  password: string;
  display_name: string;
  email: string;
  email_verification_token?: string;
  authorization_transaction_id?: string;
  mobile?: Mobile;
  locale?: string;
  registration_capability?: string;
  profile?: {
    status_message?: string;
    favorite_character?: string;
    interests?: string[];
  };
}
interface AuthenticationInput {
  login: string;
  password: string;
  authorization_transaction_id?: string;
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
}
function decodeBase64(value: string): Uint8Array {
  return Uint8Array.from(
    atob(value.replace(/-/g, "+").replace(/_/g, "/")),
    (c) => c.charCodeAt(0),
  );
}
function randomBytes(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}
function blob(value: Uint8Array | number[] | ArrayBuffer): ArrayBuffer {
  return Uint8Array.from(
    value instanceof ArrayBuffer ? new Uint8Array(value) : value,
  ).buffer;
}
function json(
  value: unknown,
  status: number,
  correlation: string,
  cookieValue?: string,
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-moesegfault-correlation-id": correlation,
  });
  if (cookieValue) headers.append("set-cookie", cookieValue);
  return new Response(JSON.stringify(value), { status, headers });
}
function problem(
  status: number,
  code: string,
  title: string,
  correlation: string,
): Response {
  const response = json(
    {
      type: `https://identity.moesegfault.dev/problems/${code}`,
      title,
      status,
      error_code: code,
      correlation_id: correlation,
    },
    status,
    correlation,
  );
  response.headers.set("content-type", "application/problem+json");
  return response;
}
async function anonymousMutationProblem(
  request: Request,
  env: Env,
  correlation: string,
): Promise<Response | null> {
  if (Number(request.headers.get("content-length")) > 65536)
    return problem(
      413,
      "invalid_request",
      "Request body is too large",
      correlation,
    );
  if (!(await validBrowser(request, env)))
    return problem(
      403,
      "invalid_request",
      "Invalid browser request context",
      correlation,
    );
  return null;
}
async function validBrowser(request: Request, env: Env): Promise<boolean> {
  return (
    validateBrowserMutation(request, env) === null &&
    (await validateBrowserCsrf(request, secret(env, "CSRF_PEPPER")))
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes();
  const hash = argon2Digest(encoder.encode(password), salt, {
    version: 19,
    m: 19456,
    t: 2,
    p: 1,
    dkLen: 32,
  });
  return `$argon2id$v=19$m=19456,t=2,p=1$${base64(salt)}$${base64(hash)}`;
}
export async function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  const match =
    /^\$(argon2id|argon2i|argon2d)\$v=(16|19)\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(
      encoded,
    );
  if (!match) return false;
  try {
    const expected = decodeBase64(match[7]!);
    const options = {
      version: Number(match[2]),
      m: Number(match[3]),
      t: Number(match[4]),
      p: Number(match[5]),
      dkLen: expected.length,
    };
    return equalBytes(
      argon2Digest(
        encoder.encode(password),
        decodeBase64(match[6]!),
        options,
        match[1] as "argon2id" | "argon2i" | "argon2d",
      ),
      expected,
    );
  } catch {
    return false;
  }
}
function optionalText(value: unknown, max: number): boolean {
  return (
    value == null ||
    (typeof value === "string" &&
      Array.from(value).length <= max &&
      !/[\p{Cc}]/u.test(value))
  );
}
async function registrationDecision(
  db: D1Database,
  env: Env,
  capability: string | undefined,
  time: number,
): Promise<{ policy_revision: number; capability_id: string | null } | null> {
  const separator = capability?.indexOf(".") ?? -1;
  const publicId =
    capability && separator >= 0 ? capability.slice(0, separator) : null;
  const digest =
    capability && separator >= 0
      ? await hmacDigest(
          secret(env, "REGISTRATION_PEPPER"),
          capability.slice(separator + 1),
        )
      : null;
  return repository.registrationDecision(db, publicId, digest, time);
}
async function registrationAuthorizationPending(
  db: D1Database,
  authorization: string | undefined,
  time: number,
): Promise<boolean> {
  return (
    !authorization ||
    !!(await db
      .prepare(
        "SELECT authorization_transaction_id FROM oauth_authorization_transactions WHERE authorization_transaction_id=?1 AND state='awaiting_authentication' AND expires_at>?2",
      )
      .bind(authorization, time)
      .first())
  );
}
function identifierStatement(
  db: D1Database,
  identifier: string,
  principal: string,
  kind: string,
  value: string,
  normalized: string,
  calling: string | null,
  national: string | null,
  verified: boolean,
  time: number,
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,country_calling_code,national_number,is_primary,verification_state,verified_at,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,1,?8,?9,?10,?10)",
    )
    .bind(
      identifier,
      principal,
      kind,
      value,
      normalized,
      calling,
      national,
      verified ? "verified" : "unverified",
      verified ? time : null,
      time,
    );
}

export async function register(ctx: Context): Promise<Response> {
  const { request, env, correlationId: correlation } = ctx;
  const invalid = (title: string) =>
    problem(400, "invalid_request", title, correlation);
  const blocked = await anonymousMutationProblem(request, env, correlation);
  if (blocked) return blocked;
  let input: RegistrationInput;
  try {
    const raw = inputObject(
      await request.json(),
      [
        "username",
        "password",
        "display_name",
        "email",
        "email_verification_token",
        "authorization_transaction_id",
        "mobile",
        "locale",
        "registration_capability",
        "profile",
      ],
      ["username", "password", "display_name", "email"],
    );
    if (raw.mobile != null)
      inputObject(
        raw.mobile,
        ["country_calling_code", "national_number"],
        ["country_calling_code", "national_number"],
      );
    if (raw.locale !== undefined && typeof raw.locale !== "string")
      throw new Error("locale");
    if (raw.profile === null) throw new Error("profile");
    if (raw.profile != null) {
      const profile = inputObject(raw.profile, [
        "status_message",
        "favorite_character",
        "interests",
      ]);
      if (
        profile.interests !== undefined &&
        (!Array.isArray(profile.interests) ||
          profile.interests.some((item) => typeof item !== "string"))
      )
        throw new Error("profile");
    }
    input = raw as unknown as RegistrationInput;
  } catch {
    return invalid("Invalid JSON request");
  }
  let username: string;
  try {
    username = normalizeUsername(input.username);
  } catch {
    return invalid("Invalid registration fields");
  }
  try {
    validatePassword(input.password);
  } catch {
    return invalid("Password must contain 15 to 128 characters");
  }
  let email: string;
  try {
    email = normalizeEmail(input.email);
  } catch {
    return invalid("Invalid email address");
  }
  let mobile: string | null = null;
  if (input.mobile) {
    if (
      !input.mobile.country_calling_code.startsWith("+") ||
      !/^[0-9]*$/.test(input.mobile.national_number)
    )
      return invalid("Invalid mobile number");
    try {
      mobile = normalizeMobile(
        input.mobile.country_calling_code,
        input.mobile.national_number,
      );
    } catch {
      return invalid("Invalid mobile number");
    }
  }
  const displayName = trimUnicode(input.display_name);
  const locale = input.locale ?? "zh-CN";
  if (
    !displayName ||
    Array.from(displayName).length > 80 ||
    encoder.encode(locale).length < 2 ||
    encoder.encode(locale).length > 35
  )
    return invalid("Invalid registration fields");
  const profile = input.profile ?? {};
  const interests = profile.interests ?? [];
  if (
    !optionalText(profile.status_message, 100) ||
    !optionalText(profile.favorite_character, 100) ||
    interests.length > 20 ||
    interests.some((value) => !value || Array.from(value).length > 40)
  )
    return invalid("Invalid profile fields");
  if (new Set(interests).size !== interests.length)
    return invalid("Profile interests must be unique");
  const db = env.DB;
  const time = nowSeconds();
  if (
    !(await registrationAuthorizationPending(
      db,
      input.authorization_transaction_id,
      time,
    ))
  )
    return invalid("Invalid authorization transaction");
  const decision = await registrationDecision(
    db,
    env,
    input.registration_capability,
    time,
  );
  if (!decision)
    return problem(
      403,
      "registration_disabled",
      "Registration is not available",
      correlation,
    );
  const proof = await registrationEmail.authorize(
    request,
    env,
    email,
    input.email_verification_token,
  );
  if (!proof)
    return problem(
      403,
      "email_verification_required",
      "Verify your email before creating an account",
      correlation,
    );
  if (!proof.allowsAuthorization(input.authorization_transaction_id))
    return invalid("Invalid authorization transaction");
  const passwordHash = await hashPassword(input.password);
  const principal = crypto.randomUUID();
  const usernameId = id();
  const emailId = id();
  const mobileId = mobile ? id() : null;
  const transaction = id();
  const session = id();
  const sessionWire = randomSecret();
  const audit = id();
  const sessionDigest = await hmacDigest(
    secret(env, "SESSION_PEPPER"),
    sessionWire,
  );
  const transactionDigest = await crypto.subtle.digest(
    "SHA-256",
    randomBytes(),
  );
  const statements = [
    db
      .prepare(
        "INSERT INTO principals(principal_id,kind,lifecycle_state,webauthn_user_handle,created_at,updated_at,state_changed_at) VALUES(?1,'human','active',?2,?3,?3,?3)",
      )
      .bind(principal, blob(randomBytes()), time),
    db
      .prepare(
        "INSERT INTO password_registration_transactions(transaction_id,registration_capability_id,request_digest,state,created_at,expires_at,consumed_at,result_principal_id) VALUES(?1,?2,?3,'consumed_success',?4,?5,?4,?6)",
      )
      .bind(
        transaction,
        decision.capability_id,
        transactionDigest,
        time,
        time + 300,
        principal,
      ),
    db
      .prepare(
        "INSERT INTO human_profiles(principal_id,display_name,locale,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
      )
      .bind(principal, displayName, locale, time),
    db
      .prepare(
        "INSERT INTO account_profile_details(principal_id,status_message,favorite_character,interests_json,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
      )
      .bind(
        principal,
        profile.status_message ?? null,
        profile.favorite_character ?? null,
        JSON.stringify(
          [...interests].sort((left, right) => {
            const a = Array.from(
              left,
              (character) => character.codePointAt(0)!,
            );
            const b = Array.from(
              right,
              (character) => character.codePointAt(0)!,
            );
            for (let i = 0; i < Math.min(a.length, b.length); i++)
              if (a[i] !== b[i]) return a[i]! - b[i]!;
            return a.length - b.length;
          }),
        ),
        time,
      ),
    db
      .prepare(
        "INSERT INTO account_preferences(principal_id,locale,created_at,updated_at) VALUES(?1,?2,?3,?3)",
      )
      .bind(principal, locale, time),
    identifierStatement(
      db,
      usernameId,
      principal,
      "username",
      username,
      username,
      null,
      null,
      true,
      time,
    ),
    identifierStatement(
      db,
      emailId,
      principal,
      "email",
      trimUnicode(input.email),
      email,
      null,
      null,
      true,
      time,
    ),
    db
      .prepare(
        "INSERT INTO password_credentials(principal_id,password_hash,hash_algorithm,hash_parameters_json,password_version,created_at,updated_at) VALUES(?1,?2,'argon2id',?3,1,?4,?4)",
      )
      .bind(principal, passwordHash, PASSWORD_PARAMETERS, time),
    db
      .prepare(
        "INSERT INTO identity_sessions(session_id,session_digest,principal_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES(?1,?2,?3,'password','[\"password\"]','urn:moesegfault:acr:password',?4,?4,?5,?6)",
      )
      .bind(
        session,
        blob(sessionDigest),
        principal,
        time,
        time + 43200,
        time + 2592000,
      ),
    db
      .prepare(
        "INSERT INTO session_authentication_methods(session_id,sequence,method,authenticated_at) VALUES(?1,1,'password',?2)",
      )
      .bind(session, time),
    db
      .prepare(
        "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) VALUES(?1,'identity.registration.completed',?2,?2,?3,?3,'success',?4,?5,'{\"method\":\"password\"}')",
      )
      .bind(audit, time, principal, correlation, decision.policy_revision),
    db
      .prepare(
        "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)",
      )
      .bind(
        audit,
        `security-audit/${dateTime(time).slice(0, 10)}/${audit}.json`,
        time,
      ),
  ];
  if (mobile && mobileId && input.mobile)
    statements.splice(
      7,
      0,
      identifierStatement(
        db,
        mobileId,
        principal,
        "mobile",
        mobile,
        mobile,
        trimUnicode(input.mobile.country_calling_code),
        trimUnicode(input.mobile.national_number),
        false,
        time,
      ),
    );
  if (decision.capability_id)
    statements.push(
      db
        .prepare(
          "INSERT INTO registration_capability_uses(capability_id,password_registration_id,consumed_by_principal_id,request_digest,used_at) VALUES(?1,?2,?3,?4,?5)",
        )
        .bind(
          decision.capability_id,
          transaction,
          principal,
          transactionDigest,
          time,
        ),
    );
  statements.push(proof.consume(db, principal, time));
  if (input.authorization_transaction_id) {
    statements.push(
      db
        .prepare(
          "UPDATE oauth_authorization_transactions SET principal_id=?2,identity_session_id=?3,state='authenticated' WHERE authorization_transaction_id=?1 AND state='awaiting_authentication' AND expires_at>unixepoch()",
        )
        .bind(input.authorization_transaction_id, principal, session),
    );
    statements.push(
      db
        .prepare(
          "INSERT INTO session_authentication_methods(session_id,sequence,method,authenticated_at) SELECT ?3,1,'password',?4 WHERE NOT EXISTS(SELECT 1 FROM oauth_authorization_transactions WHERE authorization_transaction_id=?1 AND state='authenticated' AND principal_id=?2 AND identity_session_id=?3 AND expires_at>unixepoch())",
        )
        .bind(input.authorization_transaction_id, principal, session, time),
    );
  }
  try {
    await db.batch(statements);
  } catch (error) {
    if (/constraint|unique/i.test(String(error))) {
      if (
        !(await registrationAuthorizationPending(
          db,
          input.authorization_transaction_id,
          nowSeconds(),
        ))
      )
        return invalid("Invalid authorization transaction");
      return problem(
        409,
        "identifier_conflict",
        "An account identifier is already in use",
        correlation,
      );
    }
    throw error;
  }
  const stamp = dateTime(time);
  const identifiers = [
    {
      identifier_id: usernameId,
      kind: "username",
      value: username,
      is_primary: true,
      verification_state: "verified",
      verified_at: stamp,
      created_at: stamp,
      updated_at: stamp,
    },
    {
      identifier_id: emailId,
      kind: "email",
      value: trimUnicode(input.email),
      is_primary: true,
      verification_state: "verified",
      verified_at: stamp,
      created_at: stamp,
      updated_at: stamp,
    },
  ];
  const account = {
    principal_id: principal,
    lifecycle_state: "active",
    profile: { display_name: displayName, avatar_url: null, locale },
    identifiers:
      mobile && mobileId
        ? [
            ...identifiers,
            {
              identifier_id: mobileId,
              kind: "mobile",
              value: mobile,
              is_primary: true,
              verification_state: "unverified",
              verified_at: null,
              created_at: stamp,
              updated_at: stamp,
            },
          ]
        : identifiers,
    created_at: stamp,
    updated_at: stamp,
  };
  return authenticationResponse(
    account,
    session,
    sessionWire,
    env,
    time,
    201,
    correlation,
    input.authorization_transaction_id,
  );
}

async function reservePasswordAttempt(
  db: D1Database,
  bucket: Uint8Array,
  time: number,
): Promise<number | null> {
  const reserved = await db
    .prepare(
      "INSERT INTO password_auth_attempts(bucket_digest,attempt_count,last_attempt_at,next_allowed_at,expires_at) VALUES(?1,1,?2,?2,?3) ON CONFLICT(bucket_digest) DO UPDATE SET attempt_count=CASE WHEN password_auth_attempts.expires_at<=excluded.last_attempt_at THEN 1 ELSE password_auth_attempts.attempt_count+1 END,last_attempt_at=excluded.last_attempt_at,next_allowed_at=CASE WHEN password_auth_attempts.expires_at<=excluded.last_attempt_at OR password_auth_attempts.attempt_count<4 THEN excluded.last_attempt_at ELSE excluded.last_attempt_at + min(3600, 1 << min(12, password_auth_attempts.attempt_count-4)) END,expires_at=excluded.expires_at WHERE password_auth_attempts.expires_at<=excluded.last_attempt_at OR (password_auth_attempts.attempt_count<100 AND password_auth_attempts.next_allowed_at<=excluded.last_attempt_at) RETURNING attempt_count",
    )
    .bind(blob(bucket), time, time + 86400)
    .first();
  if (reserved) return null;
  const row = await db
    .prepare(
      "SELECT attempt_count,next_allowed_at,expires_at FROM password_auth_attempts WHERE bucket_digest=?1",
    )
    .bind(blob(bucket))
    .first<{
      attempt_count: number;
      next_allowed_at: number;
      expires_at: number;
    }>();
  return Math.max(
    1,
    row
      ? (row.attempt_count >= 100 ? row.expires_at : row.next_allowed_at) - time
      : 1,
  );
}
export async function purgeExpiredAttempts(
  db: D1Database,
  time: number,
  limit: number,
): Promise<void> {
  await db
    .prepare(
      "DELETE FROM password_auth_attempts WHERE bucket_digest IN (SELECT bucket_digest FROM password_auth_attempts WHERE expires_at<=?1 ORDER BY expires_at LIMIT ?2)",
    )
    .bind(time, Math.min(limit, 500))
    .run();
}
export async function authenticate(ctx: Context): Promise<Response> {
  const { request, env, correlationId: correlation } = ctx;
  const blocked = await anonymousMutationProblem(request, env, correlation);
  if (blocked) return blocked;
  let input: AuthenticationInput;
  try {
    input = inputObject(
      await request.json(),
      ["login", "password", "authorization_transaction_id"],
      ["login", "password"],
    ) as unknown as AuthenticationInput;
  } catch {
    return problem(400, "invalid_request", "Invalid JSON request", correlation);
  }
  const failed = () =>
    problem(401, "authentication_failed", "Authentication failed", correlation);
  if (Array.from(input.password).length > 128) return failed();
  const db = env.DB;
  const normalized = loginIdentifier(input.login);
  const identity = normalized
    ? await db
        .prepare(
          "SELECT p.principal_id,p.lifecycle_state,c.password_hash,c.password_version FROM identifiers i JOIN principals p ON p.principal_id=i.principal_id JOIN password_credentials c ON c.principal_id=p.principal_id WHERE i.kind=?1 AND i.normalized_value=?2 AND (i.kind='username' OR i.verification_state='verified') LIMIT 1",
        )
        .bind(normalized.kind, normalized.value)
        .first<PasswordIdentity>()
    : null;
  const time = nowSeconds();
  const scope = identity
    ? `password-auth:principal:${identity.principal_id}`
    : normalized
      ? `password-auth:unknown:${normalized.kind}:${normalized.value}`
      : `password-auth:invalid:${input.login}`;
  const bucket = await hmacDigest(secret(env, "SESSION_PEPPER"), scope);
  const retry = await reservePasswordAttempt(db, bucket, time);
  if (retry !== null) {
    const response = problem(
      429,
      "rate_limited",
      "Too many authentication attempts",
      correlation,
    );
    response.headers.set("retry-after", String(retry));
    return response;
  }
  const matches = await verifyPassword(
    input.password,
    identity?.password_hash ?? DUMMY_PASSWORD_HASH,
  );
  if (!matches || !identity || identity.lifecycle_state !== "active")
    return failed();
  if (
    !(await registrationAuthorizationPending(
      db,
      input.authorization_transaction_id,
      time,
    ))
  )
    return problem(
      400,
      "invalid_request",
      "Invalid authorization transaction",
      correlation,
    );
  const session = id();
  const sessionWire = randomSecret();
  const digest = await hmacDigest(secret(env, "SESSION_PEPPER"), sessionWire);
  const audit = id();
  const statements = [
    db
      .prepare("DELETE FROM password_auth_attempts WHERE bucket_digest=?1")
      .bind(blob(bucket)),
    db
      .prepare(
        "INSERT INTO identity_sessions(session_id,session_digest,principal_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) SELECT ?1,?2,p.principal_id,'password','[\"password\"]','urn:moesegfault:acr:password',?5,?5,?6,?7 FROM principals p JOIN password_credentials c ON c.principal_id=p.principal_id WHERE p.principal_id=?3 AND p.lifecycle_state='active' AND c.password_hash=?4 AND c.password_version=?8",
      )
      .bind(
        session,
        blob(digest),
        identity.principal_id,
        identity.password_hash,
        time,
        time + 43200,
        time + 2592000,
        identity.password_version,
      ),
    db
      .prepare(
        "INSERT INTO session_authentication_methods(session_id,sequence,method,authenticated_at) VALUES(?1,1,'password',?2)",
      )
      .bind(session, time),
    db
      .prepare(
        "UPDATE password_credentials SET last_used_at=?2 WHERE principal_id=?1",
      )
      .bind(identity.principal_id, time),
    db
      .prepare(
        "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) VALUES(?1,'identity.authentication.succeeded',?2,?2,?3,?3,'success',?4,1,'{\"method\":\"password\"}')",
      )
      .bind(audit, time, identity.principal_id, correlation),
    db
      .prepare(
        "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)",
      )
      .bind(
        audit,
        `security-audit/${dateTime(time).slice(0, 10)}/${audit}.json`,
        time,
      ),
  ];
  if (input.authorization_transaction_id)
    statements.push(
      db
        .prepare(
          "UPDATE oauth_authorization_transactions SET principal_id=?2,identity_session_id=?3,state='authenticated' WHERE authorization_transaction_id=?1 AND state='awaiting_authentication' AND expires_at>?4",
        )
        .bind(
          input.authorization_transaction_id,
          identity.principal_id,
          session,
          time,
        ),
    );
  try {
    await db.batch(statements);
  } catch (error) {
    if (/foreign key constraint/i.test(String(error))) {
      const current = await db
        .prepare(
          "SELECT 1 AS current FROM principals p JOIN password_credentials c ON c.principal_id=p.principal_id WHERE p.principal_id=?1 AND p.lifecycle_state='active' AND c.password_hash=?2 AND c.password_version=?3",
        )
        .bind(
          identity.principal_id,
          identity.password_hash,
          identity.password_version,
        )
        .first();
      if (!current) return failed();
    }
    throw error;
  }
  const account = await db
    .prepare(
      "SELECT p.principal_id,p.lifecycle_state,h.display_name,h.locale FROM principals p JOIN human_profiles h ON h.principal_id=p.principal_id WHERE p.principal_id=?1",
    )
    .bind(identity.principal_id)
    .first<{
      principal_id: string;
      lifecycle_state: string;
      display_name: string;
      locale: string;
    }>();
  return authenticationResponse(
    account
      ? {
          principal_id: account.principal_id,
          lifecycle_state: account.lifecycle_state,
          profile: {
            display_name: account.display_name,
            locale: account.locale,
          },
        }
      : { principal_id: identity.principal_id },
    session,
    sessionWire,
    env,
    time,
    200,
    correlation,
    input.authorization_transaction_id,
  );
}
async function authenticationResponse(
  account: unknown,
  sessionId: string,
  wire: string,
  env: Env,
  time: number,
  status: number,
  correlation: string,
  authorization?: string,
): Promise<Response> {
  const body: Record<string, unknown> = {
    account,
    session: {
      session_id: sessionId,
      authentication_method: "password",
      authenticator_id: null,
      binding_id: null,
      amr: ["password"],
      acr: "urn:moesegfault:acr:password",
      is_current: true,
      authenticated_at: dateTime(time),
      last_seen_at: dateTime(time),
      expires_at: dateTime(time + 2592000),
      revoked_at: null,
    },
    csrf_token: base64url(await hmacDigest(secret(env, "CSRF_PEPPER"), wire)),
    csrf_expires_at: dateTime(time + 43200),
  };
  if (authorization)
    body.authorization_resume_uri = `${env.ISSUER ?? "https://identity.moesegfault.dev"}/v1/oauth/authorization-transactions/${authorization}/resume`;
  return json(
    body,
    status,
    correlation,
    `__Host-identity_session=${wire}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
  );
}
