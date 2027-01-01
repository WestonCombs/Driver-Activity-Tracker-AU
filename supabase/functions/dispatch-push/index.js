import webpush from 'npm:web-push@3.6.7';
import { timingSafeEqual } from 'node:crypto';
import { runPushCycle } from '../../../push-sender/core.mjs';

export function makeHandler(env, request = fetch) {
  return async (req) => {
    const secret = env('DISPATCH_HOOK_SECRET');
    const token = req.headers.get('x-dispatch-hook') || '';
    if (
      req.method !== 'POST' || !secret || !/^[a-f0-9]{64}$/.test(token) ||
      secret.length !== 64 || !timingSafeEqual(BufferFrom(token), BufferFrom(secret))
    ) {
      return new Response(null, { status: 403 });
    }
    try {
      const url = env('SUPABASE_URL');
      const key = env('SUPABASE_SERVICE_ROLE_KEY');
      const vapid = {
        subject: url,
        publicKey: env('DISPATCH_PUBLIC_KEY'),
        privateKey: env('DISPATCH_PRIVATE_KEY'),
      };
      if (!key || !url) throw Error();
      webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
      async function rpc(name, args) {
        const res = await request(url + '/rest/v1/rpc/' + name, {
          method: 'POST',
          headers: { apikey: key, authorization: 'Bearer ' + key, 'content-type': 'application/json' },
          body: JSON.stringify(args),
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw Error();
        const body = await res.text();
        return body ? JSON.parse(body) : null;
      }
      if (req.headers.get('x-dispatch-probe') === '1') {
        await rpc('dispatch_push_delivery', { p_subscription: -1, p_kind: 'requests', p_event: 'probe' });
        return Response.json({ ready: true });
      }
      async function send(sub, data, options) {
        const packet = webpush.generateRequestDetails(sub, data, {
          TTL: options.TTL,
          urgency: 'high',
          vapidDetails: vapid,
        });
        const res = await request(packet.endpoint, {
          method: 'POST',
          headers: packet.headers,
          body: packet.body,
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        await res.body?.cancel();
        if (!res.ok) throw Object.assign(Error(), { statusCode: res.status });
      }
      let count = 0, failed = 0;
      for (let i = 0; i < 4; i++) {
        const totals = await runPushCycle({ rpc, send });
        count += totals.sent;
        failed += totals.failed;
        if (totals.claimed < 100) break;
      }
      if (failed) console.warn('Dispatch failed attempts', failed);
      return Response.json({ sent: count, failed });
    } catch {
      console.error('Dispatch configuration or RPC failed');
      return new Response(null, { status: 503 });
    }
  };
}
function BufferFrom(s) {
  return new TextEncoder().encode(s);
}
if (import.meta.main) Deno.serve(makeHandler((k) => Deno.env.get(k)));
