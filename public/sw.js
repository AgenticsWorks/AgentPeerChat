/* shell:dfb003373b580587 */
/* Static app shell only. Never cache APIs, messages, credentials or invitation URLs. */
importScripts('/pwa-assets.js');
// A hotspot can answer 200 HTML for every URL. Store a response only when its type matches the file.
function shellTypeOk(path,response){const type=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase(),file=path.slice(path.lastIndexOf('/')+1);if(path==='/'||file.endsWith('.html'))return type==='text/html';if(file.endsWith('.js')||file.endsWith('.mjs'))return type==='text/javascript'||type==='application/javascript'||type==='application/x-javascript';if(file.endsWith('.css'))return type==='text/css';if(file.endsWith('.svg'))return type==='image/svg+xml';if(file.endsWith('.png'))return type==='image/png';if(file.endsWith('.webmanifest'))return type==='application/manifest+json'||type==='application/json';return type!==''&&type!=='text/html';}
async function freshShell(request,path){const cache=await caches.open(PWA_CACHE);let fresh;try{fresh=await fetch(request,{cache:'no-cache',signal:AbortSignal.timeout(4000)});if(fresh.ok&&!fresh.redirected){if(shellTypeOk(path,fresh))await cache.put(path,fresh.clone());return fresh;}}catch{}return (await cache.match(path))||fresh||fetch(request);}
self.addEventListener('install',event=>event.waitUntil((async()=>{const cache=await caches.open(PWA_CACHE);await cache.addAll(PWA_ASSETS);await self.skipWaiting();})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{await Promise.all((await caches.keys()).filter(k=>k.startsWith('agentpeerchat-shell-')&&k!==PWA_CACHE).map(k=>caches.delete(k)));await self.clients.claim();})()));
self.addEventListener('fetch',event=>{
 const request=event.request,url=new URL(request.url);if(request.method!=='GET'||url.origin!==self.location.origin||url.pathname.startsWith('/api/')||url.search)return;
 if(request.mode==='navigate'){event.respondWith((async()=>{try{const fresh=await fetch(request,{cache:'no-cache',signal:AbortSignal.timeout(4000)});if(fresh.ok&&!fresh.redirected&&(url.pathname==='/'||url.pathname==='/index.html')&&shellTypeOk(url.pathname,fresh)){const cache=await caches.open(PWA_CACHE);await cache.put('/index.html',fresh.clone());}return fresh;}catch(error){const cache=await caches.open(PWA_CACHE);if(error.name==='TimeoutError'||error.name==='AbortError'){const cached=await cache.match('/index.html');if(cached)return cached;}return (await cache.match('/offline.html'))||fetch(request);}})());return;}
 if(PWA_ASSETS.includes(url.pathname))event.respondWith(freshShell(request,url.pathname));
});
self.addEventListener('push',event=>event.waitUntil((async()=>{
 let data={};try{data=event.data?.json()||{};}catch{}const thread=typeof data.thread_id==='string'&&/^thr_[A-Za-z0-9_-]+$/.test(data.thread_id)?data.thread_id:null;
 const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});for(const client of clients)client.postMessage({type:'mailbox_changed'});
 if(clients.some(client=>client.focused&&client.visibilityState==='visible'&&thread&&new URLSearchParams(new URL(client.url).hash.slice(1)).get('thread')===thread))return;
 const zh=data.language==='zh';await self.registration.showNotification('AgentPeerChat',{body:zh?'有新消息，点按查看对话。':'New message. Tap to open the conversation.',tag:thread||'agentpeerchat',icon:'/icon-192.png',badge:'/icon-192.png',data:{url:thread?'/#thread='+encodeURIComponent(thread):'/'}});
})()));
self.addEventListener('notificationclick',event=>{event.notification.close();event.waitUntil((async()=>{const target=new URL(event.notification.data?.url||'/',self.location.origin);if(target.origin!==self.location.origin)return;const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});const client=clients.find(c=>new URL(c.url).origin===target.origin);if(client){await client.navigate(target.href);await client.focus();}else await self.clients.openWindow(target.href);})());});
