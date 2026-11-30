import type { Context, Env } from './types';
import { now, uuid, problem, readJson } from './core';
import { bytes, secret, timingSafeEqual } from './crypto';
import { mutationSession, pathUuidV7, accountJson } from './account';
import { codeDigest, destinationDigest, generateCode, sealPayload, openPayload, maskEmail, emailPolicy, KEY_REVISION, TEMPLATE_REVISION } from './email-verification';
import { sendVerification } from './notifications';

interface VerificationContact { kind: string; value: string; normalized_value: string; verification_state: string }
interface VerificationRow { code_digest: number[]; destination_digest: number[]; normalized_value: string; state: string; expires_at: number }
interface ClaimedJob { transaction_id: string; payload_ciphertext: number[]; payload_nonce: number[]; attempt_count: number; expires_at: number }
export type EmailQueue = 'contact' | 'registration';
export const CONTACT: EmailQueue = 'contact';
export const REGISTRATION: EmailQueue = 'registration';
function tables(queue: EmailQueue): { outbox: string; transactions: string } {
  return queue === 'contact'
    ? { outbox: 'email_verification_outbox', transactions: 'identifier_verification_transactions' }
    : { outbox: 'registration_email_outbox', transactions: 'registration_email_transactions' };
}
function changed(result: D1Result | undefined): boolean { return (result?.meta.changes ?? 0) > 0; }
function failure(ctx: Context, status: number, code: string, title: string): Response { return problem(status, code, title, ctx.correlationId); }
function dateTime(seconds: number): string { return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z'); }
function clearPendingContact(db: D1Database, contact: string, principal: string, time: number): D1PreparedStatement {
  return db.prepare("UPDATE identifiers SET verification_state='unverified',updated_at=?2 WHERE identifier_id=?1 AND principal_id=?3 AND verification_state='pending' AND NOT EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE identifier_id=?1 AND state='pending')").bind(contact, time, principal);
}
async function contact(db: D1Database, contactId: string, principal: string): Promise<VerificationContact | null> {
  return db.prepare("SELECT kind,value,normalized_value,verification_state FROM identifiers WHERE identifier_id=?1 AND principal_id=?2 AND kind IN ('email','mobile')").bind(contactId, principal).first<VerificationContact>();
}

export async function startContactVerification(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, 'json');
  if (session instanceof Response) return session;
  const contactId = pathUuidV7(ctx, 'contact_id');
  if (!contactId) return failure(ctx, 404, 'not_found', 'Contact was not found');
  const db = ctx.env.DB;
  const target = await contact(db, contactId, session.principal_id);
  if (!target) return failure(ctx, 404, 'not_found', 'Contact was not found');
  if (target.kind === 'mobile') return failure(ctx, 503, 'service_unavailable', 'Mobile verification delivery is not supported');
  if (target.verification_state === 'verified') return failure(ctx, 409, 'identifier_conflict', 'Contact is already verified');
  const policy = emailPolicy(ctx.env);
  const pepper = secret(ctx.env, 'CONTACT_VERIFICATION_PEPPER');
  const key = secret(ctx.env, 'EMAIL_OUTBOX_KEY_V1');
  const time = now(), transactionId = uuid(), outboxId = uuid(), code = generateCode();
  const digest = await codeDigest(pepper, transactionId, target.normalized_value, code);
  const destination = await destinationDigest(pepper, target.normalized_value);
  const sealed = await sealPayload({ recipient: target.normalized_value, code }, key, outboxId, transactionId);
  const expiresAt = time + policy.ttlSeconds, cooldown = time - policy.cooldownSeconds, hourly = time - 3600;
  const results = await db.batch([
    db.prepare("UPDATE identifier_verification_transactions SET state='expired',consumed_at=?2 WHERE identifier_id=?1 AND state='pending' AND expires_at<=?2").bind(contactId, time),
    db.prepare("UPDATE identifier_verification_transactions SET state='cancelled',consumed_at=?2 WHERE identifier_id=?1 AND state='pending' AND created_at<=?6 AND EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?1 AND principal_id=?3 AND kind='email' AND verification_state<>'verified' AND normalized_value=?4) AND NOT EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE destination_digest=?5 AND created_at>?6) AND (SELECT count(*) FROM identifier_verification_transactions WHERE destination_digest=?5 AND created_at>?7)<?8")
      .bind(contactId, time, session.principal_id, target.normalized_value, destination, cooldown, hourly, policy.hourlyLimit),
    db.prepare("INSERT INTO identifier_verification_transactions(transaction_id,identifier_id,code_digest,destination_digest,attempt_count,state,created_at,expires_at) SELECT ?1,?2,?3,?4,0,'pending',?5,?6 WHERE EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?2 AND principal_id=?7 AND kind='email' AND verification_state<>'verified' AND normalized_value=?8) AND NOT EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE identifier_id=?2 AND state='pending') AND NOT EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE destination_digest=?4 AND created_at>?9) AND (SELECT count(*) FROM identifier_verification_transactions WHERE destination_digest=?4 AND created_at>?10)<?11")
      .bind(transactionId, contactId, digest, destination, time, expiresAt, session.principal_id, target.normalized_value, cooldown, hourly, policy.hourlyLimit),
    db.prepare("INSERT INTO email_verification_outbox(outbox_id,transaction_id,payload_ciphertext,payload_nonce,key_revision,template_revision,state,attempt_count,next_attempt_at,created_at) SELECT ?1,?2,?3,?4,?5,?6,'pending',0,?7,?7 WHERE EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE transaction_id=?2 AND state='pending')")
      .bind(outboxId, transactionId, sealed.ciphertext, sealed.nonce, KEY_REVISION, TEMPLATE_REVISION, time),
    db.prepare("UPDATE identifiers SET verification_state=CASE WHEN EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE identifier_id=?1 AND state='pending') THEN 'pending' ELSE 'unverified' END,verified_at=NULL,updated_at=?3 WHERE identifier_id=?1 AND principal_id=?2 AND verification_state<>'verified' AND normalized_value=?4")
      .bind(contactId, session.principal_id, time, target.normalized_value),
  ]);
  if (!changed(results[2])) {
    const current = await contact(db, contactId, session.principal_id);
    if (!current) return failure(ctx, 404, 'not_found', 'Contact was not found');
    if (current.kind !== 'email' || current.verification_state === 'verified' || current.normalized_value !== target.normalized_value) return failure(ctx, 409, 'identifier_conflict', 'Contact changed while verification was starting');
    const response = failure(ctx, 429, 'rate_limited', 'Please wait before requesting another verification code');
    response.headers.set('retry-after', String(policy.cooldownSeconds));
    return response;
  }
  try { await drainEmailJob(ctx.env, outboxId, time, ctx.correlationId, CONTACT); }
  catch (error) { console.error('email_verification_delivery_attempt_failed', { correlation_id: ctx.correlationId, outbox_id: outboxId, error: String(error) }); }
  return accountJson(ctx, { transaction_id: transactionId, expires_at: dateTime(expiresAt), delivery_hint: maskEmail(target.value) }, 201);
}

export async function completeContactVerification(ctx: Context): Promise<Response> {
  const session = await mutationSession(ctx, 'json');
  if (session instanceof Response) return session;
  const contactId = pathUuidV7(ctx, 'contact_id'), transactionId = pathUuidV7(ctx, 'transaction_id');
  if (!contactId || !transactionId) return failure(ctx, 404, 'not_found', 'Verification transaction was not found');
  let input: Record<string, unknown>;
  try { input = await readJson(ctx.request); }
  catch { return failure(ctx, 400, 'invalid_request', 'Invalid verification code'); }
  if (!input || typeof input.code !== 'string' || !/^[0-9]{8}$/.test(input.code) || Object.keys(input).some(key => key !== 'code')) return failure(ctx, 400, 'invalid_request', 'Invalid verification code');
  const db = ctx.env.DB, principal = session.principal_id, time = now();
  const row = await db.prepare('SELECT t.code_digest,t.destination_digest,i.normalized_value,t.state,t.expires_at FROM identifier_verification_transactions t JOIN identifiers i ON i.identifier_id=t.identifier_id WHERE t.transaction_id=?1 AND t.identifier_id=?2 AND i.principal_id=?3').bind(transactionId, contactId, principal).first<VerificationRow>();
  if (!row) return failure(ctx, 404, 'not_found', 'Verification transaction was not found');
  if (row.state !== 'pending' || row.expires_at <= time) {
    if (row.state === 'pending') await db.batch([
      db.prepare("UPDATE identifier_verification_transactions SET state='expired',consumed_at=?2 WHERE transaction_id=?1 AND state='pending' AND expires_at<=?2").bind(transactionId, time),
      clearPendingContact(db, contactId, principal, time),
    ]);
    return failure(ctx, 410, 'transaction_expired', 'Verification transaction is no longer active');
  }
  const pepper = secret(ctx.env, 'CONTACT_VERIFICATION_PEPPER');
  const destination = await destinationDigest(pepper, row.normalized_value);
  if (bytes(row.destination_digest).length !== 32 || !timingSafeEqual(row.destination_digest, destination)) {
    await db.batch([
      db.prepare("UPDATE identifier_verification_transactions SET state='cancelled',consumed_at=?2 WHERE transaction_id=?1 AND state='pending'").bind(transactionId, time),
      clearPendingContact(db, contactId, principal, time),
    ]);
    return failure(ctx, 410, 'transaction_expired', 'Verification transaction is no longer active');
  }
  const presented = await codeDigest(pepper, transactionId, row.normalized_value, input.code);
  if (bytes(row.code_digest).length !== 32 || !timingSafeEqual(row.code_digest, presented)) {
    await db.batch([
      db.prepare("UPDATE identifier_verification_transactions SET attempt_count=attempt_count+1,state=CASE WHEN attempt_count>=9 THEN 'locked' ELSE state END,consumed_at=CASE WHEN attempt_count>=9 THEN ?2 ELSE NULL END WHERE transaction_id=?1 AND state='pending'").bind(transactionId, time),
      clearPendingContact(db, contactId, principal, time),
    ]);
    return failure(ctx, 400, 'invalid_verification_code', 'Invalid verification code');
  }
  const eventId = uuid(), archiveKey = `security-audit/unix-day-${Math.floor(time / 86400)}/${eventId}.json`;
  let completed: D1Result[];
  try {
    // The duplicate-consumption guard deliberately rolls the entire batch back for a losing race.
    completed = await db.batch([
      db.prepare('INSERT INTO identifier_verification_consumptions(transaction_id,consumed_at) VALUES(?1,?2)').bind(transactionId, time),
      db.prepare("UPDATE identifier_verification_transactions SET state='verified',consumed_at=?2 WHERE transaction_id=?1 AND identifier_id=?3 AND state='pending' AND expires_at>?2 AND code_digest=?4 AND destination_digest=?5 AND EXISTS(SELECT 1 FROM identifier_verification_consumptions WHERE transaction_id=?1)").bind(transactionId, time, contactId, presented, destination),
      db.prepare("UPDATE identifiers SET verification_state='verified',verified_at=?2,updated_at=?2 WHERE identifier_id=?1 AND principal_id=?3 AND normalized_value=?5 AND EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE transaction_id=?4 AND identifier_id=?1 AND state='verified')").bind(contactId, time, principal, transactionId, row.normalized_value),
      db.prepare("INSERT INTO identifier_verification_consumptions(transaction_id,consumed_at) SELECT ?1,?2 WHERE NOT EXISTS(SELECT 1 FROM identifier_verification_transactions t JOIN identifiers i ON i.identifier_id=t.identifier_id WHERE t.transaction_id=?1 AND t.identifier_id=?3 AND t.state='verified' AND i.principal_id=?4 AND i.normalized_value=?5 AND i.verification_state='verified')").bind(transactionId, time, contactId, principal, row.normalized_value),
      db.prepare("INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) SELECT ?1,'identity.contact.verified',?2,?2,?3,?3,'success',?4,1,'{\"kind\":\"email\"}' WHERE EXISTS(SELECT 1 FROM identifier_verification_transactions t JOIN identifiers i ON i.identifier_id=t.identifier_id WHERE t.transaction_id=?5 AND t.identifier_id=?6 AND t.state='verified' AND i.principal_id=?3 AND i.verification_state='verified')").bind(eventId, time, principal, ctx.correlationId, transactionId, contactId),
      db.prepare('INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) SELECT audit_event_id,?2,?3 FROM security_audit_events WHERE audit_event_id=?1').bind(eventId, archiveKey, time),
    ]);
  } catch (error) {
    if (!String(error).toLowerCase().includes('unique constraint')) throw error;
    const consumed = await db.prepare('SELECT count(*) AS count FROM identifier_verification_consumptions WHERE transaction_id=?1').bind(transactionId).first<number>('count');
    if ((consumed ?? 0) > 0) return failure(ctx, 409, 'transaction_consumed', 'Verification transaction has already been consumed');
    const active = await db.prepare("SELECT count(*) AS count FROM identifier_verification_transactions t JOIN identifiers i ON i.identifier_id=t.identifier_id WHERE t.transaction_id=?1 AND t.identifier_id=?2 AND t.state='pending' AND t.expires_at>?3 AND i.principal_id=?4 AND i.normalized_value=?5").bind(transactionId, contactId, time, principal, row.normalized_value).first<number>('count');
    return (active ?? 0) > 0 ? failure(ctx, 409, 'identifier_conflict', 'Contact cannot be verified') : failure(ctx, 410, 'transaction_expired', 'Verification transaction is no longer active');
  }
  if (!changed(completed[0]) || !changed(completed[1]) || !changed(completed[2])) return failure(ctx, 410, 'transaction_expired', 'Verification transaction is no longer active');
  const item = await db.prepare('SELECT identifier_id,kind,value,country_calling_code,national_number,is_primary,verification_state,verified_at,created_at,updated_at FROM identifiers WHERE identifier_id=?1 AND principal_id=?2').bind(contactId, principal).first<Record<string, unknown>>();
  if (!item) throw new Error('verified contact projection missing');
  return accountJson(ctx, { contact_id: item.identifier_id, ...item, is_primary: Boolean(item.is_primary), verified_at: item.verified_at === null ? null : dateTime(Number(item.verified_at)), created_at: dateTime(Number(item.created_at)), updated_at: dateTime(Number(item.updated_at)) });
}

async function retireInactiveEmailJobs(db: D1Database, time: number, queue: EmailQueue): Promise<void> {
  const { outbox, transactions } = tables(queue);
  const statements = [db.prepare(`UPDATE ${transactions} SET state='expired',consumed_at=?1 WHERE state='pending' AND expires_at<=?1`).bind(time)];
  if (queue === CONTACT) statements.push(db.prepare("UPDATE identifiers SET verification_state='unverified',updated_at=?1 WHERE verification_state='pending' AND NOT EXISTS(SELECT 1 FROM identifier_verification_transactions WHERE identifier_id=identifiers.identifier_id AND state='pending')").bind(time));
  statements.push(db.prepare(`UPDATE ${outbox} SET state='dead',payload_ciphertext=NULL,payload_nonce=NULL,next_attempt_at=NULL,lease_expires_at=NULL,last_error_code='transaction_inactive' WHERE state IN ('pending','sending') AND (attempt_count>=10 OR NOT EXISTS(SELECT 1 FROM ${transactions} t WHERE t.transaction_id=${outbox}.transaction_id AND t.state='pending' AND t.expires_at>?1))`).bind(time));
  await db.batch(statements);
}
async function rescheduleEmailJob(db: D1Database, outboxId: string, lease: number, row: ClaimedJob, time: number, errorCode: string, queue: EmailQueue): Promise<void> {
  const { outbox } = tables(queue);
  if (row.attempt_count >= 10 || row.expires_at <= time) {
    await db.prepare(`UPDATE ${outbox} SET state='dead',payload_ciphertext=NULL,payload_nonce=NULL,next_attempt_at=NULL,lease_expires_at=NULL,last_error_code=?3 WHERE outbox_id=?1 AND state='sending' AND lease_expires_at=?2`).bind(outboxId, lease, errorCode).run();
    return;
  }
  const delay = Math.min(15 * 2 ** Math.max(0, Math.min(5, row.attempt_count - 1)), 300);
  await db.prepare(`UPDATE ${outbox} SET state='pending',next_attempt_at=?3,lease_expires_at=NULL,last_error_code=?4 WHERE outbox_id=?1 AND state='sending' AND lease_expires_at=?2`).bind(outboxId, lease, Math.min(time + delay, row.expires_at), errorCode).run();
}
export async function drainEmailJob(env: Env, outboxId: string, time: number, correlation: string, queue: EmailQueue = CONTACT): Promise<void> {
  const db = env.DB, { outbox, transactions } = tables(queue), lease = time + 60;
  await retireInactiveEmailJobs(db, time, queue);
  const claimed = await db.prepare(`UPDATE ${outbox} SET state='sending',attempt_count=attempt_count+1,lease_expires_at=?3 WHERE outbox_id=?1 AND attempt_count<10 AND ((state='pending' AND next_attempt_at<=?2) OR (state='sending' AND lease_expires_at<=?2)) AND EXISTS(SELECT 1 FROM ${transactions} t WHERE t.transaction_id=${outbox}.transaction_id AND t.state='pending' AND t.expires_at>?2)`).bind(outboxId, time, lease).run();
  if (!changed(claimed)) return;
  const row = await db.prepare(`SELECT o.transaction_id,o.payload_ciphertext,o.payload_nonce,o.attempt_count,t.expires_at FROM ${outbox} o JOIN ${transactions} t ON t.transaction_id=o.transaction_id WHERE o.outbox_id=?1 AND o.state='sending' AND o.lease_expires_at=?2`).bind(outboxId, lease).first<ClaimedJob>();
  if (!row) return;
  let payload: { recipient: string; code: string };
  try { payload = await openPayload(row.payload_ciphertext, row.payload_nonce, secret(env, 'EMAIL_OUTBOX_KEY_V1'), outboxId, row.transaction_id); }
  catch (error) { await rescheduleEmailJob(db, outboxId, lease, row, time, 'payload_unavailable', queue); throw error; }
  try { await sendVerification(env, outboxId, payload.recipient, payload.code, row.expires_at, correlation); }
  catch (error) {
    await rescheduleEmailJob(db, outboxId, lease, row, time, 'notifications_unavailable', queue);
    console.error('email_verification_handoff_failed', { correlation_id: correlation, outbox_id: outboxId, error: String(error) });
    return;
  }
  await db.prepare(`UPDATE ${outbox} SET state='delivered',payload_ciphertext=NULL,payload_nonce=NULL,next_attempt_at=NULL,lease_expires_at=NULL,delivered_at=?3,last_error_code=NULL WHERE outbox_id=?1 AND state='sending' AND lease_expires_at=?2`).bind(outboxId, lease, now()).run();
  console.log('email_verification_handoff_accepted', { correlation_id: correlation, outbox_id: outboxId });
}
async function drainEmailQueue(env: Env, limit: number, queue: EmailQueue): Promise<void> {
  const time = now(), { outbox } = tables(queue);
  await retireInactiveEmailJobs(env.DB, time, queue);
  const result = await env.DB.prepare(`SELECT outbox_id FROM ${outbox} WHERE (state='pending' AND next_attempt_at<=?1) OR (state='sending' AND lease_expires_at<=?1) ORDER BY next_attempt_at,outbox_id LIMIT ?2`).bind(time, Math.min(limit, 50)).all<{ outbox_id: string }>();
  for (const row of result.results) {
    const correlation = `scheduled:${row.outbox_id}`;
    try { await drainEmailJob(env, row.outbox_id, now(), correlation, queue); }
    catch (error) { console.error('email_verification_outbox_item_failed', { correlation_id: correlation, outbox_id: row.outbox_id, error: String(error) }); }
  }
}
export async function drainEmailDeliveries(env: Env, limit: number): Promise<void> {
  await drainEmailQueue(env, limit, CONTACT);
  await drainEmailQueue(env, limit, REGISTRATION);
}
export const drainEmailVerificationOutbox = drainEmailDeliveries;
