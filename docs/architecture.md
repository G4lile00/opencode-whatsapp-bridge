# Arquitetura e contratos técnicos

Referência técnica do bridge: configuração, tipos compartilhados e contratos HTTP com a WAHA e com o OpenCode. Mudanças aqui devem vir acompanhadas dos ajustes correspondentes em `src/`.

## Stack

Node 24 (ESM) + TypeScript · deps runtime: `@opencode-ai/sdk@^1.19`, `better-sqlite3`, `pino`, `commander` · dev: `vitest`, `tsx`, `typescript`, `@types/better-sqlite3`.

Scripts: `npm run test` (vitest), `npm run build` (tsc), `npm run lint` (eslint flat + typescript-eslint).

## Visão geral

```
Grupo WhatsApp ⇄ WAHA (local, X-Api-Key) ⇄ Bridge (Node/TS: webhook :8932 + SQLite + QR live :8933) ⇄ opencode serve (Basic auth, eventos permission)
```

Componentes principais em `src/`:

| Módulo | Responsabilidade |
|---|---|
| `config.ts` | Leitura/validação das envs (falha no startup com `ConfigError` nomeando a variável). Sem dotenv: lê `process.env` direto. |
| `types.ts` | Tipos compartilhados (abaixo). |
| `waha-client.ts` | Cliente HTTP da WAHA; resolução do grupo alvo por nome (`resolveGroupJid`, via `GET /api/{session}/chats?limit=100`); `listChats()`. |
| `bridge.ts` | Orquestração: mensagens recebidas → classificação → prompt/permissão → resposta. |
| `permissions.ts` | Fluxo ask/SIM/NÃO/SEMPRE + timeout fail-closed; regras SEMPRE do store. |
| `store.ts` | SQLite: regras SEMPRE, donos, chats, sessões, **log `messages`** (rag-historico W5). |
| `message-log.ts` | Log de mensagens + push resiliente ao history (rag-historico W5/W6). Falha de store/push NUNCA derruba o fluxo do WhatsApp. |
| `sent-ids.ts` | Anti-eco por id de mensagem (`classifyFromMe` — fonte única). |
| `commands.ts` | Comandos `/` no WhatsApp (só dono). |
| `cli.ts` | `wa-bridge login \| status \| permissions`. |
| `qrlive.ts` | Página local de login com QR (bind `127.0.0.1`). |

## Env / config (src/config.ts)

```
WAHA_URL=http://127.0.0.1:3000
WAHA_API_KEY=            # obrigatória
WAHA_SESSION=bridge     # nome da sessão WhatsApp na WAHA (default: bridge)
WAHA_WEBHOOK_PORT=8932   # server HTTP do bridge, bind 127.0.0.1, só para receber webhook do WAHA
GROUP_NAME=IA            # grupo alvo; resolvido nome→JID no boot
GROUP_JID=               # override manual (termina em @g.us); vazio + GROUP_NAME → resolve no boot
OWNER_JIDS=              # lista separada por vírgula: número ou LID (ex: SEU_NUMERO@s.whatsapp.net,SEU_LID@lid)
BOT_JID=                 # JID do bot; necessário para multi-chat/anti-eco de self-chat
BOT_NAME=OpenCode        # nome exibido nas perguntas de permissão (default: OpenCode)
OPENCODE_URL=http://127.0.0.1:4096
OPENCODE_DIRECTORY=      # diretório de trabalho do OpenCode (opcional)
OPENCODE_USERNAME= / OPENCODE_PASSWORD=   # Basic auth no opencode serve
PERMISSION_MODE=ask      # ask | deny-all | allow
PERMISSION_TIMEOUT_MS=60000
DB_PATH=~/.local/share/wa-bridge/bridge.sqlite3
RATE_LIMIT_PER_MIN=10
LOG_LEVEL=info
BRIDGE_WEBHOOK_TOKEN=    # vazio = webhook sem validação; com valor, exige X-Bridge-Token
QR_LIVE_PORT=8933
HISTORY_URL=             # base do serviço opencode-history (ex.: http://127.0.0.1:8790); vazio = push DESATIVADO (default)
```

Config inválida (API key vazia, `PERMISSION_MODE` inválida, `ask` sem `OWNER_JIDS`, `GROUP_JID` malformado, grupo sem nome e sem JID) → erro claro no startup.

Notas de validação:

- `GROUP_JID` vazio/placeholder é aceito quando `GROUP_NAME` está presente — quem valida a resolução nome→JID é o boot (`resolveGroupJid`, `waha-client.ts`). Ambos vazios → rejeita. JID presente e malformado (sem `@g.us`) → rejeita sempre.
- JIDs/números são normalizados para a **user part** (antes do `@`): cobre `@s.whatsapp.net` e `@lid`. Self-chat ("message yourself") = user parts iguais entre `BOT_JID` e o chat.
- Boot com chats registrados no store e `BOT_JID` vazio loga WARN e segue (modo monousuário legado).

## Tipos compartilhados (src/types.ts)

```ts
export type PermissionMode = "ask" | "deny-all" | "allow";
export type InboundMessage = { id: string; chatJid: string; senderJid: string; fromMe: boolean; text: string; timestamp: number };
export type OutboundMessage = { chatJid: string; text: string };
export type AlwaysRule = { tool: string; pattern: string };  // glob simples, ex: "git *"
export type PermissionDecision = "once" | "always" | "reject";
export type PermissionEvent = { permissionID: string; sessionID: string; action: string; resources: string[]; save?: string[] };
```

## Contrato OpenCode (validado ao vivo: opencode 2.4.4 + SDK 1.19.6)

- **Auth**: Basic (usuário/senha via `OPENCODE_USERNAME`/`OPENCODE_PASSWORD`). O bridge SEMPRE manda Basic.
- **Sessão com ruleset**: criar sessão via **HTTP cru** (o SDK 1.19.6 não aceita): `POST /api/session` com `permissions: [{ action: "*", resource: "*", effect: "ask" }]` (`deny-all` → `"deny"`; `allow` → `"allow"`).
- **Evento de permissão**: `permission.asked` (SSE), payload em `data`: `{ id, sessionID, action: "shell", resources: ["<comando>"], save: ["echo *"], source: { type: "tool", messageID, id: callID } }`.
- **Responder**: `POST /api/session/{sid}/permission/{rid}/reply` com body `{ decision: "once" | "always" | "reject" }` → 204. SIM=once, SEMPRE=always (persistido no store), NÃO/timeout=reject.
- **Stream de eventos é GLOBAL** (inclui sessões de CLI local) — o bridge filtra por `sessionID` das sessões que ele criou.
- O SDK `@opencode-ai/sdk` 1.19.6 está dessincronizado do servidor 2.4.4 (rotas antigas, body keys erradas) — usar HTTP cru para tudo, exceto `event.subscribe`.

## Contrato WAHA (HTTP)

- Base: `WAHA_URL`, header `X-Api-Key: WAHA_API_KEY`. Sessão: `WAHA_SESSION`.
- **Enviar**: `POST /api/sendText` `{ session, chatId, text }`. A resposta é um `WAMessage` com `id` no topo — o bridge grava todo id devolvido em `SentIds.record` (chunking pode devolver N ids).
- **Receber**: webhook `POST http://127.0.0.1:{WAHA_WEBHOOK_PORT}/webhooks/waha` — eventos `message` (configurar na WAHA `WHATSAPP_HOOK_URL` + `WHATSAPP_HOOK_EVENTS=message,session.status`; **não existe** `WAHA_WEBHOOK_GLOBAL_*`).
  - Normalização para `InboundMessage`: o payload varia entre engines — aceitar `from`/`payload.from` como chatJid; remetente em `payload._data.participant` OU `payload.sender`; `fromMe` em `payload.fromMe` OU `payload._data.key?.fromMe`. Casar remetente por sufixo de JID: `numero@s.whatsapp.net` OU `@lid`.
  - Com `BRIDGE_WEBHOOK_TOKEN` setado, exigir header `X-Bridge-Token` igual (403 divergindo — a WAHA retenta). Configure junto com `WHATSAPP_HOOK_CUSTOM_HEADERS` na WAHA.
- **QR**: `GET /api/{session}/auth/qr` (`Accept: application/json` → `{mimetype, data}` base64; `?format=raw` → `{value}`). Expira rápido → refetch periódico na página de QR live e em `session.status=SCAN_QR_CODE`.
- **Chats**: `GET /api/{session}/chats?limit=100` (não existe `GET /api/chats` sem session). Usado por `resolveGroupJid` e `listChats()` (mantém grupos `@g.us` e chats com nome).
- **Health**: `GET /api/sessions/{session}` → `status` ∈ `WORKING | SCAN_QR_CODE | FAILED | ...`.

## Fluxo de mídia (feat/media)

```
webhook WAHA (message/message.any)
  → normalizeMessage (src/waha-client.ts): hasMedia/mimetype/filename/size
    + media.url (payload.media.url) → InboundMessage.media? (opcional)
    caption vira `text`; sem caption → rótulo "[imagem] (<mimetype>)"
  → bridge (src/bridge.ts): regras de SEMPRE primeiro (dono/chat-only,
    dedupe, anti-eco, rate limit) — mídia NUNCA pula permissão
  → prepareMedia: MediaService.saveForPrompt (src/media.ts)
      checa tipo suportado (image/*, audio/*, video/*, application/pdf)
      → WahaClient.downloadMedia (GET /api/files?file=…, X-Api-Key,
        MEDIA_MAX_MB com checagem em content-length E bytes, timeout
        dedicado 30s) → grava MEDIA_TMP_DIR/media-<uuid>.<ext>
      vídeo: extractVideoKeyframes (ffmpeg, `-skip_frame nokey`,
        `-fps_mode vfr` — o 8.x removeu `-vsync`) → media-<uuid>-frame-N.jpg
  → prompt: POST /api/session/{id}/prompt {text} — texto original +
    addendum textual (mediaPromptAddendum) com caminho(s) e mimetype;
    timeout PROMPT_MEDIA_TIMEOUT_MS (prompt recebe opts.timeoutMs)
  → resposta via SSE (session.text.ended + session.execution.succeeded)
  → finally: MediaService.cleanup (só apaga media-<uuid>… DENTRO de tmpDir)

Fallbacks (nunca silenciosos): tipo não suportado / limite excedido /
falha de download / ffmpeg ausente / serviço de mídia não injetado →
mensagem explícita no chat de origem e SEM prompt.
```

**Decisão do anexo (A3, por evidência):** o opencode 2.4.4 aceita apenas
`{text}` no POST /prompt (spike A1 do MVP + lição DevMemory
`opencode-sse-prompt-contract`); não há contrato verificável de parte
`file`/dataURL via HTTP cru — e o SDK está dessincronizado. Anexo escolhido:
**arquivo em MEDIA_TMP_DIR + instrução no prompt** (o agente lê do disco).
Se uma versão futura do servidor expor contrato de partes de imagem, o ponto
de troca é `mediaPromptAddendum` + `prepareMedia` (bridge).

**Envs novas:** `MEDIA_MAX_MB` (20), `MEDIA_TMP_DIR`
(default `<dir do DB_PATH>/tmp`), `PROMPT_MEDIA_TIMEOUT_MS` (240000),
`MEDIA_VIDEO_FRAMES` (3).

**Áudio com transcrição local (WHISPER_ENABLED=1, opcional):** no
`saveForPrompt`, mimetype `audio/*` passa por `transcribeAudio`
(src/media.ts): `ffmpeg -y -i <audio> -ar 16000 -ac 1` → `media-<uuid>-pcm.wav`
→ `whisper-cli -m <model> --language <lang> --output-txt -of <base>-pcm <wav>`
→ `media-<uuid>-pcm.txt`, truncado a 4000 chars com marcador
`[transcrição truncada]`. Cache simples: se o `.txt` já existe para o mesmo
áudio, reaproveita (não re-spawna). Sucesso → `att.transcription` e o
addendum vira `[Áudio recebido, transcrição: "..."]`. Falha (binário/modelo
ausente, timeout SIGKILL, saída vazia) → `att.transcriptionError` e o
addendum instrui o agente a avisar que não conseguiu ouvir (fallback
explícito, nunca silêncio) — a transcrição é best-effort e NUNCA derruba o
ciclo do prompt. Com `WHISPER_ENABLED=0` (default), o addendum antigo de
áudio (pede transcrição ao agente) é preservado e nenhum processo é spawnado.
Cleanup: os arquivos `-pcm.wav`/`-pcm.txt` seguem o padrão `media-<uuid>…`
e o guard `MEDIA_BASENAME` os aceita — apagados junto com o anexo.
Envs: `WHISPER_ENABLED` (0), `WHISPER_BIN`, `WHISPER_MODEL`,
`WHISPER_TIMEOUT_MS` (120000), `WHISPER_LANGUAGE` (pt).

## Log de mensagens (rag-historico, W5/W6)

Tabela `messages` no store (SQLite): `id, timestamp, direction (inbound|outbound), sender, chat, text (truncado a 64 KB), session_id, media_metadata (JSON)`.

- **Inbound** logado no `handleMessage` DEPOIS do dedupe (não duplica a entrega dupla `message`+`message.any` do WAHA) e DEPOIS do anti-eco (eco do bot não vira inbound) e ANTES dos filtros de chat/dono (TODO inbound real entra no log). `session_id` é o mapeamento atual do chat — no 1º prompt ainda não existe sessão (criada na fila), então pode ir sem `session_id`.
- **Outbound** logado no `sendTo` — PONTO ÚNICO de saída do bridge (respostas, perguntas de permissão, comandos, fallbacks); o caminho prompt→resposta passa o `session_id` explícito.
- `media_metadata` (inbound): `{mimetype, filename?, size?}` + `{quotedMedia, quotedMimetype?}` quando é reply a mídia.
- **Push ao history** (`POST {HISTORY_URL}/messages`, payload `{source:"whatsapp", timestamp, session_id?, sender?, chat, text, media_metadata?}`): fila em memória (5000, drop-oldest), POST sequencial com timeout 5 s; history fora do ar = warn + mensagem retida para retry automático (próxima mensagem/final flush no stop). `HISTORY_URL` vazio (default) = push desativado; log no SQLite continua.

## Regras de grupo

- Multi-chat: processa o grupo alvo + chats registrados no store + self-chat do dono. Sem `BOT_JID`, chats registrados são descartados (modo monousuário legado).
- **Execução só por dono** (`OWNER_JIDS` + donos do store, normalizando número↔LID). Não-dono: texto vai para buffer de contexto, nunca vira prompt nem decisão.
- `fromMe=true` → ignorar (anti-eco por id via `SentIds`; fallback: classificação por chatJid == self-chat).
- Subagentes: a permissão do subagente propaga para o fluxo de ask e a pergunta no grupo mostra **quem** pediu.
- Dedupe de mensagens e rate limit (`RATE_LIMIT_PER_MIN`) — excedente ignorado com aviso 1x por minuto.

### Comandos `/` (só dono)

`/help` · `/status` · `/owners` · `/add-owner <jid|número>` · `/remove-owner <jid|número>` · `/chats` · `/add-chat <número> [nome]` · `/remove-chat <número|nome>` · `/groups` · `/add-group <nome>` · `/remove-group <nome>` · `/permissions` · `/revoke [padrão]` · `/reload`

`/reload` apaga o mapping chat→sessão no store DENTRO da fila de prompts (depois dos jobs já enfileirados, que usam a sessão antiga); o próximo prompt cria sessão nova no OpenCode — útil quando agentes em `~/.config/opencode/agents/*.md` mudaram (sessões abas mantêm o system prompt antigo).

## Fluxo de permissão (modo ask)

1. Boot: resolve `GROUP_NAME` → JID, valida envs, abre store, conecta ao OpenCode (sessão com ruleset `ask`).
2. Evento `permission.asked` → pergunta postada no grupo (ou auto-resposta se casar regra SEMPRE no store).
3. Resposta do dono no grupo → `POST .../reply {decision}` → 204.
4. Timeout (`PERMISSION_TIMEOUT_MS`) → `reject` (**fail-closed**).
