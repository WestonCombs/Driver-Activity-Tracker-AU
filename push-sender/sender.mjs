import {pathToFileURL} from 'node:url';

import {runPushCycle} from './core.mjs';
export {runPushCycle,safeEndpoint} from './core.mjs';

async function main() {
  // No credentials or real delivery unless an operator explicitly configures AND enables the sender.
  if (!process.argv.includes('--send') || process.env.DISPATCH_PUSH_ENABLED !== 'true') {
    console.log('Dispatch Push sender is disabled; no credentials were read or notifications sent.');
    return;
  }
  const {SUPABASE_URL, SUPABASE_SERVER_KEY, VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY} = process.env;
  if (![SUPABASE_URL,SUPABASE_SERVER_KEY,VAPID_SUBJECT,VAPID_PUBLIC_KEY,VAPID_PRIVATE_KEY].every(Boolean)) {
    throw new Error('Sender configuration is incomplete.');
  }
  const origin = new URL(SUPABASE_URL);
  if (origin.protocol !== 'https:' || origin.username || origin.password) throw new Error('Invalid Supabase origin.');
  const webpush = (await import('web-push')).default;
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const rpc = async (name, args) => {
    const headers = {'apikey': SUPABASE_SERVER_KEY, 'content-type': 'application/json'};
    if (!SUPABASE_SERVER_KEY.startsWith('sb_secret_')) headers.authorization = `Bearer ${SUPABASE_SERVER_KEY}`;
    const response = await fetch(new URL('/rest/v1/rpc/' + name, origin), {
      method:'POST', headers, body:JSON.stringify(args), redirect:'error', signal:AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error('Sender database request failed.');
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  };
  console.log(JSON.stringify(await runPushCycle({rpc, send: (...args) => webpush.sendNotification(...args)})));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('Dispatch Push sender failed; inspect server configuration.'); process.exitCode = 1; });
}
