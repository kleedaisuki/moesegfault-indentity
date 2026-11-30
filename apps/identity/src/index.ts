import type { Context, Env } from './types';
import { now, problem, uuid } from './core';
import { allowedOrigin } from './guard';
import * as api from './api';
import * as account from './account';
import * as bindings from './bindings';
import * as device from './device';
import * as deviceRepository from './device-repository';
import * as idempotency from './idempotency';
import * as oauth from './oauth';
import * as password from './password';
import * as registrationEmail from './registration-email';
import { drainEmailVerificationOutbox } from './account-email';
import { drainAuditArchive } from './audit-archive';
type Handler = (context: Context) => Promise<Response>;
type Caller = 'browser' | 'session';
type ReplayPolicy = 'replayable' | 'secret_result';
type Route = {
    method: string;
    pattern: string;
    handler: Handler;
    operation?: string;
    caller?: Caller;
    replayPolicy?: ReplayPolicy;
};
const route = (method: string, pattern: string, handler: Handler): Route => ({ method, pattern, handler });
const command = (method: string, pattern: string, handler: Handler, operation: string, caller: Caller = 'session', replayPolicy: ReplayPolicy = 'replayable'): Route => ({ method, pattern, handler, operation, caller, replayPolicy });
const routes: readonly Route[] = [
    route('GET', '/healthz', api.health),
    route('GET', '/.well-known/openid-configuration', oauth.discovery),
    route('GET', '/.well-known/jwks.json', oauth.jwks),
    route('GET', '/v1/meta/capabilities', api.capabilities),
    route('GET', '/v1/browser-context', api.browserContext),
    route('GET', '/v1/registration-policy', api.registrationPolicy),
    command('POST', '/v1/registration-email-transactions', registrationEmail.start, 'createRegistrationEmail', 'browser'),
    command('POST', '/v1/registration-email-transactions/:id/completion', registrationEmail.complete, 'completeRegistrationEmail', 'browser', 'secret_result'),
    command('POST', '/v1/registration-transactions', api.startRegistration, 'createAccountRegistrationTransaction', 'browser', 'secret_result'),
    command('POST', '/v1/password/registrations', password.register, 'registerWithPassword', 'browser', 'secret_result'),
    command('POST', '/v1/registration-transactions/:id/completion', api.finishRegistration, 'completeRegistrationTransaction', 'browser', 'secret_result'),
    command('POST', '/v1/authentication-transactions', api.startAuthentication, 'createAuthenticationTransaction', 'browser', 'secret_result'),
    command('POST', '/v1/password/authentications', password.authenticate, 'authenticateWithPassword', 'browser', 'secret_result'),
    command('POST', '/v1/authentication-transactions/:id/completion', api.finishAuthentication, 'completeAuthenticationTransaction', 'browser', 'secret_result'),
    route('GET', '/v1/principals/self', account.getSelf),
    route('GET', '/v1/me', account.getSelf),
    command('PATCH', '/v1/principals/self', account.updateSelf, 'updateSelf'),
    command('PATCH', '/v1/me', account.updateSelf, 'updateSelf'),
    route('GET', '/v1/me/contacts', account.listContacts),
    command('POST', '/v1/me/contacts', account.createContact, 'createMyContact'),
    command('DELETE', '/v1/me/contacts/:contact_id', account.deleteContact, 'deleteMyContact'),
    command('PATCH', '/v1/me/contacts/:contact_id', account.updateContact, 'updateMyContact'),
    route('GET', '/v1/me/security', account.securityPosture),
    route('GET', '/v1/me/preferences', account.getPreferences),
    command('PATCH', '/v1/me/preferences', account.updatePreferences, 'updateMyPreferences'),
    route('POST', '/v1/me/avatar', account.uploadAvatar),
    route('DELETE', '/v1/me/avatar', account.deleteAvatar),
    command('POST', '/v1/me/contacts/:contact_id/verification-transactions', account.startContactVerification, 'createContactVerification'),
    command('POST', '/v1/me/contacts/:contact_id/verification-transactions/:transaction_id/completion', account.completeContactVerification, 'completeContactVerification'),
    route('GET', '/v1/me/authorizations', account.listAuthorizations),
    route('DELETE', '/v1/me/authorizations/:authorization_id', account.revokeAuthorization),
    command('PUT', '/v1/me/password', account.putPassword, 'setMyPassword', 'session', 'secret_result'),
    route('DELETE', '/v1/me/password', account.deletePassword),
    command('DELETE', '/v1/principals/self', account.scheduleSelfDeletion, 'scheduleSelfDeletion'),
    route('GET', '/v1/principals/self/identifiers', account.listIdentifiers),
    command('POST', '/v1/principals/self/identifiers', account.createIdentifier, 'createSelfIdentifier'),
    command('PATCH', '/v1/principals/self/identifiers/:identifier_id', account.updateIdentifier, 'updateSelfIdentifier'),
    command('DELETE', '/v1/principals/self/identifiers/:identifier_id', account.deleteIdentifier, 'deleteSelfIdentifier'),
    route('GET', '/v1/principals/self/authenticators', account.listAuthenticators),
    command('POST', '/v1/principals/self/authenticators/registration-transactions', account.startAuthenticatorRegistration, 'createAuthenticatorRegistrationTransaction', 'session', 'secret_result'),
    command('PATCH', '/v1/principals/self/authenticators/:authenticator_id', account.updateAuthenticator, 'updateSelfAuthenticator'),
    command('DELETE', '/v1/principals/self/authenticators/:authenticator_id', account.revokeAuthenticator, 'revokeSelfAuthenticator'),
    route('GET', '/v1/principals/self/sessions', account.listSessions),
    command('DELETE', '/v1/principals/self/sessions', account.revokeAllSessions, 'revokeAllSelfSessions'),
    command('DELETE', '/v1/principals/self/sessions/:session_id', account.revokeSession, 'revokeSelfSession'),
    route('GET', '/v1/principals/self/recovery-codes', account.recoveryCodeStatus),
    command('POST', '/v1/principals/self/recovery-codes/rotations', account.rotateRecoveryCodes, 'rotateSelfRecoveryCodes', 'session', 'secret_result'),
    route('GET', '/v1/binding-providers', bindings.listProviders),
    route('GET', '/v1/principals/self/bindings', bindings.listSelf),
    command('DELETE', '/v1/principals/self/bindings/:binding_id', bindings.revokeSelf, 'revokeSelfBinding'),
    route('POST', '/v1/binding-transactions', bindings.createTransaction),
    route('GET', '/v1/binding-transactions/callback', bindings.callback),
    command('POST', '/v1/recovery-transactions', api.startRecovery, 'createRecoveryTransaction', 'browser', 'secret_result'),
    command('POST', '/v1/recovery-transactions/:id/completion', api.finishRecovery, 'completeRecoveryTransaction', 'browser', 'secret_result'),
    route('POST', '/v1/oauth/device-authorizations', device.start),
    route('POST', '/v1/oauth/device-authorizations/lookup', device.lookup),
    route('POST', '/v1/oauth/device-authorizations/decision', device.decide),
    route('POST', '/v1/oauth/tokens', oauth.token),
    route('GET', '/v1/oauth/authorizations', oauth.authorize),
    route('GET', '/v1/oauth/authorization-transactions/:id/resume', oauth.resume),
    route('POST', '/v1/oauth/revocations', oauth.revoke),
    route('GET', '/v1/oidc/user-claims', oauth.userinfo),
    route('GET', '/v1/oidc/logout-requests', oauth.logoutGet),
    route('POST', '/v1/oidc/logout-requests', oauth.logoutPost),
];
function matchPath(pattern: string, path: string): Record<string, string> | null {
    const expected = pattern.split('/');
    const actual = path.split('/');
    if (expected.length !== actual.length)
        return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < expected.length; i++) {
        const segment = expected[i]!;
        const value = actual[i]!;
        if (!segment.startsWith(':')) {
            if (segment !== value)
                return null;
            continue;
        }
        if (!value)
            return null;
        // worker-rs route parameters retain their original URL encoding.
        params[segment.slice(1)] = value;
    }
    return params;
}
async function dispatch(request: Request, env: Env, correlationId: string): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === 'OPTIONS')
        return api.preflight({ request, env, params: {}, correlationId });
    for (const candidate of routes) {
        if (request.method !== candidate.method)
            continue;
        const params = matchPath(candidate.pattern, path);
        if (params === null)
            continue;
        const context: Context = { request, env, params, correlationId };
        if (!candidate.operation)
            return candidate.handler(context);
        return idempotency.run(context, candidate.operation, candidate.caller!, candidate.replayPolicy!, candidate.handler);
    }
    const knownPath = routes.some(candidate => matchPath(candidate.pattern, path) !== null);
    return new Response(new TextEncoder().encode(knownPath ? 'Method Not Allowed' : 'Not Found'), {
        status: knownPath ? 405 : 404,
    });
}
export function varyWithOrigin(existing: string | null): string {
    const fields = (existing ?? '').split(',').map(value => value.trim()).filter(Boolean);
    if (!fields.some(value => value === '*' || value.toLowerCase() === 'origin'))
        fields.push('Origin');
    return fields.join(', ');
}
async function fetch(request: Request, env: Env): Promise<Response> {
    const correlationId = uuid();
    let response: Response;
    try {
        response = await dispatch(request, env, correlationId);
    }
    catch (error) {
        console.error(JSON.stringify({ event: 'identity_route_failed', correlation_id: correlationId,
            method: request.method, path: new URL(request.url).pathname, error: String(error) }));
        response = problem(500, 'internal_error', 'Internal server error', correlationId);
    }
    const origin = allowedOrigin(env, request.headers.get('origin'));
    if (!origin)
        return response;
    const headers = new Headers(response.headers);
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-credentials', 'true');
    headers.set('access-control-expose-headers', 'x-moesegfault-correlation-id');
    headers.set('vary', varyWithOrigin(headers.get('vary')));
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
async function scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const drains: readonly [
        string,
        () => Promise<unknown>
    ][] = [
        ['email_verification_outbox_drain_failed', () => drainEmailVerificationOutbox(env, 25)],
        ['audit_archive_drain_failed', () => drainAuditArchive(env, 50)],
        ['device_authorization_expiry_purge_failed', () => deviceRepository.purgeExpired(env.DB, now(), 500)],
        ['idempotency_expiry_purge_failed', () => idempotency.purgeExpired(env.DB, now(), 500)],
        ['password_attempt_expiry_purge_failed', () => password.purgeExpiredAttempts(env.DB, now(), 500)],
    ];
    for (const [event, drain] of drains) {
        try {
            await drain();
        }
        catch (error) {
            console.error(JSON.stringify({ event, error: String(error) }));
        }
    }
}
export default { fetch, scheduled } satisfies ExportedHandler<Env>;
