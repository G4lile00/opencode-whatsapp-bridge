# Security Policy

## Modelo de ameaças

O bridge conecta três serviços **locais** e trata o grupo WhatsApp como superfície de aprovação humana:

```
WAHA ──webhook──▶ Bridge ◀──SSE/HTTP── opencode serve
  :3000           :8932 / :8933          :4096
 (127.0.0.1)       (127.0.0.1)          (127.0.0.1)
```

### Superfície e confiança

| Superfície | Risco | Mitigação |
|---|---|---|
| Webhook do bridge (`:8932`) | Qualquer processo local pode postar mensagens forjadas como se viessem da WAHA | Bind `127.0.0.1`; `BRIDGE_WEBHOOK_TOKEN` (header `X-Bridge-Token`) — **recomendado** |
| Página de QR live (`:8933`) | Quem abrir a página pode assumir a sessão WhatsApp | Bind `127.0.0.1`; use só durante o login |
| WAHA (`:3000`) | Controle total da sessão WhatsApp (enviar mensagens, ler chats) | Mantenha local; **WAHA escutando em `*:3000` é risco conhecido** — não exponha |
| `opencode serve` (`:4096`) | Quem chama a API executa no host | Bind local + Basic auth (`OPENCODE_USERNAME`/`OPENCODE_PASSWORD`) |
| Grupo WhatsApp | **Aprovação social**: alguém no grupo pode responder "SIM" | Só respostas de **donos** registrados no store são aceitas; não adicione estranhos ao grupo |

### Quem pode aprovar

Apenas **donos** (store, `OWNER_JIDS` inicial + `/add-owner`). Mensagens de não-donos nunca viram prompt nem decisão — vão só para o buffer de contexto.

## Ressalvas duras

1. **`PERMISSION_MODE=allow` desliga TODA aprovação humana.** O agente executa sem perguntar. Nunca use em máquina com dados que você não pode perder.
2. **Regras SEMPRE genéricas auto-aprovam tudo.** Uma regra como `bash *` transforma "sempre perguntei" em "nunca pergunto mais". Prefira padrões específicos e audite com `/permissions` / `wa-bridge permissions list`.
3. **O ruleset do agente no OpenCode é o elo real de segurança.** O bridge só transporta e registra decisões; o que define o que exige permissão é a configuração do agente no OpenCode. O bridge **não** é sandbox.
4. **Timeout = reject (fail-closed).** WhatsApp offline, grupo sem resposta, bridge reiniciando — tudo rejeita. Não "conserte" isso elevando o timeout a valores que esvaziem a proteção.
5. **Bind `127.0.0.1` por padrão em todos os serviços do bridge.** Se precisar trocar, entenda que está expondo controle de execução no seu host.

## Como reportar uma vulnerabilidade

**Não abra issue pública.**

1. Preferível: **GitHub Security Advisory** ("Report a vulnerability" na aba *Security* do repositório).
2. Alternativa: e-mail para `security@SEU-DOMINIO.example` (placeholder — substitua pelo contato real do mantenedor).

Inclua: versão/commit, passos de reprodução, impacto. Resposta esperada em até 7 dias; divulgação coordenada após correção.

## Escopo

Dentro do escopo: bypass de aprovação, aceitação de decisões de não-donos, validação insuficiente do webhook, vazamento de segredos em logs, SSRF via configuração.

Fora do escopo: vulnerabilidades da WAHA, do OpenCode ou do WhatsApp em si (reporte aos projetos respectivos); ataques que exijam acesso local já equivalente a execução de código na máquina.
