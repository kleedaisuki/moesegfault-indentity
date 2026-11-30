import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const root = resolve(import.meta.dirname, "../../..");
const bundle = resolve(root, process.env.IDENTITY_WORKER_BUNDLE ?? "dist/identity/index.js");
const artifacts = dirname(bundle);

test("scheduled archive preserves legacy bytes, retries and immutable keys", async () => {
  const temporary = join(root, ".temp");
  mkdirSync(temporary, { recursive: true });
  const state = mkdtempSync(join(temporary, "audit-archive-"));
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: artifacts,
    compatibilityDate: "2026-09-15",
    persist: state,
    d1Databases: { DB: "archive-fixture" },
    r2Buckets: { AUDIT_ARCHIVE: "archive-fixture" },
    modules: [
      {
        type: "ESModule",
        path: join(artifacts, "test-scheduled.mjs"),
        contents: `import identity from ${JSON.stringify(`./${basename(bundle)}`)};
          export default { async fetch(request, env, ctx) {
            await identity.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *' }, env, ctx);
            return new Response(null, {status: 204});
          } };`,
      },
      { type: "ESModule", path: bundle },
      ...readdirSync(artifacts).filter(file => file.endsWith(".wasm"))
        .map(file => ({ type: "CompiledWasm" as const, path: join(artifacts, file) })),
    ],
  }));
  try {
    const db = await mf.getD1Database("DB");
    const bucket = await mf.getR2Bucket("AUDIT_ARCHIVE");
    const schemas = readdirSync(join(root, "migrations")).filter(file => /^\d{4}.*\.sql$/.test(file))
      .sort().map(file => readFileSync(join(root, "migrations", file), "utf8"));
    // D1 exec accepts one statement per line; joining also preserves trigger bodies.
    for (const sql of schemas) {
      await db.exec(sql.split("\n").map(line => line.replace(/--.*$/, "").trim()).filter(Boolean).join(" "));
    }

    const now = Math.floor(Date.now() / 1000) - 1;
    const correlation = "01abc234-0000-7000-8000-000000000002";
    async function enqueue(id: string, reason: string | null): Promise<{ key: string; body: string }> {
      const key = `security-audit/unix-day-${Math.floor(now / 86400)}/${id}.json`;
      await db.batch([
        db.prepare(`INSERT INTO security_audit_events
          (audit_event_id,event_name,occurred_at,observed_at,outcome,reason_code,correlation_id,policy_revision)
          VALUES (?1,'identity.fixture',?2,?2,'success',?3,?4,1)`).bind(id, now, reason, correlation),
        db.prepare("INSERT INTO audit_archive_outbox(audit_event_id,r2_object_key,next_attempt_at) VALUES (?1,?2,?3)")
          .bind(id, key, now),
      ]);
      const body = `{"audit_event_id":${JSON.stringify(id)},"r2_object_key":${JSON.stringify(key)},"event_name":"identity.fixture","occurred_at":${now},"outcome":"success","reason_code":${JSON.stringify(reason)},"correlation_id":${JSON.stringify(correlation)},"policy_revision":1}`;
      return { key, body };
    }

    const fresh = await enqueue("01abc234-0000-7000-8000-000000000011", null);
    const interrupted = await enqueue("01abc234-0000-7000-8000-000000000012", "归档");
    const collision = await enqueue("01abc234-0000-7000-8000-000000000013", null);
    await bucket.put(interrupted.key, interrupted.body);
    await bucket.put(collision.key, "different contents");

    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await mf.dispatchFetch("https://archive.example.test/")).status, 204);
    }
    const object = await bucket.get(fresh.key);
    assert.equal(await object?.text(), fresh.body);
    assert.equal(Buffer.from(object?.checksums.sha256 ?? []).toString("hex"),
      createHash("sha256").update(fresh.body).digest("hex"));
    assert.equal(await (await bucket.get(interrupted.key))?.text(), interrupted.body);
    assert.equal(await (await bucket.get(collision.key))?.text(), "different contents");
    const { results } = await db.prepare("SELECT state,attempt_count FROM audit_archive_outbox ORDER BY audit_event_id").all();
    assert.deepEqual(results, [
      { state: "delivered", attempt_count: 1 },
      { state: "delivered", attempt_count: 1 },
      { state: "pending", attempt_count: 0 },
    ]);
  } finally {
    await mf.dispose();
  }
});
