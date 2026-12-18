# opencode-whatsapp-bridge

**Bridge WhatsApp ↔ OpenCode com aprovação humana de permissões direto no grupo.**

Conecta um grupo WhatsApp (via [WAHA](https://waha.devlike.pro/) rodando localmente) a um servidor `opencode serve`. Quando o agente precisa executar algo sensível (shell, escrita de arquivo), a pergunta de permissão vira uma mensagem no grupo — você responde **SIM**, **NÃO** ou **SEMPRE** e a decisão volta para o OpenCode. Sem resposta até o timeout? **Rejeita** (fail-closed).

## Arquitetura

```
┌──────────────┐  webhook (HTTP)   ┌─────────────────────────────┐  Basic auth      ┌───────────────┐
│ Grupo WhatsApp│ ⇄  X-Api-Key     │  Bridge (Node 24 + TS)      │ ⇄  eventos       │ opencode serve│
│  (você + bot) │   WAHA local     │  · webhook :8932 (127.0.0.1)│    permission    │  (local :4096)│
└──────────────┘                   │  · SQLite (regras SEMPRE)   │    .asked        └───────────────┘
                                   │  · QR live :8933 (127.0.0.1)│
                                   └─────────────────────────────┘
```

**Fluxo de permissão (modo `ask`):**

1. Bridge cria a sessão no OpenCode com ruleset `ask`.
2. OpenCode emite evento `permission.asked` (SSE).
3. Bridge posta a pergunta no grupo WhatsApp: *quem* pediu, *o quê* (subagentes incluídos — a permissão do subagente propaga e mostra quem solicitou).
4. Você responde no grupo: **SIM** → `once` · **SEMPRE** → `always` (persistido em SQLite, auto-responde sem WhatsApp) · **NÃO** → `reject`.
5. Timeout (`PERMISSION_TIMEOUT_MS`, default 60s) → **`reject`**. Falha sempre para o lado seguro.

## Features

- **Modos de permissão**: `ask` (pergunta no grupo), `deny-all` e `allow` (`PERMISSION_MODE`).
- **Pergunta SIM/NÃO/SEMPRE** postada no grupo WhatsApp; **timeout → reject** (fail-closed).
- **Regras SEMPRE persistidas** em SQLite com auto-resposta local (sem depender do WhatsApp).
- **Multi-chat**: donos e chats registrados no store, incluindo self-chat do dono ("message yourself").
- **Subagentes**: permissão propaga e a pergunta mostra quem pediu.
- **Anti-eco por id de mensagem** (`SentIds`) + dedupe — o bridge não reage às próprias mensagens.
- **Rate limit** de mensagens (`RATE_LIMIT_PER_MIN`).
- **QR live**: página local de login para escanear o QR (`wa-bridge login`).
- **Webhook com token opcional** (`BRIDGE_WEBHOOK_TOKEN`).

## Requisitos

- **Node >= 24**
- **WAHA** rodando localmente (fonte ou Docker), com API key.
- **opencode serve** local (a versão validada é a 2.4.x).

## Instalação

```bash
git clone https://github.com/G4lile00/opencode-whatsapp-bridge.git
cd opencode-whatsapp-bridge
npm ci
npm run build
```

Configure as variáveis de ambiente (veja `.env.example` e a tabela abaixo) e suba o bridge:

```bash
npm run dev        # desenvolvimento (tsx watch)
# ou, após o build:
node dist/index.js
```

## Configuração

Todas as variáveis (defaults em `src/config.ts`; exemplo completo em `.env.example`):

| Variável | Default | Obrigatória | Descrição |
|---|---|---|---|
| `WAHA_URL` | `http://127.0.0.1:3000` | não | URL base da WAHA. |
| `WAHA_API_KEY` | — | **sim** | API key da WAHA (header `X-Api-Key`). |
| `WAHA_SESSION` | `bridge` | não | Nome da sessão WhatsApp na WAHA. |
| `GROUP_NAME` | `IA` | não | Nome do grupo alvo, resolvido para JID no boot via WAHA. |
| `GROUP_JID` | — | não | Override manual do JID do grupo (deve terminar em `@g.us`). Vazio + `GROUP_NAME` presente → resolve no boot. |
| `OWNER_JIDS` | — | no modo `ask` | JIDs/números dos donos, separados por vírgula (`numero@s.whatsapp.net` ou `@lid`). Só dono aprova e usa comandos. |
| `BOT_NAME` | `OpenCode` | não | Nome exibido nas perguntas de permissão no WhatsApp. |
| `BOT_JID` | — | recomendado | JID do bot (número puro ou JID). Necessário para multi-chat e anti-eco do self-chat. |
| `OPENCODE_URL` | `http://127.0.0.1:4096` | não | URL do `opencode serve`. |
| `OPENCODE_DIRECTORY` | — | não | Diretório de trabalho das sessões OpenCode. |
| `OPENCODE_USERNAME` / `OPENCODE_PASSWORD` | — | recomendado | Basic auth do `opencode serve`. |
| `PERMISSION_MODE` | `ask` | não | `ask` \| `deny-all` \| `allow`. |
| `PERMISSION_TIMEOUT_MS` | `60000` | não | Timeout da pergunta; expirou = reject. |
| `DB_PATH` | `~/.local/share/wa-bridge/bridge.sqlite3` | não | Banco SQLite (regras SEMPRE, chats, donos). |
| `RATE_LIMIT_PER_MIN` | `10` | não | Mensagens/min do dono; excedente ignorado com aviso. |
| `LOG_LEVEL` | `info` | não | Nível de log. |
| `BRIDGE_WEBHOOK_TOKEN` | vazio | recomendado | Se setado, exige header `X-Bridge-Token` no webhook (configure `WHATSAPP_HOOK_CUSTOM_HEADERS` na WAHA). |
| `QR_LIVE_PORT` | `8933` | não | Porta da página de QR live (bind sempre `127.0.0.1`). |
| `WAHA_WEBHOOK_PORT` | `8932` | não | Porta do servidor HTTP do bridge que recebe o webhook da WAHA (bind `127.0.0.1`). |

## Uso

### CLI (`wa-bridge`)

```bash
wa-bridge login        # sobe http://127.0.0.1:8933/ com o QR live e aguarda conectar
wa-bridge status       # status do WAHA e do OpenCode
wa-bridge permissions list            # lista regras SEMPRE
wa-bridge permissions revoke <padrão> # revoga regras SEMPRE que casam o padrão (glob simples)
```

### Comandos no WhatsApp (só o dono)

```
/help                          lista os comandos
/status                        status geral
/owners                        lista donos
/add-owner <jid|número>        adiciona dono
/remove-owner <jid|número>     remove dono
/chats                         chats registrados
/add-chat <número> [nome]      registra chat
/remove-chat <número|nome>     remove chat
/groups                        grupos do WhatsApp
/add-group <nome>              registra grupo como chat alvo
/remove-group <nome>           remove grupo
/permissions                   lista regras SEMPRE
/revoke [padrão]               revoga regra SEMPRE
/reload                        recarrega a sessão do chat (contexto novo)
```

### Aprovação no grupo

Quando o agente pede permissão, chega algo como:

> 🔐 **OpenCode** quer executar `shell`: `rm -rf ./build`
> Responda SIM / NÃO / SEMPRE (60s)

- **SIM** → aprova só esta vez.
- **SEMPRE** → grava regra no SQLite (ex.: `[shell] rm -rf ./build`); próximas idênticas são auto-aprovadas. Revogue com `/revoke <padrão>`.
- **NÃO** (ou silêncio até o timeout) → rejeita.

## Mídia

O bridge aceita mídia enviada pelo WhatsApp e a entrega ao OpenCode como
**arquivo em disco + instrução textual no prompt** (o servidor 2.4.4 aceita
apenas `{text}` no POST /prompt — detalhes em `docs/architecture.md`).

**Tipos suportados:** `image/*`, `audio/*`, `video/*` e `application/pdf`.
Outros mimetypes recebem uma mensagem explicando os tipos aceitos.

**Como funciona:**
1. Mensagem com mídia passa pelas MESMAS regras de sempre (dono/chat-only,
   `PERMISSION_MODE`, dedupe, rate limit) — mídia nunca pula permissões.
2. O bridge baixa o arquivo via WAHA (`GET /api/files`) e grava em
   `MEDIA_TMP_DIR` (default: `tmp/` ao lado do `DB_PATH`).
3. Vídeo: o bridge extrai até `MEDIA_VIDEO_FRAMES` keyframes com ffmpeg
   (ffmpeg precisa estar no PATH; sem ele, mensagem clara de erro).
4. O prompt ganha um addendum textual com o(s) caminho(s) do(s) arquivo(s)
   e o mimetype — o agente OpenCode lê do disco.
5. Após o ciclo (resposta, timeout ou erro), os arquivos são apagados.

**Limites e envs:** `MEDIA_MAX_MB` (default 20; excedente → mensagem de
limite), `MEDIA_TMP_DIR`, `PROMPT_MEDIA_TIMEOUT_MS` (default 240000),
`MEDIA_VIDEO_FRAMES` (default 3).

**Transcrição de áudio local (opcional, whisper.cpp):**
áudio pode ser transcrito localmente com [whisper.cpp](https://github.com/ggml-org/whisper.cpp) — sem
nenhuma API externa (o conteúdo do áudio nunca sai da máquina). Pipeline:
download → `ffmpeg -ar 16000 -ac 1` → `whisper-cli` → texto entra no prompt
como `[Áudio recebido, transcrição: "..."]`. Se a transcrição falhar, o
agente recebe instrução explícita de avisar que não conseguiu ouvir (nunca
silêncio). Desligada por padrão (`WHISPER_ENABLED=0`).

Requisitos:
- binário `whisper-cli` compilado (testado com v1.9.x);
- modelo `.ggml` baixado (recomendado: `ggml-small-q5_1.bin`, ~182 MB —
  bom equilíbrio qualidade/velocidade para PT-BR);
- ffmpeg no PATH.

Envs: `WHISPER_ENABLED` (default `0`; `1`/`true` liga), `WHISPER_BIN`
(caminho do `whisper-cli`), `WHISPER_MODEL` (caminho do `.ggml`),
`WHISPER_TIMEOUT_MS` (default 120000), `WHISPER_LANGUAGE` (default `pt`).
Exemplo: `WHISPER_ENABLED=1 WHISPER_BIN=~/Code/whisper.cpp/build/bin/whisper-cli
WHISPER_MODEL=~/.local/share/wa-bridge/models/ggml-small-q5_1.bin`.

**Limitações conhecidas:**
- Áudio sem whisper: o bridge envia o arquivo e instrui o agente a
  transcrever SE ele tiver capability para isso; não há transcrição
  garantida nesse caminho.
- Vídeo: frames são keyframes em ordem de aparição, sem timestamp exato
  por frame; vídeos muito curtos podem gerar 1 frame.
- Qualquer falha (download, tamanho, tipo, ffmpeg) responde com mensagem
  explícita no chat — o bridge nunca fica em silêncio.

## ⚠️ Segurança — leia antes de usar

- **Fail-closed por design**: sem resposta dentro do timeout, a permissão é **rejeitada**. É isso que garante que um WhatsApp fora do ar nunca vire "aprova tudo".
- **`PERMISSION_MODE=allow` desliga TODA aprovação humana.** Use só em ambiente descartável.
- **Regras SEMPRE genéricas auto-aprovam tudo.** Uma regra como `bash *` (ou padrões muito largos) remove o elo humano. Prefira padrões específicos e revise com `/permissions`.
- **O ruleset do agente no OpenCode é o elo real de segurança.** O bridge é uma camada de conveniência de aprovação — o que define o que pede permissão é a config do agente/servidor. Não trate o bridge como sandbox.
- Por padrão tudo escuta em `127.0.0.1`. Não exponha o webhook do bridge, a página de QR ou a WAHA para a rede. Veja [SECURITY.md](SECURITY.md).

## Known limitations

- **Automação/agendador:** quando o agente é acionado por automação (scheduler/cron, fora do ciclo prompt→resposta do bridge), o prompt cru é entregue **sem as partes/attachments** — o bridge não consegue repassar attachments nesse caminho (issue aberta).
- **`/chats` exige store na WAHA:** o endpoint `/chats` da WAHA só funciona com o **store configurado**; a resolução `GROUP_NAME` → JID feita no boot depende dele. Sem store, configure `GROUP_JID` manualmente.
- **WhatsApp não-oficial:** a WAHA (modo NOWEB) usa o protocolo web do WhatsApp de forma **não-oficial** — há risco real de **ban do número**. Use um número dedicado e rode tudo local (WAHA, bridge e `opencode serve` em `127.0.0.1`).

## Documentação

- [docs/architecture.md](docs/architecture.md) — contratos técnicos (env, tipos, HTTP da WAHA e do OpenCode, regras de grupo).
- [SECURITY.md](SECURITY.md) — modelo de ameaças e como reportar vulnerabilidades.
- [CONTRIBUTING.md](CONTRIBUTING.md) — como contribuir.

## Licença

[MIT](LICENSE) — © 2026 Vicente
