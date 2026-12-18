// Anti-eco por ID (ciclo 2, B4): o bridge grava os IDs das mensagens que ele
// mesmo envia (resposta/echo do sendText) e o classificador distingue:
// - "echo": fromMe + id no cache → é a própria bridge falando, descartar.
// - "self-chat-owner": fromMe + chat é o self-chat do dono → prompt do dono.
// - "from-me-other": fromMe nos demais casos (ex.: dono mandou de outro
//   aparelho em grupo) → tratado como "outro", o bridge decide.
//
// USO: no envio, APÓS o sendText responder, chamar `sentIds.record(id)`
// (o WAHA devolve o messageID); na recepção do webhook, chamar
// `isEcho(id)` antes de rotear. TTL de 10min cobre atrasos normais de
// entrega sem crescer sem limite.
import { isSelfChat as isSelfChatExport } from "./config.js";

export class SentIds {
  private readonly map = new Map<string, number>();

  constructor(private readonly ttlMs: number = 10 * 60 * 1000) {}

  /** Registra o ID de uma mensagem enviada pela bridge. */
  record(id: string): void {
    if (!id) return;
    this.purge();
    this.map.set(id, Date.now());
  }

  /** true se o ID foi enviado pela bridge dentro do TTL. Faz purge antes. */
  isEcho(id: string): boolean {
    this.purge();
    if (!id) return false;
    const ts = this.map.get(id);
    if (ts === undefined) return false;
    // purge já removeu expirados; entrada válida dentro do TTL
    return Date.now() - ts <= this.ttlMs;
  }

  /** Remove entradas vencidas (chamado nas duas operações). */
  private purge(): void {
    const now = Date.now();
    for (const [id, ts] of this.map) {
      if (now - ts > this.ttlMs) this.map.delete(id);
    }
  }
}

export type FromMeClass = "echo" | "self-chat-owner" | "from-me-other";

/**
 * Classificador puro (testável sem WAHA) para mensagens fromMe=true.
 * `!fromMe` não é "from me" de verdade — devolve "from-me-other" por
 * convenção de tipo; o bridge só deve chamar quando fromMe=true.
 */
export function classifyFromMe(args: {
  fromMe: boolean;
  chatJid: string;
  id: string;
  botJid: string;
  sentIds: SentIds;
}): FromMeClass {
  if (args.fromMe && args.sentIds.isEcho(args.id)) return "echo";
  if (args.fromMe && isSelfChatExport(args.chatJid, args.botJid)) return "self-chat-owner";
  return "from-me-other";
}
