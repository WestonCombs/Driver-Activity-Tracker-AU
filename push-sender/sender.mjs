import {pathToFileURL} from 'node:url';

export function safeEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[^\x21-\x7e]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      url.pathname !== '/' && (['fcm.googleapis.com', 'updates.push.services.mozilla.com'].includes(url.hostname) ||
      /^(?:[a-z0-9-]+\.)*(?:notify\.windows\.com|push\.apple\.com)$/.test(url.hostname));
  } catch { return false; }
}

// Dependency injection makes this testable without credentials, services or actual pushes.
const isReport = event => event.kind === 'requests' && String(event.event_id).startsWith('report:');
export async function runPushCycle({rpc, send}) {
  const claimed = await rpc('claim_dispatch_push', {});
  const groups = new Map();
  const totals = {claimed: claimed.length, sent: 0, skipped: 0, expired: 0, failed: 0};
  for (const event of claimed) {
    if (!['requests','messages'].includes(event.kind)) continue;
    const key = `${event.subscription_id}:${event.kind}:${isReport(event)?event.event_id:"queue"}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  for (const events of groups.values()) {
    let delivery;
    const first = events[0];
    try {
      // Even if the first event was read/revoked, another event may remain eligible.
      for (const event of events) {
        delivery = await rpc('dispatch_push_delivery', {p_subscription: event.subscription_id, p_kind: event.kind, p_event: event.event_id});
        if (delivery) break;
      }
      if (!delivery || !safeEndpoint(delivery.endpoint) || !/^[0-9a-f-]{36}$/i.test(delivery.user_id) ||
          !/^[A-Za-z0-9_-]{87}=?$/.test(delivery.keys?.p256dh || '') || !/^[A-Za-z0-9_-]{22}={0,2}$/.test(delivery.keys?.auth || '')) {
        totals.skipped++; continue;
      }
      const {endpoint, keys, expires} = delivery;
      if (!Number.isFinite(expires) || expires <= Date.now()) { totals.skipped++; continue; }
      const data = JSON.stringify({expires, ...(isReport(first) ? {report:true} : {}), type: first.kind, tag: `dispatch-${first.kind}:${delivery.user_id}`});
      await send({endpoint, keys}, data, {TTL: Math.min(60, Math.max(0, Math.floor((expires-Date.now())/1000))), urgency: 'normal', timeout: 10000});
      totals.sent++;
    } catch (error) {
      if (delivery && [404,410].includes(error.statusCode)) {
        try {
          await rpc('expire_dispatch_push', {p_subscription: first.subscription_id, p_endpoint: delivery.endpoint});
          totals.expired++;
        } catch { totals.failed++; }
      } else totals.failed++;
    }
  }
  return totals;
}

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
