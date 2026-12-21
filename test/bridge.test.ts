// Testes do bridge core — caminho crítico do MVP (B3).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyChat, extractReplyText, isOwner, startBridge, type ChannelAdapter, type OpenCodeClient } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { BridgeStore } from "../src/store.js";
import { AdminCommands } from "../src/commands.js";
import { SentIds } from "../src/sent-ids.js";
import { MediaTooLargeError } from "../src/waha-client.js";
import { MediaUnsupportedError } from "../src/media.js";
import type { MediaBridgeService } from "../src/bridge.js";
import type { InboundMessage } from "../src/types.js";
import type { Logger } from "pino";

function makeFakeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as Logger & { error: ReturnType<typeof vi.fn> };
}

function baseEnv() {
  return {
    WAHA_API_KEY: "test-key",
    GROUP_JID: "1203630@g.us",
    OWNER_JIDS: "559999999999@s.whatsapp.net,123456789@lid",
    PERMISSION_MODE: "ask",
    DB_PATH: "",
  };
}

function makeConfig(envOverrides: Record<string, string> = {}) {
  return loadConfig({ ...baseEnv(), ...envOverrides });
}

function msg(overrides: Partial<InboundMessage>): InboundMessage {
  return {
    id: "m1",
    chatJid: "1203630@g.us",
    senderJid: "559999999999@s.whatsapp.net",
    fromMe: false,
    text: "oi",
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeFakeAdapter() {
  const sent: Array<{ chatJid: string; text: string }> = [];
  let handler: ((m: InboundMessage) => void) | null = null;
  const adapter: ChannelAdapter = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    sendMessage: vi.fn(async (chatJid: string, text: string) => {
      sent.push({ chatJid, text });
    }),
    onMessage(cb: (m: InboundMessage) => void) {
      handler = cb;
    },
  };
  return { adapter, sent, feed: (m: InboundMessage) => handler?.(m) };
}

function makeFakeOpencode(overrides: Partial<OpenCodeClient> = {}) {
  const created: Array<{ permissionAction: string }> = [];
  const prompts: Array<{ sessionID: string; text: string; opts?: { timeoutMs?: number } }> = [];
  const pending: Array<(v: Array<{ type: string; text?: string }>) => void> = [];
  const opencode: OpenCodeClient = {
    async createSession(opts) {
      created.push({ permissionAction: opts.permissionAction });
      return { sessionID: `sess-${created.length}` };
    },
    prompt(sessionID, parts, opts) {
      prompts.push({ sessionID, text: parts.map((p) => p.text).join(""), opts });
      return new Promise((resolve) => pending.push(resolve));
    },
    ...overrides,
  };
  return {
    opencode,
    created,
    prompts,
    /** Libera a 1ª prompt pendente com a resposta dada. */
    resolvePrompt(reply: string) {
      const fn = pending.shift();
      expect(fn).toBeDefined();
      fn!([{ type: "text", text: reply }]);
    },
  };
}

describe("isOwner (normalização número ↔ LID)", () => {
  const owners = ["559999999999@s.whatsapp.net", "123456789@lid"];
  it("casa jid exato", () => {
    expect(isOwner("559999999999@s.whatsapp.net", owners)).toBe(true);
    expect(isOwner("123456789@lid", owners)).toBe(true);
  });
  it("casa mesma parte local com domínio trocado", () => {
    expect(isOwner("559999999999@lid", owners)).toBe(true);
    expect(isOwner("123456789@s.whatsapp.net", owners)).toBe(true);
  });
  it("rejeita não-dono", () => {
    expect(isOwner("777@lid", owners)).toBe(false);
    expect(isOwner("777@s.whatsapp.net", owners)).toBe(false);
  });
  it("rejeita jid sem @", () => {
    expect(isOwner("559999999999", owners)).toBe(true); // parte local casa
    expect(isOwner("", owners)).toBe(false);
  });
});

describe("extractReplyText", () => {
  it("junta parts text não-ignored", () => {
    expect(
      extractReplyText([
        { type: "text", text: "parte 1" },
        { type: "step-start" },
        { type: "text", text: " ignored ", ignored: true },
        { type: "text", text: "parte 2" },
      ]),
    ).toBe("parte 1\nparte 2");
  });
  it("retorna vazio sem parts de texto", () => {
    expect(extractReplyText([{ type: "step-start" }])).toBe("");
  });
});

describe("startBridge — caminho crítico", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-test-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeStore(): BridgeStore {
    return new BridgeStore(join(tmpDir, "bridge.sqlite3"));
  }

  it("dono dispara prompt na sessão criada e resposta volta pelo adapter", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "listar arquivos" }));

    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]).toMatchObject({ sessionID: "sess-1", text: "listar arquivos" });
    expect(oc.created[0]?.permissionAction).toBe("ask"); // PERMISSION_MODE default

    oc.resolvePrompt("aqui estão");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ chatJid: "1203630@g.us", text: "aqui estão" });
  });

  it("reaproveita sessão do store (cria só uma vez)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    store.upsertSession(cfg.groupJid, "sess-existente");
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));

    oc.resolvePrompt("resp um"); // libera a fila para a 2ª
    feed(msg({ id: "m2", text: "dois" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    oc.resolvePrompt("resp dois");

    expect(oc.created).toHaveLength(0);
    expect(oc.prompts.every((p) => p.sessionID === "sess-existente")).toBe(true);
  });

  it.each([
    ["deny-all", "deny"],
    ["allow", "allow"],
    ["ask", "ask"],
  ] as const)("PERMISSION_MODE=%s → action=%s na criação de sessão", async (mode, action) => {
    const cfg = makeConfig({ PERMISSION_MODE: mode });
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "x" }));
    await vi.waitFor(() => expect(oc.created).toHaveLength(1));
    expect(oc.created[0]?.permissionAction).toBe(action);
  });

  it("não-dono não dispara prompt", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ senderJid: "777@lid", text: "ejecuta" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("fromMe é ignorado (anti-eco)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ fromMe: true }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("chat diferente do GROUP_JID é ignorado", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ chatJid: "outro@g.us" }));
    feed(msg({ chatJid: "559999999999@s.whatsapp.net" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("fila serializa: 2ª msg do dono só roda após 1ª terminar", async () => {
    const cfg = makeConfig({ RATE_LIMIT_PER_MIN: "10" });
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ id: "m1", text: "primeira" }));
    feed(msg({ id: "m2", text: "segunda" }));

    // fila serial: só a 1ª chega ao opencode até a 1ª terminar
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts.map((p) => p.text)).toEqual(["primeira"]);

    oc.resolvePrompt("resp 1");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts[1]?.text).toBe("segunda");

    oc.resolvePrompt("resp 2");
  });

  it("erro do opencode → mensagem de sistema no grupo", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const logger = makeFakeLogger();
    const oc = makeFakeOpencode({
      prompt: async () => {
        throw new Error("boom");
      },
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "quebra" }));

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ chatJid: "1203630@g.us", text: "Error: failed to reach OpenCode." });
    expect(logger.error).toHaveBeenCalled();
  });

  it("erro ao criar sessão também vira mensagem de sistema", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode({
      createSession: async () => {
        throw new Error("down");
      },
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "x" }));

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.text).toBe("Error: failed to reach OpenCode.");
  });

  it("resposta vazia (sem parts text) envia fallback ao grupo (não mais silêncio)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "x" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]?.text).toBe(
      "OpenCode respondeu sem conteúdo de texto — verifique os logs do bridge.",
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: "sess-1" }),
      "OpenCode respondeu sem conteúdo de texto",
    );
  });

  it("rate limit: bloqueia após N msgs/min com 1 aviso", async () => {
    const cfg = makeConfig({ RATE_LIMIT_PER_MIN: "2" });
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode({ prompt: async () => [{ type: "text", text: "ok" }] });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ id: "m1", text: "a" }));
    feed(msg({ id: "m2", text: "b" }));
    feed(msg({ id: "m3", text: "c" }));
    feed(msg({ id: "m4", text: "d" }));

    // respostas "ok" das 2 primeiras + exatamente 1 aviso de rate limit
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    const rateLimitMsgs = sent.filter((s) => s.text.startsWith("Rate limit"));
    expect(rateLimitMsgs).toHaveLength(1);
    expect(sent.filter((s) => s.text === "ok")).toHaveLength(2);
  });

  it("texto iniciando com / do dono não vira prompt e vai para permissions.onOwnerMessage", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: string[] = [];
    const permissions = { onPermissionAsked: async () => "reject" as const, onOwnerMessage: (t: string) => received.push(t) };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions });
    feed(msg({ text: "/status" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["/status"]);
    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("sem permissions injetado, '/' é apenas descartado", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "/comando" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe("grupo não resolvido (GROUP_NAME → JID no boot)", () => {
  it("GROUP_JID vazio: não processa nada e loga erro claro", async () => {
    const cfg = { ...makeConfig(), groupJid: "" }; // resolvedor (waha-client) não rodou
    const store = new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Grupo 'IA' não resolvido"),
    );
  });

  it("GROUP_JID placeholder REPLACE_WITH: idem", async () => {
    const cfg = { ...makeConfig(), groupJid: "REPLACE_WITH_GROUP_JID@g.us" };
    const store = new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("não resolvido"));
  });
});

describe("roteamento de decisões do dono (SIM/NÃO / pendente / /)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
  }
  function makePermissions(opts: { hasPending?: () => boolean } = {}) {
    const received: string[] = [];
    return {
      received,
      handler: {
        onPermissionAsked: async () => "reject" as const,
        onOwnerMessage: (t: string) => received.push(t),
        ...(opts.hasPending ? { hasPending: opts.hasPending } : {}),
      },
    };
  }

  it("SIM/NÃO/NAO (case-insensitive, com espaços) vão ao handler e não viram prompt", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "SIM" }));
    feed(msg({ id: "m2", text: "  nao  " }));
    feed(msg({ id: "m3", text: "NÃO" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["SIM", "  nao  ", "NÃO"]);
    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("regressão: sessão reusada do store é marcada como própria (markOwnSession)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    store.upsertSession(cfg.groupJid, "sess-existente");
    const { adapter, feed } = makeFakeAdapter();
    const marked: string[] = [];
    const oc = makeFakeOpencode({
      markOwnSession: (sid: string) => marked.push(sid),
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    feed(msg({ text: "um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));

    expect(marked).toEqual(["sess-existente"]);
    expect(oc.created).toHaveLength(0); // reuso: não cria sessão nova
  });

  it("regressão: 'yes' do dono com pendente vai a permissions e NÃO vira prompt (decisões em inglês)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions({ hasPending: () => true });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "yes" }));
    feed(msg({ id: "m2", text: "YES." }));
    feed(msg({ id: "m3", text: "no" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["yes", "YES.", "no"]);
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("regressão: 'yes' SEM pendente também não vira prompt (é decisão reconhecida)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "yes" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["yes"]); // roteado ao handler (que ignora sem pendente)
    expect(oc.prompts).toHaveLength(0);
  });

  it("hasPending true: TODO texto do dono vai ao handler, nada ao opencode", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions({ hasPending: () => true });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "bom dia" }));
    feed(msg({ id: "m2", text: "tudo bem?" }));
    feed(msg({ id: "m3", text: "sim" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["bom dia", "tudo bem?", "sim"]);
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("sem pendente: 'bom dia' vira prompt, SIM ainda vai ao handler", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "bom dia" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toBe("bom dia");

    feed(msg({ id: "m2", text: "SIM" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(["SIM"]);
    expect(oc.prompts).toHaveLength(1); // não cresceu
    expect(sent.filter((s) => s.text === "resp")).toHaveLength(0);
  });

  it("'/' sempre vai ao handler, com ou sem pendente", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const { handler, received } = makePermissions({ hasPending: () => false });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions: handler });
    feed(msg({ id: "m1", text: "/status" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(received).toEqual(["/status"]);
    expect(oc.prompts).toHaveLength(0);
  });
});

describe("dedupe WAHA (message + message.any entregam o mesmo payload)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-test-")), "b.sqlite3"));
  }
  it("mesmo payload 2x → processado UMA vez", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed, sent } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    // WAHA entrega o MESMO payload em `message` e depois em `message.any`.
    const payload = msg({ id: "waha-1", text: "lista os arquivos" });
    feed(payload);
    feed({ ...payload }); // segunda entrega, mesmo id + texto
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(1); // não duplicou
    oc.resolvePrompt("pronto");
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.filter((s) => s.text === "pronto")).toHaveLength(1); // resposta única
  });

  it("payload DIFERENTE com mesmo id → processado", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    feed(msg({ id: "waha-2", text: "primeira" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("ok1");
    feed(msg({ id: "waha-2", text: "segunda" })); // mesmo id, texto diferente → NÃO é dedupe
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(2));
    expect(oc.prompts.map((p) => p.text)).toEqual(["primeira", "segunda"]);
  });
});

// ---- Ciclo 2 (passo A3): roteamento multi-chat (self-chat, chats registrados) ----

function makeConfigMultiChat(envOverrides: Record<string, string> = {}) {
  // CONTRATO-CONSUMIDOR: config.botJid (env BOT_JID) é campo novo do ciclo 2 —
  // ainda não existe no tipo Config (dono: src/config.ts).
  return { ...makeConfig(envOverrides), botJid: "559999999999@s.whatsapp.net" } as ReturnType<typeof makeConfig> & { botJid: string };
}

describe("classifyChat / classifyFromMe (helpers puros)", () => {
  const group = "1203630@g.us";
  const bot = "559999999999@s.whatsapp.net";
  it("classifica grupo alvo, self-chat, registrado e desconhecido", () => {
    expect(classifyChat(group, { groupJid: group, botJid: bot })).toBe("grupo-alvo");
    expect(classifyChat(bot, { groupJid: group, botJid: bot })).toBe("self-chat");
    expect(classifyChat("55112233@s.whatsapp.net", { groupJid: group, botJid: bot, registered: ["55112233@s.whatsapp.net"] })).toBe("chat-registrado");
    expect(classifyChat("outro@g.us", { groupJid: group, botJid: bot, registered: ["55112233@s.whatsapp.net"] })).toBe("desconhecido");
  });
  it("sem botJid, multi-chat desligado: só grupo-alvo é reconhecido", () => {
    expect(classifyChat(bot, { groupJid: group })).toBe("desconhecido");
    // registrado SEM a lista → desconhecido (o gate de multiChat é do bridge,
    // que só consulta store.listChats quando BOT_JID está configurado)
    expect(classifyChat("55112233@s.whatsapp.net", { groupJid: group })).toBe("desconhecido");
  });
  it("fromMe (ciclo 2 merged): classificação única em src/sent-ids.ts — coberta pelos fluxos do startBridge abaixo (eco descartado, dono no self-chat)");
});

describe("roteamento multi-chat (startBridge)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-mc-")), "b.sqlite3"));
  }
  const SELF_CHAT_JID = "559999999999@s.whatsapp.net";
  const REGISTERED = "55112233@s.whatsapp.net";

  function selfMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
    return {
      id: "s1",
      chatJid: SELF_CHAT_JID,
      senderJid: SELF_CHAT_JID,
      fromMe: true, // "message yourself" chega com fromMe=true
      text: "oi",
      timestamp: Date.now(),
      ...overrides,
    };
  }

  it("dono no self-chat (fromMe, id fora do cache) executa comando e prompt", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const replies: string[] = [];
    const commands = {
      handleCommand: async (text: string) => {
        replies.push(text);
        return { handled: true, reply: "status: ok" };
      },
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    feed(selfMsg({ id: "s-cmd", text: "/status" }));
    feed(selfMsg({ id: "s-prompt", text: "listar arquivos" }));

    await vi.waitFor(() => expect(replies).toEqual(["/status"]));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toBe("listar arquivos");
    await vi.waitFor(() => expect(sent.some((s) => s.chatJid === SELF_CHAT_JID && s.text === "status: ok")).toBe(true));
    // resposta do prompt volta ao SELF-CHAT (chat de origem), não ao grupo
    oc.resolvePrompt("resp self");
    await vi.waitFor(() => expect(sent.some((s) => s.chatJid === SELF_CHAT_JID && s.text === "resp self")).toBe(true));
  });

  it("eco no self-chat (fromMe + id no cache de enviados) é descartado", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    const sentIds = new SentIds();
    sentIds.record("eco-1"); // resposta que o próprio bridge enviou antes
    startBridge({
      config: cfg, store, adapter, opencode: oc.opencode,
      sentIds,
      logger: makeFakeLogger(),
    });
    feed(selfMsg({ id: "eco-1", text: "resposta do bot" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("chat registrado por NÃO-dono: só prompt, nunca comando/decisão", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    store.addChat(REGISTERED, "teste");
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const cmds: string[] = [];
    const permissionsReceived: string[] = [];
    const commands = { handleCommand: async (text: string) => { cmds.push(text); return { handled: true }; } };
    const permissions = {
      onPermissionAsked: async () => "reject" as const,
      onOwnerMessage: (t: string) => permissionsReceived.push(t),
    };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, permissions, logger: makeFakeLogger() });
    feed(msg({ chatJid: REGISTERED, senderJid: "777@lid", id: "r1", text: "/status" }));
    feed(msg({ chatJid: REGISTERED, senderJid: "777@lid", id: "r2", text: "SIM" }));

    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(cmds).toEqual([]); // comando nunca roda em chat-only
    expect(permissionsReceived).toEqual([]); // decisão de não-dono nunca resolve
    expect(oc.prompts[0]?.text).toBe("SIM"); // "SIM" de chat-only vira prompt comum
    expect(oc.prompts.some((p) => p.text === "/status")).toBe(false); // "/" é descartado
    oc.resolvePrompt("ok");
    await vi.waitFor(() => expect(sent.some((s) => s.chatJid === REGISTERED)).toBe(true));
  });

  it("pergunta pendente captura resposta do DONO no self-chat (decisão antes de comando/prompt)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const received: string[] = [];
    const permissions = {
      onPermissionAsked: async () => "once" as const,
      onOwnerMessage: (t: string) => received.push(t),
      hasPending: () => true,
    };
    const cmds: string[] = [];
    const commands = { handleCommand: async (text: string) => { cmds.push(text); return { handled: true }; } };

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, permissions, commands, logger: makeFakeLogger() });
    feed(selfMsg({ id: "s1", text: "bom dia" }));     // pendente: vai ao permissions
    feed(selfMsg({ id: "s2", text: "SIM" }));          // decisão: permissions (antes de comando)
    feed(selfMsg({ id: "s3", text: "/status" }));      // "/" vai ao ROUTER, não a permissions

    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(["bom dia", "SIM"]);
    expect(cmds).toEqual(["/status"]);
    expect(oc.prompts).toHaveLength(0); // nada virou prompt
  });

  it("chat não registrado e não-alvo é descartado (comportamento atual preservado)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });
    feed(msg({ chatJid: "99999@g.us", id: "x1", text: "oi" }));
    feed(msg({ chatJid: "5599887766@s.whatsapp.net", id: "x2", text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(oc.created).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ chatJid: "99999@g.us" }),
      "mensagem descartada: chat não alvo nem registrado",
    );
  });

  it("sem BOT_JID: self-chat e chats registrados continuam descartados (multi-chat desligado)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    store.addChat(REGISTERED, "teste");
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });
    feed(selfMsg({ id: "y1", text: "prompt do self-chat" })); // fromMe em chat qualquer
    feed(msg({ chatJid: REGISTERED, senderJid: "777@lid", id: "y2", text: "oi" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(oc.prompts).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

// ---- Wiring ciclo 2 (integracao): AdminCommands real + registro de ids no SentIds ----
describe("integração do wiring (AdminCommands real + SentIds)", () => {
  function makeStore(): BridgeStore {
    return new BridgeStore(join(mkdtempSync(join(tmpdir(), "bridge-wiring-")), "b.sqlite3"));
  }
  const SELF_CHAT_JID = "559999999999@s.whatsapp.net";

  function selfMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
    return {
      id: "s1",
      chatJid: SELF_CHAT_JID,
      senderJid: SELF_CHAT_JID,
      fromMe: true,
      text: "oi",
      timestamp: Date.now(),
      ...overrides,
    };
  }

  it("aceite (a): dono no self-chat executa comando via AdminCommands REAL (resposta ao chat de origem)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const commands = new AdminCommands({
      store,
      waha: { listChats: async () => [{ jid: "1203630@g.us", name: "IA" }] },
      config: cfg,
    });

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    feed(selfMsg({ id: "w1", text: "/chats" }));

    await vi.waitFor(() => expect(sent.some((m) => m.chatJid === SELF_CHAT_JID)).toBe(true));
    const reply = sent.find((m) => m.chatJid === SELF_CHAT_JID);
    // AdminCommands REAL respondeu /chats (store vazio) — o wiring entregou
    // a resposta ao chat de origem (self-chat).
    expect(reply?.text).toContain("Nenhum chat registrado");
    expect(oc.prompts).toHaveLength(0); // comando não vira prompt
  });

  it("aceite (d): envio do bridge registra os ids do WAHA no SentIds (anti-eco por id)", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    // adapter fake devolve o que o WAHA real devolve: { id } por sendText
    const sent: Array<{ chatJid: string; text: string }> = [];
    let seq = 0;
    let handler: ((m: InboundMessage) => void) | null = null;
    const adapter: ChannelAdapter = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      sendMessage: vi.fn(async (chatJid: string, text: string) => {
        sent.push({ chatJid, text });
        seq += 1;
        return { id: `FALSE_waha_${seq}` };
      }),
      onMessage(cb: (m: InboundMessage) => void) {
        handler = cb;
      },
    };
    const feed = (m: InboundMessage) => handler?.(m);
    const oc = makeFakeOpencode();
    const sentIds = new SentIds();

    startBridge({ config: cfg, store, adapter, opencode: oc.opencode, sentIds, logger: makeFakeLogger() });
    feed(selfMsg({ id: "w2", text: "listar arquivos" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    oc.resolvePrompt("resp");
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    // id devolvido pelo WAHA ficou gravado → a própria mensagem é reconhecida como eco
    expect(sentIds.isEcho("FALSE_waha_1")).toBe(true);
    expect(sentIds.isEcho("outra-msg")).toBe(false);
  });

  it("aceite (b) reforço: eco gravado via record é descartado no self-chat; dono entra", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const oc = makeFakeOpencode();
    const sentIds = new SentIds();
    sentIds.record("msg-do-proprio-bridge"); // resposta enviada pelo bridge antes

    const { adapter: adapter2, feed: feed2 } = makeFakeAdapter();
    startBridge({ config: cfg, store, adapter: adapter2, opencode: oc.opencode, sentIds, logger: makeFakeLogger() });
    feed2(selfMsg({ id: "msg-do-proprio-bridge", text: "eco" })); // descarta
    feed2(selfMsg({ id: "msg-do-dono", text: "comando real do dono" })); // entra como prompt

    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]?.text).toBe("comando real do dono");
  });
});

// ---- Mídia no bridge (feat/media, A4/A5) ----

function mediaMsg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return msg({
    id: "m-media",
    text: "olha a imagem",
    media: { mimetype: "image/png", url: "http://127.0.0.1:3000/api/files?file=x" },
    ...overrides,
  });
}

function makeMediaService(overrides: Partial<MediaBridgeService> = {}): MediaBridgeService & {
  saveForPrompt: ReturnType<typeof vi.fn>;
  cleanup: ReturnType<typeof vi.fn>;
} {
  return {
    saveForPrompt: vi.fn(async (m: InboundMessage) => ({
      mimetype: m.media?.mimetype ?? "image/png",
      path: "/tmp/media-fake/media-123e4567-e89b-42d3-a456-426614174000.png",
    })),
    cleanup: vi.fn(),
    ...overrides,
  };
}

/** Flush da microtask queue (prepareMedia → enqueue). */
async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

describe("startBridge — mídia (A4/A5)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-media-test-"));
  });

  function makeStore(): BridgeStore {
    return new BridgeStore(join(tmpDir, "bridge.sqlite3"));
  }

  it("dono envia imagem: prompt carrega addendum com caminho + timeout de mídia; cleanup após ciclo", async () => {
    const cfg = makeConfig({ PERMISSION_MODE: "ask" });
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(1);
    expect(oc.prompts[0]!.text).toContain("olha a imagem");
    expect(oc.prompts[0]!.text).toContain("media-123e4567");
    expect(oc.prompts[0]!.text).toContain("image/png");
    expect(oc.prompts[0]!.opts?.timeoutMs).toBe(cfg.promptMediaTimeoutMs);
    oc.resolvePrompt("vi a imagem");
    await flush();
    expect(sent.some((m) => m.text === "vi a imagem")).toBe(true);
    // A6: cleanup com arquivo + (sem frames) após o ciclo.
    expect(media.cleanup).toHaveBeenCalledWith(["/tmp/media-fake/media-123e4567-e89b-42d3-a456-426614174000.png"]);
  });

  it("texto puro (sem mídia) continua SEM timeout especial e SEM tocar mídia", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(msg({ text: "só texto" }));
    await flush();
    expect(oc.prompts[0]!.opts).toBeUndefined();
    expect(media.saveForPrompt).not.toHaveBeenCalled();
    oc.resolvePrompt("ok");
    await flush();
    expect(media.cleanup).not.toHaveBeenCalled();
  });

  it("mídia excedente ao limite → mensagem de limite e SEM prompt", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService({
      saveForPrompt: vi.fn(async () => {
        throw new MediaTooLargeError("grande demais");
      }),
    });
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => m.text.includes("limite"))).toBe(true);
    expect(media.cleanup).not.toHaveBeenCalled();
  });

  it("tipo não suportado → mensagem explicando tipos e SEM prompt", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService({
      saveForPrompt: vi.fn(async () => {
        throw new MediaUnsupportedError("application/zip");
      }),
    });
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg({ media: { mimetype: "application/zip" } }));
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => m.text.includes("imagem, áudio, vídeo e PDF"))).toBe(true);
  });

  it("falha de download → mensagem clara e SEM prompt", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService({
      saveForPrompt: vi.fn(async () => {
        throw new Error("WAHA 500");
      }),
    });
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => /consegui baixar/i.test(m.text))).toBe(true);
  });

  it("sem serviço de mídia injetado → mensagem 'não habilitado' e SEM prompt (nunca silêncio)", async () => {
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(sent.some((m) => m.text.includes("não está habilitado"))).toBe(true);
  });

  it("PERMISSION_MODE=deny-all: mídia segue o MESMO caminho do texto — sessão com action deny (nada de atalho)", async () => {
    const cfg = makeConfig({ PERMISSION_MODE: "deny-all" });
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg());
    await flush();
    expect(oc.created[0]!.permissionAction).toBe("deny");
    // O prompt acontece no modo deny-all (igual a texto), com as mesmas
    // regras — a mídia não altera a action nem cria canal próprio.
    expect(oc.prompts[0]!.text).toContain("media-123e4567");
    oc.resolvePrompt("ok");
    await flush();
  });

  it("não-dono fora do grupo/registrado com mídia → descartada (sem prompt)", async () => {
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: makeConfig(), store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(mediaMsg({ senderJid: "777@s.whatsapp.net", chatJid: "outro@g.us" }));
    await flush();
    expect(oc.prompts).toHaveLength(0);
    expect(media.saveForPrompt).not.toHaveBeenCalled();
  });

  it("chat-only com mídia: addendum chega no prompt pelo MESMO caminho de chat-only", async () => {
    const cfg = makeConfig({ BOT_JID: "558888888888@s.whatsapp.net" });
    const store = makeStore();
    store.upsertChat("557777777777@s.whatsapp.net", "chat", "Visitante");
    const fa = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store, adapter: fa.adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    fa.feed(mediaMsg({ chatJid: "557777777777@s.whatsapp.net", senderJid: "557777777777@s.whatsapp.net" }));
    await flush();
    expect(oc.prompts).toHaveLength(1);
    expect(oc.prompts[0]!.text).toContain("media-123e4567");
    oc.resolvePrompt("ok");
    await flush();
  });
});

describe("reloadSession (startBridge — /reload)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "wa-bridge-reload-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeStore() {
    return new BridgeStore(join(tmpDir, `db-${Math.random().toString(36).slice(2)}.sqlite3`));
  }

  it("job roda NA FILA: remove só DEPOIS do prompt em execução; próximo prompt cria sessão nova", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger: makeFakeLogger() });

    // prompt 1 enfileirado (pendendo no fake do opencode)
    feed(msg({ id: "p1", text: "prompt um" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(store.getSession(cfg.groupJid)?.sessionId).toBe("sess-1");

    // /reload enquanto o prompt 1 está "em execução"
    const reloadPromise = handle.reloadSession(cfg.groupJid);
    await new Promise((r) => setTimeout(r, 20));
    // NÃO removeu ainda: fila ocupada com o prompt 1 (sessão antiga preservada)
    expect(store.getSession(cfg.groupJid)?.sessionId).toBe("sess-1");
    expect(oc.created).toHaveLength(1);

    // prompt 1 termina → o job de reload roda em seguida (na cadeia da fila)
    oc.resolvePrompt("resp 1");
    await vi.waitFor(() => expect(sent.some((s) => s.text === "resp 1")).toBe(true));
    const reply = await reloadPromise;
    expect(reply).toBe("🔄 Sessão recarregada — próximo prompt abre contexto novo");
    expect(store.getSession(cfg.groupJid)).toBeNull();

    // próximo prompt: ensureSession não acha mapping → SESSÃO NOVA
    feed(msg({ id: "p2", text: "prompt dois" }));
    await vi.waitFor(() => expect(oc.created).toHaveLength(2));
    expect(oc.prompts[1]?.sessionID).toBe("sess-2");
    oc.resolvePrompt("resp 2");
    await vi.waitFor(() => expect(sent.some((s) => s.text === "resp 2")).toBe(true));
  });

  it("sem sessão para o chat: mensagem de 'nenhuma sessão ativa'", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const logger = makeFakeLogger();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, logger });

    const reply = await handle.reloadSession("nao-existe@s.whatsapp.net");
    expect(reply).toBe("🔄 Nenhuma sessão ativa para este chat — próximo prompt criará uma nova");
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ chatJid: "nao-existe@s.whatsapp.net" }), expect.any(String));
  });

  it("erro do store relança (commands.ts transforma em reply de erro)", async () => {
    const cfg = makeConfig();
    const store = makeStore();
    const { adapter } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode });
    vi.spyOn(store, "deleteSession").mockImplementation(() => {
      throw new Error("db quebrado");
    });
    await expect(handle.reloadSession(cfg.groupJid)).rejects.toThrow("db quebrado");
    // fila continua viva para jobs seguintes (spy removido)
    vi.restoreAllMocks();
    const reply = await handle.reloadSession("outro@s.whatsapp.net");
    expect(reply).toContain("Nenhuma sessão ativa");
  });

  it("integração: /reload via AdminCommands REAL injetado no startBridge responde ao chat", async () => {
    const cfg = makeConfigMultiChat();
    const store = makeStore();
    const { adapter, sent, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const commands = new AdminCommands({
      store,
      waha: { listChats: async () => [] },
      config: cfg,
      // wiring igual ao index.ts: hook mutável preenchido após startBridge
      reloadSession: (chatJid) => hook.fn!(chatJid),
    });
    const hook: { fn?: (chatJid: string) => Promise<string> } = {};
    const handle = startBridge({ config: cfg, store, adapter, opencode: oc.opencode, commands, logger: makeFakeLogger() });
    hook.fn = handle.reloadSession;

    const SELF_CHAT_JID = "559999999999@s.whatsapp.net";
    feed({ id: "w-reload", chatJid: SELF_CHAT_JID, senderJid: SELF_CHAT_JID, fromMe: true, text: "/reload", timestamp: Date.now() });
    await vi.waitFor(() => expect(sent.some((s) => s.text.includes("Sessão recarregada") || s.text.includes("Nenhuma sessão"))).toBe(true));
    expect(oc.prompts).toHaveLength(0); // comando não vira prompt
  });
});

describe("startBridge — contexto de reply no prompt (feat/quoted-context-reply)", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "bridge-quoted-test-"));
  });

  function makeStore(): BridgeStore {
    return new BridgeStore(join(tmpDir, "bridge.sqlite3"));
  }

  it("reply de texto: prompt ganha prefixo [Respondendo à mensagem de ...]", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(
      msg({
        text: "quem disse isso?",
        quoted: { senderJid: "551177777777@s.whatsapp.net", text: "o mercado fechou", hasMedia: false },
      }),
    );
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(
      '[Respondendo à mensagem de 551177777777@s.whatsapp.net: "o mercado fechou"]',
    );
    expect(oc.prompts[0]!.text).toContain("quem disse isso?");
    oc.resolvePrompt("foi a Maria");
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
  });

  it("reply com mídia citada: prefixo contém [a mensagem citada continha mídia: mimetype]", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(
      msg({
        text: "resume isso",
        quoted: { senderJid: "551177777777@s.whatsapp.net", text: "", hasMedia: true, mediaMimetype: "application/pdf" },
      }),
    );
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain(
      "[Respondendo à mensagem de 551177777777@s.whatsapp.net: (mensagem citada indisponível ou sem texto)] [a mensagem citada continha mídia: application/pdf]",
    );
  });

  it("sem quoted: prompt inalterado", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(msg({ text: "listar arquivos" }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toBe("listar arquivos");
  });

  it("reply SEM senderJid: quem é 'desconhecido'", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode });
    feed(msg({ text: "ok", quoted: { text: "hora?", hasMedia: false } }));
    await vi.waitFor(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]!.text).toContain('[Respondendo à mensagem de desconhecido: "hora?"]');
  });

  it("reply no caminho de MÍDIA recebida: prefixo vem ANTES do texto + addendum", async () => {
    const cfg = makeConfig();
    const { adapter, feed } = makeFakeAdapter();
    const oc = makeFakeOpencode();
    const media = makeMediaService();
    startBridge({ config: cfg, store: makeStore(), adapter, opencode: oc.opencode, media, sentIds: new SentIds() });
    feed(
      mediaMsg({
        quoted: { senderJid: "551166666666@s.whatsapp.net", text: "olha o gráfico", hasMedia: true, mediaMimetype: "image/png" },
      }),
    );
    await flush();
    expect(oc.prompts).toHaveLength(1);
    const text = oc.prompts[0]!.text;
    expect(text.indexOf("Respondendo à mensagem de")).toBe(1); // prefixo primeiro
    expect(text).toContain("olha a imagem");
    expect(text).toContain("media-123e4567");
    expect(text).toContain("[a mensagem citada continha mídia: image/png]");
  });
});
