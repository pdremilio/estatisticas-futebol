/* ScanBall · notificações com o site fechado (Web Push)
 *
 * Quem liga as notificações no site manda para cá a "inscrição" do aparelho (endereço do serviço de push do Google,
 * Mozilla ou Apple + chaves), os eventos que quer receber e os jogos que segue (os favoritos: jogo, time ou liga).
 * Enquanto algum jogo seguido está rolando, o servidor busca a 5Dollar de 8 em 8 s (como se houvesse alguém com o
 * site aberto) e o 365Scores de 10 em 10 s; cada mudança (início, gol, chute, escanteio, cartão, intervalo, 2º tempo,
 * fim) vira uma notificação para quem segue aquele jogo. Quem está com o site aberto na tela não recebe pelo push:
 * lá dentro já aparecem os avisos do próprio site.
 *
 * Tudo com WebCrypto (sem bibliotecas): RFC 8291 (mensagem criptografada, aes128gcm) e RFC 8292 (VAPID). O par de
 * chaves VAPID é criado pelo próprio servidor na primeira vez e fica guardado nele (nada para configurar).
 *
 *   GET  /push/chave                        -> { ok, chave }  (chave pública VAPID, para o navegador se inscrever)
 *   POST /push/inscrever {sub, ev, jogos}   -> { ok, id }     (cria ou atualiza; o site manda de novo quando os favoritos mudam)
 *   POST /push/sair {id}                    -> { ok }
 *   POST /push/aqui {id, sai}               -> { ok }         (site aberto na tela: não manda push para este aparelho por 45 s)
 *   POST /push/teste {id}                   -> { ok, status } (manda uma notificação de teste na hora)
 *   GET  /push/diag                         -> situação (inscritos, jogos seguidos, pareamentos, últimos envios)
 *
 * Avisos de fechamento (Análise ScanBall): cada jogo seguido pode vir com "tr" ([{m, fl, pl}]: método, lado do favorito
 * e placar do lay). O servidor guarda o minuto dos gols que vê e avisa a entrada e a hora de fechar a posição de cada
 * método (a mesma regra do site, em passosFecho). Esses avisos não dependem dos eventos escolhidos.
 */
const te = new TextEncoder();
export const b64u = {
  enc: (buf) => { let s = ""; const b = new Uint8Array(buf); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); },
  dec: (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0)),
};
const junta = (...partes) => { const n = partes.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n); let i = 0; for (const p of partes) { out.set(p, i); i += p.length; } return out; };
async function hmac(chave, dados) {
  const k = await crypto.subtle.importKey("raw", chave, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, dados));
}
async function privada(d, pub, uso) {
  const jwk = { kty: "EC", crv: "P-256", d: b64u.enc(d), x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), ext: true };
  return crypto.subtle.importKey("jwk", jwk, uso === "ecdh" ? { name: "ECDH", namedCurve: "P-256" } : { name: "ECDSA", namedCurve: "P-256" }, false, uso === "ecdh" ? ["deriveBits"] : ["sign"]);
}
// RFC 8291: criptografa a mensagem para o aparelho (p256dh e auth vêm do navegador). "teste": chaves e salt fixos
export async function criptografar(texto, p256dh, auth, teste = null) {
  const uaPub = b64u.dec(p256dh), segredo = b64u.dec(auth);
  let asPriv, asPub;
  if (teste) { asPub = b64u.dec(teste.asPub); asPriv = await privada(b64u.dec(teste.asPriv), asPub, "ecdh"); }
  else {
    const par = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    asPriv = par.privateKey; asPub = new Uint8Array(await crypto.subtle.exportKey("raw", par.publicKey));
  }
  const salt = teste ? b64u.dec(teste.salt) : crypto.getRandomValues(new Uint8Array(16));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPriv, 256));
  const ikm = await hmac(await hmac(segredo, ecdh), junta(te.encode("WebPush: info\0"), uaPub, asPub, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, junta(te.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, junta(te.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cifra = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, junta(te.encode(texto), new Uint8Array([2]))));
  return junta(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPub.length]), asPub, cifra);
}
// RFC 8292: assinatura de quem envia (o serviço de push confere com a chave pública que o navegador recebeu)
export async function vapid(endpoint, chavePub, chavePriv, contato) {
  const cab = b64u.enc(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const corpo = b64u.enc(te.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contato })));
  const k = await privada(b64u.dec(chavePriv), b64u.dec(chavePub), "ecdsa");
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, te.encode(cab + "." + corpo));
  return `vapid t=${cab}.${corpo}.${b64u.enc(sig)}, k=${chavePub}`;
}
export async function novasChaves() {
  const par = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", par.privateKey);
  return { pub: b64u.enc(await crypto.subtle.exportKey("raw", par.publicKey)), priv: jwk.d };
}

// ---------- reconhecer o jogo do site na 5Dollar / no 365Scores (mesma régua do site: nomes dos times + horário)
const GENERICOS = new Set(["fc", "afc", "cf", "sc", "ec", "ac", "as", "ss", "club", "clube", "de", "da", "do", "del", "futebol", "football", "calcio", "cd", "ud", "fk", "sv", "sad", "the", "and", "esporte", "al", "el", "la", "los", "saudi", "fsc", "sfc"]);
const tokens = (nome) => new Set(String(nome || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !GENERICOS.has(t)));
function distancia(a, b) {
  let ant = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(ant[j] + 1, cur[j - 1] + 1, ant[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    ant = cur;
  }
  return ant[b.length];
}
const tokIgual = (x, y) => x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y) || y.startsWith(x)))
  || (Math.min(x.length, y.length) >= 5 && 1 - distancia(x, y) / Math.max(x.length, y.length) >= 0.7);
function parecido(a, b) {
  if (!a.size || !b.size) return 0;
  let hits = 0;
  for (const x of a) for (const y of b) if (tokIgual(x, y)) { hits++; break; }
  return (hits / Math.min(a.size, b.size) + Math.min(1, hits / Math.max(a.size, b.size))) / 2;
}
// melhor jogo da lista para o jogo do site j ({ko, h, a}); null se nenhum serve
export function parear(j, lista, ko, casa, fora) {
  const th = tokens(j.h), ta = tokens(j.a), quando = Date.parse(j.ko);
  let melhor = null, nota = 0;
  for (const g of lista) {
    const dif = Math.abs(Date.parse(ko(g)) - quando);
    if (!(dif <= 3 * 3600e3)) continue;
    const sh = parecido(th, tokens(casa(g))), sa = parecido(ta, tokens(fora(g)));
    if (sh < 0.5 || sa < 0.5) continue;
    const n = sh + sa - dif / 86400e3;
    if (n > nota) { melhor = g; nota = n; }
  }
  return melhor;
}

// ---------- situação do jogo
function estado5d(cod) {
  const s = String(cod == null ? "" : cod).trim(), low = s.toLowerCase(), m = parseInt(s, 10);
  if (m >= 1 && m <= 130) return { m };
  if (/(^|[^a-z])(ht|half|break|interval)/.test(low)) return { ht: true };
  if (/(^|[^a-z])(ft|full|aet|pen|finish|ended|end)/.test(low)) return { fim: true };
  return null;
}
const n2 = (x) => (x && x.home != null && x.away != null ? [Number(x.home) || 0, Number(x.away) || 0] : null);
// foto de um jogo da 5Dollar: fase (1, ht, 2, fim), minuto, placar e contadores
function foto5d(g, ant) {
  const e = estado5d(g.status_code), st = g.statistics || {}, ca = g.cards || {};
  const cartao = (k) => (ca.home && ca.away ? [Number(ca.home[k]) || 0, Number(ca.away[k]) || 0] : null);
  let f = ant ? ant.f : "?", m = ant ? ant.m : 0;
  if (e && e.fim) f = "fim";
  else if (e && e.ht) f = "ht";
  else if (e && e.m) {
    m = e.m;
    const doisTempos = (g.events || []).some((x) => x && (x.type === "period_score" || /second|^2/.test(String(x.period || ""))));
    f = (ant && (ant.f === "ht" || ant.f === "2")) || e.m > 60 || (e.m > 45 && doisTempos) ? "2" : "1";
  }
  return { f, m, g: n2(g.goals), esc: n2(g.corners), am: cartao("yellow"), vm: cartao("red"), cg: n2(st.shots_on_target), cf: n2(st.shots_off_target) };
}
// foto de um jogo do 365Scores (lista dos jogos rolando): fase, minuto e placar (+ vermelhos, se vierem)
function foto365(g, ant) {
  const txt = String(g.statusText || ""), m = parseInt(String(g.gameTimeDisplay || ""), 10);
  let f = ant ? ant.f : "?";
  if (/interv/i.test(txt)) f = "ht";
  else if (/fim|encerr|final/i.test(txt) || g.statusGroup === 4) f = "fim";
  else if (/segundo|2.?t/i.test(txt)) f = "2";
  else if (/primeiro|1.?t/i.test(txt)) f = "1";
  const sc = (c) => Number((c || {}).score);
  const gh = sc(g.homeCompetitor), ga = sc(g.awayCompetitor);
  const rc = (c) => Number((c || {}).redCards);
  const vh = rc(g.homeCompetitor), va = rc(g.awayCompetitor);
  return { f, m: m > 0 ? m : ant ? ant.m : 0, g: gh >= 0 && ga >= 0 ? [gh, ga] : null, vm: vh >= 0 && va >= 0 ? [vh, va] : null };
}
const minutoTxt = (f) => (!f.m ? "" : f.f === "1" && f.m > 45 ? `45+${f.m - 45}'` : f.f === "2" && f.m > 90 ? `90+${f.m - 90}'` : f.m + "'");

// o que mudou de uma foto para a outra -> eventos ({t: tipo, l: "h"/"a"/"", n: quantos})
const CONTADORES = [["g", "gol"], ["cg", "chute_gol"], ["cf", "chute_fora"], ["esc", "escanteio"], ["am", "amarelo"], ["vm", "vermelho"]];
export function mudancas(ant, nova) {
  const out = [];
  if (!ant) {
    // primeira vez que o servidor vê o jogo: só avisa o início se for mesmo o começo (senão é só ponto de partida)
    if (nova.f === "1" && nova.m <= 3) out.push({ t: "inicio", l: "" });
    return out;
  }
  if (ant.f !== nova.f) {
    if (nova.f === "1" && ant.f === "?") out.push({ t: "inicio", l: "" });
    if (nova.f === "ht" && ant.f === "1") out.push({ t: "intervalo", l: "" });
    if (nova.f === "2" && ant.f === "ht") out.push({ t: "segundo_tempo", l: "" });
    if (nova.f === "fim") out.push({ t: "fim", l: "" });
  }
  // o gol também conta como chute no gol: não manda os dois. O contador de chutes pode subir na mesma leitura, até uns
  // segundos depois (dv: gols esperando o chute deles) ou um pouco antes (cgT: hora do último chute avisado)
  const agora = nova.visto || Date.now(), dv = (ant.dv || [0, 0]).slice(), dvT = (ant.dvT || [0, 0]).slice(), cgT = (ant.cgT || [0, 0]).slice(), chutes = [0, 0];
  for (const i of [0, 1]) {
    if (dv[i] && agora - dvT[i] > 90e3) dv[i] = 0;
    let gols = ant.g && nova.g ? nova.g[i] - ant.g[i] : 0, d = ant.cg && nova.cg ? nova.cg[i] - ant.cg[i] : 0;
    if (gols < 0) dv[i] = 0;
    if (gols > 0 && gols <= 5) {
      if (!(d > 0) && cgT[i] && agora - cgT[i] < 60e3) { gols--; cgT[i] = 0; }
      if (gols > 0) { dv[i] += gols; dvT[i] = agora; }
    }
    const paga = Math.min(dv[i], Math.max(0, d));
    dv[i] -= paga; d -= paga;
    if (d > 0 && d <= 5) { chutes[i] = d; cgT[i] = agora; }
  }
  nova.dv = dv; nova.dvT = dvT; nova.cgT = cgT;
  for (const [k, t] of CONTADORES) {
    const a = ant[k], b = nova[k];
    if (!a || !b) continue;
    for (const [l, i] of [["h", 0], ["a", 1]]) {
      const d = k === "cg" ? chutes[i] : b[i] - a[i];
      if (d > 0 && d <= 5) out.push({ t, l, n: d });
      else if (d < 0 && k === "g") out.push({ t: "gol_anulado", l, n: -d });
    }
  }
  return out;
}
// texto da notificação (com os nomes como aparecem no site)
export function mensagem(ev, j, f) {
  const time = ev.l === "h" ? j.hn : ev.l === "a" ? j.an : "", min = minutoTxt(f);
  const placar = f.g ? `${j.hn} ${f.g[0]} x ${f.g[1]} ${j.an}` : `${j.hn} x ${j.an}`;
  const mais = (n, um, varios) => (n > 1 ? `${n} ${varios}` : um);
  const conta = (k, rot) => (f[k] ? ` · ${rot} ${f[k][0]} x ${f[k][1]}` : "");
  const M = {
    inicio: ["▶️ Começou!", placar],
    gol: [`⚽ GOL do ${time}!`, `${placar}${min ? " · " + min : ""}`],
    gol_anulado: [`❌ Gol anulado do ${time}`, `${placar}${min ? " · " + min : ""}`],
    chute_gol: [`🎯 ${mais(ev.n, "Chute no gol", "chutes no gol")} do ${time}`, `${placar}${min ? " · " + min : ""}${conta("cg", "chutes no gol")}`],
    chute_fora: [`↗️ ${mais(ev.n, "Chute para fora", "chutes para fora")} do ${time}`, `${placar}${min ? " · " + min : ""}${conta("cf", "para fora")}`],
    escanteio: [`🚩 ${mais(ev.n, "Escanteio", "escanteios")} para o ${time}`, `${placar}${min ? " · " + min : ""}${conta("esc", "escanteios")}`],
    amarelo: [`🟨 ${mais(ev.n, "Cartão amarelo", "cartões amarelos")} para o ${time}`, `${placar}${min ? " · " + min : ""}`],
    vermelho: [`🟥 ${mais(ev.n, "Cartão vermelho", "cartões vermelhos")} para o ${time}`, `${placar}${min ? " · " + min : ""}`],
    intervalo: ["⏸️ Intervalo", placar],
    segundo_tempo: ["▶️ Começou o 2º tempo", placar],
    fim: ["🏁 Fim de jogo", placar],
  }[ev.t];
  // gol, vermelho e fim: cada um fica na tela; os outros do mesmo jogo substituem o anterior (não enchem a gaveta)
  const fica = ["gol", "gol_anulado", "vermelho", "fim", "inicio"].includes(ev.t);
  return { titulo: M[0], corpo: M[1], url: j.url, tag: fica ? undefined : "sb:" + j.k + ":" + ev.t };
}
export const EVENTOS_PADRAO = { inicio: 1, gol: 1, chute_gol: 0, chute_fora: 0, escanteio: 0, amarelo: 0, vermelho: 1, intervalo: 1, segundo_tempo: 1, fim: 1 };
const TIPO_DO_EV = (t) => (t === "gol_anulado" ? "gol" : t);

// ---------- avisos de fechamento (mesma regra no site e no servidor das notificações)
// e = { f: "1" | "ht" | "2" | "fim", m: minuto do relógio, gl: [[minuto, "h"|"a"], ...] (gols em ordem; 1º tempo até 45) }
// Devolve os passos que já aconteceram: [chave, título, detalhe]. Quem chama manda só os que ainda não mandou.
const FECHO_JAN = { b1Ent: 5, b1Fim: 30, f2Fim: 80, layTol: 10, laySai: 65, ovIni: 75 };
const FECHO_NOME = { back1: "Back favorito", fav2: "Favorito no 2º tempo", lay10: "Lay", over: "Gol no final" };
export function passosFecho(met, fl, pl, e, nf, lim) {
  const J = FECHO_JAN, out = [], gl = e.gl || [], g0 = gl[0], meu = (g) => g[1] === fl, mm = (g) => g[0] + "'";
  // minuto corrido para as saídas por tempo (no intervalo fica nos 45; no fim não dispara saída por tempo atrasada)
  const m = e.f === "1" ? Math.min(e.m || 0, 45) : e.f === "ht" ? 45 : e.f === "2" ? Math.max(e.m || 0, 46) : -1;
  const nome = met === "lay10" ? `Lay ${pl}` : FECHO_NOME[met] || met;
  const P = (k, ic, acao, det) => out.push([k, `${ic} ${nome}: ${acao}`, det]);
  if (met === "back1") {
    if (g0 && g0[0] <= J.b1Ent) P("sem", "➖", "sem entrada", `gol aos ${mm(g0)}, antes da entrada (${J.b1Ent}')`);
    else {
      if (m >= J.b1Ent || (g0 && g0[0] > J.b1Ent)) P("ent", "⭐", "janela aberta", `0x0 aos ${J.b1Ent}': a janela vai até os ${J.b1Fim}'`);
      if (g0 && g0[0] <= J.b1Fim) {
        if (meu(g0)) P("ok", "✅", "feche no green", `gol do ${nf} aos ${mm(g0)}`);
        else P("stop", "❌", "feche a posição", `a zebra marcou aos ${mm(g0)}`);
      } else if (m >= J.b1Fim) P("tempo", "⏱️", "fim da janela principal", `0x0 aos ${J.b1Fim}': o ritmo costuma cair agora. Se o ${nf} voltar a pressionar, dá para entrar de novo até o intervalo`);
    }
  } else if (met === "fav2") {
    if (e.f === "1") return out;
    const ht = gl.filter((g) => g[0] <= 45), a = ht.filter(meu).length, b = ht.length - a;
    const int = fl === "h" ? `${a}x${b}` : `${b}x${a}`;
    if (a > b) P("sem", "➖", "sem entrada", `o ${nf} já ganha no intervalo (${int})`);
    else {
      P("ent", "📈", "entrada no 2º tempo", `${int} no intervalo, ${nf} sem ganhar: janela até os ${J.f2Fim}'`);
      const g2 = gl.find((g) => g[0] > 45 && g[0] <= J.f2Fim);
      if (g2) {
        if (meu(g2)) P("ok", "✅", "feche no green", `gol do ${nf} aos ${mm(g2)}`);
        else P("stop", "❌", "feche a posição", `a zebra marcou aos ${mm(g2)}`);
      } else if (m >= J.f2Fim) P("tempo", "⏱️", "hora de sair", `sem gol até os ${J.f2Fim}': saída por tempo`);
    }
  } else if (met === "lay10") {
    // fecho pelo red máximo de 2 greens: "lim" é o minuto em que isso acontece com o placar parado no 1x0
    const L = lim > 0 ? lim : 55;
    if (g0 && g0[0] <= L) {
      if (!meu(g0)) P("ok", "✅", "pode fechar no green", `a zebra marcou aos ${mm(g0)}: o ${pl} morreu`);
      else {
        P("corr", "⚠️", "favorito abriu o placar", `${pl} aos ${mm(g0)}: segure no máximo até os ${L}' esperando o 2º gol (depois disso o red passa de 2 greens)`);
        const g1 = gl[1];
        if (g1 && g1[0] <= L) P("ok2", "✅", "feche no green", `2º gol aos ${mm(g1)}`);
        else if (m >= L) P("stop", "❌", "feche a posição", `${L}' no ${pl}: o red chegou a 2 greens`);
      }
    } else if (g0 && meu(g0)) P("stop", "❌", "feche já", `${pl} aos ${mm(g0)}, depois do ponto sem volta (${L}'): o red já passou de 2 greens`);
    else if (g0) P("ok", "✅", "pode fechar no green", `a zebra marcou aos ${mm(g0)}: o ${pl} morreu`);
    else if (m >= L) P("tempo", "⏱️", "ponto sem volta", `0x0 aos ${L}': fechar agora custa menos de 2 greens; daqui para frente, um gol do favorito passa do limite`);
  } else if (met === "over") {
    // com a condicional (fl = o time bem): só vale se ele estiver ganhando de 1 aos 75'
    const gf = gl.find((g) => g[0] > J.ovIni), ate = gl.filter((g) => g[0] <= J.ovIni), bem = ate.filter(meu).length, des = ate.length - bem;
    const cond = fl === "h" || fl === "a", condOk = !cond || bem - des === 1;
    if (e.f === "2" && m >= J.ovIni) {
      if (!cond) P("ent", "⏰", "janela aberta", `${J.ovIni}' no relógio: começa a janela do gol no final`);
      else if (condOk) P("ent", "⏰", "condicional cumprida", `${nf} ganha de 1 aos ${J.ovIni}' e o adversário precisa do gol: janela do gol no final aberta`);
      else P("sem", "➖", "sem condicional", `placar aos ${J.ovIni}': ${fl === "h" ? `${bem}x${des}` : `${des}x${bem}`}`);
    }
    if (gf && condOk) P("ok", "✅", "feche no green", `gol aos ${mm(gf)}`);
  }
  return out;
}

// ---------- o avisador: vive dentro do objeto do ao vivo (o mesmo que busca a 5Dollar de 8 em 8 s)
const AQUI_MS = 45000;          // site aberto na tela: sem push por 45 s depois do último sinal
const ANTES_MS = 10 * 60e3;     // começa a vigiar 10 min antes do horário do jogo
const DEPOIS_MS = 3.5 * 3600e3; // e para 3h30 depois (jogo atrasado, prorrogação, pênaltis)
const SUMIU_MS = 150000;        // jogo fora da lista da fonte por 2,5 min: acabou, se já era hora de acabar
// jogo que saiu da lista: só é fim se, pelo relógio, já tinha dado tempo de terminar (a fonte às vezes perde um jogo no meio)
export function acabou(ant, agora) {
  if (!ant || ant.f === "fim") return false;
  const fora = agora - (ant.visto || 0), m = (ant.m || 0) + fora / 60e3;
  return fora > SUMIU_MS && m >= (ant.f === "2" ? 92 : 115);
}
// dado como encerrado porque sumiu, mas voltou a rolar: segue avisando de onde parou
export function voltou(ant, foto) {
  if (!ant || ant.f !== "fim" || !ant.sumiu) return ant;
  const a = { ...ant, f: ant.sumiu };
  delete a.sumiu;
  return foto(a).f === "fim" ? ant : a;
}
const MAX_ENVIOS = 20;          // por vez (até 2 vezes por rodada + 5Dollar + 365Scores: abaixo dos 50 sub-pedidos do Worker grátis)
const CONTATO = "https://pdremilio.github.io/estatisticas-futebol/";

export class Avisador {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.subs = null;            // id -> { id, sub, ev, jogos, em }
    this.aqui = new Map();       // id -> último sinal de "site aberto"
    this.fotos = new Map();      // "5d:id" | "365:id" -> foto anterior (+ visto)
    this.par = new Map();        // chave do jogo do site -> "5d:id" | "365:id"
    this.fila = [];              // notificações esperando envio
    this.log = [];               // últimos envios (diag)
    this.em365 = 0;
  }
  async carregar() {
    if (this.subs) return;
    const st = this.state.storage, lista = await st.list({ prefix: "ps:" });
    this.subs = new Map();
    for (const [, v] of lista) if (v && v.id) this.subs.set(v.id, v);
    this.chaves = await st.get("push:vapid");
    if (!this.chaves) { this.chaves = await novasChaves(); await st.put("push:vapid", this.chaves); }
    const f = await st.get("push:fotos");
    if (f) for (const k in f) this.fotos.set(k, f[k]);
    const p = await st.get("push:par");
    if (p) for (const k in p) this.par.set(k, p[k]);
  }
  // jogos seguidos que estão (ou estarão em 10 min) rolando: chave -> { j, subs: [ids] }
  seguidosAgora(agora = Date.now()) {
    const out = new Map();
    if (!this.subs) return out;
    for (const s of this.subs.values()) for (const j of s.jogos || []) {
      const ko = Date.parse(j.ko);
      if (!(agora >= ko - ANTES_MS && agora <= ko + DEPOIS_MS)) continue;
      if (!out.has(j.k)) out.set(j.k, { j, subs: [] });
      out.get(j.k).subs.push(s.id);
    }
    return out;
  }
  precisa() { return this.seguidosAgora().size > 0; }

  // ---------- rotas /push/*
  async rota(req, url) {
    await this.carregar();
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    const acao = url.pathname.slice("/push/".length);
    if (acao === "chave") return json({ ok: 1, chave: this.chaves.pub });
    if (acao === "diag") return json(this.diag());
    let b = {};
    try { b = JSON.parse(await req.text()); } catch (e) { return json({ ok: 0, erro: "corpo inválido" }, 400); }
    if (acao === "inscrever") {
      const sub = b.sub || {};
      if (!/^https:\/\//.test(sub.endpoint || "") || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ ok: 0, erro: "inscrição inválida" }, 400);
      const id = await idDe(sub.endpoint);
      const ev = {};
      for (const k in EVENTOS_PADRAO) ev[k] = b.ev && b.ev[k] != null ? (b.ev[k] ? 1 : 0) : EVENTOS_PADRAO[k];
      const jogos = (Array.isArray(b.jogos) ? b.jogos : []).slice(0, 150).filter((j) => j && j.k && j.ko && j.h && j.a)
        .map((j) => {
          const x = { k: String(j.k).slice(0, 40), ko: String(j.ko), h: String(j.h).slice(0, 120), a: String(j.a).slice(0, 120), hn: String(j.hn || "").slice(0, 60), an: String(j.an || "").slice(0, 60), url: String(j.url || "./").slice(0, 200) };
          const tr = (Array.isArray(j.tr) ? j.tr : []).filter((t) => t && FECHO_NOME[t.m] && (t.fl === "h" || t.fl === "a")).slice(0, 4)
            .map((t) => Object.assign({ m: t.m, fl: t.fl, pl: t.pl === "0x1" ? "0x1" : "1x0" }, Number(t.lim) >= 15 && Number(t.lim) <= 89 ? { lim: Math.round(Number(t.lim)) } : {}));
          if (tr.length) x.tr = tr;
          return x;
        });
      const s = { id, sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, ev, jogos, em: Date.now() };
      this.subs.set(id, s);
      await this.state.storage.put("ps:" + id, s);
      return json({ ok: 1, id, seguindo: jogos.length, ev });
    }
    const s = this.subs.get(String(b.id || ""));
    if (acao === "sair") { if (s) { this.subs.delete(s.id); await this.state.storage.delete("ps:" + s.id); } return json({ ok: 1 }); }
    if (acao === "aqui") { if (s) { if (b.sai) this.aqui.delete(s.id); else this.aqui.set(s.id, Date.now()); } return json({ ok: s ? 1 : 0 }); }
    if (acao === "teste") {
      if (!s) return json({ ok: 0, erro: "inscrição não encontrada" }, 404);
      const pag = /^[\w.-]*#avisos$/.test(String(b.url || "")) ? String(b.url) : "#avisos"; // abre a página que pediu (oficial ou teste)
      const r = await this.enviar(s, { titulo: "🔔 ScanBall: notificações ligadas", corpo: "É assim que os lances dos seus jogos favoritos vão chegar, mesmo com o site fechado.", url: pag, teste: 1 }, 600);
      return json({ ok: r >= 200 && r < 300 ? 1 : 0, status: r });
    }
    return json({ ok: 0, erro: "rota desconhecida" }, 404);
  }

  // ---------- 5Dollar: chamado a cada busca (8 s) com a lista dos jogos rolando
  async processar5d(jogos) {
    await this.carregar();
    const seg = this.seguidosAgora();
    if (!seg.size) return;
    const agora = Date.now(), porId = new Map(jogos.map((g) => [String(g.id), g]));
    for (const [k, { j, subs }] of seg) {
      let ref = this.par.get(k);
      if (!ref || (ref.startsWith("365:") && !this.fotos.has(ref))) {
        const g = parear(j, jogos, (x) => x.kickoff_utc, (x) => ((x.teams || {}).home || {}).name, (x) => ((x.teams || {}).away || {}).name);
        if (g) { ref = "5d:" + g.id; this.par.set(k, ref); }
      }
      if (!ref || !ref.startsWith("5d:")) continue;
      const g = porId.get(ref.slice(3)), ant = g ? voltou(this.fotos.get(ref), (a) => foto5d(g, a)) : this.fotos.get(ref);
      if (g) this.comparar(ref, j, subs, ant, foto5d(g, ant), agora);
      else if (acabou(ant, agora)) this.comparar(ref, j, subs, ant, { ...ant, f: "fim", sumiu: ant.f }, agora);
    }
    await this.guardar();
    await this.enviarFila();
  }
  // ---------- 365Scores (jogos que a 5Dollar não tem): lista dos jogos rolando a cada 10 s
  async processar365(buscarLista) {
    await this.carregar();
    const seg = this.seguidosAgora(), agora = Date.now();
    const sem5d = [...seg].filter(([k]) => !(this.par.get(k) || "").startsWith("5d:"));
    if (!sem5d.length || agora - this.em365 < 7000) return;
    this.em365 = agora;
    const lista = await buscarLista();
    if (!lista) return;
    const porId = new Map(lista.map((g) => [String(g.id), g]));
    for (const [k, { j, subs }] of sem5d) {
      let ref = this.par.get(k);
      if (!ref) {
        const g = parear(j, lista, (x) => x.startTime, (x) => (x.homeCompetitor || {}).name, (x) => (x.awayCompetitor || {}).name);
        if (g) { ref = "365:" + g.id; this.par.set(k, ref); }
      }
      if (!ref) continue;
      const g = porId.get(ref.slice(4)), ant = g ? voltou(this.fotos.get(ref), (a) => foto365(g, a)) : this.fotos.get(ref);
      if (g) this.comparar(ref, j, subs, ant, foto365(g, ant), agora);
      else if (acabou(ant, agora)) this.comparar(ref, j, subs, ant, { ...ant, f: "fim", sumiu: ant.f }, agora);
    }
    await this.guardar();
    await this.enviarFila();
  }
  comparar(ref, j, subs, ant, nova, agora) {
    // contador que a fonte não mandou desta vez: fica o anterior (falha momentânea não vira lance)
    if (ant) for (const [k] of CONTADORES) if (!nova[k] && ant[k]) nova[k] = ant[k];
    nova.visto = agora;
    if (ant) { if (ant.tf) nova.tf = ant.tf.slice(); if (ant.trv) nova.trv = ant.trv.slice(); }
    if (ant && ant.f === "fim") { this.fotos.set(ref, { ...ant, visto: agora }); return; } // acabou: não avisa mais nada
    const evs = mudancas(ant, nova);
    this.anotarGols(ant, nova);
    this.fotos.set(ref, nova);
    this.mudou = true;
    for (const ev of evs) {
      const msg = mensagem(ev, j, nova);
      for (const id of subs) {
        const s = this.subs.get(id);
        if (s && s.ev && s.ev[TIPO_DO_EV(ev.t)]) this.fila.push({ id, msg, ttl: ev.t === "gol" || ev.t === "fim" ? 1800 : 300 });
      }
    }
    this.fechos(j, subs, nova);
  }
  // minuto de cada gol, do jeito que o servidor vê o placar mudar (1º tempo até 45, 2º tempo de 46 em diante)
  anotarGols(ant, nova) {
    if (!ant) { nova.gl = []; nova.glOk = !(nova.g && nova.g[0] + nova.g[1] > 0); return; } // pegou o jogo com gol: sem os minutos
    nova.gl = (ant.gl || []).slice(); nova.glOk = ant.glOk !== false;
    if (!ant.g || !nova.g) return;
    const min = nova.f === "1" ? Math.min(nova.m || 1, 45) : nova.f === "ht" ? 45 : Math.min(Math.max(nova.m || 46, 46), 90);
    for (const [l, i] of [["h", 0], ["a", 1]]) {
      const d = nova.g[i] - ant.g[i];
      for (let k = 0; k < d && k < 5; k++) nova.gl.push([min, l]);
      for (let k = 0; k < -d; k++) { const x = nova.gl.map((g) => g[1]).lastIndexOf(l); if (x >= 0) nova.gl.splice(x, 1); } // gol anulado
    }
  }
  // avisos de fechamento de posição: só para quem pediu naquele jogo (cada um com o seu método)
  fechos(j, subs, nova) {
    if (!nova.glOk) return;
    const grupos = new Map(); // "met:fl:pl" -> { t, ids }
    for (const id of subs) {
      const s = this.subs.get(id), x = s && (s.jogos || []).find((y) => y.k === j.k);
      for (const t of (x && x.tr) || []) { const b = `${t.m}:${t.fl}:${t.pl}:${t.lim || ""}`; if (!grupos.has(b)) grupos.set(b, { t, ids: [] }); grupos.get(b).ids.push(id); }
    }
    if (!grupos.size) return;
    nova.tf = nova.tf || []; nova.trv = nova.trv || [];
    for (const [b, { t, ids }] of grupos) {
      const nf = t.fl === "h" ? j.hn : j.an, passos = passosFecho(t.m, t.fl, t.pl, nova, nf, t.lim);
      const novo = !nova.trv.includes(b); // 1ª vez que o servidor olha este método no jogo: só anota o que já aconteceu
      if (novo) nova.trv.push(b);
      for (const [c, titulo, det] of passos) {
        const k = b + ":" + c;
        if (nova.tf.includes(k)) continue;
        nova.tf.push(k);
        if (novo) continue;
        const placar = nova.g ? `${j.hn} ${nova.g[0]} x ${nova.g[1]} ${j.an}` : `${j.hn} x ${j.an}`;
        const msg = { titulo, corpo: `${placar} · ${det}`, url: j.url };
        for (const id of ids) this.fila.push({ id, msg, ttl: 900 });
      }
    }
  }
  async guardar() {
    if (!this.mudou) return;
    this.mudou = false;
    // fotos e pareamentos de mais de 6 h saem
    const agora = Date.now();
    for (const [k, f] of this.fotos) if (agora - (f.visto || 0) > 6 * 3600e3) this.fotos.delete(k);
    if (this.par.size > 500) this.par = new Map([...this.par].slice(-300));
    await this.state.storage.put({ "push:fotos": Object.fromEntries(this.fotos), "push:par": Object.fromEntries(this.par) });
  }
  async enviarFila() {
    if (!this.fila.length) return;
    const agora = Date.now(), lote = this.fila.splice(0, MAX_ENVIOS);
    await Promise.all(lote.map(async (x) => {
      const s = this.subs.get(x.id);
      if (!s) return;
      if (agora - (this.aqui.get(x.id) || 0) < AQUI_MS) { this.anotar(x, "site aberto"); return; }
      const r = await this.enviar(s, x.msg, x.ttl);
      this.anotar(x, r);
    }));
  }
  async enviar(s, dados, ttl) {
    try {
      const corpo = await criptografar(JSON.stringify(dados), s.sub.keys.p256dh, s.sub.keys.auth);
      const r = await fetch(s.sub.endpoint, {
        method: "POST", body: corpo,
        headers: { Authorization: await vapid(s.sub.endpoint, this.chaves.pub, this.chaves.priv, CONTATO), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: "high" },
      });
      // 404/410: o aparelho cancelou (desinstalou, limpou os dados, tirou a permissão) -> sai da lista
      if (r.status === 404 || r.status === 410) { this.subs.delete(s.id); await this.state.storage.delete("ps:" + s.id); }
      return r.status;
    } catch (e) { return "falha: " + String(e && e.message || e).slice(0, 80); }
  }
  anotar(x, r) {
    this.log.push({ em: new Date().toISOString(), id: x.id.slice(0, 6), titulo: x.msg.titulo, r });
    if (this.log.length > 40) this.log.splice(0, this.log.length - 40);
  }
  diag() {
    const seg = this.seguidosAgora();
    return {
      ok: 1, inscritos: this.subs.size, vigiandoAgora: seg.size,
      jogos: [...seg].map(([k, x]) => ({ k, jogo: `${x.j.hn} x ${x.j.an}`, ko: x.j.ko, seguidores: x.subs.length, fonte: this.par.get(k) || "procurando", foto: this.fotos.get(this.par.get(k)) || null })),
      siteAberto: [...this.aqui].filter(([, t]) => Date.now() - t < AQUI_MS).length,
      fila: this.fila.length, envios: this.log.slice(-20),
    };
  }
}
async function idDe(endpoint) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(endpoint)));
  return [...h.slice(0, 12)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
