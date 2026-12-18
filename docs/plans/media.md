# Plano — suporte a mídia (WAHA ⇄ OpenCode)

Branch: `feat/media`. Envs novas: `MEDIA_MAX_MB` (20), `MEDIA_TMP_DIR`
(default: `tmp/` ao lado do `DB_PATH`), `PROMPT_MEDIA_TIMEOUT_MS` (240000),
`MEDIA_VIDEO_FRAMES` (3).

Invariantes não negociáveis:
- Prompt continua `POST /api/session/{id}/prompt {text}` (HTTP cru, sem SDK) —
  lição registrada em DevMemory (`licoes/opencode-sse-prompt-contract.md`).
- Mídia é CONTEÚDO do prompt; nenhum caminho pula
  GroupPermissionHandler/PERMISSION_MODE (fail-closed preservado).
- Fallbacks NUNCA silenciosos: toda falha vira mensagem no chat.
- Nada de dados reais do dono em código/docs/testes.

## Fases

| Fase | O quê | Status | Aceite |
| --- | --- | --- | --- |
| 0 | Este plano | feito | arquivo versionado |
| A1 | Normalização de mídia no webhook (`InboundMessage.media?`) | feito | testes com/sem mídia, caption, tipos variados |
| A2 | `WahaClient.downloadMedia` (GET /api/files) + `MediaTooLargeError` | feito | teste de contrato mockado; limite MEDIA_MAX_MB |
| A3 | Anexo ao OpenCode: decisão por evidência | feito (via arquivo em tmp + instrução no prompt) | decisão documentada em docs/architecture.md; spike/contrato registrado |
| A4 | Fluxo no bridge: mídia aprovada nas regras → prompt com anexo; timeout maior (`PROMPT_MEDIA_TIMEOUT_MS`) | feito | teste do fluxo com mock de OpenCodeClient + WahaClient |
| A5 | Fallbacks com mensagem clara (download, tamanho, tipo não suportado) | feito | teste por fallback |
| A6 | Limpeza de tmp pós-ciclo (randomUUID + guard anti path traversal) | feito | teste da limpeza |
| A7 | Áudio: via arquivo + instrução de transcrição ao agente | feito (limitação documentada) | teste; README documenta limitação |
| A8 | Vídeo: N keyframes via ffmpeg → imagens (A3) | feito | teste condicional (pula sem ffmpeg); erro claro se ausente |
| A9 | README/architecture/SECURITY/.env.example/config | feito | npm test/build/lint verdes |

Tipos suportados (definidos em `src/media.ts`): `image/*`, `audio/*`,
`video/*`, `application/pdf`. Demais mimetypes → mensagem explicando.
