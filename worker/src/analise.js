/* ScanBall · arquivo da Análise ScanBall (GET/POST /an)
 *
 * O site calcula a Análise de cada dia no navegador e manda para cá as indicações (até 12 jogos por método) dos
 * jogos que ainda não começaram. Aqui elas ficam guardadas por dia ("an:AAAA-MM-DD"):
 * - jogo que já começou fica CONGELADO com a última indicação de antes do apito (o resultado não mexe nela);
 * - jogo que ainda não começou é trocado pela indicação mais nova (odds e escalações mudam ao longo do dia).
 * Assim dá para conferir depois, com ✅/❌, como cada método se saiu — e medir o acerto de semanas e meses.
 *
 *   POST /an  {dia, v (versão da regra), jogos: {k: {c, i, d, h, a}}, m: {metodo: [{k, pos, nota, odd, fl, pl, ct, lim, ent, fim, oj, tot, tags}]}}
 *   GET  /an?d=AAAA-MM-DD            um dia
 *   GET  /an?de=AAAA-MM-DD&ate=...   vários dias (até 62), para o desempenho dos métodos
 */
const METODOS = new Set(["decisivos", "over", "back1", "fav2", "lay10"]);
const DIA = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CORPO = 120000, MAX_POR_METODO = 12, MAX_TAGS = 9, GUARDA_DIAS = 400;
const txt = (s, n) => String(s == null ? "" : s).slice(0, n);

function limparItem(x, jogos, v) {
  if (!x || typeof x !== "object" || !jogos[x.k]) return null;
  const o = { k: txt(x.k, 40), pos: Math.max(0, Math.min(99, Number(x.pos) || 0)), nota: Math.max(0, Math.min(100, Math.round(Number(x.nota) || 0))) };
  if (Number(x.odd) > 1 && Number(x.odd) < 100) o.odd = Math.round(Number(x.odd) * 100) / 100;
  if (x.fl === "h" || x.fl === "a") o.fl = x.fl;
  if (x.pl === "1x0" || x.pl === "0x1") o.pl = x.pl;
  // para conferir depois com a mesma regra: tipo da condicional, minuto do fecho, janela da entrada tardia e odd justa do lay
  if (x.ct === "vence" || x.ct === "precisa") o.ct = x.ct;
  for (const c of ["lim", "ent", "fim"]) if (Number(x[c]) >= 1 && Number(x[c]) <= 90) o[c] = Math.round(Number(x[c]));
  if (Number(x.oj) > 1 && Number(x.oj) < 100) o.oj = Math.round(Number(x.oj) * 10) / 10;
  if (Number(x.tot) > 0 && Number(x.tot) < 15) o.tot = Math.round(Number(x.tot) * 100) / 100;
  if (v > 1) o.v = v; // regra da Análise com que a indicação foi feita (sem v = 1, período de testes)
  if (Array.isArray(x.tags)) o.tags = x.tags.slice(0, MAX_TAGS).filter(Array.isArray).map((t) => [txt(t[0], 6), txt(t[1], 200)].concat(t[2] ? [txt(t[2], 10)] : []));
  return o;
}
function limparJogo(j) {
  if (!j || typeof j !== "object" || !Date.parse(j.d)) return null;
  return { c: txt(j.c, 12), i: txt(j.i, 20), d: txt(j.d, 30), h: txt(j.h, 20), a: txt(j.a, 20) };
}

export class Analises {
  constructor(storage) { this.storage = storage; this.faxinaEm = 0; }

  async rota(req, url) {
    if (req.method === "POST") return this.guardar(await req.text());
    const d = url.searchParams.get("d");
    if (d) return DIA.test(d) ? { ok: 1, dia: d, an: (await this.storage.get("an:" + d)) || null } : { ok: 0, erro: "dia inválido" };
    const de = url.searchParams.get("de"), ate = url.searchParams.get("ate");
    if (!DIA.test(de || "") || !DIA.test(ate || "") || de > ate) return { ok: 0, erro: "use ?d=AAAA-MM-DD ou ?de=...&ate=..." };
    if ((Date.parse(ate) - Date.parse(de)) / 864e5 > 62) return { ok: 0, erro: "no máximo 62 dias" };
    const m = await this.storage.list({ prefix: "an:", start: "an:" + de, end: "an:" + ate + "~" });
    const dias = {};
    for (const [k, v] of m) dias[k.slice(3)] = v;
    return { ok: 1, dias };
  }

  async guardar(corpo) {
    if (!corpo || corpo.length > MAX_CORPO) return { ok: 0, erro: "corpo grande demais" };
    let b;
    try { b = JSON.parse(corpo); } catch (e) { return { ok: 0, erro: "json" }; }
    if (!b || !DIA.test(b.dia || "") || !b.jogos || !b.m) return { ok: 0, erro: "formato" };
    // só aceita o dia de ontem, hoje e amanhã (pelo relógio do servidor)
    const dist = Math.abs(Date.parse(b.dia + "T12:00:00Z") - Date.now()) / 864e5;
    if (!(dist < 2.5)) return { ok: 0, erro: "dia fora do período" };
    const novosJogos = {};
    for (const [k, j] of Object.entries(b.jogos).slice(0, 300)) { const x = limparJogo(j); if (x) novosJogos[txt(k, 40)] = x; }
    const chave = "an:" + b.dia;
    const velho = (await this.storage.get(chave)) || { jogos: {}, m: {} };
    // site aberto há tempo, com a regra antiga, não apaga as indicações da regra nova
    const v = Math.max(1, Math.min(99, Math.round(Number(b.v) || 1)));
    if ((velho.v || 1) > v) return { ok: 1, guardados: 0, antiga: 1 };
    const agora = Date.now();
    const comecou = (k) => { const j = velho.jogos[k] || novosJogos[k]; return !!j && Date.parse(j.d) <= agora; };
    const out = { v, jogos: {}, m: {}, em: new Date().toISOString() };
    for (const met of METODOS) {
      const ficam = (velho.m[met] || []).filter((x) => comecou(x.k));         // congelados (jogo já começou)
      const vistos = new Set(ficam.map((x) => x.k));
      const novos = (Array.isArray(b.m[met]) ? b.m[met] : []).slice(0, MAX_POR_METODO)
        .map((x) => limparItem(x, novosJogos, v)).filter((x) => x && !vistos.has(x.k) && !comecou(x.k));
      out.m[met] = ficam.concat(novos);
      for (const x of out.m[met]) out.jogos[x.k] = comecou(x.k) ? velho.jogos[x.k] || novosJogos[x.k] : novosJogos[x.k];
    }
    await this.storage.put(chave, out);
    if (agora - this.faxinaEm > 864e5) { // faxina: apaga os dias com mais de 400 dias
      this.faxinaEm = agora;
      const limite = new Date(agora - GUARDA_DIAS * 864e5).toISOString().slice(0, 10);
      const velhos = await this.storage.list({ prefix: "an:", end: "an:" + limite });
      if (velhos.size) await this.storage.delete([...velhos.keys()].slice(0, 128));
    }
    return { ok: 1, guardados: Object.values(out.m).reduce((s, l) => s + l.length, 0) };
  }
}
