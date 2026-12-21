// Log de mensagens + push ao serviço opencode-history (rag-historico, W5/W6).
//
// Regras de não-negociação:
// - O log NUNCA quebra o fluxo do WhatsApp: toda falha (store, HTTP, JSON)
//   é degradada com warn — o ciclo prompt→resposta é intocável.
// - Push resiliente: fila em memória (limitada, drop-oldest), POST sequencial,
//   retry na próxima mensagem/finalização. History fora do ar = falha
//   silenciosa com log, nunca exceção propagada.
// - HISTORY_URL vazio (default) = push desativado; o log no SQLite continua.
import type { Logger } from "pino";

import { DEFAULT_PATTERNS, compilePatterns, maskText, type CompiledPattern } from "./mask.js";
import type { BridgeStore, MessageLogEntry } from "./store.js";
import type { InboundMessage } from "./types.js";

/** Payload normalizado bridge → history (contrato docs/plans/rag-historico.md). */
export type HistoryPayload = {
  source: "whatsapp";
  timestamp: number;
  session_id?: string;
  sender?: string;
  chat: string;
  text: string;
  media_metadata?: unknown;
};

const PUSH_TIMEOUT_MS = 5_000;
const MAX_QUEUE = 5_000;

export class HistoryPusher {
  private readonly queue: HistoryPayload[] = [];
  private flushing: Promise<void> | undefined;

  constructor(
    private readonly opts: {
      /** URL base do history (ex.: http://127.0.0.1:8787). Vazio = desativado. */
      url: string;
      logger?: Logger;
      fetchImpl?: typeof fetch;
    },
  ) {}

  get pending(): number {
    return this.queue.length;
  }

  get enabled(): boolean {
    return this.opts.url.length > 0;
  }

  /** Fire-and-forget: enfileira e tenta descarregar. Nunca lança. */
  push(payload: HistoryPayload): void {
    if (!this.enabled) return;
    if (this.queue.length >= MAX_QUEUE) this.queue.shift(); // drop-oldest
    this.queue.push(payload);
    void this.flush();
  }

  /**
   * POST sequencial; 2xx = ok. Falha mantém o resto na fila (retry depois).
   * Enquanto um flush está em curso, chamadas adicionais esperam O MESMO
   * flush (a promise em curso é devolvida — quem espera termina sincronizado).
   */
  flush(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    this.flushing ??= this.drain().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const payload = this.queue[0]!;
      const ok = await this.postOne(payload);
      if (!ok) return; // history fora do ar — fila espera próxima rodada
      this.queue.shift();
    }
  }

  /** Tentativa final ao desligar (best-effort, erro só vira warn). */
  async stop(): Promise<void> {
    await this.flush().catch((err) => this.opts.logger?.warn({ err }, "history: falha no flush final"));
  }

  private async postOne(payload: HistoryPayload): Promise<boolean> {
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.url.replace(/\/$/, "")}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.opts.logger?.warn(
          { status: res.status, url: this.opts.url },
          "history: POST /messages rejeitado — mantido na fila",
        );
        return false;
      }
      return true;
    } catch (err) {
      this.opts.logger?.warn({ err }, "history: indisponível — mensagem mantida na fila");
      return false;
    }
  }
}

/** Metadata de mídia normalizada (JSON livre na coluna media_metadata). */
export function mediaMetadataOf(msg: InboundMessage): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  if (msg.media !== undefined) {
    meta.mimetype = msg.media.mimetype;
    if (msg.media.filename !== undefined) meta.filename = msg.media.filename;
    if (msg.media.size !== undefined) meta.size = msg.media.size;
  }
  if (msg.quoted?.hasMedia) {
    meta.quotedMedia = true;
    if (msg.quoted.mediaMimetype !== undefined) meta.quotedMimetype = msg.quoted.mediaMimetype;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * Grava TODA mensagem (inbound/outbound) no store e empurra ao history.
 * Injetado no bridge como Pick (bridge não acopla aos detalhes).
 */
export class MessageLogger {
  constructor(
    private readonly store: Pick<BridgeStore, "logMessage">,
    private readonly pusher: HistoryPusher,
    private readonly logger?: Logger,
    /** Padrões compilados; default = lista embutida (idêntica ao history). */
    private readonly patterns: CompiledPattern[] = compilePatterns(DEFAULT_PATTERNS),
  ) {}

  logInbound(msg: InboundMessage, sessionId?: string): void {
    this.write({
      direction: "inbound",
      chat: msg.chatJid,
      text: msg.text,
      timestamp: msg.timestamp,
      sender: msg.senderJid,
      ...(sessionId !== undefined ? { sessionId } : {}),
      mediaMetadata: mediaMetadataOf(msg),
    });
  }

  logOutbound(entry: { chatJid: string; text: string; sessionId?: string; mediaMetadata?: unknown }): void {
    this.write({
      direction: "outbound",
      chat: entry.chatJid,
      text: entry.text,
      ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
      ...(entry.mediaMetadata !== undefined ? { mediaMetadata: entry.mediaMetadata } : {}),
    });
  }

  private write(entry: MessageLogEntry): void {
    // Masking ÚNICO e ANTES de tudo: vale para o store (tabela messages) E o
    // payload do push ao history. NÃO aplicamos no texto que vai ao PROMPT do
    // opencode — o bridge passa msg.text cru diretamente (ver bridge.ts).
    entry = { ...entry, text: maskText(entry.text, this.patterns) };
    let payload: HistoryPayload;
    try {
      const row = this.store.logMessage(entry);
      payload = {
        source: "whatsapp",
        timestamp: row.timestamp,
        chat: row.chat,
        text: row.text,
        ...(row.sender !== undefined ? { sender: row.sender } : {}),
        ...(row.sessionId !== undefined ? { session_id: row.sessionId } : {}),
        ...(row.mediaMetadata !== undefined ? { media_metadata: row.mediaMetadata } : {}),
      };
    } catch (err) {
      // Falha no store NUNCA derruba o fluxo do WhatsApp.
      this.logger?.warn({ err, direction: entry.direction }, "falha ao gravar log de mensagem no store");
      return;
    }
    try {
      this.pusher.push(payload);
    } catch (err) {
      this.logger?.warn({ err }, "falha ao enfileirar push ao history");
    }
  }
}
