// Testes do cleanup de permissões órfãs no boot (incidente 2026-12-18):
// bridge reinicia com permissão pendente no servidor OpenCode → request fica
// órfão e a sessão trava em busy. Default seguro (fail-closed): no boot,
// buscar pendências das sessões próprias e respondê-las com reject.
import { describe, expect, it, vi } from "vitest";

import { OpencodeHttpClient } from "../src/index.js";
import { rejectOrphanPermissions } from "../src/orphan-permissions.js";

type Req = { url: string; method: string; body?: unknown; headers?: Record<string, string> };

function makeFetch(
  routes: (url: string, method: string) => Response | undefined,
) {
  const calls: Req[] = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string> });
    const r = routes(url, method);
    if (r) return r;
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const AUTH = { username: "opencode", password: "pw" };
const BASE = "http://127.0.0.1:4096";

function clientWith(impl: typeof fetch): OpencodeHttpClient {
  return new OpencodeHttpClient(BASE, AUTH, impl);
}

describe("rejectOrphanPermissions (boot, fail-closed)", () => {
  it("REGRESSÃO: permissão pendente em sessão própria → boot responde reject", async () => {
    const { impl, calls } = makeFetch((url, method) => {
      if (method === "GET" && url.endsWith("/api/session/ses_1/permission")) {
        return new Response(
          JSON.stringify([
            { id: "per_orfa", sessionID: "ses_1", action: "shell", resources: ["rm -rf ./build"] },
          ]),
          { status: 200 },
        );
      }
      if (method === "POST" && url.endsWith("/permission/per_orfa/reply")) {
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    const opencode = clientWith(impl);
    const warn = vi.fn();
    await rejectOrphanPermissions({
      opencode,
      sessions: [{ sessionId: "ses_1" }],
      logger: { warn },
    });
    const reply = calls.find((c) => c.url.endsWith("/permission/per_orfa/reply"));
    expect(reply, "esperado POST /api/session/ses_1/permission/per_orfa/reply").toBeDefined();
    expect(reply?.method).toBe("POST");
    expect(reply?.body).toEqual({ decision: "reject" });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: "ses_1", permissionID: "per_orfa" }),
      expect.stringContaining("permissão órfã rejeitada no boot"),
    );
    // sessão marcada como própria no cliente (filtro do stream SSE)
    expect(calls.some((c) => c.url.endsWith("/api/session/ses_1/permission"))).toBe(true);
  });

  it("várias pendências → reject para cada uma", async () => {
    const { impl, calls } = makeFetch((url, method) => {
      if (method === "GET" && url.endsWith("/api/session/ses_1/permission")) {
        return new Response(
          JSON.stringify({ permissions: [{ id: "per_a" }, { id: "per_b" }] }),
          { status: 200 },
        );
      }
      return undefined;
    });
    const warn = vi.fn();
    await rejectOrphanPermissions({
      opencode: clientWith(impl),
      sessions: [{ sessionId: "ses_1" }],
      logger: { warn },
    });
    const replies = calls.filter((c) => c.method === "POST" && c.url.includes("/reply"));
    expect(replies.map((r) => r.body)).toEqual([{ decision: "reject" }, { decision: "reject" }]);
  });

  it("sem pendências → nenhum POST de reply", async () => {
    const { impl, calls } = makeFetch((url, method) =>
      method === "GET" && url.endsWith("/permission")
        ? new Response(JSON.stringify([]), { status: 200 })
        : undefined,
    );
    await rejectOrphanPermissions({
      opencode: clientWith(impl),
      sessions: [{ sessionId: "ses_1" }],
    });
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("endpoint falha (servidor antigo sem a rota) → não quebra o boot, degrada com warn", async () => {
    const { impl, calls } = makeFetch(() => new Response(null, { status: 404 }));
    const warn = vi.fn();
    await expect(
      rejectOrphanPermissions({
        opencode: clientWith(impl),
        sessions: [{ sessionId: "ses_1" }],
        logger: { warn },
      }),
    ).resolves.toBeUndefined();
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it("erro de rede no endpoint → não quebra o boot", async () => {
    const impl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(
      rejectOrphanPermissions({
        opencode: clientWith(impl),
        sessions: [{ sessionId: "ses_1" }],
        logger: { warn: () => {} },
      }),
    ).resolves.toBeUndefined();
  });

  it("resposta de reply com erro HTTP → degrada com warn e segue o boot", async () => {
    const { impl } = makeFetch((url, method) => {
      if (method === "GET" && url.endsWith("/api/session/ses_1/permission")) {
        return new Response(JSON.stringify([{ id: "per_x" }]), { status: 200 });
      }
      if (method === "POST" && url.includes("/reply")) {
        return new Response(null, { status: 400 });
      }
      return undefined;
    });
    const warn = vi.fn();
    await expect(
      rejectOrphanPermissions({
        opencode: clientWith(impl),
        sessions: [{ sessionId: "ses_1" }],
        logger: { warn },
      }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it("lista de sessões vazia → nenhuma chamada HTTP", async () => {
    const { impl, calls } = makeFetch(() => undefined);
    await rejectOrphanPermissions({ opencode: clientWith(impl), sessions: [] });
    expect(calls).toEqual([]);
  });
});

describe("OpencodeHttpClient.listPendingPermissions", () => {
  it("GET /api/session/{sid}/permission e parse de lista simples", async () => {
    const { impl, calls } = makeFetch((url, method) =>
      method === "GET" && url === `${BASE}/api/session/ses_1/permission`
        ? new Response(JSON.stringify([{ id: "per_1" }, { other: true }]), { status: 200 })
        : undefined,
    );
    const client = clientWith(impl);
    const list = await client.listPendingPermissions("ses_1");
    expect(list).toEqual([{ id: "per_1" }]);
    expect(calls[0]?.headers?.authorization).toMatch(/^Basic /);
  });

  it("payload aninhado em {data:[...]} também é aceito", async () => {
    const { impl } = makeFetch((url, method) =>
      method === "GET"
        ? new Response(JSON.stringify({ data: [{ id: "per_2" }] }), { status: 200 })
        : undefined,
    );
    await expect(clientWith(impl).listPendingPermissions("s")).resolves.toEqual([{ id: "per_2" }]);
  });

  it("não-ok lança (caller decide degradar)", async () => {
    const { impl } = makeFetch(() => new Response(null, { status: 500 }));
    await expect(clientWith(impl).listPendingPermissions("s")).rejects.toThrow(/500/);
  });
});
