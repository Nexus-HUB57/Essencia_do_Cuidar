#!/usr/bin/env python3
"""
Teste E2E da restrição geográfica RMC/SP contra a PRODUÇÃO oficial
(https://essencia-do-cuidar.netlify.app — proxy Netlify -> Render).

Cenários:
  1. Vaga com UF=RJ                -> 422 (sistema atende apenas SP)
  2. Vaga com município fora (SP)  -> 422 (Região fora da área de atendimento)
  3. Vaga " campinas " (sem acento -> 201; UF gravada como SP no banco,
     caixa e com espaços)               mesmo com o cliente omitindo a UF
  4. Cleanup: vaga do cenário 3    -> PATCH status 'fechada' (não aparece
                                      nas listagens públicas de vagas ativas)

Conta de teste: e2e.rmc@exemplo-teste.com (criada via /auth/cadastro se
não existir; 409 -> login). Senha fixa de teste.
Saída: resumo OK/FALHOU por cenário; exit 1 se qualquer cenário falhar.
"""
import json
import sys
import time
import urllib.error
import urllib.request

BASE = "https://essencia-do-cuidar.netlify.app/api"
EMAIL = "e2e.rmc@exemplo-teste.com"
SENHA = "e2e-rmc-senha-2026"
NOME = "E2E Restricao RMC (conta de teste)"

VAGA_BASE = {
    "complexidade": "baixa",
    "servico_descricao": "Teste E2E da restricao geografica RMC — vaga de verificacao, pode ser descartada.",
    "profissional_desejado": "Tecnico em enfermagem",
}

resultados = []


def req(metodo, caminho, corpo=None, token=None, tentativas=2):
    """Requisição HTTP com retry simples (Render pode ter cold start)."""
    ultimo_erro = None
    for i in range(tentativas):
        r = urllib.request.Request(BASE + caminho, method=metodo)
        r.add_header("Content-Type", "application/json")
        if token:
            r.add_header("Authorization", "Bearer " + token)
        dados = json.dumps(corpo).encode() if corpo is not None else None
        try:
            with urllib.request.urlopen(r, data=dados, timeout=90) as resp:
                bruto = resp.read().decode() or "{}"
                return resp.status, json.loads(bruto)
        except urllib.error.HTTPError as e:
            try:
                corpo_erro = json.loads(e.read().decode() or "{}")
            except Exception:
                corpo_erro = {}
            return e.code, corpo_erro
        except Exception as e:  # rede/cold start — tenta de novo
            ultimo_erro = e
            time.sleep(8)
    raise RuntimeError(f"falha de rede apos {tentativas} tentativas: {ultimo_erro}")


def registrar(nome, ok, detalhe):
    resultados.append((nome, ok, detalhe))
    print(("OK     " if ok else "FALHOU ") + "| " + nome + " | " + detalhe)


def main():
    # ── 0. Saúde do proxy ────────────────────────────────────────────
    st, out = req("GET", "/health")
    registrar("health via proxy Netlify", st == 200 and out.get("ok") is True,
              f"HTTP {st}")

    # ── 1. Conta de teste (cadastro ou login se já existe) ──────────
    st, out = req("POST", "/auth/cadastro", {
        "tipo_usuario": "contratante", "nome": NOME,
        "email": EMAIL, "senha": SENHA,
    })
    if st == 409:
        st, out = req("POST", "/auth/login", {"email": EMAIL, "senha": SENHA})
    token = out.get("token")
    registrar("conta de teste contratante", st in (200, 201) and bool(token),
              f"HTTP {st}" + (" (token obtido)" if token else " (sem token)"))
    if not token:
        sys.exit(1)

    # ── 2. UF fora da área (RJ) -> 422 ───────────────────────────────
    st, out = req("POST", "/vagas", {**VAGA_BASE, "regiao": "Campinas",
                                     "regiao_uf": "RJ"}, token)
    erro = str(out.get("error", ""))
    registrar("UF=RJ recusada", st == 422 and "apenas o estado de SP" in erro,
              f"HTTP {st} | {erro[:90]}")

    # ── 3. Município fora da RMC (São Paulo) -> 422 ─────────────────
    st, out = req("POST", "/vagas", {**VAGA_BASE, "regiao": "São Paulo",
                                     "regiao_uf": "SP"}, token)
    erro = str(out.get("error", ""))
    registrar("município fora da RMC recusado",
              st == 422 and "fora da área de atendimento" in erro,
              f"HTTP {st} | {erro[:90]}")

    # ── 4. Variação sem acento/caixa/espaços aceita -> 201 + UF=SP ──
    st, out = req("POST", "/vagas", {**VAGA_BASE, "regiao": "  campinas  ",
                                     "regiao_uf": None}, token)
    vaga = out.get("vaga") or {}
    vaga_id = vaga.get("id")
    ok4 = (st == 201 and vaga.get("regiao_uf") == "SP"
           and vaga.get("status") == "ativa")
    registrar("variação normalizada aceita (uf backfill SP)",
              ok4, f"HTTP {st} | vaga id={vaga_id} uf={vaga.get('regiao_uf')}")

    # ── 5. Cleanup: fecha a vaga de teste ────────────────────────────
    if vaga_id:
        st, out = req("PATCH", f"/vagas/{vaga_id}/status",
                      {"status": "fechada"}, token)
        fechada = (st == 200 and (out.get("vaga") or {}).get("status") == "fechada")
        registrar("cleanup: vaga de teste fechada", fechada,
                  f"HTTP {st} | status={(out.get('vaga') or {}).get('status')}")
    else:
        registrar("cleanup: vaga de teste fechada", True,
                  "sem vaga criada (cenário 4 falhou antes)")

    # ── resumo ───────────────────────────────────────────────────────
    falhas = [r for r in resultados if not r[1]]
    print("\n=== RESUMO ===")
    for nome, ok, detalhe in resultados:
        print(("PASS  " if ok else "FAIL  ") + nome)
    print(f"\n{len(resultados) - len(falhas)}/{len(resultados)} cenários OK")
    sys.exit(1 if falhas else 0)


if __name__ == "__main__":
    main()
