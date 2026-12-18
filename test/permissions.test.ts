// Testes do handler de permissões MVP (B4): SIM/NÃO, timeout, guard duplo resolve, fila.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GroupPermissionHandler, permissionQuestionText } from "../src/permissions.js";
import type { PermissionEvent } from "../src/types.js";

function ev(overrides: Partial<PermissionEvent> = {}): PermissionEvent {
  return { permissionID: "p1", sessionID: "ses1", action: "shell", resources: ["echo teste"], ...overrides };
}

function makeHarness(opts: {
  timeoutMs?: number;
  alwaysCheck?: (action: string, resource: string) => boolean;
} = {}) {
  const sent: Array<{ chatJid: string; text: string }> = [];
  const respond = vi.fn(async () => {});
  const adapter = { sendMessage: vi.fn(async (chatJid: string, text: string) => { sent.push({ chatJid, text }); }) };
  const handler = new GroupPermissionHandler({
    adapter,
    groupJid: "1203630@g.us",
    timeoutMs: opts.timeoutMs,
    respond,
    ...(opts.alwaysCheck ? { alwaysCheck: opts.alwaysCheck } : {}),
  });
  return { sent, respond, adapter, handler };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GroupPermissionHandler", () => {
  it("SIM resolve once e responde ao OpenCode exatamente 1x", async () => {
    const { handler, respond, sent } = makeHarness();
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1); // deixa a pergunta enviar

    expect(sent[0]?.text).toContain("OpenCode pede permissão: shell → echo teste");
    expect(sent[0]?.text).toContain("SIM");
    expect(sent[0]?.text).toContain("60s = NÃO");

    handler.onOwnerMessage("  sim ");
    expect(await promise).toBe("once");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith("ses1", "p1", "once");
  });

  it("NÃO resolve reject", async () => {
    const { handler, respond } = makeHarness();
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    handler.onOwnerMessage("NÃO");
    expect(await promise).toBe("reject");
    expect(respond).toHaveBeenCalledWith("ses1", "p1", "reject");
  });

  it("timeout curto resolve reject e avisa no grupo", async () => {
    const { handler, respond, sent } = makeHarness({ timeoutMs: 100 });
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(101);
    expect(await promise).toBe("reject");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith("ses1", "p1", "reject");
    expect(sent.some((m) => m.text.includes("⏱️ Timeout — permissão negada."))).toBe(true);
  });

  it("dono responde depois do timeout: não resolve 2x", async () => {
    const { handler, respond } = makeHarness({ timeoutMs: 100 });
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(101);
    expect(await promise).toBe("reject");
    handler.onOwnerMessage("SIM"); // tarde demais
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("timeout depois do SIM: não resolve 2x", async () => {
    const { handler, respond } = makeHarness({ timeoutMs: 100 });
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
    await vi.advanceTimersByTimeAsync(200);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("mensagem estranha não resolve e avisa", async () => {
    const { handler, respond, sent } = makeHarness();
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    handler.onOwnerMessage("blz");
    expect(respond).not.toHaveBeenCalled();
    expect(sent.some((m) => m.text.includes("Responda SIM, SEMPRE ou NÃO"))).toBe(true);
    expect(sent.some((m) => m.text.includes("Timeout — permissão"))).toBe(false);
    handler.onOwnerMessage("NÃO");
    expect(await promise).toBe("reject");
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("comando / do dono é ignorado (não avisa, não resolve)", async () => {
    const { handler, respond, sent } = makeHarness();
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    handler.onOwnerMessage("/status");
    expect(respond).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1); // só a pergunta
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
  });

  it("mensagem do dono sem pendente é ignorada", () => {
    const { handler, respond, sent } = makeHarness();
    handler.onOwnerMessage("SIM");
    expect(respond).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it("fila FIFO: 2º pedido só é perguntado após o 1º resolvido", async () => {
    const { handler, respond, sent } = makeHarness();
    const first = handler.onPermissionAsked(ev({ permissionID: "p1", action: "shell", resources: ["echo teste"] }));
    await vi.advanceTimersByTimeAsync(1);
    const second = handler.onPermissionAsked(ev({ permissionID: "p2", action: "write", resources: ["arquivo.txt"] }));
    await vi.advanceTimersByTimeAsync(1);

    // Apenas a 1ª pergunta foi enviada (ainda sem aviso de decisão).
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("echo teste");

    handler.onOwnerMessage("SIM");
    expect(await first).toBe("once");
    await vi.advanceTimersByTimeAsync(1);

    // Agora o 2º pendente é perguntado (1 pergunta + 1 aviso de aprovação + 2ª pergunta).
    expect(sent).toHaveLength(3);
    expect(sent[1]?.text).toContain("✅ Aprovada");
    expect(sent[2]?.text).toContain("arquivo.txt");
    handler.onOwnerMessage("NÃO");
    expect(await second).toBe("reject");
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenNthCalledWith(1, "ses1", "p1", "once");
    expect(respond).toHaveBeenNthCalledWith(2, "ses1", "p2", "reject");
  });

  it("pergunta com resources vazio usa só a action", async () => {
    const { handler, sent } = makeHarness();
    const promise = handler.onPermissionAsked(ev({ resources: [] }));
    await vi.advanceTimersByTimeAsync(1);
    expect(sent[0]?.text).toContain("shell");
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
  });

  it("múltiplos resources são juntados na pergunta", async () => {
    const { handler, sent } = makeHarness();
    const promise = handler.onPermissionAsked(ev({ resources: ["echo a", "echo b"] }));
    await vi.advanceTimersByTimeAsync(1);
    expect(sent[0]?.text).toContain("shell → echo a echo b");
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
  });
});

describe("permissionQuestionText", () => {
  it("usa o nome do bot configurado na pergunta", () => {
    const text = permissionQuestionText(
      { permissionID: "p", sessionID: "s", action: "bash", resources: ["ls"] },
      60_000,
      "MeuBot",
    );
    expect(text).toContain("🔐 MeuBot pede permissão: bash → ls");
  });

  it("default do nome do bot é OpenCode", () => {
    const text = permissionQuestionText(
      { permissionID: "p", sessionID: "s", action: "bash", resources: ["ls"] },
      60_000,
    );
    expect(text).toContain("🔐 OpenCode pede permissão: bash → ls");
  });

  it("trunca o título em 100 caracteres", () => {
    const long = "x".repeat(250);
    const text = permissionQuestionText(
      { permissionID: "p", sessionID: "s", action: "shell", resources: [long] },
      60_000,
    );
    // Sujeito completo ("shell → " + x's) truncado em 100 chars.
    expect(text).toContain("x".repeat(92));
    expect(text).not.toContain("x".repeat(93));
  });
});

describe("hasPending", () => {
  it("true durante pendente, false após resolve e após timeout", async () => {
    const { handler } = makeHarness();
    expect(handler.hasPending()).toBe(false);
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    expect(handler.hasPending()).toBe(true);
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
    expect(handler.hasPending()).toBe(false);

    const promise2 = handler.onPermissionAsked(ev({ permissionID: "p2" }));
    await vi.advanceTimersByTimeAsync(1);
    expect(handler.hasPending()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000); // timeout
    expect(await promise2).toBe("reject");
    expect(handler.hasPending()).toBe(false);
  });
});

describe("regressão opencode 2.4.4 (payload REAL do SSE, capturado ao vivo 2026-12-18)", () => {
  // Envelope completo capturado de GET /api/event com sessão criada via
  // POST /api/session {permissions:[{action:"*",resource:"*",effect:"ask"}]}
  // e prompt disparando o tool bash (spike próprio, instância dedicada):
  const SSE_ENV = `data: {"id":"evt_2877cd162002R5Zh1iKrdI8fbL","created":1797569433954,"type":"permission.asked","location":{"directory":"/tmp/opencode/spike-perm"},"data":{"id":"per_2877cd1620013JOTFPr9am4T5L","sessionID":"ses_d7883e9caffePzMJJPsd4Jxye6","action":"shell","resources":["echo spike-test"],"save":["echo *"],"source":{"type":"tool","messageID":"msg_2877cc778001hDl8yL7olNgGT2","id":"call_9d7bcdacc579484ea4dbd118"}}}`;
  // Mapeamento idêntico ao do cliente (src/index.ts permissionEventFromAsked):
  // evento confirmado ao vivo é `permission.asked` (session.permission.create
  // NÃO aparece no stream SSE); reply real = POST /api/session/{sid}/permission/{rid}/reply {decision}.
  const eventFromSse = (): PermissionEvent => {
    const parsed = JSON.parse(SSE_ENV.slice("data: ".length));
    expect(parsed.type).toBe("permission.asked");
    const d = parsed.data;
    return { permissionID: d.id, sessionID: d.sessionID, action: d.action, resources: d.resources };
  };

  it("payload real 2.4.4 → pergunta legível no grupo e ciclo SIM=once completo", async () => {
    const { handler, respond, sent } = makeHarness();
    const promise = handler.onPermissionAsked(eventFromSse());
    await vi.advanceTimersByTimeAsync(1);

    expect(sent[0]?.text).toContain("shell → echo spike-test");
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith("ses_d7883e9caffePzMJJPsd4Jxye6", "per_2877cd1620013JOTFPr9am4T5L", "once");
  });

  it("payload real 2.4.4 → SEMPRE=always, NÃO/timeout=reject", async () => {
    const { handler, respond } = makeHarness();
    const p1 = handler.onPermissionAsked(eventFromSse());
    await vi.advanceTimersByTimeAsync(1);
    handler.onOwnerMessage("SEMPRE");
    expect(await p1).toBe("always");
    expect(respond).toHaveBeenLastCalledWith("ses_d7883e9caffePzMJJPsd4Jxye6", "per_2877cd1620013JOTFPr9am4T5L", "always");

    const p2 = handler.onPermissionAsked(eventFromSse());
    await vi.advanceTimersByTimeAsync(60_001); // timeout = NÃO
    expect(await p2).toBe("reject");
    expect(respond).toHaveBeenLastCalledWith("ses_d7883e9caffePzMJJPsd4Jxye6", "per_2877cd1620013JOTFPr9am4T5L", "reject");
  });
});

// ---- Ciclo 2 (passo A2): regras SEMPRE do store + subagentes (spikes S1/S2) ----

describe("regras SEMPRE do store (alwaysCheck) — auto-resposta antes de perguntar", () => {
  it("action+resource casando regra SEMPRE → auto-responde always SEM WhatsApp", async () => {
    // Regra do store: tool "shell", pattern "echo *" (glob do store).
    const { handler, respond, sent } = makeHarness({
      alwaysCheck: (action, resource) => action === "shell" && resource.startsWith("echo "),
    });
    const promise = handler.onPermissionAsked(ev({ action: "shell", resources: ["echo oi"] }));
    expect(await promise).toBe("always");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith("ses1", "p1", "always");
    expect(sent).toHaveLength(0); // sem pergunta no WhatsApp
    expect(handler.hasPending()).toBe(false);
  });

  it("resource SEM regra → pergunta normal no grupo", async () => {
    const { handler, respond, sent } = makeHarness({
      alwaysCheck: () => false,
    });
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1); // pergunta foi ao grupo
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
    expect(respond).toHaveBeenCalledWith("ses1", "p1", "once");
  });

  it("um resource com regra e outro sem → pergunta (todos precisam casar)", async () => {
    const { handler, sent } = makeHarness({
      alwaysCheck: (_action, resource) => resource === "echo a",
    });
    const promise = handler.onPermissionAsked(ev({ resources: ["echo a", "rm -rf"] }));
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1); // perguntou
    handler.onOwnerMessage("NÃO");
    expect(await promise).toBe("reject");
  });

  it("sem alwaysCheck injetado → nunca auto-responde (comportamento MVP)", async () => {
    const { handler, respond } = makeHarness();
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    expect(respond).not.toHaveBeenCalled();
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
  });

  it("auto-always respeita a fila FIFO (não quebra pendente em andamento)", async () => {
    const { handler, respond, sent } = makeHarness({
      alwaysCheck: (_a, r) => r === "git push",
    });
    const first = handler.onPermissionAsked(ev({ permissionID: "p1", resources: ["ask me"] }));
    await vi.advanceTimersByTimeAsync(1);
    const auto = handler.onPermissionAsked(ev({ permissionID: "p2", resources: ["git push"] }));
    // FIFO: o auto-always só roda NA VEZ DELE (após o 1º fechar).
    handler.onOwnerMessage("NÃO");
    expect(await first).toBe("reject");
    expect(await auto).toBe("always");
    expect(sent.filter((m) => m.text.includes("git push"))).toHaveLength(0); // nunca perguntou
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenNthCalledWith(1, "ses1", "p1", "reject");
    expect(respond).toHaveBeenNthCalledWith(2, "ses1", "p2", "always");
  });
});

describe("subagentes (originAgent) — pergunta indica QUEM pediu e responde no sessionID do evento", () => {
  it("evento com originAgent pergunta com nome do subagente", async () => {
    const { handler, sent } = makeHarness();
    const promise = handler.onPermissionAsked(
      ev({ sessionID: "ses_filho", originAgent: "agro/coelhos" }),
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(sent[0]?.text).toContain("agro/coelhos (subagente) quer executar: shell → echo teste");
    expect(sent[0]?.text).toContain("60s");
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
  });

  it("regressão: sessão própria mantém formato atual (sem originAgent)", async () => {
    const { handler, sent } = makeHarness();
    const promise = handler.onPermissionAsked(ev());
    await vi.advanceTimersByTimeAsync(1);
    expect(sent[0]?.text).toContain("OpenCode pede permissão:");
    handler.onOwnerMessage("SIM");
    expect(await promise).toBe("once");
  });

  it("resposta vai para o sessionID DO EVENTO (sessão-filha), não do grupo/pai", async () => {
    const { handler, respond } = makeHarness();
    const promise = handler.onPermissionAsked(
      ev({ permissionID: "per_filho", sessionID: "ses_filho_xyz", originAgent: "agro/coelhos" }),
    );
    await vi.advanceTimersByTimeAsync(1);
    handler.onOwnerMessage("SEMPRE");
    expect(await promise).toBe("always");
    expect(respond).toHaveBeenCalledWith("ses_filho_xyz", "per_filho", "always");
  });

  it("timeout em pedido de subagente → reject no sessionID do filho", async () => {
    const { handler, respond } = makeHarness({ timeoutMs: 100 });
    const promise = handler.onPermissionAsked(
      ev({ sessionID: "ses_filho", originAgent: "agro/coelhos" }),
    );
    await vi.advanceTimersByTimeAsync(101);
    expect(await promise).toBe("reject");
    expect(respond).toHaveBeenCalledWith("ses_filho", "p1", "reject");
  });
});
