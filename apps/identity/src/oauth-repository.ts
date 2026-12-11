import { uuid } from './core';
// Every rotation gates the family and its authority in the same D1 batch.
const sql = {
    "client": [
        "SELECT client_id,client_type,token_endpoint_auth_method,device_authorization_enabled FROM oauth_clients WHERE client_id=?1 AND state='enabled'"
    ],
    "redirect_registrations": [
        "SELECT redirect_uri,match_mode FROM oauth_redirect_uris WHERE client_id=?1"
    ],
    "exact_post_logout_redirect": [
        "SELECT 1 AS found FROM oauth_post_logout_redirect_uris WHERE client_id=?1 AND redirect_uri=?2"
    ],
    "scopes_allowed": [
        "SELECT 1 AS found FROM oauth_client_scopes WHERE client_id=?1 AND scope=?2"
    ],
    "insert_authorization_transaction": [
        "INSERT INTO oauth_authorization_transactions(authorization_transaction_id,client_id,redirect_uri,response_type,scope,state_value,nonce,code_challenge,code_challenge_method,principal_id,identity_session_id,state,created_at,expires_at) VALUES(?1,?2,?3,'code',?4,?5,?6,?7,'S256',?8,?9,?10,?11,?12)"
    ],
    "link_webauthn_authorization": [
        "INSERT INTO webauthn_authorization_links(webauthn_transaction_id,authorization_transaction_id) SELECT ?1,authorization_transaction_id FROM oauth_authorization_transactions WHERE authorization_transaction_id=?2 AND state='awaiting_authentication' AND expires_at>?3",
        "DELETE FROM webauthn_authorization_links WHERE authorization_transaction_id=?1 AND EXISTS(SELECT 1 FROM oauth_authorization_transactions WHERE authorization_transaction_id=?1 AND state='awaiting_authentication' AND expires_at>?2)"
    ],
    "authenticate_linked_authorization": [
        "SELECT l.authorization_transaction_id FROM webauthn_authorization_links l JOIN oauth_authorization_transactions a ON a.authorization_transaction_id=l.authorization_transaction_id WHERE l.webauthn_transaction_id=?1 AND a.state='authenticated' AND a.principal_id=?2 AND a.identity_session_id=?3 AND a.expires_at>?4"
    ],
    "authorization_transaction": [
        "SELECT authorization_transaction_id,redirect_uri,state_value,principal_id,identity_session_id,state,expires_at FROM oauth_authorization_transactions WHERE authorization_transaction_id=?1"
    ],
    "issue_authorization_code": [
        "UPDATE oauth_authorization_transactions SET state='completed',consumed_at=?2 WHERE authorization_transaction_id=?1 AND state='authenticated' AND identity_session_id=?3 AND principal_id=?4 AND expires_at>?2 AND EXISTS(SELECT 1 FROM identity_sessions s JOIN principals p ON p.principal_id=s.principal_id JOIN oauth_clients c ON c.client_id=oauth_authorization_transactions.client_id WHERE s.session_id=?3 AND s.principal_id=?4 AND s.revoked_at IS NULL AND s.idle_expires_at>?2 AND s.absolute_expires_at>?2 AND p.lifecycle_state='active' AND c.state='enabled')",
        "INSERT INTO oauth_authorization_codes(authorization_code_id,code_digest,authorization_transaction_id,client_id,principal_id,identity_session_id,redirect_uri,scope,nonce,code_challenge,code_challenge_method,issued_at,expires_at) SELECT ?1,?2,authorization_transaction_id,client_id,principal_id,identity_session_id,redirect_uri,scope,nonce,code_challenge,code_challenge_method,?4,?5 FROM oauth_authorization_transactions WHERE authorization_transaction_id=?3 AND state='completed' AND consumed_at=?4"
    ],
    "authorization_code": [
        "SELECT c.authorization_code_id,c.client_id,c.principal_id,c.identity_session_id,c.redirect_uri,c.scope,c.nonce,c.code_challenge,c.expires_at,s.authenticated_at,s.idle_expires_at AS session_idle_expires_at,s.absolute_expires_at AS session_absolute_expires_at,s.revoked_at AS session_revoked_at,s.amr_json,s.acr,h.display_name,i.value AS username,o.sector_identifier,o.subject_salt_revision FROM oauth_authorization_codes c JOIN identity_sessions s ON s.session_id=c.identity_session_id JOIN human_profiles h ON h.principal_id=c.principal_id JOIN identifiers i ON i.principal_id=c.principal_id AND i.kind='username' JOIN oauth_clients o ON o.client_id=c.client_id WHERE c.code_digest=?1 AND c.consumed_at IS NULL AND c.revoked_at IS NULL"
    ],
    "consume_code": [
        "INSERT INTO oauth_authorization_code_uses(authorization_code_id,request_digest,used_at) SELECT c.authorization_code_id,?2,?3 FROM oauth_authorization_codes c JOIN identity_sessions s ON s.session_id=c.identity_session_id JOIN principals p ON p.principal_id=c.principal_id JOIN oauth_clients o ON o.client_id=c.client_id WHERE c.authorization_code_id=?1 AND c.client_id=?4 AND c.principal_id=?5 AND c.identity_session_id=?6 AND c.consumed_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>?3 AND s.principal_id=c.principal_id AND s.revoked_at IS NULL AND s.idle_expires_at>?3 AND s.absolute_expires_at>?3 AND p.lifecycle_state='active' AND o.state='enabled'",
        "INSERT OR IGNORE INTO oauth_user_authorizations(authorization_id,principal_id,client_id,scopes_json,granted_at,updated_at,last_used_at) SELECT ?1,?2,?3,?4,?5,?5,?5 WHERE EXISTS(SELECT 1 FROM oauth_authorization_code_uses WHERE authorization_code_id=?6 AND request_digest=?7 AND used_at=?5)",
        "UPDATE oauth_user_authorizations SET scopes_json=?3,updated_at=?4,last_used_at=?4 WHERE principal_id=?1 AND client_id=?2 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM oauth_authorization_code_uses WHERE authorization_code_id=?5 AND request_digest=?6 AND used_at=?4)",
        "INSERT INTO oauth_refresh_token_families(refresh_token_family_id,client_id,principal_id,identity_session_id,scope,audience,created_at,absolute_expires_at) SELECT ?1,?2,?3,?4,?5,?2,?6,?7 WHERE EXISTS(SELECT 1 FROM oauth_authorization_code_uses WHERE authorization_code_id=?8 AND request_digest=?9 AND used_at=?6)",
        "INSERT INTO oauth_refresh_tokens(refresh_token_id,refresh_token_family_id,token_digest,generation,issued_at,expires_at,state) SELECT ?1,?2,?3,0,?4,?5,'active' WHERE EXISTS(SELECT 1 FROM oauth_refresh_token_families WHERE refresh_token_family_id=?2)",
        "INSERT INTO oauth_authorization_code_uses(authorization_code_id,request_digest,used_at) SELECT '__invalid_code_commit_guard__',x'',0 WHERE NOT EXISTS(SELECT 1 FROM oauth_authorization_code_uses WHERE authorization_code_id=?1 AND request_digest=?2 AND used_at=?3)"
    ],
    "refresh_grant": [
        "SELECT t.refresh_token_id,t.refresh_token_family_id,t.generation,t.state AS token_state,t.expires_at AS token_expires_at,f.client_id,f.principal_id,f.identity_session_id,f.scope,f.absolute_expires_at,f.revoked_at AS family_revoked_at,s.authenticated_at,s.idle_expires_at AS session_idle_expires_at,s.absolute_expires_at AS session_absolute_expires_at,s.revoked_at AS session_revoked_at,s.amr_json,s.acr,h.display_name,i.value AS username,o.sector_identifier,o.subject_salt_revision,o.state AS client_state,p.lifecycle_state AS principal_state FROM oauth_refresh_tokens t JOIN oauth_refresh_token_families f ON f.refresh_token_family_id=t.refresh_token_family_id JOIN identity_sessions s ON s.session_id=f.identity_session_id JOIN principals p ON p.principal_id=f.principal_id JOIN human_profiles h ON h.principal_id=f.principal_id JOIN identifiers i ON i.principal_id=f.principal_id AND i.kind='username' JOIN oauth_clients o ON o.client_id=f.client_id WHERE t.token_digest=?1"
    ],
    "refresh_replacement": [
        "SELECT next.state='active' AND next.expires_at>?3 AND f.revoked_at IS NULL AND f.absolute_expires_at>?3 AND s.revoked_at IS NULL AND (?4=1 OR (s.idle_expires_at>?3 AND s.absolute_expires_at>?3)) AND p.lifecycle_state='active' AND c.state='enabled' AS usable FROM oauth_refresh_tokens old JOIN oauth_refresh_tokens next ON next.refresh_token_id=old.replacement_token_id AND next.refresh_token_family_id=old.refresh_token_family_id JOIN oauth_refresh_token_families f ON f.refresh_token_family_id=old.refresh_token_family_id JOIN identity_sessions s ON s.session_id=f.identity_session_id AND s.principal_id=f.principal_id JOIN principals p ON p.principal_id=f.principal_id JOIN oauth_clients c ON c.client_id=f.client_id WHERE old.refresh_token_id=?1 AND old.state='rotated' AND next.token_digest=?2"
    ],
    "revoke_family_for_reuse": [
        "UPDATE oauth_refresh_token_families SET revoked_at=COALESCE(revoked_at,?2),revocation_reason=COALESCE(revocation_reason,'refresh_token_reuse'),reuse_detected_at=COALESCE(reuse_detected_at,?2) WHERE refresh_token_family_id=?1"
    ],
    "rotate_refresh": [
        "INSERT INTO oauth_refresh_tokens(refresh_token_id,refresh_token_family_id,token_digest,generation,issued_at,expires_at,state) SELECT '__invalid_refresh_commit_guard__',?2,x'',-1,0,0,'revoked' WHERE NOT EXISTS(SELECT 1 FROM oauth_refresh_tokens WHERE refresh_token_id=?1 AND refresh_token_family_id=?2 AND state='active')",
        "INSERT INTO oauth_refresh_tokens(refresh_token_id,refresh_token_family_id,token_digest,generation,issued_at,expires_at,state) SELECT ?1,f.refresh_token_family_id,?3,?4,?5,?6,'revoked' FROM oauth_refresh_token_families f JOIN identity_sessions s ON s.session_id=f.identity_session_id JOIN principals p ON p.principal_id=f.principal_id JOIN oauth_clients c ON c.client_id=f.client_id WHERE f.refresh_token_family_id=?2 AND f.client_id=?7 AND f.principal_id=?8 AND f.identity_session_id=?9 AND f.revoked_at IS NULL AND f.absolute_expires_at>?5 AND s.principal_id=f.principal_id AND s.revoked_at IS NULL AND (?11=1 OR (s.idle_expires_at>?5 AND s.absolute_expires_at>?5)) AND p.lifecycle_state='active' AND c.state='enabled' AND EXISTS(SELECT 1 FROM oauth_refresh_tokens old WHERE old.refresh_token_id=?10 AND old.refresh_token_family_id=f.refresh_token_family_id AND old.state='active' AND old.expires_at>?5)",
        "UPDATE oauth_refresh_tokens SET state='rotated',consumed_at=?2,replacement_token_id=?3 WHERE refresh_token_id=?1 AND refresh_token_family_id=?4 AND state='active' AND EXISTS(SELECT 1 FROM oauth_refresh_tokens replacement WHERE replacement.refresh_token_id=?3 AND replacement.refresh_token_family_id=?4 AND replacement.state='revoked')",
        "UPDATE oauth_refresh_tokens SET state='active' WHERE refresh_token_id=?1 AND refresh_token_family_id=?2 AND state='revoked' AND EXISTS(SELECT 1 FROM oauth_refresh_tokens old WHERE old.refresh_token_id=?3 AND old.state='rotated' AND old.replacement_token_id=?1)"
    ],
    "revoke_by_refresh_digest": [
        "UPDATE oauth_refresh_token_families SET revoked_at=COALESCE(revoked_at,?3),revocation_reason=COALESCE(revocation_reason,'client_revocation') WHERE client_id=?2 AND refresh_token_family_id IN (SELECT refresh_token_family_id FROM oauth_refresh_tokens WHERE token_digest=?1)"
    ],
    "client_key": [
        "SELECT algorithm,public_jwk_json FROM oauth_client_keys WHERE client_id=?1 AND kid=?2 AND retired_at IS NULL"
    ],
    "record_client_assertion": [
        "INSERT INTO oauth_client_assertion_replays(client_id,jti_digest,expires_at) VALUES(?1,?2,?3)"
    ],
    "ensure_pairwise_subject": [
        "INSERT OR IGNORE INTO pairwise_subjects(sector_identifier,principal_id,pairwise_subject,salt_revision,created_at) VALUES(?1,?2,?3,?4,?5)",
        "SELECT pairwise_subject FROM pairwise_subjects WHERE sector_identifier=?1 AND principal_id=?2"
    ],
    "principal_for_client_subject": [
        "SELECT p.principal_id FROM pairwise_subjects p JOIN oauth_clients c ON c.sector_identifier=p.sector_identifier WHERE c.client_id=?1 AND c.state='enabled' AND p.pairwise_subject=?2"
    ],
    "ensure_client_session_id": [
        "INSERT OR IGNORE INTO oauth_client_session_ids(client_id,identity_session_id,public_sid,created_at) VALUES(?1,?2,?3,?4)",
        "SELECT public_sid FROM oauth_client_session_ids WHERE client_id=?1 AND identity_session_id=?2"
    ],
    "session_for_client_sid": [
        "SELECT identity_session_id FROM oauth_client_session_ids WHERE client_id=?1 AND public_sid=?2"
    ],
    "logout_session": [
        "UPDATE identity_sessions SET revoked_at=COALESCE(revoked_at,?2),revocation_reason=COALESCE(revocation_reason,'oidc_logout') WHERE session_id=?1",
        "UPDATE oauth_refresh_token_families SET revoked_at=COALESCE(revoked_at,?2),revocation_reason=COALESCE(revocation_reason,'identity_session_logout') WHERE identity_session_id=?1"
    ]
} as const;
export interface OAuthClient {
    client_id: string;
    client_type: string;
    token_endpoint_auth_method: string;
    device_authorization_enabled: number;
}
export interface RedirectRegistration {
    redirect_uri: string;
    match_mode: string;
}
export interface AuthorizationTransaction {
    authorization_transaction_id: string;
    redirect_uri: string;
    state_value: string;
    principal_id: string | null;
    identity_session_id: string | null;
    state: string;
    expires_at: number;
}
export interface TokenGrant {
    client_id: string;
    principal_id: string;
    identity_session_id: string;
    scope: string;
    authenticated_at: number;
    session_idle_expires_at: number;
    session_absolute_expires_at: number;
    session_revoked_at: number | null;
    amr_json: string;
    acr: string;
    display_name: string;
    username: string;
    sector_identifier: string;
    subject_salt_revision: number;
}
export interface AuthorizationCodeGrant extends TokenGrant {
    authorization_code_id: string;
    redirect_uri: string;
    nonce: string;
    code_challenge: string;
    expires_at: number;
}
export interface RefreshGrant extends TokenGrant {
    refresh_token_id: string;
    refresh_token_family_id: string;
    generation: number;
    token_state: string;
    token_expires_at: number;
    absolute_expires_at: number;
    family_revoked_at: number | null;
    client_state: string;
    principal_state: string;
}
export interface ClientKey {
    algorithm: string;
    public_jwk_json: string;
}
export type RefreshFamily = readonly [
    familyId: string,
    tokenId: string,
    digest: Uint8Array
];
type Binding = string | number | null | Uint8Array;
const blob = (bytes: Uint8Array): Uint8Array => bytes;
const primary = (db: D1Database): D1DatabaseSession => db.withSession("first-primary");
const stmt = (db: D1Database, text: string, ...values: Binding[]): D1PreparedStatement => db.prepare(text).bind(...values);
export async function client(db: D1Database, id: string): Promise<OAuthClient | null> { return primary(db).prepare(sql.client[0]).bind(id).first<OAuthClient>(); }
export async function redirectRegistrations(db: D1Database, id: string): Promise<RedirectRegistration[]> { return (await primary(db).prepare(sql.redirect_registrations[0]).bind(id).all<RedirectRegistration>()).results; }
export async function exactPostLogoutRedirect(db: D1Database, id: string, uri: string): Promise<boolean> { return await primary(db).prepare(sql.exact_post_logout_redirect[0]).bind(id, uri).first() !== null; }
export async function scopesAllowed(db: D1Database, id: string, scopes: readonly string[]): Promise<boolean> {
    const session = primary(db);
    for (const scope of scopes)
        if (await session.prepare(sql.scopes_allowed[0]).bind(id, scope).first() === null)
            return false;
    return true;
}
export async function insertAuthorizationTransaction(db: D1Database, id: string, clientId: string, redirectUri: string, scope: string, state: string, nonce: string, challenge: string, principalId: string | null, sessionId: string | null, now: number, expires: number): Promise<void> {
    await stmt(db, sql.insert_authorization_transaction[0], id, clientId, redirectUri, scope, state, nonce, challenge, principalId, sessionId, principalId ? "authenticated" : "awaiting_authentication", now, expires).run();
}
export async function linkWebauthnAuthorization(db: D1Database, authorizationId: string, webauthnId: string, now: number): Promise<boolean> {
    const results = await db.batch([stmt(db, sql.link_webauthn_authorization[1], authorizationId, now), stmt(db, sql.link_webauthn_authorization[0], webauthnId, authorizationId, now)]);
    return (results[1]?.meta.changes ?? 0) > 0;
}
export async function authenticateLinkedAuthorization(db: D1Database, webauthnId: string, principalId: string, sessionId: string, now: number): Promise<string | null> {
    const row = await primary(db).prepare(sql.authenticate_linked_authorization[0]).bind(webauthnId, principalId, sessionId, now).first<{
        authorization_transaction_id: string;
    }>();
    return row?.authorization_transaction_id ?? null;
}
export async function authorizationTransaction(db: D1Database, id: string): Promise<AuthorizationTransaction | null> { return primary(db).prepare(sql.authorization_transaction[0]).bind(id).first<AuthorizationTransaction>(); }
export async function issueAuthorizationCode(db: D1Database, tx: AuthorizationTransaction, id: string, digest: Uint8Array, sessionId: string, principalId: string, now: number, expires: number): Promise<boolean> {
    const results = await db.batch([stmt(db, sql.issue_authorization_code[0], tx.authorization_transaction_id, now, sessionId, principalId), stmt(db, sql.issue_authorization_code[1], id, blob(digest), tx.authorization_transaction_id, now, expires)]);
    return (results[1]?.meta.changes ?? 0) > 0;
}
export async function authorizationCode(db: D1Database, digest: Uint8Array): Promise<AuthorizationCodeGrant | null> { return primary(db).prepare(sql.authorization_code[0]).bind(blob(digest)).first<AuthorizationCodeGrant>(); }
export async function consumeCode(db: D1Database, g: AuthorizationCodeGrant, requestDigest: Uint8Array, family: RefreshFamily | null, now: number, expires: number): Promise<void> {
    const q = sql.consume_code, request = blob(requestDigest), scopes = JSON.stringify(g.scope.split(/\s+/));
    const statements = [
        stmt(db, q[0], g.authorization_code_id, request, now, g.client_id, g.principal_id, g.identity_session_id),
        stmt(db, q[1], uuid(), g.principal_id, g.client_id, scopes, now, g.authorization_code_id, request),
        stmt(db, q[2], g.principal_id, g.client_id, scopes, now, g.authorization_code_id, request)
    ];
    if (family) {
        statements.push(stmt(db, q[3], family[0], g.client_id, g.principal_id, g.identity_session_id, g.scope, now, expires, g.authorization_code_id, request));
        statements.push(stmt(db, q[4], family[1], family[0], blob(family[2]), now, expires));
    }
    // A zero-row authority gate must roll back every write rather than commit a partial grant.
    statements.push(stmt(db, q[5], g.authorization_code_id, request, now));
    await db.batch(statements);
}
export async function refreshGrant(db: D1Database, digest: Uint8Array): Promise<RefreshGrant | null> { return primary(db).prepare(sql.refresh_grant[0]).bind(blob(digest)).first<RefreshGrant>(); }
export async function refreshReplacement(db: D1Database, oldId: string, digest: Uint8Array, now: number, offline: boolean): Promise<{ usable: number } | null> {
    return primary(db).prepare(sql.refresh_replacement[0]).bind(oldId, blob(digest), now, Number(offline)).first<{ usable: number }>();
}
export async function revokeFamilyForReuse(db: D1Database, id: string, now: number): Promise<void> { await stmt(db, sql.revoke_family_for_reuse[0], id, now).run(); }
export async function rotateRefresh(db: D1Database, g: RefreshGrant, newId: string, digest: Uint8Array, now: number, offline: boolean): Promise<void> {
    const q = sql.rotate_refresh;
    await db.batch([
        stmt(db, q[1], newId, g.refresh_token_family_id, blob(digest), g.generation + 1, now, g.absolute_expires_at, g.client_id, g.principal_id, g.identity_session_id, g.refresh_token_id, Number(offline)),
        stmt(db, q[2], g.refresh_token_id, now, newId, g.refresh_token_family_id),
        stmt(db, q[3], newId, g.refresh_token_family_id, g.refresh_token_id),
        stmt(db, q[0], newId, g.refresh_token_family_id)
    ]);
}
export async function revokeByRefreshDigest(db: D1Database, digest: Uint8Array, id: string, now: number): Promise<void> { await stmt(db, sql.revoke_by_refresh_digest[0], blob(digest), id, now).run(); }
export async function clientKey(db: D1Database, id: string, kid: string): Promise<ClientKey | null> { return primary(db).prepare(sql.client_key[0]).bind(id, kid).first<ClientKey>(); }
export async function recordClientAssertion(db: D1Database, id: string, digest: Uint8Array, expires: number): Promise<void> { await stmt(db, sql.record_client_assertion[0], id, blob(digest), expires).run(); }
export async function ensurePairwiseSubject(db: D1Database, sector: string, pid: string, subject: string, revision: number, now: number): Promise<string> {
    await stmt(db, sql.ensure_pairwise_subject[0], sector, pid, subject, revision, now).run();
    const row = await primary(db).prepare(sql.ensure_pairwise_subject[1]).bind(sector, pid).first<{
        pairwise_subject: string;
    }>();
    if (!row)
        throw new Error("pairwise subject disappeared");
    return row.pairwise_subject;
}
export async function principalForClientSubject(db: D1Database, id: string, subject: string): Promise<string | null> {
    const row = await primary(db).prepare(sql.principal_for_client_subject[0]).bind(id, subject).first<{
        principal_id: string;
    }>();
    return row?.principal_id ?? null;
}
export async function ensureClientSessionId(db: D1Database, id: string, sessionId: string, candidate: string, now: number): Promise<string> {
    await stmt(db, sql.ensure_client_session_id[0], id, sessionId, candidate, now).run();
    const row = await primary(db).prepare(sql.ensure_client_session_id[1]).bind(id, sessionId).first<{
        public_sid: string;
    }>();
    if (!row)
        throw new Error("client session ID disappeared");
    return row.public_sid;
}
export async function sessionForClientSid(db: D1Database, id: string, sid: string): Promise<string | null> {
    const row = await primary(db).prepare(sql.session_for_client_sid[0]).bind(id, sid).first<{
        identity_session_id: string;
    }>();
    return row?.identity_session_id ?? null;
}
export async function logoutSession(db: D1Database, id: string, now: number): Promise<void> { await db.batch(sql.logout_session.map(q => stmt(db, q, id, now))); }
