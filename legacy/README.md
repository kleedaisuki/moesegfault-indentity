# Legacy Rust Identity Worker

This directory preserves the previous Identity Worker and the Rust toolchain
used to build it. It is a behavioral reference for compatibility checks. The
active Worker is in `apps/identity`; production builds and releases do not use
these sources.

From the repository root, install the locked npm workspaces and use the pinned
Rust toolchain (`1.88.0`, with the `wasm32-unknown-unknown` target) and
`worker-build` (`0.8.5`):

```sh
npm ci --ignore-scripts
npm run build:identity-legacy
python3 apps/identity/test/run_parity.py
```

The parity harness provisions isolated local databases for each runtime using
the shared migration stream. `legacy/wrangler.identity.jsonc` records the old
entrypoint and binding configuration. Use it only with local tooling;
staging and production use the root `wrangler.identity.jsonc`.

The legacy Rust test suite can still be run with
`cd legacy && cargo test --workspace --all-features --locked`.
