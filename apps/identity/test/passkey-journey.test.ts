import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {existsSync, readdirSync} from 'node:fs';
import {test} from 'node:test';
import {chromium, type Browser, type Page} from 'playwright';

const root = resolve(import.meta.dirname, '../../..');
const reference = process.env.IDENTITY_REFERENCE_URL;
const candidate = process.env.IDENTITY_CANDIDATE_URL;
const state = process.env.IDENTITY_PASSKEY_STATE;
const config = process.env.IDENTITY_PASSKEY_CONFIG;
const origin = 'http://localhost:5173';
process.env.TMPDIR = join(root,'.temp');
type Json = Record<string, any>;
type Binding = {cookie: string; csrf: string};
type Transaction = {transaction_id:string;csrf_token:string;public_key:Json};
const mac = (value: string | Buffer): Buffer => createHmac('sha256', 'parity-contact-pepper').update(value).digest();

function query(sql: string): Json[] {
  const result = spawnSync(process.execPath, [join(root, 'node_modules/wrangler/bin/wrangler.js'), 'd1', 'execute', 'identity-parity', '--local', `--persist-to=${state}`, `--config=${config}`, `--command=${sql}`, '--json'], {cwd:root,encoding:'utf8',timeout:90000,env:{...process.env,WRANGLER_SEND_METRICS:'false'}});
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout)[0].results;
}
async function response(base: string, path: string, status: number, init: RequestInit = {}): Promise<{body:Json;cookie:string | null}> {
  const result = await fetch(`${base}${path}`, {...init,signal:AbortSignal.timeout(20000)});
  const body = await result.json() as Json;
  assert.equal(result.status, status, `${base}${path}: ${JSON.stringify(body)}`);
  return {body,cookie:result.headers.get('set-cookie')?.split(';')[0] ?? null};
}
async function browserContext(base: string): Promise<Binding> {
  const {body,cookie} = await response(base,'/v1/browser-context',200,{headers:{origin}});
  assert.ok(cookie);
  return {cookie,csrf:body.csrf_token};
}
function post(base: string, path: string, body: Json, binding: Binding, status: number): Promise<{body:Json;cookie:string | null}> {
  return response(base,path,status,{method:'POST',headers:{origin,cookie:binding.cookie,'content-type':'application/json','idempotency-key':randomUUID(),'x-moesegfault-csrf':binding.csrf},body:JSON.stringify(body)});
}
function proof(email: string, binding: Binding): string {
  const id = randomUUID();
  const browser = binding.cookie.split('=')[1]!;
  const length = Buffer.alloc(8); length.writeBigUInt64BE(BigInt(Buffer.byteLength(email)));
  const destination = mac(Buffer.concat([Buffer.from('moesegfault.contact-verification.destination.v1\0'),length,Buffer.from(email)]));
  const browserDigest = mac(`signup-browser.v1:${browser}`);
  const now = Math.floor(Date.now()/1000);
  query(`INSERT INTO registration_email_transactions(transaction_id,destination_digest,browser_digest,code_digest,state,created_at,expires_at,consumed_at,proof_expires_at) VALUES('${id}',X'${destination.toString('hex')}',X'${browserDigest.toString('hex')}',zeroblob(32),'verified',${now},${now+600},${now},${now+600})`);
  return `${id}.${mac(`signup-proof.v1:${id}:${destination.toString('base64url')}:${browserDigest.toString('base64url')}`).toString('base64url')}`;
}
async function credential(page: Page, options: Json, create: boolean, only?: string): Promise<Json> {
  return page.evaluate(async ({options,create,only}) => {
    const decode = (wire: string): Uint8Array => Uint8Array.from(atob(wire.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0));
    const encode = (value: ArrayBuffer): string => btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    let result: PublicKeyCredential;
    if (create) {
      result = await navigator.credentials.create({publicKey:{challenge:decode(options.challenge),rp:options.rp,user:{id:decode(options.user.id),name:options.user.name,displayName:options.user.display_name},pubKeyCredParams:options.pub_key_cred_params,authenticatorSelection:{residentKey:'required',requireResidentKey:true,userVerification:'required'},attestation:'none',timeout:10000,excludeCredentials:(options.exclude_credentials??[]).map((entry:any)=>({...entry,id:decode(entry.id)}))}}) as PublicKeyCredential;
    } else {
      result = await navigator.credentials.get({publicKey:{challenge:decode(options.challenge),rpId:options.rp_id,userVerification:'required',timeout:10000,allowCredentials:only?[{type:'public-key',id:decode(only)}]:(options.allow_credentials??[]).map((entry:any)=>({...entry,id:decode(entry.id)}))}}) as PublicKeyCredential;
    }
    const common = {id:result.id,raw_id:encode(result.rawId),type:result.type,authenticator_attachment:result.authenticatorAttachment,client_extension_results:result.getClientExtensionResults()};
    if (create) {
      const value = result.response as AuthenticatorAttestationResponse;
      return {...common,response:{client_data_json:encode(value.clientDataJSON),attestation_object:encode(value.attestationObject),transports:value.getTransports()}};
    }
    const value = result.response as AuthenticatorAssertionResponse;
    return {...common,response:{client_data_json:encode(value.clientDataJSON),authenticator_data:encode(value.authenticatorData),signature:encode(value.signature),user_handle:value.userHandle?encode(value.userHandle):null}};
  }, {options,create,only});
}
async function authenticate(page: Page, begin: string, finish: string, id: string, principal: string): Promise<string> {
  const binding = await browserContext(begin);
  const started = (await post(begin,'/v1/authentication-transactions',{purpose:'login'},binding,201)).body as Transaction;
  const assertion = await credential(page,started.public_key,false,id);
  const completed = await post(finish,`/v1/authentication-transactions/${started.transaction_id}/completion`,{credential:assertion},{cookie:binding.cookie,csrf:started.csrf_token},200);
  assert.equal(completed.body.account.principal_id,principal);
  const replay = await post(begin,`/v1/authentication-transactions/${started.transaction_id}/completion`,{credential:assertion},{cookie:binding.cookie,csrf:started.csrf_token},409);
  assert.equal(replay.body.error_code,'transaction_consumed');
  assert.ok(completed.cookie?.startsWith('__Host-identity_session='));
  return completed.cookie!;
}
function executable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const base = join(root,'.temp/browsers');
  if (!existsSync(base)) return undefined;
  const found = readdirSync(base).find(name=>name.startsWith('chromium-'));
  return found ? join(base,found,'chrome-linux64/chrome') : undefined;
}

test('real virtual-authenticator Passkeys and encrypted ceremonies work across both runtimes', {skip:!reference||!candidate||!state||!config, timeout:240000}, async () => {
  const server = createServer((_request,result)=>{result.setHeader('content-type','text/html');result.end('<!doctype html><title>Passkey migration fixture</title>');});
  await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(5173,'127.0.0.1',ok);});
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({headless:true,executablePath:executable(),args:['--no-sandbox'],env:{...process.env,TMPDIR:join(root,'.temp')}});
    const context = await browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const authenticatorOptions = {protocol:'ctap2' as const,transport:'internal' as const,hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true};
    let {authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator',{options:authenticatorOptions});
    await page.goto(origin);
    let registrationOptions: Json | undefined;
    const matrix = reference===candidate ? [[reference!,reference!]] : [[reference!,reference!],[reference!,candidate!],[candidate!,reference!],[candidate!,candidate!]];
    for (const [begin,finish] of matrix) {
      const binding = await browserContext(begin!);
      const username = `passkey_${randomUUID().replace(/-/g,'').slice(0,12)}`;
      const email = `${username}@example.test`;
      const started = (await post(begin!,'/v1/registration-transactions',{username,display_name:'可莉 Passkey',email,email_verification_token:proof(email,binding),authenticator_label:'Chromium virtual key',locale:'en'},binding,201)).body as Transaction;
      const canonicalOptions = structuredClone(started.public_key);
      delete canonicalOptions.challenge; delete canonicalOptions.user.id; delete canonicalOptions.user.name;
      registrationOptions ??= canonicalOptions;
      assert.deepEqual(canonicalOptions,registrationOptions,'Registration options preserve the full public contract');
      const created = await credential(page,started.public_key,true);
      const completed = await post(finish!,`/v1/registration-transactions/${started.transaction_id}/completion`,{credential:created},{cookie:binding.cookie,csrf:started.csrf_token},201);
      const principal = completed.body.account.principal_id as string;
      const reused = await post(begin!,`/v1/registration-transactions/${started.transaction_id}/completion`,{credential:created},{cookie:binding.cookie,csrf:started.csrf_token},409);
      assert.equal(reused.body.error_code,'transaction_consumed');
      assert.ok(Array.isArray(completed.body.recovery_codes) && completed.body.recovery_codes.length===8);
      const oldSession = await authenticate(page,reference!,candidate!,created.id,principal);
      await authenticate(page,candidate!,reference!,created.id,principal);
      console.log(`Passkey registration ${begin===reference?'Rust':'TS'} → ${finish===reference?'Rust':'TS'}; both returning-sign-in directions passed`);
      if (begin!==finish || reference===candidate) {
        const sessionWire = oldSession.split('=')[1]!;
        const sessionBinding = {cookie:`${binding.cookie}; ${oldSession}`,csrf:createHmac('sha256','parity-csrf-pepper').update(sessionWire).digest('base64url')};
        const addition = (await post(begin!,'/v1/principals/self/authenticators/registration-transactions',{authenticator_label:'Additional virtual key'},sessionBinding,201)).body as Transaction;
        await cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId});
        ({authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator',{options:authenticatorOptions}));
        const addedCredential = await credential(page,addition.public_key,true);
        const added = await post(finish!,`/v1/registration-transactions/${addition.transaction_id}/completion`,{credential:addedCredential},{cookie:sessionBinding.cookie,csrf:addition.csrf_token},201);
        assert.equal(added.body.account.principal_id,principal);
        await authenticate(page,finish!,begin!,addedCredential.id,principal);
        console.log('Cross-runtime additional Passkey enrollment and sign-in passed');
      }
      if (begin!==finish || reference===candidate) {
        const recoveryBinding = await browserContext(begin!);
        const recovery = (await post(begin!,'/v1/recovery-transactions',{recovery_code:completed.body.recovery_codes[0],authenticator_label:'Recovered virtual key'},recoveryBinding,201)).body as Transaction;
        await cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId});
        ({authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator',{options:authenticatorOptions}));
        const recoveredCredential = await credential(page,recovery.public_key,true);
        const recovered = await post(finish!,`/v1/recovery-transactions/${recovery.transaction_id}/completion`,{credential:recoveredCredential},{cookie:recoveryBinding.cookie,csrf:recovery.csrf_token},201);
        assert.equal(recovered.body.account.principal_id,principal);
        await response(reference!,'/v1/me',401,{headers:{origin,cookie:oldSession}});
        await response(candidate!,'/v1/me',401,{headers:{origin,cookie:oldSession}});
        assert.equal(query(`SELECT COUNT(*) AS n FROM authenticators WHERE principal_id='${principal}' AND revoked_at IS NULL`)[0]!.n,1);
        assert.equal(query(`SELECT COUNT(*) AS n FROM authenticators WHERE principal_id='${principal}' AND credential_id=X'${Buffer.from(created.id,'base64url').toString('hex')}' AND revoked_at IS NOT NULL`)[0]!.n,1);
        await authenticate(page,finish!,begin!,recoveredCredential.id,principal);
        console.log(`Recovery ${begin===reference?'Rust':'TS'} → ${finish===reference?'Rust':'TS'} retained principal, revoked old keys and sessions; replacement key authenticated`);
      }
    }
  } finally {
    await browser?.close();
    await new Promise<void>(done=>server.close(()=>done()));
  }
});
