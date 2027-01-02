/* ScanBall — ao vivo.
 * API 1 (5DollarFootballAPI, pelo servidor do ScanBall na Cloudflare, a cada 8 s): a principal. Placar, minuto, lances
 *   (gol, chute, escanteio, cartão, substituição) e ataques perigosos: é ela que mexe as barras do gráfico na hora.
 * API 2 (365Scores, direto do navegador): cuida sozinha dos jogos que a API 1 não tem (ex.: copas) e, nos outros,
 *   refina o gráfico com 1 a 2 min de atraso (passes do minuto e xG de cada chute). Também encerra os jogos que a
 *   foto do robô ainda dá como rolando. O xG do painel vem dela.
 * ESPN: só nas tarefas de pré e pós-jogo (escalações, narração de jogos encerrados) e de reserva se as duas APIs caírem.
 * Para desligar o ao vivo: window.SB_CONFIG.espn = false (config.js).
 */
(function () {
  "use strict";
  const C = window.SB_CONFIG || {};
  const LIGADO = C.espn !== false;
  const BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer/";
  const CORE = "https://sports.core.api.espn.com/v2/sports/soccer/leagues/"; // minutos jogados de cada atleta
  const ESPN = { BSA: "bra.1", PL: "eng.1", PD: "esp.1", SA: "ita.1", BL1: "ger.1", FL1: "fra.1", PPL: "por.1", DED: "ned.1", ELC: "eng.2", CL: "uefa.champions" };
  // liga da ESPN de cada competição: a beta 5 grava no próprio dado ("espn"); a football-data usa a tabela acima
  const lgDe = (code) => ((dados && dados.competicoes[code]) || {}).espn || ESPN[code];
  const codigos = () => Object.keys((dados && dados.competicoes) || {}).filter((c) => lgDe(c));
  const CICLO_VIVO = 20000, CICLO_CALMO = 60000, DETALHE_PRE = 120000, ELENCO_VALIDADE = 6 * 3600e3;
  // jogo aberto rolando: a narração da ESPN é buscada a cada 10 s (a lista e o painel seguem a cada 20 s)
  const DETALHE_VIVO = 10000;

  // ---------- nomes parecidos (mesma regra do atualizador de odds)
  // ("al"/"el" também: na Arábia quase todo time é "Al ...", e isso fazia times diferentes parecerem iguais)
  const GENERICOS = new Set(["fc", "afc", "cf", "sc", "ec", "ac", "as", "ss", "club", "clube", "de", "da", "do", "del", "futebol", "football", "calcio", "cd", "ud", "fk", "sv", "sad", "the", "and", "esporte", "al", "el", "la", "los", "saudi", "fsc", "sfc"]);
  const tokens = (nome) => new Set(String(nome || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !GENERICOS.has(t)));
  // distância de edição (para grafias diferentes do mesmo nome: Ettifaq/Ittifaq, Qadsiah/Qadisiyah, Taawoun/Taawon)
  function distancia(a, b) {
    const m = a.length, n = b.length;
    let ant = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(ant[j] + 1, cur[j - 1] + 1, ant[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      ant = cur;
    }
    return ant[n];
  }
  const tokIgual = (x, y) => x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x)))
    || (Math.min(x.length, y.length) >= 5 && 1 - distancia(x, y) / Math.max(x.length, y.length) >= 0.7);
  // nota de 0 a 1: metade pelo nome menor coberto, metade pelo maior. "Al Riyadh" bate mais com "Al Riyadh SC"
  // do que com "Al Hilal Riyadh" (antes os dois davam 100% e o jogo podia pegar o gráfico de outro)
  function parecido(a, b) {
    if (!a.size || !b.size) return 0;
    let hits = 0;
    for (const x of a) for (const y of b) if (tokIgual(x, y)) { hits++; break; }
    return (hits / Math.min(a.size, b.size) + Math.min(1, hits / Math.max(a.size, b.size))) / 2;
  }

  let dados = null, timer = null, rodando = false, inicioCiclo = 0, geracao = 0;
  // página "dormindo" (aba em segundo plano, PC suspenso): o navegador segura os relógios; quando volta, anota a hora
  let acordouEm = 0, pulsoEm = Date.now();
  setInterval(() => { const t = Date.now(); if (t - pulsoEm > 30000) acordouEm = t; pulsoEm = t; }, 5000);
  try { document.addEventListener("visibilitychange", () => { if (!document.hidden) acordouEm = Date.now(); }); } catch (e) {}
  let falhasSeguidas = 0, indisponivel = false; // ESPN fora do ar: 3 ciclos seguidos sem resposta
  const LIMITE_BUSCA = 10000, CICLO_TRAVADO = 45000, FALHAS_AVISO = 3;
  const casados = new Map(); // "code:idESPN" -> partida do site
  const ultimoDetalhe = new Map(); // "code:idESPN" -> horário da última busca do detalhe
  const elencos = new Map(); // "liga:idTime" -> { em, jog: {idAtleta: números}, temporada }

  // a ESPN organiza o placar pelo dia no horário dos EUA (Nova York): jogo às 21h30 de Brasília ainda é "hoje" lá
  // (o formatador é criado uma vez só: criar um por jogo a cada 20 s pesava no celular)
  const FMT_NY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
  const diaESPN = (iso) => FMT_NY.format(new Date(iso)).replace(/-/g, "");

  // jogo na janela: de 75 min antes até 3h30 depois do início; se a football-data ainda não deu o jogo como
  // encerrado, continua acompanhando por até 12 h (até o placar final chegar)
  function naJanela(p, agora) {
    const t = Date.parse(p.d), s = p._orig ? p._orig.s : p.s;
    if (["POSTPONED", "CANCELLED"].includes(s) || agora < t - 75 * 60e3) return false;
    return agora <= t + 3.5 * 3600e3 || (s !== "FINISHED" && agora <= t + 12 * 3600e3);
  }
  function buscasAtivas() {
    const agora = Date.now(), lista = new Map(); // "liga|dia" -> [code, dia]
    for (const code of codigos()) {
      const comp = dados.competicoes[code];
      for (const p of (comp && comp.partidas) || []) {
        if (!naJanela(p, agora)) continue;
        const dia = diaESPN(p.d);
        lista.set(code + "|" + dia, [code, dia]);
      }
    }
    return [...lista.values()];
  }

  function acharPartida(code, ev) {
    const chave = code + ":" + ev.id;
    if (casados.has(chave)) return casados.get(chave);
    if (dados.fonte === "espn") {
      // beta 5: o jogo do site já é o jogo da ESPN (mesmo código)
      const p = (dados.competicoes[code].partidas || []).find((x) => String(x.i) === String(ev.id)) || null;
      if (p) casados.set(chave, p);
      return p;
    }
    const c = ev.competitions && ev.competitions[0];
    if (!c) return null;
    const casa = c.competitors.find((x) => x.homeAway === "home"), fora = c.competitors.find((x) => x.homeAway === "away");
    if (!casa || !fora) return null;
    // nomes + sigla (ex.: "CAP" do Athletico-PR), para casar times com nome bem diferente nas duas APIs
    const nomes = (t) => tokens([t.displayName, t.shortDisplayName, t.name, t.location, t.abbreviation].join(" "));
    const th = nomes(casa.team), ta = nomes(fora.team), quando = Date.parse(ev.date);
    const T = dados.times || {};
    let melhor = null, nota = 0;
    for (const p of dados.competicoes[code].partidas) {
      if (!p.h || !p.a) continue;
      const dif = Math.abs(Date.parse(p.d) - quando);
      if (dif > 3 * 3600e3) continue;
      const sh = parecido(th, tokens((T[p.h] || {}).n + " " + (T[p.h] || {}).c + " " + ((T[p.h] || {}).t || ""))), sa = parecido(ta, tokens((T[p.a] || {}).n + " " + (T[p.a] || {}).c + " " + ((T[p.a] || {}).t || "")));
      if (sh + sa === 0) continue;
      if ((sh === 0 || sa === 0) && dif > 20 * 60e3) continue; // só um nome bateu: exige horário quase igual
      const n = sh + sa - dif / 86400e3;
      if (n > nota) { melhor = p; nota = n; }
    }
    if (melhor) casados.set(chave, melhor);
    return melhor;
  }

  // ---------- placar do 1º tempo pelos gols do placar da ESPN (o da football-data chega atrasado)
  function primeiroTempo(c, casa, fora) {
    const gols = (c.details || []).filter((d) => d.scoringPlay);
    const fh = Number(casa.score) || 0, fa = Number(fora.score) || 0;
    const conta = (inverteContra) => {
      const t = { h: 0, a: 0, ht: { h: 0, a: 0 } };
      for (const d of gols) {
        let l = d.team && String(d.team.id) === String(casa.team.id) ? "h" : "a";
        if (inverteContra && d.ownGoal) l = l === "h" ? "a" : "h";
        t[l]++;
        const disp = String((d.clock && d.clock.displayValue) || "");
        if (/^45'?\s*\+/.test(disp) || (parseInt(disp, 10) || 99) <= 45) t.ht[l]++;
      }
      return t;
    };
    // confere com o placar; se não bater, tenta o gol contra do outro lado; se ainda não bater, não arrisca
    for (const inv of [false, true]) { const t = conta(inv); if (t.h === fh && t.a === fa) return [t.ht.h, t.ht.a]; }
    return null;
  }

  // jogo nosso rolando (ou para começar) que não foi achado na ESPN: avisa na página do jogo
  function marcarSemPar(placares) {
    const agora = Date.now();
    let mudou = false;
    for (const [code, r] of placares) {
      if (!r) continue;
      for (const p of (dados.competicoes[code] || {}).partidas || []) {
        if (p.vv && p.vv.espn) continue;
        const sem = naJanela(p, agora) && agora >= Date.parse(p.d) - 30 * 60e3 && (p._orig ? p._orig.s : p.s) !== "FINISHED";
        if (!!p.semEspn !== sem) { p.semEspn = sem; mudou = true; }
      }
    }
    return mudou;
  }

  // ---------- placar (lista de jogos)
  function aplicarPlacar(code, ev) {
    const p = acharPartida(code, ev);
    if (!p) return false;
    const c = ev.competitions[0], st = ev.status || {}, tp = st.type || {};
    const casa = c.competitors.find((x) => x.homeAway === "home"), fora = c.competitors.find((x) => x.homeAway === "away");
    const antes = JSON.stringify([p.s, p.fh, p.fa, p.du, p.hh, p.ha, p.vv && p.vv.min]);
    if (!p._orig) p._orig = { s: p.s, fh: p.fh, fa: p.fa, hh: p.hh, ha: p.ha };
    const vv = (p.vv = p.vv || {});
    vv.espn = { lg: lgDe(code), id: ev.id, code };
    vv.soEsc = false;
    vv.tid = { h: casa.team && casa.team.id, a: fora.team && fora.team.id };
    vv.st = tp.state;
    vv.clk = st.displayClock || ""; vv.per = st.period || 0; vv.perEspn = st.period || vv.perEspn || 0;
    vv.fonte = "ESPN";
    vv.em = new Date().toISOString();
    p.semEspn = false;
    if (tp.state === "in") {
      p.s = /HALFTIME/.test(tp.name || "") ? "PAUSED" : "IN_PLAY";
      p.fh = Number(casa.score); p.fa = Number(fora.score);
      // a 5Dollar atualiza o placar a cada 8 s (a ESPN, a cada 20 s): enquanto ela estiver em dia, o placar é o dela
      const d5p = vv.d5Placar;
      if (d5p && Date.now() - d5p.em < 45000) { p.fh = d5p.h; p.fa = d5p.a; }
      vv.min = p.s === "PAUSED" ? "Intervalo" : st.displayClock || tp.shortDetail || "";
    } else if (tp.state === "post" && tp.completed && !/POSTPONED|CANCEL|ABANDON/.test(tp.name || "")) {
      p.s = "FINISHED"; p.fh = Number(casa.score); p.fa = Number(fora.score); vv.min = ""; vv.fimEspn = true;
      if (/AET|EXTRA/.test(tp.name || "")) p.du = "EXTRA_TIME";
      if (/PEN/.test(tp.name || "")) p.du = "PENALTY_SHOOTOUT";
    } else if (/POSTPONED/.test(tp.name || "")) {
      p.s = "POSTPONED"; vv.min = "";
    } else if (/CANCEL/.test(tp.name || "")) {
      p.s = "CANCELLED"; vv.min = "";
    } else if (/SUSPENDED|ABANDON/.test(tp.name || "")) {
      p.s = "SUSPENDED"; vv.min = "";
    } else {
      vv.min = "";
    }
    // 1º tempo: no intervalo, no 2º tempo e no fim vem dos gols da ESPN; durante o 1º tempo fica vazio
    if (tp.state === "in" || p.s === "FINISHED") {
      if (p.s === "IN_PLAY" && (st.period || 1) < 2) { p.hh = null; p.ha = null; }
      else { const ht = primeiroTempo(c, casa, fora); if (ht) { p.hh = ht[0]; p.ha = ht[1]; } }
    }
    // a 5Dollar em dia manda no minuto, no intervalo e no placar (a ESPN só decide o fim do jogo)
    if (!vv.fimEspn) {
      if (vv.d5Fim) { p.s = "FINISHED"; vv.st = "post"; vv.min = ""; }
      else if (aplicarStatus5d(p) && vv.d5Placar && Date.now() - vv.d5Placar.em < 45000) { p.fh = vv.d5Placar.h; p.fa = vv.d5Placar.a; }
    }
    if (vv.pr) recalcularAtual(p);
    return antes !== JSON.stringify([p.s, p.fh, p.fa, p.du, p.hh, p.ha, vv.min]);
  }
  // situação do jogo pela 5Dollar (status_code): minuto ("48", "45+2"), intervalo ou fim
  function estado5d(cod) {
    const s = String(cod == null ? "" : cod).trim(), low = s.toLowerCase(), m = parseInt(s, 10);
    if (m >= 1 && m <= 130) return { m, txt: (/\+/.test(s) ? s.replace(/\s+/g, "").replace(/'+$/, "") : String(m)) + "'" };
    if (/(^|[^a-z])(ht|half|break|interval)/.test(low)) return { ht: true };
    if (/(^|[^a-z])(ft|full|aet|pen|finish|ended|end)/.test(low)) return { fim: true };
    return null;
  }
  // a 5Dollar conta o minuto corrido: nos acréscimos do 1º tempo manda "47", "48"... Só é 2º tempo se já houve
  // intervalo, se a ESPN diz que é, se passou dos 60' ou se a 5Dollar já registrou o placar do 1º tempo
  function tempoDo5d(vv, m, fx) {
    if (!(m > 45)) return 1;
    if (vv.ht5 || (vv.perEspn || 0) >= 2 || m > 60) return 2;
    const evs = fx && Array.isArray(fx.events) ? fx.events : [];
    if (evs.some((e) => e && (e.type === "period_score" || /second|^2/.test(String(e.period || ""))))) return 2;
    return 1;
  }
  function aplicarStatus5d(p) {
    const vv = p.vv, s = vv && vv.d5St;
    if (!s || vv.fimEspn || Date.now() - s.em > 45000) return false;
    if (s.fim) { p.s = "FINISHED"; vv.st = "post"; vv.min = ""; vv.d5Fim = true; return true; }
    if (s.ht) {
      p.s = "PAUSED"; vv.st = "in"; vv.min = "Intervalo"; vv.ht5 = true;
      const pl = vv.d5Placar && Date.now() - vv.d5Placar.em < 45000 ? [vv.d5Placar.h, vv.d5Placar.a] : [p.fh, p.fa];
      if (p.hh == null && pl[0] != null) { p.hh = pl[0]; p.ha = pl[1]; } // placar do 1º tempo
      return true;
    }
    p.s = "IN_PLAY"; vv.st = "in"; vv.min = s.txt; vv.clk = s.txt;
    if (s.per === 2 && (vv.per || 1) < 2) vv.per = 2;
    if (s.per === 1 && (vv.per || 0) !== 1 && !vv.ht5 && (vv.perEspn || 0) < 2) vv.per = 1;
    return true;
  }

  // ---------- gráfico de pressão: uma barra por minuto (acréscimos ganham barras próprias: 45+1, 45+2...)
  // peso de cada lance na barra do minuto em que aconteceu (lances de falta/cartão/substituição não pesam)
  const PESO = { gol: 5, alvo: 3, trave: 2.5, fora: 1.5, bloq: 1.5, esc: 1.5, imped: 0.5, falta: 0.5 };
  // a ESPN separa os gols por tipo (goal---header, goal---free-kick, own-goal...): todos contam como gol.
  // No gol contra, o "time" do lance já é quem foi beneficiado.
  function classificar(t, txt) {
    if (/^goal(---|$)/.test(t) || t === "own-goal" || t === "penalty---scored") return "gol";
    if (t === "shot-hit-woodwork") return "trave";
    if (t === "shot-on-target" || t === "penalty---saved") return "alvo";
    if (t === "shot-off-target" || t === "penalty---missed") return "fora";
    if (t === "shot-blocked") return "bloq";
    if (t === "corner-awarded") return "esc";
    if (t === "offside") return "imped";
    if (t === "yellow-card") return "amarelo";
    if (/red/.test(t)) return /yellow/.test(t) ? "2amarelo" : "vermelho";
    if (t === "substitution") return "sub";
    // "Fulano (Time B) wins a free kick in the attacking half / on the right wing": vale para quem sofreu a falta
    if (t === "foul" && /wins a free kick (in the attacking half|on the (left|right) wing)/i.test(txt || "")) return "falta";
    return null;
  }
  const LIM = [0, 45, 90, 105, 120], INI = [0, 1, 46, 91, 106];
  // "45'+2'" no 1º tempo -> { per: 1, b: 45, ad: 2 }
  function slotDe(disp, per) {
    const m = String(disp || "").match(/^(\d+)'?\s*(?:\+\s*(\d+))?/);
    if (!m) return null;
    let b = Number(m[1]), ad = Number(m[2] || 0);
    if (!b && !ad) return null;
    per = Number(per) || (b <= 45 ? 1 : b <= 90 ? 2 : b <= 105 ? 3 : 4);
    if (per > 4) return null; // pênaltis
    if (b > LIM[per]) { ad += b - LIM[per]; b = LIM[per]; }
    if (b < INI[per]) b = INI[per];
    return { per, b, ad };
  }
  const chaveSlot = (s) => s.per + ":" + s.b + ":" + s.ad;
  // "Attempt saved. Éder Militão (Real Madrid) right footed shot..." -> "Éder Militão"
  const jogadorDe = (txt) => { const m = String(txt || "").match(/(?:^|[.!]\s+)([^.!()]{2,40}?)\s+\([^)]+\)/); return m ? m[1].trim() : ""; };

  function montarPressao(r, ladoDe, vv) {
    const brutos = [];
    let temLance = false;
    for (const c of r.commentary || []) {
      const pl = c.play;
      if (!pl || !pl.type) continue;
      const k = classificar(pl.type.type || "", c.text);
      if (!k) continue;
      let l = ladoDe(pl.team);
      if (!l) continue;
      if (k === "falta") l = l === "h" ? "a" : "h"; // o time do lance é o que cometeu a falta
      const s = slotDe((c.time && c.time.displayValue) || (pl.clock && pl.clock.displayValue), pl.period && pl.period.number);
      if (!s) continue;
      temLance = true;
      let j = k === "sub" ? ((pl.participants || [])[0] || {}).athlete : null;
      j = j ? j.displayName : k === "falta" ? (String(c.text || "").match(/^(.+?)\s+\(/) || [])[1] || "" : jogadorDe(c.text);
      const extra = k === "sub" && pl.participants && pl.participants[1] && pl.participants[1].athlete ? "sai " + pl.participants[1].athlete.displayName
        : pl.type.type === "own-goal" ? "contra" : /penalty/.test(pl.type.type) ? "pênalti" : "";
      // falta sofrida perto da área (último quarto do campo) pesa o dobro: é bola parada perigosa
      // (a posição da ESPN vem do ponto de vista de quem cometeu a falta)
      let w = 0;
      if (k === "falta") { const fx = Number(pl.fieldPositionX); if (pl.fieldPositionX != null && !isNaN(fx) && 100 - fx >= 75) w = 1; }
      brutos.push({ s, l, k, w, j: j || "", x: extra, min: (c.time && c.time.displayValue) || "", seq: c.sequence });
    }
    return pressaoDeBrutos(brutos, temLance, vv);
  }
  // monta o gráfico (minutos, pesos e marcas) a partir da lista de lances, venha da ESPN ou do 365Scores
  function pressaoDeBrutos(brutos, temLance, vv) {
    const st = vv.st;
    if (!temLance && st !== "in" && st !== "post") return null;
    // acréscimos e prorrogação vistos (nos lances ou no relógio)
    const maxAd = [0, 0, 0, 0, 0];
    let maxPer = 2;
    for (const e of brutos) { maxPer = Math.max(maxPer, e.s.per); maxAd[e.s.per] = Math.max(maxAd[e.s.per], e.s.ad); }
    const sr = slotDe(vv.clk, vv.per);
    if (sr && st === "in") { maxPer = Math.max(maxPer, sr.per); maxAd[sr.per] = Math.max(maxAd[sr.per], sr.ad); }
    const slots = [], idx = {};
    for (let per = 1; per <= maxPer; per++) {
      for (let b = INI[per]; b <= LIM[per]; b++) slots.push({ per, b, ad: 0 });
      for (let ad = 1; ad <= maxAd[per]; ad++) slots.push({ per, b: LIM[per], ad });
    }
    slots.forEach((s, i) => { idx[chaveSlot(s)] = i; s.r = s.ad ? s.b + "+" + s.ad : String(s.b); });
    const pr = { slots, h: new Array(slots.length).fill(0), a: new Array(slots.length).fill(0), ev: [], ultimo: -1 };
    for (const e of brutos) {
      const i = idx[chaveSlot(e.s)];
      if (i == null) continue;
      if (PESO[e.k]) pr[e.l][i] = Math.round((pr[e.l][i] + (e.w || PESO[e.k])) * 10) / 10;
      pr.ultimo = Math.max(pr.ultimo, i);
      if (e.k !== "falta" && e.k !== "imped") pr.ev.push({ i, l: e.l, k: e.k, j: e.j, x: e.x, min: e.min, seq: Number(e.seq) || 0 });
    }
    pr.idx = idx;
    return pr;
  }
  // ---------- radar: os últimos lances da narração, com a posição no campo
  // A ESPN dá a posição (0–100) do ponto de vista de quem fez o lance (sempre atacando para a direita);
  // o site espelha os do visitante para desenhar os dois times no mesmo campo.
  const TIPOS_RADAR = { gol: 1, alvo: 1, fora: 1, bloq: 1, trave: 1, esc: 1, imped: 1, amarelo: 1, vermelho: 1, "2amarelo": 1, sub: 1 };
  function montarLances(r, ladoDe) {
    const lista = [];
    for (const c of r.commentary || []) {
      const pl = c.play;
      if (!pl || !pl.type) continue;
      const t = pl.type.type || "", min = (c.time && c.time.displayValue) || "";
      const l = ladoDe(pl.team);
      if (!l) {
        // marcos do jogo, sem time
        const marco = { kickoff: "Começa o jogo", halftime: "Fim do 1º tempo", "start-2nd-half": "Começa o 2º tempo", "end-regular-time": "Fim do tempo normal", "full-time": "Fim de jogo" }[t];
        if (marco) lista.push({ seq: Number(c.sequence) || 0, k: "marco", min, txt: marco });
        continue;
      }
      let k = classificar(t, c.text);
      if (t === "foul" && !k) {
        // só usamos a linha "Fulano (Time) wins a free kick ...": diz quem sofreu e onde
        if (!/wins a free kick/i.test(c.text || "")) continue;
        k = "faltaDef";
      }
      if (!k || !(TIPOS_RADAR[k] || k === "falta" || k === "faltaDef")) continue;
      const lado = k === "falta" || k === "faltaDef" ? (l === "h" ? "a" : "h") : l;
      const part = (pl.participants || []).map((x) => x.athlete && x.athlete.displayName).filter(Boolean);
      const j = k === "sub" ? part[0] || "" : k === "falta" || k === "faltaDef" ? (String(c.text || "").match(/^(.+?)\s+\(/) || [])[1] || "" : jogadorDe(c.text);
      const onde = /attacking half/i.test(c.text || "") ? "ataque" : /wing/i.test(c.text || "") ? "ponta" : /defensive half/i.test(c.text || "") ? "defesa" : "";
      const num = (v) => (v == null || isNaN(Number(v)) ? null : Number(v));
      lista.push({
        seq: Number(c.sequence) || 0, k: k === "faltaDef" ? "falta" : k, l: lado, j, j2: k === "sub" ? part[1] || "" : "", min, onde,
        own: t === "own-goal", pen: /penalty/.test(t),
        // posição: a falta vem do ponto de vista de quem cometeu; o site guarda do ponto de vista de quem fez o lance
        x: num(pl.fieldPositionX), y: num(pl.fieldPositionY), x2: num(pl.fieldPosition2X), y2: num(pl.fieldPosition2Y), ref: l,
      });
    }
    lista.sort((a, b) => a.seq - b.seq);
    return lista.slice(-40);
  }

  // acréscimos (e prorrogação) que o relógio abriu depois que o gráfico foi montado: entram no lugar certo
  // (45+3 antes do 46; 90+5 no fim) e tudo que guarda a posição da barra é renumerado. Antes, a narração da ESPN
  // remontava o gráfico; sem ela, o relógio passava do último minuto montado e o gráfico ficava vazio
  function ampliarSlots(p, s) {
    const vv = p.vv, pr = vv.pr;
    if (!pr || !s || !(Number(vv.per) > 0) || s.ad > 30) return false;
    const novos = [];
    const temPer = pr.slots.some((x) => x.per === s.per);
    if (!temPer) {
      for (let per = Math.max(...pr.slots.map((x) => x.per)) + 1; per <= s.per; per++) {
        for (let b = INI[per]; b <= LIM[per]; b++) novos.push({ per, b, ad: 0 });
        if (per === s.per) for (let ad = 1; ad <= s.ad; ad++) novos.push({ per, b: LIM[per], ad });
      }
    } else {
      const maxAd = Math.max(0, ...pr.slots.filter((x) => x.per === s.per).map((x) => x.ad));
      for (let ad = maxAd + 1; ad <= s.ad; ad++) novos.push({ per: s.per, b: LIM[s.per], ad });
    }
    if (!novos.length) return false;
    let pos = pr.slots.findIndex((x) => x.per > s.per);
    if (pos < 0) pos = pr.slots.length;
    const n = novos.length, mover = (i) => (i != null && i >= pos ? i + n : i);
    novos.forEach((x) => { x.r = x.ad ? x.b + "+" + x.ad : String(x.b); });
    pr.slots.splice(pos, 0, ...novos);
    for (const l of ["h", "a"]) if (Array.isArray(pr[l])) pr[l].splice(pos, 0, ...new Array(n).fill(0));
    const vistos = new Set();
    for (const lista of [pr.ev0, pr.ev, vv.prov]) for (const e of lista || []) if (!vistos.has(e)) { vistos.add(e); e.i = mover(e.i); }
    if (pr.ultimo >= pos) pr.ultimo += n;
    pr.idx = {};
    pr.slots.forEach((x, i) => { pr.idx[chaveSlot(x)] = i; });
    return true;
  }
  // minuto atual (relógio do placar, que corre na frente da narração)
  function recalcularAtual(p) {
    const vv = p.vv, pr = vv.pr;
    if (!pr) return;
    pr.fim = p.s === "FINISHED" || vv.st === "post";
    if (pr.fim) { pr.atual = pr.slots.length - 1; pr.intervalo = false; return; }
    if (p.s === "PAUSED") { pr.atual = Math.max(...pr.slots.map((s, i) => (s.per === 1 ? i : -1))); pr.intervalo = true; return; }
    pr.intervalo = false;
    const s = slotDe(vv.clk, vv.per);
    if (s && pr.idx[chaveSlot(s)] == null) ampliarSlots(p, s);
    const i = s ? pr.idx[chaveSlot(s)] : null;
    if (i != null) { pr.atual = i; return; }
    // relógio sem minuto conhecido: fica onde estava (nunca volta para o início); sem nada, vai para o último lance
    pr.atual = Math.min(Math.max(pr.atual || 0, pr.ultimo, 0), pr.slots.length - 1);
  }

  // ---------- narração da ESPN no gráfico e na lista (o 365Scores fica só com o xG e a reserva dos números)
  const resumos = new Map(); // "code:idESPN" -> { com: narração da ESPN, ladoDe }
  const chaveJogo = (p) => p.vv.espn.code + ":" + p.vv.espn.id;
  // o gráfico (minutos do jogo) não precisa esperar a narração, que é o pedido mais pesado: assim que a API 1 ou a
  // API 2 responde, monta os minutos vazios e as barras já aparecem; a narração completa os lances quando chegar
  function garantirGrafico(p) {
    const vv = p && p.vv;
    if (!vv || vv.pr || vv.st !== "in" || !vv.espn) return false;
    const { pr, lances } = montarMisturado(p);
    if (!pr) return false;
    vv.pr = pr;
    if (!vv.lances) vv.lances = lances;
    recalcularAtual(p);
    return true;
  }
  function montarMisturado(p) {
    const res = resumos.get(chaveJogo(p));
    const r = { commentary: (res && res.com) || [] };
    const ladoDe = res ? res.ladoDe : (t) => (t && t.lado) || null;
    return { pr: montarPressao(r, ladoDe, p.vv), lances: montarLances(r, ladoDe) };
  }


  // ---------- detalhe do jogo
  const MAPA_EST = { possessionPct: "posse", totalShots: "chutes", shotsOnTarget: "alvo", wonCorners: "esc", foulsCommitted: "faltas",
    yellowCards: "amarelos", redCards: "vermelhos", offsides: "imped", saves: "defesas", totalPasses: "passes" };

  function lerDetalhe(r, p) {
    const comp = r.header && r.header.competitions && r.header.competitions[0];
    const lado = {}, tid = {};
    for (const c of (comp && comp.competitors) || []) {
      const l = c.homeAway === "home" ? "h" : "a";
      lado[c.team.id] = l; lado[c.team.displayName] = l; tid[l] = c.team.id;
    }
    // t.lado: lances convertidos da narração do 365Scores já vêm com o lado
    const ladoDe = (t) => (t ? t.lado || lado[t.id] || lado[t.displayName] : null);
    const vv = (p.vv = p.vv || {});
    vv.tid = tid;
    if (comp && comp.status) {
      vv.clk = comp.status.displayClock || vv.clk; vv.per = comp.status.period || vv.per; vv.perEspn = comp.status.period || vv.perEspn || 0;
      if (comp.status.type && comp.status.type.state) vv.st = comp.status.type.state;
    }

    // estatísticas
    let es = null;
    for (const t of (r.boxscore && r.boxscore.teams) || []) {
      const i = (t.homeAway ? t.homeAway === "home" : ladoDe(t.team) === "h") ? 0 : 1;
      for (const s of t.statistics || []) {
        const k = MAPA_EST[s.name];
        if (!k) continue;
        es = es || {};
        es[k] = es[k] || [null, null];
        const v = Number(String(s.displayValue).replace("%", ""));
        es[k][i] = isNaN(v) ? null : v;
      }
    }

    // lances
    const ev = [];
    let hh = 0, ha = 0, temGol1T = false;
    for (const k of r.keyEvents || []) {
      const tipo = (k.type && k.type.type) || "", l = ladoDe(k.team);
      if (!l) continue;
      const m = String((k.clock && k.clock.displayValue) || "").replace(/'/g, "");
      const nomes = (k.participants || []).map((x) => x.athlete && x.athlete.displayName).filter(Boolean);
      let e = null;
      if (/goal|penalty---scored/.test(tipo) && !/disallow|kick/.test(tipo)) {
        e = { m, l, t: "gol", j: nomes[0] || "", x: /own/.test(tipo) ? "contra" : /penalty/.test(tipo) ? "pênalti" : nomes[1] ? "assist. " + nomes[1] : "" };
        if (k.period && k.period.number === 1) { temGol1T = true; if (l === "h") hh++; else ha++; }
      } else if (tipo === "yellow-card") e = { m, l, t: "amarelo", j: nomes[0] || "", x: "" };
      else if (/red-card|yellow-red/.test(tipo)) e = { m, l, t: "vermelho", j: nomes[0] || "", x: /yellow/.test(tipo) ? "2º amarelo" : "" };
      else if (tipo === "substitution") e = { m, l, t: "sub", j: nomes[0] || "", x: nomes[1] ? "sai " + nomes[1] : "" };
      else if (/var/.test(tipo)) e = { m, l, t: "var", j: "", x: (k.type && k.type.text) || "VAR" };
      if (e) ev.push(e);
    }

    // escalações
    // a ESPN manda { didSub: false } para quem não foi substituído: só conta se didSub for verdadeiro
    const trocou = (x) => x === true || !!(x && x.didSub === true);
    const est = (pl, n) => { const s = (pl.stats || []).find((x) => x.name === n); return s ? Number(s.value) || 0 : 0; };
    let esc = null;
    for (const t of r.rosters || []) {
      if (!t.roster || !t.roster.length) continue;
      const l = t.homeAway === "home" ? "h" : "a";
      esc = esc || {};
      esc[l] = {
        form: t.formation || "",
        jog: t.roster.map((pl) => ({
          id: pl.athlete && pl.athlete.id,
          n: (pl.athlete && pl.athlete.displayName) || "?", nc: (pl.athlete && (pl.athlete.shortName || pl.athlete.lastName)) || "",
          num: pl.jersey || "", pos: (pl.position && pl.position.abbreviation) || "",
          tit: !!pl.starter, ent: trocou(pl.subbedIn), sai: trocou(pl.subbedOut), ordem: Number(pl.formationPlace) || 99,
          g: est(pl, "totalGoals"), a: est(pl, "goalAssists"), am: est(pl, "yellowCards"), vm: est(pl, "redCards"), ch: est(pl, "totalShots"),
        })),
      };
    }

    // gráfico e lista: narração da ESPN + lances que o 365Scores já publicou e a ESPN ainda não
    resumos.set(chaveJogo(p), { com: r.commentary || [], ladoDe });
    const { pr, lances } = montarMisturado(p);
    const antes =JSON.stringify([vv.ev, vv.es, vv.esc && Object.keys(vv.esc), vv.pr && [vv.pr.h, vv.pr.a, vv.pr.ev.length], vv.clk, vv.lances && vv.lances.length && vv.lances[vv.lances.length - 1].seq]);
    vv.ev = ev; vv.es = es; vv.esc = esc; vv.pr = pr; vv.lances = lances; vv.emDet = new Date().toISOString();
    if (pr) recalcularAtual(p);
    conferirRapidos(p);
    if (temGol1T || (p.s === "IN_PLAY" && vv.per >= 2) || p.s === "FINISHED") { p.hh = hh; p.ha = ha; }
    return antes !== JSON.stringify([vv.ev, vv.es, vv.esc && Object.keys(vv.esc), vv.pr && [vv.pr.h, vv.pr.a, vv.pr.ev.length], vv.clk, vv.lances && vv.lances.length && vv.lances[vv.lances.length - 1].seq]);
  }

  // ---------- números dos jogadores na temporada (elenco do time na ESPN, na competição do jogo)
  function lerElenco(j) {
    const jog = {};
    for (const a of (j && j.athletes) || []) {
      const s = {};
      for (const c of (a.statistics && a.statistics.splits && a.statistics.splits.categories) || []) for (const x of c.stats || []) s[x.name] = Number(x.value) || 0;
      jog[a.id] = {
        n: a.displayName, nc: a.shortName || a.lastName || a.displayName, num: a.jersey || "", pos: (a.position && a.position.abbreviation) || "",
        jg: s.appearances || 0, g: s.totalGoals || 0, a: s.goalAssists || 0, cg: s.shotsOnTarget || 0, ch: s.totalShots || 0,
        am: s.yellowCards || 0, vm: s.redCards || 0, df: s.saves || 0, gs: s.goalsConceded || 0,
        semEst: !(a.statistics && a.statistics.splits), // a ESPN não mandou os números deste atleta no elenco
      };
    }
    const se = (j && j.season) || {};
    return { em: Date.now(), jog, temporada: se.displayName || "", ano: se.year, tipo: se.type };
  }
  // ---------- números da temporada de cada jogador: SOMA de todas as competições do time que o site cobre
  //   (liga, copas nacionais e continentais). A ESPN só dá o elenco por competição, então busca um por competição
  //   (geralmente 2 a 4), uma vez por time e guardado por 6 h. Com a bola rolando, só com a aba Escalações aberta.
  function competicoesDoTime(id, lgJogo) {
    const out = lgJogo ? [lgJogo] : [];
    const comps = (dados && dados.competicoes) || {};
    for (const c of Object.values(comps)) {
      if (!c || !c.espn || out.includes(c.espn)) continue;
      if ((c.partidas || []).some((x) => !x.__ext && (String(x.h) === String(id) || String(x.a) === String(id)))) out.push(c.espn);
    }
    return out.slice(0, 6);
  }
  const SOMA = ["jg", "g", "a", "cg", "ch", "am", "vm", "df", "gs"];
  // junta os elencos de cada competição; nome, número e posição vêm da competição do jogo
  function somarElencos(partes, lgJogo) {
    const jog = {};
    const ordem = partes.slice().sort((x, y) => (x.lg === lgJogo ? -1 : y.lg === lgJogo ? 1 : 0));
    for (const { lg, e } of ordem) for (const [id, st] of Object.entries(e.jog || {})) {
      let t = jog[id];
      if (!t) { t = jog[id] = { n: st.n, nc: st.nc, num: st.num, pos: st.pos, semEst: true, porLiga: {} }; for (const k of SOMA) t[k] = 0; }
      for (const k of SOMA) t[k] += st[k] || 0;
      if (!st.semEst) t.semEst = false;
      t.porLiga[lg] = { jg: st.jg || 0, semEst: !!st.semEst };
    }
    const base = (ordem.find((x) => x.lg === lgJogo) || ordem[0] || {}).e || {};
    return { em: Date.now(), jog, temporada: base.temporada || "", ano: base.ano, tipo: base.tipo,
      fontes: partes.map(({ lg, e }) => ({ lg, ano: e.ano, tipo: e.tipo })), nComp: partes.length };
  }
  async function elencoDaLiga(lg, id) {
    const chave = lg + ":" + id;
    let e = elencos.get(chave);
    if (e && e.jog && !e.buscando && Date.now() - e.em < ELENCO_VALIDADE) return e;
    if (e && e.buscando) return null;
    elencos.set(chave, Object.assign(e || {}, { buscando: true, em: Date.now() }));
    const j = await buscarJSON(`${BASE}${lg}/teams/${id}/roster`);
    // se a busca falhar, tenta de novo em 1 minuto (sem apagar o que já tinha)
    e = j ? lerElenco(j) : Object.assign(e && e.jog ? e : { jog: {}, temporada: "" }, { em: Date.now() - ELENCO_VALIDADE + 60e3 });
    e.buscando = false;
    elencos.set(chave, e);
    return e;
  }
  // elenco já pronto, montado pelo robô do site (elencos/<time>.json) para os times dos próximos 3 dias: abre na hora e
  // não pede nada à ESPN. null = o robô ainda não tem este time (busca como antes)
  const prontos = new Map();
  function elencoPronto(id) {
    const g = prontos.get(String(id));
    if (g && Date.now() - g.em < 30 * 60e3) return g.p;
    const p = fetch(`elencos/${encodeURIComponent(id)}.json?v=${Math.floor(Date.now() / 18e5)}`).then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (!d || !d.ligas) return null;
      for (const [lg, e] of Object.entries(d.ligas)) {
        const chave = lg + ":" + id, tem = elencos.get(chave);
        if (tem && tem.feito === d.em) tem.em = Date.now();
        else if (!(tem && tem.jog && !tem.buscando && Object.keys(tem.jog).length && tem.em > d.em)) elencos.set(chave, { em: Date.now(), feito: d.em, jog: e.jog || {}, temporada: e.temporada || "", ano: e.ano, tipo: e.tipo });
        // minutos que o robô já tem para este número de jogos: não consulta atleta por atleta
        for (const [a, [m, jg]] of Object.entries((d.min || {})[lg] || {})) if (e.jog && e.jog[a] && e.jog[a].jg === jg) minLiga.set(lg + ":" + e.ano + ":" + a, m);
      }
      return d;
    }).catch(() => null);
    prontos.set(String(id), { em: Date.now(), p });
    return p;
  }
  // o time jogou depois que o robô montou o arquivo? (então os números estão um jogo atrás)
  function jogouDepois(id, em) {
    for (const c of Object.values((dados && dados.competicoes) || {})) for (const x of c.partidas || []) {
      if (x.s !== "FINISHED" || (String(x.h) !== String(id) && String(x.a) !== String(id))) continue;
      const fim = Date.parse(x.d) + 2 * 3600e3;
      if (fim > em && fim < Date.now()) return true;
    }
    return false;
  }
  const somados = new Map(); // "idTime" -> { chave das partes, elenco somado } (o mesmo objeto enquanto nada muda: guarda os minutos)
  async function atualizarElencos(p) {
    if (!p.vv || !p.vv.espn || !p.vv.tid) return false;
    const lg = p.vv.espn.lg, podeEspn = espnPreJogo(p) || abaDoJogo() === "escalacoes";
    let mudou = false;
    for (const l of ["h", "a"]) {
      const id = p.vv.tid[l];
      if (!id) continue;
      const ligas = competicoesDoTime(id, lg), pronto = await elencoPronto(id);
      if (pronto && podeEspn && jogouDepois(id, pronto.em)) for (const x of ligas) { const e = elencos.get(x + ":" + id); if (e && e.feito === pronto.em) elencos.delete(x + ":" + id); }
      const partes = (await Promise.all(ligas.map(async (x) => ({ lg: x, e: podeEspn && !(pronto && (pronto.sem || []).includes(x)) ? await elencoDaLiga(x, id) : elencos.get(x + ":" + id) })))).filter((x) => x.e && x.e.jog && Object.keys(x.e.jog).length);
      // a competição do jogo ainda não chegou: espera (outra busca está no caminho)
      if (!partes.some((x) => x.lg === lg)) continue;
      const chave = partes.map((x) => x.lg + "@" + (x.e.feito || x.e.em)).join("|");
      let sm = somados.get(String(id));
      if (!sm || sm.chave !== chave) { sm = { chave, e: somarElencos(partes, lg) }; somados.set(String(id), sm); }
      p.vv.elenco = p.vv.elenco || {};
      if (p.vv.elenco[l] !== sm.e) { p.vv.elenco[l] = sm.e; mudou = true; }
    }
    if (mudou) corrigirGoleiros(p);
    return mudou;
  }

  // a ESPN às vezes troca o jogador por um xará de outra posição (ex.: o atacante Marko Ilic, do Brisbane, com a ficha de um
  // goleiro sérvio). Quem está como goleiro mas começou jogos em outra posição fica com a posição em que jogou de verdade
  const PT_ESPN = { ZAG: "CD", DEF: "D", LD: "RB", LE: "LB", "ALA-D": "RWB", "ALA-E": "LWB", VOL: "DM", MC: "CM", MEIO: "M", MD: "RM", ME: "LM", MEI: "AM", "MEI-D": "AM-R", "MEI-E": "AM-L", PD: "RW", PE: "LW", SA: "RCF", CA: "CF", ATA: "F" };
  function corrigirGoleiros(p) {
    for (const l of ["h", "a"]) {
      const e = p.vv && p.vv.elenco && p.vv.elenco[l], t = p.vv && p.vv.tit5 && p.vv.tit5[l];
      if (!e || !e.jog || !t || !t.p) continue;
      for (const [id, s] of Object.entries(e.jog)) { const x = t.p[id], pos = x && PT_ESPN[x[3]]; if (pos && /^G/i.test(s.pos || "")) s.pos = pos; }
    }
  }

  // minutos jogados na temporada: a ESPN só dá por atleta e por competição (1 consulta cada), então só busca com a
  // aba Escalações aberta, só para os relacionados do jogo (ou o elenco, antes de sair a escalação), só nas
  // competições em que o jogador entrou em campo, e guarda o resultado de cada uma na sessão.
  const tiposCore = new Map(); // "liga:ano:tipo" -> número da fase na API "core" (1 = fase principal)
  // guardados no aparelho: a fase de cada competição (1 dia) e os minutos de cada atleta (6 h). Voltar a um jogo, ou
  // abrir outro do mesmo time, não refaz as consultas
  const MEM_MIN = 6 * 3600e3, MEM_FASE = 24 * 3600e3;
  const lerMem = (k) => { try { return JSON.parse(localStorage.getItem(k) || "{}") || {}; } catch (e) { return {}; } };
  const memFases = lerMem("sb_fases"), memMin = lerMem("sb_minutos");
  let gravarMinT = 0;
  function gravarMemMin() {
    if (gravarMinT) return;
    gravarMinT = setTimeout(() => {
      gravarMinT = 0;
      const agora = Date.now(), ent = Object.entries(memMin).filter(([, v]) => agora - v[1] < MEM_MIN).sort((a, b) => b[1][1] - a[1][1]).slice(0, 3000);
      try { localStorage.setItem("sb_minutos", JSON.stringify(Object.fromEntries(ent))); localStorage.setItem("sb_fases", JSON.stringify(memFases)); } catch (e) { /* aparelho sem espaço: segue sem guardar */ }
    }, 1500);
  }
  function faseCore(lg, ano, tipo) {
    const k = lg + ":" + ano + ":" + tipo;
    const g = memFases[k];
    if (g && Date.now() - g[1] < MEM_FASE) return Promise.resolve(g[0]);
    if (!tiposCore.has(k)) tiposCore.set(k, (async () => {
      let falhou = false;
      for (let n = 1; n <= 6; n++) {
        const t = await buscarJSON(`${CORE}${lg}/seasons/${ano}/types/${n}`);
        if (!t) { falhou = n === 1; break; }
        if (String(t.type) === String(tipo)) { memFases[k] = [n, Date.now()]; gravarMemMin(); return n; }
      }
      if (falhou) setTimeout(() => tiposCore.delete(k), 60e3); // ESPN não respondeu: tenta descobrir de novo depois
      else { memFases[k] = [1, Date.now()]; gravarMemMin(); }
      return 1;
    })());
    return tiposCore.get(k);
  }
  // minutos de um atleta numa competição: número, -1 (a ESPN não tem) ou ausente (falhou: tenta de novo, até 3 vezes)
  const minLiga = new Map(), minTent = new Map();
  async function minutosNaLiga(f, id) {
    const k = f.lg + ":" + f.ano + ":" + id;
    if (minLiga.has(k)) return minLiga.get(k);
    const g = memMin[k];
    if (g && Date.now() - g[1] < MEM_MIN) { minLiga.set(k, g[0]); return g[0]; }
    const n = await faseCore(f.lg, f.ano, f.tipo);
    const url = `${CORE}${f.lg}/seasons/${f.ano}/types/${n}/athletes/${id}/statistics`;
    // 404 = a ESPN não tem os números dele nessa competição: é resposta, não falha — fica "sem dado" (-1) na hora
    // (antes contava como falha e tentava de novo 3 vezes, um ciclo de cada vez: era o que deixava os minutos lentos)
    const j = await buscarJSON(url, true);
    if (j === 404) { minLiga.set(k, -1); memMin[k] = [-1, Date.now()]; gravarMemMin(); return -1; }
    if (!j) { const t = (minTent.get(k) || 0) + 1; minTent.set(k, t); if (t >= 3) { minLiga.set(k, -1); return -1; } return undefined; }
    let m = null;
    for (const c of (j.splits && j.splits.categories) || []) for (const x of c.stats || []) if (x.name === "minutes") m = Number(x.value) || 0;
    minLiga.set(k, m != null ? m : -1);
    memMin[k] = [minLiga.get(k), Date.now()];
    gravarMemMin();
    return minLiga.get(k);
  }
  // min: undefined = ainda não buscou · null = buscando · número = minutos (soma das competições) · -1 = a ESPN não tem esse número
  const minBuscando = new Set();
  async function atualizarMinutos(p) {
    const aba = window.App && window.App.abaAberta && window.App.abaAberta();
    if (aba !== "escalacoes" || !p || !p.vv || !p.vv.elenco || !p.vv.espn) return false; // só com a aba aberta (também ao vivo)
    let mudou = false;
    // os dois times ao mesmo tempo; a tabela vai se preenchendo enquanto os números chegam
    let ultimoDesenho = 0;
    const aos = () => { const t = Date.now(); if (t - ultimoDesenho > 700) { ultimoDesenho = t; redesenhar(); } };
    await Promise.all(["h", "a"].map(async (l) => {
      const e = p.vv.elenco[l];
      if (!e || !e.jog || !e.fontes) return;
      const esc = p.vv.esc && p.vv.esc[l];
      const ids = (esc ? esc.jog.map((j) => String(j.id)) : Object.keys(e.jog)).filter((id) => e.jog[id] && e.jog[id].min === undefined);
      if (!ids.length) return;
      const buscar = [];
      for (const id of ids) {
        const s = e.jog[id];
        if (esc || s.jg || s.semEst) { s.min = null; buscar.push(id); } else s.min = 0; // sem jogos na temporada
      }
      if (!buscar.length) return;
      const chave = (p.vv.tid && p.vv.tid[l]) + ":" + buscar[0];
      if (minBuscando.has(chave)) return;
      minBuscando.add(chave);
      try {
        // fila com até 6 consultas ao mesmo tempo por time (antes: de 4 em 4, com pausa); cada jogador busca as
        // competições dele em paralelo, e o que já está guardado no aparelho nem vai à ESPN
        const fila = buscar.slice();
        const um = async (id) => {
          const s = e.jog[id];
          // só as competições em que ele entrou em campo (ou em que a ESPN não mandou os números dele)
          const fontes = e.fontes.filter((f) => { const q = s.porLiga && s.porLiga[f.lg]; return f.ano && q && (q.jg > 0 || q.semEst); });
          if (!fontes.length) { s.min = s.jg ? -1 : 0; return; }
          const ms = await Promise.all(fontes.map((f) => minutosNaLiga(f, id)));
          if (ms.some((m) => m === undefined)) { s.min = undefined; return; } // falhou: tenta no próximo ciclo
          const ok = ms.filter((m) => m >= 0);
          s.min = ok.length ? ok.reduce((a, b) => a + b, 0) : s.jg ? -1 : 0;
          aos();
        };
        await Promise.all(Array.from({ length: Math.min(6, fila.length) }, async () => { while (fila.length) await um(fila.shift()); }));
      } finally { minBuscando.delete(chave); }
      mudou = true;
    }));
    if (mudou) redesenhar();
    return mudou;
  }

  // toda busca tem tempo limite: uma resposta que nunca chega não pode travar a atualização automática
  function buscarJSON(url, avisa404) {
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const limite = setTimeout(() => ctl && ctl.abort(), LIMITE_BUSCA);
    return fetch(url, { cache: "no-store", signal: ctl ? ctl.signal : undefined })
      .then((r) => (r.ok ? r.json() : avisa404 && r.status === 404 ? 404 : null))
      .catch(() => null)
      .finally(() => clearTimeout(limite));
  }

  function partidaDe(code, id) {
    const comp = dados.competicoes[code];
    return comp && (comp.partidas || []).find((x) => String(x.i) === String(id));
  }
  function jogoAberto() {
    const a = window.App && window.App.jogoAberto && window.App.jogoAberto();
    if (!a) return null;
    const p = partidaDe(a.code, a.id);
    return p && p.vv && p.vv.espn ? p : null;
  }
  const painelAberto = () => /^#aovivo/.test(location.hash);

  // ---------- ESPN no ao vivo: só quando alguém pede (aba Escalações aberta ou o Radar aberto) ou quando as duas
  // APIs estão fora do ar. O resto do ao vivo (placar, minuto, gráfico, lances, estatísticas, painel) é da API 1 e da API 2.
  function apisNoAr() {
    const a1 = !!WORKER5D && (!d5Status.msg || /^ok/.test(d5Status.msg));
    const a2 = !falhou365Em || lista365Em > falhou365Em;
    return a1 || a2;
  }
  const abaDoJogo = () => (window.App && window.App.abaAberta ? window.App.abaAberta() : null);
  // ESPN com a bola rolando: só na emergência (API 1 e API 2 fora do ar ao mesmo tempo). O ao vivo é das duas APIs:
  // placar, minuto, gráfico, lances, cartões e trocas (API 1) e as estatísticas completas (API 2). Nem o Radar
  // nem a aba Escalações pedem a ESPN durante o jogo
  function espnNoVivo() {
    return !apisNoAr();
  }
  // escalação oficial já carregada (a ESPN só divulga a oficial; antes dela, o site mostra a provável)
  const temEscalacao = (p) => !!(p && p.vv && p.vv.esc && ((p.vv.esc.h && p.vv.esc.h.jog && p.vv.esc.h.jog.length) || (p.vv.esc.a && p.vv.esc.a.jog && p.vv.esc.a.jog.length)));
  // pré-jogo: elencos e minutos da temporada (ESPN). Com a bola rolando, só na emergência
  const espnPreJogo = (p) => !(p && p.vv && p.vv.st === "in") || !apisNoAr();
  async function atualizarDetalhe(p, forcar, minimo) {
    if (!p) return false;
    if (p.vv && p.vv.st === "in" && !espnNoVivo(p)) return false;
    // antes do jogo, o resumo da ESPN só serve para as escalações: busca com a aba Escalações aberta e para quando
    // a oficial sai. Depois do fim, o jogo aberto pega o resumo final uma vez
    if (p.vv && p.vv.st === "pre" && apisNoAr() && (abaDoJogo() !== "escalacoes" || temEscalacao(p))) return false;
    if (p.vv && p.vv.st === "post" && apisNoAr() && p !== jogoAberto()) return false;
    const chave = p.vv.espn.code + ":" + p.vv.espn.id;
    const ultimo = ultimoDetalhe.get(chave) || 0;
    // jogo encerrado: busca mais uma vez para pegar os últimos lances e o resultado final
    const intervalo = Math.max(minimo || 0, p.vv.st === "in" ? DETALHE_VIVO - 1000 : p.vv.st === "pre" ? DETALHE_PRE : p.vv.st === "post" && !p.vv.detFinal ? 0 : Infinity);
    if (!forcar && Date.now() - ultimo < intervalo) return false;
    if (forcar && Date.now() - ultimo < 5000) return false;
    ultimoDetalhe.set(chave, Date.now());
    const r = await buscarJSON(`${BASE}${p.vv.espn.lg}/summary?event=${p.vv.espn.id}`);
    if (!r) { ultimoDetalhe.set(chave, Date.now() - Math.max(0, intervalo - 5000)); return false; } // falhou: tenta de novo em ~5 s
    if (p.vv.st === "post") p.vv.detFinal = true;
    return lerDetalhe(r, p);
  }
  // painel ao vivo: detalhe de todos os jogos rolando (e dos que acabaram de terminar, uma vez)
  // ---------- 365Scores: ataques, xG e estatísticas ao vivo (atualiza a cada ~6 s)
  // API pública do app 365Scores (sem chave, em português). Testada em 05/11/2026: o contador de ataques
  // muda em segundos. Ela dá o TOTAL de ataques; o site registra quantos entraram em cada minuto enquanto
  // o jogo está aberto (e guarda na sessão, para não perder ao recarregar). Se falhar, fica tudo como antes (ESPN).
  const S365 = "https://webws.365scores.com/web/";
  const Q365 = "appTypeId=5&langId=31&timezoneName=America/Sao_Paulo&userCountryId=21";
  const CICLO_365 = 4000;
  let lista365 = null, lista365Em = 0;
  const par365 = new Map(); // "code:idESPN" -> id do jogo no 365Scores (0 = não achou)
  let falhou365Em = 0;
  async function jogos365(validade) {
    if (lista365 && Date.now() - lista365Em < (validade || 90000)) return lista365;
    // só os jogos rolando (lista completa). A "games/current" para em 100 jogos e, nos dias cheios, deixava
    // jogos ao vivo de fora (ex.: Osasuna x Elche sem as estatísticas do 365Scores). O fim de cada jogo ligado
    // vem do pedido de estatísticas dele; o de quem abriu depois do fim vem do servidor (/fins)
    const r = await buscarJSON(`${S365}games/allscores/?${Q365}&sports=1&onlyLiveGames=true`);
    if (r && r.games) { lista365 = r.games; lista365Em = Date.now(); } else falhou365Em = Date.now();
    return lista365;
  }
  // situação do jogo pelo 365Scores (placar, minuto, intervalo, fim): só nos jogos em que a API 1 não está em dia
  function aplicarStatus365(p, g) {
    const vv = p.vv;
    if (!vv || !g || (vv.d5St && Date.now() - vv.d5St.em < 45000)) return false;
    const antes = JSON.stringify([p.s, p.fh, p.fa, p.hh, p.ha, p.du, vv.min, vv.st]);
    const num = (x) => (x == null || x === "" || isNaN(Number(x)) || Number(x) < 0 ? null : Number(x));
    const gh = num((g.homeCompetitor || {}).score), ga = num((g.awayCompetitor || {}).score);
    const txt = String(g.statusText || g.shortStatusText || "");
    if (g.statusGroup === 4) {
      if (/adiad/i.test(txt)) { p.s = "POSTPONED"; vv.min = ""; }
      else if (/cancel|abandon/i.test(txt)) { p.s = "CANCELLED"; vv.min = ""; }
      else if (/suspen|interromp/i.test(txt)) { p.s = "SUSPENDED"; vv.st = "post"; vv.min = ""; if (gh != null && ga != null) { p.fh = gh; p.fa = ga; } }
      else {
        p.s = "FINISHED"; vv.st = "post"; vv.min = ""; vv.fim365 = true;
        if (gh != null && ga != null) { p.fh = gh; p.fa = ga; }
        if (/pênalti|penalt/i.test(txt)) p.du = "PENALTY_SHOOTOUT"; else if (/prorroga/i.test(txt)) p.du = "EXTRA_TIME";
      }
    } else if (g.statusGroup === 3) {
      vv.st = "in";
      if (/intervalo/i.test(txt)) {
        p.s = "PAUSED"; vv.min = "Intervalo"; vv.ht365 = true;
        if (p.hh == null && gh != null) { p.hh = gh; p.ha = ga; } // placar do 1º tempo
      } else {
        p.s = "IN_PLAY";
        const per = /2.?t da prorroga/i.test(txt) ? 4 : /1.?t da prorroga/i.test(txt) ? 3 : /segundo/i.test(txt) ? 2 : /primeiro/i.test(txt) ? 1 : vv.per || 1;
        vv.per = per;
        if (g.gameTimeDisplay) { vv.clk = g.gameTimeDisplay; vv.min = g.gameTimeDisplay; }
        if (per === 1) { p.hh = null; p.ha = null; }
      }
      if (gh != null && ga != null) { p.fh = gh; p.fa = ga; }
    } else return false;
    vv.em = new Date().toISOString();
    if (vv.pr) recalcularAtual(p);
    return antes !== JSON.stringify([p.s, p.fh, p.fa, p.hh, p.ha, p.du, vv.min, vv.st]);
  }
  async function idDo365(p) {
    const ch = p.vv.espn.code + ":" + p.vv.espn.id;
    if (par365.has(ch)) return par365.get(ch);
    const lista = await jogos365();
    if (!lista) return 0;
    const T = dados.times || {}, nome = (id) => [(T[id] || {}).n, (T[id] || {}).c, (T[id] || {}).t].join(" ");
    const th = tokens(nome(p.h)), ta = tokens(nome(p.a)), quando = Date.parse(p.d);
    let melhor = 0, nota = 0;
    for (const g of lista) {
      const dif = Math.abs(Date.parse(g.startTime) - quando);
      if (!(dif <= 3 * 3600e3)) continue;
      const hc = g.homeCompetitor || {}, ac = g.awayCompetitor || {};
      const sh = parecido(th, tokens(hc.name + " " + (hc.shortName || "") + " " + (hc.symbolicName || "")));
      const sa = parecido(ta, tokens(ac.name + " " + (ac.shortName || "") + " " + (ac.symbolicName || "")));
      if (!sh || !sa) continue;
      const n = sh + sa - dif / 86400e3;
      if (n > nota) { melhor = g.id; nota = n; }
    }
    // só guarda "não achou" quando a lista já tem jogos daquele horário (evita desistir cedo demais)
    if (melhor || Date.now() > quando + 30 * 60e3) par365.set(ch, melhor);
    return melhor;
  }
  const num365 = (v) => { const m = String(v == null ? "" : v).replace(",", ".").match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
  const EST_365 = { "Gols esperados (xG)": "xg", "Ataque": "atk", "Chances perigosas criadas": "cp", "Posse de Bola": "posse", "Total de chutes": "chutes",
    "Chutes no gol": "alvo", "Escanteios": "esc", "Trave": "trave", "Faltas": "faltas", "Cartões amarelos": "amarelos", "Cartões vermelhos": "vermelhos",
    "Impedimentos": "imped", "Defesas do goleiro": "defesas", "Total de passes": "passes",
    "Chutes bloqueados": "bloq", "Chutes dentro da área": "dentro" };
  function chaveSessao(gid, tipo) { return "sb365" + (tipo || "") + "_" + gid; }
  function lerSessao(gid, tipo) { try { return JSON.parse(sessionStorage.getItem(chaveSessao(gid, tipo)) || "null"); } catch (e) { return null; } }
  // cópia na aba (para recarregar sem perder o jogo). Grava no máximo a cada 20 s por jogo, e o que não é
  // regravado há horas sai: o app aberto por dias no PC não vai enchendo a memória da aba
  const escritoEm = new Map(), INICIO_PAG = Date.now();
  function gravarSessao(gid, obj, tipo) {
    const k = chaveSessao(gid, tipo), agora = Date.now();
    if (agora - (escritoEm.get(k) || 0) < 20000) return;
    escritoEm.set(k, agora);
    try { sessionStorage.setItem(k, JSON.stringify(obj)); } catch (e) { limparSessao(true); }
  }
  function limparSessao(cheio) {
    const agora = Date.now();
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (!k || !/^sb365/.test(k)) continue;
        const t = escritoEm.get(k);
        if (cheio ? !t || agora - t > 20 * 60e3 : (t ? agora - t > 4 * 3600e3 : agora - INICIO_PAG > 30 * 60e3)) { sessionStorage.removeItem(k); escritoEm.delete(k); }
      }
    } catch (e) {}
  }
  setInterval(() => limparSessao(false), 30 * 60e3);
  const ultimo365 = new Map();
  // ficou mais de 45 s sem ler um jogo no 365Scores (saiu do painel ou do jogo, aba parada, página recarregada): o que
  // entrou nesse tempo NÃO vai para o minuto da volta. O trecho vira um buraco e as fotos do servidor põem cada ataque,
  // passe e xG no minuto certo. O minuto em que a contagem começa também fica por conta do servidor (aqui só pega um pedaço)
  const PARADO_365 = 45000;
  function lido365(alvo, k) {
    const agora = Date.now(), parado = !!alvo.ult && !(agora - alvo.em < PARADO_365);
    if (parado) (alvo.bur = alvo.bur || []).push({ de: ordemK(alvo.uk || alvo.iniK || k), ate: ordemK(k) });
    else if (!alvo.iniK) (alvo.bur = alvo.bur || []).push({ de: ordemK(k), ate: ordemK(k) });
    if (alvo.bur && alvo.bur.length > 30) alvo.bur.shift();
    alvo.em = agora; alvo.uk = k;
    return parado;
  }
  async function atualizar365(p, forcar) {
    if (!p || !p.vv || !p.vv.espn || p.vv.st !== "in") return false;
    const ch = p.vv.espn.code + ":" + p.vv.espn.id;
    const modo = modoDe(p), reserva = modo === "365";
    // gráfico unificado: a API 1 dá a velocidade e o 365Scores refina (passes do minuto e xG de cada chute),
    // então no jogo aberto ele é lido no ritmo rápido mesmo com a API 1 em dia
    if (!forcar && Date.now() - (ultimo365.get(ch) || 0) < CICLO_365 - 500) return false;
    ultimo365.set(ch, Date.now());
    const gid = await idDo365(p);
    if (!gid) return false;
    const r = await buscarJSON(`${S365}game/stats/?${Q365}&games=${gid}`);
    if (!r || !r.statistics) return false;
    const g = (r.games || [])[0] || {};
    const idCasa = (g.homeCompetitor || {}).id;
    const es = {};
    for (const x of r.statistics) {
      const k = EST_365[x.name];
      if (!k) continue;
      const v = num365(x.value);
      if (v == null) continue;
      es[k] = es[k] || [null, null];
      es[k][x.competitorId === idCasa ? 0 : 1] = v;
    }
    const vv = p.vv;
    const statusMudou = aplicarStatus365(p, g);
    const antes = JSON.stringify([vv.es365, vv.atk && vv.atk.ult, vv.pas && vv.pas.ult]);
    vv.es365 = es;
    vv.id365 = gid;
    vv.temAtk = !!es.atk; // algumas ligas (ex.: Brasileirão) não têm o contador de ataques no 365Scores
    vv.n365 = [(g.homeCompetitor || {}).name || "", (g.awayCompetitor || {}).name || ""];
    vv.em365 = new Date().toISOString();
    // ataques por minuto: a diferença entre uma leitura e outra entra no minuto atual
    const atk = (vv.atk = vv.atk || lerSessao(gid) || { h: {}, a: {}, ult: null, desde: new Date().toISOString() });
    const tot = es.atk ? [es.atk[0] || 0, es.atk[1] || 0] : null;
    const s = slotDe(g.gameTimeDisplay || vv.clk, vv.per);
    let buraco = false;
    if (tot && s) {
      const k = chaveSlot(s), parado = lido365(atk, k);
      if (!atk.iniK) atk.iniK = k; // daqui para trás quem completa é o servidor (365Scores em segundo plano)
      if (parado) buraco = true;
      else if (atk.ult) { // conta sempre (não só na reserva): quem escolher o 365Scores já acha o jogo desde que abriu
        for (const [i, l] of [[0, "h"], [1, "a"]]) {
          const d = tot[i] - atk.ult[i];
          if (d > 0 && d < 20) atk[l][k] = (atk[l][k] || 0) + d;
        }
      }
      atk.ult = tot;
      gravarSessao(gid, atk);
    }
    // passes por minuto (quem está com a bola agora): a diferença entre uma leitura e outra entra no minuto atual
    const tp = es.passes && es.passes[0] != null && es.passes[1] != null ? [es.passes[0], es.passes[1]] : null;
    vv.temPas = !!tp;
    if (tp && s) {
      const pas = (vv.pas = vv.pas || lerSessao(gid, "p") || { h: {}, a: {}, ult: null });
      const k = chaveSlot(s), parado = lido365(pas, k);
      if (!pas.iniK) pas.iniK = k;
      if (parado) buraco = true;
      else if (pas.ult) {
        for (const [i, l] of [[0, "h"], [1, "a"]]) {
          const d = tp[i] - pas.ult[i];
          if (d > 0 && d < 120) pas[l][k] = (pas[l][k] || 0) + d;
        }
      }
      pas.ult = tp;
      gravarSessao(gid, pas, "p");
    }
    // xG ao vivo: o que subiu desde a última leitura vai para o chute que o gerou (no minuto dele)
    const xgT = es.xg && es.xg[0] != null && es.xg[1] != null ? [es.xg[0], es.xg[1]] : null;
    let xgMudou = false;
    if (xgT && s) {
      const kx = chaveSlot(s);
      if (!vv.xgIniK) vv.xgIniK = kx; // daqui para trás quem completa é o servidor
      // ficou sem ler: o xG que entrou nesse tempo vai para os minutos em que o servidor viu ele subir (xgMin)
      if (vv.xgUlt && Date.now() - (vv.xgEm || 0) > PARADO_365) {
        const falta = [0, 1].map((i) => Math.max(0, Math.round((xgT[i] - vv.xgUlt[i]) * 100) / 100));
        if (falta[0] || falta[1]) { vv.xgBur = (vv.xgBur || []).concat({ de: ordemK(vv.xgUk || kx), ate: ordemK(kx), falta }).slice(-30); xgMudou = true; }
      } else if (vv.xgUlt) [0, 1].forEach((i) => { const d = Math.round((xgT[i] - vv.xgUlt[i]) * 100) / 100; if (d > 0 && somarXgVivo(vv, i ? "a" : "h", d, s, p)) xgMudou = true; });
      vv.xgUlt = xgT; vv.xgEm = Date.now(); vv.xgUk = kx;
    }
    if (buraco) { vv.faltaPas = Date.now(); h365Em.delete(gid); h365VivosEm = 0; } // pede as fotos do servidor já
    const num = (x) => (x == null || x === "" || isNaN(Number(x)) || Number(x) < 0 ? null : Number(x));
    const gh = num((g.homeCompetitor || {}).score), ga = num((g.awayCompetitor || {}).score);
    const rapMudou = contarFonte(p, "365", { gol: gh != null && ga != null ? [gh, ga] : null, alvo: es.alvo, chutes: es.chutes, trave: es.trave, esc: es.esc }, s, !reserva);
    const esq = garantirGrafico(p);
    if (p === jogoAberto()) historico365(p).then((m) => { if (m) { garantirGrafico(p); pedirRedesenho(); } }).catch(() => {});
    return statusMudou || rapMudou || esq || xgMudou || antes !== JSON.stringify([vv.es365, vv.atk && vv.atk.ult, vv.pas && vv.pas.ult]);
  }
  // ---------- 365Scores em segundo plano: o servidor guarda uma foto por minuto (ataques e passes) de todos os jogos
  // das competições do site. Abriu o jogo no meio? Os minutos de antes vêm de lá; daqui para frente conta aqui (a cada ~6 s).
  const h365Em = new Map();
  async function historico365(p) {
    const gid = p.vv && p.vv.id365;
    if (!WORKER5D || !gid || Date.now() - (h365Em.get(gid) || 0) < 60000) return false;
    h365Em.set(gid, Date.now());
    const j = await buscarJSON(`${WORKER5D}/h365?id=${gid}`);
    return aplicarHist365(p, j);
  }
  const ordemK = (k) => { const [pe, b, ad] = String(k).split(":").map(Number); return pe * 1000 + b + (ad || 0); };
  // fotos acumuladas -> quanto entrou em cada minuto (a diferença de uma foto para a anterior)
  function fotos365(m) {
    const lista = [];
    for (const ch in m || {}) {
      const [pe, disp] = ch.split("|"), sl = slotDe(disp, Number(pe));
      if (sl) lista.push({ k: chaveSlot(sl), o: ordemK(chaveSlot(sl)), f: m[ch] });
    }
    lista.sort((x, y) => x.o - y.o);
    const out = { at: { h: {}, a: {} }, pa: { h: {}, a: {} }, xg: { h: {}, a: {} } };
    const LIMITE = { at: 40, pa: 200, xg: 3 };
    for (const q of ["at", "pa", "xg"]) {
      let ant = null;
      for (const x of lista) {
        const v = x.f[q];
        if (!v) continue;
        // 1ª foto: só vale do zero se for do comecinho do jogo (o servidor pode ter começado a olhar no meio)
        const base = ant || (x.o <= 1003 ? [0, 0] : null);
        if (base) [0, 1].forEach((i) => {
          const d = q === "xg" ? Math.round((v[i] - base[i]) * 100) / 100 : v[i] - base[i];
          if (d > 0 && d < LIMITE[q]) out[q][i ? "a" : "h"][x.k] = Math.round(((out[q][i ? "a" : "h"][x.k] || 0) + d) * 100) / 100;
        });
        ant = v;
      }
    }
    return out;
  }
  // só entram os minutos que este navegador não contou: antes de começar a contar aqui e os buracos (aba parada)
  function aplicarHist365(p, j) {
    const vv = p && p.vv;
    if (!vv || !j || !j.m) return false;
    const m = fotos365(j.m);
    let mudou = false;
    for (const [q, nome] of [["at", "atk"], ["pa", "pas"]]) {
      if (!vv[nome] && (Object.keys(m[q].h).length || Object.keys(m[q].a).length)) vv[nome] = { h: {}, a: {}, ult: null }; // jogo que ninguém abriu aqui
      const alvo = vv[nome];
      if (!alvo) continue;
      alvo.hist = alvo.hist || {};
      const noBuraco = (o) => (alvo.bur || []).some((b) => o >= b.de && o <= b.ate);
      const ini = alvo.iniK ? ordemK(alvo.iniK) : 1e9;
      const local = (k) => !alvo.hist[k] && (alvo.h[k] != null || alvo.a[k] != null);
      const vizinho = (k) => { const o = ordemK(k); return Object.keys(alvo.h).concat(Object.keys(alvo.a)).some((x) => !alvo.hist[x] && Math.abs(ordemK(x) - o) <= 1 && x !== k); };
      for (const l of ["h", "a"]) for (const k in m[q][l]) {
        const o = ordemK(k);
        if (!noBuraco(o) && (local(k) || (o >= ini && vizinho(k)))) continue;
        if (alvo[l][k] !== m[q][l][k]) { alvo[l][k] = m[q][l][k]; alvo.hist[k] = 1; mudou = true; }
      }
      if (mudou) { alvo.temHist = true; if (q === "at") vv.temAtk = true; else vv.temPas = true; }
    }
    // xG por minuto guardado pelo servidor (vale para os minutos antes de este navegador começar a contar)
    vv.faltaPas = 0; // as fotos do servidor chegaram: os avisos já podem contar com os passes e o xG
    const xgH = JSON.stringify(m.xg);
    if (xgH !== JSON.stringify(vv.xgHist || null) && (Object.keys(m.xg.h).length || Object.keys(m.xg.a).length)) { vv.xgHist = m.xg; mudou = true; }
    // odds da bolsa (Ticklay) guardadas pelo servidor junto com cada foto: [casa, empate, fora] (a favor)
    const od = {};
    for (const ch in j.m) {
      const f = j.m[ch];
      if (!Array.isArray(f.od) || f.od.length !== 3) continue;
      const [pe, disp] = ch.split("|"), sl = slotDe(disp, Number(pe));
      if (sl) od[chaveSlot(sl)] = f.od.map(Number);
    }
    if (Object.keys(od).length && JSON.stringify(od) !== JSON.stringify(vv.oddsMin || null)) { vv.oddsMin = od; mudou = true; }
    // over de cada linha e lay do 1x0/0x1: [o0,5 ... o6,5, lay 1x0, lay 0x1]; o que o navegador anotou sozinho fica onde o servidor não tem
    const ox = Object.assign({}, vv.oddsXMin || {});
    for (const ch in j.m) {
      const f = j.m[ch];
      if (!Array.isArray(f.ox) || f.ox.length !== 9) continue;
      const [pe, disp] = ch.split("|"), sl = slotDe(disp, Number(pe));
      if (sl) ox[chaveSlot(sl)] = f.ox.map(Number);
    }
    if (Object.keys(ox).length && JSON.stringify(ox) !== JSON.stringify(vv.oddsXMin || null)) { vv.oddsXMin = ox; mudou = true; }
    // leituras rápidas das odds (a cada 10 a 30 s) e a hora de cada foto, para encaixar uma na outra
    const ft = [];
    for (const ch in j.m) { if (!(j.m[ch].t > 0)) continue; const [pe, disp] = ch.split("|"), sl = slotDe(disp, Number(pe)); if (sl) ft.push([j.m[ch].t, chaveSlot(sl)]); }
    if (ft.length) vv.oddsFt = ft.sort((x, y) => x[0] - y[0]);
    if (juntarRapidas(vv, j.q)) mudou = true;
    // a última odd correspondida (aposta casada) de cada um, minuto a minuto: "oc" = resultado, "oxc" = over de cada linha e lay
    for (const [de, para, tam] of [["oc", "oddsCMin", 3], ["oxc", "oddsXCMin", 9]]) {
      const m = Object.assign({}, vv[para] || {});
      for (const ch in j.m) {
        const f = j.m[ch];
        if (!Array.isArray(f[de]) || f[de].length !== tam) continue;
        const [pe, disp] = ch.split("|"), sl = slotDe(disp, Number(pe));
        if (sl) m[chaveSlot(sl)] = f[de].map(Number);
      }
      if (Object.keys(m).length && JSON.stringify(m) !== JSON.stringify(vv[para] || null)) { vv[para] = m; mudou = true; }
    }
    if (mudou) vv.h365 = { n: Object.keys(j.m).length, em: Date.now() };
    if (lancesDo365(p, j)) mudou = true;
    return mudou;
  }
  // jogo só com o 365Scores (sem a 5Dollar): os lances dos minutos que este navegador não viu (abriu no meio, aba
  // parada) saem das fotos do servidor — gols, chutes no gol, chutes para fora, trave, escanteios e cartões
  function lancesDo365(p, j) {
    const vv = p.vv;
    if (!vv.pr || modoDe(p) !== "365" || !j || !j.m) return false;
    const mapa = {};
    for (const ch in j.m) {
      const f = j.m[ch];
      if (!f.tc && !f.ch && !f.g) continue; // foto antiga do servidor (só ataques e passes)
      const [pe, disp] = ch.split("|"), sl = slotDe(disp, Number(pe));
      if (!sl) continue;
      const fora = f.tc && f.ch ? [0, 1].map((i) => Math.max(0, f.tc[i] - f.ch[i] - (f.tr ? f.tr[i] : 0))) : undefined;
      mapa[sl.per + ":" + (sl.b + sl.ad)] = { g: f.g, ch: f.ch, tc: f.tc, cf: fora, tr: f.tr, esc: f.esc, am: f.am, vm: f.vm };
    }
    const chaves = Object.keys(mapa);
    if (chaves.length < 1) return false;
    const rap = (vv.rap = vv.rap || novoRap()), val = (x) => x.per * 1000 + x.m;
    const maxFoto = Math.max(...chaves.map((k) => { const [pe, mi] = k.split(":").map(Number); return pe * 1000 + mi; }));
    const faixas = [];
    if (!vv.histL365) {
      const base = rap.base365 ? val(rap.base365) : null;
      faixas.push({ de: -1, ate: base != null ? base + 1 : 1e9 });
      if (base == null || maxFoto >= base) vv.histL365 = true;
    }
    for (const b of rap.buracos || []) if (!b.feito && maxFoto >= val(b.ate) - 1) { b.feito = true; faixas.push({ de: val(b.de), ate: val(b.ate) }); }
    if (rap.buracos) rap.buracos = rap.buracos.filter((b) => !b.feito);
    return faixas.length ? lancesDoHistorico(p, mapa, faixas, "365") : false;
  }
  // ---------- xG no gráfico (365Scores): o 365Scores publica o xG com 1 a 2 min de atraso. O xG que entra vai
  // para o chute mais recente daquele time (até 4 min antes) que a API 1 (ou a 2) já contou: assim o chute
  // ganha o peso da qualidade dele no minuto certo, sem virar outro chute. Sem chute por perto: fica no minuto lido.
  const TIPOS_CHUTE = { gol: 1, alvo: 1, fora: 1, bloq: 1, trave: 1 };
  const chaveMin = (per, m) => per + ":" + (m > LIM[per] ? LIM[per] : m) + ":" + (m > LIM[per] ? m - LIM[per] : 0);
  function chuteDoXg(vv, l, me, marcar) {
    let melhor = null;
    for (const x of (vv.rap && vv.rap.pend) || []) {
      if (x.l !== l || !TIPOS_CHUTE[x.k] || (marcar && x.xgOk)) continue;
      const d = valMin(me) - valMin(x);
      if (d < 0 || d > 4 || (x.per !== me.per && d > 1)) continue;
      if (!melhor || valMin(x) > valMin(melhor) || (valMin(x) === valMin(melhor) && x.t > melhor.t)) melhor = x;
    }
    return melhor;
  }
  function somarXgVivo(vv, l, dxg, sl, p) {
    if (!(dxg > 0) || dxg > 3 || !sl) return false;
    const xg = (vv.xgVivo = vv.xgVivo || { h: {}, a: {} });
    const chute = chuteDoXg(vv, l, minutoDe(sl), true);
    if (chute) { chute.xgOk = true; chute.xg = Math.round(((chute.xg || 0) + dxg) * 100) / 100; if (p) conferirRapidos(p); }
    const k = chute ? chaveMin(chute.per, chute.m) : chaveSlot(sl);
    xg[l][k] = Math.round(((xg[l][k] || 0) + dxg) * 100) / 100;
    return true;
  }
  // xG de cada minuto do gráfico: o do servidor (antes de este navegador começar a contar) + o contado aqui
  function xgMin(vv) {
    if (!vv || (!vv.xgHist && !vv.xgVivo)) return null;
    const out = { h: {}, a: {} }, ini = vv.xgIniK ? ordemK(vv.xgIniK) : 1e9;
    const somar = (l, k, v) => { out[l][k] = Math.round(((out[l][k] || 0) + v) * 100) / 100; };
    for (const l of ["h", "a"]) {
      for (const k in (vv.xgHist && vv.xgHist[l]) || {}) {
        if (ordemK(k) >= ini) continue;
        const [per, b, ad] = k.split(":").map(Number), chute = chuteDoXg(vv, l, { per, m: b + (ad || 0) }, false);
        somar(l, chute ? chaveMin(chute.per, chute.m) : k, vv.xgHist[l][k]);
      }
      for (const k in (vv.xgVivo && vv.xgVivo[l]) || {}) somar(l, k, vv.xgVivo[l][k]);
      // trechos sem leitura: o que faltou (e só isso) entra nos minutos em que o servidor viu o xG subir
      for (const b of vv.xgBur || []) {
        let falta = b.falta[l === "h" ? 0 : 1];
        const h = (vv.xgHist && vv.xgHist[l]) || {}, dentro = (o) => (o > b.de && o < b.ate ? 0 : 1);
        const ks = Object.keys(h).filter((k) => { const o = ordemK(k); return o >= b.de && o <= b.ate + 1; }).sort((x, y) => dentro(ordemK(x)) - dentro(ordemK(y)) || ordemK(x) - ordemK(y));
        for (const k of ks) {
          if (falta < 0.005) break;
          const v = Math.min(falta, h[k]), [per, bb, ad] = k.split(":").map(Number), chute = chuteDoXg(vv, l, { per, m: bb + (ad || 0) }, false);
          somar(l, chute ? chaveMin(chute.per, chute.m) : k, v);
          falta -= v;
        }
      }
    }
    return out;
  }
  // jogo encerrado sem os ataques da API 1 (ex.: copas): o gráfico usa as fotos do 365Scores guardadas pelo servidor,
  // achadas pelo dia e pelos nomes dos times
  async function historico365Encerrado(p) {
    const vv = p.vv;
    if (!WORKER5D || !vv || (vv.d5 && vv.d5.at) || (vv.atk && vv.atk.temHist)) return false;
    const T = dados.times || {}, nome = (id) => (T[id] || {}).n || (T[id] || {}).c || "";
    if (!nome(p.h) || !nome(p.a) || !p.d) return false;
    const j = await buscarJSON(`${WORKER5D}/h365?d=${encodeURIComponent(p.d)}&h=${encodeURIComponent(nome(p.h))}&a=${encodeURIComponent(nome(p.a))}`);
    if (!j || !j.ok || !j.m) return false;
    vv.atk = vv.atk || { h: {}, a: {}, ult: null };
    vv.pas = vv.pas || { h: {}, a: {}, ult: null };
    return aplicarHist365(p, j);
  }
  function juntarRapidas(vv, q) {
    if (!Array.isArray(q) || !q.length) return false;
    const tem = vv.oddsQ || [], vistas = new Set(tem.map((x) => x[0])), novas = q.filter((x) => Array.isArray(x) && x.length === 7 && !vistas.has(x[0]));
    if (!novas.length) return false;
    vv.oddsQ = tem.concat(novas).sort((x, y) => x[0] - y[0]).slice(-3000);
    return true;
  }
  // odds de agora, só com um gráfico de odds na tela. Painel: todos os jogos rolando num pedido só, a cada 10 s.
  // Jogo aberto: só ele, no ritmo que o servidor mandar (4 s com pouca gente, mais devagar com muita)
  let cadaOdds = 10e3;
  async function lerOddsVivo() {
    cadaOdds = 10e3;
    if (!WORKER5D || document.hidden || !(window.App && window.App.querOdds && window.App.querOdds())) return;
    const ab = jogoAberto(), lista = (ab ? [ab] : painelAberto() ? jogosRolando() : []).filter((p) => p.vv && p.vv.id365 && p.vv.st === "in");
    if (!lista.length) return;
    const uq = ab && lista[0].vv.oddsQ, j = await buscarJSON(`${WORKER5D}/odds?vivo=1${ab ? `&j=${lista[0].vv.id365}&d=${uq && uq.length ? uq[uq.length - 1][0] : 0}` : ""}`).catch(() => null);
    if (!j || !j.j) return;
    if (ab && j.cada >= 3000) cadaOdds = Math.min(j.cada, 60e3);
    let mudou = false;
    for (const p of lista) {
      const x = j.j[p.vv.id365];
      if (!x) continue;
      if (juntarRapidas(p.vv, x.q)) mudou = true;
      if (x.t && (!p.vv.oxAgora || x.t > p.vv.oxAgora.t)) { p.vv.oxAgora = { t: x.t, x: x.x, c: x.c }; mudou = true; }
    }
    if (mudou) pedirRedesenho();
  }
  (function cicloOdds() { setTimeout(() => lerOddsVivo().catch(() => {}).then(cicloOdds), cadaOdds); })();
  // painel "Ao vivo": as fotos de todos os jogos rolando num pedido só (1 vez por minuto)
  let h365VivosEm = 0;
  async function historico365Vivos(lista) {
    if (!WORKER5D || Date.now() - h365VivosEm < 60000) return false;
    h365VivosEm = Date.now();
    const j = await buscarJSON(`${WORKER5D}/h365?vivos=1`);
    if (!j || !Array.isArray(j.jogos)) return false;
    const porId = new Map(j.jogos.map((x) => [x.id, x]));
    let mudou = false;
    for (const p of lista) if (p.vv && !porId.has(p.vv.id365)) p.vv.faltaPas = 0; // o servidor não tem as fotos deste jogo: não espera
    for (const p of lista) if (p.vv && porId.has(p.vv.id365) && aplicarHist365(p, porId.get(p.vv.id365))) { garantirGrafico(p); mudou = true; }
    return mudou;
  }

  // ---------- lances rápidos: os CONTADORES do 365Scores (chutes, chutes no gol, trave, escanteios, placar)
  // mudam antes da narração chegar. Quando um contador sobe, entra na hora uma marca "provisória" no minuto
  // atual do gráfico; quando a narração (ESPN ou 365Scores) traz o mesmo lance, a provisória sai e fica o lance
  // de verdade (com jogador e minuto exato). O site também mede quantos segundos o contador chegou antes.
  const COMPAT_CHUTE = { alvo: 1, trave: 1, fora: 1, bloq: 1 };
  const combina = (kp, kn) => kp === kn || (kp === "fora" && kn === "bloq") || (COMPAT_CHUTE[kp] && COMPAT_CHUTE[kn]) || (kp === "vermelho" && kn === "2amarelo");
  const minutoDe = (sl) => (sl ? { per: sl.per, m: sl.b + sl.ad } : null);
  const perto = (a, b) => a && b && Math.abs(a.m - b.m) <= 3 && (a.per === b.per || Math.abs(a.m - b.m) <= 1);
  // os lances contados ficam só na memória desta página: abriu ou recarregou o jogo, tudo é remontado do
  // histórico do servidor (minuto a minuto) e daí em diante contado ao vivo. Nada guardado = nada velho somando.
  const novoRap = () => ({ ult: {}, pend: [], med: [], corrida: [], id: 0, ini: Date.now() });
  try { for (let i = sessionStorage.length - 1; i >= 0; i--) { const k = sessionStorage.key(i); if (k && /^sbrap/.test(k)) sessionStorage.removeItem(k); } } catch (e) {}
  function registrarMedida(rap, k, seg) {
    rap.med.push({ k, seg: Math.round(seg) });
    if (rap.med.length > 80) rap.med.shift();
  }
  // contadores de uma FONTE (365Scores ou 5DollarFootballAPI): quando sobem, viram lance provisório.
  // cur = { gol: placar, alvo: chutes no gol, chutes: total de chutes OU fora: chutes para fora, trave, esc }
  // Se as duas fontes registram o mesmo lance, ele vale uma vez só, e o site anota qual chegou primeiro.
  function anotarBuraco(rap, de, ate) {
    const v = (x) => x.per * 1000 + x.m;
    rap.buracos = rap.buracos || [];
    const igual = rap.buracos.find((b) => !b.feito && v(b.de) <= v(ate) && v(de) <= v(b.ate));
    if (igual) { if (v(de) < v(igual.de)) igual.de = de; if (v(ate) > v(igual.ate)) igual.ate = ate; }
    else rap.buracos.push({ de, ate });
  }
  function contarFonte(p, fonte, cur, sl, soBase) {
    const vv = p.vv;
    const rap = (vv.rap = vv.rap || novoRap());
    if (!rap.ult || Array.isArray(rap.ult) || rap.ult.gol !== undefined) rap.ult = {}; // formato antigo
    rap.corrida = rap.corrida || [];
    const ult = rap.ult[fonte];
    // fonte parada (aba minimizada, PC suspenso, site fechado): o salto dos contadores não vai para o minuto
    // atual; esse trecho vira um "buraco" que o histórico do servidor preenche, cada lance no minuto certo
    rap.ultEm = rap.ultEm || {}; rap.ultMinF = rap.ultMinF || {};
    const t0 = Date.now(), parado = !!(ult && rap.ultEm[fonte] && t0 - rap.ultEm[fonte] > 40000);
    rap.ultEm[fonte] = t0;
    if (parado && sl && rap.ultMinF[fonte]) anotarBuraco(rap, rap.ultMinF[fonte], minutoDe(sl));
    if (sl) rap.ultMinF[fonte] = minutoDe(sl);
    if (!ult || soBase || parado) {
      rap.ult[fonte] = Object.assign({}, ult || {}, cur);
      // a partir deste minuto os lances da 5Dollar são contados aqui; os de antes vêm do histórico do servidor
      if (!ult && fonte === "5d" && sl && !rap.base5d) rap.base5d = minutoDe(sl);
      if (!ult && fonte === "365" && sl && !rap.base365) rap.base365 = minutoDe(sl);
      if (!ult) conferirRapidos(p);
      return false;
    } // 1ª leitura (ou fonte de reserva parada): só o ponto de partida
    const agora = Date.now(), mm = minutoDe(sl);
    // esta fonte está contando os lances (a narração desses tipos só entra para dar o nome)
    // (fonte que começou a contar agora: a trava passa a usar os totais dela, então os lances são conferidos de novo)
    rap.contaEm = rap.contaEm || {}; const comecou = !rap.contaEm[fonte]; rap.contaEm[fonte] = agora;
    rap.contaDe = rap.contaDe || {}; if (mm && !rap.contaDe[fonte]) rap.contaDe[fonte] = mm;
    let mudou = false;
    const nova = (l, k) => rap.pend.push({ id: ++rap.id, l, k, per: mm.per, m: mm.m, r: sl.ad ? sl.b + "+" + sl.ad : String(sl.b), t: agora, src: { [fonte]: agora } });
    [["h", 0], ["a", 1]].forEach(([l, i]) => {
      const d = (k) => (cur[k] && ult[k] && cur[k][i] != null && ult[k][i] != null ? cur[k][i] - ult[k][i] : 0);
      const dg = d("gol"), da = d("alvo"), dc = d("chutes"), df = d("fora"), dt = d("trave"), de = d("esc"), dam = d("amarelo"), dvm = d("vermelho");
      if ([dg, da, dc, df, dt, de, dam, dvm].some((x) => Math.abs(x) > 6)) return; // salto estranho (troca de jogo, correção grande)
      // contador voltou (correção): tira a provisória mais nova daquele tipo que só esta fonte tinha
      for (const [dx, ks] of [[dg, ["gol"]], [da, ["alvo"]], [dt, ["trave"]], [de, ["esc"]], [dam, ["amarelo"]], [dvm, ["vermelho"]]]) {
        if (dx < 0 && ks[0] === "gol") {
          // gol anulado (VAR): o placar desta fonte voltou. Se há mais marcas de gol daquele time do que gols no placar,
          // sai a mais nova (a outra fonte, quando também voltar, já encontra a conta certa e não tira mais nada)
          const narrL = vv.pr ? (vv.pr.ev0 || vv.pr.ev).filter((e) => e.l === l && e.k === "gol").length : 0;
          let sobra = narrL + rap.pend.filter((x) => x.l === l && x.k === "gol").length - Number(cur.gol[i]);
          for (let j = rap.pend.length - 1; j >= 0 && sobra > 0; j--) if (rap.pend[j].l === l && rap.pend[j].k === "gol") { rap.pend.splice(j, 1); sobra--; mudou = true; }
          continue;
        }
        for (let n = dx; n < 0; n++) {
          const j = rap.pend.map((x) => !x.hist && x.l === l && ks.includes(x.k) && x.src && x.src[fonte] && Object.keys(x.src).length === 1).lastIndexOf(true);
          if (j >= 0) { rap.pend.splice(j, 1); mudou = true; }
        }
      }
      if (!mm) return;
      const g0 = Math.max(dg, 0), t0 = Math.max(dt, 0);
      let a0 = Math.max(da, 0);
      // o gol às vezes é contado antes do chute que o fez (até uns 3 min): esse chute, quando chega, é o do gol e não um lance novo
      rap.devGol = rap.devGol || {};
      const dv = (rap.devGol[fonte + l] = (rap.devGol[fonte + l] || []).filter((t) => agora - t < 3 * 60e3));
      if (cur.alvo) {
        for (let extra = a0 - g0; extra > 0 && dv.length; extra--) { dv.shift(); a0--; }
        for (let n = a0; n < g0; n++) dv.push(agora);
      }
      const novos = [];
      for (let n = 0; n < g0; n++) novos.push("gol");
      for (let n = 0; n < Math.max(a0 - g0, 0); n++) novos.push("alvo");
      for (let n = 0; n < t0; n++) novos.push("trave");
      const nFora = cur.fora ? Math.max(df, 0) : Math.max(dc - Math.max(a0, g0) - t0, 0);
      for (let n = 0; n < nFora; n++) novos.push("fora"); // chute para fora ou bloqueado
      for (let n = 0; n < Math.max(de, 0); n++) novos.push("esc");
      for (let n = 0; n < Math.max(dam, 0); n++) novos.push("amarelo");
      for (let n = 0; n < Math.max(dvm, 0); n++) novos.push("vermelho");
      const golsNarr = vv.pr ? vv.pr.ev.filter((e) => e.l === l && e.k === "gol").length : 0;
      for (const k of novos) {
        // a outra fonte já registrou esse lance? então é o mesmo: só anota quem chegou primeiro
        const outra = rap.pend.find((x) => !x.hist && x.l === l && (k === "gol" ? x.k === "gol" : combina(x.k, k)) && x.src && !x.src[fonte] && agora - x.t < 4 * 60e3);
        if (outra) {
          outra.src[fonte] = agora;
          const prim = Object.keys(outra.src).sort((a, b) => outra.src[a] - outra.src[b])[0];
          rap.corrida.push({ prim, seg: Math.round((agora - outra.t) / 1000) });
          if (rap.corrida.length > 60) rap.corrida.shift();
          mudou = true; continue;
        }
        // gol: o placar manda. Se a narração já tem todos os gols do placar, não precisa de marca
        if (k === "gol") { if (golsNarr < cur.gol[i]) { nova(l, k); mudou = true; } continue; }
        // o contador manda: todo lance que ele conta vira um lance (a narração, quando chegar, só põe o nome)
        nova(l, k); mudou = true;
      }
    });
    rap.ult[fonte] = Object.assign({}, ult);
    for (const k in cur) if (cur[k]) rap.ult[fonte][k] = cur[k];
    // os lances do contador ficam o jogo todo (são eles que contam); limite só de segurança
    for (let sobra = rap.pend.filter((x) => !x.hist).length - 300, j = 0; sobra > 0 && j < rap.pend.length; ) {
      if (!rap.pend[j].hist) { rap.pend.splice(j, 1); sobra--; } else j++;
    }
    if (mudou || comecou) conferirRapidos(p);
    return mudou || comecou;
  }
  // Regra: o CONTADOR (5Dollar; 365Scores quando ele é a reserva) é quem conta chutes, escanteios e cartões.
  // A narração (ESPN/365) desses tipos não entra sozinha: ela só "empresta" o nome do jogador (e o minuto exato)
  // ao lance do contador que combina com ela. Assim cada lance aparece uma vez só, no gráfico e na lista.
  const CAMPO_CONTADOR = { alvo: "alvo", trave: "alvo", fora: "alvo", bloq: "alvo", esc: "esc", amarelo: "amarelo", vermelho: "vermelho", "2amarelo": "vermelho" };
  const valMin = (x) => x.per * 1000 + x.m;
  // TRAVA: nunca mostrar mais lances do que a 5Dollar contou, por time e por tipo. Se sobrar (o mesmo lance entrou
  // contado ao vivo e também refeito pelo histórico do servidor, ou a 5Dollar corrigiu a contagem), sai o repetido:
  // primeiro o do histórico que tem um "gêmeo" ao vivo no mesmo minuto (±1), depois os do histórico mais novos,
  // por último os ao vivo mais novos.
  const GRUPOS = [["alvo", ["alvo", "trave"]], ["fora", ["fora", "bloq"]], ["esc", ["esc"]], ["amarelo", ["amarelo"]], ["vermelho", ["vermelho", "2amarelo"]]];
  function travar(rap, ativas, recs, gols = []) {
    const f = ativas.includes("5d") ? "5d" : ativas[0];
    const u = (f && rap.ult && rap.ult[f]) || rap.histUlt;
    if (!u) return recs;
    const fora = new Set();
    // a 5Dollar não tem contador de trave (a bola na trave entra no "no gol"); o 365Scores tem: aí cada um tem a sua trava
    const grupos = Array.isArray(u.trave) ? [["alvo", ["alvo"]], ["trave", ["trave"]], ...GRUPOS.slice(1)] : GRUPOS;
    [["h", 0], ["a", 1]].forEach(([l, i]) => {
      for (const [campo, ks] of grupos) {
        const v = campo === "fora" && !u.fora && Array.isArray(u.chutes) && Array.isArray(u.alvo)
          ? [0, 1].map((k) => (u.chutes[k] == null || u.alvo[k] == null ? null : Math.max(0, u.chutes[k] - u.alvo[k] - (Array.isArray(u.trave) ? u.trave[k] || 0 : 0))))
          : u[campo];
        if (!Array.isArray(v) || v[i] == null) continue;
        // "no gol" da 5Dollar inclui os gols (o gol tem a marca dele)
        const max = campo === "alvo" ? Math.max(0, v[i] - ((Array.isArray(u.gol) && u.gol[i]) || 0)) : v[i];
        const do_ = recs.filter((x) => x.l === l && ks.includes(x.k));
        let sobra = do_.length - max;
        if (sobra <= 0) continue;
        const gemeo = (x) => x.hist && do_.some((y) => !y.hist && Math.abs(valMin(y) - valMin(x)) <= 1);
        const doGol = new Set();
        if (campo === "alvo") for (const g of gols) {
          if (g.l !== l) continue;
          const c = do_.filter((x) => !doGol.has(x) && Math.abs(valMin(x) - g.v) <= 2).sort((a, b) => Math.abs(valMin(a) - g.v) - Math.abs(valMin(b) - g.v))[0];
          if (c) doGol.add(c);
        }
        const ordem = [...do_].sort((a, b) => (gemeo(b) - gemeo(a)) || (doGol.has(b) - doGol.has(a)) || (!!b.hist - !!a.hist) || (b.t - a.t) || (valMin(b) - valMin(a)));
        for (const x of ordem) { if (sobra-- <= 0) break; fora.add(x); }
      }
    });
    return fora.size ? recs.filter((x) => !fora.has(x)) : recs;
  }
  function conferirRapidos(p) {
    const vv = p.vv, pr = vv && vv.pr, rap = vv && vv.rap;
    // guarda a narração completa (o que fica escondido é refeito a cada conferência)
    if (pr && !pr.ev0) { pr.ev0 = pr.ev; pr.lances0 = vv.lances || []; }
    if (!rap) { if (vv) { vv.prov = null; if (pr) { pr.ev = pr.ev0; vv.lances = pr.lances0; } } return; }
    const agora = Date.now();
    // fontes contando agora (pararam há mais de 3 min? a narração volta a valer sozinha)
    const ativas = Object.keys(rap.contaEm || {}).filter((f) => agora - rap.contaEm[f] < 3 * 60e3 && rap.ult && rap.ult[f]);
    // (jogo já encerrado: quem contou foi o histórico do servidor, minuto a minuto)
    const contaTipo = (k) => CAMPO_CONTADOR[k] && ((rap.histOk && rap.histCampos && rap.histCampos[CAMPO_CONTADOR[k]]) ||
      ativas.some((f) => { const u = rap.ult[f], c = CAMPO_CONTADOR[k]; return c === "alvo" ? u.alvo || u.chutes || u.fora : u[c]; }));
    // trecho do jogo coberto pelo contador (o histórico do servidor cobre desde o início)
    const inicios = ativas.map((f) => rap.contaDe && rap.contaDe[f]).filter(Boolean);
    const cobre = (me) => !!me && (rap.histOk || inicios.some((x) => valMin(me) >= valMin(x) - 1));
    // (substituições também: a da 5Dollar chega primeiro e vale; a da narração, quando chega, só completa)
    const narr = pr ? pr.ev0.filter((e) => CAMPO_CONTADOR[e.k] || e.k === "sub").map((e) => ({ e, me: minutoDe(pr.slots[e.i]) })) : [];
    // casa cada lance do contador com um lance da narração (mesmo time, tipo igual primeiro, depois "outro chute",
    // minuto perto); cada lance da narração serve para um só
    const gols = rap.pend.filter((x) => x.k === "gol").map((x) => ({ l: x.l, v: valMin(x) }))
      .concat(pr ? pr.ev0.filter((e) => e.k === "gol" && minutoDe(pr.slots[e.i])).map((e) => ({ l: e.l, v: valMin(minutoDe(pr.slots[e.i])) })) : []);
    const recs = travar(rap, ativas, rap.pend.filter((x) => x.k !== "gol"), gols).sort((a, b) => valMin(a) - valMin(b) || a.t - b.t);
    const par = new Map(), usado = new Set();
    for (const exato of [true, false]) {
      for (const x of recs) {
        if (par.has(x)) continue;
        let melhor = null, dif = 1e9;
        for (const n of narr) {
          if (usado.has(n) || n.e.l !== x.l || !n.me || !perto(x, n.me)) continue;
          if (exato ? n.e.k !== x.k : !combina(x.k, n.e.k)) continue;
          // troca: o mesmo jogador entrando (sobrenome) tem preferência sobre só o minuto perto
          const d = Math.abs(valMin(x) - valMin(n.me)) - (x.k === "sub" && mesmoJogador(x.j, n.e.j) ? 10 : 0);
          if (d < dif) { dif = d; melhor = n; }
        }
        if (melhor) {
          usado.add(melhor); par.set(x, melhor);
          if (!x.casEm) { x.casEm = agora; if (!x.hist) registrarMedida(rap, x.k, (agora - x.t) / 1000); }
        }
      }
    }
    // narração escondida: a que já deu o nome a um lance do contador e a que o contador não contou (no trecho que ele cobre)
    const esconde = new Set();
    for (const n of narr) if (usado.has(n) || (contaTipo(n.e.k) && cobre(n.me))) esconde.add(n.e);
    if (pr) {
      pr.ev = esconde.size ? pr.ev0.filter((e) => !esconde.has(e)) : pr.ev0;
      const seqs = new Set([...esconde].map((e) => Number(e.seq)).filter(Boolean)); // (a ESPN às vezes manda o número como texto)
      vv.lances = seqs.size ? pr.lances0.filter((l) => !(l.seq && seqs.has(Number(l.seq)) && (CAMPO_CONTADOR[l.k] || l.k === "sub"))) : pr.lances0;
    }
    // gol é único: se a narração já tem todos os gols que o placar mostra, o gol do contador sai (mesmo que o
    // minuto da narração e o do contador não batam)
    if (pr && p.fh != null) {
      for (const [l, placar] of [["h", Number(p.fh)], ["a", Number(p.fa)]]) {
        const narr = pr.ev0.filter((e) => e.l === l && e.k === "gol").length;
        let sobra = narr + rap.pend.filter((x) => x.l === l && x.k === "gol").length - placar;
        for (let j = rap.pend.length - 1; j >= 0 && sobra > 0; j--) if (rap.pend[j].l === l && rap.pend[j].k === "gol") { rap.pend.splice(j, 1); sobra--; }
      }
    }
    // provisórias que ainda esperam a narração, já na posição do gráfico
    const atual = pr ? (pr.atual == null ? pr.ultimo : pr.atual) : -1;
    const mostra = new Set(recs);
    vv.prov = pr ? rap.pend.filter((x) => x.k === "gol" || mostra.has(x)).map((x) => {
      const n = par.get(x);
      // casado: posição e minuto exatos da narração, tipo do contador, nome do jogador
      // "para fora" da 5Dollar inclui os bloqueados: se a narração diz qual dos dois foi, fica o tipo dela
      if (n && x.k === "sub") return { i: n.e.i, l: x.l, k: "sub", j: x.j || n.e.j || "", x: x.x || n.e.x || "", min: n.e.min || x.r + "'", prov: false, t: x.t };
      if (n) return { i: n.e.i, l: x.l, k: x.k === "fora" && (n.e.k === "bloq" || n.e.k === "fora") ? n.e.k : x.k, j: n.e.j || "", x: n.e.x || "", min: n.e.min || x.r + "'", prov: false, t: x.t };
      let i = pr.idx[x.per + ":" + (x.m > LIM[x.per] ? LIM[x.per] : x.m) + ":" + (x.m > LIM[x.per] ? x.m - LIM[x.per] : 0)];
      // o gráfico ainda não tem aquele minuto (ex.: 45+3, quando a narração não abriu os acréscimos): vai para o
      // minuto mais perto do mesmo tempo — nunca para o minuto atual, senão o lance "anda" junto com o relógio
      if (i == null) {
        let melhor = -1, dif = 1e9;
        pr.slots.forEach((s, j) => { if (s.per !== x.per) return; const d = Math.abs(s.b + s.ad - x.m); if (d < dif) { dif = d; melhor = j; } });
        i = melhor >= 0 ? melhor : Math.max(atual, 0);
      }
      return { i, l: x.l, k: x.k, j: x.j || "", x: x.x || "", min: x.r + "'", prov: true, t: x.t, fb: x.k === "fora" || undefined, xg: x.xg };
    }) : null;
    // medidor: quanto o contador chegou antes da narração (positivo = contador primeiro)
    const cor = rap.corrida || [];
    vv.corrida = cor.length ? { n: cor.length, d5: cor.filter((x) => x.prim === "5d").length, media: Math.round(cor.reduce((a, x) => a + x.seg, 0) / cor.length) } : null;
    const seg = rap.med.map((x) => x.seg);
    vv.medRap = seg.length ? { n: seg.length, media: Math.round(seg.reduce((a, b) => a + b, 0) / seg.length), min: Math.min(...seg), max: Math.max(...seg),
      antes: seg.filter((x) => x > 0).length } : null;
  }
  // ---------- 5DollarFootballAPI pelo servidor do ScanBall na Cloudflare (config.js -> aoVivo5d): ele busca TODOS
  // os jogos ao vivo de uma vez para todos os visitantes, com a chave escondida (o navegador nunca fala direto com a API)
  const WORKER5D = String(((window.SB_CONFIG || {}).aoVivo5d) || "").replace(/\/+$/, "");
  const fonte5d = () => !!WORKER5D;
  try { localStorage.removeItem("sb_5d_chave"); } catch (e) {} // chave pessoal da época antes do servidor
  let lista5W = null, lista5WEm = 0, lista5WBusca = null, lista5WCheia = false, lista5WProx = 0; // cheia: pode ter cortado jogos (3 páginas)
  // pede ao servidor logo depois da próxima busca dele (o servidor diz quando é: "prox"), em vez de um intervalo fixo:
  // o dado novo chega ~1 s depois de sair da 5Dollar e nenhum pedido é feito à toa
  async function listaDoWorker() {
    const agora = Date.now();
    if (lista5W && (lista5WProx ? agora < lista5WProx + 800 && agora - lista5WEm < 30000 : agora - lista5WEm < 7000)) return lista5W;
    if (!lista5WBusca) lista5WBusca = (async () => {
      try {
        const r = await fetch(WORKER5D + "/ao-vivo", { cache: "no-store" });
        const j = r.ok ? await r.json() : null;
        if (j && j.ok) {
          lista5W = j.jogos || []; lista5WEm = Date.now(); lista5WCheia = (j.n || lista5W.length) >= 150; d5Status.msg = j.erro ? "ok (servidor: " + j.erro + ")" : "ok"; d5Status.em = Date.now(); d5Status.servidor = true;
          // relógio do servidor x deste aparelho: usa a idade do dado ("em") para achar a hora local da próxima busca
          const agoraSrv = Number(r.headers.get("X-Agora")) || 0;
          lista5WProx = j.prox && agoraSrv ? Date.now() + Math.min(30000, Math.max(0, Number(j.prox) - agoraSrv)) : 0;
          if (lista5WProx && lista5WProx < Date.now() + 1500) lista5WProx = Date.now() + 1500; // servidor atrasado: tenta de novo em 1,5 s
          d5Status.intervalo = j.intervalo; d5Status.paginas = j.paginas; d5Status.n = j.n;
        }
        else d5Status.msg = "servidor do ao vivo: " + ((j && j.erro) || "erro " + r.status);
      } catch (e) { d5Status.msg = "não consegui falar com o servidor do ao vivo"; }
      lista5WBusca = null;
      return lista5W;
    })();
    return lista5WBusca;
  }
  const d5Status = { msg: "", em: 0 };
  let d5Lista = null;
  const d5Par = new Map();
  // quem manda no ao vivo deste jogo: "5d" (5Dollar em dia), "365" (reserva: 5Dollar sem dados há 2 min,
  // ou sem 5Dollar ligada) ou "espera" (acabou de abrir, esperando a 1ª resposta da 5Dollar)
  const RESERVA_MS = 120000;
  // quem move o gráfico: "5d" (API 1, a mais rápida), "365" (API 2, quando a API 1 não tem o jogo) ou "espera".
  // Com a API 1 no comando, a API 2 continua refinando as barras (passes do minuto e xG de cada chute).
  function modoDe(p) {
    const vv = p && p.vv;
    if (vv && (vv.passado || vv.st === "post")) return vv.d5 && vv.d5.at ? "5d" : "365";
    const m = modoAuto(p);
    // jogo que nem está na lista ao vivo da 5Dollar (ex.: copas): não adianta esperar 2 min, o 365Scores entra já
    if (m === "espera" && vv && vv.d5 && vv.d5.semJogo) return "365";
    return m;
  }
  function modoAuto(p) {
    const vv = p && p.vv;
    if (!vv || !fonte5d()) return "365";
    const d = vv.d5, agora = Date.now();
    if (d && d.em && agora - d.em < RESERVA_MS) return "5d";
    if (d && d.em && agora - acordouEm < 30000) return "5d"; // a página acabou de voltar: a 5Dollar ainda vai atualizar
    // servidor/API com erro e nenhum dado deste jogo: não adianta esperar, o 365Scores entra já
    if (!(d && d.em) && d5Status.msg && !/^ok/.test(d5Status.msg)) return "365";
    if (vv.d5Tentou && agora - vv.d5Tentou > RESERVA_MS) return "365";
    return d && d.em ? "365" : "espera";
  }
  async function idDo5d(p) {
    const ch = chaveJogo(p);
    if (d5Par.get(ch)) return d5Par.get(ch);
    if (!WORKER5D) return 0;
    d5Lista = await listaDoWorker();
    if (!d5Lista) return 0;
    const T = dados.times || {}, nome = (id) => [(T[id] || {}).n, (T[id] || {}).c, (T[id] || {}).t].join(" ");
    const th = tokens(nome(p.h)), ta = tokens(nome(p.a)), quando = Date.parse(p.d);
    let melhor = 0, nota = 0;
    for (const g of d5Lista) {
      const dif = Math.abs(Date.parse(g.kickoff_utc) - quando);
      if (!(dif <= 3 * 3600e3)) continue;
      const t = g.teams || {}, sh = parecido(th, tokens((t.home || {}).name)), sa = parecido(ta, tokens((t.away || {}).name));
      if (!sh || !sa) continue;
      const n = sh + sa - dif / 86400e3;
      if (n > nota) { melhor = g.id; nota = n; }
    }
    if (melhor) d5Par.set(ch, melhor);
    return melhor;
  }
  async function atualizar5d(p) {
    if (!fonte5d() || !p || !p.vv || !p.vv.espn || p.vv.st !== "in") return false;
    const ch = chaveJogo(p), vv = p.vv;
    if (!vv.d5Tentou) vv.d5Tentou = Date.now();
    // quem dita o ritmo é a lista do servidor (só tem dado novo quando o servidor buscou de novo)
    const id = await idDo5d(p);
    if (!id) { const antes = vv.d5 && vv.d5.semJogo; vv.d5 = vv.d5 && vv.d5.id ? vv.d5 : { semJogo: true }; return !antes; }
    if (vv.faltaPas == null && WORKER5D) vv.faltaPas = Date.now(); // até as fotos do servidor chegarem (ou 75 s), sem aviso
    let fx;
    {
      const lista = await listaDoWorker();
      fx = (lista || []).find((x) => x.id === id) || null;
      if (!fx && lista) {
        // a 5Dollar só lista jogos rolando: sumiu depois dos 88' e continua fora da lista 15 s depois = acabou
        // (não espera a ESPN; se o jogo voltar à lista, o ao vivo religa sozinho)
        const s5 = vv.d5St;
        if (s5 && s5.m >= 88 && !vv.fimEspn && !lista5WCheia) {
          if (!vv.d5SumiuEm) vv.d5SumiuEm = Date.now();
          if (Date.now() - vv.d5SumiuEm >= 15000) { vv.d5Fim = true; vv.d5FimEm = Date.now(); p.s = "FINISHED"; vv.st = "post"; vv.min = ""; d5Par.delete(ch); return true; }
        } else d5Par.delete(ch);
      } else vv.d5SumiuEm = 0;
    }
    if (!fx) return false;
    const mudou = lerFx5d(p, id, fx);
    vv.em = new Date().toISOString();
    const esq = garantirGrafico(p);
    // minutos de antes (servidor): chega por fora e redesenha sozinho, sem atrasar o dado de agora
    if (p === jogoAberto()) completarComHistorico(p, p.vv.d5).then((m) => { if (m) { garantirGrafico(p); pedirRedesenho(); } }).catch(() => {});
    return mudou || esq;
  }
  // jogo que a 5Dollar já mostra rolando, mas a ESPN ainda não (atrasou ou está fora do ar): liga o ao vivo
  // dele pela 5Dollar. A ESPN entra depois só com nomes, narração e escalações.
  let ligar5dEm = 0;
  async function ligarPelo5d() {
    if (!WORKER5D || dados.fonte !== "espn" || Date.now() - ligar5dEm < 10000) return false;
    const lista = await listaDoWorker();
    if (!lista || !lista.length) return false; // falhou ou vazia: tenta de novo no próximo ciclo
    ligar5dEm = Date.now();
    const agora = Date.now(), usados = new Set(d5Par.values());
    const T = dados.times || {}, nome = (id) => [(T[id] || {}).n, (T[id] || {}).c, (T[id] || {}).t].join(" ");
    const cands = [];
    for (const code of codigos()) for (const p of ((dados.competicoes[code] || {}).partidas || [])) {
      const fim5Recente = p.vv && p.vv.d5Fim && !p.vv.fimEspn && agora - (p.vv.d5FimEm || 0) < 10 * 60e3;
      if (p.vv && (p.vv.st === "in" || p.vv.fimEspn || (p.vv.d5Fim && !fim5Recente))) continue;
      if ((/FINISHED/.test(p.s) && !fim5Recente) || /POSTPONED|CANCELLED|SUSPENDED/.test(p.s) || !p.h || !p.a || !p.i) continue;
      const q = Date.parse(p.d);
      if (!(q - agora < 30 * 60e3 && agora - q < 4 * 3600e3)) continue;
      cands.push({ code, p, q, th: tokens(nome(p.h)), ta: tokens(nome(p.a)) });
    }
    if (!cands.length) return false;
    // todos os pares possíveis com nota; casa do melhor para o pior (cada jogo de cada lado uma vez só)
    const pares = [];
    for (const g of lista) {
      const e5 = estado5d(g.status_code);
      if (usados.has(g.id) || !e5 || e5.fim) continue;
      const t = g.teams || {}, gh = tokens((t.home || {}).name), ga = tokens((t.away || {}).name), ko = Date.parse(g.kickoff_utc);
      for (const c of cands) {
        const dif = Math.abs(ko - c.q);
        if (!(dif <= 3 * 3600e3)) continue;
        const sh = parecido(c.th, gh), sa = parecido(c.ta, ga);
        // um nome não bateu (grafia muito diferente, ex.: Al Diriyah × Al Draih): aceita só se o outro bater
        // forte e o horário for o mesmo
        if ((!sh || !sa) && !(Math.max(sh, sa) >= 0.75 && dif <= 15 * 60e3)) continue;
        pares.push({ g, c, n: sh + sa - dif / 86400e3 });
      }
    }
    pares.sort((x, y) => y.n - x.n);
    let mudou = false;
    const jaC = new Set();
    for (const { g, c } of pares) {
      if (usados.has(g.id) || jaC.has(c)) continue;
      jaC.add(c);
      const { code, p } = c;
      if (!p._orig) p._orig = { s: p.s, fh: p.fh, fa: p.fa, hh: p.hh, ha: p.ha };
      const vv = (p.vv = p.vv || {});
      vv.espn = vv.espn || { lg: lgDe(code), id: String(p.i), code };
      vv.soEsc = false; vv.d5Fim = false; vv.d5SumiuEm = 0;
      vv.tid = vv.tid || { h: String(p.h), a: String(p.a) };
      vv.st = "in"; vv.fonte = "5Dollar"; vv.em = new Date().toISOString();
      p.semEspn = false;
      d5Par.set(chaveJogo(p), g.id);
      usados.add(g.id);
      lerFx5d(p, g.id, g);
      mudou = true;
    }
    return mudou;
  }
  // jogos que a API 1 não tem (ex.: copas): o 365Scores liga o ao vivo e cuida do placar, minuto e fim.
  // Também ENCERRA os jogos que a foto do robô ainda dá como rolando (ou nem começados) mas que já acabaram:
  // a lista do 365Scores traz os jogos que terminaram há pouco, com o placar final.
  let ligar365Em = 0;
  const statusFoto = (p) => (p._orig ? p._orig.s : p.s);
  const rolandoNaFoto = (p) => /IN_PLAY|PAUSED|LIVE|AGUARDANDO/.test(statusFoto(p));
  async function ligarPelo365() {
    const agora = Date.now(), T = dados.times || {}, nome = (id) => [(T[id] || {}).n, (T[id] || {}).c, (T[id] || {}).t].join(" ");
    const cands = [], vivos365 = [];
    for (const code of codigos()) for (const p of ((dados.competicoes[code] || {}).partidas || [])) {
      if (p.vv && p.vv.st === "in" && p.vv.espn) { if (!(p.vv.d5St && agora - p.vv.d5St.em < 45000)) vivos365.push(p); continue; }
      if ((p.vv && (p.vv.fimEspn || p.vv.d5Fim || p.vv.fim365)) || /FINISHED|POSTPONED|CANCELLED|SUSPENDED/.test(p.s) || !p.h || !p.a || !p.i) continue;
      const q = Date.parse(p.d), foto = rolandoNaFoto(p);
      // rolando na foto do robô: acompanha por até 12 h (o robô pode atrasar); senão, até 4 h depois do início
      if (!(q - agora < 15 * 60e3 && agora - q < (foto ? 12 : 4) * 3600e3)) continue;
      cands.push({ code, p, q, foto, th: tokens(nome(p.h)), ta: tokens(nome(p.a)) });
    }
    if (!cands.length && !vivos365.length) return false;
    // espera um pouco a API 1 ligar os jogos dela primeiro (ela é a principal); a lista do 365 vale 45 s
    if (!vivos365.length && agora - ligar365Em < 15000) return false;
    ligar365Em = agora;
    const lista = await jogos365(45000);
    if (!lista) return false;
    let mudou = false;
    // jogos já ligados sem a API 1 em dia: placar, minuto e fim pela lista
    for (const p of vivos365) {
      const id = par365.get(chaveJogo(p)), g = id && lista.find((x) => x.id === id);
      if (g && aplicarStatus365(p, g)) mudou = true;
    }
    // todos os pares possíveis com nota; casa do melhor para o pior (cada jogo de cada lado uma vez só)
    const usados = new Set(par365.values()), pares = [];
    for (const g of lista) {
      const fim = g.statusGroup === 4;
      if ((g.statusGroup !== 3 && !fim) || usados.has(g.id)) continue;
      const hc = g.homeCompetitor || {}, ac = g.awayCompetitor || {};
      const gh = tokens(hc.name + " " + (hc.shortName || "") + " " + (hc.symbolicName || "")), ga = tokens(ac.name + " " + (ac.shortName || "") + " " + (ac.symbolicName || ""));
      for (const c of cands) {
        // jogo já encerrado no 365Scores: só para fechar o que a foto do robô dá como rolando, ou o que já devia
        // ter acabado (começou há mais de 100 min e a foto nem viu começar)
        if (fim && !c.foto && !(agora - c.q > 100 * 60e3)) continue;
        const dif = Math.abs(Date.parse(g.startTime) - c.q);
        if (!(dif <= 3 * 3600e3)) continue;
        const sh = parecido(c.th, gh), sa = parecido(c.ta, ga);
        if (sh && sa) pares.push({ g, c, n: sh + sa - dif / 86400e3 });
      }
    }
    pares.sort((x, y) => y.n - x.n);
    const jaC = new Set();
    for (const { g: melhor, c } of pares) {
      if (usados.has(melhor.id) || jaC.has(c)) continue;
      jaC.add(c);
      const { code, p } = c;
      if (!p._orig) p._orig = { s: p.s, fh: p.fh, fa: p.fa, hh: p.hh, ha: p.ha };
      const vv = (p.vv = p.vv || {});
      vv.espn = vv.espn || { lg: lgDe(code), id: String(p.i), code };
      vv.soEsc = false; vv.fim365 = false;
      vv.tid = vv.tid || { h: String(p.h), a: String(p.a) };
      vv.fonte = "365";
      p.semEspn = false;
      par365.set(chaveJogo(p), melhor.id);
      usados.add(melhor.id);
      if (melhor.statusGroup === 4) {
        // encerrado: placar final do 365Scores (o gráfico do jogo é montado quando alguém abrir)
        if (p.s === "AGUARDANDO") p.s = "IN_PLAY";
        aplicarStatus365(p, melhor);
        if (p.s === "IN_PLAY") { p.s = "FINISHED"; vv.st = "post"; vv.min = ""; vv.fim365 = true; }
      } else {
        aplicarStatus365(p, melhor);
        vv.st = "in";
      }
      mudou = true;
    }
    return mudou;
  }
  // jogos encerrados que o servidor viu (API 1 e API 2, últimas 12 h): fecha o placar de quem a foto do robô ainda dá
  // como rolando (ou nem começado) e nenhuma API está acompanhando — ex.: site aberto depois do fim do jogo, quando
  // o jogo já saiu da lista do 365Scores. Só busca quando existe jogo nessa situação (1 vez por minuto, no máximo)
  let finsEm = 0;
  async function fecharPeloServidor() {
    if (!WORKER5D) return false;
    const agora = Date.now(), T = dados.times || {}, nome = (id) => [(T[id] || {}).n, (T[id] || {}).c, (T[id] || {}).t].join(" ");
    const cands = [];
    for (const code of codigos()) for (const p of ((dados.competicoes[code] || {}).partidas || [])) {
      if (!p.h || !p.a || /FINISHED|POSTPONED|CANCELLED|SUSPENDED|AWARDED/.test(p.s)) continue;
      if (p.vv && p.vv.espn && (p.vv.st === "in" || p.vv.st === "post")) continue; // alguma API está cuidando
      const q = Date.parse(p.d);
      if (!(agora - q < 12 * 3600e3) || !(rolandoNaFoto(p) || agora - q > 105 * 60e3)) continue;
      cands.push({ p, q, th: tokens(nome(p.h)), ta: tokens(nome(p.a)) });
    }
    if (!cands.length || agora - finsEm < 60000) return false;
    finsEm = agora;
    const j = await buscarJSON(`${WORKER5D}/fins`);
    if (!j || !Array.isArray(j.jogos)) return false;
    let mudou = false;
    for (const c of cands) {
      let melhor = null, nota = 0;
      // "Interrompido" (365Scores) pode ser jogo parado de vez ou só o texto de um jogo que terminou depois de uma
      // parada: o "Fim" da outra API, quando existe para o mesmo jogo, vale mais
      const interr = (f) => /interromp/i.test(f.st || "");
      for (const f of j.jogos) {
        if (!(Math.abs(Date.parse(f.ko) - c.q) <= 3 * 3600e3)) continue;
        const sh = parecido(c.th, tokens(f.h)), sa = parecido(c.ta, tokens(f.a));
        const n = sh && sa ? sh + sa - (interr(f) ? 0.5 : 0) : 0;
        if (n > nota) { melhor = f; nota = n; }
      }
      if (!melhor) continue;
      const p = c.p, num = (x) => (x == null || x === "" || isNaN(Number(x)) || Number(x) < 0 ? null : Number(x));
      if (!p._orig) p._orig = { s: p.s, fh: p.fh, fa: p.fa, hh: p.hh, ha: p.ha };
      if (/adiad/i.test(melhor.st || "")) p.s = "POSTPONED";
      else if (/cancel|abandon/i.test(melhor.st || "")) p.s = "CANCELLED";
      else if (/suspen|interromp/i.test(melhor.st || "")) {
        p.s = "SUSPENDED";
        const gh = num(melhor.gh), ga = num(melhor.ga);
        if (gh != null && ga != null) { p.fh = gh; p.fa = ga; }
      }
      else {
        p.s = "FINISHED";
        const gh = num(melhor.gh), ga = num(melhor.ga);
        if (gh != null && ga != null) { p.fh = gh; p.fa = ga; }
        if (/pênalti|penalt/i.test(melhor.st || "")) p.du = "PENALTY_SHOOTOUT"; else if (/prorroga/i.test(melhor.st || "")) p.du = "EXTRA_TIME";
      }
      if (p.vv) { p.vv.st = "post"; p.vv.min = ""; }
      mudou = true;
    }
    return mudou;
  }
  // jogo que a foto do robô dá como rolando, sem nenhuma API com ele, e que pelo horário já devia ter acabado
  // (começou há mais de 2h15): sai do "Ao vivo" e fica "aguardando resultado" até o robô confirmar
  function marcarSemResultado() {
    const agora = Date.now();
    let mudou = false;
    for (const code of codigos()) for (const p of ((dados.competicoes[code] || {}).partidas || [])) {
      if (p.s !== "IN_PLAY" && p.s !== "PAUSED" && p.s !== "LIVE") continue;
      if (p.vv && p.vv.espn && (p.vv.st === "in" || p.vv.st === "post")) continue; // alguma API está cuidando
      if (!(agora - Date.parse(p.d) > 135 * 60e3)) continue;
      if (!p._orig) p._orig = { s: p.s, fh: p.fh, fa: p.fa, hh: p.hh, ha: p.ha };
      p.s = "AGUARDANDO";
      mudou = true;
    }
    return mudou;
  }
  const par5 = (x) => (x && x.home != null && x.away != null ? [Number(x.home) || 0, Number(x.away) || 0] : null);
  // lê um jogo da 5Dollar: placar, lances (contadores + eventos), ataques por minuto e números do painel
  function lerFx5d(p, id, fx) {
    const vv = p.vv, st = fx.statistics || fx.stats || null, agora = Date.now();
    const d5 = (vv.d5 = vv.d5 && vv.d5.id === id ? vv.d5 : lerSessao(id, "d5") || { id, at: { h: {}, a: {} }, da: { h: {}, a: {} }, ult: null, desde: new Date().toISOString() });
    d5.log = d5.log || []; d5.subs = d5.subs || [];
    let mudou = false;
    // minuto, intervalo e fim: a 5Dollar é a principal (atualiza a cada 8 s; a ESPN, a cada 20 s)
    const g = par5(fx.goals);
    if (g) vv.d5Placar = { h: g[0], a: g[1], em: agora };
    const est = estado5d(fx.status_code);
    if (est) {
      const antes = [p.s, vv.min, vv.st].join("|");
      if (est.m) {
        est.per = tempoDo5d(vv, est.m, fx);
        if (est.per === 1 && est.m > 45 && !/\+/.test(est.txt)) est.txt = "45+" + (est.m - 45) + "'"; // acréscimo do 1º tempo
      }
      vv.d5St = Object.assign(est, { em: agora });
      aplicarStatus5d(p);
      // a barra do minuto atual anda com o relógio da API 1 (antes só andava com a ESPN ou a API 2; com o app
      // minimizado e de volta, o gráfico ficava parado no minuto antigo até recarregar)
      if (vv.pr) { const a0 = vv.pr.atual; recalcularAtual(p); if (vv.pr.atual !== a0) mudou = true; }
      if (antes !== [p.s, vv.min, vv.st].join("|")) mudou = true;
    }
    // placar: a 5Dollar é a principal (a ESPN não sobrescreve enquanto ela estiver em dia)
    if (g) {
      if ((p.s === "IN_PLAY" || p.s === "PAUSED") && (p.fh !== g[0] || p.fa !== g[1])) { p.fh = g[0]; p.fa = g[1]; mudou = true; }
    }
    // placar do 1º tempo: vem pronto da 5Dollar (quem abre o site com o jogo no 2º tempo não viu o intervalo)
    const meio = fx.goals && fx.goals.half_home != null && fx.goals.half_away != null ? [Number(fx.goals.half_home), Number(fx.goals.half_away)] : null;
    if (meio && est && (est.ht || est.per === 2) && !vv.fimEspn && g && meio[0] >= 0 && meio[1] >= 0 && meio[0] <= g[0] && meio[1] <= g[1] && (p.hh !== meio[0] || p.ha !== meio[1])) {
      p.hh = meio[0]; p.ha = meio[1]; mudou = true;
    }
    // números completos para o painel de estatísticas (jogo todo / 1º tempo / 2º tempo)
    const fxSig = JSON.stringify([fx.goals, fx.corners, fx.cards, st]);
    if (fxSig !== d5.fxSig) { d5.fxSig = fxSig; d5.fx = { goals: fx.goals, corners: fx.corners, cards: fx.cards, st }; mudou = true; }
    // lances pelos contadores: gol, chute no gol, chute para fora, escanteio, cartões. O minuto é o da própria
    // 5Dollar (o relógio da ESPN às vezes atrasa em ligas menores); sem ele, usa o da ESPN
    const m5 = parseInt(String(fx.status_code || ""), 10);
    const sl = m5 >= 1 && m5 <= 130 ? slotDe(m5 + "'", tempoDo5d(vv, m5, fx)) || slotDe(vv.clk, vv.per) : slotDe(vv.clk, vv.per);
    const ca = fx.cards || {}, cartao = (k) => (ca.home && ca.away ? [Number(ca.home[k]) || 0, Number(ca.away[k]) || 0] : null);
    // buraco: este navegador ficou mais de 40 s sem ler este jogo (aba minimizada, PC suspenso, site fechado).
    // O que aconteceu nesse meio-tempo NÃO vai para o minuto atual: o histórico do servidor coloca cada coisa
    // no minuto certo (lances e barras); aqui só recomeça a contagem
    const buraco = !!(d5.em && agora - d5.em > 40000);
    if (buraco) { histUlt.delete(d5.id); vivosHistEm = 0; } // pede o histórico já
    if (sl) mudou = contarFonte(p, "5d", { gol: g, alvo: st && par5(st.shots_on_target), fora: st && par5(st.shots_off_target), esc: par5(fx.corners),
      amarelo: cartao("yellow"), vermelho: cartao("red") }, sl) || mudou;
    // substituições (com quem entra e quem sai), pelos eventos
    mudou = subs5d(p, d5, fx.events) || mudou;
    // ataques e ataques perigosos por minuto (+ registro com a hora, para a barra "viva" do minuto atual)
    if (st) {
      const cur = { at: par5(st.attacks), da: par5(st.dangerous_attacks) };
      if (d5.ult && sl && !buraco) {
        const k = chaveSlot(sl);
        for (const q of ["at", "da"]) {
          if (!cur[q] || !d5.ult[q]) continue;
          for (const [i, l] of [[0, "h"], [1, "a"]]) {
            const d = cur[q][i] - d5.ult[q][i];
            if (d > 0 && d < 40) {
              d5[q][l][k] = (d5[q][l][k] || 0) + d; d5.log.push({ t: agora, l, q, n: d, k }); mudou = true; if (q === "da") d5.mudDa = agora;
              // lance a lance do Radar ScanBall: "Ataque" / "Ataque perigoso" de cada time, na hora em que a 5Dollar contou
              (d5.feed = d5.feed || []).push({ t: agora, l, q, n: d, min: (sl.ad ? sl.b + "+" + sl.ad : String(sl.b)) + "'" });
              if (d5.feed.length > 80) d5.feed.splice(0, d5.feed.length - 80);
            }
          }
        }
      }
      d5.ult = { at: cur.at || (d5.ult && d5.ult.at), da: cur.da || (d5.ult && d5.ult.da) };
    }
    d5.log = d5.log.filter((x) => agora - x.t < 180000);
    d5.em = agora;
    gravarSessao(id, d5, "d5");
    return mudou || !vv.d5Ok ? ((vv.d5Ok = true), true) : false;
  }
  // substituição da 5Dollar: entra na lista na hora, já com os nomes (a narração da ESPN só confirma)
  function subs5d(p, d5, eventos) {
    if (!Array.isArray(eventos)) return false;
    const vv = p.vv;
    const rap = (vv.rap = vv.rap || novoRap());
    const primeira = !d5.subsOk, atual = minutoDe(slotDe(vv.clk, vv.per));
    let mudou = false;
    for (const e of eventos) {
      if (e.type !== "substitution" || (e.team !== "home" && e.team !== "away")) continue;
      const chave = [e.minute, e.team, e.player_in, e.player_out].join("|");
      if (d5.subs.includes(chave)) continue;
      d5.subs.push(chave);
      const m = Number(e.minute) || 0, sl = slotDe(m + "'", m > 45 ? (m > 90 ? 3 : 2) : 1);
      // na 1ª leitura, as trocas antigas a narração já tem: só entram as dos últimos 3 minutos
      if (!sl || (primeira && atual && atual.m - m > 3)) continue;
      const l = e.team === "home" ? "h" : "a", mm = minutoDe(sl);
      const ja = (vv.pr ? vv.pr.ev : []).some((x) => x.k === "sub" && x.l === l && x.j && e.player_in && semAcento(x.j) === semAcento(e.player_in));
      if (ja) continue;
      rap.pend.push({ id: ++rap.id, l, k: "sub", j: e.player_in || "", x: e.player_out ? "sai " + e.player_out : "", per: mm.per, m: mm.m, r: sl.ad ? sl.b + "+" + sl.ad : String(sl.b), t: Date.now(), src: { "5d": Date.now() } });
      mudou = true;
    }
    d5.subsOk = true;
    if (mudou) conferirRapidos(p);
    return mudou;
  }
  const ultimoNome = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim().split(/\s+/).pop().replace(/[^a-z]/g, "");
  const mesmoJogador = (a, b) => !!a && !!b && ultimoNome(a).length > 1 && ultimoNome(a) === ultimoNome(b);
  const semAcento = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");

  // ---------- gráfico de um jogo que já acabou: narração da ESPN (buscada só quando alguém pede) + ataques e
  // ataques perigosos por minuto que o servidor do ScanBall registrou enquanto o jogo estava ao vivo
  const passados = new Map();
  // jogo passado cuja narração (ESPN) não tem os chutes (ex.: Liga Saudita): os chutes, gols, cartões e trocas
  // vêm do 365Scores, que o servidor acha pelo dia e pelos times, resume e guarda (cada jogo é buscado uma vez só)
  const SO_CHUTE = { alvo: 1, fora: 1, bloq: 1, trave: 1 }; // chutes que não foram gol
  async function lances365Encerrado(pp) {
    const vv = pp.vv;
    if (!WORKER5D) return false;
    const temChutes = vv.pr && vv.pr.ev && vv.pr.ev.some((e) => SO_CHUTE[e.k]);
    if (temChutes) return false;
    const T = dados.times || {}, nome = (id) => (T[id] || {}).n || (T[id] || {}).c || "";
    if (!nome(pp.h) || !nome(pp.a) || !pp.d) return false;
    const j = await buscarJSON(`${WORKER5D}/g365?d=${encodeURIComponent(pp.d)}&h=${encodeURIComponent(nome(pp.h))}&a=${encodeURIComponent(nome(pp.a))}`);
    if (!j || !j.ok || !Array.isArray(j.ev) || !j.ev.some((e) => SO_CHUTE[e[4]])) return false;
    const brutos = j.ev.map(([per, b, ad, l, k, jog, sai]) => ({ s: { per, b, ad }, l, k, w: 0, j: jog || "", x: k === "sub" && sai ? "sai " + sai : "",
      min: ad ? `${b}'+${ad}'` : `${b}'`, seq: 0 }));
    const pr = pressaoDeBrutos(brutos, true, vv);
    if (!pr) return false;
    vv.pr = pr;
    vv.fonteLances = "365";
    return true;
  }
  async function graficoPassado(code, p) {
    const comp = dados.competicoes[code] || {};
    const lg = comp.espn || ESPN[code];
    const k = code + ":" + p.i;
    if (passados.has(k)) return passados.get(k);
    const pp = { i: p.i, d: p.d, h: p.h, a: p.a, fh: p.fh, fa: p.fa, hh: p.hh, ha: p.ha, s: "FINISHED",
      vv: { espn: { code: code + "-passado", id: String(p.i), lg }, st: "post", passado: true } };
    const [r, hist] = await Promise.all([lg ? buscarJSON(`${BASE}${lg}/summary?event=${p.i}`) : null, historicoBruto(p).catch(() => null)]);
    if (r) lerDetalhe(r, pp);
    if (hist) aplicarHistorico(pp, hist);
    const h365 = await historico365Encerrado(pp).catch(() => false);
    pp.vv.st = "post";
    const g365 = await lances365Encerrado(pp).catch(() => false);
    pp.ok = !!(r || hist || h365 || g365);
    if (pp.ok) passados.set(k, pp);
    return pp;
  }
  // 1ª foto do servidor: se é do comecinho do jogo (até o 3º minuto), o que ela traz aconteceu desde o apito
  // inicial e conta a partir do zero; se é do meio (o servidor começou a olhar tarde), só serve de ponto de partida
  const ZERO_FOTO = { at: [0, 0], da: [0, 0], g: [0, 0], ch: [0, 0], cf: [0, 0], tc: [0, 0], tr: [0, 0], esc: [0, 0], am: [0, 0], vm: [0, 0] };
  const baseInicial = (f) => (f && f.per === 1 && f.m <= 3 ? ZERO_FOTO : null);
  // "fotos" acumuladas por minuto (servidor) -> ataques e ataques perigosos de cada minuto do gráfico
  function fotosParaMinutos(mapa) {
    const chave = (per, m) => (per === 1 ? (m > 45 ? `1:45:${m - 45}` : `1:${m}:0`) : m > 90 ? `2:90:${m - 90}` : `2:${m}:0`);
    const fotos = Object.entries(mapa).map(([k, v]) => { const [per, m] = k.split(":").map(Number); return { per, m, v }; })
      .sort((a, b) => a.per - b.per || a.m - b.m);
    const out = { at: { h: {}, a: {} }, da: { h: {}, a: {} }, ult: null };
    let ant = baseInicial(fotos[0]);
    for (const f of fotos) {
      if (ant) for (const q of ["at", "da"]) {
        if (!f.v[q] || !ant[q]) continue;
        [["h", 0], ["a", 1]].forEach(([l, i]) => { const d = f.v[q][i] - ant[q][i]; if (d > 0 && d < 60) out[q][l][chave(f.per, f.m)] = (out[q][l][chave(f.per, f.m)] || 0) + d; });
      }
      ant = f.v;
    }
    out.ult = ant;
    return out;
  }
  // jogo ao vivo aberto depois do começo: completa os minutos anteriores com o que o servidor guardou
  // (só os minutos que este navegador ainda não tem; sem nenhum pedido a mais à 5Dollar)
  const histUlt = new Map();
  async function completarComHistorico(p, d5) {
    if (!WORKER5D || !d5 || !d5.id || Date.now() - (histUlt.get(d5.id) || 0) < 60000) return false;
    histUlt.set(d5.id, Date.now());
    const j = await buscarJSON(`${WORKER5D}/historico?id=${d5.id}`);
    return aplicarHistorico(p, j);
  }
  // histórico do servidor (fotos por minuto) num jogo: ataques/ataques perigosos dos minutos que este navegador não
  // viu e, uma vez por jogo, os lances do contador (gols, chutes, escanteios, cartões) desses minutos — sem repetir
  // o que a narração já tem
  function aplicarHistorico(p, j) {
    const vv = p && p.vv;
    if (!vv || !j || !j.m) return false;
    const d5 = (vv.d5 = vv.d5 && vv.d5.id ? vv.d5 : Object.assign(vv.d5 || {}, { id: j.id, at: { h: {}, a: {} }, da: { h: {}, a: {} }, ult: null, desde: j.ko }));
    if (!d5.id) d5.id = j.id;
    d5.at = d5.at || { h: {}, a: {} }; d5.da = d5.da || { h: {}, a: {} };
    const m = fotosParaMinutos(j.m);
    let mudou = false;
    for (const q of ["at", "da"]) for (const l of ["h", "a"]) for (const k in m[q][l]) {
      const temLocal = (d5.at.h[k] || d5.at.a[k] || d5.da.h[k] || d5.da.a[k]) && !(d5.hist && d5.hist[k]);
      if (temLocal) continue;
      if (d5[q][l][k] !== m[q][l][k]) { d5[q][l][k] = m[q][l][k]; (d5.hist = d5.hist || {})[k] = 1; mudou = true; }
    }
    if (!d5.ult && m.ult) d5.ult = { at: m.ult.at, da: m.ult.da };
    if (vv.pr) {
      const rap = (vv.rap = vv.rap || novoRap());
      const val = (x) => x.per * 1000 + x.m;
      const maxFoto = Math.max(0, ...Object.keys(j.m).map((k) => { const [pe, mi] = k.split(":").map(Number); return pe * 1000 + mi; }));
      const faixas = [];
      // minutos antes deste navegador começar a contar, incluindo o próprio minuto em que ele começou (o que
      // aconteceu nele antes da 1ª leitura só o servidor viu; se repetir com o contado aqui, a trava tira o repetido).
      // Refaz a cada pedido (sem duplicar) até o servidor ter a foto desse minuto.
      if (!vv.histLances) {
        const base = rap.base5d ? val(rap.base5d) : null;
        faixas.push({ de: -1, ate: base != null ? base + 1 : 1e9 });
        if (base == null || maxFoto >= base) vv.histLances = true;
      }
      // buracos (aba parada): só quando o servidor já tem as fotos até ali
      for (const b of rap.buracos || []) if (!b.feito && maxFoto >= val(b.ate) - 1) { b.feito = true; faixas.push({ de: val(b.de), ate: val(b.ate) }); }
      if (rap.buracos) rap.buracos = rap.buracos.filter((b) => !b.feito);
      if (faixas.length && lancesDoHistorico(p, j.m, faixas)) mudou = true;
    }
    return mudou;
  }
  // faixas: minutos (per*1000+m) que este navegador não contou: de < minuto < ate
  function lancesDoHistorico(p, mapa, faixas, fonteHist = "5d") {
    const vv = p.vv, pr = vv.pr;
    const rap = (vv.rap = vv.rap || novoRap());
    // gols da narração que já existem (o gol do contador só entra se a narração ainda não tem)
    const narr = (pr.ev0 || pr.ev).filter((e) => e.k === "gol").map((e) => ({ e, me: minutoDe(pr.slots[e.i]), usado: false }));
    // refaz os lances do histórico desses trechos (abrir o jogo de novo não pode duplicar)
    rap.pend = rap.pend.filter((x) => !(x.hist && faixas.some((fx) => valMin(x) > fx.de && valMin(x) < fx.ate)));
    const fotos = Object.entries(mapa).map(([k, v]) => { const [per, m] = k.split(":").map(Number); return { per, m, v }; }).sort((a, b) => a.per - b.per || a.m - b.m);
    let ant = baseInicial(fotos[0]), criou = false;
    const devGol = { h: [], a: [] }; // gols cujo chute ainda não foi contado (minuto do gol)
    for (const f of fotos) {
      const v = f.per * 1000 + f.m, naoVisto = faixas.some((x) => v > x.de && v < x.ate);
      if (ant && naoVisto) {
        for (const [l, i] of [["h", 0], ["a", 1]]) {
          // gol anulado (VAR): o placar voltou; sai a marca de gol mais nova daquele time até este minuto
          // (só tira se sobrar marca: se o contador ao vivo já tirou, não tira outra)
          if (f.v.g && ant.g && f.v.g[i] < ant.g[i]) {
            const ate = (x) => x.l === l && x.k === "gol" && valMin(x) <= v;
            let sobra = narr.filter((y) => y.e.l === l && y.me && y.me.per * 1000 + y.me.m <= v).length + rap.pend.filter(ate).length - f.v.g[i];
            for (let j = rap.pend.length - 1; j >= 0 && sobra > 0; j--) if (ate(rap.pend[j])) { rap.pend.splice(j, 1); sobra--; criou = true; }
          }
          const d = (k) => (f.v[k] && ant[k] ? Math.max(0, f.v[k][i] - ant[k][i]) : 0);
          const dg = d("g"), novos = [];
          devGol[l] = devGol[l].filter((x) => v - x <= 3);
          let dch = d("ch");
          if (f.v.ch && ant.ch) {
            for (let extra = dch - dg; extra > 0 && devGol[l].length; extra--) { devGol[l].shift(); dch--; }
            for (let n = dch; n < dg; n++) devGol[l].push(v);
          }
          for (let n = 0; n < dg; n++) novos.push("gol");
          for (let n = 0; n < Math.max(0, dch - dg); n++) novos.push("alvo");
          const nFora = f.v.tc ? Math.max(0, d("tc") - Math.max(d("ch"), dg) - d("tr")) : d("cf");
          for (let n = 0; n < nFora; n++) novos.push("fora");
          for (let n = 0; n < d("tr"); n++) novos.push("trave");
          for (let n = 0; n < d("esc"); n++) novos.push("esc");
          for (let n = 0; n < d("am"); n++) novos.push("amarelo");
          for (let n = 0; n < d("vm"); n++) novos.push("vermelho");
          if (novos.length > 8) continue; // salto estranho no histórico
          const mm = { per: f.per, m: f.m };
          for (const k of novos) {
            // chutes, escanteios e cartões: sempre do contador (a narração só põe o nome depois)
            const x = k === "gol" && narr.find((y) => !y.usado && y.e.l === l && perto(y.me, mm));
            if (x) { x.usado = true; continue; }
            const r = f.per === 1 && f.m > 45 ? "45+" + (f.m - 45) : f.per === 2 && f.m > 90 ? "90+" + (f.m - 90) : String(f.m);
            rap.pend.push({ id: ++rap.id, l, k, per: f.per, m: f.m, r, t: (f.per * 200 + f.m) * 1000, src: { [fonteHist]: 1 }, hist: true });
            criou = true;
          }
        }
      }
      ant = f.v;
    }
    // o histórico cobre o jogo desde o começo: a narração desses tipos passa a só dar nome
    if (fotos.length > 1 && faixas.some((fx) => fx.de < 0)) {
      rap.histOk = true; criou = true;
      const tem = (c) => fotos.some((f) => f.v[c]);
      rap.histCampos = { alvo: tem("ch") || tem("cf"), esc: tem("esc"), amarelo: tem("am"), vermelho: tem("vm") };
    }
    // a última foto do servidor: total de cada tipo (serve de trava quando não há contagem ao vivo, ex.: jogo encerrado)
    if (fotos.length) {
      const v = fotos[fotos.length - 1].v;
      rap.histUlt = { gol: v.g, alvo: v.ch, fora: v.cf, trave: v.tr, esc: v.esc, amarelo: v.am, vermelho: v.vm };
    }
    if (criou) conferirRapidos(p);
    return criou;
  }
  // histórico bruto de um jogo pelo dia e pelos nomes dos times (jogos que não estão mais na lista ao vivo)
  async function historicoBruto(p) {
    if (!WORKER5D) return null;
    const dia = new Date(p.d).toISOString().slice(0, 10);
    const ind = await buscarJSON(`${WORKER5D}/historico?dia=${dia}`);
    if (!ind || !Array.isArray(ind.jogos) || !ind.jogos.length) return null;
    const T = dados.times || {}, nome = (id) => [(T[id] || {}).n, (T[id] || {}).c, (T[id] || {}).t].join(" ");
    const th = tokens(nome(p.h)), ta = tokens(nome(p.a));
    let melhor = null, nota = 0;
    for (const g of ind.jogos) {
      const sh = parecido(th, tokens(g.h)), sa = parecido(ta, tokens(g.a));
      if (sh && sa && sh + sa > nota) { melhor = g; nota = sh + sa; }
    }
    if (!melhor) return null;
    const j = await buscarJSON(`${WORKER5D}/historico?id=${melhor.id}`);
    return j && j.m ? j : null;
  }
  // painel "Ao vivo": o minuto a minuto de todos os jogos rolando num pedido só (1 vez por minuto)
  // fora do painel os avisos também aparecem (ícones da lista e notificações): pede só enquanto algum jogo não tiver os
  // lances de antes de a pessoa chegar (ou de um tempo com a aba parada); depois disso, para de pedir
  let vivosHistEm = 0, histFora = 0;
  const faltaHist = (p) => !!d5Par.get(chaveJogo(p)) && ((!p.vv.histLances && !(p.vv.rap && p.vv.rap.base5d && p.vv.rap.base5d.per === 1 && p.vv.rap.base5d.m <= 1)) || !!(p.vv.rap && (p.vv.rap.buracos || []).length));
  async function historicoDosVivos() {
    if (!WORKER5D || Date.now() - vivosHistEm < 60000) return false;
    if (!painelAberto()) {
      if (!jogosRolando().some(faltaHist)) { histFora = 0; return false; }
      if (++histFora > 8 && histFora % 5) { vivosHistEm = Date.now(); return false; } // não chega: tenta de 5 em 5 min
    }
    vivosHistEm = Date.now();
    const j = await buscarJSON(`${WORKER5D}/historico?vivos=1`);
    if (!j || !Array.isArray(j.jogos)) return false;
    const porId = new Map(j.jogos.map((x) => [x.id, x]));
    let mudou = false;
    for (const p of jogosRolando()) {
      const id = d5Par.get(chaveJogo(p));
      if (!id || !porId.has(id)) continue;
      if (!p.vv.pr) garantirGrafico(p); // os lances do histórico precisam do gráfico já montado
      if (aplicarHistorico(p, porId.get(id))) { garantirGrafico(p); mudou = true; }
    }
    return mudou;
  }
  // fora do painel (lista de jogos, outras páginas, aba escondida) ninguém lê o 365Scores: os passes e o xG de cada
  // minuto vêm das fotos do servidor, todos os jogos num pedido só por minuto. Assim o ícone da lista e a notificação
  // usam a mesma conta do painel. Só os jogos da API 1 (é ela que tem os lances)
  let foraEm = 0;
  const parFotos = new Map();
  async function fotosDosVivos() {
    if (!WORKER5D || (painelAberto() && !document.hidden) || Date.now() - foraEm < 60000) return false;
    const lista = jogosRolando().filter((p) => modoDe(p) === "5d");
    if (!lista.length) return false;
    foraEm = Date.now();
    const j = await buscarJSON(`${WORKER5D}/h365?vivos=1&leve=1`);
    if (!j || !Array.isArray(j.jogos)) return false;
    const T = dados.times || {}, nome = (id) => [(T[id] || {}).n, (T[id] || {}).c, (T[id] || {}).t].join(" ");
    let mudou = false;
    for (const p of lista) {
      const ch = chaveJogo(p);
      let id = p.vv.id365 || par365.get(ch) || parFotos.get(ch), g = id ? j.jogos.find((x) => x.id === id) : null;
      if (!id) {
        const th = tokens(nome(p.h)), ta = tokens(nome(p.a)), q = Date.parse(p.d);
        let nota = 0;
        for (const x of j.jogos) {
          if (!(Math.abs(Date.parse(x.ko) - q) <= 3 * 3600e3)) continue;
          const sh = parecido(th, tokens(x.h)), sa = parecido(ta, tokens(x.a));
          if (sh && sa && sh + sa > nota) { nota = sh + sa; g = x; }
        }
        if (g) parFotos.set(ch, g.id);
      }
      if (!g) { p.vv.faltaPas = 0; continue; } // o 365Scores não tem este jogo: não espera
      if (aplicarHist365(p, g)) { garantirGrafico(p); mudou = true; }
    }
    return mudou;
  }
  // jogo encerrado (até 3 dias): monta a aba "Ao vivo" na hora em que alguém abre — narração da ESPN + histórico
  const encerrados = new Map();
  function carregarEncerrado(code, p) {
    const k = code + ":" + p.i;
    if (encerrados.has(k)) return encerrados.get(k);
    const comp = dados.competicoes[code] || {}, lg = comp.espn || ESPN[code];
    const prom = (async () => {
      if (!lg) return false;
      const r = await buscarJSON(`${BASE}${lg}/summary?event=${p.i}`);
      if (!r) { encerrados.delete(k); return false; }
      p.vv = p.vv || { espn: { code, id: String(p.i), lg }, st: "post", tid: { h: String(p.h), a: String(p.a) } };
      p.vv.soEsc = false;
      lerDetalhe(r, p);
      p.vv.st = "post";
      const j = await historicoBruto(p).catch(() => null);
      if (j) aplicarHistorico(p, j);
      await historico365Encerrado(p).catch(() => false);
      redesenhar();
      return true;
    })();
    encerrados.set(k, prom);
    return prom;
  }
  // aba Escalações em qualquer jogo: elenco da temporada (ESPN, todas as competições) + titulares das últimas 10 (robô do site)
  let titulares = null;
  function carregarTitulares() {
    if (!titulares) titulares = fetch("titulares5.json?v=" + Math.floor(Date.now() / 600000), { cache: "default" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    return titulares;
  }
  async function carregarEscalacoes(code, p) {
    const comp = dados.competicoes[code] || {}, lg = comp.espn || ESPN[code];
    if (!lg) return false;
    if (!p.vv) p.vv = { espn: { code, id: String(p.i), lg }, st: p.s === "FINISHED" ? "post" : "pre", tid: { h: String(p.h), a: String(p.a) }, soEsc: true };
    if (!p.vv.tid) p.vv.tid = { h: String(p.h), a: String(p.a) };
    const [t] = await Promise.all([carregarTitulares(), atualizarElencos(p).catch(() => false)]);
    if (t && t.times) p.vv.tit5 = { h: t.times[String(p.h)] || null, a: t.times[String(p.a)] || null };
    corrigirGoleiros(p);
    redesenhar();
    atualizarMinutos(p).catch(() => {});
    return true;
  }

  // redesenho junto: várias fontes respondendo no mesmo instante viram um desenho só (no próximo quadro)
  let redesenhoMarcado = false;
  function pedirRedesenho() {
    if (redesenhoMarcado) return;
    redesenhoMarcado = true;
    const vai = () => { redesenhoMarcado = false; redesenhar(); };
    if (typeof requestAnimationFrame === "function" && !document.hidden) requestAnimationFrame(vai); else setTimeout(vai, 50);
  }
  // cada fonte desenha assim que chega (uma fonte lenta não segura as outras)
  const assimQueChegar = (prom) => prom.then((m) => { if (m) pedirRedesenho(); return m; }).catch(() => false);

  // 5Dollar pelo servidor: um ciclo só dela, no ritmo do servidor (pede logo depois de cada busca nova lá).
  // Placar, minuto, gráfico e lances de TODOS os jogos rolando, sem esperar ESPN nem 365Scores.
  let timer5d = null, rodando5d = false;
  async function ciclo5d() {
    if (rodando5d) return; // já tem um rodando (ele mesmo agenda o próximo)
    rodando5d = true;
    clearTimeout(timer5d);
    let espera = 2500; // sem jogo rolando: só confere de novo (conta local, não pede nada)
    try {
      const rolando = jogosRolando();
      if (WORKER5D && rolando.length) {
        await listaDoWorker();
        const m = await Promise.all(rolando.map((x) => atualizar5d(x).catch(() => false)).concat([historicoDosVivos().catch(() => false), fotosDosVivos().catch(() => false)]));
        if (m.some(Boolean)) pedirRedesenho();
        // próximo pedido: logo depois da próxima busca do servidor (entre 1 e 10 s)
        espera = lista5WProx ? Math.min(10000, Math.max(1000, lista5WProx - Date.now() + 250)) : 4000;
        if (document.hidden) espera = Math.max(espera, 8000);
      }
    } catch (e) {}
    rodando5d = false;
    clearTimeout(timer5d);
    timer5d = setTimeout(ciclo5d, espera);
  }

  let timer365 = null;
  function ciclo365() {
    clearTimeout(timer365);
    const seguir = () => { timer365 = setTimeout(ciclo365, 1500); }; // cada busca respeita o próprio intervalo
    if (document.hidden) return seguir();
    const p = jogoAberto();
    // jogo aberto: narração e escalação (ESPN), xG e reserva (365Scores); sem servidor, também a 5Dollar pela chave pessoal
    const doAberto = p && p.vv.st === "in"
      ? [atualizarDetalhe(p, false), atualizar365(p, false)].concat(WORKER5D ? [] : [atualizar5d(p)]).map(assimQueChegar)
      : [];
    if (!doAberto.length) return seguir();
    Promise.all(doAberto).finally(seguir);
  }

  function jogosRolando() {
    const lista = [];
    for (const code of codigos()) for (const p of ((dados.competicoes[code] || {}).partidas || [])) if (p.vv && p.vv.espn && p.vv.st === "in") lista.push(p);
    return lista;
  }

  async function atualizarPainel(forcar) {
    if (!painelAberto()) return false;
    const lista = [];
    for (const code of codigos()) for (const p of ((dados.competicoes[code] || {}).partidas || [])) {
      if (!p.vv || !p.vv.espn) continue;
      if (p.vv.st === "in" || (p.vv.st === "post" && !p.vv.pr && naJanela(p, Date.now()))) lista.push(p);
    }
    // a narração é o pedido mais pesado (centenas de KB por jogo): nos cards, com a API 1 em dia (placar, minuto e
    // gráfico já vêm dela), basta de minuto em minuto; sem ela, a cada 20 s como antes
    const aberto = jogoAberto();
    const comApi1 = (p) => p !== aberto && p.vv.d5 && p.vv.d5.em && Date.now() - p.vv.d5.em < 30000;
    const res = await Promise.all(lista.map((p) => assimQueChegar(atualizarDetalhe(p, forcar && !ultimoDetalhe.has(p.vv.espn.code + ":" + p.vv.espn.id), comApi1(p) ? 60000 : 0))));
    // painel: ataques do 365Scores de todos os jogos rolando (no ritmo do painel, a cada 20 s)
    const r365 = await Promise.all(lista.filter((p) => p.vv.st === "in").map((p) => Promise.all([atualizar365(p, true).catch(() => false), WORKER5D ? atualizar5d(p).catch(() => false) : false]).then((x) => x.some(Boolean))));
    const h365 = await historico365Vivos(lista.filter((p) => p.vv.st === "in")).catch(() => false);
    return res.some(Boolean) || r365.some(Boolean) || h365;
  }

  function agendar(ms) { clearTimeout(timer); timer = setTimeout(ciclo, ms); }
  async function ciclo() {
    // um ciclo ainda rodando: espera; se passou do limite, considera travado e começa outro
    if (rodando && Date.now() - inicioCiclo < CICLO_TRAVADO) return;
    clearTimeout(timer);
    if (document.hidden) { rodando = false; agendar(CICLO_CALMO); return; }
    const meu = ++geracao;
    rodando = true; inicioCiclo = Date.now();
    let proximo = CICLO_CALMO;
    try {
      const buscas = buscasAtivas();
      let mudou = false;
      // a API 1 (servidor) e a API 2 ligam os jogos rolando e cuidam do placar; a ESPN só entra se as duas caírem
      const ligando = ligarPelo5d().then((m) => { if (m) { ciclo5d(); pedirRedesenho(); } return m; }).catch(() => false)
        .then((m1) => ligarPelo365().then((m2) => {
          if (m2) {
            // jogo ligado pela API 2: confirma logo que a API 1 não tem ele e já busca os números (sem esperar o próximo giro)
            ciclo5d(); pedirRedesenho();
            const pa = jogoAberto();
            if (pa && pa.vv && pa.vv.st === "in") atualizar365(pa, true).then((m) => m && pedirRedesenho()).catch(() => {});
          }
          return m1 || m2;
        }).catch(() => m1));
      if (buscas.length) proximo = CICLO_VIVO;
      if (await ligando) mudou = true; // rápido (listas pequenas e guardadas); se as duas APIs falharem, a ESPN entra já neste ciclo
      if (meu !== geracao) return;
      if (await fecharPeloServidor().catch(() => false)) mudou = true;
      if (meu !== geracao) return;
      if (apisNoAr() && marcarSemResultado()) mudou = true;
      if (buscas.length && !apisNoAr()) {
        const placares = await Promise.all(buscas.map(([code, dia]) => buscarJSON(`${BASE}${lgDe(code)}/scoreboard?dates=${dia}`).then((r) => [code, r])));
        if (meu !== geracao) return;
        const ok = placares.some(([, r]) => r);
        falhasSeguidas = ok ? 0 : falhasSeguidas + 1;
        const agoraIndisp = falhasSeguidas >= FALHAS_AVISO;
        if (agoraIndisp !== indisponivel) { indisponivel = agoraIndisp; mudou = true; }
        const rolavam = jogosRolando().length;
        for (const [code, r] of placares) for (const ev of (r && r.events) || []) if (aplicarPlacar(code, ev)) mudou = true;
        if (marcarSemPar(placares)) mudou = true;
        if (jogosRolando().length > rolavam) ciclo5d(); // jogo novo rolando: já pede a API 1
      }
      if (meu === geracao && mudou) redesenhar();
      const p = jogoAberto();
      atualizarMinutos(p); // corre por fora (redesenha sozinho quando termina) para não segurar o ciclo
      const elencos = p && (abaDoJogo() === "escalacoes" || !p.vv || p.vv.st !== "in");
      await Promise.all([assimQueChegar(atualizarDetalhe(p, false)), elencos ? assimQueChegar(atualizarElencos(p)) : false, assimQueChegar(atualizarPainel(false))]);
    } catch (e) {
      // erro inesperado: não derruba a atualização automática
    } finally {
      if (meu === geracao) { rodando = false; agendar(proximo); }
    }
  }
  // vigia: se um ciclo travar ou o agendamento se perder, recomeça sozinho
  function vigia() {
    if (document.hidden) return;
    const parado = Date.now() - inicioCiclo;
    if ((rodando && parado > CICLO_TRAVADO) || (!rodando && parado > CICLO_CALMO + 15000)) ciclo();
  }
  // voltou para a aba, desbloqueou o celular ou a internet voltou: atualiza na hora
  function acordar() {
    if (document.hidden) return;
    if (oculto) redesenhar();
    ciclo5d(); // a aba voltou: pega o dado novo do servidor na hora (o mais rápido primeiro)
    if (Date.now() - inicioCiclo > 3000) ciclo();
    const p = jogoAberto();
    if (p && p.vv && p.vv.st === "in") atualizar365(p, true).then((m) => m && pedirRedesenho()).catch(() => {});
  }

  let pendente = false;
  let oculto = false;
  function redesenhar() {
    // aba escondida (outra aba aberta, celular bloqueado): não desenha nada; desenha uma vez ao voltar
    if (document.hidden) { oculto = true; return; }
    oculto = false;
    const el = document.activeElement;
    const campo = el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) ? el : null;
    // só segura o redesenho em janelas abertas, no painel de filtros ou em campos sem id (seriam perdidos)
    const ocupado = document.querySelector(".modal-fundo, dialog[open]") || (campo && (!campo.id || (campo.closest && campo.closest("#painel-filtros"))));
    if (ocupado) { pendente = true; return; }
    pendente = false;
    // nos outros campos (busca, filtros da lista, data), redesenha e devolve o foco e o cursor
    let ini = null, fim = null;
    if (campo) try { ini = campo.selectionStart; fim = campo.selectionEnd; } catch (e) {}
    if (window.App && window.App.aoVivoAtualizado) window.App.aoVivoAtualizado();
    if (campo) {
      const novo = document.getElementById(campo.id);
      if (novo && novo !== document.activeElement) {
        try { novo.focus({ preventScroll: true }); } catch (e) { novo.focus(); }
        try { if (ini != null) novo.setSelectionRange(ini, fim); } catch (e) {}
      }
    }
  }
  document.addEventListener("focusout", () => { if (pendente) setTimeout(redesenhar, 300); });

  // ao abrir um jogo (ou o painel), busca na hora
  function aoNavegar() {
    setTimeout(() => {
      const p = jogoAberto();
      if (p) atualizarMinutos(p);
      if (p && p.vv.st === "in") { garantirGrafico(p) && pedirRedesenho(); ciclo5d(); }
      // cada fonte desenha assim que chega; a narração (mais pesada) não segura as outras
      const elencos = p && (abaDoJogo() === "escalacoes" || !p.vv || p.vv.st !== "in");
      [atualizarDetalhe(p, true), elencos ? atualizarElencos(p) : null, p && p.vv.st === "in" ? atualizar365(p, true) : null, atualizarPainel(true)]
        .filter(Boolean).forEach(assimQueChegar);
    }, 60);
  }

  function iniciar() {
    if (!LIGADO) return;
    dados = (window.App && window.App.dados) || window.DADOS5;
    if (!dados || !dados.competicoes) return;
    document.addEventListener("visibilitychange", acordar);
    window.addEventListener("pageshow", acordar);
    window.addEventListener("online", acordar);
    window.addEventListener("focus", acordar);
    setInterval(vigia, 15000);
    ciclo365();
    ciclo5d();
    window.addEventListener("hashchange", aoNavegar);
    document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest('[data-ir^="jogo/"], [data-abajogo="escalacoes"]')) aoNavegar(); });
    ciclo();
  }

  window.AoVivo = {
    ligado: LIGADO, iniciar, indisponivel: () => indisponivel,
    d5EmDia: () => (WORKER5D ? Date.now() - lista5WEm < 60000 : d5Status.msg === "ok" && Date.now() - d5Status.em < 60000), _slotKey: (s) => chaveSlot(s), _estado: () => ({ rodando, inicioCiclo, falhasSeguidas }), _ciclo: () => ciclo(), _lerDetalhe: lerDetalhe, _lerElenco: lerElenco, _slotDe: slotDe, d5Status, servidor5d: !!WORKER5D, modoDe, graficoPassado, carregarEncerrado, carregarEscalacoes,
    _aplicarPlacar: (code, ev, d) => { dados = d || dados; return aplicarPlacar(code, ev); }, xgMin,
  };
  // já pede a lista ao vivo do servidor enquanto o resto do site carrega: quando o ao vivo começar, o dado já chegou
  if (LIGADO && WORKER5D && !document.hidden) listaDoWorker().catch(() => {});
})();
