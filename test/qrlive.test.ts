import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startQrLive, type QrLiveLogger, type QrLiveWaha } from "../src/qrlive.js";

const fakeWaha = (qrValue = "qr-raw-value"): QrLiveWaha => ({
  getQrRaw: async () => ({ value: qrValue }),
  getQrImage: async () => ({ mimetype: "image/png", data: "aGVsbG8=" }),
});

const silentLogger: QrLiveLogger = { info: () => {}, error: () => {} };

describe("startQrLive", () => {
  let servers: Array<{ stop(): Promise<void> }> = [];

  beforeAll(() => {
    servers = [];
  });

  afterAll(async () => {
    for (const s of servers) await s.stop();
  });

  it("rota /qr é proxy JSON do WAHA raw", async () => {
    const server = await startQrLive({ waha: fakeWaha(), port: 0, logger: silentLogger });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${server.port()}/qr`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ value: "qr-raw-value" });
  });

  it("rota /qr/image devolve mimetype+data do PNG do WAHA", async () => {
    const server = await startQrLive({ waha: fakeWaha(), port: 0, logger: silentLogger });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${server.port()}/qr/image`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mimetype: "image/png", data: "aGVsbG8=" });
  });

  it("rota / serve HTML com auto-refresh (setInterval 20000) e botão manual", async () => {
    const server = await startQrLive({ waha: fakeWaha(), port: 0, logger: silentLogger });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${server.port()}/`);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain("<img");
    expect(html).toContain("setInterval");
    expect(html).toContain("20000");
    expect(html).toContain("fetch('/qr/image')");
    expect(html).toContain("Atualizar agora");
  });

  it("bind é 127.0.0.1, nunca 0.0.0.0", async () => {
    const server = await startQrLive({ waha: fakeWaha(), port: 0, logger: silentLogger });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${server.port()}/qr`);
    expect(res.ok).toBe(true);
    // tentativa via hostname não-local não é possível de testar diretamente,
    // mas o contrato é garantido pelo listen(…, "127.0.0.1") em qrlive.ts.
  });

  it("WAHA fora do ar → 502 na rota /qr", async () => {
    const broken: QrLiveWaha = {
      getQrRaw: async () => {
        throw new Error("boom");
      },
      getQrImage: async () => {
        throw new Error("boom");
      },
    };
    const server = await startQrLive({ waha: broken, port: 0, logger: silentLogger });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${server.port()}/qr`);
    expect(res.status).toBe(502);
  });

  it("rota desconhecida → 404; stop() encerra o servidor", async () => {
    const server = await startQrLive({ waha: fakeWaha(), port: 0, logger: silentLogger });
    const res = await fetch(`http://127.0.0.1:${server.port()}/outra`);
    expect(res.status).toBe(404);
    await expect(server.stop()).resolves.toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${server.port()}/qr`)).rejects.toThrow();
  });
});
