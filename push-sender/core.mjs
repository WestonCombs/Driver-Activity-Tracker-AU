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
  const totals = { claimed: claimed.length, sent: 0, skipped: 0, expired: 0, failed: 0 };
  // Jobs need independent text and tags even when a single wake-up claims several.
  const queue = claimed.values();
  async function worker() {
    for (const first of queue) {
      if (!['requests', 'messages'].includes(first.kind)) continue;
      let delivery;
      try {
        delivery = await rpc('dispatch_push_delivery', {
          p_subscription: first.subscription_id,
          p_kind: first.kind,
          p_event: first.event_id,
        });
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
          ...(delivery.radio ? {radio:{job:delivery.radio.job,title:delivery.radio.title,body:delivery.radio.body}} : {}),
          ...(isReport(first) ? { report: true } : {}),
          ...(first.kind==='messages' && /^driver:\d+$/.test(first.event_id)?{assignment:first.event_id.slice(7)}:{}),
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
  await Promise.all(Array.from({ length: Math.min(8, claimed.length) }, worker));
  return totals;
}
