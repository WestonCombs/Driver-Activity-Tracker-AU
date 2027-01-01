self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let data;
    try { data = event.data?.json(); } catch { return; }
    const bodies = {requests: 'A new job request is available.', messages: 'There is new activity in a job conversation.'};
    if (!data || !Number.isFinite(data.expires) || data.expires <= Date.now() || !Object.hasOwn(bodies, data.type) || typeof data.tag !== 'string' ||
        !/^dispatch-(requests|messages):[0-9a-f-]{36}$/i.test(data.tag) || !data.tag.startsWith('dispatch-' + data.type + ':')) return;
    const report=data.type==='requests'&&data.report===true;
    const radio=data.radio;
    const specific=typeof radio?.title==='string' && typeof radio.body==='string' && /^\d+$/.test(radio.job);
    const assignment=specific&&data.type==='messages'&&/^\d+$/.test(data.assignment);
    const category=assignment?'assignment':report?'reports':data.type;
    await self.registration.showNotification(specific?radio.title:'AU Dispatch Hub', {
      icon:'icons/hub-192.png',
      body:specific?radio.body:report?'A new report is available in the activity log.':bodies[data.type],
      data:{category,...(specific&&data.type==='messages'?{job:String(radio.job)}:{})},
      ...(specific?{renotify:true,tag:assignment?data.tag+':driver:'+data.assignment:data.tag+(report?':report:':':')+radio.job}:report?{}:{tag:data.tag})
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const scope = new URL(self.registration.scope);
    const index = new URL('index.html', scope);
    const app = windows.find(window => {
      const location = new URL(window.url);
      return location.origin === scope.origin &&
        (location.pathname === scope.pathname || location.pathname === index.pathname);
    });
    const category=event.notification.data?.category;
    const valid=['requests','messages','reports','assignment'].includes(category);
    const id=event.notification.data?.job;
    const job=category==='messages'&&/^\d+$/.test(id)?String(id):null;
    if(app){
      await app.focus();
      if(valid)app.postMessage({alert:category,...(job?{job}:{})});
    }else if(self.clients.openWindow){
      if(valid)scope.searchParams.set('alert',category);
      if(job)scope.searchParams.set("job",job);
      await self.clients.openWindow(scope.href);
    }
  })());
});
