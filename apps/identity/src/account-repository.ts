const SQL = {
  change_password: {
    insert_session:
      "INSERT INTO identity_sessions(session_id,session_digest,principal_id,authenticator_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at,created_from_session_id) SELECT ?1,?2,s.principal_id,?5,?6,?7,?8,?9,?10,?12,?13,s.session_id FROM identity_sessions s JOIN principals p ON p.principal_id=s.principal_id WHERE s.session_id=?3 AND s.session_digest=?4 AND s.principal_id=?11 AND s.revoked_at IS NULL AND s.idle_expires_at>?10 AND s.absolute_expires_at>?10 AND p.lifecycle_state='active' AND (?6='password' OR (s.auth_method='passkey' AND s.authenticator_id=?5 AND s.authenticated_at=?9 AND s.authenticated_at<=?10 AND s.authenticated_at>=?14 AND EXISTS(SELECT 1 FROM authenticators a WHERE a.authenticator_id=?5 AND a.principal_id=s.principal_id AND a.revoked_at IS NULL)))",
    guard_session:
      "INSERT INTO identity_sessions(session_id) SELECT ?1 WHERE NOT EXISTS(SELECT 1 FROM identity_sessions WHERE session_id=?1 AND session_digest=?2 AND principal_id=?3 AND created_from_session_id=?4 AND revoked_at IS NULL)",
    insert_method:
      "INSERT INTO session_authentication_methods(session_id,sequence,method,authenticated_at) VALUES(?1,1,?2,?3)",
    update_credential:
      "UPDATE password_credentials SET password_hash=?2,hash_algorithm='argon2id',hash_parameters_json='{}',password_version=?3,updated_at=?4,last_used_at=NULL WHERE principal_id=?1 AND password_hash=?5 AND password_version=?6",
    guard_credential:
      "INSERT INTO password_credentials(principal_id) SELECT ?1 WHERE NOT EXISTS(SELECT 1 FROM password_credentials WHERE principal_id=?1 AND password_hash=?2 AND password_version=?3)",
    insert_credential:
      "INSERT INTO password_credentials(principal_id,password_hash,hash_algorithm,hash_parameters_json,password_version,created_at,updated_at) VALUES(?1,?2,'argon2id','{}',1,?3,?3)",
    revoke_codes:
      "UPDATE oauth_authorization_codes SET revoked_at=?2 WHERE principal_id=?1 AND revoked_at IS NULL AND consumed_at IS NULL",
    deny_authorizations:
      "UPDATE oauth_authorization_transactions SET state='denied',consumed_at=?2 WHERE principal_id=?1 AND state='authenticated'",
    revoke_refresh:
      "UPDATE oauth_refresh_token_families SET revoked_at=?2,revocation_reason='password_changed' WHERE principal_id=?1 AND revoked_at IS NULL",
    cancel_webauthn:
      "UPDATE webauthn_transactions SET state='cancelled',consumed_at=?2,result_reference=NULL WHERE principal_id=?1 AND state='pending'",
    cancel_bindings:
      "UPDATE binding_transactions SET state='cancelled',consumed_at=?2,result_binding_id=NULL WHERE principal_id=?1 AND state='pending'",
    revoke_sessions:
      "UPDATE identity_sessions SET revoked_at=?2,revocation_reason='password_changed' WHERE principal_id=?1 AND session_id<>?3 AND revoked_at IS NULL",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) VALUES(?1,'identity.password.changed',?2,?2,?3,?3,'success',?4,1,json_object('replacement_session_id',?5))",
  },
  current_session: {
    read: "SELECT s.session_id,s.principal_id,s.authenticator_id,s.auth_method,s.authenticated_at,s.last_seen_at FROM identity_sessions s JOIN principals p ON p.principal_id=s.principal_id WHERE s.session_digest=?1 AND s.revoked_at IS NULL AND s.idle_expires_at>?2 AND s.absolute_expires_at>?2 AND p.lifecycle_state='active'",
  },
  account: {
    read: "SELECT d.bio,d.status_message,d.pronouns,d.favorite_character,d.interests_json,d.links_json,d.profile_visibility,p.principal_id,p.lifecycle_state,h.display_name,h.avatar_r2_key,h.locale,p.created_at,p.updated_at,i.identifier_id,i.kind AS identifier_kind,i.value AS identifier_value,i.created_at AS identifier_created_at,i.updated_at AS identifier_updated_at FROM principals p JOIN human_profiles h ON h.principal_id=p.principal_id LEFT JOIN account_profile_details d ON d.principal_id=p.principal_id LEFT JOIN identifiers i ON i.principal_id=p.principal_id AND i.kind='username' WHERE p.principal_id=?1 AND p.kind='human'",
  },
  update_account: {
    profile:
      "UPDATE human_profiles SET display_name=COALESCE(?2,display_name),locale=COALESCE(?3,locale),updated_at=?4 WHERE principal_id=?1 AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND kind='human' AND lifecycle_state='active')",
    details:
      "INSERT INTO account_profile_details(principal_id,bio,status_message,pronouns,favorite_character,interests_json,links_json,profile_visibility,created_at,updated_at) SELECT ?1,json_extract(?2,'$.bio'),json_extract(?2,'$.status_message'),json_extract(?2,'$.pronouns'),json_extract(?2,'$.favorite_character'),COALESCE(json_extract(?2,'$.interests'),'[]'),COALESCE(json_extract(?2,'$.links'),'[]'),COALESCE(json_extract(?2,'$.profile_visibility'),'members'),?3,?3 FROM principals p JOIN human_profiles h ON h.principal_id=p.principal_id WHERE p.principal_id=?1 AND p.kind='human' AND p.lifecycle_state='active' ON CONFLICT(principal_id) DO UPDATE SET bio=CASE WHEN json_type(?2,'$.bio') IS NULL THEN bio ELSE json_extract(?2,'$.bio') END,status_message=CASE WHEN json_type(?2,'$.status_message') IS NULL THEN status_message ELSE json_extract(?2,'$.status_message') END,pronouns=CASE WHEN json_type(?2,'$.pronouns') IS NULL THEN pronouns ELSE json_extract(?2,'$.pronouns') END,favorite_character=CASE WHEN json_type(?2,'$.favorite_character') IS NULL THEN favorite_character ELSE json_extract(?2,'$.favorite_character') END,interests_json=CASE WHEN json_type(?2,'$.interests') IS NULL THEN interests_json ELSE json_extract(?2,'$.interests') END,links_json=CASE WHEN json_type(?2,'$.links') IS NULL THEN links_json ELSE json_extract(?2,'$.links') END,profile_visibility=CASE WHEN json_type(?2,'$.profile_visibility') IS NULL THEN profile_visibility ELSE json_extract(?2,'$.profile_visibility') END,updated_at=?3",
    principal:
      "UPDATE principals SET updated_at=?2 WHERE principal_id=?1 AND kind='human' AND lifecycle_state='active' AND EXISTS(SELECT 1 FROM human_profiles WHERE principal_id=?1 AND updated_at=?2)",
  },
  schedule_self_deletion: {
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision) SELECT ?1,'identity.principal.deletion_scheduled',?2,?2,?3,?3,'success',?4,1 FROM principals WHERE principal_id=?3 AND lifecycle_state IN ('active','suspended')",
    principal:
      "UPDATE principals SET lifecycle_state='pending_deletion',updated_at=?2,state_changed_at=?2 WHERE principal_id=?1 AND lifecycle_state IN ('active','suspended')",
    authenticators:
      "UPDATE authenticators SET revoked_at=?2 WHERE principal_id=?1 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    bindings:
      "UPDATE identity_bindings SET authentication_enabled=0,revoked_at=?2 WHERE principal_id=?1 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    sessions:
      "UPDATE identity_sessions SET revoked_at=?2,revocation_reason='account_deletion' WHERE principal_id=?1 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    codes:
      "UPDATE oauth_authorization_codes SET revoked_at=?2 WHERE principal_id=?1 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    refresh:
      "UPDATE oauth_refresh_token_families SET revoked_at=?2,revocation_reason='account_deletion' WHERE principal_id=?1 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    recovery_codes:
      "UPDATE recovery_code_sets SET invalidated_at=?2 WHERE principal_id=?1 AND invalidated_at IS NULL AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    webauthn:
      "UPDATE webauthn_transactions SET state='cancelled',consumed_at=?2,result_reference=NULL WHERE principal_id=?1 AND state='pending' AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    recovery_transactions:
      "UPDATE recovery_transactions SET state='cancelled',consumed_at=?2 WHERE principal_id=?1 AND state='pending' AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    binding_transactions:
      "UPDATE binding_transactions SET state='cancelled',consumed_at=?2,result_binding_id=NULL WHERE principal_id=?1 AND state='pending' AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
    authorization_transactions:
      "UPDATE oauth_authorization_transactions SET state='denied',consumed_at=?2 WHERE principal_id=?1 AND state='authenticated' AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='pending_deletion')",
  },
  identifiers: {
    list: "SELECT identifier_id,kind,value,country_calling_code,national_number,is_primary,verification_state,verified_at,created_at,updated_at FROM identifiers WHERE principal_id=?1 ORDER BY created_at,identifier_id",
  },
  create_contact: {
    demote:
      "UPDATE identifiers SET is_primary=0,updated_at=?4 WHERE principal_id=?1 AND kind=?2 AND is_primary=1 AND ?3=1",
    insert:
      "INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,country_calling_code,national_number,is_primary,verification_state,verified_at,created_at,updated_at) SELECT ?1,principal_id,?3,?4,?5,?6,?7,CASE WHEN ?8=1 OR NOT EXISTS(SELECT 1 FROM identifiers x WHERE x.principal_id=?2 AND x.kind=?3) THEN 1 ELSE 0 END,'unverified',NULL,?9,?9 FROM principals WHERE principal_id=?2 AND kind='human' AND lifecycle_state='active' AND ?3 IN ('email','mobile')",
    principal:
      "UPDATE principals SET updated_at=?3 WHERE principal_id=?1 AND EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?2 AND principal_id=?1)",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision) SELECT ?1,'identity.identifier.created',?2,?2,?3,?3,'success',?4,1 FROM identifiers WHERE identifier_id=?5 AND principal_id=?3",
  },
  update_contact: {
    demote:
      "UPDATE identifiers SET is_primary=0,updated_at=?4 WHERE principal_id=?1 AND kind=?2 AND identifier_id<>?3 AND ?5=1",
    cancel_verification:
      "UPDATE identifier_verification_transactions SET state='cancelled',consumed_at=?3 WHERE identifier_id=?1 AND state='pending' AND EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?1 AND principal_id=?2 AND normalized_value<>?4)",
    update:
      "UPDATE identifiers SET value=?3,normalized_value=?4,country_calling_code=?5,national_number=?6,is_primary=?7,verification_state=CASE WHEN normalized_value<>?4 THEN 'unverified' ELSE verification_state END,verified_at=CASE WHEN normalized_value<>?4 THEN NULL ELSE verified_at END,updated_at=?8 WHERE identifier_id=?1 AND principal_id=?2",
  },
  delete_contact: {
    principal:
      "UPDATE principals SET updated_at=?3 WHERE principal_id=?1 AND lifecycle_state='active' AND EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?2 AND principal_id=?1 AND kind IN ('email','mobile'))",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision) SELECT ?1,'identity.identifier.deleted',?2,?2,?3,?3,'success',?4,1 FROM identifiers WHERE identifier_id=?5 AND principal_id=?3 AND kind IN ('email','mobile')",
    delete:
      "DELETE FROM identifiers WHERE identifier_id=?2 AND principal_id=?1 AND kind IN ('email','mobile')",
  },
  create_identifier: {
    insert:
      "INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,is_primary,verification_state,verified_at,created_at,updated_at) SELECT ?1,principal_id,'username',?3,?4,1,'verified',?5,?5,?5 FROM principals WHERE principal_id=?2 AND kind='human' AND lifecycle_state='active'",
    principal:
      "UPDATE principals SET updated_at=?3 WHERE principal_id=?1 AND EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?2 AND principal_id=?1)",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision) SELECT ?1,'identity.identifier.created',?2,?2,?3,?3,'success',?4,1 FROM identifiers WHERE identifier_id=?5 AND principal_id=?3 AND created_at=?2",
  },
  update_identifier: {
    update:
      "UPDATE identifiers SET value=?3,normalized_value=?4,updated_at=?5 WHERE principal_id=?1 AND identifier_id=?2 AND kind='username' AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='active')",
    principal:
      "UPDATE principals SET updated_at=?3 WHERE principal_id=?1 AND EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?2 AND principal_id=?1 AND updated_at=?3)",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision) SELECT ?1,'identity.identifier.updated',?2,?2,?3,?3,'success',?4,1 FROM identifiers WHERE identifier_id=?5 AND principal_id=?3 AND updated_at=?2 AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?3 AND lifecycle_state='active' AND updated_at=?2)",
  },
  delete_identifier: {
    principal:
      "UPDATE principals SET updated_at=?3 WHERE principal_id=?1 AND lifecycle_state='active' AND EXISTS(SELECT 1 FROM identifiers WHERE identifier_id=?2 AND principal_id=?1 AND kind='username')",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision) SELECT ?1,'identity.identifier.deleted',?2,?2,?3,?3,'success',?4,1 FROM identifiers i JOIN principals p ON p.principal_id=i.principal_id WHERE i.identifier_id=?5 AND i.principal_id=?3 AND i.kind='username' AND p.lifecycle_state='active'",
    delete:
      "DELETE FROM identifiers WHERE identifier_id=?2 AND principal_id=?1 AND kind='username' AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='active')",
  },
  addition_identity: {
    read: "SELECT p.principal_id,p.webauthn_user_handle AS user_handle,COALESCE(i.value,p.principal_id) AS username,h.display_name FROM principals p JOIN human_profiles h ON h.principal_id=p.principal_id LEFT JOIN identifiers i ON i.principal_id=p.principal_id AND i.kind='username' WHERE p.principal_id=?1 AND p.kind='human' AND p.lifecycle_state='active'",
    credentials:
      "SELECT credential_id FROM authenticators WHERE principal_id=?1 AND revoked_at IS NULL ORDER BY created_at,authenticator_id",
  },
  commit_step_up: {
    consume:
      "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,result_reference,consumed_at) VALUES(?1,?2,'success',?3,?4)",
    authenticator:
      "UPDATE authenticators SET sign_count=CASE WHEN sign_count<=?2 THEN ?2 ELSE sign_count END,last_used_at=?3 WHERE authenticator_id=?1 AND principal_id=?4 AND revoked_at IS NULL",
    insert_session:
      "INSERT INTO identity_sessions(session_id,session_digest,principal_id,authenticator_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at,created_from_session_id) SELECT ?1,?2,p.principal_id,a.authenticator_id,'passkey','[\"passkey\"]','urn:moesegfault:acr:passkey-uv',?7,?7,?8,?9,s.session_id FROM webauthn_transactions t JOIN principals p ON p.principal_id=t.principal_id JOIN authenticators a ON a.principal_id=p.principal_id JOIN identity_sessions s ON s.session_id=?5 AND s.principal_id=p.principal_id WHERE t.transaction_id=?3 AND t.kind='step_up' AND t.state='consumed_success' AND t.result_reference=?1 AND p.principal_id=?4 AND p.lifecycle_state='active' AND a.authenticator_id=?6 AND a.revoked_at IS NULL AND s.revoked_at IS NULL AND s.idle_expires_at>?7 AND s.absolute_expires_at>?7",
    guard_session:
      "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,result_reference,consumed_at) SELECT c.transaction_id,c.request_digest,c.outcome,c.result_reference,c.consumed_at FROM webauthn_transaction_consumptions c WHERE c.transaction_id=?1 AND NOT EXISTS(SELECT 1 FROM identity_sessions n WHERE n.session_id=?2 AND n.session_digest=?3 AND n.principal_id=?4 AND n.authenticator_id=?5 AND n.auth_method='passkey' AND n.amr_json='[\"passkey\"]' AND n.acr='urn:moesegfault:acr:passkey-uv' AND n.authenticated_at=?6 AND n.created_from_session_id=?7 AND n.revoked_at IS NULL)",
    replace_source:
      "UPDATE identity_sessions SET revoked_at=?3,revocation_reason='step_up_replaced' WHERE session_id=?1 AND principal_id=?2 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM identity_sessions n WHERE n.session_id=?4 AND n.principal_id=?2 AND n.created_from_session_id=?1 AND n.revoked_at IS NULL)",
    guard_source:
      "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,result_reference,consumed_at) SELECT c.transaction_id,c.request_digest,c.outcome,c.result_reference,c.consumed_at FROM webauthn_transaction_consumptions c WHERE c.transaction_id=?1 AND NOT EXISTS(SELECT 1 FROM identity_sessions s WHERE s.session_id=?2 AND s.principal_id=?3 AND s.revoked_at=?4 AND s.revocation_reason='step_up_replaced')",
    revoke_refresh:
      "UPDATE oauth_refresh_token_families SET revoked_at=COALESCE(revoked_at,?3),revocation_reason=COALESCE(revocation_reason,'identity_session_step_up') WHERE principal_id=?1 AND identity_session_id=?2 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM identity_sessions WHERE session_id=?2 AND principal_id=?1 AND revoked_at=?3 AND revocation_reason='step_up_replaced')",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,authenticator_id,correlation_id,policy_revision,context_json) VALUES(?1,'identity.authentication.step_up_succeeded',?2,?2,?3,?3,'success',?4,?5,?6,json_object('replaced_session_id',?7,'replacement_session_id',?8))",
  },
  commit_step_up_failure: {
    consume:
      "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,consumed_at) VALUES(?1,?2,'failure',?3)",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,reason_code,correlation_id,policy_revision) SELECT ?1,'identity.authentication.step_up_failed',?2,?2,?3,?3,'failure','invalid_credential',?4,t.policy_revision FROM webauthn_transactions t WHERE t.transaction_id=?5 AND t.kind='step_up' AND t.principal_id=?3 AND t.state='consumed_failure'",
  },
  commit_addition: {
    consume:
      "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,result_reference,consumed_at) VALUES(?1,?2,'success',?3,?4)",
    authenticator:
      "INSERT INTO authenticators(authenticator_id,principal_id,credential_id,public_key_cose,sign_count,aaguid,transports_json,backup_eligible,backup_state,label,created_at) SELECT ?1,p.principal_id,?4,?5,?6,?7,?8,?9,?10,?11,?12 FROM principals p JOIN webauthn_transactions t ON t.principal_id=p.principal_id WHERE p.principal_id=?2 AND p.lifecycle_state='active' AND t.transaction_id=?3 AND t.kind='authenticator_addition' AND t.state='consumed_success' AND t.result_reference=?1",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,authenticator_id,correlation_id,policy_revision) VALUES(?1,'identity.authenticator.created',?2,?2,?3,?3,'success',?4,?5,?6)",
  },
  commit_addition_failure: {
    consume:
      "INSERT INTO webauthn_transaction_consumptions(transaction_id,request_digest,outcome,consumed_at) VALUES(?1,?2,'failure',?3)",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,reason_code,correlation_id,policy_revision) SELECT ?1,'identity.authenticator.addition.failed',?2,?2,?3,?3,'failure','invalid_credential',?4,t.policy_revision FROM webauthn_transactions t WHERE t.transaction_id=?5 AND t.kind='authenticator_addition' AND t.principal_id=?3 AND t.state='consumed_failure'",
  },
  authenticators: {
    list: "SELECT authenticator_id,label,transports_json,backup_eligible,backup_state,COALESCE(authenticator_id=?2,0) AS is_current,created_at,last_used_at,revoked_at FROM authenticators WHERE principal_id=?1 ORDER BY created_at DESC,authenticator_id",
  },
  update_authenticator_label: {
    update:
      "UPDATE authenticators SET label=?3 WHERE principal_id=?1 AND authenticator_id=?2 AND revoked_at IS NULL AND EXISTS(SELECT 1 FROM principals WHERE principal_id=?1 AND lifecycle_state='active')",
  },
  revoke_authenticator: {
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,authenticator_id,correlation_id,policy_revision) SELECT ?1,'identity.authenticator.revoked',?2,?2,?3,?3,'success',?4,?5,1 FROM authenticators WHERE principal_id=?3 AND authenticator_id=?4 AND revoked_at IS NULL",
    authenticator:
      "UPDATE authenticators SET revoked_at=?3 WHERE principal_id=?1 AND authenticator_id=?2 AND revoked_at IS NULL",
    sessions:
      "UPDATE identity_sessions SET revoked_at=COALESCE(revoked_at,?3),revocation_reason=COALESCE(revocation_reason,'authenticator_revoked') WHERE principal_id=?1 AND authenticator_id=?2 AND EXISTS(SELECT 1 FROM authenticators WHERE principal_id=?1 AND authenticator_id=?2 AND revoked_at=?3)",
    refresh:
      "UPDATE oauth_refresh_token_families SET revoked_at=COALESCE(revoked_at,?3),revocation_reason=COALESCE(revocation_reason,'authenticator_revoked') WHERE principal_id=?1 AND identity_session_id IN (SELECT session_id FROM identity_sessions WHERE principal_id=?1 AND authenticator_id=?2) AND EXISTS(SELECT 1 FROM authenticators WHERE principal_id=?1 AND authenticator_id=?2 AND revoked_at=?3)",
  },
  sessions: {
    list: "SELECT session_id,auth_method,authenticator_id,binding_id,amr_json,acr,session_id=?2 AS is_current,authenticated_at,last_seen_at,MIN(idle_expires_at,absolute_expires_at) AS expires_at,revoked_at FROM identity_sessions WHERE principal_id=?1 AND ((revoked_at IS NULL AND idle_expires_at>unixepoch() AND absolute_expires_at>unixepoch()) OR revoked_at>=unixepoch()-2592000) ORDER BY authenticated_at DESC,session_id",
  },
  revoke_session: {
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) SELECT ?1,'identity.session.revoked',?2,?2,?3,?3,'success',?4,1,json_object('scope','single','session_id',?5) FROM identity_sessions WHERE principal_id=?3 AND session_id=?5 AND revoked_at IS NULL",
    session:
      "UPDATE identity_sessions SET revoked_at=?3,revocation_reason='user_requested' WHERE principal_id=?1 AND session_id=?2 AND revoked_at IS NULL",
    refresh:
      "UPDATE oauth_refresh_token_families SET revoked_at=COALESCE(revoked_at,?3),revocation_reason=COALESCE(revocation_reason,'identity_session_revoked') WHERE principal_id=?1 AND identity_session_id=?2",
  },
  revoke_all: {
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision,context_json) SELECT ?1,'identity.session.revoked',?2,?2,?3,?3,'success',?4,1,'{\"scope\":\"all\"}' FROM principals p WHERE p.principal_id=?3 AND (EXISTS(SELECT 1 FROM identity_sessions WHERE principal_id=?3 AND revoked_at IS NULL) OR EXISTS(SELECT 1 FROM oauth_refresh_token_families WHERE principal_id=?3 AND revoked_at IS NULL))",
    sessions:
      "UPDATE identity_sessions SET revoked_at=?2,revocation_reason='user_requested_all' WHERE principal_id=?1 AND revoked_at IS NULL",
    refresh:
      "UPDATE oauth_refresh_token_families SET revoked_at=?2,revocation_reason='user_requested_all' WHERE principal_id=?1 AND revoked_at IS NULL",
  },
  recovery_code_status: {
    read: "SELECT s.created_at AS generated_at,COUNT(c.recovery_code_id) AS total_count,SUM(CASE WHEN c.used_at IS NULL THEN 1 ELSE 0 END) AS remaining_count FROM recovery_code_sets s JOIN recovery_codes c ON c.recovery_code_set_id=s.recovery_code_set_id WHERE s.principal_id=?1 AND s.invalidated_at IS NULL GROUP BY s.recovery_code_set_id ORDER BY s.created_at DESC,s.recovery_code_set_id DESC LIMIT 1",
  },
  rotate_recovery_codes: {
    invalidate:
      "UPDATE recovery_code_sets SET invalidated_at=?2 WHERE principal_id=?1 AND invalidated_at IS NULL",
    insert_set:
      "INSERT INTO recovery_code_sets(recovery_code_set_id,principal_id,created_at) SELECT ?1,principal_id,?3 FROM principals WHERE principal_id=?2 AND kind='human' AND lifecycle_state='active'",
    insert_code:
      "INSERT INTO recovery_codes(recovery_code_id,recovery_code_set_id,public_id,secret_digest,created_at) VALUES(?1,?2,?3,?4,?5)",
    audit:
      "INSERT INTO security_audit_events(audit_event_id,event_name,occurred_at,observed_at,actor_principal_id,subject_principal_id,outcome,correlation_id,policy_revision) VALUES(?1,'identity.recovery_codes.rotated',?2,?2,?3,?3,'success',?4,1)",
  },
  identifier: {
    read: "SELECT identifier_id,kind,value,country_calling_code,national_number,is_primary,verification_state,verified_at,created_at,updated_at FROM identifiers WHERE principal_id=?1 AND identifier_id=?2",
  },
  authenticator: {
    read: "SELECT authenticator_id,label,transports_json,backup_eligible,backup_state,COALESCE(authenticator_id=?3,0) AS is_current,created_at,last_used_at,revoked_at FROM authenticators WHERE principal_id=?1 AND authenticator_id=?2",
  },
  archive_outbox: {
    insert:
      "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES(?1,?2,?3)",
  },
  conditional_archive_outbox: {
    insert:
      "INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) SELECT audit_event_id,?2,?3 FROM security_audit_events WHERE audit_event_id=?1",
  },
} as const;

import { bytes, type Bytes } from "./crypto";
import { primary, touchSession } from "./repository";
import type {
  WebauthnTransactionRow,
  CredentialRow,
  NewRecoveryCode,
} from "./repository";
export interface AccountSession {
  session_id: string;
  principal_id: string;
  authenticator_id: string | null;
  auth_method: string;
  authenticated_at: number;
}
export interface IdentifierView {
  identifier_id: string;
  kind: string;
  value: string;
  country_calling_code: string | null;
  national_number: string | null;
  is_primary: boolean;
  verification_state: string;
  verified_at: number | null;
  created_at: number;
  updated_at: number;
}
export interface AccountView {
  principal_id: string;
  lifecycle_state: string;
  display_name: string;
  avatar_r2_key: string | null;
  locale: string;
  bio: string | null;
  status_message: string | null;
  pronouns: string | null;
  favorite_character: string | null;
  interests: string[];
  links: string[];
  profile_visibility: string;
  identifiers: IdentifierView[];
  created_at: number;
  updated_at: number;
}
export interface AuthenticatorView {
  authenticator_id: string;
  label: string;
  transports: string[];
  backup_eligible: boolean;
  backup_state: boolean;
  is_current: boolean;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}
export interface SessionView {
  session_id: string;
  auth_method: string;
  authenticator_id: string | null;
  binding_id: string | null;
  amr: string[];
  acr: string;
  is_current: boolean;
  authenticated_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
}
export interface RecoveryCodeStatus {
  generated_at: number;
  total_count: number;
  remaining_count: number;
}
export interface AdditionIdentity {
  principal_id: string;
  user_handle: number[];
  username: string;
  display_name: string;
  credential_ids: number[][];
}
type IdentifierRow = Omit<IdentifierView, "is_primary"> & {
  is_primary: number;
};
type AuthenticatorRow = Omit<
  AuthenticatorView,
  "transports" | "backup_eligible" | "backup_state" | "is_current"
> & {
  transports_json: string;
  backup_eligible: number;
  backup_state: number;
  is_current: number;
};
type SessionRow = Omit<SessionView, "amr" | "is_current"> & {
  amr_json: string;
  is_current: number;
};
type Bind = string | number | null | Bytes;
function statement(
  db: D1Database,
  sql: string,
  ...values: Bind[]
): D1PreparedStatement {
  return db
    .prepare(sql)
    .bind(
      ...values.map((value) =>
        typeof value === "object" && value !== null
          ? bytes(value).slice().buffer
          : value,
      ),
    );
}
function changed(result: D1Result | undefined): boolean {
  return (result?.meta.changes ?? 0) > 0;
}
function identifierRow(row: IdentifierRow): IdentifierView {
  return { ...row, is_primary: row.is_primary !== 0 };
}
function authenticatorRow({
  transports_json,
  backup_eligible,
  backup_state,
  is_current,
  ...row
}: AuthenticatorRow): AuthenticatorView {
  return {
    ...row,
    transports: JSON.parse(transports_json) as string[],
    backup_eligible: backup_eligible !== 0,
    backup_state: backup_state !== 0,
    is_current: is_current !== 0,
  };
}
function sessionRow({ amr_json, is_current, ...row }: SessionRow): SessionView {
  return {
    ...row,
    amr: JSON.parse(amr_json) as string[],
    is_current: is_current !== 0,
  };
}
export function archiveOutbox(
  db: D1Database,
  id: string,
  now: number,
  conditional = false,
): D1PreparedStatement {
  return statement(
    db,
    conditional
      ? SQL.conditional_archive_outbox.insert
      : SQL.archive_outbox.insert,
    id,
    "security-audit/unix-day-" + Math.floor(now / 86400) + "/" + id + ".json",
    now,
  );
}
export async function currentSession(
  db: D1Database,
  digest: Uint8Array,
  now: number,
): Promise<AccountSession | null> {
  const row = await primary(db)
    .prepare(SQL.current_session.read)
    .bind(digest.slice().buffer, now)
    .first<AccountSession & { last_seen_at: number }>();
  if (row && row.last_seen_at <= now - 300)
    try {
      await touchSession(db, row.session_id, now);
    } catch (error) {
      console.error("session_touch_failed", error);
    }
  return row;
}
export async function account(
  db: D1Database,
  p: string,
): Promise<AccountView | null> {
  const row = await primary(db).prepare(SQL.account.read).bind(p).first<
    Omit<
      AccountView,
      "identifiers" | "interests" | "links" | "profile_visibility"
    > & {
      interests_json: string | null;
      links_json: string | null;
      profile_visibility: string | null;
    }
  >();
  if (!row) return null;
  return {
    principal_id: row.principal_id,
    lifecycle_state: row.lifecycle_state,
    display_name: row.display_name,
    avatar_r2_key: row.avatar_r2_key,
    locale: row.locale,
    bio: row.bio,
    status_message: row.status_message,
    pronouns: row.pronouns,
    favorite_character: row.favorite_character,
    interests: JSON.parse(row.interests_json ?? "[]") as string[],
    links: JSON.parse(row.links_json ?? "[]") as string[],
    profile_visibility: row.profile_visibility ?? "members",
    identifiers: await identifiers(db, p),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
export async function updateAccount(
  db: D1Database,
  p: string,
  name: string | null,
  locale: string | null,
  details: string,
  now: number,
): Promise<AccountView | null> {
  const results = await db.batch([
    statement(db, SQL.update_account.profile, p, name, locale, now),
    statement(db, SQL.update_account.details, p, details, now),
    statement(db, SQL.update_account.principal, p, now),
  ]);
  return changed(results[0]) ? account(db, p) : null;
}
export async function scheduleSelfDeletion(
  db: D1Database,
  p: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<void> {
  const statements = [
    statement(db, SQL.schedule_self_deletion.audit, audit, now, p, correlation),
  ];
  // Lifecycle retirement precedes credential revocation so the last-key trigger admits deletion.
  statements.push(
    ...Object.values(SQL.schedule_self_deletion)
      .slice(1)
      .map((sql) => statement(db, sql, p, now)),
  );
  statements.push(archiveOutbox(db, audit, now, true));
  await db.batch(statements);
}
export async function identifiers(
  db: D1Database,
  p: string,
): Promise<IdentifierView[]> {
  const rows = await primary(db)
    .prepare(SQL.identifiers.list)
    .bind(p)
    .all<IdentifierRow>();
  return rows.results.map(identifierRow);
}
async function identifier(
  db: D1Database,
  p: string,
  id: string,
): Promise<IdentifierView | null> {
  const row = await primary(db)
    .prepare(SQL.identifier.read)
    .bind(p, id)
    .first<IdentifierRow>();
  return row ? identifierRow(row) : null;
}
export async function createContact(
  db: D1Database,
  p: string,
  id: string,
  kind: string,
  value: string,
  normalized: string,
  calling: string | null,
  national: string | null,
  isPrimary: boolean,
  audit: string,
  correlation: string,
  now: number,
): Promise<IdentifierView | null> {
  const results = await db.batch([
    statement(db, SQL.create_contact.demote, p, kind, +isPrimary, now),
    statement(
      db,
      SQL.create_contact.insert,
      id,
      p,
      kind,
      value,
      normalized,
      calling,
      national,
      +isPrimary,
      now,
    ),
    statement(db, SQL.create_contact.principal, p, id, now),
    statement(db, SQL.create_contact.audit, audit, now, p, correlation, id),
    archiveOutbox(db, audit, now, true),
  ]);
  return changed(results[1]) ? identifier(db, p, id) : null;
}
export interface ContactUpdate {
  principal_id: string;
  identifier_id: string;
  kind: string;
  value: string;
  normalized_value: string;
  calling_code: string | null;
  national_number: string | null;
  is_primary: boolean;
  now: number;
}
export async function updateContact(
  db: D1Database,
  input: ContactUpdate,
): Promise<IdentifierView> {
  const {
    principal_id: p,
    identifier_id: id,
    kind,
    value,
    normalized_value: n,
    calling_code: c,
    national_number: num,
    is_primary: promote,
    now,
  } = input;
  await db.batch([
    statement(db, SQL.update_contact.demote, p, kind, id, now, +promote),
    statement(db, SQL.update_contact.cancel_verification, id, p, now, n),
    statement(
      db,
      SQL.update_contact.update,
      id,
      p,
      value,
      n,
      c,
      num,
      +promote,
      now,
    ),
  ]);
  const item = await identifier(db, p, id);
  if (!item) throw new Error("Updated contact projection missing");
  return item;
}
export async function deleteContact(
  db: D1Database,
  p: string,
  id: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<boolean> {
  const results = await db.batch([
    statement(db, SQL.delete_contact.principal, p, id, now),
    statement(db, SQL.delete_contact.audit, audit, now, p, correlation, id),
    archiveOutbox(db, audit, now, true),
    statement(db, SQL.delete_contact.delete, p, id),
  ]);
  return changed(results[3]);
}
export async function createIdentifier(
  db: D1Database,
  p: string,
  id: string,
  value: string,
  normalized: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<IdentifierView | null> {
  const results = await db.batch([
    statement(db, SQL.create_identifier.insert, id, p, value, normalized, now),
    statement(db, SQL.create_identifier.principal, p, id, now),
    statement(db, SQL.create_identifier.audit, audit, now, p, correlation, id),
    archiveOutbox(db, audit, now, true),
  ]);
  return changed(results[0]) ? identifier(db, p, id) : null;
}
export async function updateIdentifier(
  db: D1Database,
  p: string,
  id: string,
  value: string,
  normalized: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<IdentifierView | null> {
  const results = await db.batch([
    statement(db, SQL.update_identifier.update, p, id, value, normalized, now),
    statement(db, SQL.update_identifier.principal, p, id, now),
    statement(db, SQL.update_identifier.audit, audit, now, p, correlation, id),
    archiveOutbox(db, audit, now, true),
  ]);
  return changed(results[0]) ? identifier(db, p, id) : null;
}
export async function deleteIdentifier(
  db: D1Database,
  p: string,
  id: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<boolean> {
  const results = await db.batch([
    statement(db, SQL.delete_identifier.principal, p, id, now),
    statement(db, SQL.delete_identifier.audit, audit, now, p, correlation, id),
    archiveOutbox(db, audit, now, true),
    statement(db, SQL.delete_identifier.delete, p, id),
  ]);
  return changed(results[3]);
}
export async function additionIdentity(
  db: D1Database,
  p: string,
): Promise<AdditionIdentity | null> {
  const session = primary(db);
  const row = await session
    .prepare(SQL.addition_identity.read)
    .bind(p)
    .first<Omit<AdditionIdentity, "credential_ids">>();
  if (!row) return null;
  const ids = await session
    .prepare(SQL.addition_identity.credentials)
    .bind(p)
    .all<{ credential_id: number[] }>();
  return { ...row, credential_ids: ids.results.map((x) => x.credential_id) };
}
export async function authenticators(
  db: D1Database,
  p: string,
  current: string | null,
): Promise<AuthenticatorView[]> {
  const rows = await primary(db)
    .prepare(SQL.authenticators.list)
    .bind(p, current)
    .all<AuthenticatorRow>();
  return rows.results.map(authenticatorRow);
}
export async function updateAuthenticatorLabel(
  db: D1Database,
  p: string,
  id: string,
  label: string,
  current: string | null,
): Promise<AuthenticatorView | null> {
  const result = await statement(
    db,
    SQL.update_authenticator_label.update,
    p,
    id,
    label,
  ).run();
  if (!changed(result)) return null;
  const row = await primary(db)
    .prepare(SQL.authenticator.read)
    .bind(p, id, current)
    .first<AuthenticatorRow>();
  return row ? authenticatorRow(row) : null;
}
export async function revokeAuthenticator(
  db: D1Database,
  p: string,
  id: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<"revoked" | "not_found" | "last_authenticator"> {
  try {
    const results = await db.batch([
      statement(
        db,
        SQL.revoke_authenticator.audit,
        audit,
        now,
        p,
        id,
        correlation,
      ),
      statement(db, SQL.revoke_authenticator.authenticator, p, id, now),
      statement(db, SQL.revoke_authenticator.sessions, p, id, now),
      statement(db, SQL.revoke_authenticator.refresh, p, id, now),
      archiveOutbox(db, audit, now, true),
    ]);
    return changed(results[1]) ? "revoked" : "not_found";
  } catch (error) {
    if (String(error).includes("last_authenticator"))
      return "last_authenticator";
    throw error;
  }
}
export async function sessions(
  db: D1Database,
  p: string,
  current: string,
): Promise<SessionView[]> {
  const rows = await primary(db)
    .prepare(SQL.sessions.list)
    .bind(p, current)
    .all<SessionRow>();
  return rows.results.map(sessionRow);
}
export async function revokeSession(
  db: D1Database,
  p: string,
  id: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<boolean> {
  const results = await db.batch([
    statement(db, SQL.revoke_session.audit, audit, now, p, correlation, id),
    statement(db, SQL.revoke_session.session, p, id, now),
    statement(db, SQL.revoke_session.refresh, p, id, now),
    archiveOutbox(db, audit, now, true),
  ]);
  return changed(results[1]);
}
export async function revokeAll(
  db: D1Database,
  p: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<void> {
  await db.batch([
    statement(db, SQL.revoke_all.audit, audit, now, p, correlation),
    statement(db, SQL.revoke_all.sessions, p, now),
    statement(db, SQL.revoke_all.refresh, p, now),
    archiveOutbox(db, audit, now, true),
  ]);
}
export async function recoveryCodeStatus(
  db: D1Database,
  p: string,
): Promise<RecoveryCodeStatus | null> {
  return primary(db)
    .prepare(SQL.recovery_code_status.read)
    .bind(p)
    .first<RecoveryCodeStatus>();
}
export async function rotateRecoveryCodes(
  db: D1Database,
  p: string,
  set: string,
  codes: NewRecoveryCode[],
  audit: string,
  correlation: string,
  now: number,
): Promise<void> {
  if (codes.length < 8 || codes.length > 16)
    throw new Error("Recovery-code rotation requires 8 to 16 codes");
  await db.batch([
    statement(db, SQL.rotate_recovery_codes.invalidate, p, now),
    statement(db, SQL.rotate_recovery_codes.insert_set, set, p, now),
    ...codes.map((code) =>
      statement(
        db,
        SQL.rotate_recovery_codes.insert_code,
        code.recovery_code_id,
        set,
        code.public_id,
        code.secret_digest,
        now,
      ),
    ),
    statement(db, SQL.rotate_recovery_codes.audit, audit, now, p, correlation),
    archiveOutbox(db, audit, now),
  ]);
}
export type PasswordChangeProof =
  | { kind: "current_password"; hash: string; version: number }
  | { kind: "recent_passkey" };
export interface PasswordChange {
  session: AccountSession;
  initiating_digest: Uint8Array;
  proof: PasswordChangeProof;
  new_hash: string;
  replacement_session_id: string;
  replacement_digest: Uint8Array;
  audit_id: string;
  correlation_id: string;
  now: number;
}
export async function changePassword(
  db: D1Database,
  change: PasswordChange,
): Promise<void> {
  const { session, now, proof } = change,
    p = session.principal_id,
    source = session.session_id;
  const method = proof.kind === "current_password" ? "password" : "passkey",
    authenticator = method === "passkey" ? session.authenticator_id : null,
    authenticated = method === "passkey" ? session.authenticated_at : now;
  const statements = [
    statement(
      db,
      SQL.change_password.insert_session,
      change.replacement_session_id,
      change.replacement_digest,
      source,
      change.initiating_digest,
      authenticator,
      method,
      JSON.stringify([method]),
      "urn:moesegfault:acr:" +
        (method === "passkey" ? "passkey-uv" : "password"),
      authenticated,
      now,
      p,
      now + 43200,
      now + 2592000,
      now - 300,
    ),
    // A failed conditional insert must roll back the whole authority replacement.
    statement(
      db,
      SQL.change_password.guard_session,
      change.replacement_session_id,
      change.replacement_digest,
      p,
      source,
    ),
    statement(
      db,
      SQL.change_password.insert_method,
      change.replacement_session_id,
      method,
      authenticated,
    ),
  ];
  if (proof.kind === "current_password") {
    if (!Number.isSafeInteger(proof.version + 1))
      throw new Error("Password version overflow");
    statements.push(
      statement(
        db,
        SQL.change_password.update_credential,
        p,
        change.new_hash,
        proof.version + 1,
        now,
        proof.hash,
        proof.version,
      ),
      statement(
        db,
        SQL.change_password.guard_credential,
        p,
        change.new_hash,
        proof.version + 1,
      ),
    );
  } else
    statements.push(
      statement(
        db,
        SQL.change_password.insert_credential,
        p,
        change.new_hash,
        now,
      ),
    );
  statements.push(
    ...[
      SQL.change_password.revoke_codes,
      SQL.change_password.deny_authorizations,
      SQL.change_password.revoke_refresh,
      SQL.change_password.cancel_webauthn,
      SQL.change_password.cancel_bindings,
    ].map((sql) => statement(db, sql, p, now)),
  );
  statements.push(
    statement(
      db,
      SQL.change_password.revoke_sessions,
      p,
      now,
      change.replacement_session_id,
    ),
    statement(
      db,
      SQL.change_password.audit,
      change.audit_id,
      now,
      p,
      change.correlation_id,
      change.replacement_session_id,
    ),
    archiveOutbox(db, change.audit_id, now),
  );
  await db.batch(statements);
}
export async function commitStepUp(
  db: D1Database,
  t: WebauthnTransactionRow,
  source: string,
  digest: Uint8Array,
  credential: CredentialRow,
  counter: number,
  replacement: string,
  replacementDigest: Uint8Array,
  audit: string,
  correlation: string,
  now: number,
): Promise<void> {
  const p = t.principal_id;
  if (!p || t.kind !== "step_up" || credential.principal_id !== p)
    throw new Error("Invalid step-up principal or transaction");
  await db.batch([
    statement(
      db,
      SQL.commit_step_up.consume,
      t.transaction_id,
      digest,
      replacement,
      now,
    ),
    statement(
      db,
      SQL.commit_step_up.authenticator,
      credential.authenticator_id,
      counter,
      now,
      p,
    ),
    statement(
      db,
      SQL.commit_step_up.insert_session,
      replacement,
      replacementDigest,
      t.transaction_id,
      p,
      source,
      credential.authenticator_id,
      now,
      now + 43200,
      now + 2592000,
    ),
    statement(
      db,
      SQL.commit_step_up.guard_session,
      t.transaction_id,
      replacement,
      replacementDigest,
      p,
      credential.authenticator_id,
      now,
      source,
    ),
    statement(
      db,
      SQL.commit_step_up.replace_source,
      source,
      p,
      now,
      replacement,
    ),
    statement(
      db,
      SQL.commit_step_up.guard_source,
      t.transaction_id,
      source,
      p,
      now,
    ),
    statement(db, SQL.commit_step_up.revoke_refresh, p, source, now),
    statement(
      db,
      SQL.commit_step_up.audit,
      audit,
      now,
      p,
      credential.authenticator_id,
      correlation,
      t.policy_revision,
      source,
      replacement,
    ),
    archiveOutbox(db, audit, now),
  ]);
}
export async function commitStepUpFailure(
  db: D1Database,
  t: WebauthnTransactionRow,
  digest: Uint8Array,
  audit: string,
  correlation: string,
  now: number,
): Promise<void> {
  if (!t.principal_id || t.kind !== "step_up")
    throw new Error("Invalid step-up transaction");
  await db.batch([
    statement(
      db,
      SQL.commit_step_up_failure.consume,
      t.transaction_id,
      digest,
      now,
    ),
    statement(
      db,
      SQL.commit_step_up_failure.audit,
      audit,
      now,
      t.principal_id,
      correlation,
      t.transaction_id,
    ),
    archiveOutbox(db, audit, now),
  ]);
}
export interface AdditionCredential {
  id: Uint8Array;
  public_key_cose: Uint8Array;
  counter: number;
  aaguid: Uint8Array;
  transports: string[];
}
export async function commitAddition(
  db: D1Database,
  t: WebauthnTransactionRow,
  digest: Uint8Array,
  id: string,
  credential: AdditionCredential,
  label: string,
  audit: string,
  correlation: string,
  now: number,
): Promise<void> {
  if (!t.principal_id) throw new Error("Addition transaction has no principal");
  await db.batch([
    statement(
      db,
      SQL.commit_addition.consume,
      t.transaction_id,
      digest,
      id,
      now,
    ),
    statement(
      db,
      SQL.commit_addition.authenticator,
      id,
      t.principal_id,
      t.transaction_id,
      credential.id,
      credential.public_key_cose,
      credential.counter,
      credential.aaguid,
      JSON.stringify(credential.transports),
      0,
      0,
      label,
      now,
    ),
    statement(
      db,
      SQL.commit_addition.audit,
      audit,
      now,
      t.principal_id,
      id,
      correlation,
      t.policy_revision,
    ),
    archiveOutbox(db, audit, now),
  ]);
}
export async function commitAdditionFailure(
  db: D1Database,
  t: WebauthnTransactionRow,
  digest: Uint8Array,
  audit: string,
  correlation: string,
  now: number,
): Promise<void> {
  if (!t.principal_id) throw new Error("Addition transaction has no principal");
  await db.batch([
    statement(
      db,
      SQL.commit_addition_failure.consume,
      t.transaction_id,
      digest,
      now,
    ),
    statement(
      db,
      SQL.commit_addition_failure.audit,
      audit,
      now,
      t.principal_id,
      correlation,
      t.transaction_id,
    ),
    archiveOutbox(db, audit, now),
  ]);
}
