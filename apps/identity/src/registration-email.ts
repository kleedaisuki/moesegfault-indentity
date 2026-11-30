import type { Context, Env } from "./types";
import * as email from "./email-verification";
import { drainEmailJob } from "./account-email";
import { trimUnicode } from "./domain";
import {
  base64url,
  unbase64url as decodeBase64,
  timingSafeEqual as equalBytes,
  hmac as hmacDigest,
  secret,
} from "./crypto";
import { uuid as id, now as nowSeconds, dateTime, json, problem } from "./core";
import { cookie, validateBrowserMutation, validateBrowserCsrf } from "./guard";
import { normalizeEmail } from "./domain";
import { inputObject } from "./request-input";
import * as repository from "./repository";
const blob = (value: Uint8Array): ArrayBuffer => Uint8Array.from(value).buffer;
async function validBrowser(request: Request, env: Env): Promise<boolean> {
  return (
    validateBrowserMutation(request, env) === null &&
    (await validateBrowserCsrf(request, secret(env, "CSRF_PEPPER")))
  );
}
async function registrationDecision(
  db: D1Database,
  env: Env,
  capability: string | undefined,
  time: number,
): Promise<unknown> {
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

interface Challenge {
  destination_digest: number[];
  browser_digest: number[];
  code_digest: number[];
  state: string;
  proof_expires_at: number | null;
}
const BROWSER_COOKIE = "__Host-identity_browser";
const browserDigest = (pepper: string, browser: string) =>
  hmacDigest(pepper, `signup-browser.v1:${browser}`);
const signupCodeDigest = (
  pepper: string,
  transaction: string,
  destination: Uint8Array,
  code: string,
) =>
  hmacDigest(
    pepper,
    `signup-code.v1:${transaction}:${base64url(destination)}:${code}`,
  );
const proofSecret = (
  pepper: string,
  transaction: string,
  destination: Uint8Array,
  browser: Uint8Array,
) =>
  hmacDigest(
    pepper,
    `signup-proof.v1:${transaction}:${base64url(destination)}:${base64url(browser)}`,
  );
function renewBrowser(response: Response, browser: string): Response {
  response.headers.append(
    "set-cookie",
    `${BROWSER_COOKIE}=${browser}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=600`,
  );
  return response;
}
async function validatedBrowser(
  request: Request,
  env: Env,
): Promise<string | null> {
  return (await validBrowser(request, env))
    ? cookie(request, BROWSER_COOKIE)
    : null;
}
async function authorizationPending(
  db: D1Database,
  authorization: string | undefined,
): Promise<boolean> {
  return (
    !authorization ||
    !!(await db
      .prepare(
        "SELECT 1 AS found FROM oauth_authorization_transactions WHERE authorization_transaction_id=?1 AND state='awaiting_authentication' AND expires_at>unixepoch()",
      )
      .bind(authorization)
      .first())
  );
}
async function renewAuthorization(
  db: D1Database,
  authorization: string | undefined,
  expiry: number,
): Promise<boolean> {
  if (!authorization) return true;
  const result = await db
    .prepare(
      "UPDATE oauth_authorization_transactions SET expires_at=MAX(expires_at,?2) WHERE authorization_transaction_id=?1 AND state='awaiting_authentication' AND expires_at>unixepoch()",
    )
    .bind(authorization, expiry)
    .run();
  return result.meta.changes === 1;
}
function expired(correlation: string): Response {
  return problem(
    400,
    "authorization_transaction_expired",
    "Restart sign-in to continue",
    correlation,
  );
}

export async function start(ctx: Context): Promise<Response> {
  const { request, env, correlationId: correlation } = ctx;
  const browser = await validatedBrowser(request, env);
  if (!browser)
    return problem(
      403,
      "invalid_request",
      "Browser CSRF validation failed",
      correlation,
    );
  let input: {
    email: string;
    authorization_transaction_id?: string;
    registration_capability?: string;
  };
  try {
    input = inputObject(
      await request.json(),
      ["email", "authorization_transaction_id", "registration_capability"],
      ["email"],
    ) as unknown as typeof input;
  } catch {
    return problem(
      400,
      "invalid_request",
      "Invalid email request",
      correlation,
    );
  }
  let destination: string;
  try {
    destination = normalizeEmail(input.email);
  } catch {
    return problem(
      400,
      "invalid_request",
      "Invalid email address",
      correlation,
    );
  }
  const db = env.DB;
  if (!(await authorizationPending(db, input.authorization_transaction_id)))
    return expired(correlation);
  if (
    !(await registrationDecision(
      db,
      env,
      input.registration_capability,
      nowSeconds(),
    ))
  )
    return problem(
      403,
      "registration_disabled",
      "Registration is not available",
      correlation,
    );
  const pepper = secret(env, "CONTACT_VERIFICATION_PEPPER");
  const destinationDigest = await email.destinationDigest(pepper, destination);
  const binding = await browserDigest(pepper, browser);
  const transaction = id();
  const outbox = id();
  const code = email.generateCode();
  const codeDigest = await signupCodeDigest(
    pepper,
    transaction,
    destinationDigest,
    code,
  );
  const payload = await email.sealPayload(
    { recipient: trimUnicode(input.email), code },
    secret(env, "EMAIL_OUTBOX_KEY_V1"),
    outbox,
    transaction,
  );
  const time = nowSeconds();
  try {
    await db.batch([
      db
        .prepare(
          "UPDATE registration_email_transactions SET state='cancelled',consumed_at=?2 WHERE browser_digest=?1 AND state IN ('pending','verified')",
        )
        .bind(blob(binding), time),
      db
        .prepare(
          "INSERT INTO registration_email_transactions(transaction_id,destination_digest,browser_digest,code_digest,created_at,expires_at,authorization_transaction_id) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        )
        .bind(
          transaction,
          blob(destinationDigest),
          blob(binding),
          blob(codeDigest),
          time,
          time + 600,
          input.authorization_transaction_id ?? null,
        ),
      db
        .prepare(
          "INSERT INTO registration_email_outbox(outbox_id,transaction_id,payload_ciphertext,payload_nonce,next_attempt_at,created_at) VALUES(?1,?2,?3,?4,?5,?5)",
        )
        .bind(
          outbox,
          transaction,
          blob(payload.ciphertext),
          blob(payload.nonce),
          time,
        ),
    ]);
  } catch (error) {
    if (String(error).includes("registration_email_rate_limited")) {
      const response = problem(
        429,
        "rate_limited",
        "Wait 60 seconds before requesting another code; limit 5 per hour",
        correlation,
      );
      response.headers.set("retry-after", "60");
      return response;
    }
    throw error;
  }
  if (
    !(await renewAuthorization(
      db,
      input.authorization_transaction_id,
      time + 600,
    ))
  )
    return expired(correlation);
  try {
    await drainEmailJob(env, outbox, time, correlation, "registration");
  } catch (error) {
    console.error("registration_email_delivery_deferred", {
      correlation_id: correlation,
      error: String(error),
    });
  }
  return renewBrowser(
    json(
      {
        transaction_id: transaction,
        expires_at: dateTime(time + 600),
        resend_after: dateTime(time + 60),
        delivery_hint: email.maskEmail(trimUnicode(input.email)),
      },
      201,
      correlation,
    ),
    browser,
  );
}

export async function complete(ctx: Context): Promise<Response> {
  const { request, env, correlationId: correlation } = ctx;
  const browser = await validatedBrowser(request, env);
  if (!browser)
    return problem(
      403,
      "invalid_request",
      "Browser CSRF validation failed",
      correlation,
    );
  let input: { code: string; authorization_transaction_id?: string };
  try {
    input = inputObject(
      await request.json(),
      ["code", "authorization_transaction_id"],
      ["code"],
    ) as unknown as typeof input;
  } catch {
    return problem(400, "invalid_request", "Invalid code request", correlation);
  }
  if (!/^\d{8}$/.test(input.code))
    return problem(
      400,
      "invalid_request",
      "Enter the 8-digit code",
      correlation,
    );
  const transaction = ctx.params.id ?? "";
  const pepper = secret(env, "CONTACT_VERIFICATION_PEPPER");
  const binding = await browserDigest(pepper, browser);
  const db = env.DB;
  const time = nowSeconds();
  if (!(await authorizationPending(db, input.authorization_transaction_id)))
    return expired(correlation);
  const row = await db
    .prepare(
      "UPDATE registration_email_transactions SET attempt_count=attempt_count+1 WHERE transaction_id=?1 AND browser_digest=?2 AND authorization_transaction_id IS ?4 AND ((state='pending' AND expires_at>?3) OR (state='verified' AND proof_expires_at>?3)) AND attempt_count<10 AND NOT EXISTS(SELECT 1 FROM registration_email_consumptions c WHERE c.transaction_id=registration_email_transactions.transaction_id) RETURNING destination_digest,browser_digest,code_digest,state,proof_expires_at",
    )
    .bind(
      transaction,
      blob(binding),
      time,
      input.authorization_transaction_id ?? null,
    )
    .first<Challenge>();
  if (!row)
    return problem(
      400,
      "invalid_transaction",
      "Code expired, replaced, or attempt limit reached",
      correlation,
    );
  if (row.code_digest.length !== 32) throw new Error("invalid signup digest");
  const expected = await signupCodeDigest(
    pepper,
    transaction,
    Uint8Array.from(row.destination_digest),
    input.code,
  );
  if (!equalBytes(expected, Uint8Array.from(row.code_digest))) {
    await db
      .prepare(
        "UPDATE registration_email_transactions SET state='locked',consumed_at=?2 WHERE transaction_id=?1 AND state='pending' AND attempt_count>=10",
      )
      .bind(transaction, time)
      .run();
    return problem(
      400,
      "verification_failed",
      "The verification code is incorrect",
      correlation,
    );
  }
  let expiry = row.proof_expires_at ?? time;
  if (row.state !== "verified") {
    expiry = time + 600;
    const result = await db
      .prepare(
        "UPDATE registration_email_transactions SET state='verified',consumed_at=?2,proof_expires_at=?3 WHERE transaction_id=?1 AND state='pending' AND expires_at>?2",
      )
      .bind(transaction, time, expiry)
      .run();
    if (result.meta.changes === 0)
      return problem(
        409,
        "invalid_transaction",
        "Code is no longer valid",
        correlation,
      );
  }
  if (
    !(await renewAuthorization(db, input.authorization_transaction_id, expiry))
  )
    return expired(correlation);
  const token = await proofSecret(
    pepper,
    transaction,
    Uint8Array.from(row.destination_digest),
    Uint8Array.from(row.browser_digest),
  );
  return renewBrowser(
    json(
      {
        email_verification_token: `${transaction}.${base64url(token)}`,
        expires_at: dateTime(expiry),
      },
      200,
      correlation,
    ),
    browser,
  );
}

/** Carries the immutable mailbox/browser claim into the account-creation transaction. */
export class EmailProof {
  constructor(
    private readonly transaction: string,
    private readonly destination: Uint8Array,
    private readonly browser: Uint8Array,
    private readonly authorization: string | null,
  ) {}
  allowsAuthorization(authorization: string | undefined | null): boolean {
    return this.authorization === null || this.authorization === authorization;
  }
  consume(
    db: D1Database,
    principal: string,
    time: number,
  ): D1PreparedStatement {
    return db
      .prepare(
        "INSERT INTO registration_email_consumptions(transaction_id,principal_id,consumed_at) VALUES((SELECT transaction_id FROM registration_email_transactions t WHERE transaction_id=?1 AND destination_digest=?2 AND browser_digest=?3 AND state='verified' AND proof_expires_at>unixepoch()),?5,?4)",
      )
      .bind(
        this.transaction,
        blob(this.destination),
        blob(this.browser),
        time,
        principal,
      );
  }
}
export async function authorize(
  request: Request,
  env: Env,
  destination: string,
  token: string | undefined | null,
): Promise<EmailProof | null> {
  const at = token?.indexOf(".") ?? -1;
  if (!token || at < 0) return null;
  const transaction = token.slice(0, at);
  const wire = token.slice(at + 1);
  const browser = cookie(request, BROWSER_COOKIE);
  if (!browser) return null;
  const pepper = secret(env, "CONTACT_VERIFICATION_PEPPER");
  const destinationDigest = await email.destinationDigest(pepper, destination);
  const binding = await browserDigest(pepper, browser);
  let bytes: Uint8Array;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(wire)) return null;
    bytes = decodeBase64(wire);
  } catch {
    return null;
  }
  if (
    bytes.length !== 32 ||
    !equalBytes(
      await proofSecret(pepper, transaction, destinationDigest, binding),
      bytes,
    )
  )
    return null;
  const found = await env.DB.prepare(
    "SELECT authorization_transaction_id FROM registration_email_transactions t WHERE transaction_id=?1 AND destination_digest=?2 AND browser_digest=?3 AND state='verified' AND proof_expires_at>?4 AND NOT EXISTS(SELECT 1 FROM registration_email_consumptions c WHERE c.transaction_id=t.transaction_id)",
  )
    .bind(transaction, blob(destinationDigest), blob(binding), nowSeconds())
    .first<{ authorization_transaction_id: string | null }>();
  return found
    ? new EmailProof(
        transaction,
        destinationDigest,
        binding,
        found.authorization_transaction_id,
      )
    : null;
}
