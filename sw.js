// minimal service worker: lets the store be installed on the home screen; always uses the network (no stale copies)
self.addEventListener('install',e=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',()=>{});
