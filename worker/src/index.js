/* ScanBall · servidor do ao vivo (Cloudflare Worker + Durable Object)
 *
 * O site pede  GET /ao-vivo  e recebe todos os jogos rolando, com placar, escanteios, cartões e
 * estatísticas (ataques, ataques perigosos, chutes, posse), vindos da 5DollarFootballAPI.
 *
 * - A chave da 5Dollar fica no segredo FIVE_DOLLAR_KEY do Worker: nunca chega ao navegador.
 * - Um único "Durable Object" no mundo inteiro guarda a última resposta e só vai à 5Dollar
 *   no máximo a cada INTERVALO ms. Por isso o limite da conta (10 pedidos/min) nunca estoura,
 *   não importa quantas pessoas estejam com o site aberto.
 * - Ninguém olhando = nenhum pedido à 5Dollar.
 * - Em segundo plano, o "Coletor365" guarda minuto a minuto os ataques e passes do 365Scores (GET /h365).
 * - GET /fins: jogos encerrados nas últimas 12 h (placar final), vistos pela 5Dollar e pelo 365Scores. O site fecha
 *   com eles os jogos que a foto do robô ainda dá como rolando (sem pedir nada à ESPN).
 * - GET /g365: lances (chutes, gols, cartões, trocas) de um jogo encerrado pelo 365Scores — jogo365.js.
 * - GET /notas: posição, trocas e nota de cada jogador pelo 365Scores, com a bola rolando e no fim — jogo365.js.
 * - GET /des: escalação provável, desfalques (lesionados, suspensos, dúvidas) e pendurados antes do jogo — jogo365.js.
 * - GET /esc: escalações resumidas para os avisos (time titular/mesclado/reserva, substituições) — escalacoes.js.
 * - GET/POST /an: arquivo da Análise ScanBall de cada dia (as indicações congelam quando o jogo começa) — analise.js.
 * - /push/*: notificações com o site fechado (push.js). Enquanto algum jogo favoritado por alguém está rolando, o
 *   servidor busca sozinho de 8 em 8 s e avisa cada lance na hora.
 */
import { rotaIA, ContadorIA } from "./ia.js";
import { Avisador } from "./push.js";
import { Escalador } from "./escalacoes.js";
import { Jogos365 } from "./jogo365.js";
import { Analises } from "./analise.js";
import { Bolsa } from "./ticklay.js";
const API = "https://api.5dollarfootballapi.com/v1/";
const INTERVALO = 8000;          // ms entre uma busca e outra, por página (1 página = 7,5 pedidos/min; limite da conta: 10,
                                 // e o robô do GitHub, com jogo ao vivo, usa só a sobra: 1 pedido a cada 75 s)
const ATIVO_MS = 90000;          // alguém pediu nos últimos 90 s: o servidor se adianta e busca sozinho no intervalo certo
const TEMPO_LIMITE = 5000;       // a 5Dollar não respondeu em 5 s: desiste daquele pedido e tenta de novo nela mesma
const NOVA_TENTATIVA = 1000;     // espera antes de tentar de novo depois de uma falha
const MAX_POR_MIN = 9;           // trava: nunca mais de 9 pedidos em 60 s (o limite da conta é 10)
const MAX_PAGINAS = 3;
// página grande: no ao vivo a 5Dollar aceita até 500 jogos por página (1 pedido só, mesmo com 80 jogos rolando).
// Se ela recusar ou cortar em 50, o servidor volta sozinho para 50 por página (mais páginas, buscas mais espaçadas).
const POR_PAGINA = 500;
const GUARDA_DIAS = 30;          // minuto a minuto dos jogos (API 1): guarda 30 dias; os mais velhos saem na faxina
const RESPOSTA_NA_HORA = 60000;  // dado com até 60 s: responde na hora (o site pede de novo logo depois da próxima busca)
const ORIGENS = ["https://pdremilio.github.io", "http://localhost:8765", "http://127.0.0.1:8765"];

function cors(req) {
  const o = req.headers.get("Origin") || "";
  const h = { "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Max-Age": "86400", "Vary": "Origin", "Access-Control-Expose-Headers": "X-Agora" };
  if (ORIGENS.includes(o)) h["Access-Control-Allow-Origin"] = o;
  return h;
}

const par = (x) => (x && x.home != null && x.away != null ? { home: Number(x.home) || 0, away: Number(x.away) || 0 } : undefined);
const numeros = (st) => (st ? {
  attacks: par(st.attacks), dangerous_attacks: par(st.dangerous_attacks),
  shots_on_target: par(st.shots_on_target), shots_off_target: par(st.shots_off_target), possession: par(st.possession),
} : undefined);
// eventos que o site usa (gol, escanteio, cartões, substituição com nomes, pênalti perdido, placar do 1º tempo)
const EVENTOS = { goal: 1, corner: 1, yellow_card: 1, red_card: 1, substitution: 1, missed_penalty: 1, period_score: 1 };
const eventos = (lista) => (Array.isArray(lista) ? lista.filter((e) => e && EVENTOS[e.type]).map((e) => ({
  type: e.type, minute: e.minute, team: e.team, count: e.count, period: e.period, score: e.score, player_in: e.player_in, player_out: e.player_out,
})) : undefined);

function enxugar(fx) {
  const st = fx.statistics || fx.stats || {};
  const t = fx.teams || {};
  return {
    id: fx.id,
    league: fx.league ? { id: fx.league.id, name: fx.league.name } : undefined,
    teams: { home: { name: (t.home || {}).name }, away: { name: (t.away || {}).name } },
    kickoff_utc: fx.kickoff_utc,
    status_code: fx.status_code,
    goals: fx.goals,
    corners: fx.corners,
    cards: fx.cards,
    statistics: Object.assign(numeros(st), { first_half: numeros(st.first_half) }),
    events: eventos(fx.events),
  };
}

export class AoVivo {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.hist = new Map();   // id -> minuto a minuto do jogo (também salvo no armazenamento do servidor)
    this.ht = new Set();     // jogos que já passaram do intervalo
    this.sumiu = new Map();  // id -> quando saiu da lista da 5Dollar (vira "encerrado" depois de 2 min fora)
    this.dadosTxt = null;  // última lista de jogos pronta (JSON em texto)
    this.em = 0;           // quando chegou a última lista boa
    this.proxTentativa = 0; // a partir de quando pode buscar de novo
    this.pausa = 0;        // 5Dollar pediu para esperar (limite)
    this.intervalo = INTERVALO;
    this.buscando = null;
    this.erro = "";
    this.porPagina = POR_PAGINA;
    this.feitos = [];      // hora de cada pedido à 5Dollar no último minuto (trava dos 9 por minuto)
    this.diag = [];        // últimos pedidos: hora, duração e resultado (GET /ao-vivo?diag=1)
    this.av = new Avisador(state, env); // notificações com o site fechado
  }
  ligarAlarme() {
    if (this.alarmeLigado) return;
    this.alarmeLigado = true;
    try { Promise.resolve(this.state.storage.setAlarm(Date.now() + 50)).catch(() => { this.alarmeLigado = false; }); } catch (e) { this.alarmeLigado = false; }
  }

  // pode pedir agora sem passar de MAX_POR_MIN em 60 s? Se não, devolve a partir de quando pode
  livreEm() {
    const agora = Date.now();
    this.feitos = this.feitos.filter((t) => agora - t < 60000);
    return this.feitos.length < MAX_POR_MIN ? agora : this.feitos[0] + 60000 + 200;
  }

  disparar() {
    const agora = Date.now();
    if (!this.buscando && agora >= this.proxTentativa && agora >= this.pausa && this.livreEm() <= agora) {
      this.buscando = this.buscar().catch((e) => { this.erro = String(e && e.message || e); this.proxTentativa = Date.now() + NOVA_TENTATIVA; })
        .finally(() => { this.buscando = null; });
    }
    return this.buscando;
  }

  // quando sai a próxima busca (o site pede logo depois dela)
  proxima() { return Math.max(this.proxTentativa, this.pausa, this.livreEm(), Date.now() + 500); }

  corpo() {
    if (!this.dadosTxt) return JSON.stringify({ ok: 0, erro: this.erro || "sem dados ainda", prox: this.proxima() });
    const cab = { ok: 1, em: new Date(this.em).toISOString(), prox: this.proxima(), intervalo: this.intervalo, erro: this.erro || undefined };
    return JSON.stringify(cab).slice(0, -1) + "," + this.dadosTxt.slice(1);
  }

  async fetch(req) {
    const url = new URL(typeof req === "string" ? req : (req && req.url) || "https://interno/ao-vivo");
    if (url.pathname === "/historico") return this.historico(url);
    if (url.pathname === "/fins") return new Response(JSON.stringify(await this.fins5()), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    if (url.pathname.startsWith("/push/")) {
      const r = await this.av.rota(req, url);
      if (this.av.precisa()) this.ligarAlarme(); // inscreveu com jogo rolando (ou começando): já começa a vigiar
      return r;
    }
    const agora = Date.now(), despertador = url.searchParams.has("despertador");
    if (!despertador) {
      this.pedidoEm = agora;
      // alguém olhando: o servidor passa a buscar sozinho no ritmo certo (alarme), sem esperar o próximo pedido
      this.ligarAlarme();
    } else {
      // despertador (a cada minuto): jogo favoritado de alguém começando ou rolando -> busca de 8 em 8 s
      await this.av.carregar().catch(() => {});
      if (this.av.precisa()) this.ligarAlarme();
    }
    const busca = this.disparar();
    // sem dado nenhum (ou muito velho): espera a busca (até 3 s). Com dado de até 60 s, responde NA HORA: quem
    // acabou de abrir o site já desenha o gráfico, e o site pede de novo logo depois da busca nova ("prox")
    if (busca && (!this.dadosTxt || despertador || agora - this.em > RESPOSTA_NA_HORA)) {
      await Promise.race([busca, new Promise((r) => setTimeout(r, despertador || !this.dadosTxt ? 25000 : 3000))]);
    }
    if (despertador) await this.faxina().catch(() => {});
    const corpo = url.searchParams.has("diag")
      ? JSON.stringify({ agora: new Date().toISOString(), erro: this.erro, pedidosNoUltimoMinuto: this.feitos.length, em: new Date(this.em).toISOString(), prox: new Date(this.proxima()).toISOString(), diag: this.diag })
      : this.corpo();
    return new Response(corpo, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  }

  // alarme: enquanto alguém pediu nos últimos 90 s, busca a cada intervalo (o dado está sempre fresco quando o site pede)
  async alarm() {
    await this.av.carregar().catch(() => {});
    const push = this.av.precisa();
    if (Date.now() - (this.pedidoEm || 0) > ATIVO_MS && !push) { this.alarmeLigado = false; return; }
    try { await this.disparar(); } catch (e) {}
    // jogos seguidos que a 5Dollar não tem: lista dos jogos rolando do 365Scores (de 10 em 10 s)
    if (push) {
      try {
        await this.av.processar365(async () => { const r = await json365(`games/allscores/?${Q365}&sports=1&onlyLiveGames=true`); return r && Array.isArray(r.games) ? r.games : null; });
        await this.av.enviarFila();
      } catch (e) {}
    }
    const prox = Math.max(this.proxima(), Date.now() + 500);
    try { await this.state.storage.setAlarm(prox); } catch (e) { this.alarmeLigado = false; }
  }

  async buscar() {
    const chave = this.env.FIVE_DOLLAR_KEY;
    if (!chave) { this.erro = "o Worker está sem a chave FIVE_DOLLAR_KEY"; return; }
    const jogos = [];
    let pagina = 1, paginas = 0;
    const falhou = (msg, espera) => { this.erro = msg; this.proxTentativa = Date.now() + espera; };
    while (pagina <= MAX_PAGINAS) {
      if (this.livreEm() > Date.now()) { falhou("trava dos 9 pedidos por minuto: esperando", 0); return; }
      this.feitos.push(Date.now());
      const t0 = Date.now(), ctl = new AbortController(), limite = setTimeout(() => ctl.abort(), TEMPO_LIMITE);
      let r, j;
      try {
        r = await fetch(`${this.env.API_BASE || API}fixtures?status=live&include=${this.semEventos ? "stats" : "events,stats"}&per_page=${this.porPagina}&page=${pagina}`, {
          headers: { Authorization: "Bearer " + chave, Accept: "application/json" }, signal: ctl.signal,
        });
        if (r.ok) j = await r.json(); // a leitura também entra no tempo limite
      } catch (e) {
        clearTimeout(limite);
        const tempo = ctl.signal.aborted;
        this.anotar(t0, tempo ? "tempo" : "falha");
        if (tempo && this.porPagina > 50) this.porPagina = 50; // página grande demorando demais: volta para 50
        // não respondeu a tempo (ou a conexão caiu): tenta de novo na 5Dollar daqui a pouco
        falhou(tempo ? `a 5Dollar não respondeu em ${TEMPO_LIMITE / 1000} s: tentando de novo` : `falha ao falar com a 5Dollar: ${e && e.message || e}`, NOVA_TENTATIVA);
        return;
      }
      clearTimeout(limite);
      this.anotar(t0, r.status);
      paginas++;
      if (r.status === 429) {
        const seg = Number(r.headers.get("Retry-After")) || 30;
        this.pausa = Date.now() + seg * 1000;
        falhou(`limite da 5Dollar: esperando ${seg} s`, 0);
        return;
      }
      // a lista não aceitou os eventos junto: segue só com as estatísticas (e não tenta mais)
      // recusou a página grande: volta para 50 por página (e só depois, se ainda recusar, tira os eventos)
      if ((r.status === 400 || r.status === 422) && this.porPagina > 50) { this.porPagina = 50; paginas--; continue; }
      if (r.status === 400 && !this.semEventos) { this.semEventos = true; paginas--; continue; }
      if (!r.ok || !j) { falhou(`5Dollar respondeu ${r.status}`, 3000); return; }
      for (const fx of j.data || []) jogos.push(enxugar(fx));
      // a 5Dollar cortou a página (ex.: em 50): segue no tamanho que ela usou, para as páginas seguintes baterem
      const pp = Number(j.pagination && j.pagination.per_page);
      if (pp && pp < this.porPagina) this.porPagina = pp;
      if (!(j.pagination && j.pagination.has_more)) break;
      pagina++;
    }
    // mais de uma página por busca: espaça as buscas para continuar abaixo de 10 pedidos/min
    this.intervalo = INTERVALO * Math.max(1, paginas);
    this.em = Date.now();
    this.proxTentativa = this.em + this.intervalo - 300;
    this.erro = "";
    this.dadosTxt = JSON.stringify({ eventos: !this.semEventos, paginas, porPagina: this.porPagina, n: jogos.length, jogos });
    await this.registrar(jogos).catch(() => {});
    await this.av.processar5d(jogos).catch(() => {}); // lances dos jogos favoritados -> notificações
  }

  // faxina (no máximo 1 vez por hora, pelo despertador): o minuto a minuto de jogos com mais de GUARDA_DIAS sai
  async faxina() {
    if (Date.now() - (this.faxinaEm || 0) < 3600e3) return;
    this.faxinaEm = Date.now();
    const limite = new Date(Date.now() - GUARDA_DIAS * 86400e3).toISOString().slice(0, 10);
    const dias = await this.state.storage.list({ prefix: "d:", end: "d:" + limite, limit: 20 });
    for (const [chave, ind] of dias) {
      const ids = (Array.isArray(ind) ? ind : []).map((x) => "j:" + x.id);
      for (let i = 0; i < ids.length; i += 100) await this.state.storage.delete(ids.slice(i, i + 100));
      await this.state.storage.delete(chave);
    }
  }

  anotar(t0, res) {
    this.diag.push({ h: new Date(t0).toISOString().slice(11, 19), ms: Date.now() - t0, r: res });
    if (this.diag.length > 40) this.diag.shift();
  }

  // guarda uma "foto" por minuto (ataques e ataques perigosos acumulados) de cada jogo ao vivo, para o site
  // desenhar o gráfico completo dos jogos passados. Grava só quando o minuto muda (1 gravação/min por jogo).
  // jogos encerrados (12 h): os que saíram da lista da 5Dollar depois dos 85' e não voltaram em 2 min.
  // O site usa para fechar o placar de quem abriu o site depois do fim (sem pedir nada à ESPN)
  async fins5() {
    if (!this.finsLidos) { this.fins = (await this.state.storage.get("fins")) || []; this.finsLidos = true; }
    return this.fins.filter((x) => Date.now() - x.em < 12 * 3600e3);
  }
  async anotarFins(antes, agora) {
    const t = Date.now(), lista = await this.fins5();
    let mudou = false;
    for (const id of agora) this.sumiu.delete(id);
    for (const id of antes) if (!agora.includes(id) && !this.sumiu.has(id)) this.sumiu.set(id, t);
    for (const [id, desde] of this.sumiu) {
      if (t - desde < 120000) continue;
      this.sumiu.delete(id);
      const h = this.hist.get(id) || (await this.state.storage.get("j:" + id));
      if (!h || !h.m) continue;
      const chaves = Object.keys(h.m).sort((x, y) => { const [p1, m1] = x.split(":").map(Number), [p2, m2] = y.split(":").map(Number); return p1 - p2 || m1 - m2; });
      const ult = chaves[chaves.length - 1], [, mu] = (ult || "0:0").split(":").map(Number), g = ult && h.m[ult].g;
      if (!(mu >= 85) || !g || lista.some((x) => x.id === id)) continue;
      lista.push({ id, h: h.h, a: h.a, ko: h.ko, gh: g[0], ga: g[1], st: "Fim", em: t, fonte: "5d" });
      mudou = true;
    }
    if (mudou) { this.fins = lista.filter((x) => t - x.em < 12 * 3600e3); await this.state.storage.put("fins", this.fins); }
  }

  async registrar(jogos) {
    const antes = this.vivos || [];
    this.vivos = jogos.map((j) => j.id);
    await this.anotarFins(antes, this.vivos).catch(() => {});
    const parH = (x) => (x && x.home != null && x.away != null ? [Number(x.home) || 0, Number(x.away) || 0] : null);
    for (const j of jogos) {
      const st = j.statistics || {}, at = st.attacks, da = st.dangerous_attacks;
      if (!at && !da && !j.goals) continue;
      const cod = String(j.status_code || "").toLowerCase();
      if (/half|ht|break/.test(cod)) {
        this.ht.add(j.id);
        const hh = this.hist.get(j.id) || (await this.state.storage.get("j:" + j.id));
        if (hh) { this.hist.set(j.id, hh); if (!hh.ht) { hh.ht = 1; await this.state.storage.put("j:" + j.id, hh); } }
        continue;
      }
      const m = parseInt(cod, 10);
      if (!(m >= 1 && m <= 130)) continue;
      let h = this.hist.get(j.id);
      if (!h) {
        h = (await this.state.storage.get("j:" + j.id)) || { id: j.id, h: j.teams.home.name, a: j.teams.away.name, ko: j.kickoff_utc, m: {} };
        this.hist.set(j.id, h);
        const dia = "d:" + String(j.kickoff_utc || new Date().toISOString()).slice(0, 10);
        const ind = (await this.state.storage.get(dia)) || [];
        if (!ind.some((x) => x.id === j.id)) { ind.push({ id: j.id, h: h.h, a: h.a, ko: h.ko }); await this.state.storage.put(dia, ind); }
      }
      // a 5Dollar manda o minuto corrido: "47" pode ser acréscimo do 1º tempo. Só é 2º tempo depois do intervalo
      // (visto aqui ou já guardado), passados os 60' ou se a 5Dollar já fechou o placar do 1º tempo
      const evs = Array.isArray(j.events) ? j.events : [];
      const per = m <= 45 ? 1
        : this.ht.has(j.id) || h.ht || m > 60 || evs.some((e) => e && (e.type === "period_score" || /second|^2/.test(String(e.period || "")))) ? 2 : 1;
      if (per === 2 && !h.ht) { this.ht.add(j.id); h.ht = 1; }
      const chave = per + ":" + m, novo = !h.m[chave];
      // foto acumulada do minuto: ataques, ataques perigosos e os contadores (gols, chutes no gol e para fora,
      // escanteios, cartões) — com ela o site refaz o gráfico e os lances em qualquer computador
      const c = j.cards || {}, cart = (k) => (c.home && c.away ? [Number(c.home[k]) || 0, Number(c.away[k]) || 0] : null);
      const foto = { at: parH(at), da: parH(da), g: parH(j.goals), ch: parH(st.shots_on_target), cf: parH(st.shots_off_target), esc: parH(j.corners), am: cart("yellow"), vm: cart("red") };
      for (const k in foto) if (!foto[k]) delete foto[k]; // sem o número: nem guarda (economiza espaço)
      h.m[chave] = foto;
      if (novo) await this.state.storage.put("j:" + j.id, h);
    }
    if (this.hist.size > 300) this.hist.clear();
  }

  async historico(url) {
    const json = (o) => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" } });
    const dia = url.searchParams.get("dia"), id = url.searchParams.get("id");
    // todos os jogos rolando num pacote só (o painel "Ao vivo" usa); montado no máximo 1 vez por minuto
    if (url.searchParams.has("vivos")) {
      if (!this.vivosTxt || Date.now() - this.vivosEm > 60000) {
        // (depois de um reinício do servidor, quem está no intervalo ainda não voltou para a memória: lê do armazenamento)
        const jogos = [];
        for (const i of this.vivos || []) {
          let h = this.hist.get(i);
          if (!h) { h = await this.state.storage.get("j:" + i); if (h) this.hist.set(i, h); }
          if (h) jogos.push(h);
        }
        this.vivosTxt = JSON.stringify({ ok: 1, em: new Date().toISOString(), jogos });
        this.vivosEm = Date.now();
      }
      return new Response(this.vivosTxt, { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=60" } });
    }
    if (dia && /^\d{4}-\d{2}-\d{2}$/.test(dia)) return json({ ok: 1, jogos: (await this.state.storage.get("d:" + dia)) || [] });
    if (id && /^\d+$/.test(id)) {
      const h = this.hist.get(Number(id)) || (await this.state.storage.get("j:" + id));
      return json(h ? Object.assign({ ok: 1 }, h) : { ok: 0 });
    }
    return json({ ok: 0, erro: "use ?dia=AAAA-MM-DD ou ?id=N" });
  }
}

// ---------- 365Scores em segundo plano: a cada minuto (despertador), uma "foto" dos ataques, passes e xG de cada jogo
// ao vivo das competições do site. Com ela o site desenha o gráfico do 365Scores desde o 1º minuto, mesmo
// abrindo o jogo no meio. A API é pública (sem chave). Um pedido pela lista dos jogos rolando + 1 por jogo (no máximo
// 40 por minuto, contando os que acabaram de sair da lista e são conferidos para guardar o placar final).
//   /h365?id=<nº do jogo no 365Scores>   -> { ok, id, h, a, ko, m: { "1|23'": { at: [c, f], pa: [c, f], xg: [c, f], g, ch, tc, tr, esc, am, vm }, ... } }
//   /h365?vivos=1                         -> { ok, jogos: [ ...os de cima, só os que estão rolando ] }
//   /h365?vivos=1&leve=1                  -> o mesmo, só com ataques, passes e xG (avisos fora do painel)
//   /h365?d=<data ISO>&h=<mandante>&a=<visitante> -> o jogo guardado daquele dia com esses times (jogos encerrados)
const S365 = "https://webws.365scores.com/web/";
const Q365 = "appTypeId=5&langId=31&timezoneName=America/Sao_Paulo&userCountryId=21";
// competições do site no 365Scores (Brasileirão A/B, Copa do Brasil, Inglaterra, Espanha, Itália, Alemanha, França,
// Portugal, Holanda, México, MLS, Argentina, Chile, Colômbia, Champions, Europa, Conference, Libertadores,
// Sul-Americana, Champions da Ásia, Liga das Nações, Arábia, Bélgica, Escócia, Japão, Noruega, Suécia, Dinamarca, Equador,
// Turquia (78), Austrália (151), Grécia (84), Escócia 2ª (62), Serie B (18), LaLiga 2 (12), Ligue 2 (36), Áustria (111),
// Paulista (114), Carioca (418), Mineiro (5057), Gaúcho (5058), Copa do Nordeste (6007))
const COMP365 = new Set([113, 116, 115, 7, 1, 8, 9, 11, 13, 17, 20, 25, 26, 28, 35, 73, 57, 141, 104, 72, 135, 620,
  572, 573, 7685, 102, 389, 623, 7016, 649, 98, 61, 147, 131, 122, 119, 5062, 78, 151, 8268,
  84, 62, 18, 12, 36, 111, 114, 418, 5057, 5058, 6007]);
const MAX365 = 40;          // pedidos de estatística por rodada (o limite de sub-pedidos do Worker grátis é 50)
const GUARDA365 = 3 * 86400e3; // guarda os jogos por 3 dias
const per365 = (txt) => (/1.?t da prorroga/i.test(txt) ? 3 : /2.?t da prorroga/i.test(txt) ? 4 : /segundo/i.test(txt) ? 2 : /primeiro/i.test(txt) ? 1 : 0);
async function json365(caminho) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(S365 + caminho, { signal: ctl.signal, headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (ScanBall)" } });
    clearTimeout(t);
    return r.ok ? await r.json() : null;
  } catch (e) { clearTimeout(t); return null; }
}
export class Coletor365 {
  constructor(state) { this.state = state; this.hist = new Map(); this.vistos = new Map(); this.vivos = []; this.erro = ""; this.em = 0; this.bolsa = new Bolsa(state.storage); this.par = new Map(); this.olhandoEm = 0; this.foco = new Map(); this.peds = []; }
  ritmo() { return Date.now() - this.olhandoEm < 90e3 ? 10e3 : 30e3; }
  // leitura rápida das odds enquanto houver jogo das nossas ligas rolando. Não grava nada: as amostras ficam na memória e
  // vão para o armazenamento junto da foto de cada minuto
  async alarm() {
    if (!this.em) { const v = await this.state.storage.get("vivos"); if (v) { this.vivos = v.ids || []; this.pend = v.pend || []; this.em = v.em || 0; } }
    if (!this.vivos.length || Date.now() - this.em > 3 * 60e3) return; // sem jogo: para (a coleta de cada minuto religa)
    this.lendo = true;
    let ok = false, foco = [];
    try {
      ok = await this.bolsa.rapido().catch(() => false);
      // jogo aberto por alguém: mais 4 leituras só dele até a próxima volta (uma a cada 2,5 s)
      for (let i = 0; i < (ok ? 4 : 0); i++) {
        foco = this.focoAtivo();
        if (!foco.length) break;
        await this.bolsa.lerFoco(foco).catch(() => {});
        if (i < 3) await new Promise((r) => setTimeout(r, 2500));
      }
    } finally { this.lendo = false; }
    await this.state.storage.setAlarm(Date.now() + (!ok ? 60e3 : foco.length ? 2200 : this.ritmo()));
  }
  // jogos com o gráfico de odds aberto nos últimos 30 s (os 4 mais recentes)
  focoAtivo() {
    const agora = Date.now();
    for (const [id, t] of this.foco) if (agora - t > 30e3) this.foco.delete(id);
    return [...this.foco].sort((a, b) => b[1] - a[1]).map(([id]) => this.par.get(id)).filter(Boolean).slice(0, 4);
  }
  // /odds?vivo=1: as odds mais novas de todos os jogos rolando num pedido só, pelo número do 365Scores
  // &j=N: só o jogo N (gráfico aberto), lido em separado a cada 2,5 s; &d=S: só o que mudou depois do segundo S
  async oddsVivo(url) {
    const agora = Date.now(), so = Number(url.searchParams.get("j")) || 0, desde = Number(url.searchParams.get("d")) || 0;
    const dormia = this.ritmo() > 10e3 || (so && !this.focoAtivo().length);
    this.olhandoEm = agora;
    if (so && this.vivos.includes(so)) this.foco.set(so, agora);
    // quantos pedidos no último minuto: com muita gente, o site espera mais entre um e outro (limite diário do plano grátis)
    this.peds = this.peds.filter((t) => agora - t < 60e3); this.peds.push(agora);
    const cada = !so || this.peds.length > 150 ? 10e3 : this.peds.length > 60 ? 6e3 : 4e3;
    if (dormia && this.vivos.length && !this.lendo) await this.state.storage.setAlarm(agora + 50); // chegou alguém: acelera já
    const j = {};
    for (const id of so ? this.vivos.filter((x) => x === so) : this.vivos) {
      const ev = this.par.get(id), l = ev && this.bolsa.am.get(ev);
      if (!l || !l.length) continue;
      const x = this.bolsa.vivoX.get(ev), q = l.filter((y) => agora / 1000 - y[0] < 180 && y[0] > desde - 15);
      j[id] = { q: q.length ? q : l.slice(-1), ...(x ? { t: Math.round(x.em / 1000), x: x.x, c: x.c } : {}) };
    }
    return { ok: 1, em: new Date(agora).toISOString(), cada, j };
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/esc") {
      // escalações resumidas (escalacoes.js): fica neste objeto para não pesar na busca de 8 em 8 s do ao vivo
      if (!this.esc) this.esc = new Escalador();
      const d = await this.esc.rota(url).catch(() => ({}));
      return new Response(JSON.stringify({ ok: 1, jogos: d }), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (url.pathname === "/notas") {
      // posição, trocas e nota de cada jogador pelo 365Scores (jogo365.js)
      if (!this.g365) this.g365 = new Jogos365(this.state.storage);
      const d = await this.g365.notas(url).catch((e) => ({ ok: 0, erro: String(e && e.message || e) }));
      return new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (url.pathname === "/des") {
      // escalação provável e desfalques antes do jogo (jogo365.js)
      if (!this.g365) this.g365 = new Jogos365(this.state.storage);
      const d = await this.g365.desfalques(url).catch((e) => ({ ok: 0, erro: String(e && e.message || e) }));
      return new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (url.pathname === "/g365") {
      // lances de um jogo encerrado (gráfico dos jogos passados sem narração da ESPN) — jogo365.js
      if (!this.g365) this.g365 = new Jogos365(this.state.storage);
      const d = await this.g365.rota(url).catch((e) => ({ ok: 0, erro: String(e && e.message || e) }));
      return new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (url.pathname === "/an") {
      // arquivo da Análise ScanBall (analise.js): guarda as indicações de cada dia para conferir o acerto depois
      if (!this.an) this.an = new Analises(this.state.storage);
      const d = await this.an.rota(req, url).catch((e) => ({ ok: 0, erro: String(e && e.message || e) }));
      return new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (url.pathname === "/ia-uso") {
      // créditos da IA de cada conta (ia.js); só o próprio servidor chama
      if (!this.ia) this.ia = new ContadorIA(this.state.storage);
      return new Response(JSON.stringify(await this.ia.rota(req, url)), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (url.pathname === "/odds") {
      // odds da bolsa (ticklay.js): lista para a página de jogos e o detalhe de um jogo
      const d = await (url.searchParams.has("vivo") ? this.oddsVivo(url) : this.bolsa.rota(url)).catch((e) => ({ ok: 0, erro: String(e && e.message || e) }));
      return new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    if (url.pathname === "/c365") { await this.coletar().catch((e) => { this.erro = String(e && e.message || e); }); return new Response("ok"); }
    const json = (o, seg = 30) => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${seg}` } });
    // o objeto pode ser reiniciado pela Cloudflare entre um minuto e outro: a lista dos jogos rolando fica guardada
    if (!this.em) { const v = await this.state.storage.get("vivos"); if (v) { this.vivos = v.ids || []; this.pend = v.pend || []; this.em = v.em || 0; } }
    if (url.searchParams.has("diag")) return json({ em: new Date(this.em).toISOString(), erro: this.erro, vivos: this.vivos.length, conferindoFim: (this.pend || []).length, naMemoria: this.hist.size }, 0);
    if (url.searchParams.has("fins")) { if (!this.fins) this.fins = (await this.state.storage.get("fins")) || []; return json({ ok: 1, jogos: this.fins }, 0); }
    if (url.searchParams.has("d")) return json(await this.porTimes(url.searchParams.get("d"), url.searchParams.get("h"), url.searchParams.get("a")), 300);
    if (url.searchParams.has("vivos")) {
      const jogos = [];
      if (url.searchParams.has("leve")) { // só o que os avisos usam (ataques, passes e xG de cada minuto): 1/4 do tamanho
        for (const id of this.vivos) {
          const h = await this.pegar(id);
          if (!h) continue;
          const m = {};
          for (const k in h.m) { const { at, pa, xg } = h.m[k]; m[k] = { at, pa, xg }; }
          jogos.push({ id: h.id, h: h.h, a: h.a, ko: h.ko, m });
        }
        return json({ ok: 1, em: new Date(this.em).toISOString(), jogos });
      }
      for (const id of this.vivos) { const h = await this.pegar(id); if (h) jogos.push(h.q ? { ...h, q: undefined } : h); } // sem as amostras rápidas (pesariam)
      return json({ ok: 1, em: new Date(this.em).toISOString(), jogos });
    }
    const id = Number(url.searchParams.get("id"));
    if (!(id > 0)) return json({ ok: 0, erro: "use ?id=N ou ?vivos=1" });
    const h = await this.pegar(id);
    return json(h ? Object.assign({ ok: 1 }, h) : { ok: 0 });
  }
  async pegar(id) {
    if (this.hist.has(id)) return this.hist.get(id);
    const h = await this.state.storage.get("g:" + id);
    if (h) this.hist.set(id, h);
    return h || null;
  }
  async coletar() {
    // odds da bolsa (Ticklay): lista a cada 2 h, 1ª página na última hora antes dos jogos e a cada minuto com jogo rolando
    if (!this.em) { const v = await this.state.storage.get("vivos"); if (v) { this.vivos = v.ids || []; this.pend = v.pend || []; this.em = v.em || 0; } }
    let tkPed = 0;
    try { this.bolsa.nossos = new Set(this.par.values()); tkPed = await this.bolsa.passo((this.vivos || []).length > 0); } catch (e) { tkPed = 1; }
    // só os jogos rolando (lista completa, sem o teto de 100 jogos da "games/current", que nos dias cheios
    // deixava jogos ao vivo das nossas ligas de fora)
    const lista = await json365(`games/allscores/?${Q365}&sports=1&onlyLiveGames=true`);
    if (!lista || !Array.isArray(lista.games)) { this.erro = "365Scores não respondeu a lista"; return; }
    if (!this.em) { const v = await this.state.storage.get("vivos"); if (v) { this.vivos = v.ids || []; this.pend = v.pend || []; this.em = v.em || 0; } }
    const vivos = lista.games.filter((g) => g.statusGroup === 3 && COMP365.has(g.competitionId));
    const agoraIds = new Set(vivos.map((g) => g.id));
    // quem estava rolando e saiu da lista: pergunta o resultado dele (até 3 tentativas, 8 jogos por minuto)
    const pend = (this.pend || []).filter((x) => !agoraIds.has(x.id));
    for (const id of this.vivos || []) if (!agoraIds.has(id) && !pend.some((x) => x.id === id)) pend.push({ id, n: 0 });
    this.vivos = vivos.map((g) => g.id);
    // encerrados (Fim, Adiado, Cancelado): guardados por 12 h; o site fecha o placar de quem abriu depois do fim
    if (!this.fins) this.fins = (await this.state.storage.get("fins")) || [];
    let finsMudou = false;
    const conferir = pend.slice(0, 8);
    await Promise.all(conferir.map(async (x) => {
      x.n++;
      const r = await json365(`game/stats/?${Q365}&games=${x.id}`);
      const g = r && (r.games || [])[0];
      if (!g) return;
      if (g.statusGroup === 3) { x.n = 9; return; } // voltou a rolar: a lista do próximo minuto cuida
      if (g.statusGroup !== 4) return;
      x.n = 9;
      if (this.fins.some((f) => f.id === g.id)) return;
      const hc = g.homeCompetitor || {}, ac = g.awayCompetitor || {};
      this.fins.push({ id: g.id, h: hc.name, a: ac.name, ko: g.startTime, gh: hc.score, ga: ac.score, st: g.statusText || "", em: Date.now(), fonte: "365" });
      finsMudou = true;
    }));
    this.pend = pend.filter((x) => x.n < 3);
    if (finsMudou || this.fins.some((x) => Date.now() - x.em > 12 * 3600e3)) {
      this.fins = this.fins.filter((x) => Date.now() - x.em < 12 * 3600e3);
      await this.state.storage.put("fins", this.fins);
    }
    // quem foi lido há mais tempo vai primeiro (com mais de 40 jogos rolando, cada um é lido a cada 1–2 min)
    const fila = vivos.filter((g) => per365(g.statusText)).sort((x, y) => (this.vistos.get(x.id) || 0) - (this.vistos.get(y.id) || 0)).slice(0, Math.max(0, MAX365 - conferir.length - tkPed));
    await Promise.all(fila.map((g) => this.lerJogo(g).catch(() => {})));
    this.em = Date.now(); this.erro = "";
    await this.state.storage.put("vivos", { ids: this.vivos, pend: this.pend, em: this.em });
    for (const id of this.par.keys()) if (!agoraIds.has(id)) this.par.delete(id);
    if (this.vivos.length && (await this.state.storage.getAlarm()) == null) await this.state.storage.setAlarm(Date.now() + this.ritmo());
    // faxina 1 vez por hora: jogos com mais de 3 dias saem do armazenamento
    if (Date.now() - (this.faxinaEm || 0) > 3600e3) {
      this.faxinaEm = Date.now();
      const ind = (await this.state.storage.get("indice")) || [];
      const fica = ind.filter(([, ko]) => Date.now() - ko < GUARDA365), sai = ind.filter(([, ko]) => Date.now() - ko >= GUARDA365);
      for (const [id] of sai) { await this.state.storage.delete("g:" + id); this.hist.delete(id); }
      if (sai.length) await this.state.storage.put("indice", fica);
    }
    if (this.hist.size > 200) for (const id of [...this.hist.keys()]) if (!this.vivos.includes(id)) this.hist.delete(id);
  }
  // jogo encerrado: acha pelo dia e pelos nomes dos times (o site não sabe o número do jogo no 365Scores)
  async porTimes(d, nh, na) {
    const quando = Date.parse(d);
    if (!quando || !nh || !na) return { ok: 0, erro: "use ?d=AAAA-MM-DD&h=mandante&a=visitante" };
    const tok = (x) => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !["club", "clube", "esporte", "sport", "futebol", "football", "the", "fc", "cf", "sc", "ac", "afc"].includes(w));
    const bate = (a, b) => { const A = tok(a), B = tok(b); return A.filter((x) => B.some((y) => x === y || (x.length >= 6 && y.length >= 6 && x.slice(0, 6) === y.slice(0, 6)))).length; };
    const ind = (await this.state.storage.get("indice")) || [];
    let melhor = null, nota = 0;
    for (const [id, ko] of ind) {
      if (Math.abs(ko - quando) > 3 * 3600e3) continue;
      const h = await this.pegar(id);
      if (!h) continue;
      const sh = bate(nh, h.h), sa = bate(na, h.a);
      if (sh && sa && sh + sa > nota) { melhor = h; nota = sh + sa; }
    }
    return melhor ? Object.assign({ ok: 1 }, melhor) : { ok: 0 };
  }
  async lerJogo(g0) {
    const r = await json365(`game/stats/?${Q365}&games=${g0.id}`);
    this.vistos.set(g0.id, Date.now());
    if (!r || !Array.isArray(r.statistics)) return;
    const g = (r.games || [])[0] || g0, casa = (g.homeCompetitor || {}).id;
    const per = per365(g.statusText || g0.statusText), disp = String(g.gameTimeDisplay || g0.gameTimeDisplay || "");
    if (!per || !/\d/.test(disp)) return;
    // at/pa/xg: gráfico; g/ch/tc/tr/esc/am/vm: os lances (gols, chutes no gol, total de chutes, trave, escanteios e
    // cartões), para quem abrir no meio um jogo sem a 5Dollar ver também os lances de antes
    const tot = { at: [null, null], pa: [null, null], xg: [null, null], ch: [null, null], tc: [null, null], tr: [null, null], esc: [null, null], am: [null, null], vm: [null, null] };
    const LANCE = { "Chutes no gol": "ch", "Total de chutes": "tc", "Trave": "tr", "Escanteios": "esc", "Cartões amarelos": "am", "Cartões vermelhos": "vm" };
    for (const x of r.statistics) {
      const k = x.name === "Ataque" ? "at" : x.name === "Total de passes" ? "pa" : x.name === "Gols esperados (xG)" ? "xg" : LANCE[x.name] || null;
      if (!k) continue;
      // xG tem casas decimais ("0.43"); ataques e passes são inteiros
      const v = k === "xg" ? Number(String(x.value).replace(",", ".").replace(/[^\d.]/g, "")) : Number(String(x.value).replace(/[^\d]/g, ""));
      if (String(x.value).trim() !== "" && !isNaN(v)) tot[k][x.competitorId === casa ? 0 : 1] = v;
    }
    const foto = {}, seg = Math.round(Date.now() / 1000);
    for (const k in tot) if (tot[k][0] != null && tot[k][1] != null) foto[k] = tot[k];
    const gol = (c) => { const v = Number((c || {}).score); return isNaN(v) || v < 0 ? null : v; };
    const gh = gol(g.homeCompetitor), ga = gol(g.awayCompetitor);
    if (gh != null && ga != null) foto.g = [gh, ga];
    if (!foto.at && !foto.pa && !foto.xg) return;
    // odd da bolsa neste minuto: [casa, empate, fora] a favor (Ticklay)
    const od = this.bolsa.oddVivo(Date.parse(g0.startTime) || 0, (g0.homeCompetitor || {}).name, (g0.awayCompetitor || {}).name);
    if (od) { this.par.set(g0.id, od.id); foto.od = od.o; if (od.c) foto.oc = od.c; } // oc: a última odd correspondida de cada um
    // over de cada linha (0,5 a 6,5) e lay do 1x0/0x1 neste minuto
    const ox = this.bolsa.oddVivoX(Date.parse(g0.startTime) || 0, (g0.homeCompetitor || {}).name, (g0.awayCompetitor || {}).name);
    if (ox) { foto.ox = ox.x; if (ox.c) foto.oxc = ox.c; }
    let h = await this.pegar(g0.id);
    if (!h) {
      h = { id: g0.id, h: (g0.homeCompetitor || {}).name, a: (g0.awayCompetitor || {}).name, ko: g0.startTime, comp: g0.competitionId, m: {} };
      this.hist.set(g0.id, h);
      const ind = (await this.state.storage.get("indice")) || [];
      if (!ind.some(([i]) => i === g0.id)) { ind.push([g0.id, Date.parse(g0.startTime) || Date.now()]); await this.state.storage.put("indice", ind); }
    }
    const chave = per + "|" + disp.replace(/\s+/g, "");
    const ant = h.m[chave];
    foto.t = (ant && ant.t) || seg; // a hora da foto: o site encaixa as amostras rápidas das odds entre um minuto e outro
    // amostras rápidas das odds (a cada 10 a 30 s): [segundos, casa, empate, fora, e as três correspondidas]
    const novas = od ? (this.bolsa.am.get(od.id) || []).filter((x) => !h.q || !h.q.length || x[0] > h.q[h.q.length - 1][0]) : [];
    if (novas.length) { h.q = (h.q || []).concat(novas).slice(-2500); }
    else if (ant && JSON.stringify(ant) === JSON.stringify(foto)) return;
    h.m[chave] = foto;
    h.st = g.statusText || ""; h.em = Date.now();
    await this.state.storage.put("g:" + g0.id, h);
  }
}

// ---------- TESTE: odds de placar exato do Ticklay (bolsa). Só confere se o servidor consegue buscar a lista; não muda nada no site.
//   /tick?teste=1  -> { ok, status, ms, total, jogos: [ "Time A v Time B · início · 1-0 a favor x contra · 0-1 ... · 0-0 ..." ] }
// Guarda a resposta por 30 s (todo mundo que abrir usa o mesmo pedido).
const TICK = "https://exchange-api.ticklay.com/api/events?offset=0&perPage=100&sortBy=start&sortDirection=asc&sportIds=1&marketTypes=CORRECT_SCORE&marketsLimit=1&priceDepth=1";
let tickMemo = null;
async function tickTeste() {
  if (tickMemo && Date.now() - tickMemo.em < 30000) return tickMemo.r;
  const t0 = Date.now(), r = { ok: 0 };
  try {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 8000);
    const resp = await fetch(TICK, { signal: ctl.signal, headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (ScanBall teste)", Referer: "https://ticklay.com/", Origin: "https://ticklay.com" } });
    clearTimeout(to);
    r.status = resp.status; r.ms = Date.now() - t0;
    const txt = await resp.text();
    let j = null;
    try { j = JSON.parse(txt); } catch (e) { r.inicio = txt.slice(0, 300); } // bloqueio da Cloudflare vem em HTML
    if (j && Array.isArray(j.events)) {
      const preco = (o) => Object.values(o || {}).map((p) => p.decimalOdds).join("/") || "-";
      r.ok = 1; r.total = j.total; r.vieram = j.events.length;
      r.jogos = j.events.slice(0, 12).map((e) => {
        const m = Object.values(e.markets || {}).find((x) => x.marketType === "CORRECT_SCORE");
        const pl = m ? Object.values(m.runners || {}).filter((x) => /^(1 - 0|0 - 1|0 - 0)$/.test(x.name)).map((x) => `${x.name.replace(/ /g, "")} ${preco(x.backPrices)} x ${preco(x.layPrices)}`).join(" · ") : "sem placar exato";
        const liga = (e.metaTags || []).map((t) => t.name).filter(Boolean).slice(0, 2).join(" / ");
        return `${e.name} · ${e.start} · ${liga} · ${pl}`;
      });
    }
  } catch (e) { r.erro = String((e && e.message) || e); r.ms = Date.now() - t0; }
  tickMemo = { em: Date.now(), r };
  return r;
}

export default {
  async fetch(req, env) {
    const h = cors(req);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    const url = new URL(req.url);
    if (url.pathname === "/tick") return new Response(JSON.stringify(await tickTeste(), null, 1), { headers: { "Content-Type": "application/json; charset=utf-8", ...h } });
    if (url.pathname.startsWith("/push/")) {
      const obj = env.AOVIVO.get(env.AOVIVO.idFromName("unico"));
      const r = await obj.fetch(new Request("https://interno" + url.pathname + url.search, { method: req.method, body: req.method === "POST" ? await req.text() : undefined }));
      return new Response(r.body, { status: r.status, headers: { ...Object.fromEntries(r.headers), ...h } });
    }
    if (url.pathname === "/ao-vivo" || url.pathname === "/historico") {
      const obj = env.AOVIVO.get(env.AOVIVO.idFromName("unico"));
      const r = await obj.fetch("https://interno" + url.pathname + url.search);
      // X-Agora: a hora do servidor, para o site calcular quando sai o próximo dado (sem depender do relógio do aparelho)
      return new Response(r.body, { status: r.status, headers: { ...Object.fromEntries(r.headers), ...h, "X-Agora": String(Date.now()) } });
    }
    if (url.pathname === "/fins") {
      const [a, b] = await Promise.all([
        env.AOVIVO.get(env.AOVIVO.idFromName("unico")).fetch("https://interno/fins").then((r) => r.json()).catch(() => []),
        env.C365.get(env.C365.idFromName("unico")).fetch("https://interno/h365?fins=1").then((r) => r.json()).catch(() => ({})),
      ]);
      const jogos = (Array.isArray(b.jogos) ? b.jogos : []).concat(Array.isArray(a) ? a : []);
      return new Response(JSON.stringify({ ok: 1, jogos }), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30", ...h } });
    }
    if (url.pathname === "/esc") {
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const r = await obj.fetch("https://interno/esc" + url.search);
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=20", ...h } });
    }
    if (url.pathname === "/odds") {
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const r = await obj.fetch("https://interno/odds" + url.search);
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": url.searchParams.has("vivo") ? "no-store" : `public, max-age=${url.searchParams.has("lista") ? 120 : 20}`, ...h } });
    }
    if (url.pathname === "/notas") {
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const r = await obj.fetch("https://interno/notas" + url.search);
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30", ...h } });
    }
    if (url.pathname === "/des") {
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const r = await obj.fetch("https://interno/des" + url.search);
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120", ...h } });
    }
    if (url.pathname === "/g365") {
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const r = await obj.fetch("https://interno/g365" + url.search);
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=3600", ...h } });
    }
    if (url.pathname === "/an") {
      if (req.method === "POST" && !ORIGENS.includes(req.headers.get("Origin") || "")) return new Response('{"ok":0}', { status: 403, headers: h });
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const r = await obj.fetch(new Request("https://interno/an" + url.search, { method: req.method, body: req.method === "POST" ? await req.text() : undefined }));
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": req.method === "POST" ? "no-store" : "public, max-age=60", ...h } });
    }
    if (url.pathname === "/ia") {
      if (req.method === "POST" && !ORIGENS.includes(req.headers.get("Origin") || "")) return new Response('{"ok":0}', { status: 403, headers: h });
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const contar = async (m, cota = "", n = 0) => (await (await obj.fetch(new Request(`https://interno/ia-uso?m=${encodeURIComponent(m)}&cota=${cota}&n=${n}`, { method: n ? "POST" : "GET" }))).json()).uso;
      const d = await rotaIA(req, env, contar).catch(() => ({ ok: 0, erro: "O servidor da IA falhou. Tente de novo. Nenhum crédito seu foi descontado." }));
      return new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...h } });
    }
    if (url.pathname === "/h365") {
      const obj = env.C365.get(env.C365.idFromName("unico"));
      const r = await obj.fetch("https://interno/h365" + url.search);
      return new Response(r.body, { status: r.status, headers: { ...Object.fromEntries(r.headers), ...h } });
    }
    return new Response("ScanBall · servidor do ao vivo. Use /ao-vivo, /historico, /h365 ou /fins.", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", ...h } });
  },
  // despertador (a cada minuto, mesmo sem ninguém no site): mantém o minuto a minuto de todos os jogos salvo
  // do começo ao fim. Com visitantes, a busca de 8 em 8 s já está em dia e o despertador não gasta nada a mais.
  async scheduled(evento, env, ctx) {
    const obj = env.AOVIVO.get(env.AOVIVO.idFromName("unico"));
    ctx.waitUntil(obj.fetch("https://interno/ao-vivo?despertador=1").then((r) => r.text()).catch(() => {}));
    // 365Scores: a foto do minuto de cada jogo das competições do site (gráfico do 365Scores desde o começo)
    const c365 = env.C365.get(env.C365.idFromName("unico"));
    ctx.waitUntil(c365.fetch("https://interno/c365").then((r) => r.text()).catch(() => {}));
  },
};
