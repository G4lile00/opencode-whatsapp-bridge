// Testes do cliente WAHA (B2): normalização de payload, resolveGroupJid,
// chunking, QR nos 3 formatos, token do webhook e servidor em porta efêmera.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import {
  chunkText,
  classifyWebhookBody,
  MAX_TEXT_CHUNK,
  MediaTooLargeError,
  normalizeMessage,
  WahaAdapter,
  WahaClient,
  isSameTrustedOrigin,
  WahaError,
  WEBHOOK_PATH,
} from "../src/waha-client.js";
import type { InboundMessage } from "../src/types.js";
import { normalizeQuoted } from "../src/waha-client.js";

function makeConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    WAHA_API_KEY: "key",
    WAHA_SESSION: "bridge",
    OWNER_JIDS: "559999999999@s.whatsapp.net",
    DB_PATH: "",
    ...overrides,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const CHATS = [
  { id: "111@g.us", name: "Família" },
  { id: "222@g.us", name: "IA" },
  { id: "333@g.us", name: "Projeto IA Financeiro" },
];

function fetchMock(routes: Array<(url: string, init?: RequestInit) => Response | undefined> = []) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    for (const route of routes) {
      const res = route(url, init);
      if (res) return res;
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("normalizeMessage (payload WAHA, spike A2)", () => {
  it("normaliza mensagem de grupo com participant PN", () => {
    const envelope = {
      event: "message.any",
      session: "bridge",
      payload: {
        id: "MSG1",
        from: "1203630@g.us",
        participant: "559999999999@s.whatsapp.net",
        fromMe: false,
        body: "olá",
        timestamp: 1797564318,
      },
    };
    const msg = normalizeMessage(envelope);
    expect(msg).toEqual({
      id: "MSG1",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "olá",
      timestamp: 1797564318000, // segundos → ms
    });
  });

  it("aceita participant @lid", () => {
    const msg = normalizeMessage({
      payload: { from: "1203630@g.us", participant: "987654321@lid", body: "x" },
    });
    expect(msg?.senderJid).toBe("987654321@lid");
  });

  it("fallback de remetente em _data.key.participant", () => {
    const msg = normalizeMessage({
      payload: { from: "1203630@g.us", _data: { key: { participant: "5511@lid" } } },
    });
    expect(msg?.senderJid).toBe("5511@lid");
  });

  it("fromMe=true em primeiro nível e fallback em _data.key.fromMe", () => {
    expect(normalizeMessage({ payload: { from: "1203630@g.us", fromMe: true } })?.fromMe).toBe(true);
    expect(
      normalizeMessage({ payload: { from: "1203630@g.us", _data: { key: { fromMe: true } } } })?.fromMe,
    ).toBe(true);
    expect(normalizeMessage({ payload: { from: "1203630@g.us" } })?.fromMe).toBe(false);
  });

  it("retorna null para lixo (sem from, não-objeto, vazio)", () => {
    expect(normalizeMessage(null)).toBeNull();
    expect(normalizeMessage("texto")).toBeNull();
    expect(normalizeMessage({})).toBeNull();
    expect(normalizeMessage({ payload: { body: "sem from" } })).toBeNull();
  });

  it("classifyWebhookBody: message.any → message; session.status → status; evento desconhecido → ignored", () => {
    const message = classifyWebhookBody({
      event: "message.any",
      payload: { from: "1203630@g.us", participant: "559999999999@s.whatsapp.net", body: "oi" },
    });
    expect(message.kind).toBe("message");
    const status = classifyWebhookBody({ event: "session.status", payload: { status: "SCAN_QR_CODE" } });
    expect(status).toEqual({ kind: "session.status", status: "SCAN_QR_CODE" });
    expect(classifyWebhookBody({ event: "call.received" }).kind).toBe("ignored");
    expect(classifyWebhookBody("não é json objeto").kind).toBe("ignored");
  });
});

describe("resolveGroupJid", () => {
  it("usa JID direto quando config traz JID válido (não chama a API)", async () => {
    const { impl, calls } = fetchMock();
    const client = new WahaClient(makeConfig({ GROUP_JID: "1203630@g.us" }), { fetchImpl: impl });
    await expect(client.resolveGroupJid()).resolves.toBe("1203630@g.us");
    expect(calls).toHaveLength(0);
  });

  it("não usa placeholder nem JID malformado como direto", async () => {
    const { impl } = fetchMock([(url) => (url.includes("/chats") ? jsonResponse([]) : undefined)]);
    const placeholder = new WahaClient(makeConfig({ GROUP_JID: "REPLACE_WITH_GROUP_JID@g.us" }), { fetchImpl: impl });
    await expect(placeholder.resolveGroupJid()).rejects.toThrow(/não encontrado/);
    const malformed = new WahaClient(makeConfig({ GROUP_JID: "" }), { fetchImpl: impl });
    await expect(malformed.resolveGroupJid()).rejects.toThrow(/não encontrado/);
  });

  it("resolve por nome exato", async () => {
    const { impl, calls } = fetchMock([
      (url) => (url.includes("/api/bridge/chats") ? jsonResponse(CHATS) : undefined),
    ]);
    const client = new WahaClient(makeConfig({ GROUP_JID: "" }), { fetchImpl: impl });
    await expect(client.resolveGroupJid()).resolves.toBe("222@g.us");
    expect(calls[0]?.url).toContain("X-Api-Key" === "" ? "" : "/api/bridge/chats");
    expect(calls[0]?.init?.headers).toMatchObject({ "X-Api-Key": "key" });
  });

  it("resolve por contém case-insensitive quando não há exato", async () => {
    const { impl } = fetchMock([
      (url) =>
        url.includes("/chats")
          ? jsonResponse([{ id: "111@g.us", name: "Zulu" }, { id: "333@g.us", name: "Projeto IA Financeiro" }])
          : undefined,
    ]);
    const client = new WahaClient(makeConfig({ GROUP_JID: "" }), { fetchImpl: impl });
    await expect(client.resolveGroupJid()).resolves.toBe("333@g.us");
  });

  it("grupo não achado → erro claro com instrução", async () => {
    const { impl } = fetchMock([(url) => (url.includes("/chats") ? jsonResponse([{ id: "1@g.us", name: "Outro" }]) : undefined)]);
    const client = new WahaClient(makeConfig({ GROUP_JID: "", WAHA_SESSION: "bridge" }), { fetchImpl: impl });
    await expect(client.resolveGroupJid()).rejects.toThrow(
      "Grupo 'IA' não encontrado — crie o grupo no WhatsApp e adicione o número da session bridge antes de iniciar o bridge.",
    );
  });
});

describe("chunkText", () => {
  it("texto curto sai em um chunk; vazio sai vazio", () => {
    expect(chunkText("oi")).toEqual(["oi"]);
    expect(chunkText("")).toEqual([]);
  });

  it("divide em chunks ≤ 4000", () => {
    const text = "a".repeat(MAX_TEXT_CHUNK * 2 + 10);
    const chunks = chunkText(text);
    expect(chunks.length).toBe(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(MAX_TEXT_CHUNK);
    expect(chunks.join("")).toBe(text);
  });

  it("prefere quebrar em newline dentro da janela", () => {
    const text = `${"a".repeat(3990)}\n${"b".repeat(20)}`;
    const chunks = chunkText(text);
    expect(chunks[0]).toBe(`${"a".repeat(3990)}\n`);
    expect(chunks[1]).toBe("b".repeat(20));
  });
});

describe("getQr (3 formatos, fetch mockado)", () => {
  const PNG = new Uint8Array([137, 80, 78, 71]);

  it("retorna PNG binário, JSON base64 e raw value com headers corretos", async () => {
    const { impl, calls } = fetchMock([
      (url, init) => {
        if (!url.includes("/auth/qr")) return undefined;
        if (init?.headers && (init.headers as Record<string, string>).Accept === "image/png") {
          return new Response(PNG as unknown as BodyInit, { status: 200, headers: { "content-type": "image/png" } });
        }
        if (url.includes("format=raw")) return jsonResponse({ value: "https://wa.me/xxx" });
        return jsonResponse({ mimetype: "image/png", data: "iVBORw0KGgo=" });
      },
    ]);
    const client = new WahaClient(makeConfig(), { fetchImpl: impl });
    const qr = await client.getQr();
    expect(qr.image).toEqual(PNG);
    expect(qr.json).toEqual({ mimetype: "image/png", data: "iVBORw0KGgo=" });
    expect(qr.raw).toEqual({ value: "https://wa.me/xxx" });
    const accepts = calls.map((c) => (c.init?.headers as Record<string, string>).Accept);
    expect(accepts).toContain("image/png");
    expect(accepts).toContain("application/json");
    expect(calls.some((c) => c.url.includes("format=raw"))).toBe(true);
  });

  it("QR JSON sem data → erro claro", async () => {
    const { impl } = fetchMock([
      (url, init) => {
        if (init?.headers && (init.headers as Record<string, string>).Accept === "image/png") {
          return new Response(PNG as unknown as BodyInit, { status: 200 });
        }
        return jsonResponse({ mimetype: "image/png" });
      },
    ]);
    const client = new WahaClient(makeConfig(), { fetchImpl: impl });
    await expect(client.getQr()).rejects.toThrow(/sem campo data/);
  });
});

describe("sendText e sessionStatus", () => {
  it("sendText manda session, chatId, text e X-Api-Key", async () => {
    const { impl, calls } = fetchMock([(url) => (url.includes("/api/sendText") ? jsonResponse({ id: "false_SUCCESS" }) : undefined)]);
    const client = new WahaClient(makeConfig(), { fetchImpl: impl });
    await client.sendText("1203630@g.us", "olá");
    const call = calls[0];
    expect(call.url).toContain("/api/sendText");
    expect(call.init?.headers).toMatchObject({ "X-Api-Key": "key" });
    expect(JSON.parse(call.init?.body as string)).toEqual({
      session: "bridge",
      chatId: "1203630@g.us",
      text: "olá",
    });
  });

  it("sendText com erro HTTP lança WahaError com status", async () => {
    const { impl } = fetchMock([() => new Response("err", { status: 500 })]);
    const client = new WahaClient(makeConfig(), { fetchImpl: impl });
    await expect(client.sendText("1203630@g.us", "x")).rejects.toThrow(/WAHA 500/);
  });

  it("sessionStatus lê status da sessão", async () => {
    const { impl, calls } = fetchMock([(url) => (url.includes("/api/sessions/bridge") ? jsonResponse({ status: "SCAN_QR_CODE" }) : undefined)]);
    const client = new WahaClient(makeConfig(), { fetchImpl: impl });
    await expect(client.sessionStatus()).resolves.toBe("SCAN_QR_CODE");
    expect(calls[0]?.init?.headers).toMatchObject({ "X-Api-Key": "key" });
  });
});

describe("webhook (servidor real em porta efêmera)", () => {
  const config = makeConfig();
  const client = new WahaClient(config, { webhookPort: 0 });
  const received: InboundMessage[] = [];
  const statuses: string[] = [];

  beforeAll(async () => {
    await client.startWebhook(
      (msg) => received.push(msg),
      (status) => statuses.push(status),
      "segredo-do-bridge",
    );
  });

  afterAll(async () => {
    await client.stop();
  });

  afterEach(() => {
    received.length = 0;
    statuses.length = 0;
  });

  function post(body: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(`http://127.0.0.1:${client.webhookBoundPort}${WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
  }

  it("porta efêmera alocada e path correto", () => {
    expect(client.webhookBoundPort).toBeGreaterThan(0);
  });

  it("entrega mensagem normalizada ao handler", async () => {
    const res = await post(
      JSON.stringify({
        event: "message.any",
        payload: { id: "M1", from: "1203630@g.us", participant: "559999999999@s.whatsapp.net", fromMe: false, body: "oi" },
      }),
      { "x-bridge-token": "segredo-do-bridge" },
    );
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toMatchObject({ chatJid: "1203630@g.us", senderJid: "559999999999@s.whatsapp.net", text: "oi", fromMe: false });
  });

  it("token errado → 403 e não entrega", async () => {
    const res = await post(JSON.stringify({ event: "message.any", payload: { from: "1203630@g.us", body: "x" } }), {
      "x-bridge-token": "errado",
    });
    expect(res.status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("sem token configurado (vazio) → aceita sem header", async () => {
    const open = new WahaClient(config, { webhookPort: 0 });
    const got: InboundMessage[] = [];
    await open.startWebhook((m) => got.push(m), undefined, "");
    const res = await fetch(`http://127.0.0.1:${open.webhookBoundPort}${WEBHOOK_PATH}`, {
      method: "POST",
      body: JSON.stringify({ event: "message.any", payload: { from: "1203630@g.us", body: "livre" } }),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(got).toHaveLength(1));
    await open.stop();
  });

  it("JSON inválido → 200 e ignora", async () => {
    const res = await post("isto não é json", { "x-bridge-token": "segredo-do-bridge" });
    expect(res.status).toBe(200);
    expect(received).toHaveLength(0);
  });

  it("session.status chega no handler de status", async () => {
    const res = await post(JSON.stringify({ event: "session.status", payload: { status: "SCAN_QR_CODE" } }), {
      "x-bridge-token": "segredo-do-bridge",
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(statuses).toContain("SCAN_QR_CODE"));
  });

  it("GET em outro path → 404", async () => {
    const res = await fetch(`http://127.0.0.1:${client.webhookBoundPort}/outro`);
    expect(res.status).toBe(404);
  });
});

describe("WahaAdapter (ChannelAdapter)", () => {
  it("sendMessage divide em chunks e envia por sendText", async () => {
    const sent: Array<{ chatJid: string; text: string }> = [];
    const { impl } = fetchMock([
      (url, init) => {
        if (url.includes("/api/sendText")) {
          sent.push(JSON.parse((init?.body as string) ?? "{}") as { chatJid: string; text: string });
          return jsonResponse({ id: "false_SUCCESS" });
        }
        return undefined;
      },
    ]);
    const client = new WahaClient(makeConfig(), { fetchImpl: impl });
    const adapter = new WahaAdapter(client, "");
    const text = `${"a".repeat(3990)}\n${"b".repeat(30)}`;
    await adapter.sendMessage("1203630@g.us", text);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.text).toBe(`${"a".repeat(3990)}\n`);
    expect(sent[1]?.text).toBe("b".repeat(30));
    expect(sent[0]?.chatId).toBe("1203630@g.us");
  });

  it("start registra o webhook e repassa mensagens ao handler do bridge", async () => {
    const client = new WahaClient(makeConfig(), { webhookPort: 0 });
    const adapter = new WahaAdapter(client, "");
    const got: InboundMessage[] = [];
    adapter.onMessage((m) => got.push(m));
    await adapter.start();
    const res = await fetch(`http://127.0.0.1:${client.webhookBoundPort}${WEBHOOK_PATH}`, {
      method: "POST",
      body: JSON.stringify({ event: "message.any", payload: { from: "1203630@g.us", body: "via adapter" } }),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(got).toHaveLength(1));
    await adapter.stop();
    expect(client.webhookBoundPort).toBe(0);
  });
});

// ---- Mídia (ciclo feat/media, A1): normalização hasMedia/mimetype ----

describe("normalizeMessage — mídia (A1)", () => {
  const base = { id: "M1", from: "1203630@g.us", participant: "559999999999@s.whatsapp.net", fromMe: false, timestamp: 1797564318 };

  it("com mídia e caption: caption vira text e media é preenchida", () => {
    const msg = normalizeMessage({
      payload: { ...base, body: "olha isso", hasMedia: true, mimetype: "image/png", filename: "foto.png", size: 1234 },
    });
    expect(msg?.text).toBe("olha isso");
    expect(msg?.media).toEqual({ mimetype: "image/png", filename: "foto.png", size: 1234 });
  });

  it("com mídia sem caption: rótulo default com mimetype", () => {
    const msg = normalizeMessage({ payload: { ...base, hasMedia: true, mimetype: "image/jpeg" } });
    expect(msg?.text).toBe("[imagem] (image/jpeg)");
    expect(msg?.media).toEqual({ mimetype: "image/jpeg" });
  });

  it("tipos variados: áudio/vídeo/pdf têm rótulos próprios", () => {
    expect(normalizeMessage({ payload: { ...base, hasMedia: true, mimetype: "audio/ogg; codec=opus" } })?.text).toContain("[áudio]");
    expect(normalizeMessage({ payload: { ...base, hasMedia: true, mimetype: "video/mp4" } })?.text).toContain("[vídeo]");
    expect(normalizeMessage({ payload: { ...base, hasMedia: true, mimetype: "application/pdf" } })?.text).toContain("[arquivo]");
  });

  it("hasMedia true mas sem mimetype → sem media (não anexa lixo)", () => {
    const msg = normalizeMessage({ payload: { ...base, hasMedia: true, body: "oi" } });
    expect(msg?.media).toBeUndefined();
    expect(msg?.text).toBe("oi");
  });

  it("sem hasMedia → sem media (compatível com mensagens antigas)", () => {
    const msg = normalizeMessage({ payload: { ...base, body: "texto puro" } });
    expect(msg?.media).toBeUndefined();
  });

  it("formato real NOWEB: mimetype dentro de media.mimetype (top-level null), com caption", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        body: "olha isso",
        hasMedia: true,
        mimetype: null,
        media: { url: "http://localhost:3000/api/files/eduarda/abc.jpeg", filename: null, mimetype: "image/jpeg" },
      },
    });
    expect(msg?.text).toBe("olha isso");
    expect(msg?.media).toEqual({
      mimetype: "image/jpeg",
      url: "http://localhost:3000/api/files/eduarda/abc.jpeg",
    });
  });

  it("formato real NOWEB sem caption: rótulo default + media com url", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        body: "",
        hasMedia: true,
        mimetype: null,
        media: { url: "http://localhost:3000/api/files/eduarda/def.jpeg", filename: null, mimetype: "image/jpeg" },
      },
    });
    expect(msg?.text).toBe("[imagem] (image/jpeg)");
    expect(msg?.media).toEqual({
      mimetype: "image/jpeg",
      url: "http://localhost:3000/api/files/eduarda/def.jpeg",
    });
  });

  it("mimetype vazio em media.mimetype não conta como válido", () => {
    const msg = normalizeMessage({
      payload: { ...base, hasMedia: true, mimetype: null, media: { url: "http://x/y.jpeg", mimetype: "" } },
    });
    expect(msg?.media).toBeUndefined();
  });

  it("size negativo/não numérico é descartado; _data é consultado como fallback", () => {
    const bad = normalizeMessage({ payload: { ...base, hasMedia: true, mimetype: "image/png", size: -5 } });
    expect(bad?.media).toEqual({ mimetype: "image/png" });
    const viaData = normalizeMessage({
      payload: { ...base, _data: { hasMedia: true, mimetype: "video/mp4", size: 42 } },
    });
    expect(viaData?.media).toEqual({ mimetype: "video/mp4", size: 42 });
  });
});

// ---- downloadMedia (A2): contrato GET /api/files mockado ----

describe("WahaClient.downloadMedia (A2)", () => {
  function makeClient(routes: Array<(url: string) => Response | undefined>) {
    const cfg = makeConfig();
    const { impl, calls } = fetchMock(routes.map((r) => (url: string) => r(url)));
    return { client: new WahaClient(cfg, { fetchImpl: impl }), calls };
  }

  it("baixa por URL absoluta com X-Api-Key", async () => {
    const bytes = Buffer.from("png-bytes");
    const { client, calls } = makeClient([
      (url) => (url.includes("/api/files?file=") ? new Response(bytes) : undefined),
    ]);
    const buf = await client.downloadMedia(
      { url: "http://127.0.0.1:3000/api/files?file=abc%2Fimg.png" },
      { maxBytes: 1024 },
    );
    expect(buf.toString()).toBe("png-bytes");
    expect(calls[0]?.url).toContain("/api/files?file=");
    expect((calls[0]?.init?.headers as Record<string, string>)["X-Api-Key"]).toBe("key");
  });

  it("monta GET /api/files?file= a partir do caminho relativo", async () => {
    const { client, calls } = makeClient([(url) => (url.endsWith("/api/files?file=x.png") ? new Response(Buffer.from("z")) : undefined)]);
    await client.downloadMedia({ file: "x.png" }, { maxBytes: 100 });
    expect(calls[0]?.url.endsWith("/api/files?file=x.png")).toBe(true);
  });

  it("content-length acima do limite → MediaTooLargeError sem baixar corpo", async () => {
    const { client } = makeClient([
      () => new Response(Buffer.from("xxxxx"), { status: 200, headers: { "content-length": "99999" } }),
    ]);
    await expect(client.downloadMedia({ file: "big.png" }, { maxBytes: 10 })).rejects.toBeInstanceOf(MediaTooLargeError);
  });

  it("corpo maior que o limite (sem content-length confiável) → MediaTooLargeError", async () => {
    const { client } = makeClient([() => new Response(Buffer.alloc(50, 1))]);
    await expect(client.downloadMedia({ file: "big.png" }, { maxBytes: 10 })).rejects.toBeInstanceOf(MediaTooLargeError);
  });

  it("erro HTTP vira WahaError; sem url/file vira erro claro", async () => {
    const { client } = makeClient([() => new Response("nope", { status: 404 })]);
    await expect(client.downloadMedia({ file: "x" }, { maxBytes: 10 })).rejects.toBeInstanceOf(WahaError);
    await expect(client.downloadMedia({}, { maxBytes: 10 })).rejects.toThrow(/sem url nem file/);
  });

  it("URL absoluta de origin estranho é RECUSADA sem receber a API key (revisão five-axis)", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://127.0.0.1:3000" });
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const impl = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, headers: init?.headers as Record<string, string> | undefined });
      return new Response(Buffer.from("leaked"), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    await expect(
      client.downloadMedia(
        { url: "https://evil.example.com/api/files?file=steal" },
        { maxBytes: 1024 },
      ),
    ).rejects.toThrow(/origin estranho/);
    // Nenhum request saiu com o X-Api-Key contra o origin estranho.
    expect(calls).toHaveLength(0);
  });

  it("URL relativa é resolvida contra o baseUrl da WAHA (origin igual, aceita)", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://127.0.0.1:3000" });
    const calls: Array<{ url: string }> = [];
    const impl = vi.fn(async (url: string): Promise<Response> => {
      calls.push({ url });
      return new Response(Buffer.from("ok"));
    }) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    const buf = await client.downloadMedia({ url: "/api/files?file=x.png" }, { maxBytes: 1024 });
    expect(buf.toString()).toBe("ok");
    expect(calls[0]?.url).toBe("http://127.0.0.1:3000/api/files?file=x.png");
  });

  it("guard: localhost (media) vs 127.0.0.1 (baseUrl) → aceito, url reescrita para o host da baseUrl", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://127.0.0.1:3000" });
    const calls: Array<{ url: string }> = [];
    const impl = vi.fn(async (url: string): Promise<Response> => {
      calls.push({ url });
      return new Response(Buffer.from("ok"));
    }) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    const buf = await client.downloadMedia(
      { url: "http://localhost:3000/api/files?file=x.png" },
      { maxBytes: 1024 },
    );
    expect(buf.toString()).toBe("ok");
    expect(calls[0]?.url).toBe("http://127.0.0.1:3000/api/files?file=x.png");
  });

  it("guard: 127.0.0.1 (media) vs localhost (baseUrl) → aceito", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://localhost:3000" });
    const calls: Array<{ url: string }> = [];
    const impl = vi.fn(async (url: string): Promise<Response> => {
      calls.push({ url });
      return new Response(Buffer.from("ok"));
    }) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    const buf = await client.downloadMedia(
      { url: "http://127.0.0.1:3000/api/files?file=x.png" },
      { maxBytes: 1024 },
    );
    expect(buf.toString()).toBe("ok");
    expect(calls[0]?.url).toBe("http://localhost:3000/api/files?file=x.png");
  });

  it("guard: [::1] equivalente a loopback → aceito", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://127.0.0.1:3000" });
    const impl = vi.fn(async (): Promise<Response> => new Response(Buffer.from("ok"))) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    const buf = await client.downloadMedia(
      { url: "http://[::1]:3000/api/files?file=x.png" },
      { maxBytes: 1024 },
    );
    expect(buf.toString()).toBe("ok");
  });

  it("guard: porta diferente → recusado (WahaError)", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://127.0.0.1:3000" });
    const impl = vi.fn(async (): Promise<Response> => new Response(Buffer.from("no"))) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    await expect(
      client.downloadMedia({ url: "http://localhost:8080/api/files?file=x.png" }, { maxBytes: 1024 }),
    ).rejects.toThrow(/origin estranho/);
  });

  it("guard: esquema diferente (https vs http) → recusado (WahaError)", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://127.0.0.1:3000" });
    const impl = vi.fn(async (): Promise<Response> => new Response(Buffer.from("no"))) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    await expect(
      client.downloadMedia({ url: "https://127.0.0.1:3000/api/files?file=x.png" }, { maxBytes: 1024 }),
    ).rejects.toThrow(/origin estranho/);
  });

  it("guard: hostname não-loopback diferente → recusado (WahaError)", async () => {
    const cfg = makeConfig({ WAHA_URL: "http://127.0.0.1:3000" });
    const impl = vi.fn(async (): Promise<Response> => new Response(Buffer.from("no"))) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: impl });
    await expect(
      client.downloadMedia({ url: "http://waha.local:3000/api/files?file=x.png" }, { maxBytes: 1024 }),
    ).rejects.toThrow(/origin estranho/);
  });

  it("isSameTrustedOrigin (helper puro): equivalências e recusas", () => {
    // equivalentes-loopback
    expect(isSameTrustedOrigin("http://localhost:3000/a", "http://127.0.0.1:3000/b")).toBe(true);
    expect(isSameTrustedOrigin("http://127.0.0.1:3000/a", "http://localhost:3000/b")).toBe(true);
    expect(isSameTrustedOrigin("http://[::1]:3000/a", "http://127.0.0.1:3000/b")).toBe(true);
    expect(isSameTrustedOrigin("http://localhost:3000/a", "http://localhost:3000/b")).toBe(true);
    // idênticos não-loopback
    expect(isSameTrustedOrigin("http://waha.local:3000/a", "http://waha.local:3000/b")).toBe(true);
    // recusas
    expect(isSameTrustedOrigin("http://evil.com/a", "http://127.0.0.1:3000/b")).toBe(false);
    expect(isSameTrustedOrigin("http://localhost:8080/a", "http://127.0.0.1:3000/b")).toBe(false);
    expect(isSameTrustedOrigin("https://127.0.0.1:3000/a", "http://127.0.0.1:3000/b")).toBe(false);
    expect(isSameTrustedOrigin("http://waha.local:3000/a", "http://127.0.0.1:3000/b")).toBe(false);
    expect(isSameTrustedOrigin("nao-uma-url", "http://127.0.0.1:3000/b")).toBe(false);
  });
  it("timeout estourado → erro (não fica pendurado)", async () => {
    const cfg = makeConfig();
    // Mock honra AbortSignal como o fetch real (AbortSignal.timeout aborta).
    const slow = vi.fn((_url: string, init?: RequestInit): Promise<Response> => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      });
    }) as unknown as typeof fetch;
    const client = new WahaClient(cfg, { fetchImpl: slow });
    await expect(client.downloadMedia({ file: "x" }, { maxBytes: 10, timeoutMs: 20 })).rejects.toThrow();
  }, 5000);
});

describe("normalizeQuoted / quoted em normalizeMessage (feat/quoted-context-reply)", () => {
  const base = { id: "Q1", from: "1203630@g.us", participant: "551188888888@s.whatsapp.net", body: "pergunta", timestamp: 1797564318 };

  it("reply de texto: extrai extendedTextMessage.text e participant", () => {
    const msg = normalizeMessage({
      event: "message.any",
      payload: {
        ...base,
        _data: {
          contextInfo: {
            participant: "551177777777@s.whatsapp.net",
            quotedMessage: { extendedTextMessage: { text: "qual o saldo?" } },
          },
        },
      },
    });
    expect(msg?.quoted).toEqual({
      senderJid: "551177777777@s.whatsapp.net",
      text: "qual o saldo?",
      hasMedia: false,
    });
  });

  it("reply de texto simples (conversation)", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        _data: {
          contextInfo: {
            participant: "551177777777@s.whatsapp.net",
            quotedMessage: { conversation: "bom dia" },
          },
        },
      },
    });
    expect(msg?.quoted).toEqual({
      senderJid: "551177777777@s.whatsapp.net",
      text: "bom dia",
      hasMedia: false,
    });
  });

  it("reply de imagem com caption: texto + hasMedia + mimetype", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        _data: {
          contextInfo: {
            participant: "551177777777@s.whatsapp.net",
            quotedMessage: {
              imageMessage: { caption: "olha o gráfico", mimetype: "image/jpeg" },
            },
          },
        },
      },
    });
    expect(msg?.quoted).toEqual({
      senderJid: "551177777777@s.whatsapp.net",
      text: "olha o gráfico",
      hasMedia: true,
      mediaMimetype: "image/jpeg",
    });
  });

  it("reply de áudio: sem texto mas hasMedia true com mimetype", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        _data: {
          contextInfo: {
            participant: "551177777777@s.whatsapp.net",
            quotedMessage: { audioMessage: { mimetype: "audio/ogg; codecs=opus" } },
          },
        },
      },
    });
    expect(msg?.quoted).toEqual({
      senderJid: "551177777777@s.whatsapp.net",
      text: "",
      hasMedia: true,
      mediaMimetype: "audio/ogg; codecs=opus",
    });
  });

  it("reply de documento: caption → title → filename", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        _data: {
          contextInfo: {
            participant: "551177777777@s.whatsapp.net",
            quotedMessage: {
              documentMessage: { title: "relatorio.pdf", mimetype: "application/pdf" },
            },
          },
        },
      },
    });
    expect(msg?.quoted).toMatchObject({ text: "relatorio.pdf", hasMedia: true, mediaMimetype: "application/pdf" });
  });

  it("quoted de tipo desconhecido: quoted presente com texto vazio", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        _data: {
          contextInfo: {
            participant: "551177777777@s.whatsapp.net",
            quotedMessage: { locationMessage: { degreesLatitude: -23.5 } },
          },
        },
      },
    });
    expect(msg?.quoted).toEqual({
      senderJid: "551177777777@s.whatsapp.net",
      text: "",
      hasMedia: false,
    });
  });

  it("mensagem sem quote → campo quoted ausente", () => {
    const msg = normalizeMessage({ payload: { ...base } });
    expect(msg).not.toHaveProperty("quoted");
  });

  it("contextInfo sem quotedMessage → campo quoted ausente", () => {
    const msg = normalizeMessage({
      payload: { ...base, _data: { contextInfo: { participant: "551177777777@s.whatsapp.net" } } },
    });
    expect(msg).not.toHaveProperty("quoted");
  });

  it("fallback payload.context (outras versões)", () => {
    const msg = normalizeMessage({
      payload: {
        ...base,
        context: {
          participant: "551166666666@lid",
          quotedMessage: { conversation: "via context" },
        },
      },
    });
    expect(msg?.quoted).toEqual({
      senderJid: "551166666666@lid",
      text: "via context",
      hasMedia: false,
    });
  });

  it("normalizeQuoted direto: sem contexto → undefined", () => {
    expect(normalizeQuoted({ id: "x", from: "1@g.us" })).toBeUndefined();
    expect(normalizeQuoted({ _data: { contextInfo: { quotedMessage: {} } } })).toBeUndefined();
  });
});
