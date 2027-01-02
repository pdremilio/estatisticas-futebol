/* ScanBall · escalações resumidas (GET /esc)
 *
 * O site pede  /esc?j=liga:idJogo:idMandante:idVisitante[:ligaMandante:ligaVisitante],...  (até 24 jogos: os que
 * começam em até 75 min e os que estão rolando). As ligas nacionais (opcionais) servem para o artilheiro contar a
 * temporada toda (liga + a competição do jogo) e não só a copa. O servidor busca o resumo do jogo na ESPN uma vez para todo mundo, guarda e devolve só o
 * que os avisos usam (poucos KB em vez dos ~300 KB do resumo inteiro):
 *   - quantos dos 11 titulares começaram ao menos 60% dos últimos 10 jogos do time (titulares5.json do robô do site)
 *     → time titular, mesclado ou reserva;
 *   - goleiro que mais começou nos últimos 5 e o artilheiro da temporada, quando ficam no banco ou fora;
 *   - substituições com o grupo de quem entra e de quem sai (goleiro, defensor, meia, meia ofensivo/ponta, atacante).
 *     Quem sai titular usa a posição da escalação; quem vem do banco (a ESPN marca só "SUB") usa a do elenco.
 * Cada jogo é buscado no máximo a cada 3 min antes da escalação sair, 10 min depois dela e 90 s com a bola rolando.
 * Com &full=1 (só o jogo aberto na aba Escalações), vem também a escalação inteira no formato que o site já desenha
 * (~5 KB), para a aba funcionar com a bola rolando sem o celular baixar o resumo inteiro da ESPN.
 */
const ESPN = "https://site.api.espn.com/apis/site/v2/sports/soccer/";
const TITULARES = "https://pdremilio.github.io/estatisticas-futebol/titulares5.json";
const MAX_JOGOS = 24;        // jogos por pedido
const MAX_NOVOS = 3;         // buscas novas na ESPN por pedido (o resto vai no próximo pedido do site)
const ELENCO_MS = 12 * 3600e3, TIT_MS = 15 * 60e3;

async function json(url, ms = 8000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { "User-Agent": "ScanBall/1.0" } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; } finally { clearTimeout(t); }
}

// posição -> grupo: G goleiro, D defensor, M meia (volante e meia central), AM meia ofensivo/ponta, A atacante
export function grupo(pos) {
  const p = String(pos || "").toUpperCase();
  if (!p || p === "SUB") return "";
  if (p === "G" || p === "GK") return "G";
  if (/^(RB|LB|CD|CB|SW|RWB|LWB|D)(-|$)/.test(p)) return "D";
  if (/^AM/.test(p)) return "AM";
  if (/^(DM|CM|LM|RM|M)(-|$)/.test(p)) return "M";
  if (/^(F|CF|ST|S|LF|RF|LW|RW)(-|$)/.test(p)) return "A";
  return "";
}
// posição em português do titulares5.json (a que ele mais começou) -> grupo
const GRUPO_PT = { GOL: "G", ZAG: "D", DEF: "D", LD: "D", LE: "D", "ALA-D": "D", "ALA-E": "D", VOL: "M", MC: "M", MEIO: "M", MD: "M", ME: "M", MEI: "AM", "MEI-D": "AM", "MEI-E": "AM", PD: "A", PE: "A", SA: "A", CA: "A", ATA: "A" };
const valMin = (s) => { const m = String(s || "").match(/(\d+)(?:'?\s*\+\s*(\d+))?/); return m ? Number(m[1]) + (m[2] ? Number(m[2]) / 100 : 0) : null; };
const conta1 = (s) => String(s || "").split("").filter((c) => c === "1").length;
// a ESPN manda { didSub: false } para quem não foi substituído: só conta se for verdadeiro
const trocou = (x) => x === true || !!(x && x.didSub === true);
const estDe = (pl, n) => { const s = (pl.stats || []).find((x) => x.name === n); return s ? Number(s.value) || 0 : 0; };

export class Escalador {
  constructor() { this.jogos = new Map(); this.elencos = new Map(); this.tit = null; }

  validade(d) {
    if (!d) return 60e3;
    if (d.st === "post") return 6 * 3600e3;
    if (d.st === "in") return 90e3;
    return d.temXI ? 10 * 60e3 : 3 * 60e3;
  }

  async titulares() {
    if (this.tit && Date.now() - this.tit.em < TIT_MS) return this.tit.d;
    const d = await json(TITULARES, 10000);
    if (d && d.times) this.tit = { em: Date.now(), d };
    else if (this.tit) this.tit.em = Date.now() - TIT_MS + 120e3; // falhou: tenta de novo em 2 min
    return this.tit ? this.tit.d : null;
  }

  async elenco(lg, tid) {
    const k = lg + ":" + tid, c = this.elencos.get(k);
    if (c && Date.now() - c.em < ELENCO_MS) return c.d;
    const r = await json(`${ESPN}${lg}/teams/${tid}/roster`);
    if (!r) { if (c) c.em = Date.now() - ELENCO_MS + 600e3; return c ? c.d : null; }
    const d = {};
    for (const a of r.athletes || []) {
      if (!a || !a.id) continue;
      let g = 0;
      for (const cat of (a.statistics && a.statistics.splits && a.statistics.splits.categories) || []) for (const x of cat.stats || []) if (x.name === "totalGoals") g = Number(x.value) || 0;
      d[String(a.id)] = { n: a.displayName || "", pos: (a.position && a.position.abbreviation) || "", g };
    }
    this.elencos.set(k, { em: Date.now(), d });
    return d;
  }

  async rota(url) {
    const pedidos = String(url.searchParams.get("j") || "").split(",").slice(0, MAX_JOGOS).map((s) => s.split(":"))
      .filter((x) => (x.length === 4 || x.length === 6) && /^[a-z0-9._-]+$/i.test(x[0]) && /^\d+$/.test(x[1]) && /^\d+$/.test(x[2]) && /^\d+$/.test(x[3])
        && (x.length === 4 || (/^[a-z0-9._-]*$/i.test(x[4]) && /^[a-z0-9._-]*$/i.test(x[5]))));
    const agora = Date.now(), out = {}, buscar = [];
    for (const x of pedidos) {
      const c = this.jogos.get(x[1]);
      if (c && agora - c.em < this.validade(c.d)) out[x[1]] = c.d;
      else { if (c && c.d) out[x[1]] = c.d; if (buscar.length < MAX_NOVOS && !(c && c.buscando)) buscar.push(x); }
    }
    const comFull = url.searchParams.get("full") === "1";
    await Promise.all(buscar.map(async ([lg, id, th, ta, ligH, ligA]) => {
      const c = this.jogos.get(id) || { em: 0, d: null };
      c.buscando = true; this.jogos.set(id, c);
      try {
        const d = await this.resumo(lg, id, th, ta, { h: ligH || "", a: ligA || "" });
        if (d) { c.full = d._full || null; delete d._full; c.d = d; c.em = Date.now(); } else c.em = Date.now() - this.validade(c.d) + 60e3; // falhou: de novo em 1 min
      } catch (e) { c.em = Date.now() - this.validade(c.d) + 60e3; } finally { c.buscando = false; }
      if (c.d) out[id] = c.d;
    }));
    if (comFull) for (const id of Object.keys(out)) { const c = this.jogos.get(id); if (c && c.full) out[id] = Object.assign({}, out[id], { full: c.full }); }
    // faxina: jogos não pedidos há 8 h e elencos velhos
    if (this.jogos.size > 400) for (const [k, c] of this.jogos) if (agora - c.em > 8 * 3600e3) this.jogos.delete(k);
    if (this.elencos.size > 600) for (const [k, c] of this.elencos) if (agora - c.em > ELENCO_MS) this.elencos.delete(k);
    return out;
  }

  async resumo(lg, id, th, ta, ligas = {}) {
    const r = await json(`${ESPN}${lg}/summary?event=${id}`);
    if (!r) return null;
    const comp = (r.header && r.header.competitions && r.header.competitions[0]) || {};
    const st = (comp.status && comp.status.type && comp.status.type.state) || "pre";
    // trocas pela narração (quem entra, quem sai e o minuto), para completar o que o elenco do jogo não traz
    const trocas = [];
    for (const e of r.keyEvents || []) {
      const tp = String((e.type && (e.type.type || e.type.text)) || "").toLowerCase();
      if (!tp.includes("substitution")) continue;
      const ps = (e.participants || []).map((q) => q && q.athlete && String(q.athlete.id)).filter(Boolean);
      if (ps.length) trocas.push({ ent: ps[0], sai: ps[1] || "", min: (e.clock && e.clock.displayValue) || "", tid: String((e.team && e.team.id) || "") });
    }
    const lados = {};
    let temXI = false;
    for (const ro of r.rosters || []) {
      const tid = String((ro.team && ro.team.id) || "");
      const l = ro.homeAway === "home" ? "h" : ro.homeAway === "away" ? "a" : tid === th ? "h" : tid === ta ? "a" : "";
      if (!l) continue;
      const jog = (ro.roster || []).filter((x) => x && x.athlete && x.athlete.id).map((x) => {
        const f = x.subbedInFor;
        const por = f ? String((f.athlete && f.athlete.id) || f.id || "") : "";
        return { id: String(x.athlete.id), n: x.athlete.displayName || "", nc: x.athlete.shortName || x.athlete.displayName || "", pos: (x.position && x.position.abbreviation) || "", tit: !!x.starter, ent: trocou(x.subbedIn), por,
          // para a aba Escalações (mesmo formato que o site monta do resumo da ESPN)
          num: x.jersey || "", sai: trocou(x.subbedOut), ordem: Number(x.formationPlace) || 99,
          g: estDe(x, "totalGoals"), a: estDe(x, "goalAssists"), am: estDe(x, "yellowCards"), vm: estDe(x, "redCards"), ch: estDe(x, "totalShots") };
      });
      const xi = jog.filter((j) => j.tit);
      if (xi.length >= 11) temXI = true;
      lados[l] = { tid: tid || (l === "h" ? th : ta), form: ro.formation || "", jog };
    }
    const out = { st, temXI, em: Date.now() };
    if (!temXI) return out;
    out._full = {};
    for (const l of ["h", "a"]) if (lados[l]) out._full[l] = { form: lados[l].form, jog: lados[l].jog.map(({ id, n, nc, num, pos, tit, ent, sai, ordem, g, a, am, vm, ch }) => ({ id, n, nc, num, pos, tit, ent, sai, ordem, g, a, am, vm, ch })) };
    const tit = await this.titulares();
    for (const l of ["h", "a"]) {
      const L = lados[l];
      if (!L) continue;
      // elenco da competição do jogo + o da liga nacional do time (gols somados: o artilheiro é o da temporada)
      const el = Object.assign({}, (await this.elenco(lg, L.tid)) || {});
      const outra = ligas[l] && ligas[l] !== lg ? await this.elenco(ligas[l], L.tid) : null;
      if (outra) for (const [aid, v] of Object.entries(outra)) el[aid] = el[aid] ? Object.assign({}, el[aid], { g: el[aid].g + v.g, pos: el[aid].pos || v.pos }) : v;
      out[l] = this.analisar(L, el, tit && tit.times && tit.times[L.tid], trocas);
    }
    return out;
  }

  analisar(L, el, t5, trocas) {
    const porId = new Map(L.jog.map((j) => [j.id, j]));
    const xi = L.jog.filter((j) => j.tit), ids = new Set(xi.map((j) => j.id));
    // banco = relacionado e não começou; "entrou" quando já veio do banco durante o jogo
    const onde = (id) => (ids.has(id) ? "xi" : porId.has(id) ? (porId.get(id).ent ? "entrou" : "banco") : "fora");
    const curto = (id, nome) => { const j = porId.get(id); return (j && j.nc) || nome || ""; };
    const r = { form: L.form, xi: xi.length };
    // base: quem começou ao menos 3 dos últimos 5 (ou 60% dos que o robô tem)
    if (t5 && t5.j && t5.j.length >= 3 && t5.p) {
      const n = t5.j.length, corte = Math.max(2, Math.ceil(n * 0.6));
      const regs = Object.entries(t5.p).filter(([, v]) => conta1(v[2]) >= corte);
      const reg = xi.filter((j) => regs.some(([aid]) => aid === j.id)).length;
      r.base = { n, corte, reg, est: reg >= 9 ? "titular" : reg >= 6 ? "mesclado" : "reserva",
        fora: regs.filter(([aid]) => !ids.has(aid)).sort((a, b) => conta1(b[1][2]) - conta1(a[1][2])).slice(0, 6).map(([aid, v]) => [curto(aid, v[0]), onde(aid)]) };
      // goleiro que mais começou (só quando ele é claramente o titular: 3 ou mais dos últimos 5)
      const gks = Object.entries(t5.p).filter(([, v]) => grupo(v[1]) === "G").sort((a, b) => conta1(b[1][2]) - conta1(a[1][2]));
      if (gks.length && conta1(gks[0][1][2]) >= corte && !ids.has(gks[0][0])) r.gk = { n: curto(gks[0][0], gks[0][1][0]), onde: onde(gks[0][0]), t: conta1(gks[0][1][2]), de: n };
    }
    // artilheiro da temporada (3 gols ou mais, e sozinho no topo)
    const arts = Object.entries(el).filter(([, v]) => v.g >= 3).sort((a, b) => b[1].g - a[1].g);
    if (arts.length && (arts.length === 1 || arts[0][1].g > arts[1][1].g) && !ids.has(arts[0][0])) r.art = { n: curto(arts[0][0], arts[0][1].n), g: arts[0][1].g, onde: onde(arts[0][0]) };
    // substituições: grupo de quem entra (elenco) e de quem sai (escalação; se ele mesmo veio do banco, elenco)
    // a ESPN às vezes dá ao jogador a ficha de um xará goleiro: aí vale a posição em que ele começou jogos
    const grupoDe = (id) => { const j = porId.get(id), g = (j && j.tit && grupo(j.pos)) || grupo((el[id] || {}).pos) || "", v = g === "G" && !(j && j.tit) && t5 && t5.p && t5.p[id]; return (v && GRUPO_PT[v[3]]) || g; };
    // goleiro entrando no lugar de jogador de linha só existe se o goleiro foi expulso; fora disso a ficha está trocada: sem posição
    const gkFora = xi.some((j) => grupo(j.pos) === "G" && j.vm > 0), entrou = (ent, sai) => { const g = grupoDe(ent); return g === "G" && !gkFora && sai && grupoDe(sai) !== "G" ? "" : g; };
    const subs = [], vistos = new Set();
    for (const j of L.jog.filter((x) => x.ent)) {
      const tr = trocas.find((t) => t.ent === j.id);
      const sai = j.por || (tr && tr.sai) || "";
      vistos.add(j.id);
      subs.push([valMin(tr && tr.min), curto(j.id, j.n), entrou(j.id, sai), sai ? curto(sai, (el[sai] || {}).n) : "", sai ? grupoDe(sai) : ""]);
    }
    for (const t of trocas) if (!vistos.has(t.ent) && porId.has(t.ent)) subs.push([valMin(t.min), curto(t.ent), entrou(t.ent, t.sai), t.sai ? curto(t.sai) : "", t.sai ? grupoDe(t.sai) : ""]);
    subs.sort((a, b) => (a[0] ?? 999) - (b[0] ?? 999));
    r.subs = subs;
    return r;
  }
}
