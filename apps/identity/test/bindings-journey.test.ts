/** Real workerd/D1 interoperability for provider bindings and protected PKCE state.
 * Run after npm run build:identity: node --test apps/identity/test/bindings-journey.test.ts
 */
import assert from 'node:assert/strict';
import {createHmac, generateKeyPairSync, randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {test} from 'node:test';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

const root=resolve(import.meta.dirname,'../../..');
const provider={provider_id:'fixture',display_name:'Fixture Provider',issuer:'https://provider.example',discovery_endpoint:'https://provider.example/discovery',authorization_endpoint:'https://provider.example/authorize',token_endpoint:'https://provider.example/token',jwks_uri:'https://provider.example/jwks',client_id:'binding-fixture-client',client_secret_binding:'BINDING_PROVIDER_FIXTURE_CLIENT_SECRET',scope:'openid profile',allowed_signing_algorithms:['RS256'],policy_revision:1,authentication_enabled:true,enabled:true};
const origin='http://localhost:5173',issuer='https://identity.example';
const sessionWire='provider-binding-fixed-passkey-session';
const csrf=createHmac('sha256','binding-csrf-pepper').update(sessionWire).digest('base64url');
const bytes=(value:Buffer):ArrayBuffer=>value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength) as ArrayBuffer;
const includeReference=process.env.IDENTITY_BINDING_CANDIDATE_ONLY!=='1';

function modules(directory:string):Array<{type:'ESModule'|'CompiledWasm';path:string}> {
  return [{type:'ESModule',path:join(directory,'index.js')},...readdirSync(directory).filter(file=>file.endsWith('.wasm')).map(file=>({type:'CompiledWasm' as const,path:join(directory,file)}))];
}

test('provider binding cross-language PKCE roundtrips and revocation in workerd/D1',async()=>{
  mkdirSync(join(root,'.temp'),{recursive:true});
  const state=mkdtempSync(join(root,'.temp/binding-journey-'));
  console.log(`Binding journey evidence: ${state}`);
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const privateJwk=privateKey.export({format:'jwk'}),publicJwk={...publicKey.export({format:'jwk'}),kid:'binding-fixture-key',alg:'RS256',use:'sig'};
  const bindings={ISSUER:issuer,LOGIN_ORIGIN:origin,ACCOUNT_ORIGIN:'https://account.example',ENVIRONMENT:'development',SESSION_PEPPER:'binding-session-pepper',CSRF_PEPPER:'binding-csrf-pepper',TRANSACTION_PEPPER:'binding-transaction-pepper',BINDING_PKCE_AEAD_KEY_V1:'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',BINDING_PROVIDERS_JSON:JSON.stringify({providers:[provider]}),BINDING_PROVIDER_FIXTURE_CLIENT_SECRET:'fixture-provider-secret',OAUTH_ENABLED:'false',PUBLIC_JWKS:'{"keys":[]}'};
  const candidate=join(root,'dist/identity'),reference=join(root,'legacy/crates/identity-worker/build');
  const implementations: [string,string][]=[['candidate',candidate]];
  if(includeReference) implementations.push(['reference',reference]);
  const mf=new Miniflare(convertV4MiniflareOptions({
    persist:state,
    workers:[
      ...implementations.map(([name,directory])=>({name,modulesRoot:directory,modules:modules(directory),compatibilityDate:'2026-09-15',bindings,d1Databases:{DB:'provider-binding-fixture'},outboundService:'provider'})),
      {name:'provider',compatibilityDate:'2026-09-15',bindings:{PRIVATE_JWK:privateJwk,PUBLIC_JWK:publicJwk},modules:[{type:'ESModule',path:join(state,'provider.mjs'),contents:`
        const encode = value => btoa(String.fromCharCode(...value)).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
        export default {async fetch(request,env) {
          const path=new URL(request.url).pathname;
          if(path==='/discovery') return Response.json({issuer:'https://provider.example',authorization_endpoint:'https://provider.example/authorize',token_endpoint:'https://provider.example/token',jwks_uri:'https://provider.example/jwks',id_token_signing_alg_values_supported:['RS256']});
          if(path==='/jwks') return Response.json({keys:[env.PUBLIC_JWK]});
          if(path!=='/token') return new Response('Unexpected provider request',{status:404});
          if(request.headers.get('authorization')!=='Basic '+btoa('binding-fixture-client:fixture-provider-secret')) return Response.json({error:'invalid_client'},{status:401});
          const fields=new URLSearchParams(await request.text());
          const code=JSON.parse(atob(fields.get('code')));
          const encoder=new TextEncoder();
          const challenge=encode(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(fields.get('code_verifier')))));
          if(challenge!==code.challenge || fields.get('redirect_uri')!=='https://identity.example/v1/binding-transactions/callback') return Response.json({error:'invalid_grant'},{status:400});
          const now=Math.floor(Date.now()/1000);
          const input=encode(encoder.encode(JSON.stringify({alg:'RS256',kid:env.PUBLIC_JWK.kid,typ:'JWT'})))+'.'+encode(encoder.encode(JSON.stringify({iss:'https://provider.example',aud:'binding-fixture-client',sub:code.subject,nonce:code.nonce,iat:now,exp:now+120})));
          const key=await crypto.subtle.importKey('jwk',env.PRIVATE_JWK,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['sign']);
          const signature=encode(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',key,encoder.encode(input))));
          return Response.json({id_token:input+'.'+signature});
        }};
      `}]},
    ],
  }));
  try {
    const db=await mf.getD1Database('DB','candidate');
    for(const file of readdirSync(join(root,'migrations')).filter(file=>/^\d{4}.*\.sql$/.test(file)).sort()) {
      const sql=readFileSync(join(root,'migrations',file),'utf8').split('\n').map(line=>line.replace(/--.*$/,'').trim()).filter(Boolean).join(' ');
      await db.exec(sql);
    }
    const time=Math.floor(Date.now()/1000),principal=randomUUID(),authenticator=randomUUID(),session=randomUUID();
    await db.batch([
      db.prepare("INSERT INTO principals(principal_id,kind,webauthn_user_handle,created_at,updated_at,state_changed_at) VALUES(?1,'human',randomblob(32),?2,?2,?2)").bind(principal,time),
      db.prepare("INSERT INTO human_profiles(principal_id,display_name,locale,created_at,updated_at) VALUES(?1,'Binding Journey','en',?2,?2)").bind(principal,time),
      db.prepare("INSERT INTO authenticators(authenticator_id,principal_id,credential_id,public_key_cose,aaguid,backup_eligible,backup_state,label,created_at) VALUES(?1,?2,randomblob(32),randomblob(32),zeroblob(16),0,0,'Fixture Key',?3)").bind(authenticator,principal,time),
      db.prepare("INSERT INTO identity_sessions(session_id,session_digest,principal_id,authenticator_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES(?1,?2,?3,?4,'passkey','[\"hwk\",\"user\"]','urn:moesegfault:acr:passkey-uv',?5,?5,?6,?7)").bind(session,bytes(createHmac('sha256','binding-session-pepper').update(sessionWire).digest()),principal,authenticator,time,time+43200,time+2592000),
      db.prepare("INSERT INTO binding_providers(provider_id,issuer,display_name,authorization_endpoint,token_endpoint,jwks_uri,client_id,scope,policy_revision,authentication_enabled,state,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,1,1,'enabled',?9,?9)").bind(provider.provider_id,provider.issuer,provider.display_name,provider.authorization_endpoint,provider.token_endpoint,provider.jwks_uri,provider.client_id,provider.scope,time),
    ]);
    const workers={reference:includeReference?await mf.getWorker('reference'):undefined,candidate:await mf.getWorker('candidate')};
    const headers={origin,cookie:`__Host-identity_session=${sessionWire}`,'x-moesegfault-csrf':csrf};
    const journeys: [keyof typeof workers,keyof typeof workers,string][]=[['candidate','candidate','typescript-native']];
    if(includeReference) journeys.push(['reference','candidate','legacy-start'],['candidate','reference','typescript-start']);
    for(const [startName,finishName,subject] of journeys) {
      const startWorker=workers[startName],finishWorker=workers[finishName],idempotency=`binding-journey-${subject}`;
      assert.ok(startWorker && finishWorker);
      const start=()=>startWorker.fetch(`${issuer}/v1/binding-transactions`,{method:'POST',headers:{...headers,'content-type':'application/json','idempotency-key':idempotency},body:JSON.stringify({provider_id:provider.provider_id})});
      const first=await start(),firstText=await first.text();assert.equal(first.status,201,firstText);const created=JSON.parse(firstText);
      const second=await start();assert.equal(second.status,201,await second.clone().text());assert.deepEqual(await second.json(),created);
      const authorize=new URL(created.authorization_uri);assert.equal(authorize.searchParams.get('code_challenge_method'),'S256');
      const row=await db.prepare('SELECT pkce_verifier_nonce,state FROM binding_transactions WHERE transaction_id=?1').bind(created.transaction_id).first<{pkce_verifier_nonce:number[];state:string}>();assert.equal(row!.pkce_verifier_nonce.length,24);assert.equal(row!.state,'pending');
      const code=Buffer.from(JSON.stringify({subject,nonce:authorize.searchParams.get('nonce'),challenge:authorize.searchParams.get('code_challenge')})).toString('base64');
      const callback=new URL(`${issuer}/v1/binding-transactions/callback`);callback.search=new URLSearchParams({state:authorize.searchParams.get('state')!,code,iss:provider.issuer}).toString();
      const finished=await finishWorker.fetch(callback,{redirect:'manual'});const finishedText=await finished.text();
      if(finishName==='reference') {
        // The archived Rust commits successfully, then mutates immutable Response.redirect headers.
        // Keep this observable legacy defect explicit; candidate callbacks must complete with 303.
        assert.equal(finished.status,500,finishedText);assert.equal(JSON.parse(finishedText).error_code,'internal_error');
      } else {
        assert.equal(finished.status,303,finishedText);assert.equal(finished.headers.get('location'),`${origin}/account/bindings?binding=success`);
      }
      const bound=await db.prepare('SELECT binding_id,authentication_enabled FROM identity_bindings WHERE principal_id=?1 AND subject=?2 AND revoked_at IS NULL').bind(principal,subject).first<{binding_id:string;authentication_enabled:number}>();assert.ok(bound);assert.equal(bound.authentication_enabled,1);
      assert.equal((await db.prepare('SELECT state FROM binding_transactions WHERE transaction_id=?1').bind(created.transaction_id).first<{state:string}>())!.state,'consumed_success');
      assert.equal((await finishWorker.fetch(callback,{redirect:'manual'})).status,404);
      const federatedId=randomUUID();
      await db.prepare("INSERT INTO identity_sessions(session_id,session_digest,principal_id,binding_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES(?1,randomblob(32),?2,?3,'federated','[\"federated\"]','urn:moesegfault:acr:federated',?4,?4,?5,?6)").bind(federatedId,principal,bound.binding_id,time,time+43200,time+2592000).run();
      const revoke=()=>finishWorker.fetch(`${issuer}/v1/principals/self/bindings/${bound.binding_id}`,{method:'DELETE',headers:{...headers,'idempotency-key':`binding-revoke-${subject}`}});
      const revoked=await revoke();assert.equal(revoked.status,204,await revoked.text());assert.equal((await revoke()).status,204);
      assert.equal((await db.prepare('SELECT revocation_reason FROM identity_sessions WHERE session_id=?1').bind(federatedId).first<{revocation_reason:string}>())!.revocation_reason,'binding_revoked');
      console.log(`PASS ${startName} start -> ${finishName} callback: persisted legacy PKCE, provider RS256 verification, atomic consume, replay rejection and binding/federated-session revoke${finishName==='reference' ? ' (known legacy post-commit redirect defect: HTTP 500)' : ''}`);
    }
    const audit=await db.prepare('SELECT event_name,count(*) AS count FROM security_audit_events GROUP BY event_name ORDER BY event_name').all();
    assert.deepEqual(audit.results,[{event_name:'identity.binding.created',count:journeys.length},{event_name:'identity.binding.revoked',count:journeys.length}]);
    assert.equal(await db.prepare('SELECT count(*) FROM audit_archive_outbox').first<number>('count(*)'),journeys.length*2);
  } finally {await mf.dispose();}
});
