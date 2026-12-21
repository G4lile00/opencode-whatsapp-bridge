// Masking categorizado no wa-bridge: 4 categorias na tabela messages, payload
// do pusher mascarado, PROMPT do opencode intacto (texto cru), padrões PCRE
// (?i) funcionando. Porta do opencode-history (src/mask.ts), mesma lista.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { DEFAULT_PATTERNS, compilePatterns, loadPatterns, maskText } from "../src/mask.js";
import { HistoryPusher, MessageLogger } from "../src/message-log.js";
import { BridgeStore } from "../src/store.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

const respond = (status: number) => new Response("{}", { status });

const p = compilePatterns(DEFAULT_PATTERNS);

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    chatJid: "1203630@g.us",
    senderJid: "559999999999@s.whatsapp.net",
    fromMe: false,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeLogger(): Logger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
}

describe("maskText (unitário, porta do history)", () => {
  it("mascara chave API → [REDACTED:chave_api]", () => {
    expect(maskText("a chave é sk-AbCdEfGhIjKlMnOpQrSt ok", p)).toBe("a chave é [REDACTED:chave_api] ok");
  });

  it("mascara token Bearer/JWT → [REDACTED:token]", () => {
    expect(maskText("Authorization: Bearer abcdef123456", p)).toBe("[REDACTED:token]");
    expect(maskText("jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.abc123", p)).toContain("[REDACTED:token]");
  });

  it("mascara senha → [REDACTED:senha]", () => {
    expect(maskText("senha=MinhaS3cr3t!", p)).toContain("[REDACTED:senha]");
  });

  it("mascara CPF, cartão e endereço → [REDACTED:sensivel]", () => {
    expect(maskText("CPF 123.456.789-00", p)).toContain("[REDACTED:sensivel]");
    expect(maskText("cartão 4012 8888 8888 1881", p)).toContain("[REDACTED:sensivel]");
    expect(maskText("moradia:\nRua das Flores, 123 - Centro", p)).toContain("[REDACTED:sensivel]");
  });

  it("padrões PCRE-style com flag inline (?i) compilam e funcionam", () => {
    // (?i) é PCRE — sem a conversão, new RegExp lança SyntaxError
    expect(maskText("PASSWORD: hunter2secret", p)).toContain("[REDACTED:senha]");
    expect(maskText("token: abcdefghijklmnop123456", p)).toContain("[REDACTED:token]");
    // compilePatterns de DEFAULT_PATTERNS nunca lança
    expect(() => compilePatterns(DEFAULT_PATTERNS)).not.toThrow();
  });

  it("texto sem segredo passa intacto", () => {
    const t = "bom dia, como está o deploy?";
    expect(maskText(t, p)).toBe(t);
  });

  it("loadPatterns: arquivo válido substitui; ausente/inválido → default embutido", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mask-"));
    try {
      const file = path.join(dir, "patterns.json");
      writeFileSync(file, JSON.stringify([{ category: "cnpj", pattern: "\\b\\d{2}\\.\\d{3}\\.\\d{3}/\\d{4}-\\d{2}\\b" }]));
      const ok = loadPatterns(file);
      expect(maskText("CNPJ 12.345.678/0001-99", ok.patterns)).toContain("[REDACTED:cnpj]");
      const missing = loadPatterns(path.join(dir, "nope.json"));
      expect(missing.warning).toBeUndefined();
      expect(maskText("sk-AbCdEfGhIjKlMnOpQr", missing.patterns)).toContain("[REDACTED:chave_api]");
      writeFileSync(file, "não é json");
      const bad = loadPatterns(file);
      expect(bad.warning).toBeDefined();
      expect(maskText("sk-AbCdEfGhIjKlMnOpQr", bad.patterns)).toContain("[REDACTED:chave_api]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("masking no MessageLogger (store + push)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  function setup() {
    const dir = mkdtempSync(path.join(tmpdir(), "masking-log-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BridgeStore(path.join(dir, "b.sqlite3"));
    cleanups.push(() => store.close());
    const capture: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit = {}) => {
      capture.push(JSON.parse(init.body as string));
      return respond(200);
    }) as unknown as typeof fetch;
    const pusher = new HistoryPusher({ url: "http://127.0.0.1:8790", fetchImpl });
    const logger = makeLogger();
    const messageLog = new MessageLogger(store, pusher, logger);
    return { store, pusher, capture, messageLog };
  }

  it("as 4 categorias chegam mascaradas na tabela messages E no payload do push", async () => {
    const t = setup();
    t.messageLog.logInbound(msg({ text: "chave sk-AbCdEfGhIjKlMnOpQr e senha=abc123" }));
    t.messageLog.logInbound(msg({ text: "Bearer abcdef123456 / CPF 123.456.789-00" }));
    t.messageLog.logOutbound({ chatJid: "1203630@g.us", text: "password: topsecret999", sessionId: "ses-1" });
    await t.pusher.flush();

    const rows = t.store.listMessages(10);
    expect(rows.some((r) => r.direction === "inbound" && r.text.includes("[REDACTED:chave_api]") && r.text.includes("[REDACTED:senha]"))).toBe(true);
    expect(rows.some((r) => r.text.includes("[REDACTED:token]") && r.text.includes("[REDACTED:sensivel]"))).toBe(true);
    expect(rows.some((r) => r.direction === "outbound" && r.text.includes("[REDACTED:senha]"))).toBe(true);
    // nada cru no banco
    for (const r of rows) {
      expect(r.text).not.toContain("sk-AbCdEfGhIjKlMnOpQr");
      expect(r.text).not.toContain("abc123");
      expect(r.text).not.toContain("123.456.789-00");
      expect(r.text).not.toContain("topsecret999");
    }
    // payload do pusher igualmente mascarado
    expect(t.capture.length).toBe(3);
    for (const c of t.capture) {
      expect(String(c.text)).not.toContain("sk-AbCdEfGhIjKlMnOpQr");
      expect(String(c.text)).not.toContain("123.456.789-00");
    }
    expect(t.capture.some((c) => String(c.text).includes("[REDACTED:chave_api]"))).toBe(true);
  });

  it("texto sem segredo não é alterado", async () => {
    const t = setup();
    t.messageLog.logInbound(msg({ text: "bom dia" }));
    await t.pusher.flush();
    expect(t.store.listMessages(10)[0]!.text).toBe("bom dia");
    expect(t.capture[0]!.text).toBe("bom dia");
  });
});

describe("masking não vaza para o PROMPT do opencode (integração bridge)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  it("prompt parts recebem o texto CRU; log e push recebem mascarado", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "masking-bridge-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new BridgeStore(path.join(dir, "b.sqlite3"));
    cleanups.push(() => store.close());

    const adapter: ChannelAdapter = {
      start: async () => {},
      stop: async () => {},
      sendMessage: async () => ({ id: "s1" }),
      onMessage: () => {},
    };
    const capturedParts: Array<Array<{ type: string; text: string }>> = [];
    const opencode: OpenCodeClient = {
      async createSession() {
        return { sessionID: "ses-1" };
      },
      async prompt(_sessionID, parts) {
        capturedParts.push(parts);
        return [{ type: "text", text: "ok" }];
      },
    };
    const capture: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit = {}) => {
      capture.push(JSON.parse(init.body as string));
      return respond(200);
    }) as unknown as typeof fetch;
    const pusher = new HistoryPusher({ url: "http://127.0.0.1:8790", fetchImpl });
    const logger = makeLogger();
    const messageLog = new MessageLogger(store, pusher, logger);

    const config = {
      groupJid: "1203630@g.us",
      groupName: "IA",
      ownerJids: ["559999999999@s.whatsapp.net"],
      permissionMode: "auto" as const,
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
    // wrapper instalado ANTES do startBridge: captura o handler que o bridge registrar
    const fed: Array<(m: InboundMessage) => void> = [];
    const realOnMessage = adapter.onMessage.bind(adapter);
    adapter.onMessage = (cb) => {
      fed.push(cb);
      realOnMessage(cb);
    };
    const bridge = startBridge({ config, store, adapter, opencode, messageLog, logger });
    cleanups.push(() => bridge.stop());

    const secret = "analise o token sk-AbCdEfGhIjKlMnOpQrStUv hoje";
    fed[0]?.(msg({ text: secret }));
    await vi.waitFor(() => expect(capturedParts.length).toBeGreaterThan(0));
    await pusher.flush();

    // PROMPT: texto CRU (opencode precisa do valor real para trabalhar)
    const promptText = capturedParts[0]!.map((part) => part.text).join("");
    expect(promptText).toContain("sk-AbCdEfGhIjKlMnOpQrStUv");
    expect(promptText).not.toContain("[REDACTED");

    // LOG/PUSH: mascarado
    const row = store.listMessages(10).find((r) => r.direction === "inbound");
    expect(row!.text).not.toContain("sk-AbCdEfGhIjKlMnOpQr");
    expect(row!.text).toContain("[REDACTED:chave_api]");
    expect(String(capture.find((c) => c.direction !== "outbound")?.text)).toContain("[REDACTED:chave_api]");
  });
});
