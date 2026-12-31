#!/usr/bin/env python3
"""Elencos prontos para a aba Escalações e para a IA: elencos/<id do time>.json

Só dos times que jogam nos próximos 3 dias (ou estão jogando). Para cada time: os jogadores, gols, assistências, cartões
e jogos em cada competição que o site cobre, e os minutos de cada um (a ESPN só dá os minutos por atleta e por
competição, 1 consulta cada). A pasta fica guardada entre as execuções: só é buscado de novo o time que jogou depois da
última busca, e só os minutos de quem entrou em campo desde então. O que não couber no tempo desta rodada fica para a
próxima, começando pelos jogos mais próximos. Se um time faltar, o site busca na hora, como antes.

Formato: {"id", "em" (ms), "ligas": {liga: {"ano", "tipo", "temporada", "jog": {id: {...}}}}, "min": {liga: {id: [minutos, jogos]}}}
"""
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from atualizar_b5 import ARQ_SAIDA, ESPN, buscar, iso_para_dt, ler_js

PASTA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "elencos")
CORE = os.environ.get("ESPN_CORE_BASE", "https://sports.core.api.espn.com/v2/sports/soccer/leagues/")
DIAS = 3
LIMITE_S = int(os.environ.get("ELENCOS_LIMITE_S", "420"))        # tempo desta rodada
LIMITE_MADRUGADA_S = int(os.environ.get("ELENCOS_MADRUGADA_S", "840"))  # de madrugada (1h às 6h de Brasília) dá para fazer mais
PARALELO = 8
VALIDADE = timedelta(days=4)                                     # mesmo sem jogar, busca de novo (contratações)
GUARDA = timedelta(days=15)                                      # arquivo que ninguém usa há mais de 15 dias sai
FIM_JOGO = timedelta(hours=2, minutes=30)                        # a ESPN fecha os números pouco depois do apito
SOMAS = [("jg", "appearances"), ("g", "totalGoals"), ("a", "goalAssists"), ("cg", "shotsOnTarget"), ("ch", "totalShots"),
         ("am", "yellowCards"), ("vm", "redCards"), ("df", "saves"), ("gs", "goalsConceded")]


def num(v):
    try:
        f = float(v)
        return int(f) if f == int(f) else f
    except (TypeError, ValueError):
        return 0


def ler_elenco(j):
    """Mesmo formato do lerElenco do aovivo.js. None se a ESPN não mandou jogadores."""
    jog = {}
    for a in (j or {}).get("athletes") or []:
        splits = ((a.get("statistics") or {}).get("splits")) or None
        s = {x.get("name"): num(x.get("value")) for c in (splits or {}).get("categories") or [] for x in c.get("stats") or []}
        d = {"n": a.get("displayName") or "", "nc": a.get("shortName") or a.get("lastName") or a.get("displayName") or "",
             "num": a.get("jersey") or "", "pos": (a.get("position") or {}).get("abbreviation") or "", "semEst": not splits}
        for k, nome in SOMAS:
            d[k] = s.get(nome) or 0
        if a.get("id"):
            jog[str(a["id"])] = d
    se = (j or {}).get("season") or {}
    return {"jog": jog, "temporada": se.get("displayName") or "", "ano": se.get("year"), "tipo": se.get("type")} if jog else None


_fases, _trava = {}, threading.Lock()


def fase(lg, ano, tipo):
    """Número da fase na API "core" (quase sempre 1). None = a ESPN não respondeu."""
    k = (lg, ano, tipo)
    with _trava:
        if k in _fases:
            return _fases[k]
    r = 1
    for n in range(1, 7):
        t = buscar(f"{CORE}{lg}/seasons/{ano}/types/{n}", tentativas=2, timeout=15)
        if not t:
            break
        if str(t.get("type")) == str(tipo):
            r = n
            break
    with _trava:
        _fases[k] = r
    return r


def minutos(lg, ano, tipo, atleta):
    """Minutos do atleta na competição; -1 quando a ESPN não tem."""
    j = buscar(f"{CORE}{lg}/seasons/{ano}/types/{fase(lg, ano, tipo)}/athletes/{atleta}/statistics", tentativas=2, timeout=15)
    if j is None:
        return None
    for c in ((j.get("splits") or {}).get("categories")) or []:
        for x in c.get("stats") or []:
            if x.get("name") == "minutes":
                return num(x.get("value"))
    return -1


def arq(tid):
    return os.path.join(PASTA, f"{tid}.json")


def ler(tid):
    try:
        with open(arq(tid), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def gravar(d):
    tmp = arq(d["id"]) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, arq(d["id"]))


def times_da_janela(comps, agora):
    """[(horário do próximo jogo, id)] em ordem, as competições de cada time e o último jogo encerrado dele."""
    prox, ligas, ultimo = {}, {}, {}
    for c in comps.values():
        lg = c.get("espn")
        if not lg:
            continue
        for p in c.get("partidas") or []:
            d = iso_para_dt(p.get("d")) if p.get("d") else None
            for t in (p.get("h"), p.get("a")):
                if not t or not d:
                    continue
                t = str(t)
                if lg not in ligas.setdefault(t, []):
                    ligas[t].append(lg)
                if p.get("s") == "FINISHED" or p.get("fh") is not None and d < agora - FIM_JOGO:
                    ultimo[t] = max(ultimo.get(t, d), d)
                elif agora - FIM_JOGO <= d <= agora + timedelta(days=DIAS) and p.get("s") not in ("CANCELLED", "POSTPONED"):
                    prox[t] = min(prox.get(t, d), d)
    return sorted((d, t) for t, d in prox.items()), ligas, ultimo


def falta_minuto(d):
    """[(liga, ano, tipo, atleta, jogos)] que ainda não têm os minutos deste número de jogos."""
    out = []
    for lg, e in d["ligas"].items():
        tem = d["min"].get(lg) or {}
        for i, j in e["jog"].items():
            if (j["jg"] > 0 or j["semEst"]) and e.get("ano") and (i not in tem or tem[i][1] != j["jg"]):
                out.append((lg, e["ano"], e["tipo"], i, j["jg"]))
    return out


def main():
    ini = time.time()
    agora = datetime.now(timezone.utc)
    limite = LIMITE_MADRUGADA_S if 4 <= agora.hour < 9 else LIMITE_S
    sobra = lambda: ini + limite - time.time()
    comps = (ler_js(ARQ_SAIDA) or {}).get("competicoes") or {}
    if not comps:
        print("Sem dados5.js: não sei quais times buscar.")
        return
    os.makedirs(PASTA, exist_ok=True)
    fila, ligas, ultimo = times_da_janela(comps, agora)
    dados, novos, falhas = {}, 0, 0

    def precisa(tid, d):
        if not d:
            return True
        em = datetime.fromtimestamp(d.get("em", 0) / 1000, timezone.utc)
        u = ultimo.get(tid)
        return agora - em > VALIDADE or (u is not None and em < u + FIM_JOGO <= agora) or any(lg not in d["ligas"] for lg in ligas[tid][:6] if lg not in d.get("sem", []))

    def elenco(tid):
        d = ler(tid)
        if not precisa(tid, d) or sobra() <= 0:
            return tid, d, False
        lgs = ligas[tid][:6]
        r = {lg: ler_elenco(buscar(f"{ESPN}{lg}/teams/{tid}/roster", tentativas=2, timeout=20)) for lg in lgs}
        bons = {lg: e for lg, e in r.items() if e}
        if not bons:
            return tid, d, None
        n = {"id": tid, "em": int(time.time() * 1000), "ligas": bons, "min": (d or {}).get("min") or {}, "sem": [lg for lg in lgs if not r[lg]]}
        gravar(n)
        return tid, n, True

    # 1º os elencos de todos (poucos pedidos), depois os minutos, começando por quem joga antes
    with ThreadPoolExecutor(PARALELO) as ex:
        for tid, d, ok in ex.map(elenco, [t for _, t in fila]):
            if d:
                dados[tid] = d
            novos += ok is True
            falhas += ok is None
    feitos = pend = 0
    with ThreadPoolExecutor(PARALELO) as ex:
        for _, tid in fila:
            d = dados.get(tid)
            f = falta_minuto(d) if d else []
            if not f:
                continue
            if sobra() <= 10:
                pend += len(f)
                continue
            mudou = False
            for (lg, _a, _t, i, jg), m in zip(f, ex.map(lambda x: minutos(*x[:4]) if sobra() > 0 else None, f)):
                if m is None:
                    pend += 1
                    # a ESPN não tem (404) ou não respondeu: o "buscar" não separa os dois; tenta 3 vezes e desiste
                    t = d.setdefault("tent", {})
                    if sobra() > 0:
                        t[lg + i] = t.get(lg + i, 0) + 1
                        mudou = True
                        if t[lg + i] >= 3:
                            d["min"].setdefault(lg, {})[i] = [-1, jg]
                            t.pop(lg + i)
                    continue
                d["min"].setdefault(lg, {})[i] = [m, jg]
                (d.get("tent") or {}).pop(lg + i, None)
                feitos += 1
                mudou = True
            if mudou:
                gravar(d)
    usados = {t for _, t in fila}
    for f in os.listdir(PASTA):
        c = os.path.join(PASTA, f)
        if f.endswith(".tmp") or (f[:-5] not in usados and time.time() - os.path.getmtime(c) > GUARDA.total_seconds()):
            os.remove(c)
    print(f"Elencos: {len(fila)} times nos próximos {DIAS} dias · {novos} buscados agora · {falhas} sem resposta · minutos: {feitos} novos, {pend} para a próxima · {time.time() - ini:.0f} s")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # nunca derruba a publicação do site
        print(f"Elencos: parei por um erro ({e}); ficam os guardados.")
        sys.exit(0)
