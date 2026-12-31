// ---------- Odds da bolsa (Ticklay): a odd principal do site.
// Não é uma API oficial: é a mesma que a página do Ticklay usa (sem conta). Por isso o servidor busca pouco e guarda:
//   - pré-jogo: a lista inteira (umas 4 páginas de 100 jogos) a cada 2 h; na última hora antes de um jogo, a 1ª página
//     de 5 em 5 min. Cada jogo guarda a odd de abertura (a 1ª que o servidor viu), o histórico e a última antes do início.
//   - ao vivo: a 1ª página a cada minuto (os jogos rolando vêm primeiro na lista, que é por horário). A odd de cada
//     minuto vai junto da foto do 365Scores (campo "od"), então quem abre o jogo no meio vê a linha desde o começo.
//   - leitura rápida (só o resultado, só os jogos rolando: resposta pequena): a cada 10 s com alguém olhando e a cada
//     30 s sem ninguém. Mais rápido não adianta: a própria bolsa só renova essa lista a cada 5 a 30 s.
//   - jogo em foco (alguém com o gráfico de odds dele aberto): só o resultado daquele jogo, a cada 2,5 s. Essa resposta
//     (menos de 1 KB) vem com 1 s de idade. No máximo 4 jogos ao mesmo tempo.
// Rotas (pelo Coletor365):
//   /odds?lista=1          -> { ok, em, fora, ev: [[id, início ms, mandante, visitante, [a favor c,e,f], [contra c,e,f], [abertura c,e,f]]] }
//   /odds?d=ISO&h=..&a=..  -> o jogo achado pelos nomes e pelo horário, com resultado, placar exato, over 2,5 e histórico
export const TK_API = "https://exchange-api.ticklay.com/api";
const TK_HDR = { Accept: "application/json", "User-Agent": "Mozilla/5.0 (ScanBall)", Referer: "https://ticklay.com/", Origin: "https://ticklay.com" };
const LISTA = (off, tipos = "MATCH_ODDS") => `${TK_API}/events?offset=${off}&perPage=100&sortBy=start&sortDirection=asc&sportIds=1&marketTypes=${tipos}&marketsLimit=5&priceDepth=1`;
// ao vivo, uma 2ª busca só dos jogos rolando: over de cada linha e placar exato (para os gráficos de over e de lay)
const MERC_VIVO = "CORRECT_SCORE,OVER_UNDER_05,OVER_UNDER_15,OVER_UNDER_25,OVER_UNDER_35,OVER_UNDER_45,OVER_UNDER_55,OVER_UNDER_65";
const CADA_LISTA = 2 * 3600e3;   // lista inteira
const CADA_PERTO = 5 * 60e3;     // última hora antes do jogo
const GUARDA = 2 * 86400e3;      // jogos saem 2 dias depois do início
const FORA_MS = 5 * 3600e3;      // sem conseguir buscar há 5 h: o site volta para a bet365 e avisa

async function tkJSON(url, ms = 8000) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: TK_HDR });
    clearTimeout(t);
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { clearTimeout(t); return null; }
}
const r2 = (x) => (x > 1 ? Math.round(x * 100) / 100 : null);
const melhor = (o, maior) => { const v = Object.values(o || {}).map((p) => Number(p.decimalOdds)).filter((x) => x > 1); return v.length ? (maior ? Math.max(...v) : Math.min(...v)) : null; };
// a favor = a maior odd oferecida para apostar a favor; contra = a menor para apostar contra
// correspondida = a última odd em que uma aposta foi de fato casada (pode ser antiga se ninguém negociou depois)
const par = (r) => (r ? [r2(melhor(r.backPrices, true)), r2(melhor(r.layPrices, false)), r2(r.lastMatchedOdds)] : [null, null, null]);
// "Casa v Fora": mandante, visitante e empate pela ordem do Ticklay (1 casa, 2 fora, 3 empate)
function resultado(ev) {
  const m = Object.values(ev.markets || {}).find((x) => x.marketType === "MATCH_ODDS");
  if (!m) return null;
  const rs = Object.values(m.runners || {});
  const casa = rs.find((r) => r.sortPriority === 1), fora = rs.find((r) => r.sortPriority === 2), emp = rs.find((r) => r.sortPriority === 3 || /draw/i.test(r.name));
  if (!casa || !fora) return null;
  return { h: par(casa), d: par(emp), a: par(fora), vol: Math.round(m.volume || 0), mid: m.id, em: Date.parse(m.lastUpdated || "") || 0 };
}
// x: [over 0,5 ... over 6,5 (a favor), lay 1x0, lay 0x1 (contra)]; sem preço no livro, vale o último negociado
// c: os mesmos nove, só com a última odd correspondida
function extrasVivo(ev) {
  const out = [0, 0, 0, 0, 0, 0, 0, 0, 0], c = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const m of Object.values(ev.markets || {})) {
    const lm = /^OVER_UNDER_(\d)5$/.exec(m.marketType || "");
    if (lm) {
      const r = Object.values(m.runners || {}).find((x) => /over|mais/i.test(x.name));
      if (r) { const [fav, , cor] = par(r), i = Number(lm[1]); out[i] = fav || cor || 0; c[i] = cor || 0; }
    } else if (m.marketType === "CORRECT_SCORE") {
      for (const r of Object.values(m.runners || {})) {
        const k = String(r.name).replace(/\s/g, "");
        if (k === "1-0" || k === "0-1") { const [, contra, cor] = par(r), i = k === "1-0" ? 7 : 8; out[i] = contra || cor || 0; c[i] = cor || 0; }
      }
    }
  }
  return out.some((x) => x > 1) ? { x: out, c } : null;
}
const nomesDo = (ev) => { const [h, a] = String(ev.name || "").split(/\s+v\s+/); return [String(h || "").trim(), String(a || "").trim()]; };
const compDo = (ev) => ((ev.metaTags || []).find((t) => t.type === "COMPETITION") || {}).name || "";
// fica de fora o que o site nunca vai mostrar (feminino, base, reservas)
const ignorar = (ev) => /\(W\)|women|ladies|feminin|\bU1\d\b|\bU2[0-3]\b|reserve|youth/i.test(ev.name + " " + compDo(ev));

// ---------- nomes: "Man Utd" (Ticklay) = "Manchester United" (ESPN/365Scores)
const APELIDO = {
  "man utd": "manchester united", "man city": "manchester city", "nottm forest": "nottingham forest", "wolves": "wolverhampton wanderers",
  "spurs": "tottenham hotspur", "sheff utd": "sheffield united", "sheff wed": "sheffield wednesday", "qpr": "queens park rangers",
  "west brom": "west bromwich albion", "psg": "paris saint germain", "inter": "internazionale", "inter milan": "internazionale",
  "atl madrid": "atletico madrid", "ath bilbao": "athletic club", "athletic bilbao": "athletic club", "betis": "real betis",
  "leverkusen": "bayer leverkusen", "gladbach": "borussia monchengladbach", "dortmund": "borussia dortmund", "bayern munich": "bayern munchen",
  "sporting lisbon": "sporting cp", "atl mineiro": "atletico mineiro", "atletico mg": "atletico mineiro", "athletico pr": "athletico paranaense",
  "red bull bragantino": "bragantino", "rapid vienna": "rapid wien", "austria vienna": "austria wien", "club football estrela": "estrela da amadora", "vasco": "vasco da gama", "wolfsburg": "vfl wolfsburg", "stuttgart": "vfb stuttgart",
    // nomes da bolsa (padrão Betfair) e do 365 que não batem com os da ESPN só pelas palavras
    "stade rennais": "rennes", "stade brestois": "brest", "stade de reims": "reims", "st etienne": "saint etienne", "paris st g": "paris saint germain",
    "fc cologne": "fc koln", "cologne": "fc koln", "koln": "fc koln", "mgladbach": "borussia monchengladbach", "borussia m gladbach": "borussia monchengladbach",
    "b monchengladbach": "borussia monchengladbach", "hertha bsc": "hertha berlin", "hertha": "hertha berlin", "wsg wattens": "wsg tirol", "wattens": "wsg tirol",
    "lafc": "los angeles fc", "dc utd": "dc united washington", "dc united": "dc united washington", "d c united": "dc united washington",
    "sporting kc": "sporting kansas city", "atletico go": "atletico goianiense", "atl goianiense": "atletico goianiense", "america mg": "america mineiro",
    "atletico pr": "athletico paranaense", "fc kobenhavn": "fc copenhagen", "kobenhavn": "fc copenhagen", "copenhagen": "fc copenhagen",
    "ob": "odense", "odense bk": "odense", "ob odense": "odense", "al feiha": "al fayha", "al taawon": "al taawoun", "al taawon fc": "al taawoun",
    "n e c": "nec nijmegen", "nec": "nec nijmegen", "psv": "psv eindhoven", "az": "az alkmaar", "spal": "spal ferrara", "al hazm ksa": "al hazem", "al hazm": "al hazem",
};
// letras que não se separam do acento: "Brøndby" = "Brondby", "Preußen" = "Preussen", "Kasımpaşa" = "Kasimpasa"
const LETRA = { "ø": "o", "œ": "oe", "æ": "ae", "ß": "ss", "ı": "i", "ł": "l", "đ": "d", "þ": "th" };
const GENERICO = new Set(["fc", "afc", "cf", "sc", "ac", "as", "ss", "cd", "ud", "fk", "sv", "club", "clube", "de", "da", "do", "del", "la", "el", "al",
  "the", "and", "futebol", "football", "calcio", "esporte", "sport", "sporting", "city", "united", "town", "real", "athletic", "atletico", "deportivo"]);
export function normTk(s) {
  let x = String(s || "").toLowerCase().replace(/[øœæßıłđþ]/g, (c) => LETRA[c]).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  if (APELIDO[x]) x = APELIDO[x];
  return x.replace(/\butd\b/g, "united");
}
const tokens = (s) => normTk(s).split(" ").filter((w) => w.length >= 3);
// grafias diferentes da mesma palavra: "Olympiakos" = "Olympiacos", "Fenerbahce" = "Fenerbahçe", uma letra trocada em palavra longa (8 letras ou mais)
const fonetica = (w) => w.replace(/ph/g, "f").replace(/k/g, "c").replace(/y/g, "i").replace(/w/g, "v").replace(/(.)\1/g, "$1");
function umaLetra(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, dif = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++dif > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return dif + (a.length - i) + (b.length - j) <= 1;
}
const parecidos = (x, y) => (x.length >= 5 && y.length >= 5 && fonetica(x) === fonetica(y)) || (x.length >= 8 && y.length >= 8 && umaLetra(x, y));
// quanto dois nomes de time batem (0 a 1): palavras iguais ou uma começando a outra ("man" = "manchester");
// palavras genéricas ("city", "united") só contam se o resto também bater
export function bateNome(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.length || !B.length) return 0;
  if (normTk(a) === normTk(b)) return 1;
  const igual = (x, y) => x === y || (x.length >= 3 && y.length >= 3 && (x.startsWith(y) || y.startsWith(x))) || parecidos(x, y);
  const fortesA = A.filter((w) => !GENERICO.has(w)), fortesB = B.filter((w) => !GENERICO.has(w));
  const base = fortesA.length && fortesB.length ? [fortesA, fortesB] : [A, B];
  const [P, Q] = base[0].length <= base[1].length ? base : [base[1], base[0]];
  const forte = P.filter((x) => Q.some((y) => igual(x, y))).length / P.length;
  // as palavras genéricas também contam quando os dois nomes têm mais de uma ("Man City" não é "Manchester United")
  const [P2, Q2] = A.length <= B.length ? [A, B] : [B, A];
  const todas = P2.filter((x) => Q2.some((y) => igual(x, y))).length / P2.length;
  return Math.min(forte, todas);
}
// o jogo do Ticklay que é o nosso: horário perto (até 3 h; empatando, o mais perto) e os dois nomes batendo
export function casarJogo(lista, ko, nh, na) {
  let achou = null, nota = 0;
  for (const e of lista) {
    const dt = Math.abs(e.ini - ko);
    if (dt > 3 * 3600e3) continue;
    const sh = bateNome(nh, e.h), sa = bateNome(na, e.a);
    if (sh < 0.6 || sa < 0.6) continue;
    const n = sh + sa - dt / (24 * 3600e3);
    if (n > nota) { nota = n; achou = e; }
  }
  return achou;
}

export class Bolsa {
  constructor(storage) { this.st = storage; this.ind = null; this.vivo = new Map(); this.vivoX = new Map(); this.det = new Map(); this.am = new Map(); this.nv = 0; this.exEm = 0; this.ordem = []; this.nossos = new Set(); this.mo = new Map(); }
  async carregar() {
    if (this.ind) return;
    const v = (await this.st.get("tk:ind")) || {};
    this.ind = v.ind || []; this.cheiaEm = v.cheiaEm || 0; this.pertoEm = v.pertoEm || 0; this.okEm = v.okEm || 0; this.erro = v.erro || "";
  }
  async salvarInd() { await this.st.put("tk:ind", { ind: this.ind, cheiaEm: this.cheiaEm, pertoEm: this.pertoEm, okEm: this.okEm, erro: this.erro }); }
  // amostras do ao vivo: [segundos, casa, empate, fora, e as três correspondidas]; só entra quando algo mudou
  anotar(id, res, agora) {
    const v = [res.h[0] || res.h[1], res.d[0] || res.d[1] || 0, res.a[0] || res.a[1], res.h[2] || 0, res.d[2] || 0, res.a[2] || 0];
    if (!v[0] || !v[2]) return;
    if (res.mid) this.mo.set(id, res.mid);
    const l = this.am.get(id) || [], u = l[l.length - 1];
    // a hora é a da própria bolsa: a lista às vezes devolve uma cópia mais velha que a já lida (a linha ia e voltava)
    if (res.em > agora - 90e3 && res.em <= agora) agora = res.em;
    let seg = Math.round(agora / 1000);
    if (u && seg < u[0]) return;
    if (u && v.every((x, i) => x === u[i + 1])) return;
    if (u && seg === u[0]) seg++; // o site separa as leituras pelo segundo
    l.push([seg, ...v]);
    if (l.length > 240) l.shift();
    this.am.set(id, l);
  }
  // over de cada linha e placar exato dos jogos rolando (resposta maior: no máximo a cada 30 s). A lista vem em blocos de
  // 40, por horário de início: só os blocos onde há jogo nosso (com muitos jogos rolando, os que começaram por último
  // ficavam de fora). Devolve quantos pedidos fez
  async lerExtras() {
    this.exEm = Date.now();
    const pos = this.ordem.map((id, k) => (this.nossos.has(id) ? k : -1)).filter((k) => k >= 0);
    const blocos = [...new Set((pos.length ? pos : this.ordem.map((_, k) => k)).map((k) => Math.floor(k / 40)))].slice(0, 4);
    await Promise.all(blocos.map(async (b) => {
      const off = Math.max(0, b * 40 - 2); // 2 de folga: a lista anda quando um jogo acaba
      const j = await tkJSON(`${TK_API}/events?offset=${off}&perPage=${Math.min(44, this.nv + 2 - off)}&sortBy=start&sortDirection=asc&sportIds=1&marketTypes=${MERC_VIVO}&marketsLimit=10&priceDepth=1`);
      if (j && Array.isArray(j.events)) for (const ev of j.events) { if (!ev.inRunningFlag) continue; const x = extrasVivo(ev); if (x) this.vivoX.set(ev.id, { em: Date.now(), x: x.x, c: x.c }); }
    }));
    return blocos.length;
  }
  // leitura rápida: só os jogos rolando, só o resultado. Devolve false se a bolsa não respondeu (quem chama espera mais)
  async rapido() {
    if (!this.nv) return true;
    let ok = false;
    for (let off = 0; off < Math.min(200, this.nv + 3); off += 100) {
      const j = await tkJSON(`${TK_API}/events?offset=${off}&perPage=${Math.min(100, this.nv + 3 - off)}&sortBy=start&sortDirection=asc&sportIds=1&marketTypes=MATCH_ODDS&marketsLimit=5&priceDepth=1`, 5000);
      if (!j || !Array.isArray(j.events)) break;
      ok = true;
      const agora = Date.now();
      for (const ev of j.events) {
        const res = ev.inRunningFlag && !ignorar(ev) ? resultado(ev) : null;
        if (res) { this.vivo.set(ev.id, { em: agora, res }); this.anotar(ev.id, res, agora); }
      }
    }
    if (ok && this.nv <= 20 && Date.now() - this.exEm >= 28e3) await this.lerExtras();
    return ok;
  }
  // jogos em foco: só o resultado de cada um, direto na página do jogo
  async lerFoco(ids) {
    await Promise.all(ids.map(async (id) => {
      const mid = this.mo.get(id);
      if (!mid) return;
      const j = await tkJSON(`${TK_API}/events/${id}?priceDepth=1&marketIds=${encodeURIComponent(mid)}`, 2200);
      const res = j && j.inRunningFlag && j.markets ? resultado(j) : null;
      if (res) { const agora = Date.now(); this.vivo.set(id, { em: agora, res }); this.anotar(id, res, agora); }
    }));
  }
  // uma página da lista -> grava odds e histórico dos jogos dela; devolve os eventos lidos
  async lerPagina(off, soPerto) {
    const j = await tkJSON(LISTA(off));
    if (!j || !Array.isArray(j.events)) return null;
    const agora = Date.now();
    for (const ev of j.events) {
      if (ignorar(ev)) continue;
      const ini = Date.parse(ev.start) || 0, res = resultado(ev);
      if (!ini || !res) continue;
      if (ev.inRunningFlag) { // ao vivo: vai para a foto do 365Scores
        this.vivo.set(ev.id, { em: agora, res }); this.anotar(ev.id, res, agora);
        if (!this.ind.some((y) => y.id === ev.id)) { const [h, a] = nomesDo(ev); this.ind.push({ id: ev.id, ini, h, a, c: compDo(ev) }); }
        continue;
      }
      if (soPerto && ini - agora > 3600e3) continue;
      const [h, a] = nomesDo(ev);
      let x = this.ind.find((y) => y.id === ev.id);
      if (!x) { x = { id: ev.id, ini, h, a, c: compDo(ev) }; this.ind.push(x); }
      x.ini = ini;
      const v = [res.h[0], res.d[0], res.a[0]], l = [res.h[1], res.d[1], res.a[1]], cor = [res.h[2], res.d[2], res.a[2]];
      if (!v[0] || !v[2]) continue;
      const e = (await this.st.get("tk:e:" + ev.id)) || { id: ev.id, n: ev.name, ini, c: compDo(ev), ab: v, hist: [] };
      const ult = e.hist[e.hist.length - 1];
      x.v = v; x.l = l; x.ab = e.ab; x.vol = res.vol;
      e.ini = ini; e.v = v; e.l = l; e.vol = res.vol; e.fech = v; e.fechC = cor; // "fech": a última antes do início (é a que fica); "fechC": a correspondida
      if (!ult || ult[1] !== v[0] || ult[2] !== v[1] || ult[3] !== v[2] || agora / 1000 - ult[0] > 6 * 3600) {
        e.hist.push([Math.round(agora / 1000), v[0], v[1], v[2], ...cor.map((o) => o || 0)]);
        if (e.hist.length > 200) e.hist.splice(0, e.hist.length - 200);
      }
      await this.st.put("tk:e:" + ev.id, e);
    }
    return j.events;
  }
  // chamado a cada minuto pelo Coletor365. temVivo: tem jogo das nossas ligas rolando agora
  async passo(temVivo) {
    await this.carregar();
    const agora = Date.now();
    let mudou = false, pedidos = 0;
    if (agora - this.cheiaEm >= CADA_LISTA) {
      let ok = false;
      for (let off = 0; off < 600; off += 100) {
        const evs = await this.lerPagina(off, false);
        pedidos++;
        if (!evs) break;
        ok = true;
        if (evs.length < 100) break;
      }
      this.cheiaEm = agora; mudou = true;
      if (ok) { this.okEm = agora; this.erro = ""; this.pertoEm = agora; } else this.erro = "a lista do Ticklay não respondeu";
    } else {
      const perto = this.ind.some((x) => x.ini > agora && x.ini - agora <= 3600e3);
      if (temVivo || (perto && agora - this.pertoEm >= CADA_PERTO)) {
        const evs = await this.lerPagina(0, true);
        pedidos++;
        if (evs) { this.okEm = agora; this.erro = ""; if (perto) this.pertoEm = agora; } else this.erro = "a 1ª página do Ticklay não respondeu";
        // jogos rolando vêm primeiro na lista: a mesma ordem, só com o over e o placar exato deles
        if (evs) {
          this.ordem = temVivo ? evs.map((e) => (e.inRunningFlag ? e.id : null)) : [];
          // página inteira de jogos rolando (dia cheio): os que começaram agora estão na próxima
          if (temVivo && evs.length === 100 && this.ordem.every(Boolean)) {
            const mais = await this.lerPagina(100, true);
            pedidos++;
            if (mais) this.ordem = this.ordem.concat(mais.map((e) => (e.inRunningFlag ? e.id : null)));
          }
          this.nv = this.ordem.reduce((m, id, k) => (id ? k + 1 : m), 0); // até a posição do último jogo rolando
          this.ordem.length = this.nv;
          if (this.nv) pedidos += await this.lerExtras();
        }
        mudou = true;
      }
    }
    // faxina: jogos com mais de 2 dias saem
    const sai = this.ind.filter((x) => agora - x.ini > GUARDA);
    if (sai.length) { for (const x of sai) await this.st.delete("tk:e:" + x.id); this.ind = this.ind.filter((x) => agora - x.ini <= GUARDA); mudou = true; }
    for (const [id, v] of this.vivo) if (agora - v.em > 10 * 60e3) this.vivo.delete(id);
    for (const [id, v] of this.vivoX) if (agora - v.em > 10 * 60e3) this.vivoX.delete(id);
    for (const [id, l] of this.am) if (agora / 1000 - l[l.length - 1][0] > 3600 && !this.vivo.has(id)) this.am.delete(id);
    if (!temVivo) this.nv = 0;
    if (mudou) await this.salvarInd();
    return pedidos;
  }
  // odd ao vivo do jogo do 365Scores, achado pelos nomes e pelo horário: { o: [casa, empate, fora] a favor, c: a última correspondida }
  oddVivo(ko, nh, na) {
    if (!this.ind) return null;
    const ids = new Set(this.vivo.keys()), cand = this.ind.filter((x) => ids.has(x.id));
    const e = casarJogo(cand, ko, nh, na);
    if (!e) return null;
    const res = this.vivo.get(e.id).res, v = [res.h[0] || res.h[1], res.d[0] || res.d[1], res.a[0] || res.a[1]];
    if (!v[0] || !v[2]) return null;
    const c = [res.h[2] || 0, res.d[2] || 0, res.a[2] || 0];
    return { id: e.id, o: v, c: c.some((x) => x > 1) ? c : null };
  }
  // over de cada linha e lay do 1x0/0x1 neste minuto: { x: no livro, c: a última correspondida }
  oddVivoX(ko, nh, na) {
    if (!this.ind) return null;
    const ids = new Set(this.vivoX.keys()), cand = this.ind.filter((x) => ids.has(x.id));
    const e = casarJogo(cand, ko, nh, na), v = e && this.vivoX.get(e.id);
    return v && Date.now() - v.em < 3 * 60e3 ? { x: v.x, c: v.c && v.c.some((y) => y > 1) ? v.c : null } : null;
  }
  fora() { return !this.okEm || Date.now() - this.okEm > FORA_MS; }
  async rota(url) {
    await this.carregar();
    const agora = Date.now();
    if (url.searchParams.has("lista")) {
      const ev = this.ind.filter((x) => x.v && x.ini > agora - 3 * 3600e3 && x.ini < agora + 8 * 86400e3)
        .map((x) => [x.id, x.ini, x.h, x.a, x.v, x.l || [], x.ab || [], x.vol || 0]);
      return { ok: 1, em: this.okEm ? new Date(this.okEm).toISOString() : null, fora: this.fora() ? 1 : 0, erro: this.erro, ev };
    }
    if (url.searchParams.has("diag")) return { ok: 1, jogos: this.ind.length, vivos: this.vivo.size, cheia: new Date(this.cheiaEm).toISOString(), ok_em: this.okEm ? new Date(this.okEm).toISOString() : null, erro: this.erro };
    const ko = Date.parse(url.searchParams.get("d") || ""), nh = url.searchParams.get("h"), na = url.searchParams.get("a");
    if (!ko || !nh || !na) return { ok: 0, erro: "use ?d=ISO&h=mandante&a=visitante ou ?lista=1" };
    const x = casarJogo(this.ind, ko, nh, na);
    if (!x) return { ok: 0, fora: this.fora() ? 1 : 0, erro: "jogo não achado no Ticklay" };
    const e = (await this.st.get("tk:e:" + x.id)) || {};
    // detalhe na hora (resultado, placar exato, over/under): guardado por 60 s
    let d = this.det.get(x.id);
    if (!d || agora - d.em > 60e3) {
      // os preços só vêm pedindo os mercados pelo número: 1º a lista dos mercados (guardada por 10 min), depois os preços
      let ids = this.mids && this.mids.get(x.id);
      if (!ids || agora - ids.em > 10 * 60e3) {
        const j0 = await tkJSON(`${TK_API}/events/${x.id}?priceDepth=1`);
        const lst = j0 && j0.markets ? Object.values(j0.markets).filter((m) => /^(MATCH_ODDS|CORRECT_SCORE|BOTH_TEAMS_TO_SCORE|OVER_UNDER_\d\d)$/.test(m.marketType || "")).map((m) => m.id) : [];
        ids = { em: agora, l: lst };
        if (!this.mids) this.mids = new Map();
        this.mids.set(x.id, ids);
        if (this.mids.size > 80) this.mids.delete(this.mids.keys().next().value);
      }
      const j = ids.l.length ? await tkJSON(`${TK_API}/events/${x.id}?priceDepth=1&marketIds=${encodeURIComponent(ids.l.join(","))}`) : null;
      if (j && j.markets) {
        const ms = Object.values(j.markets), cs = {}, ou = {};
        const mcs = ms.find((m) => m.marketType === "CORRECT_SCORE");
        for (const r of Object.values((mcs && mcs.runners) || {})) { const k = String(r.name).replace(/\s/g, ""); if (/^\d-\d$/.test(k)) cs[k] = par(r); }
        for (const m of ms) {
          const lm = /^OVER_UNDER_(\d)(\d)$/.exec(m.marketType || "");
          if (!lm) continue;
          const rs = Object.values(m.runners || {}), o = rs.find((r) => /over|mais/i.test(r.name)), u = rs.find((r) => /under|menos/i.test(r.name));
          ou[lm[1] + "." + lm[2]] = { o: par(o), u: par(u) };
        }
        const mb = ms.find((m) => m.marketType === "BOTH_TEAMS_TO_SCORE"), rb = Object.values((mb && mb.runners) || {});
        const btts = mb ? { s: par(rb.find((r) => /^(yes|sim)$/i.test(r.name))), n: par(rb.find((r) => /^(no|não|nao)$/i.test(r.name))) } : null; // ambas marcam: sim e não
        const res = resultado(j);
        d = { em: agora, btts, mo: res ? { h: res.h, d: res.d, a: res.a } : null, cs, ou, vivo: !!j.inRunningFlag };
        this.det.set(x.id, d);
        if (this.det.size > 60) this.det.delete(this.det.keys().next().value);
      }
    }
    return {
      ok: 1, fora: this.fora() ? 1 : 0, em: new Date((d && d.em) || this.okEm || agora).toISOString(),
      ev: { id: x.id, n: e.n || `${x.h} v ${x.a}`, ini: new Date(x.ini).toISOString(), c: x.c, vol: x.vol || 0 },
      mo: (d && d.mo && d.mo.h && d.mo.h[0] > 1 && d.mo.a && d.mo.a[0] > 1 ? d.mo : null) || (x.v ? { h: [x.v[0], (x.l || [])[0]], d: [x.v[1], (x.l || [])[1]], a: [x.v[2], (x.l || [])[2]] } : null),
      cs: (d && d.cs) || {}, ou: ((d && d.ou) || {})["2.5"] || {}, ouTodas: (d && d.ou) || {}, btts: (d && d.btts) || null, vivo: !!(d && d.vivo),
      ab: e.ab || x.ab || null, fech: e.fech || null, fechC: e.fechC || null, hist: e.hist || [],
    };
  }
}
