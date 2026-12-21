// Integração bridge ↔ log de mensagens ↔ push ao history (W5/W6).
// Critérios de aceite: gravação inbound+outbound com mídia-metadata e push
// resiliente com history FORA do ar — o fluxo do WhatsApp nunca quebra.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { HistoryPusher, MessageLogger } from "../src/message-log.js";
import { BridgeStore } from "../src/store.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

const respond = (status: number) => new Response("{}", { status });

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    chatJid: "1203630@g.us",
    senderJid: "559999999999@s.whatsapp.net",
    fromMe: false,
    text: "oi bot",
    timestamp: Date.now(),
    ...overrides,
  };
}

describe("bridge + message-log (integração)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  function setup(opts: { historyUp: boolean; capture?: Array<Record<string, unknown>> } = { historyUp: true }) {
    const dir = mkdtempSync(path.join(tmpdir(), "bridge-log-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BridgeStore(path.join(dir, "b.sqlite3"));
    cleanups.push(() => store.close());

    const seen: Array<{ chatJid: string; text: string }> = [];
    const adapter: ChannelAdapter = {
      start: async () => {},
      stop: async () => {},
      sendMessage: async (chatJid: string, text: string) => {
        seen.push({ chatJid, text });
        return { id: `sent-${seen.length}` };
      },
      onMessage: () => {},
    };
    const created: string[] = [];
    const opencode: OpenCodeClient = {
      async createSession() {
        const sessionID = `ses-${created.length + 1}`;
        created.push(sessionID);
        return { sessionID };
      },
      async prompt(_sessionID, parts) {
        return [{ type: "text", text: `resposta: ${parts.map((p) => p.text).join("")}` }];
      },
    };
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit = {}) => {
      if (!opts.historyUp) throw new Error("ECONNREFUSED");
      opts.capture?.push(JSON.parse(init.body as string));
      return respond(200);
    }) as unknown as typeof fetch;
    const pusher = new HistoryPusher({ url: "http://127.0.0.1:8790", fetchImpl });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
    const messageLog = new MessageLogger(store, pusher, logger);

    const fed: Array<(m: InboundMessage) => void> = [];
    // reuso do feed do adapter: intercepta o handler registrado
    const realOnMessage = adapter.onMessage.bind(adapter);
    adapter.onMessage = (cb) => {
      fed.push(cb);
      realOnMessage(cb);
    };

    const config = {
      groupJid: "1203630@g.us",
      groupName: "IA",
      ownerJids: ["559999999999@s.whatsapp.net"],
      permissionMode: "ask" as const,
      permissionTimeoutMs: 1000,
      rateLimitPerMin: 100,
      botJid: "",
      mediaMaxMb: 20,
      mediaTmpDir: path.join(dir, "tmp"),
      promptMediaTimeoutMs: 1000,
      mediaVideoFrames: 3,
      wahaSession: "bridge",
      wahaUrl: "http://127.0.0.1:3000",
      wahaApiKey: "k",
      wahaWebhookPort: 8932,
      opencodeUrl: "http://127.0.0.1:4096",
      bridgeWebhookToken: "",
      dbPath: path.join(dir, "b.sqlite3"),
      logLevel: "info",
      botName: "OpenCode",
      qrLivePort: 8933,
      historyUrl: "http://127.0.0.1:8790",
      whisper: { enabled: false, timeoutMs: 1000, language: "pt" },
    };
    const media = {
      saveForPrompt: async () => ({
        path: path.join(dir, "tmp", "media-x.jpg"),
        mimetype: "image/jpeg",
        frames: [],
      }),
      cleanup: () => {},
    };
    const bridge = startBridge({ config, store, adapter, opencode, media, messageLog, logger });
    return { bridge, store, seen, feed: (m: InboundMessage) => fed[0]?.(m), pusher, fetchImpl };
  }

  it("inbound com mídia → log com media_metadata; resposta outbound → log com session_id; push entregue", async () => {
    const capture: Array<Record<string, unknown>> = [];
    const t = setup({ historyUp: true, capture });

    t.feed(msg({ text: "analisa essa foto", media: { mimetype: "image/jpeg", filename: "f.jpg", size: 555 } }));
    await vi.waitFor(() => expect(t.seen).toHaveLength(1)); // resposta enviada
    await t.pusher.flush();

    const rows = t.store.listMessages(10);
    const inbound = rows.find((r) => r.direction === "inbound");
    const outbound = rows.find((r) => r.direction === "outbound");
    expect(inbound).toMatchObject({
      chat: "1203630@g.us",
      sender: "559999999999@s.whatsapp.net",
      text: "analisa essa foto",
      mediaMetadata: { mimetype: "image/jpeg", filename: "f.jpg", size: 555 },
    });
    expect(outbound).toMatchObject({ chat: "1203630@g.us", sessionId: "ses-1" });
    expect(outbound!.text.startsWith("resposta:")).toBe(true);

    // payload normalizado ao history (contrato do plano)
    const inboundPayload = capture.find((c) => c.text === "analisa essa foto");
    // inbound no 1º prompt vai SEM session_id (a sessão é criada depois, na
    // fila) — decisão documentada no bridge; outbound sempre tem session_id.
    expect(inboundPayload).toMatchObject({
      source: "whatsapp",
      chat: "1203630@g.us",
      sender: "559999999999@s.whatsapp.net",
      media_metadata: { mimetype: "image/jpeg", filename: "f.jpg", size: 555 },
    });
    expect(capture.some((c) => c.text === outbound!.text && c.session_id === "ses-1")).toBe(true);
  });

  it("history FORA do ar: fluxo do WhatsApp segue (resposta enviada), mensagens ficam no store e na fila", async () => {
    const t = setup({ historyUp: false });
    t.feed(msg({ text: "prompt normal" }));
    await vi.waitFor(() => expect(t.seen).toHaveLength(1)); // resposta NÃO quebra
    expect(t.fetchImpl).toHaveBeenCalled();

    const rows = t.store.listMessages(10);
    expect(rows.some((r) => r.direction === "inbound" && r.text === "prompt normal")).toBe(true);
    expect(rows.some((r) => r.direction === "outbound")).toBe(true);
    // fila retida para retry (pusher não perde, só espera o history voltar)
    expect(t.pusher.pending).toBeGreaterThan(0);
  });

  it("eco do bot (fromMe) e duplicata WAHA NÃO geram log duplicado", () => {
    const t = setup({ historyUp: true });
    const m = msg({ text: "original", id: "dup-1" });
    t.feed(m);
    t.feed({ ...m }); // re-entrega WAHA (message + message.any)
    t.feed(msg({ id: "eco-1", fromMe: true, senderJid: "bot@s.whatsapp.net", text: "eco" }));
    const inboundRows = t.store.listMessages(20).filter((r) => r.direction === "inbound");
    expect(inboundRows).toHaveLength(1);
    expect(inboundRows[0]!.text).toBe("original");
  });
});
