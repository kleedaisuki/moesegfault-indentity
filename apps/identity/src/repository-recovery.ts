import { bytes, type Bytes } from './crypto';
import type { NewRecoveryCode } from './repository';

export interface RecoveryIdentityRow {
  recovery_code_id: string;
  principal_id: string;
  webauthn_user_handle: Uint8Array;
  username: string;
  display_name: string;
}
export interface RecoveryTransactionRow {
  transaction_id: string;
  recovery_code_id: string;
  principal_id: string;
  browser_binding_digest: Uint8Array;
  csrf_digest: Uint8Array;
  challenge_digest: Uint8Array;
  authenticator_label: string;
  request_json: string;
  state: string;
  expires_at: number;
}
function archiveKey(auditId: string, time: number): string {
  return `security-audit/unix-day-${Math.floor(time / 86400)}/${auditId}.json`;
}
export async function recoveryIdentity(db: D1Database, publicId: string, digest: Bytes): Promise<RecoveryIdentityRow | null> {
  const row = await db.withSession('first-primary')
    .prepare("SELECT c.recovery_code_id,s.principal_id,p.webauthn_user_handle,COALESCE(i.value,p.principal_id) AS username,h.display_name FROM recovery_codes c JOIN recovery_code_sets s ON s.recovery_code_set_id=c.recovery_code_set_id JOIN principals p ON p.principal_id=s.principal_id LEFT JOIN identifiers i ON i.principal_id=p.principal_id AND i.kind='username' JOIN human_profiles h ON h.principal_id=p.principal_id WHERE c.public_id=?1 AND c.secret_digest=?2 AND c.used_at IS NULL AND s.invalidated_at IS NULL AND p.lifecycle_state='active'")
    .bind(publicId, bytes(digest)).first<RecoveryIdentityRow>();
  return row ? { ...row, webauthn_user_handle: bytes(row.webauthn_user_handle) } : null;
}
export async function activeCredentialIds(db: D1Database, principalId: string): Promise<Uint8Array[]> {
  const result = await db.prepare('SELECT credential_id FROM authenticators WHERE principal_id=?1 AND revoked_at IS NULL').bind(principalId).all<{ credential_id: Bytes }>();
  return result.results.map(row => bytes(row.credential_id));
}
export async function insertRecoveryTransaction(
  db: D1Database, id: string, identity: RecoveryIdentityRow,
  browserDigest: Bytes, csrfDigest: Bytes, challengeDigest: Bytes,
  rpId: string, expectedOrigin: string, authenticatorLabel: string,
  requestJson: string, auditId: string, correlation: string,
  time: number, expiresAt: number,
): Promise<void> {
  await db.batch([
    db.prepare("INSERT INTO recovery_transactions(transaction_id,recovery_code_id,principal_id,browser_binding_digest,csrf_digest,challenge_digest,rp_id,expected_origin,authenticator_label,request_json,state,created_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'pending',?11,?12)")
      .bind(id, identity.recovery_code_id, identity.principal_id, bytes(browserDigest), bytes(csrfDigest), bytes(challengeDigest), rpId, expectedOrigin, authenticatorLabel, requestJson, time, expiresAt),
    db.prepare("INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,subject_principal_id,outcome,correlation_id,policy_revision) VALUES(?1,'identity.recovery.started',?2,?2,?3,'success',?4,1)")
      .bind(auditId, time, identity.principal_id, correlation),
    db.prepare('INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)').bind(auditId, archiveKey(auditId, time), time),
  ]);
}
export async function recoveryTransaction(db: D1Database, id: string): Promise<RecoveryTransactionRow | null> {
  const row = await db.withSession('first-primary').prepare('SELECT * FROM recovery_transactions WHERE transaction_id=?1').bind(id).first<RecoveryTransactionRow>();
  return row ? { ...row, browser_binding_digest: bytes(row.browser_binding_digest), csrf_digest: bytes(row.csrf_digest), challenge_digest: bytes(row.challenge_digest) } : null;
}
export async function commitRecovery(
  db: D1Database, tx: RecoveryTransactionRow, requestDigest: Bytes,
  authenticatorId: string, credentialId: Bytes, publicKeyCose: Bytes,
  counter: number, aaguid: Bytes, transportsJson: string,
  sessionId: string, sessionDigest: Bytes, codeSetId: string,
  codes: NewRecoveryCode[], auditId: string, correlation: string, time: number,
): Promise<void> {
  const principal = tx.principal_id;
  const statements = [
    db.prepare('INSERT INTO recovery_code_uses(recovery_code_id,recovery_transaction_id,request_digest,used_at) VALUES(?1,?2,?3,?4)').bind(tx.recovery_code_id, tx.transaction_id, bytes(requestDigest), time),
    // The active-principal gate and the following FK-backed consumption live in the same batch.
    db.prepare("INSERT INTO authenticators(authenticator_id,principal_id,credential_id,public_key_cose,sign_count,aaguid,transports_json,backup_eligible,backup_state,label,created_at) SELECT ?1,principal_id,?3,?4,?5,?6,?7,0,0,?8,?9 FROM principals WHERE principal_id=?2 AND lifecycle_state='active'")
      .bind(authenticatorId, principal, bytes(credentialId), bytes(publicKeyCose), counter, bytes(aaguid), transportsJson, tx.authenticator_label, time),
    db.prepare("INSERT INTO recovery_transaction_consumptions(transaction_id,request_digest,outcome,result_authenticator_id,consumed_at) VALUES(?1,?2,'success',?3,?4)").bind(tx.transaction_id, bytes(requestDigest), authenticatorId, time),
    db.prepare('UPDATE authenticators SET revoked_at=?3 WHERE principal_id=?1 AND authenticator_id<>?2 AND revoked_at IS NULL').bind(principal, authenticatorId, time),
    db.prepare('DELETE FROM password_credentials WHERE principal_id=?1').bind(principal),
    db.prepare('UPDATE identity_bindings SET authentication_enabled=0,revoked_at=?2 WHERE principal_id=?1 AND revoked_at IS NULL').bind(principal, time),
    db.prepare("UPDATE identity_sessions SET revoked_at=?2,revocation_reason='account_recovery' WHERE principal_id=?1 AND revoked_at IS NULL").bind(principal, time),
    db.prepare('UPDATE oauth_authorization_codes SET revoked_at=?2 WHERE principal_id=?1 AND revoked_at IS NULL').bind(principal, time),
    db.prepare("UPDATE oauth_refresh_token_families SET revoked_at=?2,revocation_reason='account_recovery' WHERE principal_id=?1 AND revoked_at IS NULL").bind(principal, time),
    db.prepare('UPDATE recovery_code_sets SET invalidated_at=?2 WHERE principal_id=?1 AND invalidated_at IS NULL').bind(principal, time),
    db.prepare('INSERT INTO recovery_code_sets(recovery_code_set_id,principal_id,created_at) VALUES(?1,?2,?3)').bind(codeSetId, principal, time),
  ];
  for (const code of codes) statements.push(db.prepare('INSERT INTO recovery_codes(recovery_code_id,recovery_code_set_id,public_id,secret_digest,created_at) VALUES(?1,?2,?3,?4,?5)').bind(code.recovery_code_id, codeSetId, code.public_id, bytes(code.secret_digest), time));
  statements.push(
    db.prepare("INSERT INTO identity_sessions(session_id,session_digest,principal_id,authenticator_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES(?1,?2,?3,?4,'passkey','[\"passkey\",\"recovery_code\"]','urn:moesegfault:acr:passkey-uv',?5,?5,?6,?7)")
      .bind(sessionId, bytes(sessionDigest), principal, authenticatorId, time, time + 43200, time + 2592000),
    db.prepare("INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,authenticator_id,correlation_id,policy_revision) VALUES(?1,'identity.recovery.completed',?2,?2,?3,?3,'success',?4,?5,1)")
      .bind(auditId, time, principal, authenticatorId, correlation),
    db.prepare('INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)').bind(auditId, archiveKey(auditId, time), time),
  );
  await db.batch(statements);
}
export async function commitRecoveryFailure(db: D1Database, tx: RecoveryTransactionRow, requestDigest: Bytes, auditId: string, correlation: string, time: number): Promise<void> {
  await db.batch([
    db.prepare("INSERT INTO recovery_transaction_consumptions(transaction_id,request_digest,outcome,consumed_at) VALUES(?1,?2,'failure',?3)").bind(tx.transaction_id, bytes(requestDigest), time),
    db.prepare("INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,subject_principal_id,outcome,reason_code,correlation_id,policy_revision) VALUES(?1,'identity.recovery.failed',?2,?2,?3,'failure','invalid_credential',?4,1)")
      .bind(auditId, time, tx.principal_id, correlation),
    db.prepare('INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)').bind(auditId, archiveKey(auditId, time), time),
  ]);
}
