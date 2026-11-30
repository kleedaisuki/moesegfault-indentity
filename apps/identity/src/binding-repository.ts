export interface StepUpSession { session_id: string; principal_id: string }
export interface BindingView { binding_id: string; provider_id: string; metadata_json: string; authentication_enabled: boolean; created_at: number; last_authenticated_at: number | null }
export interface BindingTransactionRow { transaction_id: string; principal_id: string; provider_id: string; pkce_verifier_ciphertext: number[]; pkce_verifier_nonce: number[]; pkce_key_revision: number; redirect_uri: string; policy_revision: number; state: string; expires_at: number }
export interface IdempotencyResult { request_digest: number[]; result_reference: string | null }
export interface RegistryProvider { provider_id: string; issuer: string; display_name: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; client_id: string; scope: string; policy_revision: number; authentication_enabled: boolean }
const blob = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;
const primary = (db: D1Database): D1DatabaseSession => db.withSession('first-primary');
const archiveKey = (now: number, audit: string): string => `security-audit/unix-day-${Math.floor(now / 86400)}/${audit}.json`;

async function session(db: D1Database, digest: Uint8Array, now: number, earliest?: number): Promise<StepUpSession | null> {
  const sql = "SELECT s.session_id,s.principal_id FROM identity_sessions s JOIN principals p ON p.principal_id=s.principal_id WHERE s.session_digest=?1 AND s.revoked_at IS NULL AND s.idle_expires_at>?2 AND s.absolute_expires_at>?2 AND p.lifecycle_state='active'";
  const statement = primary(db).prepare(sql + (earliest === undefined ? '' : " AND s.auth_method='passkey' AND s.acr='urn:moesegfault:acr:passkey-uv' AND s.authenticated_at>=?3"));
  const result = await statement.bind(...(earliest === undefined ? [blob(digest), now] : [blob(digest), now, earliest])).first<StepUpSession>();
  if (result) {
    try { await db.prepare('UPDATE identity_sessions SET last_seen_at=?2,idle_expires_at=MIN(absolute_expires_at,?2+43200) WHERE session_id=?1 AND revoked_at IS NULL AND last_seen_at<=?2-300 AND idle_expires_at>?2 AND absolute_expires_at>?2').bind(result.session_id, now).run(); }
    catch (error) { console.error('session_touch_failed', error); }
  }
  return result;
}
export const currentSession = (db: D1Database, digest: Uint8Array, now: number): Promise<StepUpSession | null> => session(db, digest, now);
export const recentPasskeySession = (db: D1Database, digest: Uint8Array, now: number, earliest: number): Promise<StepUpSession | null> => session(db, digest, now, earliest);
export async function providerConfigurationMatches(db: D1Database, provider: RegistryProvider): Promise<boolean> {
  return await primary(db).prepare("SELECT 1 AS present FROM binding_providers WHERE provider_id=?1 AND issuer=?2 AND display_name=?3 AND authorization_endpoint=?4 AND token_endpoint=?5 AND jwks_uri=?6 AND client_id=?7 AND scope=?8 AND policy_revision=?9 AND authentication_enabled=?10 AND state='enabled'")
    .bind(provider.provider_id, provider.issuer, provider.display_name, provider.authorization_endpoint, provider.token_endpoint, provider.jwks_uri, provider.client_id, provider.scope, provider.policy_revision, Number(provider.authentication_enabled)).first<number>('present') === 1;
}
export async function insertTransaction(db: D1Database, input: { transactionId: string; principalId: string; providerId: string; identitySessionId: string; stateDigest: Uint8Array; ciphertext: Uint8Array; nonce: Uint8Array; keyRevision: number; csrfDigest: Uint8Array; redirectUri: string; policyRevision: number; now: number; expiresAt: number; idempotencyRecordId: string; idempotencyKey: string; requestDigest: Uint8Array }): Promise<void> {
  const i = input;
  await db.batch([
    db.prepare("DELETE FROM idempotency_records WHERE caller_fingerprint=?1 AND operation='createBindingTransaction' AND idempotency_key=?2 AND expires_at<=?3").bind(i.principalId, i.idempotencyKey, i.now),
    db.prepare('INSERT INTO binding_transactions(transaction_id,principal_id,provider_id,identity_session_id,provider_state_digest,pkce_verifier_ciphertext,pkce_verifier_nonce,pkce_key_revision,csrf_digest,redirect_uri,policy_revision,created_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)').bind(i.transactionId, i.principalId, i.providerId, i.identitySessionId, blob(i.stateDigest), blob(i.ciphertext), blob(i.nonce), i.keyRevision, blob(i.csrfDigest), i.redirectUri, i.policyRevision, i.now, i.expiresAt),
    db.prepare("INSERT INTO idempotency_records(idempotency_record_id,caller_fingerprint,operation,idempotency_key,request_digest,state,response_status,result_reference,created_at,expires_at,completed_at) VALUES(?1,?2,'createBindingTransaction',?3,?4,'completed',201,?5,?6,?7,?6)").bind(i.idempotencyRecordId, i.principalId, i.idempotencyKey, blob(i.requestDigest), i.transactionId, i.now, i.now + 86400),
  ]);
}
export async function idempotencyResult(db: D1Database, principalId: string, key: string, now: number): Promise<IdempotencyResult | null> {
  return primary(db).prepare("SELECT request_digest,result_reference FROM idempotency_records WHERE caller_fingerprint=?1 AND operation='createBindingTransaction' AND idempotency_key=?2 AND expires_at>?3 AND state='completed'").bind(principalId, key, now).first<IdempotencyResult>();
}
const transactionFields = 'transaction_id,principal_id,provider_id,pkce_verifier_ciphertext,pkce_verifier_nonce,pkce_key_revision,redirect_uri,policy_revision,state,expires_at';
export async function transactionById(db: D1Database, transactionId: string, principalId: string, now: number): Promise<BindingTransactionRow | null> {
  return primary(db).prepare(`SELECT ${transactionFields} FROM binding_transactions WHERE transaction_id=?1 AND principal_id=?2 AND expires_at>?3`).bind(transactionId, principalId, now).first<BindingTransactionRow>();
}
export async function transactionByState(db: D1Database, digest: Uint8Array, now: number, earliest: number): Promise<BindingTransactionRow | null> {
  const fields = transactionFields.split(',').map(field => `t.${field}`).join(',');
  return primary(db).prepare(`SELECT ${fields} FROM binding_transactions t JOIN identity_sessions s ON s.session_id=t.identity_session_id AND s.principal_id=t.principal_id JOIN principals p ON p.principal_id=t.principal_id WHERE t.provider_state_digest=?1 AND t.state='pending' AND t.expires_at>?2 AND s.revoked_at IS NULL AND s.idle_expires_at>?2 AND s.absolute_expires_at>?2 AND s.auth_method='passkey' AND s.acr='urn:moesegfault:acr:passkey-uv' AND s.authenticated_at>=?3 AND p.lifecycle_state='active'`).bind(blob(digest), now, earliest).first<BindingTransactionRow>();
}
export async function bindings(db: D1Database, principalId: string): Promise<BindingView[]> {
  const result = await primary(db).prepare('SELECT binding_id,provider_id,metadata_json,authentication_enabled,created_at,last_authenticated_at FROM identity_bindings WHERE principal_id=?1 AND revoked_at IS NULL ORDER BY binding_id').bind(principalId).all<Omit<BindingView, 'authentication_enabled'> & { authentication_enabled: number }>();
  return result.results.map(row => ({ ...row, authentication_enabled: row.authentication_enabled !== 0 }));
}
export async function bindingActive(db: D1Database, principalId: string, bindingId: string): Promise<boolean | null> {
  const row = await primary(db).prepare('SELECT revoked_at IS NULL AS active FROM identity_bindings WHERE principal_id=?1 AND binding_id=?2').bind(principalId, bindingId).first<{ active: number }>();
  return row ? row.active !== 0 : null;
}
export async function commitBinding(db: D1Database, tx: BindingTransactionRow, bindingId: string, issuer: string, subject: string, authenticationEnabled: boolean, requestDigest: Uint8Array, auditId: string, correlation: string, now: number, earliest: number): Promise<void> {
  const context = JSON.stringify({provider_id:tx.provider_id});
  await db.batch([
    db.prepare("INSERT INTO identity_bindings(binding_id,principal_id,provider_id,issuer,subject,kind,metadata_json,authentication_enabled,created_at) SELECT ?1,t.principal_id,t.provider_id,?4,?5,'federated_human','{}',?6,?7 FROM binding_transactions t JOIN identity_sessions s ON s.session_id=t.identity_session_id AND s.principal_id=t.principal_id JOIN principals p ON p.principal_id=t.principal_id WHERE t.transaction_id=?8 AND t.principal_id=?2 AND t.provider_id=?3 AND t.state='pending' AND t.expires_at>=?7 AND s.revoked_at IS NULL AND s.idle_expires_at>?7 AND s.absolute_expires_at>?7 AND s.auth_method='passkey' AND s.acr='urn:moesegfault:acr:passkey-uv' AND s.authenticated_at>=?9 AND p.lifecycle_state='active'").bind(bindingId, tx.principal_id, tx.provider_id, issuer, subject, Number(authenticationEnabled), now, tx.transaction_id, earliest),
    db.prepare("INSERT INTO binding_transaction_consumptions(transaction_id,request_digest,outcome,result_binding_id,consumed_at) VALUES(?1,?2,'success',?3,?4)").bind(tx.transaction_id, blob(requestDigest), bindingId, now),
    db.prepare("INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) VALUES(?1,'identity.binding.created',?2,?2,?3,?3,'success',?4,?5,?6)").bind(auditId, now, tx.principal_id, correlation, tx.policy_revision, context),
    db.prepare('INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)').bind(auditId, archiveKey(now, auditId), now),
  ]);
}
export async function commitCallbackFailure(db: D1Database, tx: BindingTransactionRow, digest: Uint8Array, auditId: string, correlation: string, reason: string, now: number): Promise<void> {
  await db.batch([
    db.prepare("INSERT INTO binding_transaction_consumptions(transaction_id,request_digest,outcome,consumed_at) VALUES(?1,?2,'failure',?3)").bind(tx.transaction_id, blob(digest), now),
    db.prepare("INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,reason_code,correlation_id,policy_revision,context_json) VALUES(?1,'identity.binding.failed',?2,?2,?3,?3,'failure',?4,?5,?6,?7)").bind(auditId, now, tx.principal_id, reason, correlation, tx.policy_revision, JSON.stringify({provider_id:tx.provider_id})),
    db.prepare('INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)').bind(auditId, archiveKey(now, auditId), now),
  ]);
}
export async function revokeBinding(db: D1Database, principalId: string, bindingId: string, identitySessionId: string, auditId: string, correlation: string, now: number, earliest: number): Promise<boolean> {
  await db.batch([
    db.prepare("INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) SELECT ?1,'identity.binding.revoked',?2,?2,b.principal_id,b.principal_id,'success',?3,1,json_object('binding_id',b.binding_id) FROM identity_bindings b JOIN identity_sessions s ON s.session_id=?6 AND s.principal_id=b.principal_id JOIN principals p ON p.principal_id=b.principal_id WHERE b.principal_id=?4 AND b.binding_id=?5 AND b.revoked_at IS NULL AND s.revoked_at IS NULL AND s.idle_expires_at>?2 AND s.absolute_expires_at>?2 AND s.auth_method='passkey' AND s.acr='urn:moesegfault:acr:passkey-uv' AND s.authenticated_at>=?7 AND p.lifecycle_state='active'").bind(auditId, now, correlation, principalId, bindingId, identitySessionId, earliest),
    db.prepare('UPDATE identity_bindings SET revoked_at=?3 WHERE principal_id=?1 AND binding_id=?2 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM security_audit_events WHERE audit_event_id=?4)').bind(principalId, bindingId, now, auditId),
    db.prepare("UPDATE identity_sessions SET revoked_at=?3,revocation_reason='binding_revoked' WHERE principal_id=?1 AND binding_id=?2 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM security_audit_events WHERE audit_event_id=?4)").bind(principalId, bindingId, now, auditId),
    db.prepare('INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM security_audit_events WHERE audit_event_id=?1)').bind(auditId, archiveKey(now, auditId), now),
  ]);
  return await primary(db).prepare('SELECT 1 AS present FROM security_audit_events WHERE audit_event_id=?1').bind(auditId).first<number>('present') === 1;
}
