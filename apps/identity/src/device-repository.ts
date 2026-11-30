export interface DeviceRequest {
  id: string;
  client_id: string;
  client_name: string;
  scope: string;
  state: string;
  expires_at: number;
}

export interface DevicePoll {
  id: string;
  state: string;
  expires_at: number;
  poll_interval: number;
  slow_down: number;
}

export interface DeviceGrant {
  id: string;
  client_id: string;
  principal_id: string;
  identity_session_id: string;
  scope: string;
  expires_at: number;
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

export async function insert(db: D1Database, id: string, deviceDigest: Uint8Array, userDigest: Uint8Array, clientId: string, scope: string, now: number, expires: number): Promise<void> {
  await db.prepare("INSERT INTO oauth_device_authorizations(device_authorization_id,device_code_digest,user_code_digest,client_id,scope,created_at,expires_at,next_poll_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?6+5)")
    .bind(id, deviceDigest, userDigest, clientId, scope, now, expires).run();
}

export async function lookup(db: D1Database, userDigest: Uint8Array, _now: number): Promise<DeviceRequest | null> {
  return db.withSession("first-primary").prepare("SELECT d.device_authorization_id AS id,d.client_id,c.display_name AS client_name,d.scope,d.state,d.expires_at FROM oauth_device_authorizations d JOIN oauth_clients c ON c.client_id=d.client_id WHERE d.user_code_digest=?1 AND c.state='enabled' AND c.device_authorization_enabled=1")
    .bind(userDigest).first<DeviceRequest>();
}

export async function decide(db: D1Database, userDigest: Uint8Array, principalId: string, sessionId: string, decision: string, now: number): Promise<boolean> {
  const result = await db.prepare("UPDATE oauth_device_authorizations SET state=CASE WHEN ?4='approve' THEN 'approved' ELSE 'denied' END,principal_id=CASE WHEN ?4='approve' THEN ?2 ELSE NULL END,identity_session_id=CASE WHEN ?4='approve' THEN ?3 ELSE NULL END WHERE user_code_digest=?1 AND state='pending' AND expires_at>?5 AND EXISTS(SELECT 1 FROM identity_sessions s JOIN principals p ON p.principal_id=s.principal_id WHERE s.session_id=?3 AND s.principal_id=?2 AND s.revoked_at IS NULL AND s.idle_expires_at>?5 AND s.absolute_expires_at>?5 AND p.lifecycle_state='active') AND EXISTS(SELECT 1 FROM oauth_clients c WHERE c.client_id=oauth_device_authorizations.client_id AND c.state='enabled' AND c.device_authorization_enabled=1)")
    .bind(userDigest, principalId, sessionId, decision, now).run();
  return result.meta.changes > 0;
}

// The same atomic update checks the previous poll deadline and advances it.
export async function poll(db: D1Database, deviceDigest: Uint8Array, clientId: string, now: number): Promise<DevicePoll | null> {
  return db.prepare("UPDATE oauth_device_authorizations SET last_poll_early=CASE WHEN state IN ('pending','approved') AND expires_at>?3 AND ?3<next_poll_at THEN 1 ELSE 0 END,next_poll_at=CASE WHEN state IN ('pending','approved') AND expires_at>?3 THEN ?3+poll_interval+CASE WHEN ?3<next_poll_at THEN 5 ELSE 0 END ELSE next_poll_at END,poll_interval=poll_interval+CASE WHEN state IN ('pending','approved') AND expires_at>?3 AND ?3<next_poll_at THEN 5 ELSE 0 END WHERE device_code_digest=?1 AND client_id=?2 RETURNING device_authorization_id AS id,state,expires_at,poll_interval,last_poll_early AS slow_down")
    .bind(deviceDigest, clientId, now).first<DevicePoll>();
}

export async function grant(db: D1Database, id: string): Promise<DeviceGrant | null> {
  return db.withSession("first-primary").prepare("SELECT d.device_authorization_id AS id,d.client_id,d.principal_id,d.identity_session_id,d.scope,d.expires_at,s.authenticated_at,s.idle_expires_at AS session_idle_expires_at,s.absolute_expires_at AS session_absolute_expires_at,s.revoked_at AS session_revoked_at,s.amr_json,s.acr,h.display_name,i.value AS username,c.sector_identifier,c.subject_salt_revision FROM oauth_device_authorizations d JOIN identity_sessions s ON s.session_id=d.identity_session_id JOIN human_profiles h ON h.principal_id=d.principal_id JOIN identifiers i ON i.principal_id=d.principal_id AND i.kind='username' JOIN oauth_clients c ON c.client_id=d.client_id WHERE d.device_authorization_id=?1 AND d.state='approved'")
    .bind(id).first<DeviceGrant>();
}

export async function consume(db: D1Database, grant: DeviceGrant, family: readonly [string, string, Uint8Array] | null, now: number, refreshExpiresAt: number): Promise<boolean> {
  const marker = crypto.randomUUID();
  const scopes = JSON.stringify(grant.scope.split(/[\t\n\f\r ]+/).filter(Boolean));
  const statements = [db.prepare("UPDATE oauth_device_authorizations SET state='consumed',consumption_id=?2 WHERE device_authorization_id=?1 AND state='approved' AND expires_at>?3 AND client_id=?4 AND principal_id=?5 AND identity_session_id=?6 AND EXISTS(SELECT 1 FROM identity_sessions s JOIN principals p ON p.principal_id=s.principal_id WHERE s.session_id=?6 AND s.principal_id=?5 AND s.revoked_at IS NULL AND s.idle_expires_at>?3 AND s.absolute_expires_at>?3 AND p.lifecycle_state='active') AND EXISTS(SELECT 1 FROM oauth_clients c WHERE c.client_id=?4 AND c.state='enabled' AND c.device_authorization_enabled=1)")
    .bind(grant.id, marker, now, grant.client_id, grant.principal_id, grant.identity_session_id)];
  statements.push(db.prepare("INSERT OR IGNORE INTO oauth_user_authorizations(authorization_id,principal_id,client_id,scopes_json,granted_at,updated_at,last_used_at) SELECT ?1,?2,?3,?4,?5,?5,?5 WHERE EXISTS(SELECT 1 FROM oauth_device_authorizations WHERE device_authorization_id=?6 AND consumption_id=?7)")
    .bind(crypto.randomUUID(), grant.principal_id, grant.client_id, scopes, now, grant.id, marker));
  statements.push(db.prepare("UPDATE oauth_user_authorizations SET scopes_json=?3,updated_at=?4,last_used_at=?4 WHERE principal_id=?1 AND client_id=?2 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM oauth_device_authorizations WHERE device_authorization_id=?5 AND consumption_id=?6)")
    .bind(grant.principal_id, grant.client_id, scopes, now, grant.id, marker));
  if (family) {
    const [familyId, tokenId, tokenDigest] = family;
    statements.push(db.prepare("INSERT INTO oauth_refresh_token_families(refresh_token_family_id,client_id,principal_id,identity_session_id,scope,audience,created_at,absolute_expires_at) SELECT ?1,?2,?3,?4,?5,?2,?6,?7 WHERE EXISTS(SELECT 1 FROM oauth_device_authorizations WHERE device_authorization_id=?8 AND consumption_id=?9)")
      .bind(familyId, grant.client_id, grant.principal_id, grant.identity_session_id, grant.scope, now, refreshExpiresAt, grant.id, marker));
    statements.push(db.prepare("INSERT INTO oauth_refresh_tokens(refresh_token_id,refresh_token_family_id,token_digest,generation,issued_at,expires_at,state) SELECT ?1,?2,?3,0,?4,?5,'active' WHERE EXISTS(SELECT 1 FROM oauth_refresh_token_families WHERE refresh_token_family_id=?2)")
      .bind(tokenId, familyId, tokenDigest, now, refreshExpiresAt));
  }
  const results = await db.batch(statements);
  return (results[0]?.meta.changes ?? 0) > 0;
}

export async function reserveAttempt(db: D1Database, bucket: Uint8Array, now: number, window: number, limit: number): Promise<boolean> {
  const row = await db.prepare("INSERT INTO oauth_device_verification_attempts(bucket_digest,bucket_start,attempt_count) VALUES(?1,?2,1) ON CONFLICT(bucket_digest,bucket_start) DO UPDATE SET attempt_count=attempt_count+1 WHERE attempt_count<?3 RETURNING attempt_count")
    .bind(bucket, Math.floor(now / window) * window, limit).first<number>("attempt_count");
  return row !== null;
}

export async function purgeExpired(db: D1Database, now: number, limit: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM oauth_device_authorizations WHERE device_authorization_id IN (SELECT device_authorization_id FROM oauth_device_authorizations WHERE expires_at<=?1 ORDER BY expires_at LIMIT ?2)").bind(now - 86_400, limit),
    db.prepare("DELETE FROM oauth_device_verification_attempts WHERE (bucket_digest,bucket_start) IN (SELECT bucket_digest,bucket_start FROM oauth_device_verification_attempts WHERE bucket_start<?1 LIMIT ?2)").bind(now - 3600, limit),
  ]);
}
