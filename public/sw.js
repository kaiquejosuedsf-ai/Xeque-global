// Xeque Global — Service Worker (PWA). Cacheia o app para abrir rápido
// e funcionar a tela inicial; partidas online sempre passam pelo servidor.
// IMPORTANTE: a página inicial (index.html) é network-first — sempre busca
// a versão nova do servidor e só usa o cache se estiver offline. Sem isso,
// o celular continuava servindo a versão antiga em cache (sem a aba
// Doações e sem as correções) mesmo depois do deploy. Ao subir a versão
// do CACHE, o worker antigo é apagado na ativação.
const CACHE = "xeque-global-v2";
const CORE = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE))); self.skipWaiting(); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))); self.clients.claim(); });
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws") return; // nunca cachear API
  // network-first para a página inicial: versão nova sempre que houver rede.
  if (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/sw.js") {
    e.respondWith(fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then((hit) => hit || caches.match("/index.html"))));
    return;
  }
  // cache-first para os outros assets (ícones, manifesto).
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return res;
  }).catch(() => caches.match("/index.html"))));
});
