#!/usr/bin/env bash
# Sobe o bridge (produção usa dist/, dev usa tsx watch).
set -euo pipefail

cd "$(dirname "$0")/.."

# Carrega .env se existir (exporta apenas chaves simples KEY=VALOR).
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
else
  echo "Erro: .env não encontrado — rode scripts/install.sh primeiro."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Erro: node_modules ausente — rode scripts/install.sh primeiro."
  exit 1
fi

# Pré-requisitos de rede: avisam, não falham duro.
check_url() {
  local nome="$1" url="$2"
  if [ -z "$url" ]; then
    echo "AVISO: $nome não configurada no .env."
    return
  fi
  if curl -fsS -m 3 -o /dev/null "$url" || curl -sS -m 3 -o /dev/null "$url"; then
    echo "$nome acessível em $url — ok."
  else
    echo "AVISO: $nome inacessível em $url — o bridge vai falhar até o serviço subir."
  fi
}
check_url "WAHA" "${WAHA_URL:-}"
check_url "OpenCode" "${OPENCODE_URL:-}"

if [ -f dist/index.js ]; then
  echo "Iniciando bridge (dist/index.js)..."
  exec node dist/index.js
else
  echo "AVISO: dist/ ausente — rodando em modo dev (tsx watch)..."
  exec npm run dev
fi
