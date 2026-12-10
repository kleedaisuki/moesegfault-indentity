# Visual system refresh onto moesegfault-style v0.2.0

Date: 2026-12-01. Supersedes the visual vocabulary table in
[moesegfault-style-and-community-identity.md](./moesegfault-style-and-community-identity.md) §1.2, which described
v0.1.2 (cream/coral/serif). Its notes on embedded browsers, icons policy and identity data domains still apply.

## Why

Upstream [moesegfault-style v0.2.0](https://github.com/kleedaisuki/moesegfault-style/blob/90803651c6ebe46d267d8dc2586fef7a1f0ed8cd/docs/v0.2.0-design.md)
(2026-11-22) reset the platform look: Klee palette (crimson acts, honey highlights, clover confirms, leather writes),
hairline structure, radii 3/6/8/12, control heights 28/36/44 (taller on coarse pointers), Geist + Geist Mono, and
geometry that moves only on two shared springs. Login and Account still rendered the v0.1 warm dashboard (gradients,
glass, 24px radii, serif display), so the identity flow no longer looked like the platform it signs people into.

## What changed

| Area | Decision |
| --- | --- |
| Tokens | Vendor `v0.2.0/css/tokens.css` unchanged into `packages/frontend-shared/style/`; components read roles only (`--moe-action`, `--moe-line`, …). Exact version, no runtime dependency on `style.moesegfault.dev`. |
| Theme | Both apps now also set `data-moe-theme` (`auto`/`light`/`dark`) for the upstream tokens. `data-theme` is kept: the subscription viewer and existing tests read it. |
| Foundation | `identity.css` holds reset, typography, focus ring, text controls, buttons, and the pass. Both button dialects (`.button--primary` in Login, `.button.primary` in Account) share one rule through `:is()`, the same invariant upstream uses for its legacy classes. |
| Icons | One 16×16 stroke set in `frontend-shared/src/glyphs.ts`. Generic shapes copied from upstream `iconGlyphs`; identity shapes (key, lock, shield, devices, logout, …) drawn on the same grid. Account's external `sprite.svg` is gone; icons are inline. |
| Fonts | Self-hosted Geist/Geist Mono latin subsets via `unicode-range` and `font-display: swap`; CJK falls back to system faces. Login CSP gains `font-src 'self'`; hashed `/assets/geist-*` files are cached immutable. |
| Copy | Upstream rule adopted: no secondary label or description that layout already conveys. Removed page eyebrows (`IDENTITY_GATEWAY`, …), ledes on login/register/recovery/enroll/device, the email-field intro, the passkey-optional note, the footer privacy line and the account-center aside. Kept: phone format hint (wired to `aria-describedby`, prevents input mistakes), password length, avatar formats, recovery-code and rotation warnings, terms. |
| Server pages | Decisions and the Notifications landing share `platformPage()` from `service-platform`: the same roles and pass as inline CSS plus inline SVG art, because their CSP allows inline style only. Email templates moved to the Klee palette (still table-based, light only). |

## Identity's own motif: the pass

Upstream spends novelty on one element, the pixel clover. Identity's equivalent is a **pass** (通行证), matching its
product name: a crimson stub carrying a 15-cell pixel clover over a field of embers, a dotted perforation, and two
punched notches cut with a CSS mask. It carries no text, so it adds no reading load. It appears on every Login card,
the Account overview (as an ID card whose photo straddles the perforation), the Account landing (a blank pass drawn
without words), and Decisions pages.

- Pixel art is sampled at 15 cells (upstream's site uses 27) so each cell lands on whole pixels at stub height
  (`--pass-cell: 3px` × 17 cells = 51px). At 27 cells and 52px the leaves smeared into a grid.
- Still at rest; when a pass gains focus the embers drift by eight cells on `--moe-spring`. Reduced motion zeroes the
  pair, so no media query is needed.
- Pages re-render in place on locale and busy changes, so the pass itself never plays an entrance animation; only
  new state notices rise in.
- `mask` clips outer shadows, so the floating landing pass takes its shadow from the parent via `drop-shadow`,
  which also follows the notches.

## Cost

Vite build, 2026-12-01 (raw / gzip): Login CSS 35.1 / 8.0 kB (was 12.0 / 3.6), Account CSS 41.2 / 9.2 kB (was 16.7 /
4.5). About 3 kB gzip of that is upstream's deprecated 0.1 primitives inside the unmodified `tokens.css`; trimming
them would break byte-for-byte provenance, so they stay. Clover and embers inline as data URIs (<4 kB). Fonts: up to
52 kB woff2 on first visit, cached immutable afterwards, never render-blocking.

## Verification

- `typecheck:{login,account,frontend-shared,platform}` and `test:{login,account,frontend-shared,platform}` pass.
- Screenshots (Chromium, 1280×900 and 390×844 @2x, light and dark) of Login `/login`, `/register`, `/device`,
  `/recovery`; Account anonymous landing, overview, profile, security, sessions, apps (API mocked with Playwright
  routes); Decisions form and completion pages.
- 2026-12-10 cross-engine pass: Chromium, Firefox 157 and WebKit 27.2 (WebKit through the
  `mcr.microsoft.com/playwright:v1.64.1-noble` server), the same Login and Account routes at 1280×900 and 390×844 in
  light and dark, plus Chromium `forced-colors: active`. No horizontal overflow, page errors or failed asset loads; Geist
  loads in all three; all three report `anchor-scope` support, so the sliding route thumb is live everywhere and the
  per-link fallback is unused today. Fixed from it: Chinese headings split inside words (now `word-break: keep-all` for
  `:lang(zh)` headings) and a session revoke button that pushed row text sideways on phones. Expected differences: WebKit
  without a platform authenticator disables Passkey and shows its notice; Firefox has no touch emulation, so it keeps
  fine-pointer control heights.
- Not covered: real devices and screen readers.
