import { WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { correlationId, escapeHtml, json, platformPage, problem, providerError, secure } from "@moesegfault/service-platform";
import { messageSchema, type NotificationsEnv } from "./message";
import { deliver, drain, enqueue, IdempotencyConflict, InvalidExpiry } from "./outbox";

type AppEnv = { Bindings: NotificationsEnv };
const api = new Hono<AppEnv>();
api.use("/v1/messages", bodyLimit({ maxSize: 32768, onError: () => problem(413, "message_too_large") }));

api.post("/v1/messages", async (context) => {
  const request = context.req.raw;
  const correlation = correlationId(request);
  const key = request.headers.get("Idempotency-Key");
  if (!key || !/^[\x21-\x7e]{1,128}$/.test(key)) return problem(400, "invalid_idempotency_key");
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return problem(415, "unsupported_media_type");
  }
  const body = await request.text();
  if (new TextEncoder().encode(body).length > 32768) return problem(413, "message_too_large");
  let input: unknown;
  try { input = JSON.parse(body); } catch { return problem(400, "invalid_json"); }
  const parsed = messageSchema.safeParse(input);
  if (!parsed.success) return problem(422, "invalid_message", "The message does not match the notification contract.");
  try {
    const row = await enqueue(context.env, parsed.data, key, correlation);
    context.executionCtx.waitUntil(deliver(context.env, row.message_id));
    const response = json({ message_id: row.message_id, state: row.state === "sending" ? "queued" : row.state }, 202);
    response.headers.set("x-moesegfault-correlation-id", correlation);
    return response;
  } catch (error: unknown) {
    if (error instanceof IdempotencyConflict) return problem(409, "idempotency_conflict");
    if (error instanceof InvalidExpiry) return problem(422, "invalid_expiry", "Expiry must be in the next seven days.");
    console.error(JSON.stringify({ event: "notification_enqueue_failed", correlation_id: correlation, ...providerError(error) }));
    return problem(503, "notification_unavailable", "The notification was not accepted. Retry with the same idempotency key.");
  }
});

api.get("/v1/messages/:id", async (context) => {
  const row = await context.env.DB.prepare(`SELECT message_id,state,attempt_count,last_error_code,provider_message_id
    FROM notification_messages WHERE message_id=?`).bind(context.req.param("id")).first();
  return row ? json(row) : problem(404, "message_not_found");
});
api.notFound(() => problem(404, "not_found"));
api.onError((error) => {
  console.error(JSON.stringify({ event: "notification_api_error", ...providerError(error) }));
  return problem(503, "notification_unavailable");
});

export class NotificationsApi extends WorkerEntrypoint<NotificationsEnv> {
  async fetch(request: Request): Promise<Response> {
    return secure(await api.fetch(request, this.env, this.ctx));
  }
}

export async function publicFetch(request: Request, env: NotificationsEnv): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method !== "GET" && request.method !== "HEAD") return secure(problem(404, "not_found"));
  if (path === "/healthz") {
    try {
      await env.DB.prepare("SELECT 1 FROM notification_messages LIMIT 1").all();
      return secure(json({ service: "notifications", status: "ok", environment: env.ENVIRONMENT }));
    } catch (error: unknown) {
      console.error(JSON.stringify({ event: "notification_health_failed", ...providerError(error) }));
      return secure(problem(503, "database_unavailable"));
    }
  }
  if (path !== "/") return secure(problem(404, "not_found"));
  return secure(new Response(landing.replace("{{ACCOUNT_ORIGIN}}", () => escapeHtml(env.ACCOUNT_ORIGIN)), { headers: { "content-type": "text/html; charset=utf-8" } }));
}

const landing = platformPage({
  title: "Notifications", locale: "en", service: "notifications",
  content: `<h1>Stay in the loop.</h1><a class="link" href="{{ACCOUNT_ORIGIN}}">Your account ↗</a>`,
});

export default {
  fetch: publicFetch,
  async scheduled(_event: ScheduledController, env: NotificationsEnv, context: ExecutionContext): Promise<void> {
    context.waitUntil(drain(env).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "notification_drain_failed", ...providerError(error) }));
      throw error;
    }));
  },
} satisfies ExportedHandler<NotificationsEnv>;
