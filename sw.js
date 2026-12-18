// Rosaline service worker: installable store; keeps the Firebase library (fixed-version files) on the phone so the store opens faster.
// Pages and data always come from the network (no stale copies).
const SDK='rz-sdk-v1';
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('rz-sdk-')&&k!==SDK).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{ const r=e.request;
  if(r.method!=='GET'||!/^https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\//.test(r.url)) return;
  e.respondWith(caches.open(SDK).then(c=>c.match(r).then(hit=>hit||fetch(r).then(res=>{ if(res.ok||res.type==='opaque') c.put(r,res.clone()); return res; }))).catch(()=>fetch(r)));
});
