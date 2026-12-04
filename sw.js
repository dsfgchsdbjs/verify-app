// Minimaler Service Worker: macht die App installierbar. API/Daten werden nie gecacht.
const C='shell-v1', SHELL=['/offline.html','/style.css','/icon-192.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(SHELL)));self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))));self.clients.claim()});
self.addEventListener('fetch',e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method!=='GET'||u.origin!==location.origin||u.pathname.startsWith('/api/')||u.pathname.startsWith('/go/'))return;
  if(r.mode==='navigate')e.respondWith(fetch(r).catch(()=>caches.match('/offline.html')));
});
