interface ArchiveEvent {
  audit_event_id: string;
  r2_object_key: string;
  event_name: string;
  occurred_at: number;
  outcome: string;
  reason_code: string | null;
  correlation_id: string;
  policy_revision: number;
}

interface AuditArchiveBindings {
  DB: D1Database;
  AUDIT_ARCHIVE: R2Bucket;
}

const pending = `
  SELECT o.audit_event_id, o.r2_object_key, e.event_name, e.occurred_at,
         e.outcome, e.reason_code, e.correlation_id, e.policy_revision
    FROM audit_archive_outbox o
    JOIN security_audit_events e ON e.audit_event_id = o.audit_event_id
   WHERE o.state = 'pending' AND o.next_attempt_at <= ?1
   ORDER BY o.audit_event_id
   LIMIT ?2
`;

const deliver = `
  UPDATE audit_archive_outbox
     SET state = 'delivered', delivered_at = ?2, attempt_count = attempt_count + 1
   WHERE audit_event_id = ?1 AND state = 'pending'
`;

function archiveBytes(event: ArchiveEvent): Uint8Array {
  // Existing R2 objects contain the Rust struct's exact property order.
  return new TextEncoder().encode(JSON.stringify({
    audit_event_id: event.audit_event_id,
    r2_object_key: event.r2_object_key,
    event_name: event.event_name,
    occurred_at: event.occurred_at,
    outcome: event.outcome,
    reason_code: event.reason_code,
    correlation_id: event.correlation_id,
    policy_revision: event.policy_revision,
  }));
}

async function persist(bucket: R2Bucket, key: string, body: Uint8Array): Promise<void> {
  let existing = await bucket.get(key);
  if (existing === null) {
    const object = await bucket.put(key, body, {
      onlyIf: { etagDoesNotMatch: "*" },
      sha256: await crypto.subtle.digest("SHA-256", body),
    });
    if (object !== null) return;
    existing = await bucket.get(key);
  }

  if (existing === null) throw new Error("R2 audit object disappeared after conditional write");
  const saved = new Uint8Array(await existing.arrayBuffer());
  if (saved.length !== body.length || !saved.every((byte, i) => byte === body[i])) {
    throw new Error("immutable R2 audit key collision");
  }
}

export async function drainAuditArchive(env: AuditArchiveBindings, limit: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare(pending).bind(now, Math.min(limit, 100)).all<ArchiveEvent>();
  const markDelivered = env.DB.prepare(deliver);
  for (const event of results) {
    await persist(env.AUDIT_ARCHIVE, event.r2_object_key, archiveBytes(event));
    await markDelivered.bind(event.audit_event_id, now).run();
  }
}
