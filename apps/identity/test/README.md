# Identity migration runtime checks

## HTTP and persistence parity

From the repository root:

```sh
python3 -B apps/identity/test/run_parity.py
```

The runner starts the built legacy Rust Worker and the TypeScript Worker in real
local Wrangler runtimes. Each receives a separate local D1/R2 state directory and
identical account/session/contact fixtures. It uses only local resources and never
loads deployment credentials or calls production. It prepares the reviewed staging
migration stream and writes logs, fixture configuration and database comparisons
under `.temp/identity-typescript-parity-*`.

The legacy build must exist at
`legacy/crates/identity-worker/build/worker/shim.mjs`. `npm ci` supplies Wrangler.
Node 24 or later runs the TypeScript tests using native type stripping; Python
uses only its standard library.

The test suite compares status, JSON projections, protocol error formats and
relevant HTTP headers, allowing only request correlation IDs and runtime-generated
timestamps to differ. Covered flows include:

- health, metadata, registration policy and disabled OIDC discovery;
- CORS and browser-bound cookie/CSRF compatibility;
- anonymous and existing-session account reads;
- browser mutation guard ordering before durable idempotency claims;
- recent-Passkey enforcement for external binding management;
- verified contact edits, primary-contact promotion and repeated deletion;
- Unicode profile changes, readback, replay and request-digest conflict;
- durable verification delivery retry without a mail service, cooldown, incorrect
  code attempts, successful verification, replay and expiry.

After HTTP checks, the runner independently reads local SQLite authority to
compare idempotency caller fingerprints and request digests, command states,
audit counts, verification states/attempts and encrypted outbox structure. This
catches implementations that return the expected response after changing the
wrong durable state.

The fixtures contain deterministic credentials solely for these local checks.
The successful verification code fixture is derived independently with Python
HMAC and length-prefix framing, not by importing the TypeScript implementation.
Mail provider delivery and external identity-provider callbacks are outside this
harness; it validates their local authority/retry boundaries rather than claiming
remote provider acceptance.

To validate the harness itself against two independent legacy runtimes:

```sh
IDENTITY_CANDIDATE_ENTRY="$PWD/legacy/crates/identity-worker/build/worker/shim.mjs" \
  python3 -B apps/identity/test/run_parity.py
```

The standalone `http-parity.test.ts` also accepts existing runtime URLs through
`IDENTITY_REFERENCE_URL` and `IDENTITY_CANDIDATE_URL`. Those runtimes must contain
the runner's fixtures. Without both variables the tests explicitly skip; use the
Python runner for a complete, non-skipping check.

Validation on 2026-11-30: the harness first passed against two independently
provisioned Rust runtimes, then passed all 26 differential cases against the
TypeScript candidate with zero skips. The independent persisted-state comparison
also passed. The comparison found and verified fixes for three subtle wire
contracts: bindings use plain `application/json`, empty account responses omit
Content-Type, and unsupported methods on registered paths return 405 rather than
404. The initial and final local logs are `.temp/parity-candidate.log` and
`.temp/parity-candidate-final.log`; these are disposable evidence, not dependencies
of the checks.

## Existing complete protocol journey

The repository's device-authorization test also covers real password login,
device approval and polling, JWT signature/claim verification, UserInfo, refresh
rotation/reuse, private-key client assertions, Authorization Code + PKCE and
revocation. Its `IDENTITY_WORKER_ENTRY` override selects the candidate without
duplicating the established journey.

## Cross-runtime Passkeys

```sh
python3 -B apps/identity/test/run_passkey_journey.py
# Check the fixture itself entirely against the reference runtime:
python3 -B apps/identity/test/run_passkey_journey.py --reference-only
```

The runner uses Chromium's real CTAP2 virtual authenticator with resident
credentials and user verification. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an
installed Chromium binary, or use the existing repository-local
`.temp/browsers/chromium-*/chrome-linux64/chrome` runtime; otherwise Playwright's
standard installed browser is used. A tiny local origin server uses port 5173.
Both Workers share one new local D1 directory so an uncompleted encrypted
ceremony or enrolled credential written by one runtime is read directly by the
other, without reformatting or copying its authority data.

The end-to-end checks cover:

- all four Rust/TypeScript registration-start and completion combinations;
- exact registration public-option shape after excluding generated challenges,
  user handles and fixture usernames;
- returning sign-in in both runtime directions for every enrolled credential;
- replay rejection after consuming registration and authentication ceremonies;
- additional-Passkey enrollment in both cross-runtime directions, retaining the
  initiating session and browser binding;
- recovery in both cross-runtime directions using a replacement authenticator,
  preserving the account, revoking old credentials and sessions, and authenticating
  with the replacement key.

The test independently seeds a verified, browser-bound mailbox proof using the
legacy HMAC framing; it does not bypass the Worker registration authorization
check. It exercises Passkey authority rather than testing delivery to a real
mailbox. All schema, browser profiles, logs and synthetic account material remain
under `.temp/identity-passkey-*` or `.temp`; no remote resources are contacted.

## Independent confidential-BFF journey

```sh
node --test apps/identity/test/oauth-code-journey.test.ts
BFF_ASSERTION_ALGORITHM=ES256 node --test apps/identity/test/oauth-code-journey.test.ts
# Calibrate either variant against the archived runtime:
IDENTITY_WORKER_ENTRY="$PWD/legacy/crates/identity-worker/build/worker/shim.mjs" \
  node --test apps/identity/test/oauth-code-journey.test.ts
```

This separate fixture provisions a confidential client and an existing password
session in local D1, then follows Authorization Code + S256 navigation/resume,
rejects an incorrect verifier, exchanges the code using `private_key_jwt`, checks
ID-token signature/nonce/profile/public-session identity, calls UserInfo, rotates
refresh tokens, revokes the family, and signs out through RP-initiated logout.
It also checks consumed-code rejection and subsequent identity-session denial.
The client assertion can use RS256 or ES256; the issuer remains RS256.

On 2026-11-30, both assertion variants completed against both legacy Rust and
packaged TypeScript. Logs are under `.temp/oauth-code-{reference,candidate}.log`
and `.temp/oauth-code-es-{reference,candidate}.log`. A concurrent Wrangler startup
initially collided on its inspector socket; the fixture now selects inspector
port zero independently of its explicitly selected HTTP port. This was fixture
setup contention, not a protocol parity failure.
