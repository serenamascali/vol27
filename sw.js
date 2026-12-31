/* Offline: the page comes from the network when there is one, so updates arrive; otherwise from the copy kept here. */
const C='vol27-10',F=['./','privacy.html','manifest.webmanifest','fonts/dm-sans.woff2','fonts/instrument-serif.woff2','fonts/instrument-serif-italic.woff2','lib/qr.js','lib/scan.js','img/carta-bianca.svg','img/w1.webp','img/w2.webp','img/w3.webp','img/w4.webp','img/w5.webp','icons/icon.svg','icons/icon-192.png'];
addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(F)).then(()=>skipWaiting())));
addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith('vol27-')&&x!==C).map(x=>caches.delete(x)))).then(()=>clients.claim())));
addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET'||!r.url.startsWith(registration.scope))return;
 if(r.mode==='navigate')e.respondWith(fetch(r).then(x=>{const home=/\/(index\.html)?$/.test(new URL(r.url).pathname);if(x.ok){const y=x.clone();e.waitUntil(caches.open(C).then(c=>c.put(home?'./':new URL(r.url).pathname,y)))}return x}).catch(()=>caches.match(r,{ignoreSearch:true}).then(x=>x||caches.match('./'))));
 else e.respondWith(caches.match(r).then(x=>x||fetch(r)))});
