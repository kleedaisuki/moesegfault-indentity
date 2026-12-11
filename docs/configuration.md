# Identity 配置 / Identity Configuration

本文定义 `moesegfault-identity` 首期运行配置的名称、所有权与轮换边界。值示例不是生产秘密。

This document defines first-release runtime configuration names, ownership, and rotation boundaries. Example values are not production secrets.

## 非秘密变量 / Non-secret Variables

| 变量 / Variable | 生产值 / Production value | 契约 / Contract |
| --- | --- | --- |
| `ISSUER` | `https://identity.moesegfault.dev` | 必须与 discovery、JWT `iss` 完全一致。 |
| `LOGIN_ORIGIN` | `https://login.moesegfault.dev` | Login SPA 的精确 Origin，也是 WebAuthn expected origin；不得扩大为父域。 |
| `ACCOUNT_ORIGIN` | `https://account.moesegfault.dev` | Account SPA 的精确 Origin；与 `LOGIN_ORIGIN` 共同构成 Identity 浏览器 CORS 与 mutation Origin 允许列表。 |
| `WEBAUTHN_RP_ID` | `login.moesegfault.dev` | 不得扩大到 `moesegfault.dev`。 |
| `ENVIRONMENT` | `production` | 有限枚举；进入日志/Diagnostic 的低基数字段。 |
| `SESSION_IDLE_SECONDS` | `43200` | 新 Identity Session 12 小时 idle TTL。 |
| `SESSION_ABSOLUTE_SECONDS` | `2592000` | 新 Identity Session 30 天 absolute TTL。 |
| `RECENT_AUTH_SECONDS` | `300` | 高风险操作 Passkey step-up 窗口。 |
| `TRANSACTION_TTL_SECONDS` | `300` | WebAuthn、Binding 与 Recovery transaction TTL。 |
| `AUTHORIZATION_CODE_TTL_SECONDS` | `60` | Authorization Code 最大寿命。 |
| `TOKEN_TTL_SECONDS` | `300` | Lifetime of ID tokens and non-amail access tokens (maximum 300 seconds). |
| `REFRESH_TOKEN_TTL_SECONDS` | `2592000` | Refresh family 绝对寿命。 |
| `IDEMPOTENCY_TTL_SECONDS` | `86400` | Domain API idempotency metadata 保留时间。 |
| `EMAIL_VERIFICATION_TTL_SECONDS` | `600` | 8 位数字邮箱验证码的有效期（10 分钟）。 |
| `EMAIL_VERIFICATION_COOLDOWN_SECONDS` | `60` | 同一联系方式再次发送前的最短间隔。 |
| `EMAIL_VERIFICATION_HOURLY_LIMIT` | `5` | 同一联系方式滚动一小时内最多接受的发送次数。 |
| `PUBLIC_JWKS` | 部署生成的 JWK Set | Bootstrap 期间的公钥投影；必须与 `signing_keys` 中可发布 key 一致。 |

这些值是“新签发对象”的策略。收紧配置不得回写已有对象的 `expires_at`；紧急处置使用显式撤销。

These values govern newly issued objects. Tightening policy must not rewrite an existing object's original expiry; emergency handling uses explicit revocation.

The registered `amail-cli` and `amail-cli-staging` clients receive one-hour access
JWTs. Their authorized offline refresh grants follow the refresh family's own
expiry (30 days by default), independent of passive browser-session expiration.
Explicit account/session/grant revocation still ends refresh authority. Mail
validates access JWTs locally, so an already-issued access token may remain
usable until its encoded expiry. When retiring a signing key, keep its public
JWK available until the last token it signed can no longer be accepted.

`LOGIN_ORIGIN` 与 `ACCOUNT_ORIGIN` 必须按环境成对配置。最终 CORS 响应对这两个第一方 Origin
进行精确匹配；请求授权则遵循显式能力矩阵：匿名注册、认证与恢复 ceremony 仅允许
`LOGIN_ORIGIN`，已认证的会话管理命令允许成对的 Login 与 Account Origin。中间件必须复用
共享的 scope-aware Origin helper，不得自行复制字符串比较。WebAuthn 的 RP 与 expected origin
仍只使用 `LOGIN_ORIGIN`，不能因为 Account 被允许调用 Identity resource API 而扩大。

`LOGIN_ORIGIN` and `ACCOUNT_ORIGIN` must be configured as an environment-matched pair. Final CORS
responses exactly match either first-party origin, while request authorization follows an explicit
capability matrix: anonymous registration, authentication, and recovery ceremonies allow only
`LOGIN_ORIGIN`; authenticated session-management commands allow the paired Login and Account
origins. Middleware must reuse the shared scope-aware Origin helper rather than copying string
comparisons. WebAuthn's RP and expected origin remain restricted to `LOGIN_ORIGIN` and must not be
broadened merely because Account may call the Identity resource API.

## Cloudflare Bindings

| Binding | 类型 / Type | 用途 / Purpose |
| --- | --- | --- |
| `DB` | D1 | 身份、OAuth、audit 和 outbox 的唯一关系型权威。 |
| `AUDIT_ARCHIVE` | R2 | 以 `audit_event_id` 派生的确定性对象键归档安全审计。 |
| `STATUS` | Service Binding | 异步提交去标识化 Diagnostic；故障不得阻塞认证。 |
| `NOTIFICATIONS` | Service Binding, `NotificationsApi` entrypoint | Environment-matched notification center; durable verification-email handoff. |

Identity no longer owns a `send_email` binding, sender-address configuration, or HTML
mail templates. `NOTIFICATIONS` targets `moesegfault-notifications-staging` in staging
and `moesegfault-notifications` in production, with the private named
`NotificationsApi` entrypoint. Its public default entrypoint does not accept sends.
Identity submits `service="identity"`, `sender="identity"`; the center owns
`identity@moesegfault.dev`, creates/reuses the sender record, and renders the branded
verification template. The notification center alone owns Cloudflare Email Service
and its domain/SPF/DKIM/DMARC setup.

The Identity encrypted outbox and verification policies remain authoritative until
handoff. A `202` with state `queued` or `sent` means the center has accepted durable
delivery responsibility, not inbox delivery. Identity's legacy outbox state
`delivered` now records that handoff and clears local ciphertext. Outbox IDs become
`Idempotency-Key` values, and payloads retain the transaction's absolute `expires_at`
on retries. Center failures preserve the encrypted local job with bounded retry;
the center must not send after expiry. Logs distinguish handoff acceptance from
provider delivery and retain correlation/outbox IDs without recipient/code values.

Worker outbound HTTP uses `redirect: "manual"` and exact expected status
checks: `202` for notification acceptance, `200` for external-provider
OIDC token/discovery/JWKS reads. [Workers does not support Fetch's `error`
redirect mode](https://developers.cloudflare.com/workers/runtime-apis/request/);
it throws before any receiver sees the request. Redirects must not be followed
with notification payloads, provider credentials, or authorization codes.
Browser Fetch clients may continue to use their supported `redirect: "error"`.
The real-Worker registration harness binds the same named `NotificationsApi`
entrypoint shape and checks success, center outage, and redirect rejection.
Transport failure diagnostics retain binding, operation, bounded JS error class,
and known reason rather than collapsing all runtime errors to one opaque label.

D1 迁移的公共源文件位于 `migrations/`，发行方专属客户端配置位于 `migrations/environments/{staging,production}/`。运行 `node scripts/prepare-migrations.mjs <target>` 后，Wrangler 从 `.temp/migration-streams/<target>` 读取该环境独有的迁移流；既有迁移 basename 保持不变。必须使用 database name（而不是易变 binding name）执行远端迁移，且不得在未物化正确环境流时运行。生产正确性读使用 primary-first D1 Session/bookmark；KV 不得承担 credential、transaction、session、revocation、Binding 唯一性或幂等权威。

## Workers Secrets

| Secret | 用途 / Purpose | 轮换后果 / Rotation consequence |
| --- | --- | --- |
| `BROWSER_CONTEXT_PEPPER` | Browser cookie digest 与 CSRF 派生隔离。 | 使匿名 browser context 失效。 |
| `SESSION_PEPPER` | Identity Session cookie HMAC digest。 | 使所有 Identity Session 失效。 |
| `TRANSACTION_PEPPER` | challenge/browser/state 等一次性摘要。 | 使所有未完成 transaction 失效。 |
| `CONTACT_VERIFICATION_PEPPER` | 对邮箱目标地址与 8 位验证码进行域分离 HMAC 摘要；不得记录明文验证码。 | 使所有未完成的邮箱验证事务失效，并重置按目标摘要计算的频率历史。 |
| `EMAIL_OUTBOX_KEY_V1` | XChaCha20-Poly1305 的 32 字节 base64url 密钥，用于加密持久投递箱中的收件人与验证码；当前行以 `key_revision=1` 标识。 | 新 revision 必须先部署并用于新写入；V1 保留到所有 V1 行进入 `delivered`/`dead` 且密文被清除。 |
| `RECOVERY_CODE_PEPPER` | Recovery code HMAC-SHA-256。 | 使所有既有 recovery code 失效。 |
| `REGISTRATION_PEPPER` | 一次性注册 capability HMAC。 | 使未消费 capability 失效。 |
| `AUTHORIZATION_CODE_PEPPER` | Authorization Code 与域分离的 device/user-code keyed digests。 / Code digests, including domain-separated device/user codes. | 使未消费 authorization/device code 失效。 / Invalidates unconsumed authorization and device codes. |
| `REFRESH_TOKEN_PEPPER` | Refresh Token digest。 | 使全部 refresh family 失效。 |
| `PAIRWISE_SUBJECT_KEY` | 按 sector 派生 OIDC pairwise `sub`。 | 必须版本化；盲目轮换会改变客户端看到的 `sub`。 |
| `BINDING_PKCE_AEAD_KEY_V1` | 短期加密 provider PKCE verifier。 | 旧 key 保留到所有相关 transaction 过期并清理。 |
| `OIDC_SIGNING_KEY_<KID>` | 与 `signing_keys.secret_binding_name` 对应的 RS256 私钥。 | 按 publish→activate→retire→remove 顺序轮换。 |
| `STATUS_DIAGNOSTIC_PRIVATE_KEY` | 为 status Diagnostic 签发独立短寿命机器 JWT。 | 只影响 outbox drain；不得影响登录。 |

不得复用 pepper、签名钥、provider secret、Cloudflare API Token 或 `ops` 管理员密钥。Provider client secret 也必须以独立 Workers Secret 配置，命名 `BINDING_PROVIDER_<PROVIDER_ID>_CLIENT_SECRET`。

## Bootstrap 与部署配置 / Bootstrap and Deployment-owned Configuration

以下内容通过受审查的部署步骤写 D1，并同时产生 `security_audit_events` 与 archive outbox；不提供普通账号 HTTP 管理面：

- 单例 `registration_policy`（初始迁移为 `invite_only`，`0003_open_registration.sql` 将当前部署基线改为 `open`）及一次性 capability；
- `binding_providers` 及 provider client metadata；
- `oauth_clients`、public keys、redirect/post-logout URI 与 scope grants；
  `oauth_clients.device_authorization_enabled` is an explicit deployment-owned opt-in
  (default false). Device-only clients may have no redirect; enabling the grant does
  not change their scopes, subject sector, or token audience. Device grants use a
  ten-minute lifetime and initial five-second polling interval; these are protocol
  policy constants, not new environment variables. Apply
  `0012_device_authorization.sql` before deploying the device-enabled Worker. See [ADR-0008](adr/0008-device-authorization.md).
- `signing_keys` 的公开 JWK 和状态（私钥仍在 Secret）。

新应用的部署管理客户端清单、当前实际 OIDC 能力和只生成非秘密 SQL 的迁移工具见 [应用接入指南](integrating-app.md)。生成器不直接写 D1；评审后的迁移由现有发布流程应用。/ For a new application, use the [integration guide](integrating-app.md); its generator only prepares a public-metadata migration for review and never writes D1 itself.

Configuration changes must be deterministic and idempotent. Exact redirect URI rows must not contain `*`; native loopback variable ports use `match_mode=native_loopback_any_port` only for `127.0.0.1` or `[::1]`.

## 迁移与验证 / Migration and Verification

```bash
# Local schema verification / 本地模式验证
node scripts/prepare-migrations.mjs staging
npx wrangler d1 migrations apply moesegfault-identity-staging --local --config wrangler.identity.jsonc
sqlite3 :memory: ".read migrations/0001_identity_foundation.sql" "PRAGMA foreign_key_check;" "PRAGMA integrity_check;"

# Production is a reviewed deployment step / 生产为受审查部署步骤
node scripts/prepare-migrations.mjs production
npx wrangler d1 migrations apply moesegfault-identity-production --remote --env production --config wrangler.identity.jsonc
```

每次发布还必须 lint `openapi/identity.yaml`、检查实现路由与 contract route 集合一致，并测试同一 transaction/code/token 的并发双消费只有一个成功。
