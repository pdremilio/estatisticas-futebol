/* ScanBall · service worker (deixa o site ser instalado como app e abrir mais rápido)
 * - Página (index.html/teste.html): sempre confere com o servidor; sem internet, abre a última cópia.
 * - Arquivos com versão no endereço (?v=...): o conteúdo de uma versão nunca muda, então vêm direto da cópia
 *   guardada no aparelho (instantâneo). Versão nova = endereço novo = baixa uma vez e guarda; a velha é apagada.
 * - Escudos: mostra a cópia guardada na hora e atualiza em segundo plano.
 * - Pedidos para outros sites e o versao.json passam direto, sem mexer.
 */
const CACHE = "scanball-v4"; // 1.0: troca o nome para descartar as cópias antigas
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
));

const guardar = (chave, r) => {
  if (r && r.ok && r.type === "basic") { const c = r.clone(); caches.open(CACHE).then((cache) => cache.put(chave, c)).catch(() => {}); }
  return r;
};
const semInternet = () => new Response("Sem internet", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });

// arquivo com ?v=: cópia exata daquela versão; se não tem, baixa, guarda e apaga as versões velhas do mesmo arquivo
async function versionado(req, url) {
  const cache = await caches.open(CACHE);
  const achou = await cache.match(req.url);
  if (achou) return achou;
  try {
    const r = await fetch(req);
    if (r && r.ok && r.type === "basic") {
      await cache.put(req.url, r.clone());
      const velhas = (await cache.keys()).filter((k) => { const u = new URL(k.url); return u.pathname === url.pathname && k.url !== req.url; });
      velhas.forEach((k) => cache.delete(k));
    }
    return r;
  } catch (e) {
    return (await cache.match(url.origin + url.pathname, { ignoreSearch: true })) || semInternet();
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin || /\/versao\.json$/.test(url.pathname)) return;
  if (url.searchParams.has("v") && req.mode !== "navigate") { e.respondWith(versionado(req, url)); return; }
  const chave = url.origin + url.pathname;
  if (/\/escudos\//.test(url.pathname)) {
    e.respondWith(caches.open(CACHE).then(async (cache) => {
      const achou = await cache.match(chave);
      const rede = fetch(req).then((r) => guardar(chave, r)).catch(() => null);
      if (achou) { e.waitUntil(rede); return achou; }
      return (await rede) || semInternet();
    }));
    return;
  }
  e.respondWith(
    // a página sempre confere com o servidor, sem usar a cópia do navegador: senão, logo depois de uma
    // atualização, o aviso "atualizado" voltava ou a página nova demorava até 10 min para chegar
    (req.mode === "navigate" ? fetch(req.url, { cache: "no-cache", credentials: "same-origin" }) : fetch(req)).then((r) => guardar(chave, r)).catch(async () => {
      const cache = await caches.open(CACHE), pasta = url.origin + url.pathname.replace(/[^/]*$/, "");
      const r = (await cache.match(chave)) || (req.mode === "navigate" ? (await cache.match(pasta)) || (await cache.match(pasta + "index.html")) : null);
      return r || semInternet();
    })
  );
});

// notificação que o servidor manda com o site fechado (lances dos jogos favoritos). Com o ScanBall aberto na tela
// ela não aparece: lá dentro já estão os avisos do próprio site (o servidor também evita mandar nesse caso)
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { titulo: "ScanBall", corpo: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((lista) => {
    if (!d.teste && lista.some((c) => c.visibilityState === "visible")) return;
    return self.registration.showNotification(d.titulo || "ScanBall", {
      body: d.corpo || "", icon: "icone-192.png", tag: d.tag || undefined, renotify: !!d.tag,
      timestamp: Date.now(), data: { url: d.url || "./" },
    });
  }));
});

// toque numa notificação: abre (ou traz para frente) o ScanBall no jogo do aviso
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  // endereço relativo à pasta do site (teste.html#jogo/...), não à raiz do domínio; só "#jogo/...": na página já aberta
  const bruto = (e.notification.data && e.notification.data.url) || "./";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((lista) => {
    const doSite = lista.filter((c) => new URL(c.url).origin === self.location.origin);
    const alvo = new URL(bruto.startsWith("#") && doSite[0] ? doSite[0].url.split("#")[0] + bruto : bruto, self.registration.scope).href;
    const aberta = doSite.find((c) => new URL(c.url).pathname === new URL(alvo).pathname) || doSite[0];
    if (aberta) return aberta.focus().then((w) => (w && w.navigate ? w.navigate(alvo) : w)).catch(() => self.clients.openWindow(alvo));
    return self.clients.openWindow(alvo);
  }));
});
