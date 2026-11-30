const SQL = {
    "registration_policy": [
        "SELECT mode,revision FROM registration_policy WHERE policy_id=1"
    ],
    "registration_decision": [
        "SELECT mode, revision FROM registration_policy WHERE policy_id = 1",
        "SELECT capability_id, policy_revision FROM registration_capabilities WHERE public_id = ?1 AND secret_digest = ?2 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?3"
    ],
    "insert_webauthn_transaction": [
        "INSERT INTO webauthn_transactions(transaction_id,kind,principal_id,registration_capability_id,challenge_digest,browser_binding_digest,csrf_digest,rp_id,expected_origin,policy_revision,request_json,state,created_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'pending',?12,?13)"
    ],
    "webauthn_transaction": [
        "SELECT * FROM webauthn_transactions WHERE transaction_id = ?1"
    ],
    "credential_by_id": [
        "SELECT a.authenticator_id,a.principal_id,a.credential_id,a.public_key_cose,a.sign_count,a.transports_json,a.aaguid,p.lifecycle_state FROM authenticators a JOIN principals p ON p.principal_id=a.principal_id WHERE a.credential_id=?1 AND a.revoked_at IS NULL"
    ],
    "commit_registration": [
        "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,result_reference,consumed_at) VALUES(?1,?2,'success',?3,?4)",
        "INSERT INTO principals(principal_id,kind,lifecycle_state,webauthn_user_handle,created_at,updated_at,state_changed_at) VALUES(?1,'human','active',?2,?3,?3,?3)",
        "INSERT INTO human_profiles(principal_id,display_name,locale,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
        "INSERT INTO account_profile_details(principal_id,status_message,favorite_character,interests_json,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?5)",
        "INSERT INTO account_preferences(principal_id,locale,created_at,updated_at) VALUES(?1,?2,?3,?3)",
        "INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,is_primary,verification_state,verified_at,created_at,updated_at) VALUES(?1,?2,'username',?3,?3,1,'verified',?4,?4,?4)",
        "INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,is_primary,verification_state,verified_at,created_at,updated_at) VALUES(?1,?2,'email',?3,?4,1,'verified',?5,?5,?5)",
        "INSERT INTO authenticators(authenticator_id,principal_id,credential_id,public_key_cose,sign_count,aaguid,transports_json,backup_eligible,backup_state,label,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,0,0,?8,?9)",
        "INSERT INTO identity_sessions(session_id,session_digest,principal_id,authenticator_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES(?1,?2,?3,?4,'passkey','[\"passkey\"]','urn:moesegfault:acr:passkey-uv',?5,?5,?6,?7)",
        "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,subject_principal_id,outcome,authenticator_id,correlation_id,policy_revision) VALUES(?1,'identity.registration.completed',?2,?2,?3,'success',?4,?5,?6)",
        "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)",
        "INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,country_calling_code,national_number,is_primary,verification_state,created_at,updated_at) VALUES(?1,?2,'mobile',?3,?3,?4,?5,1,'unverified',?6,?6)",
        "INSERT INTO registration_capability_uses(capability_id,webauthn_transaction_id,consumed_by_principal_id,request_digest,used_at) VALUES(?1,?2,?3,?4,?5)",
        "INSERT INTO recovery_code_sets(recovery_code_set_id,principal_id,created_at) VALUES(?1,?2,?3)",
        "INSERT INTO recovery_codes(recovery_code_id,recovery_code_set_id,public_id,secret_digest,created_at) VALUES(?1,?2,?3,?4,?5)"
    ],
    "commit_authentication": [
        "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,result_reference,consumed_at) VALUES(?1,?2,'success',?3,?4)",
        "UPDATE authenticators SET sign_count=CASE WHEN sign_count<=?2 THEN ?2 ELSE sign_count END,last_used_at=?3 WHERE authenticator_id=?1 AND revoked_at IS NULL",
        "INSERT INTO identity_sessions(session_id,session_digest,principal_id,authenticator_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) SELECT ?1,?2,p.principal_id,a.authenticator_id,'passkey','[\"passkey\"]','urn:moesegfault:acr:passkey-uv',?5,?5,?6,?7 FROM authenticators a JOIN principals p ON p.principal_id=a.principal_id WHERE p.principal_id=?3 AND p.lifecycle_state='active' AND a.authenticator_id=?4 AND a.revoked_at IS NULL",
        "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,result_reference,consumed_at) SELECT transaction_id,request_digest,outcome,result_reference,consumed_at FROM webauthn_transaction_consumptions WHERE transaction_id=?1 AND NOT EXISTS(SELECT 1 FROM identity_sessions WHERE session_id=?2 AND principal_id=?3 AND authenticator_id=?4)",
        "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,authenticator_id,correlation_id,policy_revision) VALUES(?1,'identity.authentication.succeeded',?2,?2,?3,?3,'success',?4,?5,?6)",
        "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)",
        "UPDATE oauth_authorization_transactions SET principal_id=?2,identity_session_id=?3,state='authenticated' WHERE authorization_transaction_id=(SELECT authorization_transaction_id FROM webauthn_authorization_links WHERE webauthn_transaction_id=?1) AND state='awaiting_authentication' AND expires_at>?4",
        "INSERT INTO webauthn_authorization_links(webauthn_transaction_id,authorization_transaction_id) SELECT l.webauthn_transaction_id,l.authorization_transaction_id FROM webauthn_authorization_links l WHERE l.webauthn_transaction_id=?1 AND NOT EXISTS(SELECT 1 FROM oauth_authorization_transactions a WHERE a.authorization_transaction_id=l.authorization_transaction_id AND a.state='authenticated' AND a.principal_id=?2 AND a.identity_session_id=?3 AND a.expires_at>?4)"
    ],
    "commit_webauthn_failure": [
        "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,consumed_at) VALUES(?1,?2,'failure',?3)",
        "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,subject_principal_id,outcome,reason_code,correlation_id,policy_revision) VALUES(?1,?2,?3,?3,?4,'failure','invalid_credential',?5,?6)",
        "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)"
    ],
    "current_session": [
        "SELECT s.session_id,s.principal_id,s.last_seen_at FROM identity_sessions s JOIN principals p ON p.principal_id=s.principal_id WHERE s.session_digest=?1 AND s.revoked_at IS NULL AND s.idle_expires_at>?2 AND s.absolute_expires_at>?2 AND p.lifecycle_state='active'"
    ],
    "touch_session": [
        "UPDATE identity_sessions SET last_seen_at=?2,idle_expires_at=MIN(absolute_expires_at,?2+43200) WHERE session_id=?1 AND revoked_at IS NULL AND last_seen_at<=?2-300 AND idle_expires_at>?2 AND absolute_expires_at>?2"
    ],
    "principal": [
        "SELECT p.principal_id,p.lifecycle_state,h.display_name,h.locale,COALESCE(i.value,p.principal_id) AS username FROM principals p JOIN human_profiles h ON h.principal_id=p.principal_id LEFT JOIN identifiers i ON i.principal_id=p.principal_id AND i.kind='username' WHERE p.principal_id=?1"
    ]
} as const;
import type { Bytes } from './crypto';
import { bytes, hmac, secret } from './crypto';
import type { EmailProof } from './registration-email';
import type { Env } from './types';
import { cookie, SESSION_COOKIE } from './guard';
import { now as currentTime } from './core';
export * from './repository-recovery';
export interface WebauthnTransactionRow {
    transaction_id: string;
    kind: string;
    principal_id: string | null;
    registration_capability_id: string | null;
    challenge_digest: number[];
    browser_binding_digest: number[];
    csrf_digest: number[];
    request_json: string;
    policy_revision: number;
    state: string;
    expires_at: number;
}
export interface CredentialRow {
    authenticator_id: string;
    principal_id: string;
    credential_id: number[];
    public_key_cose: number[];
    sign_count: number;
    transports_json: string;
    aaguid: number[];
    lifecycle_state: string;
}
export interface CurrentSession {
    session_id: string;
    principal_id: string;
}
export interface PrincipalView {
    principal_id: string;
    lifecycle_state: string;
    display_name: string;
    locale: string;
    username: string;
}
export interface NewRecoveryCode {
    recovery_code_id: string;
    public_id: string;
    secret_digest: Uint8Array | number[];
}
export interface RegistrationDecision {
    policy_revision: number;
    capability_id: string | null;
}
export interface RegistrationPolicyView {
    mode: string;
    capability_required: boolean;
    policy_revision: number;
}
export const primary = (db: D1Database): D1DatabaseSession => db.withSession('first-primary');
type Binding = string | number | null | Bytes;
function statement(db: D1Database, sql: string, values: Binding[]): D1PreparedStatement { return db.prepare(sql).bind(...values.map(value => typeof value === 'object' && value !== null ? bytes(value).slice().buffer : value)); }
const dayBucket = (time: number): string => `unix-day-${Math.floor(time / 86400)}`;
function archive(db: D1Database, auditId: string, time: number): D1PreparedStatement { return statement(db, "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)", [auditId, `security-audit/${dayBucket(time)}/${auditId}.json`, time]); }
export async function registrationPolicy(db: D1Database): Promise<RegistrationPolicyView | null> { const row = await primary(db).prepare(SQL.registration_policy[0]).first<{
    mode: string;
    revision: number;
}>(); return row ? { mode: row.mode, capability_required: row.mode === 'invite_only', policy_revision: row.revision } : null; }
export async function registrationDecision(db: D1Database, publicId: string | null | undefined, digest: Bytes | null | undefined, time: number): Promise<RegistrationDecision | null> {
    const session = primary(db), policy = await session.prepare(SQL.registration_decision[0]).first<{
        mode: string;
        revision: number;
    }>();
    if (!policy)
        return null;
    if (policy.mode === 'open')
        return { policy_revision: policy.revision, capability_id: null };
    if (policy.mode !== 'invite_only' || !publicId || !digest)
        return null;
    const row = await session.prepare(SQL.registration_decision[1]).bind(publicId, bytes(digest).slice().buffer, time).first<{
        capability_id: string;
        policy_revision: number;
    }>();
    return row ? { capability_id: row.capability_id, policy_revision: row.policy_revision } : null;
}
export async function insertWebauthnTransaction(db: D1Database, id: string, kind: string, principalId: string | null, capabilityId: string | null, challengeDigest: Bytes, browserDigest: Bytes, csrfDigest: Bytes, rpId: string, expectedOrigin: string, requestJson: string, policyRevision: number, time: number, expiresAt: number): Promise<void> { await statement(db, SQL.insert_webauthn_transaction[0], [id, kind, principalId, capabilityId, challengeDigest, browserDigest, csrfDigest, rpId, expectedOrigin, policyRevision, requestJson, time, expiresAt]).run(); }
export async function webauthnTransaction(db: D1Database, id: string): Promise<WebauthnTransactionRow | null> { return primary(db).prepare(SQL.webauthn_transaction[0]).bind(id).first<WebauthnTransactionRow>(); }
export async function credentialById(db: D1Database, id: Bytes): Promise<CredentialRow | null> { return primary(db).prepare(SQL.credential_by_id[0]).bind(bytes(id).slice().buffer).first<CredentialRow>(); }
export async function currentSession(db: D1Database, digest: Bytes, time: number): Promise<CurrentSession | null> {
    const row = await primary(db).prepare(SQL.current_session[0]).bind(bytes(digest).slice().buffer, time).first<CurrentSession & {
        last_seen_at: number;
    }>();
    if (!row)
        return null;
    if (row.last_seen_at <= time - 300) {
        try {
            await touchSession(db, row.session_id, time);
        }
        catch (error) {
            console.error('session_touch_failed', { error: String(error) });
        }
    }
    return { session_id: row.session_id, principal_id: row.principal_id };
}
export async function sessionFromRequest(env: Env, request: Request): Promise<CurrentSession | null> { const wire = cookie(request, SESSION_COOKIE); return wire ? currentSession(env.DB, await hmac(secret(env, 'SESSION_PEPPER'), wire), currentTime()) : null; }
export async function touchSession(db: D1Database, id: string, time: number): Promise<void> { await statement(db, SQL.touch_session[0], [id, time]).run(); }
export async function principal(db: D1Database, id: string): Promise<PrincipalView | null> { return db.prepare(SQL.principal[0]).bind(id).first<PrincipalView>(); }
export async function commitRegistration(db: D1Database, tx: WebauthnTransactionRow, requestDigest: Bytes, principalId: string, userHandle: Bytes, displayName: string, locale: string, identifierId: string, username: string, emailIdentifierId: string, email: string, emailNormalized: string, emailProof: EmailProof, mobileIdentifierId: string | null, mobileCallingCode: string | null, mobileNationalNumber: string | null, mobileNormalized: string | null, statusMessage: string | null, favoriteCharacter: string | null, interestsJson: string, authenticatorId: string, credentialId: Bytes, publicKeyCose: Bytes, counter: number, aaguid: Bytes, transportsJson: string, label: string, sessionId: string, sessionDigest: Bytes, codeSetId: string, codes: NewRecoveryCode[], auditId: string, correlation: string, time: number): Promise<void> {
    const sql = SQL.commit_registration;
    const statements = [
        statement(db, sql[0], [tx.transaction_id, requestDigest, principalId, time]),
        statement(db, sql[1], [principalId, userHandle, time]),
        statement(db, sql[2], [principalId, displayName, locale, time]),
        statement(db, sql[3], [principalId, statusMessage, favoriteCharacter, interestsJson, time]),
        statement(db, sql[4], [principalId, locale, time]),
        statement(db, sql[5], [identifierId, principalId, username, time]),
        statement(db, sql[6], [emailIdentifierId, principalId, email, emailNormalized, time]),
        statement(db, sql[7], [authenticatorId, principalId, credentialId, publicKeyCose, counter, aaguid, transportsJson, label, time]),
        statement(db, sql[8], [sessionId, sessionDigest, principalId, authenticatorId, time, time + 43200, time + 2592000]),
        statement(db, sql[9], [auditId, time, principalId, authenticatorId, correlation, tx.policy_revision]),
        archive(db, auditId, time),
    ];
    if (mobileIdentifierId !== null && mobileCallingCode !== null && mobileNationalNumber !== null && mobileNormalized !== null)
        statements.splice(7, 0, statement(db, sql[11], [mobileIdentifierId, principalId, mobileNormalized, mobileCallingCode, mobileNationalNumber, time]));
    if (tx.registration_capability_id)
        statements.splice(2, 0, statement(db, sql[12], [tx.registration_capability_id, tx.transaction_id, principalId, requestDigest, time]));
    statements.push(statement(db, sql[13], [codeSetId, principalId, time]));
    for (const code of codes)
        statements.push(statement(db, sql[14], [code.recovery_code_id, codeSetId, code.public_id, code.secret_digest, time]));
    statements.push(emailProof.consume(db, principalId, time));
    await db.batch(statements);
}
export async function commitAuthentication(db: D1Database, tx: WebauthnTransactionRow, requestDigest: Bytes, credential: CredentialRow, newCounter: number, sessionId: string, sessionDigest: Bytes, auditId: string, correlation: string, time: number): Promise<void> {
    const sql = SQL.commit_authentication;
    await db.batch([
        statement(db, sql[0], [tx.transaction_id, requestDigest, sessionId, time]),
        statement(db, sql[1], [credential.authenticator_id, newCounter, time]),
        statement(db, sql[2], [sessionId, sessionDigest, credential.principal_id, credential.authenticator_id, time, time + 43200, time + 2592000]),
        statement(db, sql[3], [tx.transaction_id, sessionId, credential.principal_id, credential.authenticator_id]),
        statement(db, sql[4], [auditId, time, credential.principal_id, credential.authenticator_id, correlation, tx.policy_revision]),
        archive(db, auditId, time),
        statement(db, sql[6], [tx.transaction_id, credential.principal_id, sessionId, time]),
        statement(db, sql[7], [tx.transaction_id, credential.principal_id, sessionId, time]),
    ]);
}
export async function commitWebauthnFailure(db: D1Database, tx: WebauthnTransactionRow, requestDigest: Bytes, auditId: string, correlation: string, time: number): Promise<void> {
    await db.batch([
        statement(db, SQL.commit_webauthn_failure[0], [tx.transaction_id, requestDigest, time]),
        statement(db, SQL.commit_webauthn_failure[1], [auditId, tx.kind === 'account_registration' ? 'identity.registration.failed' : 'identity.authentication.failed', time, tx.principal_id, correlation, tx.policy_revision]),
        archive(db, auditId, time),
    ]);
}
