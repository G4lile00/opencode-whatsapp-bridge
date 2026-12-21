// Log de mensagens + push ao history (rag-historico, W5/W6).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HistoryPusher, MessageLogger, mediaMetadataOf } from "../src/message-log.js";
import { BridgeStore } from "../src/store.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: "m1",
    chatJid: "1203630@g.us",
    senderJid: "5599@s.whatsapp.net",
    fromMe: false,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
}

const respond = (status: number) => new Response("{}", { status });

describe("mediaMetadataOf", () => {
  it("extrai mimetype/filename/size da mídia e info de quoted", () => {
    expect(
      mediaMetadataOf(msg({ media: { mimetype: "image/jpeg", filename: "f.jpg", size: 123 } })),
    ).toEqual({ mimetype: "image/jpeg", filename: "f.jpg", size: 123 });
    expect(mediaMetadataOf(msg({ quoted: { text: "", hasMedia: true, mediaMimetype: "audio/ogg" } }))).toEqual({
      quotedMedia: true,
      quotedMimetype: "audio/ogg",
    });
    expect(mediaMetadataOf(msg())).toBeUndefined();
  });
});

describe("HistoryPusher", () => {
  it("HISTORY_URL vazio = desativado: não enfileira nem chama fetch", () => {
    const fetchImpl = vi.fn();
    const p = new HistoryPusher({ url: "", fetchImpl: fetchImpl as unknown as typeof fetch });
    p.push({ source: "whatsapp", timestamp: 1, chat: "c", text: "t" });
    expect(p.enabled).toBe(false);
    expect(p.pending).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("POST em ${url}/messages com payload normalizado (source whatsapp)", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return respond(200);
    }) as unknown as typeof fetch;
    const p = new HistoryPusher({ url: "http://127.0.0.1:8790", fetchImpl });
    p.push({ source: "whatsapp", timestamp: 1, chat: "c", text: "t", sender: "s" });
    await p.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:8790/messages");
    const body = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ source: "whatsapp", chat: "c", text: "t", sender: "s" });
    expect(p.pending).toBe(0);
  });

  it("history fora do ar: falha silenciosa, fila retida, retry depois funciona", async () => {
    let up = false;
    const seen: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string, init: RequestInit = {}) => {
      if (!up) throw new Error("ECONNREFUSED");
      seen.push(JSON.parse(init.body as string));
      return respond(200);
    }) as unknown as typeof fetch;
    const logger = makeLogger();
    const p = new HistoryPusher({ url: "http://127.0.0.1:8790", fetchImpl, logger });
    p.push({ source: "whatsapp", timestamp: 1, chat: "c", text: "a" });
    await p.flush();
    expect(p.pending).toBe(1); // retida
    expect(logger.warn).toHaveBeenCalled(); // com log, sem exceção

    up = true; // history volta
    p.push({ source: "whatsapp", timestamp: 2, chat: "c", text: "b" });
    await p.flush();
    expect(p.pending).toBe(0);
    expect(seen.map((s) => s.text)).toEqual(["a", "b"]); // retry entregou a 1ª
  });

  it("HTTP 5xx também mantém na fila (falha silenciosa com warn)", async () => {
    const fetchImpl = (async () => respond(500)) as unknown as typeof fetch;
    const p = new HistoryPusher({ url: "http://127.0.0.1:8790", fetchImpl, logger: makeLogger() });
    p.push({ source: "whatsapp", timestamp: 1, chat: "c", text: "a" });
    await p.flush();
    expect(p.pending).toBe(1);
  });

  it("fila limitada: drop-oldest (nunca cresce sem teto)", () => {
    const p = new HistoryPusher({ url: "http://127.0.0.1:8790", fetchImpl: (async () => respond(500)) as unknown as typeof fetch });
    for (let i = 0; i < 5010; i++) {
      p.push({ source: "whatsapp", timestamp: i, chat: "c", text: `t${i}` });
    }
    expect(p.pending).toBeLessThanOrEqual(5000);
  });
});

describe("MessageLogger", () => {
  let dir = "";
  let store: BridgeStore;
  afterEach(() => {
    store?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  function makeLoggerWithStore() {
    dir = mkdtempSync(path.join(tmpdir(), "msg-log-"));
    store = new BridgeStore(path.join(dir, "b.sqlite3"));
    return store;
  }

  it("grava inbound no store e empurra payload normalizado ao history", async () => {
    const store = makeLoggerWithStore();
    const seen: Array<Record<string, unknown>> = [];
    const pusher = new HistoryPusher({
      url: "http://127.0.0.1:8790",
      fetchImpl: (async (_u: string, init: RequestInit = {}) => {
        seen.push(JSON.parse(init.body as string));
        return respond(200);
      }) as unknown as typeof fetch,
    });
    const logger = new MessageLogger(store, pusher);
    logger.logInbound(msg({ text: "foto do boleto", media: { mimetype: "image/jpeg", size: 9 } }), "ses_wa_1");
    const rows = store.listMessages();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      direction: "inbound",
      chat: "1203630@g.us",
      sender: "5599@s.whatsapp.net",
      sessionId: "ses_wa_1",
      mediaMetadata: { mimetype: "image/jpeg", size: 9 },
    });
    await pusher.flush();
    expect(seen[0]).toMatchObject({
      source: "whatsapp",
      session_id: "ses_wa_1",
      chat: "1203630@g.us",
      text: "foto do boleto",
      media_metadata: { mimetype: "image/jpeg", size: 9 },
    });
  });

  it("store falhando NUNCA quebra o chamador (fluxo do WhatsApp intocado)", () => {
    const broken = {
      logMessage: () => {
        throw new Error("db locked");
      },
    };
    const logger = new MessageLogger(broken, new HistoryPusher({ url: "" }), makeLogger());
    expect(() => logger.logInbound(msg())).not.toThrow();
    expect(() => logger.logOutbound({ chatJid: "c", text: "r" })).not.toThrow();
  });
});
