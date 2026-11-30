import type { Env } from './types';

function transportError(error: unknown): Error {
  const classes: Record<string, string> = { TypeError: 'type_error', RangeError: 'range_error', AbortError: 'abort_error', TimeoutError: 'timeout_error', Error: 'error' };
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : '';
  const reason = message.startsWith('Invalid redirect value') ? 'invalid_redirect_mode'
    : message.includes('Network connection lost') ? 'connection_lost'
    : message.includes('The script will never generate a response') ? 'receiver_no_response' : 'unclassified';
  return new Error(`notification_transport_unavailable binding=NOTIFICATIONS operation=fetch class=${classes[name] ?? 'unknown_js_error'} reason=${reason}`);
}

export async function sendVerification(env: Env, outboxId: string, recipient: string, code: string, expiresAt: number, correlation: string): Promise<void> {
  let response: Response;
  try {
    response = await env.NOTIFICATIONS.fetch('https://notifications.internal/v1/messages', {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', 'idempotency-key': outboxId, 'x-moesegfault-correlation-id': correlation },
      body: JSON.stringify({ service: 'identity', sender: 'identity', to: recipient, template: 'verification', code, expires_at: expiresAt, locale: 'zh-CN' }),
    });
  } catch (error) { throw transportError(error); }
  if (response.status !== 202) throw new Error(`notification_handoff_http_${response.status}`);
  let accepted: { message_id?: unknown; state?: unknown };
  try { accepted = await response.json(); } catch { throw new Error('notification_handoff_invalid_response'); }
  if (typeof accepted?.message_id !== 'string' || !accepted.message_id || (accepted.state !== 'queued' && accepted.state !== 'sent')) throw new Error('notification_handoff_not_accepted');
}
