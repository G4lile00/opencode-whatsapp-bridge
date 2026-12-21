// Cliente WAHA (B2): sendText, QR (3 formatos), status da sessão,
// webhook local e resolução do grupo alvo (GROUP_NAME → JID).
//
// Endpoints validados contra o código do WAHA 2026.11.1 (spike A2,
// /tmp/opencode/spikes/A2/waha — WAHA não estava de pé durante o B2;
// confirmação E2E fica para o G1):
// - POST /api/sendText {session, chatId, text}
// - GET /api/{session}/chats (ChatsController, src/api/chats.controller.ts:51 —
//   NÃO existe GET /api/chats sem session; o candidato do contrato era esse)
// - GET /api/{session}/auth/qr (src/api/auth.controller.ts:50-65)
// - GET /api/sessions/{session}
// - Webhook: envelope {id, timestamp, event, session, me, payload, engine}
//   (src/structures/webhooks.dto.ts:184-210); mensagem de grupo:
//   payload.from = JID do grupo, payload.participant = remetente (PN ou @lid),
//   payload.fromMe em primeiro nível (session.noweb.core.ts:4043-4059).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { ChannelAdapter } from "./bridge.js";
import type { Config } from "./config.js";
import type { InboundMessage } from "./types.js";

export const WEBHOOK_PATH = "/webhooks/waha";
export const MAX_TEXT_CHUNK = 4000;

/** Erro tipado: mídia excede MEDIA_MAX_MB (contrato feat/media, A2). */
export class MediaTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaTooLargeError";
  }
}

/**
 * Guard anti-SSRF: compara dois origins com tolerância de loopback.
 * Aceita quando MESMO esquema + MESMA porta + hosts equivalentes, onde
 * equivalência = ambos resolvem para LOOPBACK (`localhost`, `127.0.0.1`,
 * `[::1]`/`::1`) OU idênticos. Qualquer outra combinação (origin estranho,
 * porta/esquema diferente, hostname não-loopback divergente) → false.
 * A WAHA devolve url absoluta com host diferente do configurado em
 * ambientes onde `WAHA_URL` usa IP (ex.: mídia em `http://localhost:3000`
 * vs `WAHA_URL=http://127.0.0.1:3000`) — mesmo servidor, origins equivalentes.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(h) || /^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(h);
}

export function isSameTrustedOrigin(urlA: string, urlB: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(urlA);
    b = new URL(urlB);
  } catch {
    return false;
  }
  if (a.protocol !== b.protocol || a.port !== b.port) return false;
  if (a.host === b.host) return true;
  return isLoopbackHost(a.hostname) && isLoopbackHost(b.hostname);
}

export class WahaError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "WahaError";
  }
}

export type WahaClientOptions = {
  /** Injetável para testes (default: fetch global). */
  fetchImpl?: typeof fetch;
  /** Porta do webhook (default: config.wahaWebhookPort; 0 = efêmera, p/ testes). */
  webhookPort?: number;
};

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export function isPlaceholderGroupJid(jid: string): boolean {
  return jid.trim() === "" || /REPLACE_WITH/i.test(jid);
}

function isValidGroupJid(jid: string): boolean {
  return !isPlaceholderGroupJid(jid) && jid.trim().endsWith("@g.us");
}

/** Payload de webhook do WAHA (envelope + WAMessage relevantes ao bridge). */
type WahaWebhookEnvelope = {
  event?: string;
  payload?: Record<string, unknown> | null;
};

type ChatSummary = { id?: string; name?: string | null };

/** Divide texto em chunks ≤ max, preferindo quebra de linha; vazio → []. */
export function chunkText(text: string, max: number = MAX_TEXT_CHUNK): string[] {
  if (text.length <= max) return text.length === 0 ? [] : [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut = window.lastIndexOf("\n");
    const at = cut > 0 ? cut + 1 : max;
    chunks.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

/** Campos de mídia do payload WAHA (NOWEB): hasMedia + mimetype/filename/size. */
type WahaMediaFields = {
  hasMedia?: unknown;
  mimetype?: unknown;
  filename?: unknown;
  size?: unknown;
  /** NOWEB: payload.media = { url: ".../api/files?file=..." } (FileController). */
  media?: { url?: unknown; mimetype?: unknown } | null;
  url?: unknown;
};

/** Rótulo default por família de mimetype (sem caption no WhatsApp). */
export function defaultMediaLabel(mimetype: string): string {
  const family = mimetype.split("/")[0] ?? "";
  const labels: Record<string, string> = {
    image: "[imagem]",
    audio: "[áudio]",
    video: "[vídeo]",
    application: "[arquivo]",
  };
  return labels[family] ?? "[mídia]";
}

/**
 * Normaliza mídia do payload WAHA para o campo opcional `media` de
 * InboundMessage. Sem hasMedia verdadeiro ou sem mimetype → undefined
 * (mensagem só texto, compatível com chamadas existentes).
 */
export function normalizeMedia(
  payload: Record<string, unknown>,
): InboundMessage["media"] | undefined {
  const fields = payload as WahaMediaFields;
  // NOWEB também marca hasMedia dentro de _data em algumas versões.
  const data = (typeof payload._data === "object" && payload._data !== null ? payload._data : {}) as WahaMediaFields;
  const has = fields.hasMedia === true || data.hasMedia === true;
  // NOWEB real: mimetype vem DENTRO de media.mimetype (top-level é null).
  const mediaObj = typeof fields.media === "object" && fields.media !== null ? fields.media : {};
  const mimetype =
    typeof fields.mimetype === "string" && fields.mimetype !== ""
      ? fields.mimetype
      : typeof data.mimetype === "string" && data.mimetype !== ""
        ? data.mimetype
        : typeof mediaObj.mimetype === "string" && mediaObj.mimetype !== ""
          ? mediaObj.mimetype
          : "";
  if (!has || mimetype === "") return undefined;
  const filename =
    typeof fields.filename === "string" && fields.filename !== ""
      ? fields.filename
      : typeof data.filename === "string" && data.filename !== ""
        ? data.filename
        : undefined;
  const sizeRaw = typeof fields.size === "number" ? fields.size : typeof data.size === "number" ? data.size : undefined;
  const size = sizeRaw !== undefined && Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : undefined;
  const urlRaw =
    (typeof fields.media === "object" && fields.media !== null && typeof fields.media.url === "string" && fields.media.url !== ""
      ? fields.media.url
      : undefined) ??
    (typeof fields.url === "string" && fields.url !== "" ? fields.url : undefined) ??
    (typeof data.media === "object" && data.media !== null && typeof data.media.url === "string" && data.media.url !== ""
      ? data.media.url
      : undefined);
  return {
    mimetype,
    ...(filename !== undefined ? { filename } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(urlRaw !== undefined ? { url: urlRaw } : {}),
  };
}

/**
 * Formas de mensagem Baileys relevantes para extrair texto/mídia do quoted
 * (feat/quoted-context-reply). Chaves cobrem os tipos comuns; tipo
 * desconhecido → text vazio (o bridge decide o fallback).
 */
type BaileysQuotedMessage = {
  conversation?: unknown;
  extendedTextMessage?: { text?: unknown };
  imageMessage?: { caption?: unknown; mimetype?: unknown };
  videoMessage?: { caption?: unknown; mimetype?: unknown };
  documentMessage?: { caption?: unknown; title?: unknown; filename?: unknown; mimetype?: unknown };
  audioMessage?: { mimetype?: unknown };
  pttMessage?: { mimetype?: unknown };
  stickerMessage?: { mimetype?: unknown };
};

/** Contexto de reply no payload (NOWEB/Baileys): _data.contextInfo + fallbacks. */
type WahaQuotedContext = {
  participant?: unknown;
  quotedMessage?: Record<string, unknown> | null;
};

/** true quando o objeto de mensagem Baileys traz algum conteúdo conhecido. */
function hasAnyQuotedKey(m: Record<string, unknown>): boolean {
  return Object.keys(m).some((k) => k !== "");
}

/** Extrai {text, hasMedia, mediaMimetype} de uma mensagem citada Baileys. */
function quotedTextOf(raw: Record<string, unknown>): {
  text: string;
  hasMedia: boolean;
  mediaMimetype?: string;
} {
  const m = raw as BaileysQuotedMessage;
  const textOf = (v: unknown): string => (typeof v === "string" ? v : "");
  const mimetypeOf = (v: unknown): string | undefined =>
    typeof v === "string" && v !== "" ? v : undefined;

  let text = textOf(m.conversation);
  let hasMedia = false;
  let mediaMimetype: string | undefined;

  const ext = m.extendedTextMessage;
  if (text === "" && ext && typeof ext === "object") text = textOf(ext.text);

  const img = m.imageMessage;
  if (img && typeof img === "object") {
    hasMedia = true;
    mediaMimetype = mimetypeOf(img.mimetype) ?? mediaMimetype;
    text = text || textOf(img.caption);
  }
  const vid = m.videoMessage;
  if (vid && typeof vid === "object") {
    hasMedia = true;
    mediaMimetype = mimetypeOf(vid.mimetype) ?? mediaMimetype;
    text = text || textOf(vid.caption);
  }
  const doc = m.documentMessage;
  if (doc && typeof doc === "object") {
    hasMedia = true;
    mediaMimetype = mimetypeOf(doc.mimetype) ?? mediaMimetype;
    text = text || textOf(doc.caption) || textOf(doc.title) || textOf(doc.filename);
  }
  for (const audio of [m.audioMessage, m.pttMessage, m.stickerMessage]) {
    if (audio && typeof audio === "object") {
      hasMedia = true;
      mediaMimetype = mimetypeOf((audio as { mimetype?: unknown }).mimetype) ?? mediaMimetype;
    }
  }

  // Texto citado com whitespace-only conta como vazio (fallback do bridge).
  text = text.trim();
  return { text, hasMedia, ...(mediaMimetype !== undefined ? { mediaMimetype } : {}) };
}

/**
 * Normaliza o contexto de reply (feat/quoted-context-reply) para o campo
 * opcional `quoted` de InboundMessage. Fontes aceitas (em ordem):
 * `_data.contextInfo.quotedMessage` (NOWEB/Baileys real), `payload.context`
 * e `payload.quotedMsg` (outras versões/engines). Sem contexto citado, sem
 * quotedMessage utilizável ou objeto vazio → undefined (campo ausente).
 */
export function normalizeQuoted(payload: Record<string, unknown>): InboundMessage["quoted"] {
  const candidates: Array<unknown> = [
    (payload as { _data?: { contextInfo?: unknown } })._data?.contextInfo,
    (payload as { contextInfo?: unknown }).contextInfo,
    (payload as { context?: unknown }).context,
  ];
  for (const c of candidates) {
    if (typeof c !== "object" || c === null) continue;
    const ctx = c as WahaQuotedContext;
    const qm = ctx.quotedMessage;
    if (typeof qm !== "object" || qm === null || !hasAnyQuotedKey(qm)) continue;
    const { text, hasMedia, mediaMimetype } = quotedTextOf(qm);
    const senderJid = typeof ctx.participant === "string" && ctx.participant !== "" ? ctx.participant : undefined;
    return {
      ...(senderJid !== undefined ? { senderJid } : {}),
      text,
      hasMedia,
      ...(mediaMimetype !== undefined ? { mediaMimetype } : {}),
    };
  }
  // Fallback: quotedMsg direto no payload (mensagem citada sem contextInfo).
  const qm = (payload as { quotedMsg?: unknown }).quotedMsg;
  if (typeof qm === "object" && qm !== null && hasAnyQuotedKey(qm as Record<string, unknown>)) {
    const { text, hasMedia, mediaMimetype } = quotedTextOf(qm as Record<string, unknown>);
    const part = (payload as { quotedParticipant?: unknown }).quotedParticipant;
    const senderJid = typeof part === "string" && part !== "" ? part : undefined;
    return {
      ...(senderJid !== undefined ? { senderJid } : {}),
      text,
      hasMedia,
      ...(mediaMimetype !== undefined ? { mediaMimetype } : {}),
    };
  }
  return undefined;
}

/**
 * Normaliza o payload de mensagem do WAHA (NOWEB/spike A2) para InboundMessage.
 * Aceita envelope {event, payload} ou o WAMessage cru. NÃO filtra fromMe nem
 * grupo — isso é do bridge (contrato: assinar message.any e filtrar lá).
 */
export function normalizeMessage(raw: unknown): InboundMessage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const envelope = raw as WahaWebhookEnvelope;
  const payload = (
    typeof envelope.payload === "object" && envelope.payload !== null ? envelope.payload : envelope
  ) as Record<string, unknown>;
  if (typeof payload.from !== "string" || payload.from === "") return null;

  const data = (typeof payload._data === "object" && payload._data !== null ? payload._data : {}) as {
    key?: { fromMe?: boolean; participant?: string };
  };
  const key = data.key ?? {};
  const fromMe = payload.fromMe === true || key.fromMe === true;
  const senderJid =
    (typeof payload.participant === "string" && payload.participant) ||
    (typeof key.participant === "string" && key.participant) ||
    "";
  const timestampRaw = typeof payload.timestamp === "number" ? payload.timestamp : Date.now();
  // Baileys/WAHA costuma mandar segundos; timestamp ms tem 13 dígitos.
  const timestamp = timestampRaw < 1e12 ? timestampRaw * 1000 : timestampRaw;
  const rawText = typeof payload.body === "string" ? payload.body : "";
  const media = normalizeMedia(payload);
  // Caption vira o texto; sem caption → rótulo default com mimetype.
  const text = rawText !== "" ? rawText : media ? `${defaultMediaLabel(media.mimetype)} (${media.mimetype})` : "";
  const quoted = normalizeQuoted(payload);
  return {
    id: typeof payload.id === "string" ? payload.id : "",
    chatJid: payload.from,
    senderJid,
    fromMe,
    text,
    timestamp,
    ...(media !== undefined ? { media } : {}),
    ...(quoted !== undefined ? { quoted } : {}),
  };
}

export type WebhookOutcome =
  | { kind: "message"; msg: InboundMessage }
  | { kind: "session.status"; status: string }
  | { kind: "ignored" };

/** Classifica o corpo do webhook (mensagem, status de sessão ou ignorável). */
export function classifyWebhookBody(raw: unknown): WebhookOutcome {
  if (typeof raw !== "object" || raw === null) return { kind: "ignored" };
  const envelope = raw as WahaWebhookEnvelope & { status?: unknown };
  const event = typeof envelope.event === "string" ? envelope.event : "";
  if (event === "session.status") {
    const payload = (envelope.payload ?? {}) as { status?: unknown };
    const status = typeof payload.status === "string" ? payload.status : "";
    return status ? { kind: "session.status", status } : { kind: "ignored" };
  }
  // message.any inclui eco da própria sessão (fromMe) — filtro fica no bridge.
  if (event === "" || event === "message" || event === "message.any") {
    const msg = normalizeMessage(envelope);
    return msg ? { kind: "message", msg } : { kind: "ignored" };
  }
  return { kind: "ignored" };
}

export class WahaClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private server: Server | null = null;
  private webhookActualPort = 0;

  constructor(
    private readonly config: Config,
    opts: WahaClientOptions = {},
  ) {
    this.baseUrl = normalizeBaseUrl(config.wahaUrl);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.webhookPort = opts.webhookPort ?? config.wahaWebhookPort;
  }

  private readonly webhookPort: number;

  /** Token do webhook vindo da config (default vazio = sem validação). */
  get bridgeWebhookToken(): string {
    return this.config.bridgeWebhookToken;
  }

  /** Porta real do webhook após startWebhook (0 = parado; útil com porta efêmera). */
  get webhookBoundPort(): number {
    return this.webhookActualPort;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { "X-Api-Key": this.config.wahaApiKey, ...extra };
  }

  private async requestJson(path: string, init: RequestInit = {}): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.headers(init.headers as Record<string, string> | undefined),
    });
    if (!res.ok) {
      throw new WahaError(`WAHA ${res.status} em ${path}`, res.status);
    }
    return (await res.json()) as unknown;
  }

  /**
   * resolveGroupJid (contrato "Atualização 18/12"): JID válido na config → usa
   * direto; senão lista chats e casa por nome exato, com fallback "contém"
   * case-insensitive. Não achado → erro claro com instrução.
   */
  /**
   * GET /api/{session}/chats?limit=100 cru (mesmo endpoint do resolveGroupJid,
   * spike A2 — NÃO existe GET /api/chats sem session).
   */
  private async fetchChats(): Promise<ChatSummary[]> {
    try {
      return (await this.requestJson(
        `/api/${encodeURIComponent(this.config.wahaSession)}/chats?limit=100`,
      )) as ChatSummary[];
    } catch (err) {
      if (err instanceof WahaError) throw err;
      throw new WahaError(
        `WAHA inacessível em ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Lista chats/grupos da session (ciclo 2 — contrato CommandsWaha de
   * src/commands.ts). Mantém grupos (@g.us) e chats COM nome; descarta
   * entradas sem id, sem nome e fora de grupo (ruído: broadcasts, status).
   */
  async listChats(): Promise<Array<{ jid: string; name: string }>> {
    const chats = await this.fetchChats();
    const out: Array<{ jid: string; name: string }> = [];
    for (const c of chats) {
      const jid = typeof c.id === "string" ? c.id : "";
      const name = typeof c.name === "string" ? c.name : "";
      if (jid === "") continue;
      const isGroup = jid.endsWith("@g.us");
      if (!isGroup && name === "") continue;
      out.push({ jid, name });
    }
    return out;
  }

  async resolveGroupJid(): Promise<string> {
    const jid = this.config.groupJid.trim();
    if (isValidGroupJid(jid)) return jid;

    const chats = await this.fetchChats();
    const name = this.config.groupName;
    const exact = chats.filter((c) => c.name === name);
    const lower = name.toLowerCase();
    const partial = chats.filter(
      (c) => typeof c.name === "string" && c.name.toLowerCase().includes(lower),
    );
    const chat = exact[0] ?? partial[0];
    if (!chat || typeof chat.id !== "string" || !chat.id.endsWith("@g.us")) {
      throw new WahaError(
        `Grupo '${name}' não encontrado — crie o grupo no WhatsApp e adicione o número da session ${this.config.wahaSession} antes de iniciar o bridge.`,
      );
    }
    return chat.id;
  }

  /**
   * Envia texto e devolve o id da mensagem (anti-eco por id, ciclo 2).
   * Contrato real (fonte WAHA 2026.11.1): POST /api/sendText retorna
   * `WAMessage` com `id` no topo (responses.dto.ts:24, MessageIdProperty —
   * preenchido com o key.id do Baileys/NOWEB). Defensivo: aceita também
   * `data.id`; sem id no payload → `id` ausente e o classificador cai no
   * fallback chatJid==self-chat (sem cache de eco).
   */
  /**
   * downloadMedia (A2): baixa mídia do WAHA. URL completa (`media.url` do
   * payload, ex.: ".../api/files?file=...") OU caminho do file (o cliente
   * monta GET /api/files?file=<path> — fonte WAHA 2026.11.1, FileController).
   * Valida tamanho contra maxBytes (header content-length ANTES e bytes DEPOIS
   * — defesa contra servidores sem/mentindo content-length). Timeout
   * dedicado (default 30s) via AbortSignal. Retorna Buffer.
   */
  /**
   * resolveMediaUrl: URL relativa → resolvida contra baseUrl; absoluta →
   * aceita SOMENTE se o origin for confiável (defesa contra payload
   * manipulado roubar o X-Api-Key): MESMO esquema + MESMA porta + hosts
   * equivalentes, onde equivalência = ambos LOOPBACK (`localhost`,
   * `127.0.0.1`, `[::1]`/`::1`) OU idênticos (ver `isSameTrustedOrigin`).
   * Quando o host da mídia difere mas é loopback equivalente, a url é
   * REESCRITA com o host da baseUrl (mais determinístico). Qualquer outra
   * divergência → WahaError com o motivo.
   */
  private resolveMediaUrl(raw: string): string {
    let parsed: URL;
    try {
      parsed = new URL(raw, this.baseUrl);
    } catch {
      throw new WahaError(`URL de mídia inválida no payload: ${raw.slice(0, 120)}`);
    }
    const base = new URL(this.baseUrl);
    if (!isSameTrustedOrigin(parsed.toString(), base.toString())) {
      throw new WahaError(
        `URL de mídia com origin estranho (${parsed.origin} ≠ ${base.origin}) — recusada para não vazar a API key`,
      );
    }
    // Host da mídia difere mas é loopback equivalente → usa o host da baseUrl.
    if (parsed.host !== base.host && isLoopbackHost(parsed.hostname) && isLoopbackHost(base.hostname)) {
      parsed.host = base.host;
    }
    return parsed.toString();
  }

  async downloadMedia(
    ref: { url?: string; file?: string },
    opts: { maxBytes: number; timeoutMs?: number },
  ): Promise<Buffer> {
    const raw = ref.url ?? (ref.file ? `${this.baseUrl}/api/files?file=${encodeURIComponent(ref.file)}` : "");
    if (raw === "") throw new WahaError("downloadMedia: sem url nem file de mídia no payload");
    // Segurança (revisão five-axis): `media.url` vem do PAYLOAD do webhook —
    // nunca enviar X-Api-Key contra origin diferente da própria WAHA
    // (repo público = vazamento de credencial se o payload for manipulado).
    // URL relativa é resolvida contra baseUrl; URL absoluta de outro origin
    // → WahaError claro (caller traduz em fallback "não consegui baixar").
    const url = this.resolveMediaUrl(raw);
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const res = await this.fetchImpl(url, {
      headers: this.headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new WahaError(`WAHA ${res.status} ao baixar mídia`, res.status);
    const declared = Number.parseInt(res.headers.get("content-length") ?? "", 10);
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      throw new MediaTooLargeError(`mídia de ${declared} bytes excede o limite de ${opts.maxBytes}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > opts.maxBytes) {
      throw new MediaTooLargeError(`mídia baixada (${buf.byteLength} bytes) excede o limite de ${opts.maxBytes}`);
    }
    return buf;
  }

  async sendText(chatJid: string, text: string): Promise<{ id?: string }> {
    const json = (await this.requestJson("/api/sendText", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: this.config.wahaSession, chatId: chatJid, text }),
    })) as { id?: unknown; data?: { id?: unknown } };
    const id =
      (typeof json.id === "string" && json.id) ||
      (typeof json.data?.id === "string" && json.data.id) ||
      "";
    return id !== "" ? { id } : {};
  }

  /** QR nos 3 formatos (contrato): PNG binário, JSON {mimetype,data} base64 e raw {value}. */
  async getQr(): Promise<{
    image: Uint8Array;
    json: { mimetype: string; data: string };
    raw: { value: string };
  }> {
    const session = encodeURIComponent(this.config.wahaSession);
    const imgRes = await this.fetchImpl(`${this.baseUrl}/api/${session}/auth/qr`, {
      headers: this.headers({ Accept: "image/png" }),
    });
    if (!imgRes.ok) throw new WahaError(`WAHA ${imgRes.status} no QR (image/png)`, imgRes.status);
    const image = new Uint8Array(await imgRes.arrayBuffer());

    const json = (await this.requestJson(`/api/${session}/auth/qr`, {
      headers: { Accept: "application/json" },
    })) as { mimetype?: string; data?: string };
    if (typeof json.data !== "string") {
      throw new WahaError("QR em JSON sem campo data (esperado {mimetype, data})");
    }

    const raw = (await this.requestJson(`/api/${session}/auth/qr?format=raw`)) as { value?: string };
    if (typeof raw.value !== "string") {
      throw new WahaError("QR raw sem campo value (esperado {value})");
    }
    return { image, json: { mimetype: json.mimetype ?? "image/png", data: json.data }, raw: { value: raw.value } };
  }

  /** GET /api/sessions/{session} → status (WORKING|SCAN_QR_CODE|FAILED|...). */
  async sessionStatus(): Promise<string> {
    const info = (await this.requestJson(
      `/api/sessions/${encodeURIComponent(this.config.wahaSession)}`,
    )) as { status?: string };
    return typeof info.status === "string" ? info.status : "";
  }

  /**
   * Sobe o servidor do webhook em 127.0.0.1. Valida X-Bridge-Token quando
   * config.bridgeWebhookToken estiver setado (403 se divergir — o WAHA retenta);
   * vazio → não valida (MVP). Parse de JSON com try/catch e resposta 200
   * sempre para corpo processável (senão o WAHA retenta).
   */
  async startWebhook(
    onMessage: (msg: InboundMessage) => void,
    onSessionStatus?: (status: string) => void,
    webhookToken: string = this.config.bridgeWebhookToken,
  ): Promise<void> {
    const server = createServer((req, res) => {
      void this.handleWebhook(req, res, onMessage, onSessionStatus, webhookToken);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.webhookPort, "127.0.0.1", () => resolve());
    });
    this.server = server;
    const addr = server.address();
    this.webhookActualPort = typeof addr === "object" && addr !== null ? addr.port : 0;
  }

  private async handleWebhook(
    req: IncomingMessage,
    res: ServerResponse,
    onMessage: (msg: InboundMessage) => void,
    onSessionStatus: ((status: string) => void) | undefined,
    webhookToken: string,
  ): Promise<void> {
    try {
      if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== WEBHOOK_PATH) {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (webhookToken !== "" && req.headers["x-bridge-token"] !== webhookToken) {
        res.statusCode = 403;
        res.end();
        return;
      }
      const body = await readBody(req);
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(body) as unknown;
      } catch {
        // JSON inválido: responde 200 (o WAHA retenta em erro 5xx/4xx) e ignora.
        res.statusCode = 200;
        res.end();
        return;
      }
      const outcome = classifyWebhookBody(parsed);
      if (outcome.kind === "message") onMessage(outcome.msg);
      if (outcome.kind === "session.status") onSessionStatus?.(outcome.status);
      res.statusCode = 200;
      res.end();
    } catch {
      // Nunca derruba o servidor por erro de handler.
      try {
        res.statusCode = 200;
        res.end();
      } catch {
        /* socket já fechado */
      }
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.webhookActualPort = 0;
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * ChannelAdapter (contrato do bridge.ts, B3): envolve o WahaClient e faz o
 * chunking de texto em 4000 chars (limite de mensagem do WhatsApp com folga).
 */
export class WahaAdapter implements ChannelAdapter {
  private handler: ((msg: InboundMessage) => void) | null = null;
  private statusHandler: ((status: string) => void) | null = null;

  constructor(
    private readonly client: WahaClient,
    private readonly webhookToken: string = client.bridgeWebhookToken,
  ) {}

  start(): Promise<void> {
    return this.client.startWebhook(
      (msg) => this.handler?.(msg),
      (status) => this.statusHandler?.(status),
      this.webhookToken,
    );
  }

  async stop(): Promise<void> {
    await this.client.stop();
  }

  onMessage(cb: (msg: InboundMessage) => void): void {
    this.handler = cb;
  }

  onSessionStatus(cb: (status: string) => void): void {
    this.statusHandler = cb;
  }

  /**
   * Envia (chunkado) e devolve os ids das mensagens criadas. `id` = primeira
   * parte; `ids` = todas (chunk longo vira N mensagens no WhatsApp, cada uma
   * com eco próprio no webhook). Sem ids (payload sem id) → objeto vazio.
   */
  async sendMessage(chatJid: string, text: string): Promise<{ id?: string; ids?: string[] }> {
    const ids: string[] = [];
    for (const chunk of chunkText(text)) {
      const { id } = await this.client.sendText(chatJid, chunk);
      if (id !== undefined) ids.push(id);
    }
    return {
      ...(ids.length > 0 ? { id: ids[0] } : {}),
      ...(ids.length > 0 ? { ids } : {}),
    };
  }
}
