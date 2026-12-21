// Bridge core (B3): filtro de grupo, dono, anti-eco, fila por sessão,
// prompt → resposta no grupo. Caminho crítico do MVP.
//
// Divergências SDK 1.19.6 encontradas (confirmar no spike A1, docs/architecture.md):
// 1. `SessionCreateData.body` NÃO tipa campo `permission` — o formato
//    `permission: [{permission:"*",pattern:"*",action}]` dos contratos não
//    existe tipado no body de session.create do SDK 1.19.6 (só existe
//    `permission` tipado em config/agent: `{"bash": action, ...}`).
//    O bridge NÃO decide isso: recebe um OpenCodeClient injetado e passa a
//    action desejada; quem implementa o cliente real (integração com SDK)
//    resolve o campo certo. Teste do SDK real é responsabilidade do A1.
// 2. Evento de permissão no SDK é `permission.updated` (não `permission.asked`).
//    A interface PermissionHandler mantém o nome do contrato; B4 adapta.
import type { Logger } from "pino";

import { parseDecision } from "./decisions.js";
import { isSelfChat, type Config } from "./config.js";
import type { BridgeStore } from "./store.js";
import { SentIds, classifyFromMe as classifyFromMeSentIds, type FromMeClass as SentFromMeClass } from "./sent-ids.js";
import type { InboundMessage, PermissionDecision, PermissionEvent, PermissionMode } from "./types.js";
import {
  MediaService,
  mediaFallbackMessage,
  mediaPromptAddendum,
  MediaUnsupportedError,
  type MediaAttachment,
} from "./media.js";
import { MediaTooLargeError } from "./waha-client.js";
import type { MessageLogger } from "./message-log.js";

// ---- Contratos de injeção (implementados por outros módulos) ----

/** Ação de permissão enviada na criação da sessão, conforme PERMISSION_MODE. */
export type PermissionAction = "ask" | "deny" | "allow";

/** Partes de prompt/resposta (subconjunto do SDK relevante ao bridge). */
export type PromptPart = { type: string; text?: string; ignored?: boolean };

/**
 * Cliente OpenCode injetável. A implementação real (SDK 1.19.x) vive fora
 * deste módulo; fakes cobrem os testes. Ver comentário de cabeçalho sobre
 * o campo `permission` no session.create.
 */
export interface OpenCodeClient {
  createSession(opts: { permissionAction: PermissionAction; directory?: string }): Promise<{
    sessionID: string;
  }>;
  /**
   * Envia parts de texto; retorna as parts da resposta do assistente.
   * `opts.timeoutMs` (feat/media): sobrescreve o timeout do construtor
   * (prompt com mídia usa PROMPT_MEDIA_TIMEOUT_MS, maior).
   */
  prompt(
    sessionID: string,
    parts: Array<{ type: "text"; text: string }>,
    opts?: { timeoutMs?: number },
  ): Promise<PromptPart[]>;
  /**
   * Opcional: registra sessionID como "própria" no cliente real (filtro do
   * stream SSE global). Usado no REUSO de sessão persistida no store — após
   * restart, sem isso todo permission.asked da sessão real é descartado e a
   * sessão trava em busy (bug pós-E2E 2026-12-18).
   */
  markOwnSession?(sessionID: string): void;
}

/** Adapter de canal (implementado por waha-client.ts, B2). */
/**
 * Resultado opcional de um envio: id(s) da(s) mensagem(ns) criadas no WAHA
 * (POST /api/sendText retorna WAMessage com `id` — fonte 2026.11.1). Aditivo
 * e backward-compatible: adapters antigos podem continuar devolvendo void.
 */
export type SendResult = { id?: string; ids?: string[] };

export interface ChannelAdapter {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Chunking é responsabilidade do adapter; retorno com ids é opcional. */
  sendMessage(chatJid: string, text: string): Promise<SendResult | void>;
  onMessage(cb: (msg: InboundMessage) => void): void;
}

/** Módulo de permissões (implementado por permissions.ts, B4). */
export interface PermissionHandler {
  /** Chamada quando OpenCode emite permission.asked; resolve com a decisão humana ou "reject" no timeout. */
  onPermissionAsked(ev: PermissionEvent): Promise<PermissionDecision>;
  /** Chamada pelo bridge quando o dono manda mensagem que não é prompt comum (SIM/NÃO, "/..."). */
  onOwnerMessage(text: string): void;
  /**
   * Opcional: true quando há pergunta de permissão pendente. Enquanto pendente,
   * TODO texto do dono vai para onOwnerMessage (durante a pergunta tudo é
   * resposta potencial). Se ausente/false, o bridge roteia apenas decisões
   * (sim/não/nao, case-insensitive) e comandos "/". Divergência a repassar:
   * permissions.ts precisa implementar este método.
   */
  hasPending?(): boolean;
}

export type BridgeHandle = {
  stop(): Promise<void>;
  /**
   * /reload: recarrega a sessão do chat — roda NA CADEIA DA FILA de prompts,
   * ou seja, só executa depois dos prompts já enfileirados (que usam a sessão
   * antiga). O PRÓXIMO prompt cria sessão nova (ensureSession não acha o
   * mapping → createSession). Retorna a confirmação para o router de comandos.
   */
  reloadSession(chatJid: string): Promise<string>;
};

// ---- Helpers ----

/** Parte local de um JID (antes do @): "123@s.whatsapp.net" → "123". */
function jidUser(jid: string): string {
  return jid.split("@")[0] ?? "";
}

/**
 * Casa o remetente contra a lista de donos aceitando as duas formas do
 * contrato (número@s.whatsapp.net OU número@lid): igualdade exata de JID
 * ou mesma parte local (número/LID), independente do domínio.
 */
export function isOwner(senderJid: string, ownerJids: readonly string[]): boolean {
  const senderUser = jidUser(senderJid);
  return ownerJids.some((owner) => owner === senderJid || jidUser(owner) === senderUser);
}

// ---- Roteamento multi-chat (ciclo 2, passo A3) ----

/** Classificação do chat de origem de uma mensagem. */
export type ChatClass =
  | "grupo-alvo"      // chatJid === GROUP_JID (grupo "IA")
  | "self-chat"       // "message yourself": chat do próprio número do bot
  | "chat-registrado" // chat 1:1 ou grupo registrado no store (listChats)
  | "desconhecido";   // não-alvo, não-registrado → descartar com log

/**
 * Classifica o chat de origem. Sem `botJid` na config, multi-chat está
 * DESLIGADO (contrato do ciclo 2): self-chat nunca casa e `registered`
 * chega vazio → tudo que não é o grupo-alvo vira "desconhecido"
 * (comportamento atual preservado).
 */
export function classifyChat(
  chatJid: string,
  opts: { groupJid: string; botJid?: string; registered?: readonly string[] },
): ChatClass {
  if (chatJid === opts.groupJid) return "grupo-alvo";
  if (opts.botJid !== undefined && opts.botJid !== "" && isSelfChat(chatJid, opts.botJid)) {
    return "self-chat";
  }
  if (opts.registered?.includes(chatJid)) return "chat-registrado";
  return "desconhecido";
}

/**
 * Contexto passado ao router de comandos do dono (commands.handleCommand).
 * Shape compatível com src/commands.ts (CommandContext do dev B) — o gestor
 * pode injetar AdminCommands direto em startBridge.
 */
export type CommandContext = { chatJid: string; senderJid: string; isOwner: boolean };

/** Resultado do router de comandos (contrato do ciclo 2, passo B2). */
export type CommandResult = { handled: boolean; reply?: string };

/**
 * Serviço de mídia injetável (feat/media, A4). Pick de MediaService para o
 * bridge não acoplar ao WahaClient (mockável nos testes).
 */
export type MediaBridgeService = Pick<MediaService, "saveForPrompt" | "cleanup">;

/** Chat registrado no store (shape de store.listChats — ciclo 2). */
export type RegisteredChat = { chatJid: string; kind?: string; name?: string };

/** Junta parts de resposta: type "text" não-ignored, trim, ignorando vazias. */
export function extractReplyText(parts: readonly PromptPart[]): string {
  return parts
    .filter((p) => p.type === "text" && !p.ignored && typeof p.text === "string")
    .map((p) => (p.text ?? "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function permissionActionFor(mode: PermissionMode): PermissionAction {
  switch (mode) {
    case "deny-all":
      return "deny";
    case "allow":
      return "allow";
    default:
      return "ask";
  }
}

const OPENCODE_ERROR_TEXT = "Error: failed to reach OpenCode.";


// ---- Dedupe WAHA (bug message + message.any) ----
//
// O WAHA entrega o MESMO payload duas vezes (evento `message` e `message.any`)
// quando ambos estão assinados em WHATSAPP_HOOK_EVENTS → todo prompt chegava
// duplicado ao OpenCode. Ponto escolhido: início do handleMessage (aqui), e não
// no adapter — assim a normalização por engine fica no adapter e o dedupe é
// único para qualquer fonte. Cache em memória, chave = chatJid + id + texto,
// TTL 5 min com purge simples (sem dependência nova).
const DEDUPE_TTL_MS = 5 * 60_000;

export function dedupeKey(msg: InboundMessage): string {
  return `${msg.chatJid}\u0000${msg.id}\u0000${msg.text}`;
}

export class MessageDedupe {
  private readonly seen = new Map<string, number>();

  /** true se já visto dentro do TTL; registra na 1ª vez. */
  isDuplicate(msg: InboundMessage): boolean {
    const now = Date.now();
    for (const [k, t] of this.seen) {
      if (now - t > DEDUPE_TTL_MS) this.seen.delete(k);
    }
    const key = dedupeKey(msg);
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    return false;
  }
}

// ---- Bridge ----

export function startBridge(deps: {
  config: Config;
  store: BridgeStore;
  adapter: ChannelAdapter;
  opencode: OpenCodeClient;
  permissions?: PermissionHandler;
  commands?: { handleCommand(text: string, ctx: CommandContext): Promise<CommandResult> };
  /**
   * Serviço de mídia (feat/media, A4). Implementação real: MediaService
   * (src/media.ts, WahaClient + MEDIA_TMP_DIR). Ausente → mídia recebida
   * vira mensagem "suporte não habilitado" (nunca silêncio).
   */
  media?: MediaBridgeService;
  /** Instância de SentIds (src/sent-ids.ts): `isEcho` classifica o eco no
   *  webhook; `record` é chamado pelo bridge nos ids retornados por cada
   *  sendMessage (resposta, pergunta de permissão, avisos). Ausente = sem
   *  anti-eco por id (classificação cai no fallback chatJid==self-chat). */
  sentIds?: SentIds;
  /**
   * Log de mensagens (rag-historico, W5/W6): grava TODA inbound/outbound no
   * store (tabela messages) e empurra ao history (HISTORY_URL). Ausente =
   * comportamento anterior (sem log) — nunca acopla o bridge ao serviço.
   */
  messageLog?: MessageLogger;
  logger?: Logger;
}): BridgeHandle {
  const { config, store, adapter, opencode, permissions, commands, sentIds, messageLog, logger } = deps;
  const media = deps.media;
  const groupJid = config.groupJid;
  const ownerJids = config.ownerJids;

  // GROUP_JID pode chegar vazio/placeholder quando o resolvedor de
  // GROUP_NAME→JID (waha-client/boot, outro dev) ainda não rodou.
  // Nesse caso o bridge NÃO processa nada — só loga o erro claro.
  function groupResolved(): boolean {
    return groupJid.length > 0 && !/REPLACE_WITH/i.test(groupJid);
  }

  // CONTRATO-CONSUMIDOR (gestor integra no merge): `botJid` é campo NOVO da
  // config (env BOT_JID, ciclo 2 — dono: src/config.ts). Ausente = multi-chat
  // DESLIGADO = comportamento atual (só o grupo "IA").
  const botJid: string | undefined = (config as Partial<Record<"botJid", string>>).botJid;
  const multiChat = botJid !== undefined && botJid !== "";
  // store.listChats() já existe (ciclo 2, commit "store de owners e chats"),
  // mas a leitura continua defensiva para não acoplar o bridge ao store novo
  // em ambientes com store antigo.
  function registeredChats(): string[] {
    if (!multiChat) return [];
    try {
      const list = (store as unknown as { listChats?: () => RegisteredChat[] }).listChats?.();
      return Array.isArray(list) ? list.map((c) => c.chatJid) : [];
    } catch {
      return [];
    }
  }

  // Fila de execução: um prompt roda por vez (serialização por chat).
  let queue: Promise<void> = Promise.resolve();

  // Dedupe de entrega dupla do WAHA (message + message.any).
  const dedupe = new MessageDedupe();

  // Sem injeção: instância vazia (isEcho sempre false → fallback
  // chatJid==self-chat no classificador).
  const sentIdsCache = sentIds ?? new SentIds();

  /**
   * ÚNICO caminho de saída do bridge: envia pelo adapter e registra os ids
   * retornados no cache de enviados (anti-eco por id, ciclo 2). Fake/adapter
   * antigo sem retorno → nada a gravar (fallback chatJid==self-chat).
   */
  async function sendTo(
    chatJid: string,
    text: string,
    opts: { sessionId?: string } = {},
  ): Promise<void> {
    const result: SendResult | void = await adapter.sendMessage(chatJid, text);
    if (result && typeof result === "object") {
      for (const id of result.ids ?? (result.id !== undefined ? [result.id] : [])) {
        sentIds?.record(id);
      }
    }
    // Log de outbound (W5/W6): PONTO ÚNICO de saída do bridge — toda resposta
    // (prompt, pergunta de permissão, comando, fallback) passa aqui.
    messageLog?.logOutbound({ chatJid, text, ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}) });
  }

  // Rate limit: janela fixa por minuto do relógio.
  let windowMinute = -1;
  let windowCount = 0;
  let warnedMinute = -1;

  function underRateLimit(): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== windowMinute) {
      windowMinute = minute;
      windowCount = 0;
    }
    if (windowCount >= config.rateLimitPerMin) {
      if (warnedMinute !== minute) {
        warnedMinute = minute;
        void sendTo(groupJid, `Rate limit: ${config.rateLimitPerMin} msgs/min. Excedentes ignorados.`)
          .catch((err) => logger?.warn({ err }, "falha ao enviar aviso de rate limit"));
      }
      return false;
    }
    windowCount += 1;
    return true;
  }

  /** Sessão POR CHAT de origem (sessions são keyed por chat_jid): grupo, self-chat e chats registrados têm sessão própria, com o MESMO permissionAction. */
  function ensureSession(chatJid: string): Promise<string> {
    const existing = store.getSession(chatJid);
    if (existing) {
      // Sessão reusada do store (restart do bridge): registrar como própria
      // no cliente, senão o filtro do stream SSE descarta TODO
      // permission.asked dessa sessão → pergunta nunca chega ao grupo.
      opencode.markOwnSession?.(existing.sessionId);
      return Promise.resolve(existing.sessionId);
    }
    const opts: { permissionAction: PermissionAction; directory?: string } = {
      permissionAction: permissionActionFor(config.permissionMode),
    };
    if (config.opencodeDirectory !== undefined) opts.directory = config.opencodeDirectory;
    return opencode.createSession(opts)
      .then((created) => {
        store.upsertSession(chatJid, created.sessionID);
        return created.sessionID;
      });
  }

  const EMPTY_REPLY_TEXT = "OpenCode respondeu sem conteúdo de texto — verifique os logs do bridge.";

  /**
   * Contexto de reply (feat/quoted-context-reply): prefixo textual do prompt
   * quando a mensagem do dono é RESPOSTA a outra mensagem. A mídia citada
   * NUNCA é baixada — vai só como indicação textual. Aplicado aos caminhos
   * text E media (sempre presente no prompt da sessão OpenCode).
   */
  function quotedPromptPrefix(quoted: NonNullable<InboundMessage["quoted"]>): string {
    const who = quoted.senderJid !== undefined && quoted.senderJid !== "" ? quoted.senderJid : "desconhecido";
    const body =
      quoted.text !== "" ? `"${quoted.text}"` : "(mensagem citada indisponível ou sem texto)";
    const media = quoted.hasMedia
      ? ` [a mensagem citada continha mídia${quoted.mediaMimetype !== undefined ? `: ${quoted.mediaMimetype}` : ""}]`
      : "";
    return `[Respondendo à mensagem de ${who}: ${body}]${media}\n\n`;
  }

  /** Prompt pronto para a fila: só texto OU texto + anexo de mídia. */
  type PreparedPrompt =
    | { kind: "text"; text: string }
    | { kind: "media"; attachment: MediaAttachment; promptText: string };

  /**
   * Mídia (feat/media, A4/A5): prepara o prompt ANTES de enfileirar. A mídia
   * chega aqui só DEPOIS das regras de permissão/chat (nunca pula
   * GroupPermissionHandler/PERMISSION_MODE). Retorno discriminado:
   * - {kind:"text"}  → prompt só texto (comportamento pré-mídia);
   * - {kind:"media"} → prompt com addendum de anexo (timeout maior);
   * - null           → fallback já enviado ao chat, NÃO enfileira prompt.
   * Falha tipada → fallback com mensagem clara (nunca silêncio).
   */
  async function prepareMedia(msg: InboundMessage): Promise<PreparedPrompt | null> {
    const quotedPrefix = msg.quoted !== undefined ? quotedPromptPrefix(msg.quoted) : "";
    if (msg.media === undefined) return { kind: "text", text: quotedPrefix + msg.text };
    if (media === undefined) {
      logger?.warn({ chatJid: msg.chatJid, id: msg.id }, "mídia recebida sem serviço de mídia configurado");
      await sendTo(msg.chatJid, mediaFallbackMessage("disabled"));
      return null;
    }
    try {
      const attachment = await media.saveForPrompt(msg);
      logger?.info(
        { chatJid: msg.chatJid, id: msg.id, path: attachment.path, frames: attachment.frames?.length ?? 0 },
        "mídia salva para prompt",
      );
      return {
        kind: "media",
        attachment,
        promptText: quotedPrefix + msg.text + mediaPromptAddendum(attachment),
      };
    } catch (err) {
      if (err instanceof MediaTooLargeError) {
        logger?.warn({ err, chatJid: msg.chatJid }, "mídia excede limite de tamanho");
        await sendTo(msg.chatJid, mediaFallbackMessage("large", config.mediaMaxMb + " MB"));
      } else if (err instanceof MediaUnsupportedError) {
        logger?.warn({ err, chatJid: msg.chatJid }, "mídia com tipo não suportado");
        await sendTo(msg.chatJid, mediaFallbackMessage("unsupported", err.mimetype));
      } else if (err instanceof Error && err.message.includes("ffmpeg")) {
        logger?.warn({ err, chatJid: msg.chatJid }, "falha na extração de frames de vídeo");
        await sendTo(msg.chatJid, mediaFallbackMessage("video", err.message.slice(0, 120)));
      } else {
        logger?.warn({ err, chatJid: msg.chatJid }, "falha ao baixar mídia");
        await sendTo(msg.chatJid, mediaFallbackMessage("download"));
      }
      return null;
    }
  }

  /** Enfileira o prompt já preparado (só texto nunca ganha timeout de mídia). */
  function enqueuePreparedPrompt(prepared: PreparedPrompt, chatJid: string): void {
    // Narrowing fora dos closures (o .then/.finally não estreitam a união).
    const promptText = prepared.kind === "media" ? prepared.promptText : prepared.text;
    const hasAttachment = prepared.kind === "media";
    const attachment = hasAttachment ? prepared.attachment : null;
    const promptTimeoutMs = prepared.kind === "media" ? config.promptMediaTimeoutMs : undefined;
    queue = queue
      .then(() => ensureSession(chatJid))
      .then((sessionID) =>
        opencode
          .prompt(
            sessionID,
            [{ type: "text", text: promptText }],
            promptTimeoutMs !== undefined ? { timeoutMs: promptTimeoutMs } : undefined,
          )
          .then((parts) => ({ sessionID, parts })),
      )
      .finally(() => {
        // Limpeza (A6): após o ciclo (resposta, timeout ou erro), apaga o
        // arquivo/frames do tmp — guard do MediaService impede path traversal.
        if (attachment !== null) media?.cleanup(MediaService.pathsOf(attachment));
      })
      .then(({ sessionID, parts }) => {
        const reply = extractReplyText(parts);
        if (reply) {
          // Anti-eco de resposta: volta ao chat DE ORIGEM (grupo, self-chat
          // ou chat registrado — ciclo 2).
          return sendTo(chatJid, reply, { sessionId: sessionID })
            .then(() => {
              logger?.info({ chatJid, bytes: reply.length }, "resposta enviada ao chat");
            })
            .catch((err: unknown) => {
              // Relança para o catch abaixo enviar o texto de erro ao chat.
              logger?.warn({ err, chatJid }, "falha ao enviar resposta ao chat");
              throw err;
            });
        }
        // Pior caso era silêncio total — agora avisa (E2E real 2026-12).
        logger?.warn(
          {
            sessionID,
            partsRecebidas: parts.length,
            chatJid,
            // Permissão órfã pós-restart trava a sessão em busy (caso real
            // 2026-12-18, per_28781b68…). Cleanup automático é open item do
            // gestor — por enquanto só a dica de diagnóstico.
            hint: `cheque pendências: GET /api/session/${sessionID}/permission`,
          },
          "OpenCode respondeu sem conteúdo de texto",
        );
        return sendTo(chatJid, EMPTY_REPLY_TEXT).catch((err: unknown) => {
          logger?.warn({ err, chatJid: groupJid }, "falha ao enviar fallback de resposta vazia");
        });
      })
      .catch((err: unknown) => {
        logger?.error({ err }, "falha no ciclo prompt→resposta");
        return sendTo(chatJid, OPENCODE_ERROR_TEXT).catch(() => {});
      });
  }

  /**
   * Ponte para o classificador de sent-ids.ts (fonte única, sem duplicar):
   * null = não é fromMe; "from-me-other" (fromMe fora do self-chat — ex.:
   * bot falando em grupo) vira ECO, preservando o anti-eco atual.
   */
  function classifyFromMeMessage(
    msg: InboundMessage,
    botJid: string | undefined,
    cache: SentIds,
  ): "eco" | "self-chat-owner" | null {
    if (!msg.fromMe) return null;
    if (botJid === undefined || botJid === "") return "eco"; // multi-chat desligado: anti-eco atual
    const cls: SentFromMeClass = classifyFromMeSentIds({
      fromMe: true,
      chatJid: msg.chatJid,
      id: msg.id,
      botJid,
      sentIds: cache,
    });
    return cls === "self-chat-owner" ? "self-chat-owner" : "eco";
  }

  function handleMessage(msg: InboundMessage): void {
    // 0. Dedupe: WAHA re-entrega o mesmo payload em `message` E `message.any`.
    if (dedupe.isDuplicate(msg)) {
      logger?.info({ chatJid: msg.chatJid, id: msg.id }, "mensagem descartada: duplicada (dedupe)");
      return;
    }
    if (!groupResolved()) {
      logger?.error(
        `Grupo '${config.groupName}' não resolvido — crie o grupo no WhatsApp e adicione o número da sessão do bot (session ${config.wahaSession}) antes de iniciar o bridge.`,
      );
      return;
    }

    // 1. Anti-eco (ciclo 2): eco do próprio bot é descartado em QUALQUER chat;
    //    no self-chat, fromMe SEM id no cache de enviados é o DONO digitando
    //    ("message yourself") — segue como dono.
    const fromMeClass = classifyFromMeMessage(msg, botJid, sentIdsCache);
    if (fromMeClass === "eco") {
      logger?.info({ chatJid: msg.chatJid, id: msg.id }, "mensagem descartada: eco (fromMe)");
      return;
    }

    // Log de inbound (W5/W6): depois do dedupe/eco (não duplica entrega dupla
    // do WAHA nem loga eco do próprio bot), antes dos filtros de chat/dono —
    // TODO inbound real entra no log. session_id é o mapeamento atual do chat
    // (pode ser undefined antes do 1º prompt — o history aceita sem session).
    try {
      messageLog?.logInbound(msg, store.getSession(msg.chatJid)?.sessionId);
    } catch (err) {
      logger?.warn({ err, chatJid: msg.chatJid }, "falha no log de mensagem (não bloqueia o fluxo)");
    }

    // 2. Classificação do chat. Sem BOT_JID, multi-chat desligado: tudo que
    //    não é o grupo-alvo é "desconhecido" (comportamento atual).
    const chatClass = classifyChat(msg.chatJid, {
      groupJid,
      ...(botJid !== undefined ? { botJid } : {}),
      registered: registeredChats(),
    });
    if (chatClass === "desconhecido") {
      logger?.info({ chatJid: msg.chatJid }, "mensagem descartada: chat não alvo nem registrado");
      return;
    }

    // 3. Papéis. Dono = OWNER_JIDS no grupo/chat registrado OU dono digitando
    //    no self-chat. chat-only = não-dono em chat registrado (só conversa).
    const owner = isOwner(msg.senderJid, ownerJids) || fromMeClass === "self-chat-owner";
    const chatOnly = chatClass === "chat-registrado" && !owner;
    if (!owner && chatClass !== "chat-registrado") {
      // Grupo e self-chat: só o dono (comportamento atual do grupo preservado).
      logger?.info({ chatJid: msg.chatJid, senderJid: msg.senderJid }, "mensagem descartada: não é o dono");
      return;
    }

    // 4. Rate limit (janela fixa por minuto, GLOBAL — semântica mantida).
    if (!underRateLimit()) {
      logger?.info({ chatJid: msg.chatJid }, "mensagem descartada: rate limit");
      return;
    }

    if (chatOnly) {
      // chat-only: SÓ prompt — nunca comandos, nunca decisões; pergunta
      // pendente NÃO captura texto de chat-only.
      if (msg.text.startsWith("/")) {
        logger?.info({ chatJid: msg.chatJid }, "comando descartado: chat-only não executa comandos");
        return;
      }
      if (permissions?.hasPending?.() === true && parseDecision(msg.text) !== null) {
        logger?.info({ chatJid: msg.chatJid }, "decisão ignorada: vem de chat-only (não é o dono)");
        return;
      }
      logger?.info({ chatJid: msg.chatJid, texto: msg.text.slice(0, 80) }, "prompt de chat-only aceito");
      // Mídia (A4): anexo preparado DEPOIS das regras de permissão/chat.
      void prepareMedia(msg).then((prepared) => {
        if (prepared === null) return;
        enqueuePreparedPrompt(prepared, msg.chatJid);
      });
      return;
    }

    // 5. Dono (grupo, self-chat ou chat registrado): decisões de permissão
    //    ANTES de comandos, comandos "/" ao router, resto é prompt.
    //    - pergunta pendente (hasPending()) → TODO texto (menos "/") é
    //      resposta potencial: vai a permissions.onOwnerMessage;
    //    - "/" → commands.handleCommand (ciclo 2); sem router injetado,
    //      cai no permissions (comportamento MVP preservado);
    //    - decisão solta (SIM/NÃO/SEMPRE…) → permissions.onOwnerMessage.
    const isDecision = parseDecision(msg.text) !== null;
    const pending = permissions?.hasPending?.() === true;
    if (permissions && pending && !msg.text.startsWith("/")) {
      logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "mensagem roteada a permissions (pendente)");
      permissions.onOwnerMessage(msg.text);
      return;
    }
    if (msg.text.startsWith("/")) {
      if (commands !== undefined) {
        logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "comando do dono ao router");
        void commands
          .handleCommand(msg.text, { chatJid: msg.chatJid, senderJid: msg.senderJid, isOwner: owner })
          .then((result) => {
            if (result.reply !== undefined && result.reply !== "") {
              // Resposta do comando volta ao chat DE ORIGEM.
              return sendTo(msg.chatJid, result.reply);
            }
          })
          .catch((err: unknown) => {
            logger?.warn({ err, chatJid: msg.chatJid }, "falha ao executar comando do dono");
          });
        return;
      }
      logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "mensagem roteada a permissions (comando)");
      permissions?.onOwnerMessage(msg.text);
      return;
    }
    if (permissions && isDecision) {
      logger?.info({ chatJid: msg.chatJid, texto: msg.text }, "mensagem roteada a permissions (decisão)");
      permissions.onOwnerMessage(msg.text);
      return;
    }

    logger?.info({ chatJid: msg.chatJid, texto: msg.text.slice(0, 80) }, "prompt do dono aceito");
    void prepareMedia(msg).then((prepared) => {
      if (prepared === null) return;
      enqueuePreparedPrompt(prepared, msg.chatJid);
    });
  }

  adapter.onMessage(handleMessage);
  void adapter.start().catch((err) => {
    logger?.error({ err }, "falha ao iniciar adapter");
    throw err;
  });

  // ---- /reload ----
  const RELOAD_REMOVED = "🔄 Sessão recarregada — próximo prompt abre contexto novo";
  const RELOAD_NONE = "🔄 Nenhuma sessão ativa para este chat — próximo prompt criará uma nova";

  function reloadSession(chatJid: string): Promise<string> {
    // Job na CADEIA da fila: só roda depois dos prompts já enfileirados (que
    // usam a sessão antiga). Erro relança para o router virar reply de erro —
    // mas a fila continua viva para os jobs seguintes.
    const job = queue.then(() => {
      const removed = store.deleteSession(chatJid);
      logger?.info({ chatJid, removed }, "sessão recarregada (/reload)");
      return removed;
    });
    queue = job.then(
      () => {},
      () => {},
    );
    return job.then((removed) => (removed ? RELOAD_REMOVED : RELOAD_NONE));
  }

  return {
    stop: () => adapter.stop(),
    reloadSession,
  };
}
