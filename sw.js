// Guarda os ficheiros da app para funcionar sem internet.
// As faixas das músicas ficam noutra cache ("separador-faixas"), gerida pela página.
const VERSAO = "separador-app-v1";
const FICHEIROS = ["./", "index.html", "config.js", "leitor.js", "leitor.css",
                   "manifest.webmanifest", "icon-192.png", "icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSAO).then(c => c.addAll(FICHEIROS)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith("separador-app-") && k !== VERSAO).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Ficheiros da app: primeiro a rede (para receber atualizações), a cópia guardada se não houver rede.
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  const base = new URL("./", self.registration.scope).pathname;
  const rel = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : null;
  if (rel === null || !(rel === "" || FICHEIROS.includes(rel))) return;
  e.respondWith(
    fetch(e.request).then(r => {
      if (r.ok) { const copia = r.clone(); caches.open(VERSAO).then(c => c.put(rel === "" ? "./" : rel, copia)); }
      return r;
    }).catch(() => caches.open(VERSAO).then(c => c.match(rel === "" ? "./" : rel)))
  );
});
