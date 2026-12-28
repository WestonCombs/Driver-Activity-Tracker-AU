import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHmac, randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import worker from './worker.mjs';

if (process.argv.length !== 3 || process.argv[2] !== '--run-disposable-loopback') {
  console.error('Read README.md before running. Explicit flag required: --run-disposable-loopback');
  process.exit(2);
}
const bundle = fileURLToPath(new URL('.', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|windir|temp|tmp|home|userprofile|appdata|localappdata|ld_library_path)$/i.test(key)));
for (const bin of ['initdb', 'pg_ctl', 'psql', 'postgrest']) {
  const check = spawnSync(bin, ['--version'], {env, encoding:'utf8'});
  if (check.error || check.status !== 0) throw Error('Missing or incompatible executable: '+bin);
}
const dir = mkdtempSync(join(tmpdir(), 'dispatch-backend-fixture-'));
console.log('Disposable PostgreSQL workspace: '+dir);
const data = join(dir,'pgdata');
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
async function loopbackPort() {
  const server=createServer();
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  const {port}=server.address();
  await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  return port;
}
function command(bin,args) {
  const out=spawnSync(bin,args,{cwd:bundle,env,stdio:'inherit'});
  if (out.error || out.status!==0) throw Error(bin+' failed');
}
const pgPort = await loopbackPort();
let restPort = await loopbackPort();
while (restPort===pgPort) restPort=await loopbackPort();
const rest = 'http://127.0.0.1:'+restPort;
const jwtSecret = randomBytes(48).toString('hex');
const origin = 'https://dispatch-fixture.invalid';
const gatewaySecret = 'fixture-gateway-local-only';
const actor = (n,prefix) => prefix+'0000000-0000-4000-8000-'+String(n).padStart(12,'0');
function token(n,role='authenticated') {
  const header=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');
  const payload=Buffer.from(JSON.stringify({
    role,sub:actor(n,'1'),session_id:actor(n,'2'),exp:Math.floor(Date.now()/1000)+600
  })).toString('base64url');
  const base=header+'.'+payload;
  return base+'.'+createHmac('sha256',jwtSecret).update(base).digest('base64url');
}
const nativeFetch=globalThis.fetch;
globalThis.fetch=(input,options)=>{
  const url=new URL(input);
  if(url.origin!==rest || !url.pathname.startsWith('/rest/v1/rpc/')) throw Error('Non-fixture upstream refused');
  // The real Worker uses the Supabase /rest/v1 prefix. Bare PostgREST exposes /rpc directly.
  return nativeFetch(rest+url.pathname.slice('/rest/v1'.length)+url.search,{
    ...options,signal:AbortSignal.timeout(4000)
  });
};
async function rpc(name,{who,role,method='POST',body={},source=origin,cloudflare=true,withIp=true}={}) {
  const headers = new Headers({Origin:source,'Content-Type':'application/json'});
  if (withIp) headers.set('CF-Connecting-IP','192.0.2.17');
  if (who!==undefined) headers.set('Authorization','Bearer '+token(who,role));
  return worker.fetch({url:origin+'/rest/v1/rpc/'+name,method,headers,cf:cloudflare,body:JSON.stringify(body)},
    {APP_ORIGIN:origin,SUPABASE_URL:rest,GATEWAY_SECRET:gatewaySecret});
}
async function events(name,who) {
  const res=await rpc(name,{who});
  assert.equal(res.status,200,name+' for actor '+who);
  const rows=await res.json();
  for(const row of rows) assert.deepEqual(Object.keys(row).sort(),['event_id','occurred_at']);
  return rows;
}
let postgresStarted=false;
let postgrest;
try {
  command('initdb',['-D',data,'-U','fixture_owner','--auth=trust','--no-locale','--encoding=UTF8']);
  command('pg_ctl',['start','-D',data,'-l',join(dir,'postgres.log'),'-o',
    '-h 127.0.0.1 -p '+pgPort,'-w','-t','20']);
  postgresStarted=true;
  const psqlArgs=['-X','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',String(pgPort),'-U','fixture_owner','-d','postgres'];
  command('psql',[...psqlArgs,'-f','bootstrap.sql']);
  command('psql',[...psqlArgs,'-f','assertions.sql']);

  postgrest=spawn('postgrest',[],{env:{...env,
    PGRST_DB_URI:'postgresql://fixture_rest@127.0.0.1:'+pgPort+'/postgres',
    PGRST_DB_SCHEMAS:'public',PGRST_DB_ANON_ROLE:'anon',PGRST_JWT_SECRET:jwtSecret,
    PGRST_SERVER_HOST:'127.0.0.1',PGRST_SERVER_PORT:String(restPort)},
    stdio:'ignore',windowsHide:true});
  let startupError;
  postgrest.on('error',e=>{startupError=e;});
  let ready=false;
  for(let i=0;i<50;i++) {
    if(startupError || postgrest.exitCode!==null) break;
    try {
      const response=await nativeFetch(rest+'/',{signal:AbortSignal.timeout(500)});
      if(response.ok) {ready=true;break;}
    } catch {}
    await sleep(100);
  }
  assert(ready,'PostgREST fixture did not start');
  // Check reload against a running process, in addition to the migration notification.
  command('psql',[...psqlArgs,'-c',"NOTIFY pgrst, 'reload schema'"]);
  const requests='dispatch_request_alerts', messages='dispatch_message_alerts', send='send_dispatch_message';
  for(const name of [requests,messages,send]) {
    assert.equal((await rpc(name,{method:'OPTIONS'})).status,204);
    assert.equal((await rpc(name,{method:'GET'})).status,405);
    assert.equal((await rpc(name,{source:'https://wrong-fixture.invalid'})).status,403);
    assert.equal((await rpc(name,{cloudflare:false})).status,503);
    assert.equal((await rpc(name,{withIp:false})).status,503);
    const body = name === send ? {p_id:108,p_body:'Anonymous synthetic message',p_private:false} : {};
    const deniedAnonymous = await rpc(name,{body});
    assert([401,403,404].includes(deniedAnonymous.status),name+' rejects anonymous request');
  }
  assert.equal((await rpc('unlisted_fixture_rpc',{who:2})).status,404);
  const driver=await events(requests,2);
  assert.deepEqual(driver.map(row=>row.event_id.split(':')[0]).sort(),['101','107']);
  const patrol=await events(requests,3);
  assert.deepEqual(patrol.map(row=>row.event_id.split(':')[0]).sort(),['102','104','105','107']);
  assert.deepEqual(await events(requests,1),[]);
  assert.deepEqual(await events(requests,6),[]);
  const denied=await rpc(requests,{who:7});
  assert.equal(denied.status,400);
  const direct=await nativeFetch(rest+'/rpc/'+requests,{method:'POST',headers:{
    'Content-Type':'application/json',Authorization:'Bearer '+token(2)},body:'{}'});
  assert.equal(direct.status,400,'missing trusted gateway context rejected');

  const message={p_id:108,p_body:'Synthetic HTTP conversation',p_private:false};
  assert.equal((await rpc(send,{who:8,body:message})).status,403);
  assert.equal((await rpc(send,{who:1,body:message})).status,204);
  assert.deepEqual(await events(messages,1),[]);
  assert.deepEqual(await events(messages,8),[]);
  const received=await events(messages,2);
  assert.equal(received.length,1);
  assert.deepEqual(await events(messages,3),received);
  assert.equal((await rpc('read_job_messages',{who:2,body:{p_id:108,p_through:Number(received[0].event_id)}})).status,204);
  assert.deepEqual(await events(messages,2),[]);
  console.log('PASS local Worker adapter, PostgREST, SQL access and read receipt checks');
} finally {
  postgrest?.kill();
  if(postgresStarted) command('pg_ctl',['stop','-D',data,'-m','fast','-w','-t','20']);
  console.log('Disposable PostgreSQL files and any logs retained at '+dir);
}
