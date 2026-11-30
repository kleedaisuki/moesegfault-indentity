# TypeScript Identity Worker migration

Date: 2026-11-30.

## Ownership and external contracts

The replacement runs in the existing Cloudflare Workers execution model. Its
entry point is `apps/identity/src/index.ts`. The archived Rust implementation is
under `legacy/crates`; it remains the behavioral reference, not a runtime
dependency. Notifications and Decisions were already TypeScript services.

The replacement retains the existing D1 schema, migrations, session cookies,
HTTP field names and protocol-specific responses. OAuth/OIDC errors remain
distinct from account RFC 9457 problems. No language-migration-specific database
migration is required. D1 batches and their conditional guard statements retain
their atomic-consumption responsibilities.

The entry point owns routing, idempotency operation metadata, the outer error
boundary, credentialed CORS and scheduled orchestration. Resource modules own
their handlers; narrow repository modules own persistence transitions. A
request-local `Context` carries the request, bindings, path parameters and
correlation ID. No process-global mutable authorization state is introduced.

## Cryptographic compatibility decisions

- Use native WebCrypto for HMAC, SHA-256, RSA signing and verification. Cloudflare
  documents native WebCrypto as substantially faster than pure JavaScript.
- Retain Argon2id and existing PHC password hashes. Workers does not implement
  the Node.js Argon2 API; substituting PBKDF2 would break password compatibility
  and is not part of this rewrite.
- Retain XChaCha20-Poly1305 envelopes, nonce lengths, additional authenticated
  data and key revisions for existing ceremony and provider state. The
  `@noble/ciphers` implementation supplies this algorithm, absent from native
  WebCrypto.
- The WebAuthn adapter uses SimpleWebAuthn verification with explicit conversion
  of the existing snake-case HTTP fields and Rust-serialized ceremony state.
  Existing COSE keys remain unchanged. The archived verifier accepts ES256 and
  EdDSA even though the HTTP registration projection advertises ES256 only;
  preserve that verifier behavior rather than introducing an incidental policy
  change.

Primary references:
[Workers WebCrypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/),
[Workers Node.js crypto limitations](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/),
[SimpleWebAuthn server](https://simplewebauthn.dev/docs/packages/server/),
[D1 batch and primary sessions](https://developers.cloudflare.com/d1/worker-api/d1-database/).

## Integration evidence

Initial static SQL comparison normalized whitespace and compared complete SQL
string literals against the archived Rust source. Device repository (13 SQL
literals), OAuth repository (35) and account repository (90) reproduce every
long SQL literal unchanged. Binding repository (23) uses three composed SELECTs
with manually checked equivalent projections and predicates; the remaining SQL
matches. This check caught an initial session-touch idle-window mismatch, fixed
to the existing 43,200 seconds with idle and absolute expiry predicates.

This is source-level evidence, not runtime parity. The independent HTTP parity
harness under `apps/identity/test` compares real legacy and TypeScript Workers
against isolated, identical D1 fixtures. Its runtime results, password cost and
staging acceptance must be recorded separately when executed.

### Email verification envelopes and delivery

`email-verification.ts` retains the contact-verification HMAC domain separators,
UTF-8 field encoding and unsigned 64-bit big-endian byte-length prefixes. Outbox
plaintext retains the Rust field order (`recipient`, then `code`), 24-byte nonce,
32-byte decoded key, tag-at-tail XChaCha20-Poly1305 envelope, and the exact
outbox/transaction/key/template additional-authenticated-data string. Pending
legacy outbox entries therefore require neither rewriting nor key rotation.

`account-email.ts` copies the conditional contact state transitions, unconditional
consumption claim and duplicate-consumption rollback guard into D1 batches.
All 28 distinct legacy SQL literals in verification and delivery match the
TypeScript implementation after whitespace normalization and equivalent template
interpolation normalization. Contact edits still invalidate the destination
digest, and the tenth incorrect code locks the transaction. Contact and registration email queues share the same
lease/retry engine with fixed internal table names: 60-second leases, at most ten
attempts, bounded exponential delay, and plaintext removal after delivery or
retirement. Delivery retries preserve the stable outbox idempotency key and
absolute expiry passed through the private Notifications binding. Diagnostic
transport errors classify actionable runtime failures without echoing arbitrary
recipient/code-bearing exception messages.

An independent fixture used handwritten HChaCha20 plus Python `cryptography`'s
OpenSSL-backed ChaCha20Poly1305 to produce the legacy envelope layout. The
TypeScript implementation decrypted it, matched both domain-separated Python
HMAC fixtures, rejected a changed outbox AAD, and round-tripped newly sealed
payloads. Additional probes exercised 1,000 eight-digit codes, Unicode local-part
masking and policy bounds. These checks establish byte compatibility; they are
not a claim that email provider delivery or every D1 workflow was exercised.
Temporary reproductions live below `.temp/email-port/`; the durable compatibility
contract is described here and in the actual implementation. The algorithm and
AEAD API are documented by [noble-ciphers upstream](https://github.com/paulmillr/noble-ciphers).

The existing full contact journey also passed against the real TypeScript Worker
and isolated local D1 using
`IDENTITY_WORKER_ENTRY=$PWD/apps/identity/src/index.ts node scripts/tests/contact-verification.mjs`.
It exercised create/list, start and exact idempotent replay, cooldown rejection,
wrong then correct code, completion replay, consumed-code rejection under a new
key, verified primary-contact promotion and removal. The database retained
exactly one verification consumption. The local Notifications binding was not
available; this run exercised durable retry rather than successful email handoff.

### External provider bindings

`bindings.ts` retains deployment-owned provider discovery/endpoint allowlists and
checks their complete projection against the enabled D1 registry before starting
or completing a transaction. Only recent user-verified Passkey sessions may bind
or unbind an external identity; the callback rechecks the originating session in
the atomic binding INSERT, not merely before the provider round trip. Metadata
and JWKS are fetched before exchanging the one-time authorization code.

Protected binding state retains the JSON field order `provider_state`,
`pkce_verifier`, `oidc_nonce`, a 24-byte nonce, key revision 1, and AAD
`moesegfault.identity.binding-transaction.v1:{revision}:{transaction_id}`.
Idempotent POST replay reconstructs the same authorization URL from this encrypted
material; neither the state nor verifier is copied into the idempotency record.

A local SQLite journey applied every root migration and exercised the actual
TypeScript handlers against a D1-shaped adapter with atomic batches. It verified
registry-backed provider listing, recent-Passkey authorization, transaction create
and exact replay, independent decryption of the stored XChaCha envelope, provider
denial redirect, atomic failure consumption plus audit/outbox creation, and second
callback rejection. Lightweight handler probes also covered unauthenticated read,
Origin rejection, missing step-up, invalid provider registry and malformed callback
state. These checks do not claim a live provider token exchange; that requires a
registered provider and usable authorization code.

### Recovery authority replacement

`repository-recovery.ts` retains all six recovery repository operations, including
primary-first code/transaction reads and the single atomic replacement batch.
All 22 distinct SQL literals match the archived implementation after whitespace
normalization. Recovery revokes old authenticators, removes the old password
verifier, disables rather than deletes referenced federated bindings, revokes old
sessions and OAuth token families, invalidates old recovery sets, and inserts the
replacement Passkey/session/code set with one audit/archive record.

An actual `commitRecovery` execution was bundled with esbuild and run against a
D1-shaped adapter over Node's `node:sqlite`, with every root migration applied,
foreign keys enabled, the existing `scripts/tests/recovery-authority.mjs` seed,
and SQLite `unixepoch()` fixed to the fixture's 2,000-second time. The test removed
the seed's pre-existing code consumption before invoking the new batch. It
observed the old password/binding/session authority removed, exactly one live
replacement session, consumed-success transaction state, and no foreign-key
violations. A second call was rejected without additional audit records. With
the principal suspended before the batch, the FK-backed principal gate rejected
the entire transition, leaving the old password and unused recovery code intact.
This validates database authority transitions, not a browser recovery ceremony.

### Shared runtime and authority repository

`core.ts`, `crypto.ts` and `guard.ts` retain UUIDv7 correlation/event IDs,
second-precision UTC timestamps, exact cookie names and attributes, paired-origin
matching, and session/transaction-specific CSRF derivation. JSON responses retain
`application/json; charset=utf-8`; RFC 9457 problems retain their distinct media
type. Body reads are bounded while streaming rather than trusting Content-Length.

`repository.ts` retains every SQL statement of the archived registration and
Passkey-authentication transitions. Optional mobile insertion remains at the same
batch position, invitation consumption remains before dependent identity writes,
and mailbox-proof consumption remains the final statement of registration. The
Passkey-authentication rollback guard intentionally duplicates an existing
consumption key when a concurrent authority change prevents session creation;
a zero-row conditional INSERT alone would not roll back a D1 batch. Recovery
transitions in `repository-recovery.ts` retain the analogous active-principal
and foreign-key gates.

Session lookup remains a first-primary query. Idle expiry is extended at most
once per 300 seconds and never past absolute expiry; an activity-write failure
is diagnostic and does not revoke an otherwise-authoritative session projection.

A Node.js reference probe checked native WebCrypto HMAC-SHA-256, SHA-256 and
base64url encoding/decoding against `node:crypto` for payload lengths 0, 1, 2, 3,
31, 32 and 65,536 bytes. All matched. Base64url decoding rejects padding and
noncanonical trailing bits, matching the archived Rust `URL_SAFE_NO_PAD` decoder.
This probe establishes binary-helper compatibility, not HTTP journey coverage.

### WebAuthn state and verifier compatibility

The archived Rust state serializes challenges, user IDs and allowed credential
IDs as transparent JSON byte arrays rather than base64 strings. The adapter
retains that representation and the historical `created_at = 0` acceptance.
Registration/authentication option timeouts remain 60,000 milliseconds; the
application selects any authenticator attachment rather than inheriting the
vendored library's platform default.

The replacement uses SimpleWebAuthn's low-level signature and certificate
helpers, not its complete policy-heavy response verifier. The latter would
silently change the existing accepted attestation formats and certificate trust
policy. The adapter retains `none`, `packed` and `fido-u2f`, the existing UP/UV,
counter and user-handle checks, and internal leaf-certificate/key/AAGUID
consistency without introducing a trust-root, expiry or backup-flag policy.
Raw COSE key byte slices are persisted unchanged rather than reencoded.

Synthetic native WebCrypto registration and signed assertion probes passed for
ES256, including exact COSE preservation, transport deduplication and counter
replay rejection. A legacy Ed25519 credential assertion also passed. The
independent browser matrix exercises complete cross-runtime ceremonies and
records its own runtime evidence separately.

### Real-browser cross-runtime Passkey authority

`python3 -B apps/identity/test/run_passkey_journey.py` passed on 2026-11-30
using the existing release Rust artifact, the TypeScript source Worker, real
Wrangler/workerd and one shared isolated D1 database. Chromium 1248's virtual CTAP2
platform authenticator generated resident ES256 credentials with user verification;
this is a browser-produced attestation/assertion journey, not a mocked verifier.
The final test took 31.98 seconds (33.65 seconds including Node test startup).
Evidence is under `.temp/identity-passkey-t644wm37`; the captured command output
is `.temp/passkey-cross-runtime-validation.log`.

All four registration-start/completion runtime combinations passed. Every
resulting stored credential authenticated with Rust-start/TypeScript-complete
and TypeScript-start/Rust-complete login ceremonies. Public registration-option
shape matched after excluding generated challenge, user handle and fixture
username. Both runtimes rejected already-consumed registration and authentication
ceremonies. Additional-key enrollment passed in both cross-runtime directions
with the original initiating session retained. Recovery also passed in both
directions using a fresh virtual authenticator: the principal remained unchanged,
old credentials were revoked in D1, both runtimes rejected the old session, and
the replacement key authenticated successfully through the other runtime.

The test independently seeds a valid browser/email-specific proof using the
existing domain-separated HMAC framing, so the Worker still exercises its real
registration proof authorization and consumption. Real mailbox delivery is not
claimed. Local Chromium temporary paths must remain short enough for UNIX domain
socket limits; the fixture places browser temporary files directly under `.temp`
rather than beneath its longer evidence subdirectory. The harness itself was
first validated against the legacy Worker with `--reference-only`.

### Packaging, password cost, and staging

The active Wrangler config points at `apps/identity/src/index.ts`. CI packages it
with the locked npm dependencies into `dist/identity`, tests the bundle, and
deploys exactly those modules with `--no-bundle`. The JavaScript and Wasm files
from a second release dry-run matched byte-for-byte. The archived Cargo workspace
under `legacy` is used only when running a reference comparison. No D1 migration
or secret/key rotation was required for cutover.

The Worker uses the pinned `argon2-browser` 1.18.0 reference C SIMD WebAssembly
module for the password KDF alone. Handlers, policy, persistence and release
tooling do not compile or load the legacy Rust Worker. A single synchronous
binding to the module's allocation, hash and free functions avoids per-request
instantiation; the adapter clears its password and output buffers before freeing
them. The fixed legacy PHC test vector matched exactly with all tested engines.

Workerd measurements used the actual production Argon2id parameters (19,456 KiB,
two iterations, one lane, 32-byte result). A direct local probe alternated requests,
discarded warm-up, and consumed each response: 12 post-warmup samples gave medians
of 494 ms for pure JavaScript and 121 ms for SIMD Wasm. A subsequent 18-sample
comparison on the same host gave 105 ms for SIMD and 186 ms for scalar Wasm. The
full unknown-account login path (`npm run test:session-performance --
--compare-legacy --benchmark-password`) measured a 128 ms median for TypeScript
versus 99 ms for Rust over 12 samples per runtime; observed p95 values were 189 and
190 ms. The 29 ms local median difference is a trade-off of using the pinned,
standalone primitive without preserving the Rust build chain. These are noisy
local wall-time samples, not a production latency claim. The real D1 path retained
its existing RPC budget for both fresh and due sessions.

The 2026-11-30 staging rollout deployed only Identity, retaining the immediately
previous version `b95f4f1f-9d17-48db-8b9e-f61a56f06579` as a rollback target. Cloudflare version
`08cba792-b6ea-468a-b310-0bdad5a760c5` started successfully, retained the five-minute
cron and all staging bindings, and passed the repository's staging smoke checks
for health, discovery, credentialed CORS, user-facing frontends and private
platform endpoints. That direct staging verification did not deploy production.

The deployed JavaScript entry is SHA-256
`32761c05d6162148fa601a7dfb31e958bb481cb8444db07f77ab6ae082669081`;
the Argon2 WASM module is SHA-256
`b1a948019a8f4a798401f3f6abc669d8ed5b2ffb3f6b59d08b7f74b6834f8620`.
Reinstalling with the lockfile and rebuilding reproduced both hashes.

The deployed mobile Login and portable CLI also completed the staging device
journey: code entry, actual password authentication, explicit consent, JWT
and UserInfo readback, refresh rotation and explicit revocation. A second device
grant was denied in the browser and the CLI left no token file. The disposable
fixture was cleaned up. The evidence is `.temp/device-staging-DarVgL/summary.json`.
Local confidential BFF journeys with both RS256 and ES256 assertions passed
against both Rust and TypeScript, including Authorization Code + PKCE, refresh,
revocation and RP logout.


### Provider callback interoperability in the real Worker runtime

`node --test apps/identity/test/bindings-journey.test.ts` exercises two Identity
Workers and a mock OIDC provider inside actual workerd, sharing an isolated
persisted D1 database. The mock provider serves discovery/JWKS, verifies client
authentication and the PKCE challenge, then signs a short-lived RS256 ID Token.
The test exercises Rust-start/TypeScript-callback, TypeScript-start/Rust-callback,
and TypeScript-start/TypeScript-callback. Each creates and exactly replays an
encrypted transaction, validates provider claims and signature, asserts the
committed binding and consumption, rejects callback replay, and revokes the
binding plus a federated session created from it. All three preserve the existing
24-byte-nonce ciphertext without database conversion. The final database has
three create audits, three revoke audits and six archive outbox rows.

This uncovered a real archived Rust defect: after successfully committing the
binding, `redirect_to_completion` attempts to modify the immutable headers of
`Response.redirect`, so the old implementation returns HTTP 500 after the commit.
The test explicitly expects this archived failure only for the Rust callback and
checks its successful D1 transition separately; both TypeScript callback paths
must return the intended HTTP 303. The TypeScript response constructs mutable
headers and does not reproduce the old bug. Reference source and build are left
unchanged. The test was run successfully on 2026-11-30; local output is
`.temp/bindings-workerd-journey.log`. No deployed staging service or real provider
account is used.

### Production promotion

On 2026-11-30, [PR #34](https://github.com/kleedaisuki/moesegfault-indentity/pull/34)
merged as `de6221299020b77098927ef7ccb7e507e6c5c4c3`. The
[PR quality run](https://github.com/kleedaisuki/moesegfault-indentity/actions/runs/46441370356)
and the [main promotion run](https://github.com/kleedaisuki/moesegfault-indentity/actions/runs/46442268636)
both passed. The release archive SHA-256 was
`42a9fed9938567d7646c54dbdcbb8d00945682633f72b0ce99fe289ae935e00a`.
Both Identity modules inside the archive matched the directly validated staging
modules byte for byte. Main promoted that checksummed archive after CI deployed
and verified staging Identity version `42c4e54f-7c72-4211-87c5-5652fafb3a0b`.

Cloudflare independently reported the following versions at 100% production
traffic, all attributed to the release commit. The previous versions are the
code rollback targets, in the order accepted by `scripts/rollback.sh`.

| Worker | Active production version | Previous production version |
| --- | --- | --- |
| Identity | `36890cf3-17ce-4344-b686-2e79b3a90e4d` | `85e2c0cd-44bf-46d9-a3ad-5ff2fb2f759c` |
| Login | `ec6495e7-5f8f-482e-b562-565bc574bbaa` | `435f5297-fe02-411b-96cb-e7be458ace50` |
| Account | `e031de26-1956-4c2b-b345-f12bb8cee4f5` | `ae40172c-420c-45c7-aeb4-9d05989e8eeb` |
| Notifications | `6cfec464-b866-44f9-8f28-4cbfb46ccf82` | `7e3297c0-536f-47c0-8064-915d885ea1d3` |
| Decisions | `dbe9d319-c0c8-43fe-ace4-1e98703dabb6` | `1fd3e690-8be6-420b-83d7-0a56396d82e3` |

In addition to CI smoke checks, an independent production run of
`scripts/smoke.sh production` passed. Sorted public JSON for health, OIDC
discovery, JWKS, capabilities and registration policy was identical before and
after the rollout. Remote D1 reported no migrations to apply before or after
promotion; no schema change is needed for code rollback.
