const CACHE_NAME='cpm-pwa-shell-16.0.39';
const ASSETS=['./','./index.html','./styles.css?v=16.0.39','./advisor_intelligence.js?v=16.0.39','./app.js?v=16.0.39','./manifest.webmanifest','./assets/icon-192.png','./assets/icon-512.png'];
self.addEventListener('install',event=>{event.waitUntil(caches.open(CACHE_NAME).then(cache=>cache.addAll(ASSETS)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',event=>{event.waitUntil(caches.keys().then(names=>Promise.all(names.filter(name=>name.startsWith('cpm-pwa-shell-')&&name!==CACHE_NAME).map(name=>caches.delete(name)))).then(()=>self.clients.claim()));});
// Never cache GitHub API responses, tokens, portfolio data, or third-party assets.
self.addEventListener('fetch',event=>{const u=new URL(event.request.url);if(event.request.method!=='GET'||u.origin!==self.location.origin)return;event.respondWith(fetch(event.request).catch(()=>caches.match(event.request)));});

// Local notification tap opens/focuses this PWA only (no server-side push).
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  if(event.notification.tag!=='cpm-sma-opportunity')return;
  event.waitUntil((async()=>{const url=new URL(event.notification.data?.cloud?'./alerts.html':'./',self.registration.scope).href;
    for(const client of await self.clients.matchAll({type:'window',includeUncontrolled:true}))if(client.url.startsWith(self.registration.scope)){await client.focus();return;}
    await self.clients.openWindow(url);
  })());
});
self.addEventListener('push',event=>{
 let msg={};try{msg=event.data.json()}catch{}
 const current=Number.isFinite(msg.at)&&Date.now()-msg.at<=300000&&Date.now()>=msg.at-30000;
 event.waitUntil(self.registration.showNotification(!current?'SMA25 · Απαιτείται ανανέωση':msg.test?'SMA25 · Δοκιμή push':msg.health?'SMA25 · Έλεγχος πηγών':'SMA25 · Εξέτασε αγορά',{
   data:{cloud:true},body:current?String(msg.body).slice(0,440):'Η ενημέρωση έληξε. Κάνε νέα σάρωση.',icon:'./assets/icon-192.png',tag:'cpm-sma-opportunity',timestamp:Date.now()
 }));
});
