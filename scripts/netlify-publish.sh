#!/usr/bin/env bash
# ============================================================================
# netlify-publish.sh — publicação do frontend na Netlify (usado pelo CI)
#
# Entradas (env):
#   NETLIFY_TOKEN_A — secret CREDENCIAIS_NETFLY
#   NETLIFY_TOKEN_B — secret TOKEN_NETFLY
#   GITHUB_SHA      — commit a publicar (mensagem do deploy)
#
# O que faz:
#   1. Sanitiza os tokens (quebras de linha, aspas, JSON embrulhado);
#   2. Identifica a conta de cada token (GET /user) e lista os sites;
#   3. Seleciona o site alvo: PRODUÇÃO oficial essencia-do-cuidar
#      (https://essencia-do-cuidar.netlify.app, COM hífens) e, como
#      alternativas, essenciadocuidar (sem hífens) e ecuidar (beta,
#      mesmo repositório/app);
#   4. Publica --prod --site <id> via netlify-cli;
#   5. Falha RUIDOSAMENTE com mensagem acionável se não publicar.
#
# Saída: steps.netlify.outputs.deploy-url (via $GITHUB_OUTPUT, se presente).
# ============================================================================
set -uo pipefail

SHA="${GITHUB_SHA:-local}"
TOKENS=("${NETLIFY_TOKEN_A:-}" "${NETLIFY_TOKEN_B:-}")

USADO=""
SITE_ID=""
CONTA=""
CONTAS=""

extract_token() {
  # Localiza o token mesmo se vier com texto em volta, em JSON ou base64.
  local t r d raw
  raw="$1"
  # 1) JSON: avalia ANTES de remover aspas (senão o JSON quebra)
  if [[ $(printf '%s' "$raw" | tr -d ' \r\n\t') == \{* ]]; then
    t=$(printf '%s' "$raw" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    print(d.get("token") or d.get("api_token") or d.get("NETLIFY_AUTH_TOKEN") or "")
except Exception:
    print("")')
  else
    t=$(printf '%s' "$raw" | tr -d '\r\n\t"')
  fi
  [ -z "$t" ] && t=$(printf '%s' "$raw" | tr -d '\r\n\t"')
  # 2) Resgate: token colado com texto/base64 (formato atual: nfp + 37 = 40)
  if [ ${#t} -gt 42 ]; then
    r=$(printf '%s' "$t" | grep -oE 'nfp[A-Za-z0-9_-]+' | head -1)
    if [ -n "$r" ] && [ ${#r} -gt 40 ]; then r="${r:0:40}"; fi
    if [ -z "$r" ]; then
      d=$(printf '%s' "$t" | tr -d ' \r\n\t"' | base64 -d 2>/dev/null)
      [ -n "$d" ] && r=$(printf '%s' "$d" | grep -oE 'nfp[A-Za-z0-9_-]+' | head -1)
      if [ -n "$r" ] && [ ${#r} -gt 40 ]; then r="${r:0:40}"; fi
    fi
    if [ -z "$r" ]; then
      r=$(printf '%s' "$t" | grep -oE '\b[A-Za-z0-9]{40}\b' | head -1)
    fi
    if [ -n "$r" ]; then
      echo "  (resgate: token de ${#r} caracteres extraído de conteúdo com ${#t})"
      t="$r"
    fi
  fi
  printf '%s' "$t" | tr -d ' \r\n\t"'
}

netlify_get() {
  # $1=token $2=path $3=arquivo de saída -> imprime o código HTTP
  curl -s -m 20 -o "$3" -w "%{http_code}" -H "Authorization: Bearer $1" \
    "https://api.netlify.com/api/v1/$2" 2>/dev/null || printf 'curl_erro'
}

i=0
for T in "${TOKENS[@]}"; do
  i=$((i + 1))
  [ -n "$T" ] || { echo "Secret $i: vazio"; continue; }
  # Diagnóstico pedido pelo usuário: mostra APENAS o(s) e-mail(s) presente(s)
  # no conteúdo do secret (senha/token jamais são impressos).
  EMAILS=$(printf '%s' "$T" | grep -oE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' | sort -u | tr '\n' ' ')
  [ -n "$EMAILS" ] && echo "Secret $i: e-mail(s) no conteúdo: $EMAILS"
  TSAN=$(extract_token "$T")
  [ -n "$TSAN" ] || { echo "Secret $i: vazio após sanitização"; continue; }
  echo "Secret $i: len=${#TSAN} prefixo=$(printf '%s' "$TSAN" | cut -c1-3)…"

  WHO=$(netlify_get "$TSAN" "user" /tmp/netlify_user.json)
  CONTA=$(python3 - <<'PY' 2>/dev/null
import json
try:
    u = json.load(open('/tmp/netlify_user.json'))
    print(u.get('email') or u.get('full_name') or '?')
except Exception:
    print('?')
PY
)
  echo "Secret $i: GET /api/v1/user -> HTTP $WHO | conta: ${CONTA:-?}"
  CONTAS="${CONTAS} [Secret $i: ${CONTA:-não autenticou}]"

  CODE=$(netlify_get "$TSAN" "sites" /tmp/netlify_sites.json)
  echo "Secret $i: GET /api/v1/sites -> HTTP $CODE"
  if [ "$CODE" != "200" ]; then
    echo "Secret $i: inválido (HTTP $CODE)"
    continue
  fi

  LISTA=$(python3 - <<'PY' 2>/dev/null
import json
try:
    sites = json.load(open('/tmp/netlify_sites.json'))
    print(' | '.join(
        f"{s.get('name')} id={s.get('id')} dominios={s.get('domain_aliases')}"
        for s in sites[:20]) or '(vazio)')
except Exception:
    print('(erro ao ler)')
PY
)
  echo "Sites na conta: ${LISTA:-?}"

  SITE_ID=$(python3 - <<'PY' 2>/dev/null
import json
try:
    sites = json.load(open('/tmp/netlify_sites.json'))
    def blob(s):
        return ' '.join([
            s.get('name') or '',
            s.get('ssl_url') or '',
            s.get('custom_domain') or '',
            ' '.join(s.get('domain_aliases') or []),
        ])
    # Prioridade: produção oficial (essencia-do-cuidar, com hífens);
    # depois essenciadocuidar (sem hífens) e ecuidar (beta, mesmo app)
    achado = ''
    for pref in ('essencia-do-cuidar', 'essenciadocuidar', 'ecuidar'):
        for s in sites:
            if pref in blob(s):
                achado = s['id'] + '|' + pref
                break
        if achado:
            break
    print(achado)
except Exception:
    print('')
PY
)
  SITE_NOME="${SITE_ID#*|}"
  SITE_ID="${SITE_ID%%|*}"
  if [ -n "$SITE_ID" ]; then
    USADO="$TSAN"
    if [ "$SITE_NOME" = "ecuidar" ]; then
      echo "site-id selecionado: $SITE_ID (ALTERNATIVO ecuidar — beta; sites oficiais não estão nesta conta)"
    else
      echo "site-id selecionado: $SITE_ID (PRODUÇÃO: $SITE_NOME)"
    fi
    break
  fi
  echo "Secret $i: autentica, mas a conta não tem os sites essencia-do-cuidar/essenciadocuidar/ecuidar — testando próximo secret"
done

if [ -z "$USADO" ]; then
  echo "::error::Nenhum secret Netlify utilizável. O token precisa ter PERMISSÃO DE DEPLOY (Full access/clássico) e acesso ao site essencia-do-cuidar.netlify.app (produção), essenciadocuidar.netlify.app ou ecuidar.netlify.app (beta) (veja 'conta:' e 'Sites na conta' acima). Contas vistas:${CONTAS}"
  exit 1
fi
if [ -z "$SITE_ID" ]; then
  echo "::error::O token autentica como '${CONTA:-?}', que NÃO possui os sites essencia-do-cuidar/essenciadocuidar/ecuidar. Crie o Personal Access Token na conta dona (app.netlify.com → equipe que mostra o site essencia-do-cuidar → User settings → Applications → New access token) e atualize o secret TOKEN_NETFLY."
  exit 1
fi

# garante o netlify-cli (o workflow já instala; aqui é só salvaguarda)
command -v netlify >/dev/null 2>&1 || npm install -g netlify-cli >/dev/null 2>&1 || true

cd frontend 2>/dev/null || { echo "::error::diretório frontend/ não encontrado"; exit 1; }

export NETLIFY_AUTH_TOKEN="$USADO"
echo "Publicando em produção (site $SITE_ID)…"
RC=0
npx netlify deploy --prod --site "$SITE_ID" --dir dist --message "Deploy $SHA" > /tmp/netlify_deploy.log 2>&1 || RC=$?
echo "--- netlify_deploy.log (tail 40) ---"
tail -40 /tmp/netlify_deploy.log
echo "------------------------------------"
if [ "$RC" -ne 0 ]; then
  if grep -qi "forbidden" /tmp/netlify_deploy.log; then
    echo "::error::O token '${CONTA:-?}' autentica (leitura OK), mas a Netlify recusou o DEPLOY (403 Forbidden): o token não tem PERMISSÃO DE ESCRITA. Na MESMA conta (${CONTA:-?}), crie um token com acesso TOTAL: User settings → Applications → New access token → Full access — e atualize o secret TOKEN_NETFLY."
  fi
  echo "::error::netlify deploy falhou (rc=$RC) — ver tail acima."
  exit "$RC"
fi

DEPLOY_URL=$(grep -oP 'Website URL:\s*\Khttps://\S+' /tmp/netlify_deploy.log | head -1)
[ -n "$DEPLOY_URL" ] || DEPLOY_URL=$(grep -oP 'https://[a-z0-9-]+\.netlify\.app' /tmp/netlify_deploy.log | head -1)
echo "Deploy URL: $DEPLOY_URL"
if [ -n "$DEPLOY_URL" ] && [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "deploy-url=$DEPLOY_URL" >> "$GITHUB_OUTPUT"
fi
[ -n "$DEPLOY_URL" ] || { echo "::error::Deploy sem erro explícito, mas nenhuma URL de publicação foi detectada."; exit 1; }
exit 0
