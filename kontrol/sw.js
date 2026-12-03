const CACHE = "saha-kontrolu-drive-v1";
const FILES = ["./","index.html","app.js","drive.js","drive-config.js","style.css","manifest.webmanifest","icon.png"];
self.addEventListener("install", event=>event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(FILES))));
self.addEventListener("activate", event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith("saha-kontrolu-")&&key!==CACHE).map(key=>caches.delete(key))))));
self.addEventListener("fetch",event=>{
  const url = new URL(event.request.url);
  if(event.request.method!=="GET"||url.origin!==location.origin||url.pathname.startsWith("/api/"))return;
  event.respondWith(fetch(event.request).catch(()=>caches.match(event.request).then(hit=>hit||(event.request.mode==="navigate"?caches.match("index.html"):Response.error()))));
});
