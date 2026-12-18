// Permissões MVP (B4): pergunta SIM/NÃO no grupo, timeout → reject.
//
// Decisões do MVP (cortes de escopo):
// - SEM memória SEMPRE (sempre aceito no evento é ignorado), SEM revoke,
//   SEM rate limit fino.
// - Um pendente por vez. Novos eventos de permissão enquanto há um pendente
//   entram em fila FIFO: são perguntados em sequência assim que o atual
//   fechar (escolha mais simples aceita no encargo; documentada no relatório).
// - Resposta ao OpenCode (contrato A1): POST recebe `decision` (once|always|
//   reject), não `response`. O callback injetado tem a assinatura
//   respondPermission(sessionID, permissionID, decision) e é chamado
//   EXATAMENTE 1x por permissionID (guard de duplo resolve). O wiring que
//   injeta respond NÃO deve responder também pelo valor de retorno.
// - Divergência de wiring: o bridge (B3) só repassa ao onOwnerMessage textos
//   que começam com "/" — SIM/NÃO chegam via prompt comum. Fix é do gestor
//   (rotear SIM/NÃO para permissions.onOwnerMessage antes do prompt).
//
// Ciclo 2 (plano docs/plans/ciclo2.md, passo A2; spikes S1/S2):
// - Regras SEMPRE do store aplicadas ANTES de perguntar no WhatsApp: o
//   construtor recebe `alwaysCheck(action, resource)` injetado pelo wiring
//   (store.findAlwaysRule — mesmo glob do store, SEM importar store.ts
//   aqui para não acoplar). Se casa → auto-responder "always" SEM WhatsApp.
// - permission.asked de SUBAGENTE chega com sessionID do filho e
//   `originAgent` preenchido (resolvedor no cliente, spike S1): a pergunta
//   no grupo indica QUEM pediu; a resposta vai ao sessionID DO EVENTO
//   (pai ou filho — mesmo POST /permission/{rid}/reply).
import { parseDecision } from "./decisions.js";
import type { ChannelAdapter, PermissionHandler } from "./bridge.js";
import type { PermissionDecision, PermissionEvent } from "./types.js";

const DEFAULT_TIMEOUT_MS = 60_000;

/** Shape real (spike A1): "shell → echo teste". Resources vazios → só a action. */
function describePermission(ev: PermissionEvent): string {
  const detail = ev.resources.join(" ").trim();
  return detail !== "" ? `${ev.action} → ${detail}` : ev.action;
}

export function permissionQuestionText(
  ev: PermissionEvent,
  timeoutMs: number,
  botName = "OpenCode",
): string {
  const subject = describePermission(ev).slice(0, 100);
  const seconds = Math.round(timeoutMs / 1000);
  // Subagente (ciclo 2, spike S1): deixa claro QUEM pediu, para o dono não
  // aprovar no escuro uma action do agente filho.
  if (typeof ev.originAgent === "string" && ev.originAgent !== "") {
    return `🔐 ${ev.originAgent} (subagente) quer executar: ${subject} — responda SIM/NÃO/SEMPRE (${seconds}s)`;
  }
  return `🔐 ${botName} pede permissão: ${subject}\nResponda SIM (1x), SEMPRE (sempre) ou NÃO (negar). Timeout: ${seconds}s = NÃO.`;
}

export type RespondFn = (
  sessionID: string,
  permissionID: string,
  decision: PermissionDecision,
) => Promise<void>;

type Pending = {
  ev: PermissionEvent;
  resolve: (decision: PermissionDecision) => void;
  done: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
};

export class GroupPermissionHandler implements PermissionHandler {
  private readonly adapter: Pick<ChannelAdapter, "sendMessage">;
  private readonly groupJid: string;
  private readonly timeoutMs: number;
  private readonly respond: RespondFn;
  /** Nome do bot exibido na pergunta de permissão (config.botName). */
  private readonly botName: string;
  /**
   * Casamento de regras SEMPRE do store (injetado pelo wiring com
   * store.findAlwaysRule — glob simples do store). Ausente = nunca
   * auto-responde (comportamento MVP).
   */
  private readonly alwaysCheck: ((action: string, resource: string) => boolean) | undefined;

  private pending: Pending | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: {
    adapter: Pick<ChannelAdapter, "sendMessage">;
    groupJid: string;
    timeoutMs?: number;
    botName?: string;
    respond: RespondFn;
    alwaysCheck?: (action: string, resource: string) => boolean;
  }) {
    this.adapter = deps.adapter;
    this.groupJid = deps.groupJid;
    this.alwaysCheck = deps.alwaysCheck;
    const envTimeout = Number(process.env.PERMISSION_TIMEOUT_MS);
    this.timeoutMs = deps.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TIMEOUT_MS);
    this.botName = deps.botName ?? "OpenCode";
    this.respond = deps.respond;
  }

  /** Pergunta no grupo e aguarda a decisão do dono (ou timeout → reject). */
  onPermissionAsked(ev: PermissionEvent): Promise<PermissionDecision> {
    const run = this.queue.then(() => this.askOne(ev));
    // A fila nunca pode ficar rejeitada — erros de envio não travam pendentes.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async askOne(ev: PermissionEvent): Promise<PermissionDecision> {
    // Regra SEMPRE do store casa (action+resource, mesmo glob do store):
    // auto-responde "always" SEM WhatsApp (ciclo 2, spike S2 — decidir aqui
    // é o que permite o modo ask sem ruleset não degradar a config do agente).
    if (this.alwaysCheck !== undefined && this.matchesAlways(ev)) {
      console.info(
        `permissão ${ev.permissionID} (${describePermission(ev)}) auto-aprovada por regra SEMPRE do store`,
      );
      await this.respond(ev.sessionID, ev.permissionID, "always");
      return "always";
    }
    const text = permissionQuestionText(ev, this.timeoutMs, this.botName);
    await this.notify(text);

    return new Promise<PermissionDecision>((resolve) => {
      const pending: Pending = { ev, resolve, done: false, timer: undefined };
      this.pending = pending;
      pending.timer = setTimeout(() => {
        this.settle(pending, "reject", "⏱️ Timeout — permissão negada.");
      }, this.timeoutMs);
    });
  }

  /**
   * true se TODOS os resources do pedido casam regra SEMPRE para a action
   * (resources vazios = casa só a action). Um resource sem regra → pergunta.
   */
  private matchesAlways(ev: PermissionEvent): boolean {
    if (this.alwaysCheck === undefined) return false;
    const resources = ev.resources.length > 0 ? ev.resources : [""];
    return resources.every((resource) => this.alwaysCheck?.(ev.action, resource) === true);
  }

  /** true se há pergunta pendente não resolvida (FIFO: um por vez). */
  hasPending(): boolean {
    return this.pending !== null;
  }

  /** Mensagem do dono: decisão (SIM/NÃO/SEMPRE/yes/no…) resolve o pendente; outra coisa avisa. */
  onOwnerMessage(text: string): void {
    const pending = this.pending;
    if (pending === null) return; // nada pendente: ignora silenciosamente
    const decision = parseDecision(text);
    if (decision === "once") {
      this.settle(pending, "once", "✅ Aprovada — executando 1x.");
    } else if (decision === "always") {
      // SEMPRE=always: vocabulário real do 2.4.4 (decision ∈ {once, always,
      // reject}, validado ao vivo — spike 2026-12-18). Persistência/revoke é pós-MVP.
      this.settle(pending, "always", "✅ Aprovada sempre (até revogar).");
    } else if (decision === "reject") {
      this.settle(pending, "reject", "❌ Permissão negada.");
    } else if (text.trim().startsWith("/")) {
      // Comandos "/" do dono não são respostas de permissão.
      return;
    } else {
      const seconds = Math.round(this.timeoutMs / 1000);
      void this.notify(`Responda SIM, SEMPRE ou NÃO (${seconds}s).`).catch(() => {});
    }
  }

  /** Resolve o pendente exatamente uma vez: decide, responde ao OpenCode e notifica. */
  private settle(pending: Pending, decision: PermissionDecision, notice: string): void {
    if (pending.done) return; // guard contra duplo resolve (dono + timeout)
    pending.done = true;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    if (this.pending === pending) this.pending = null;

    void (async () => {
      await this.respond(pending.ev.sessionID, pending.ev.permissionID, decision);
      await this.notify(notice);
    })()
      .catch(() => {})
      .finally(() => pending.resolve(decision));
  }

  private async notify(text: string): Promise<void> {
    await this.adapter.sendMessage(this.groupJid, text);
  }
}
