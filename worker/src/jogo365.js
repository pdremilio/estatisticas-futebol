/* ScanBall · lances de um jogo ENCERRADO pelo 365Scores (GET /g365?d=início&h=mandante&a=visitante)
 *
 * Para o gráfico de pressão dos jogos passados que não têm narração na ESPN (ex.: Liga Saudita): o 365Scores
 * guarda, de cada jogo, todos os chutes com o minuto e o resultado (no gol, fora, trave, bloqueado) e os
 * gols, cartões e substituições. O servidor acha o jogo pelo dia e pelos nomes dos times, resume (~2 KB) e
 * guarda para sempre (jogo encerrado não muda), então cada jogo é buscado no 365Scores uma vez só.
 *
 * Resposta: { ok, id, ev: [[per, base, acréscimo, "h"|"a", tipo, jogador], ...] }
 *   tipo: gol, alvo, fora, bloq, trave, amarelo, vermelho, sub
 */
import { parear } from "./push.js";

const S365 = "https://webws.365scores.com/web/";
const Q365 = "appTypeId=5&langId=31&timezoneName=America/Sao_Paulo&userCountryId=21";
const DIA_MS = 6 * 3600e3;

async function json(url, ms = 9000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { "User-Agent": "Mozilla/5.0 ScanBall" } });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; } finally { clearTimeout(t); }
}
// "90+4'" -> [90, 4]
const tempoDe = (s) => { const m = String(s || "").match(/(\d+)(?:\s*\+\s*(\d+))?/); return m ? [Number(m[1]), Number(m[2] || 0)] : null; };
// minuto do 365Scores -> período, minuto base e acréscimo (45+2 é do 1º tempo; 90+3 do 2º)
function slot(min, ad) {
  if (min == null || isNaN(min)) return null;
  min = Math.round(min); ad = Math.round(ad || 0);
  if (min <= 45) return [1, Math.max(1, min), ad];
  if (min <= 90) return [2, min, ad];
  if (min <= 105) return [3, min, ad];
  return [4, Math.min(120, min), ad];
}
// resultado do chute (nomes em português, com o número como reserva)
function tipoChute(o) {
  const n = String((o && o.name) || "").toLowerCase();
  if (/gol/.test(n) && !/fora|perd/.test(n)) return "gol";
  if (/trave|poste|travess/.test(n)) return "trave";
  if (/bloq/.test(n)) return "bloq";
  if (/defend|salv|no alvo|no gol/.test(n)) return "alvo";
  if (/perd|fora|errad/.test(n)) return "fora";
  return { 1: "fora", 2: "alvo", 3: "trave", 4: "bloq", 5: "gol" }[o && o.id] || "fora";
}
function tipoEvento(nome) {
  const n = String(nome || "").toLowerCase();
  if (/substitu/.test(n)) return "sub";
  if (/vermelh|red/.test(n)) return "vermelho";
  if (/amarel|yellow/.test(n)) return "amarelo";
  if (/^gol|goal|pênalti marcado|penalty goal/.test(n) && !/perdid|missed|anulad/.test(n)) return "gol";
  return "";
}

export class Jogos365 {
  constructor(storage) { this.st = storage; this.dias = new Map(); this.mem = new Map(); }

  // jogos de um dia (no fuso de Brasília, como o 365Scores separa)
  async dia(data) {
    const c = this.dias.get(data);
    if (c && Date.now() - c.em < DIA_MS) return c.jogos;
    const [a, m, d] = data.split("-");
    const r = await json(`${S365}games/allscores/?${Q365}&sports=1&startDate=${d}/${m}/${a}&endDate=${d}/${m}/${a}&showOdds=false`, 12000);
    if (!r || !Array.isArray(r.games)) return c ? c.jogos : null;
    const jogos = r.games.map((g) => ({ id: g.id, ko: g.startTime, st: g.statusGroup, h: [(g.homeCompetitor || {}).name, (g.homeCompetitor || {}).shortName].join(" "), a: [(g.awayCompetitor || {}).name, (g.awayCompetitor || {}).shortName].join(" ") }));
    this.dias.set(data, { em: Date.now(), jogos });
    if (this.dias.size > 20) this.dias.delete(this.dias.keys().next().value);
    return jogos;
  }

  // acha o id do jogo no 365Scores pelo horário e pelos nomes dos times (guardado: cada jogo é procurado uma vez)
  async acharId(d, h, a, soEncerrados) {
    const ko = Date.parse(d);
    const chave = `p:${new Date(ko).toISOString().slice(0, 16)}|${h}|${a}`.toLowerCase();
    let id = this.mem.get(chave) || (await this.st.get(chave));
    if (id) return id;
    // o dia no fuso do 365Scores (Brasília); jogo perto da meia-noite pode estar no dia vizinho
    const local = new Date(ko - 3 * 3600e3).toISOString().slice(0, 10);
    const viz = new Date(ko - 3 * 3600e3 + (new Date(ko - 3 * 3600e3).getUTCHours() < 4 ? -1 : 1) * 86400e3).toISOString().slice(0, 10);
    for (const dia of [local, viz]) {
      const lista = await this.dia(dia);
      if (!lista) continue;
      const g = parear({ h, a, ko: d }, soEncerrados ? lista.filter((x) => x.st === 4) : lista, (x) => x.ko, (x) => x.h, (x) => x.a);
      if (g) { id = g.id; break; }
    }
    if (!id) return null;
    this.mem.set(chave, id);
    await this.st.put(chave, id);
    return id;
  }

  async rota(url) {
    const d = url.searchParams.get("d") || "", h = (url.searchParams.get("h") || "").slice(0, 80), a = (url.searchParams.get("a") || "").slice(0, 80);
    const ko = Date.parse(d);
    if (!h || !a || isNaN(ko) || ko > Date.now()) return { ok: 0, erro: "parâmetros" };
    const id = await this.acharId(d, h, a, true);
    if (!id) return { ok: 0, erro: "jogo não encontrado" };
    const ck = "g:" + id;
    let res = this.mem.get(ck) || (await this.st.get(ck));
    if (!res) {
      const r = await json(`${S365}game/?${Q365}&gameId=${id}`, 12000);
      const g = r && r.game;
      if (!g) return { ok: 0, erro: "365Scores não respondeu" };
      res = this.resumir(g);
      if (g.statusGroup === 4) await this.st.put(ck, res); // só guarda para sempre quando o jogo acabou
    }
    this.mem.set(ck, res);
    if (this.mem.size > 300) this.mem.delete(this.mem.keys().next().value);
    return res;
  }

  // ---------- escalação provável e desfalques ANTES do jogo (GET /des?d=início&h=mandante&a=visitante)
  // Resposta: { ok, id, st, lados: { h: L, a: L }, acerto: { n, media } }
  //   L = { form, conf, tit: [[nome, curto, num, linha, lado(0-100), posição]], banco: [[nome, curto, num]],
  //         fora: [[nome, motivo, volta, tipo]], duvida: [[nome, motivo, volta]], pend: [[nome, amarelos]] }
  //   tipo: "lesao" | "susp" | "outro". A provável é um palpite do 365Scores (conf = false até sair a oficial).
  // Também mede o palpite: guarda a última provável antes da confirmação e, quando a oficial sai, conta quantos
  // titulares ela acertou (acerto.media = média de acertos por time, de 0 a 11).
  async desfalques(url) {
    const d = url.searchParams.get("d") || "", h = (url.searchParams.get("h") || "").slice(0, 80), a = (url.searchParams.get("a") || "").slice(0, 80);
    const ko = Date.parse(d), agora = Date.now();
    if (!h || !a || isNaN(ko) || ko > agora + 8 * 86400e3 || ko < agora - 86400e3) return { ok: 0, erro: "parâmetros" };
    const id = await this.acharId(d, h, a, false);
    if (!id) return { ok: 0, erro: "jogo não encontrado no 365Scores" };
    const ck = "des:" + id, c = this.mem.get(ck);
    const validade = ko - agora < 3 * 3600e3 ? 4 * 60e3 : 20 * 60e3; // perto do jogo a escalação muda mais
    if (c && agora - c.em < validade) return c.r;
    const r = await json(`${S365}game/?${Q365}&gameId=${id}`, 12000);
    const g = r && r.game;
    if (!g) return c ? c.r : { ok: 0, erro: "365Scores não respondeu" };
    const nomes = new Map((g.members || []).map((m) => [m.id, m]));
    const lados = {};
    for (const [l, comp] of [["h", g.homeCompetitor], ["a", g.awayCompetitor]]) {
      const lu = (comp && comp.lineups) || {};
      const conf = lu.isProbable === false && !/não confirm|not confirm/i.test(lu.status || "");
      const L = { form: lu.formation || "", conf, tit: [], banco: [], fora: [], duvida: [], pend: [] };
      for (const m of lu.members || []) {
        const p = nomes.get(m.id) || {}, nome = p.name || "", curto = p.shortName || nome, num = p.jerseyNumber != null ? p.jerseyNumber : "";
        const inj = m.injury || {}, motivo = String(inj.reason || m.statusText || "").slice(0, 60), volta = String(inj.expectedReturn || "").slice(0, 40);
        if (m.status === 1) { const y = m.yardFormation || {}; L.tit.push([nome, curto, num, y.line || 0, y.fieldSide != null ? y.fieldSide : 50, ((m.formation || {}).name || (m.position || {}).name || "").slice(0, 30)]); }
        else if (m.status === 2) L.banco.push([nome, curto, num]);
        else if (m.status === 5 || m.isDoubtful) L.duvida.push([nome, motivo, volta]);
        else if (m.status === 3) L.fora.push([nome, motivo, volta, /suspen|cart|expuls/i.test(motivo) || inj.categoryId === 2 ? "susp" : inj.categoryId === 1 ? "lesao" : "outro"]);
      }
      for (const p of g.members || []) {
        if (p.competitorId !== (comp || {}).id || !p.suspensionRisk) continue;
        const am = ((p.suspensionStats || [])[0] || {}).value;
        L.pend.push([p.name || "", am != null ? Number(am) : null]);
      }
      lados[l] = L;
    }
    const acerto = await this.medirProvavel(id, g, lados);
    const res = { ok: 1, id, st: g.statusGroup, lados, acerto };
    this.mem.set(ck, { em: agora, r: res });
    if (this.mem.size > 300) this.mem.delete(this.mem.keys().next().value);
    return res;
  }
  async medirProvavel(id, g, lados) {
    let ac = (await this.st.get("acerto365")) || { n: 0, soma: 0, ult: [] };
    const conf = lados.h.conf && lados.a.conf;
    if (!conf && g.statusGroup === 2 && lados.h.tit.length === 11 && lados.a.tit.length === 11) {
      await this.st.put("prev:" + id, { h: lados.h.tit.map((x) => x[0]), a: lados.a.tit.map((x) => x[0]) });
    } else if (conf && !(await this.st.get("medido:" + id))) {
      const prev = await this.st.get("prev:" + id);
      if (prev && lados.h.tit.length === 11 && lados.a.tit.length === 11) {
        const hit = (l) => lados[l].tit.filter((x) => prev[l].includes(x[0])).length;
        const hh = hit("h"), aa = hit("a");
        ac = { n: ac.n + 2, soma: ac.soma + hh + aa, ult: [[id, hh, aa]].concat(ac.ult || []).slice(0, 60) };
        await this.st.put("acerto365", ac);
        await this.st.put("medido:" + id, 1);
        await this.st.delete("prev:" + id);
      }
    }
    return { n: ac.n, media: ac.n ? Math.round((ac.soma / ac.n) * 10) / 10 : null };
  }

  resumir(g) {
    const hid = (g.homeCompetitor || {}).id;
    const nomes = new Map();
    for (const m of (g.members || [])) nomes.set(m.id, m.shortName || m.name || "");
    const ev = [];
    // chutes (os gols vêm dos eventos, para não contar duas vezes)
    for (const c of ((g.chartEvents || {}).events || [])) {
      const k = tipoChute(c.outcome);
      if (k === "gol") continue;
      const t = tempoDe(c.time), s = t && slot(t[0], t[1]);
      if (!s) continue;
      ev.push([...s, c.competitorNum === 2 ? "a" : "h", k, nomes.get(c.playerId) || ""]);
    }
    for (const e of (g.events || [])) {
      const k = tipoEvento((e.eventType || {}).name);
      if (!k) continue;
      const s = slot(e.gameTime, e.addedTime);
      if (!s) continue;
      const nome = nomes.get(e.playerId) || "";
      const sai = k === "sub" && e.extraPlayers && e.extraPlayers[0] ? nomes.get(e.extraPlayers[0]) || "" : "";
      ev.push([...s, e.competitorId === hid ? "h" : "a", k, nome, sai]);
    }
    ev.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
    return { ok: 1, id: g.id, chutes: ((g.chartEvents || {}).events || []).length, ev };
  }
}
