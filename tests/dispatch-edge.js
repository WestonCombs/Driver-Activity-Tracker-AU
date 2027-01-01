import { makeHandler } from '../supabase/functions/dispatch-push/index.js';
import webpush from 'npm:web-push@3.6.7';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
const keys = webpush.generateVAPIDKeys(), device = webpush.generateVAPIDKeys();
const env = {
  DISPATCH_HOOK_SECRET: 'a'.repeat(64),
  SUPABASE_URL: 'https://example.org',
  SUPABASE_SERVICE_ROLE_KEY: 'mock',
  DISPATCH_PUBLIC_KEY: keys.publicKey,
  DISPATCH_PRIVATE_KEY: keys.privateKey,
};
const req = (headers = {}) =>
  new Request('https://example.org', {
    method: 'POST',
    headers: { 'x-dispatch-hook': env.DISPATCH_HOOK_SECRET, ...headers },
  });
Deno.test('reject public calls and probe without claiming events', async () => {
  let calls = 0;
  const handle = makeHandler((k) => env[k], async (url) => {
    assert(url.endsWith('/dispatch_push_delivery'));
    calls++;
    return Response.json(null);
  });
  assert.equal((await handle(req({ 'x-dispatch-hook': '0'.repeat(64) }))).status, 403);
  assert.equal((await handle(req({ 'x-dispatch-probe': '1' }))).status, 200);
  assert.equal(calls, 1);
});
Deno.test('one job, 25 encrypted deliveries, no real network', async () => {
  let sent = 0;
  const handle = makeHandler((k) => env[k], async (url, opts) => {
    if (url.endsWith('/claim_dispatch_push')) {
      return Response.json(
        Array.from({ length: 25 }, (_, i) => ({ subscription_id: i, kind: 'requests', event_id: '1' })),
      );
    }
    if (url.endsWith('/dispatch_push_delivery')) {
      return Response.json({
        user_id: crypto.randomUUID(),
        expires: Date.now() + 60000,
        endpoint: 'https://fcm.googleapis.com/fcm/send/' + crypto.randomUUID(),
        keys: { p256dh: device.publicKey, auth: randomBytes(16).toString('base64url') },
      });
    }
    assert(url.startsWith('https://fcm.googleapis.com/'));
    assert(!opts.headers.apikey);
    assert(opts.headers.Authorization.startsWith('vapid '));
    assert(opts.body.byteLength > 100);
    sent++;
    return new Response(null, { status: 201 });
  });
  assert.deepEqual(await (await handle(req())).json(), { sent: 25, failed: 0 });
  assert.equal(sent, 25);
});
