import { readFileSync } from 'node:fs';
import { createECDH } from 'node:crypto';
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const ref = 'pemqvaeqkrwoaeecjgez';
const base = 'https://api.supabase.com/v1/projects/' + ref;
let stage = 'local checks';
async function deploy() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { token, priv, pub } = JSON.parse(input);
  if (!token || !priv) throw Error();
  const k = createECDH('prime256v1');
  k.setPrivateKey(Buffer.from(priv, 'base64url'));
  if (k.getPublicKey().toString('base64url') !== pub) throw Error();
  const edge = read('../supabase/functions/dispatch-push/index.js')
    .replace(/import .*runPushCycle.*;/, () => read('core.mjs'))
    .replace('if (import.meta.main) Deno.serve', 'Deno.serve');
  if (edge.includes('../') || !edge.includes('function runPushCycle')) throw Error();
  const sql = read('../supabase/event-push.sql');
  if (!sql.includes(ref)) throw Error();
  async function api(path, data) {
    const multipart = data instanceof FormData;
    const res = await fetch(base + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
      headers: {
        Authorization: 'Bearer ' + token,
        ...(multipart ? {} : { 'content-type': 'application/json' }),
      },
      body: multipart ? data : JSON.stringify(data),
    });
    if (!res.ok) throw Error(String(res.status));
    const raw = await res.text();
    return raw ? JSON.parse(raw) : null;
  }
  stage = 'database prerequisites and Vault';
  const [row] = await api('/database/query', {
    query: `
 do $$ begin
 if to_regprocedure('public.my_shift_status(timestamptz)') is null then raise exception 'missing shift migration'; end if;
 if not exists(select from vault.secrets where name='dispatch_hook_v1') then
 perform vault.create_secret(replace(gen_random_uuid()::text||gen_random_uuid()::text,'-',''),'dispatch_hook_v1');
 end if;
 end $$;
 select decrypted_secret as hook, to_regprocedure('tracker_private.dispatch_radio(text,text)') is not null as radio_installed from vault.decrypted_secrets where name='dispatch_hook_v1';`,
  });
  if (!/^[a-f0-9]{64}$/.test(row.hook)) throw Error();
  stage = 'function secrets';
  await api(
    '/secrets',
    Object.entries({ DISPATCH_HOOK_SECRET: row.hook, DISPATCH_PRIVATE_KEY: priv, DISPATCH_PUBLIC_KEY: pub })
      .map(([name, value]) => ({ name, value })),
  );
  stage = 'Edge Function deployment';
  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify({ name: 'dispatch-push', entrypoint_path: 'index.js', verify_jwt: false })], {
      type: 'application/json',
    }),
    'metadata.json',
  );
  form.append('file', new Blob([edge], { type: 'application/javascript' }), 'index.js');
  await api('/functions/deploy?slug=dispatch-push', form);
  stage = 'authenticated no-send probe';
  let ready = false;
  for (let n = 0; n < 10 && !ready; n++) {
    await new Promise((r) => setTimeout(r, 2500));
    const res = await fetch('https://' + ref + '.supabase.co/functions/v1/dispatch-push', {
      method: 'POST',
      redirect: 'error',
      headers: { 'x-dispatch-hook': row.hook, 'x-dispatch-probe': '1' },
      signal: AbortSignal.timeout(15000),
    });
    ready = res.ok && (await res.json()).ready === true;
  }
  if (!ready) throw Error();
  stage = 'database webhook probe';
  const [probe] = await api('/database/query', {query: `
    create extension if not exists pg_net;
    select net.http_post(
      url:='https://pemqvaeqkrwoaeecjgez.supabase.co/functions/v1/dispatch-push',
      headers:=jsonb_build_object('Content-Type','application/json','x-dispatch-hook',decrypted_secret,'x-dispatch-probe','1'),
      body:='{}'::jsonb,timeout_milliseconds:=15000) as request_id
    from vault.decrypted_secrets where name='dispatch_hook_v1';`});
  if(!/^\d+$/.test(probe.request_id)) throw Error();
  let connected=false;
  for(let n=0;n<10;n++){
    await new Promise(r=>setTimeout(r,2000));
    const [result]=await api('/database/query',{query:
      'select status_code from net._http_response where id='+probe.request_id+' limit 1'});
    if(result){ connected=result.status_code===200;break; }
  }
  if(!connected) throw Error();
  if (!row.radio_installed) {
  stage = 'database triggers';
  await api('/database/query', { query: sql });
  stage = 'radio notification migration';
  await api('/database/query',{query:read('../supabase/dispatch-radio.sql')});
  }
  stage = 'unread and driver transition migration';
  await api('/database/query',{query:read('../supabase/message-events.sql')});
  stage = 'verify triggers';
  const [check] = await api('/database/query', {
    query:
      "select count(*) as installed from pg_trigger where tgname in ('dispatch_push_created','dispatch_push_changed','dispatch_push_message','dispatch_driver_transition') and tgenabled='O' and tgfoid='tracker_private.wake_dispatch_push()'::regprocedure",
  });
  if (Number(check.installed) !== 4) throw Error();
  console.log('Unread and driver alerts ready. All four triggers are enabled.');
}
deploy().catch((e) => {
  console.error('Setup stopped at ' + stage + (/^\d{3}$/.test(e.message) ? ' (HTTP ' + e.message + ')' : ''));
  process.exitCode = 1;
});
