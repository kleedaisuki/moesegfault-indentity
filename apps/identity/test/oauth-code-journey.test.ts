/** Exercise Authorization Code + PKCE and confidential BFF assertions in real local D1.
 * Account/session provisioning is local fixture setup; the protocol journey uses public HTTP.
 * Run: npm run build:identity && node --test apps/identity/test/oauth-code-journey.test.ts
 * Set BFF_ASSERTION_ALGORITHM=ES256 for an EC client key, or IDENTITY_WORKER_ENTRY for the reference.
 */
import assert from 'node:assert/strict';
import {createHash, createHmac, generateKeyPairSync, randomUUID, sign, verify} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join, resolve} from 'node:path';
import {request as httpRequest} from 'node:http';

const root = resolve(import.meta.dirname, '../../..');
const withBrowser = false;
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const shim = process.env.IDENTITY_WORKER_ENTRY ?? join(root, 'dist/identity/index.js');
assert.ok(existsSync(wrangler), 'Run npm ci first');
assert.ok(existsSync(shim), 'Run npm run build:identity first');
mkdirSync(join(root, '.temp'), {recursive: true});
const state = mkdtempSync(join(root, '.temp/device-authorization-'));
const loginOrigin = 'http://localhost:5173';
const now = Math.floor(Date.now() / 1000);
const principal = randomUUID();
const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
const publicJwk = {...publicKey.export({format: 'jwk'}), kid: 'device-journey-key', use: 'sig', alg: 'RS256'};

function command(args) {
  const result = spawnSync(process.execPath, [wrangler, ...args], {
    cwd: root, encoding: 'utf8', timeout: 90_000,
    env: {...process.env, WRANGLER_SEND_METRICS: 'false'},
  });
  assert.equal(result.status, 0, `Wrangler failed: ${result.error ?? result.stderr}\n${result.stdout}`);
  return result.stdout;
}
async function freePort() {
  const server = createServer();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  await new Promise(done => server.close(done));
  return port;
}
const port = await freePort();
// Chromium treats localhost as a secure context and shares its site across ports.
const base = `http://${withBrowser ? 'localhost' : '127.0.0.1'}:${port}`;
const config = join(state, 'wrangler.json');
const prepared = spawnSync(process.execPath, ['scripts/prepare-migrations.mjs', 'staging'], {cwd: root, encoding: 'utf8'});
assert.equal(prepared.status, 0, `${prepared.stdout}\n${prepared.stderr}`);
writeFileSync(config, JSON.stringify({
  name: 'device-authorization-journey', main: shim, no_bundle: !process.env.IDENTITY_WORKER_ENTRY, compatibility_date: '2026-09-15',
  vars: {
    ENVIRONMENT: 'staging', ISSUER: base, LOGIN_ORIGIN: loginOrigin, ACCOUNT_ORIGIN: 'http://localhost:5174',
    AVATAR_PUBLIC_ORIGIN: 'https://avatars.example.test',
    WEBAUTHN_RP_ID: 'localhost', OAUTH_ENABLED: 'true', OIDC_ACTIVE_KID: publicJwk.kid,
    PUBLIC_JWKS: JSON.stringify({keys: [publicJwk]}),
    OIDC_PRIVATE_KEY_PKCS8: privateKey.export({format: 'der', type: 'pkcs8'}).toString('base64'),
    SESSION_PEPPER: 'device-journey-session-pepper', CSRF_PEPPER: 'device-journey-csrf-pepper',
    TRANSACTION_PEPPER: 'device-journey-transaction-pepper', AUTHORIZATION_CODE_PEPPER: 'device-journey-code-pepper',
    REFRESH_TOKEN_PEPPER: 'device-journey-refresh-pepper', PAIRWISE_SUBJECT_KEY: 'device-journey-subject-pepper',
  },
  d1_databases: [{binding: 'DB', database_name: 'device-journey', database_id: '00000000-0000-0000-0000-000000000001', migrations_dir: join(root, '.temp/migration-streams/staging')}],
  r2_buckets: [{binding: 'AUDIT_ARCHIVE', bucket_name: 'device-journey-audit'}, {binding: 'AVATARS', bucket_name: 'device-journey-avatars'}],
}));
function query(sql) {
  return JSON.parse(command(['d1', 'execute', 'device-journey', '--local', `--persist-to=${state}`, `--config=${config}`, `--command=${sql}`, '--json']))[0].results;
}
command(['d1', 'migrations', 'apply', 'device-journey', '--local', `--persist-to=${state}`, `--config=${config}`]);
// This fixed Argon2id hash encodes the test password using m=19456,t=2,p=1.
const password = 'device journey correct horse battery staple';
const passwordHash = '$argon2id$v=19$m=19456,t=2,p=1$ZGV2aWNlLWpvdXJuZXktc2FsdA$B7CxjNb45ZKyrhbUCz5oKZqXoeuEF888jVxrDuRd+YQ';
query(`INSERT INTO principals(principal_id,kind,lifecycle_state,webauthn_user_handle,created_at,updated_at,state_changed_at) VALUES('${principal}','human','active',randomblob(32),${now},${now},${now});
INSERT INTO human_profiles(principal_id,display_name,locale,created_at,updated_at) VALUES('${principal}','Device Journey','en',${now},${now});
INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,is_primary,created_at,updated_at) VALUES('${randomUUID()}','${principal}','username','devicejourney','devicejourney',1,${now},${now});
INSERT INTO password_credentials(principal_id,password_hash,created_at,updated_at) VALUES('${principal}','${passwordHash}',${now},${now});
`);


const assertionAlgorithm = process.env.BFF_ASSERTION_ALGORITHM ?? 'RS256';
assert.ok(['RS256','ES256'].includes(assertionAlgorithm));
const clientKeys = assertionAlgorithm === 'RS256' ? generateKeyPairSync('rsa',{modulusLength:2048}) : generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const clientJwk = {...clientKeys.publicKey.export({format:'jwk'}),kid:'bff-key',alg:assertionAlgorithm,use:'sig'};
const redirectUri = 'https://bff.example.test/callback';
const postLogout = 'https://bff.example.test/signed-out';
query(`INSERT INTO oauth_clients(client_id,display_name,client_type,token_endpoint_auth_method,sector_identifier,subject_salt_revision,created_at,updated_at) VALUES('bff','BFF fixture','confidential','private_key_jwt','bff.example.test',1,${now},${now});
INSERT INTO oauth_client_keys(client_id,kid,algorithm,public_jwk_json,created_at) VALUES('bff','bff-key','${assertionAlgorithm}','${JSON.stringify(clientJwk)}',${now});
INSERT INTO oauth_redirect_uris(redirect_uri_id,client_id,redirect_uri,created_at) VALUES('${randomUUID()}','bff','${redirectUri}',${now});
INSERT INTO oauth_post_logout_redirect_uris(post_logout_redirect_uri_id,client_id,redirect_uri,created_at) VALUES('${randomUUID()}','bff','${postLogout}',${now});
INSERT INTO oauth_client_scopes(client_id,scope,granted_at) SELECT 'bff',scope,${now} FROM oauth_scopes WHERE scope IN ('openid','profile','offline_access');`);
const sessionWire = 'oauth-code-fixture-session';
const sessionId = randomUUID();
const sessionDigest = createHmac('sha256', 'device-journey-session-pepper').update(sessionWire).digest('hex');
query(`INSERT INTO identity_sessions(session_id,session_digest,principal_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES('${sessionId}',X'${sessionDigest}','${principal}','password','["password"]','urn:moesegfault:acr:password',${now},${now},${now+43200},${now+2592000})`);
let logs = '';
const worker = spawn(process.execPath, [wrangler, 'dev', '--local', `--config=${config}`, '--ip=127.0.0.1', '--inspector-port=0', `--port=${port}`, `--persist-to=${state}`], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, WRANGLER_SEND_METRICS: 'false'},
});
for (const stream of [worker.stdout, worker.stderr]) stream.on('data', chunk => { logs = (logs + chunk.toString()).slice(-12000); });
async function json(response, status = 200) {
 const body = await response.json(); assert.equal(response.status,status,JSON.stringify(body)); return body;
}
function assertion(audience = `${base}/v1/oauth/tokens`) {
 const clock = Math.floor(Date.now()/1000);
 const header = Buffer.from(JSON.stringify({alg:assertionAlgorithm,kid:'bff-key'})).toString('base64url');
 const body = Buffer.from(JSON.stringify({iss:'bff',sub:'bff',aud:audience,iat:clock,exp:clock+120,jti:randomUUID()})).toString('base64url');
 const input = `${header}.${body}`;
 return {client_assertion_type:'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',client_assertion:`${input}.${sign('sha256',Buffer.from(input),{key:clientKeys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url')}`};
}
function tokenLifetime(token) {
 const {iat, exp} = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
 return exp - iat;
}
async function navigation(url, cookie) {
 return new Promise((resolve,reject) => {
  const req = httpRequest(url,{headers: cookie ? {cookie} : {}},res=>{
   const chunks=[]; res.on('data',chunk=>chunks.push(chunk)); res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));
  }); req.on('error',reject); req.end();
 });
}
async function form(path, fields) { return fetch(`${base}${path}`,{method:'POST',body:new URLSearchParams(fields)}); }
try {
 let ready=false;
 for(let i=0;i<100;i++) { if(worker.exitCode!==null) throw new Error(logs); try {if((await fetch(`${base}/healthz`)).ok){ready=true;break;}}catch{} await new Promise(ok=>setTimeout(ok,200)); }
 assert.ok(ready,logs);
 const verifier = 'P'.repeat(64), challenge = createHash('sha256').update(verifier).digest('base64url');
 const authorization = new URL(`${base}/v1/oauth/authorizations`);
 authorization.search = new URLSearchParams({client_id:'bff',redirect_uri:redirectUri,response_type:'code',scope:'openid profile offline_access',state:'fixture-state-1',nonce:'fixture-nonce-1',code_challenge:challenge,code_challenge_method:'S256',prompt:'none'}).toString();
 const start = await navigation(authorization,`__Host-identity_session=${sessionWire}`);
 assert.equal(start.status,302,await start.text());
 const resume = await navigation(start.headers.get('location'),`__Host-identity_session=${sessionWire}`);
 assert.equal(resume.status,302,await resume.text());
 const callback = new URL(resume.headers.get('location'));
 assert.equal(callback.origin+callback.pathname,redirectUri); assert.equal(callback.searchParams.get('state'),'fixture-state-1'); assert.equal(callback.searchParams.get('iss'),base);
 const fields = {grant_type:'authorization_code',code:callback.searchParams.get('code'),redirect_uri:redirectUri,code_verifier:verifier,client_id:'bff'};
 const wrongVerifier = await json(await form('/v1/oauth/tokens',{...fields,code_verifier:'Q'.repeat(64),...assertion()}),400); assert.equal(wrongVerifier.error,'invalid_grant');
 const tokens = await json(await form('/v1/oauth/tokens',{...fields,...assertion()}));
 assert.equal(tokens.expires_in,300); assert.equal(tokenLifetime(tokens.access_token),300);
 const [header,payload,signature] = tokens.id_token.split('.');
 assert.ok(verify('RSA-SHA256',Buffer.from(`${header}.${payload}`),publicKey,Buffer.from(signature,'base64url')));
 const claims = JSON.parse(Buffer.from(payload,'base64url').toString());
 assert.equal(claims.aud,'bff'); assert.equal(claims.nonce,'fixture-nonce-1'); assert.equal(claims.name,'Device Journey'); assert.ok(tokens.refresh_token);
 const access = await json(await fetch(`${base}/v1/oidc/user-claims`,{headers:{authorization:`Bearer ${tokens.access_token}`}})); assert.equal(access.sub,claims.sub);
 const replayCode = await json(await form('/v1/oauth/tokens',{...fields,...assertion()}),400); assert.equal(replayCode.error,'invalid_grant');
 const refresh = await json(await form('/v1/oauth/tokens',{grant_type:'refresh_token',refresh_token:tokens.refresh_token,client_id:'bff',...assertion()})); assert.ok(refresh.refresh_token); assert.notEqual(refresh.refresh_token,tokens.refresh_token);
 const refreshClaims = JSON.parse(Buffer.from(refresh.id_token.split('.')[1],'base64url').toString()); assert.equal(refreshClaims.nonce,undefined); assert.equal(refreshClaims.sid,claims.sid);
 const revoke = await form('/v1/oauth/revocations',{client_id:'bff',token:refresh.refresh_token,...assertion()}); assert.equal(revoke.status,200,await revoke.text());
 const after = await json(await form('/v1/oauth/tokens',{grant_type:'refresh_token',refresh_token:refresh.refresh_token,client_id:'bff',...assertion()}),400); assert.equal(after.error,'invalid_grant');
 const logoutUrl = new URL(`${base}/v1/oidc/logout-requests`); logoutUrl.search = new URLSearchParams({id_token_hint:tokens.id_token,post_logout_redirect_uri:postLogout,state:'logout-state'}).toString();
 const logout = await fetch(logoutUrl,{redirect:'manual'}); assert.equal(logout.status,302,await logout.text()); assert.equal(logout.headers.get('location'),`${postLogout}?state=logout-state`);
 const me = await fetch(`${base}/v1/me`,{headers:{cookie:`__Host-identity_session=${sessionWire}`}}); assert.equal(me.status,401);
 console.log(`PASS: confidential BFF Authorization Code + PKCE, ${assertionAlgorithm} assertion, code replay, UserInfo, refresh, revocation and RP logout`);

 const nativeClient = 'amail-cli-staging', nativeSession = randomUUID(), nativeCookie = randomUUID();
 const nativeDigest = createHmac('sha256','device-journey-session-pepper').update(nativeCookie).digest('hex');
 query(`INSERT INTO identity_sessions(session_id,session_digest,principal_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES('${nativeSession}',X'${nativeDigest}','${principal}','password','["password"]','urn:moesegfault:acr:password',${now-60},${now-60},unixepoch()+900,unixepoch()+1200)`);
 const nativeRedirect = 'http://127.0.0.1:51312/callback';
 authorization.searchParams.set('client_id',nativeClient);
 authorization.searchParams.set('redirect_uri',nativeRedirect);
 const cookie = `__Host-identity_session=${nativeCookie}`;
 const nativeStart = await navigation(authorization,cookie); assert.equal(nativeStart.status,302,await nativeStart.text());
 const nativeResume = await navigation(nativeStart.headers.get('location'),cookie); assert.equal(nativeResume.status,302,await nativeResume.text());
 const nativeCode = new URL(nativeResume.headers.get('location')).searchParams.get('code'); assert.ok(nativeCode);
 const nativeTokens = await json(await form('/v1/oauth/tokens',{grant_type:'authorization_code',code:nativeCode,redirect_uri:nativeRedirect,code_verifier:verifier,client_id:nativeClient}));
 assert.equal(nativeTokens.expires_in,3600); assert.equal(tokenLifetime(nativeTokens.access_token),3600); assert.equal(tokenLifetime(nativeTokens.id_token),300);
 query(`UPDATE identity_sessions SET idle_expires_at=${now-30},absolute_expires_at=${now-30} WHERE session_id='${nativeSession}'`);
 const expiredBrowser = await fetch(`${base}/v1/me`,{headers:{cookie}}); assert.equal(expiredBrowser.status,401);
 const renew = refresh_token => form('/v1/oauth/tokens',{grant_type:'refresh_token',client_id:nativeClient,refresh_token});
 const nativeRefresh = await json(await renew(nativeTokens.refresh_token));
 assert.equal(nativeRefresh.expires_in,3600); assert.equal(tokenLifetime(nativeRefresh.access_token),3600);
 const nativeLogout = new URL(`${base}/v1/oidc/logout-requests`);
 nativeLogout.searchParams.set('id_token_hint',nativeTokens.id_token);
 assert.equal((await json(await fetch(nativeLogout))).logged_out,true);
 assert.equal((await json(await renew(nativeRefresh.refresh_token),400)).error,'invalid_grant');
 console.log('PASS: amail authorization and refresh issue one-hour access tokens, outlive passive browser expiry, and respect explicit session revocation');
} finally {worker.kill();}
