#!/usr/bin/env bash
# Instalação do opencode-whatsapp-bridge.
set -euo pipefail

cd "$(dirname "$0")/.."

# 1. Node >= 24 (engines do package.json).
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Erro: Node >= 24 é obrigatório (encontrado: $(node -v 2>/dev/null || echo 'node ausente'))."
  echo "Instale em https://nodejs.org ou via seu gerenciador de versões."
  exit 1
fi
echo "Node $(node -v) — ok."

# 2. Dependências: npm ci com fallback para npm install (sem lockfile gerado).
if npm ci --no-audit --no-fund; then
  echo "Dependências instaladas (npm ci)."
else
  echo "npm ci falhou — usando npm install como fallback..."
  npm install --no-audit --no-fund
fi

# 3. Build TypeScript → dist/.
npm run build
echo "Build concluído (dist/)."

# 4. .env a partir do exemplo — NUNCA sobrescreve um .env existente.
if [ -f .env ]; then
  echo ".env já existe — mantido sem alterações."
else
  cp .env.example .env
  echo ".env criado a partir de .env.example — edite e preencha os valores."
fi

# 5. Pós-instalação.
cat <<'DICA'

Próximos passos:
  1. Edite o .env (WAHA_API_KEY, OWNER_JIDS, grupo alvo etc.).
  2. Tenha o WAHA rodando e acessível em WAHA_URL.
  3. Tenha o `opencode serve` rodando em OPENCODE_URL.
  4. Faça login da sessão WhatsApp:  ./scripts/start.sh  e depois  node dist/cli.js login
     (ou npm run dev -- e abra a página de QR em http://127.0.0.1:8933/).
DICA
