/* ScanBall · IA (GET/POST /ia)
 *
 * O site monta a ficha do jogo e faz as contas; aqui a pergunta vai para o Gemini com a chave guardada no cofre do
 * servidor (segredo GEMINI_KEY). Só entra quem está logado (conta do Supabase) e com o e-mail na lista do segredo
 * IA_EMAILS (separados por vírgula): nem a chave nem os e-mails ficam no código, que é público.
 *
 * Créditos: 1 crédito = 1 pedido ao Google que virou resposta. Cada conta tem, por dia, 10 avançados, 250 rápidos e
 * 250 de reserva (metade do limite grátis para cada um dos dois testadores). O dia vira à meia-noite da Califórnia,
 * quando o Google zera a conta dele. Nenhuma pergunta passa de 2 créditos, e pergunta sem resposta não desconta.
 *
 *   GET  /ia                                                     -> { ok, porta: "ok|login|fora|desligada", uso, cota, renova }
 *   POST /ia {modo, sistema, contents, ferramentas, fase, modelo} -> { ok, txt, gasto, uso } | { ok, chamada, modelo } | { ok: 0, erro }
 * "chamada": a IA pediu uma conta; o site faz e manda de novo com fase 2 e o mesmo modelo.
 */
const SUPA = "https://gsotkmmpbdrlgxmfavoa.supabase.co", SUPA_ANON = "sb_publishable_uMvdvQJ_oFgb_Sw6H4kbMg_r8QB8RjG"; // públicos (os mesmos do config.js)
const GEMINI = "https://generativelanguage.googleapis.com/v1beta/models/";
export const COTA = { a: 10, r: 250, v: 250 };
// [modelo, de qual cota sai]: a = avançada, r = rápida, v = reserva
const MODELOS = { rapida: [["gemini-3.5-flash-lite", "r"], ["gemini-3.1-flash-lite", "v"]], avancada: [["gemini-3.8-flash", "a"], ["gemini-3.6-flash", "a"]] };
const TODOS = [...MODELOS.rapida, ...MODELOS.avancada];
const MAX_CORPO = 400000; // só para barrar pedido quebrado: a maior ficha de um sábado cheio fica bem abaixo

const partesLA = (d) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
export const diaIA = (d = new Date()) => { const p = partesLA(d); return `${p.year}-${p.month}-${p.day}`; };
export function renovaIA(d = new Date()) {
  const p = partesLA(d), falta = 1440 - Number(p.hour) * 60 - Number(p.minute);
  return new Date(Math.round((d.getTime() + falta * 60e3) / 36e5) * 36e5).toISOString();
}

// contador: vive no objeto do Coletor365 (um só, então duas perguntas ao mesmo tempo não se atropelam)
export class ContadorIA {
  constructor(storage) { this.storage = storage; }
  async rota(req, url) {
    const dia = diaIA();
    if (!this.u) this.u = (await this.storage.get("ia:uso")) || { dia, c: {} };
    if (this.u.dia !== dia) this.u = { dia, c: {} };
    const m = String(url.searchParams.get("m") || ""), eu = this.u.c[m] || {};
    if (req.method === "POST") {
      const cota = url.searchParams.get("cota"), n = Number(url.searchParams.get("n"));
      if (m && COTA[cota] && n >= 1 && n <= 2) { this.u.c[m] = { ...eu, [cota]: (eu[cota] || 0) + n }; await this.storage.put("ia:uso", this.u); }
    }
    const x = this.u.c[m] || {}, uso = {};
    for (const k in COTA) uso[k] = Math.max(0, COTA[k] - (x[k] || 0)); // quanto ainda resta
    return { ok: 1, uso };
  }
}

const contas = new Map(); // token -> { email, ate } (5 min, para não perguntar ao Supabase a cada pergunta)
async function emailDo(req) {
  const tk = (/^Bearer\s+(\S{20,4000})$/i.exec(req.headers.get("Authorization") || "") || [])[1];
  if (!tk) return "";
  const g = contas.get(tk);
  if (g && g.ate > Date.now()) return g.email;
  const r = await fetch(SUPA + "/auth/v1/user", { headers: { apikey: SUPA_ANON, Authorization: "Bearer " + tk }, signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (!r) throw new Error("login");
  const u = r.ok ? await r.json().catch(() => null) : null;
  const email = u && u.email && (u.email_confirmed_at || u.confirmed_at) ? String(u.email).toLowerCase() : "";
  if (email) { if (contas.size > 200) contas.clear(); contas.set(tk, { email, ate: Date.now() + 5 * 60e3 }); }
  return email;
}

async function pedir(env, modelo, corpo) {
  for (let t = 0; ; t++) {
    let r = null;
    try {
      r = await fetch(`${env.GEMINI_BASE || GEMINI}${modelo}:generateContent`, { method: "POST", signal: AbortSignal.timeout(90000), headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_KEY }, body: JSON.stringify(corpo) });
    } catch (e) { return { st: 0, j: {} }; }
    if ((r.status === 500 || r.status === 503) && t === 0) { await new Promise((ok) => setTimeout(ok, 1200)); continue; }
    return { st: r.status, j: await r.json().catch(() => ({})) };
  }
}

// contar(email, cota, n): soma n créditos (n = 0: só lê) e devolve quanto resta de cada cota
export async function rotaIA(req, env, contar) {
  const base = { cota: COTA, renova: renovaIA() };
  if (!env.GEMINI_KEY || env.GEMINI_KEY.length < 10 || !env.IA_EMAILS) return { ok: 1, porta: "desligada", ...base };
  let email;
  try { email = await emailDo(req); } catch (e) { return { ok: 0, erro: "Não consegui conferir o seu login agora. Tente de novo em alguns segundos." }; }
  if (!email) return { ok: 1, porta: "login", ...base };
  if (!String(env.IA_EMAILS).toLowerCase().split(/[\s,;]+/).includes(email)) return { ok: 1, porta: "fora", ...base };
  const uso = await contar(email);
  if (req.method !== "POST") return { ok: 1, porta: "ok", uso, ...base };

  const sem = (erro) => ({ ok: 0, erro: erro + " Nenhum crédito seu foi descontado.", uso, ...base });
  const txt = await req.text();
  if (txt.length > MAX_CORPO) return sem("A conversa ficou grande demais. Toque em Limpar e pergunte de novo.");
  let b; try { b = JSON.parse(txt); } catch (e) { return sem("O pedido chegou quebrado."); }
  if (!Array.isArray(b.contents) || !b.contents.length || typeof b.sistema !== "string") return sem("O pedido chegou incompleto.");
  const fase = b.fase === 2 ? 2 : 1, avancada = b.modo === "avancada";
  const opcoes = (fase === 2 ? TODOS.filter(([m]) => m === b.modelo) : MODELOS[avancada ? "avancada" : "rapida"]).filter(([, c]) => uso[c] >= fase);
  if (!opcoes.length) return { ok: 0, acabou: 1, erro: avancada ? `Seus ${COTA.a} créditos avançados de hoje acabaram. Use o modo Rápida.` : "Seus créditos rápidos e a reserva de hoje acabaram.", uso, ...base };
  let ult = { st: 0, j: {} };
  for (const [modelo, cota] of opcoes) {
    // a 2ª ida (ou a única, com 1 crédito sobrando) sai sem ferramentas: a IA tem que responder
    const ultima = fase === 2 || uso[cota] < 2;
    const corpo = { systemInstruction: { parts: [{ text: b.sistema }] }, contents: b.contents, generationConfig: { maxOutputTokens: 16384 } };
    if (Array.isArray(b.ferramentas)) { corpo.tools = b.ferramentas; if (ultima) corpo.toolConfig = { functionCallingConfig: { mode: "NONE" } }; }
    ult = await pedir(env, modelo, corpo);
    if (ult.st === 200) {
      const c = ((ult.j.candidates || [])[0] || {}).content || {}, partes = c.parts || [];
      if (!ultima && partes.some((x) => x.functionCall)) return { ok: 1, chamada: c, modelo };
      const resp = partes.filter((x) => x.text && !x.thought).map((x) => x.text).join("").trim();
      if (!resp) continue;
      const u2 = await contar(email, cota, fase);
      return { ok: 1, txt: resp, gasto: { n: fase, cota, resta: u2[cota] }, uso: u2, ...base };
    }
    if (ult.st === 400 || ult.st === 401 || ult.st === 403) break; // chave ou pedido: outro modelo não resolve
  }
  return sem(ult.st === 429 ? "O Google pediu para esperar: muitas perguntas no mesmo minuto ou o limite dele acabou hoje. Tente de novo em 1 minuto."
    : ult.st === 401 || ult.st === 403 ? "O Google não aceitou a chave da IA que está no servidor." : ult.st === 0 ? "O Google demorou demais para responder."
    : ult.st === 200 ? "A IA não devolveu resposta. Tente perguntar de outro jeito." : `O Google respondeu com erro ${ult.st}.`);
}
