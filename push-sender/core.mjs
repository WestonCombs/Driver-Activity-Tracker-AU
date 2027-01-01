export function safeEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[^\x21-\x7e]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      url.pathname !== '/' &&
      (['fcm.googleapis.com', 'updates.push.services.mozilla.com'].includes(url.hostname) ||
        /^(?:[a-z0-9-]+\.)*(?:notify\.windows\.com|push\.apple\.com)$/.test(url.hostname));
  } catch {
    return false;
  }
}

// Dependency injection makes this testable without credentials, services or actual pushes.
const isReport = (event) => event.kind === 'requests' && String(event.event_id).startsWith('report:');
export async function runPushCycle({ rpc, send }) {
  const claimed = await rpc('claim_dispatch_push', {});
  const groups = new Map();
  const totals = { claimed: claimed.length, sent: 0, skipped: 0, expired: 0, failed: 0 };
  for (const event of claimed) {
    if (!['requests', 'messages'].includes(event.kind)) continue;
    const key = `${event.subscription_id}:${event.kind}:${isReport(event) ? event.event_id : 'queue'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  const queue = groups.values();
  async function worker() {
    for (const events of queue) {
      let delivery;
      const first = events[0];
      try {
        // Even if the first event was read/revoked, another event may remain eligible.
        for (const event of events) {
          delivery = await rpc('dispatch_push_delivery', {
            p_subscription: event.subscription_id,
            p_kind: event.kind,
            p_event: event.event_id,
          });
          if (delivery) break;
        }
        if (
          !delivery || !safeEndpoint(delivery.endpoint) || !/^[0-9a-f-]{36}$/i.test(delivery.user_id) ||
          !/^[A-Za-z0-9_-]{87}=?$/.test(delivery.keys?.p256dh || '') ||
          !/^[A-Za-z0-9_-]{22}={0,2}$/.test(delivery.keys?.auth || '')
        ) {
          totals.skipped++;
          continue;
        }
        const { endpoint, keys, expires } = delivery;
        if (!Number.isFinite(expires) || expires <= Date.now()) {
          totals.skipped++;
          continue;
        }
        const data = JSON.stringify({
          expires,
          ...(isReport(first) ? { report: true } : {}),
          type: first.kind,
          tag: `dispatch-${first.kind}:${delivery.user_id}`,
        });
        await send({ endpoint, keys }, data, {
          TTL: Math.min(60, Math.max(0, Math.floor((expires - Date.now()) / 1000))),
          urgency: 'normal',
          timeout: 10000,
        });
        totals.sent++;
      } catch (error) {
        if (delivery && [404, 410].includes(error.statusCode)) {
          try {
            await rpc('expire_dispatch_push', {
              p_subscription: first.subscription_id,
              p_endpoint: delivery.endpoint,
            });
            totals.expired++;
          } catch {
            totals.failed++;
          }
        } else totals.failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, groups.size) }, worker));
  return totals;
}
