// Ponto de entrada MVP (B5 empresta o lugar até o cli.ts existir):
// loadConfig → resolveGroupJid → store → cliente OpenCode real → startBridge.
//
// Contrato real do opencode 2.4.4 (spike A1, docs/architecture.md — fonte da
// verdade): SDK @opencode-ai/sdk 1.19.6 está dessincronizado (prompt espera
// `parts` mas o server quer `text`; reply manda `{reply}` mas o server quer
// `{decision}`; session.create não aceita `permissions`). Por isso o cliente
// real usa **fetch cru contra OPENCODE_URL com Basic auth**
// (OPENCODE_USERNAME/OPENCODE_PASSWORD — usuário "opencode" + server password).
// Rotas validadas ao vivo no spike A1:
// - POST /api/session {permissions:[{action,resource,effect}]}  → createSession
// - POST /api/session/{id}/prompt {text}                        → prompt
// - GET  /api/event (SSE), evento `permission.asked`, payload em `data` → subscribe
// - POST /api/session/{sid}/permission/{rid}/reply {decision}   → respondPermission
// O stream de eventos é GLOBAL (inclui CLI local do usuário): o cliente
// filtra por sessionID, registrando as sessões que ELE criou.
import pino from "pino";

import { AdminCommands } from "./commands.js";
import { startBridge, type OpenCodeClient, type PermissionAction, type PermissionHandler, type PromptPart } from "./bridge.js";
import { MediaService } from "./media.js";
import { loadConfig } from "./config.js";
import { SentIds } from "./sent-ids.js";
import { BridgeStore } from "./store.js";
import { HistoryPusher, MessageLogger } from "./message-log.js";
import { loadPatterns } from "./mask.js";
import type { PermissionDecision, PermissionEvent } from "./types.js";
import { GroupPermissionHandler } from "./permissions.js";
import { WahaAdapter, WahaClient } from "./waha-client.js";
import { rejectOrphanPermissions } from "./orphan-permissions.js";

function basicAuthHeader(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

/** Effect do ruleset de permissão conforme PERMISSION_MODE (spike A1). */
export function permissionEffectFor(action: PermissionAction): "ask" | "deny" | "allow" {
  return action;
}

/** Mapeia o payload `data` do evento permission.asked (spike A1) → PermissionEvent. */
export function permissionEventFromAsked(data: Record<string, unknown>): PermissionEvent {
  const id = typeof data.id === "string" ? data.id : "";
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
  const action = typeof data.action === "string" ? data.action : "";
  const resources = Array.isArray(data.resources)
    ? data.resources.filter((r): r is string => typeof r === "string")
    : [];
  const save = Array.isArray(data.save)
    ? data.save.filter((s): s is string => typeof s === "string")
    : undefined;
  const ev: PermissionEvent = {
    permissionID: id,
    sessionID,
    action,
    resources,
    ...(save !== undefined && save.length > 0 ? { save } : {}),
  };
  return ev;
}

/**
 * Cliente OpenCode real (interface OpenCodeClient do bridge.ts), conforme
 * spike A1 (opencode 2.4.4, HTTP cru + Basic auth). Todas as rotas sob /api/.
 */
// ---- Eventos crus do stream SSE (fan-out) ----

/** Evento genérico do stream GET /api/event, já parseado da linha `data:`. */
export type RawEvent = { type: string; data: Record<string, unknown> };

type RawEventListener = (ev: RawEvent) => void;

/**
 * Busca `key` em `obj` e em até dois níveis de `properties` — o payload do
 * bus do opencode varia de aninhamento entre versões/eventos (`data.x`,
 * `properties.x`, `properties.properties.x`). Defensivo, como o resto do
 * arquivo. Se o campo exato divergir em produção, é AQUI que se ajusta.
 */
function deepGet(obj: Record<string, unknown> | undefined, key: string): unknown {
  if (!obj) return undefined;
  if (obj[key] !== undefined) return obj[key];
  const p1 = obj.properties as Record<string, unknown> | undefined;
  if (p1?.[key] !== undefined) return p1[key];
  const p2 = p1?.properties as Record<string, unknown> | undefined;
  return p2?.[key];
}

/** sessionID do evento: direto no payload (contrato 2.4.4) ou aninhado em properties/part. */
export function sessionIDFromEvent(ev: RawEvent): string {
  const direct = deepGet(ev.data, "sessionID");
  if (typeof direct === "string" && direct !== "") return direct;
  const part = deepGet(ev.data, "part");
  if (typeof part === "object" && part !== null) {
    const sid = (part as Record<string, unknown>).sessionID;
    if (typeof sid === "string" && sid !== "") return sid;
  }
  return "";
}

/**
 * Dados de um evento session.text.* do contrato real do opencode 2.4.4:
 * data: {sessionID, assistantMessageID, ordinal, delta?, text?}.
 * Defensivo: campos ausentes/tipados errado viram valores neutros.
 */
export type TextPartData = {
  sessionID: string;
  assistantMessageID: string;
  ordinal: number;
  text: string;
};

/** Extrai {sessionID, assistantMessageID, ordinal, text} de session.text.ended. */
export function textPartFromEvent(ev: RawEvent): TextPartData | undefined {
  const sessionID = deepGet(ev.data, "sessionID");
  const msgID = deepGet(ev.data, "assistantMessageID");
  const ordinal = deepGet(ev.data, "ordinal");
  const text = deepGet(ev.data, "text");
  if (typeof sessionID !== "string" || sessionID === "") return undefined;
  if (typeof msgID !== "string" || msgID === "") return undefined;
  if (typeof ordinal !== "number" || !Number.isFinite(ordinal)) return undefined;
  // text ausente = parte vazia: devolve "" (o acumulador descarta partes sem texto).
  return {
    sessionID,
    assistantMessageID: msgID,
    ordinal,
    text: typeof text === "string" ? text : "",
  };
}

/**
 * Cliente OpenCode real (interface OpenCodeClient do bridge.ts), conforme
 * spike A1 (opencode 2.4.4, HTTP cru + Basic auth). Todas as rotas sob /api/.
 *
 * Fan-out do SSE (E2E real, 2026-12): o stream GET /api/event é ÚNICO —
 * uma única conexão interna (dispatcher) parseia as linhas `data:` e
 * despacha cada evento para N subscribers (permissions registra um filtro
 * de permission.asked; prompt() registra um listener temporário por sessão).
 * NUNCA abrir duas conexões. Resposta do assistente chega como
 * session.text.started/delta/ended por parte e o fim do ciclo como
 * session.execution.succeeded (também existem .failed/.interrupted/.started),
 * não no corpo do POST /prompt (que retorna o registro do prompt do USUÁRIO,
 * sem parts). Contrato capturado em produção 2026-12-18 contra 2.4.4:
 * NÃO existem message.part.updated nem session.idle nesse stream.
 */
export class OpencodeHttpClient implements OpenCodeClient {
  private readonly base: string;
  private readonly authorization: string | undefined;
  /** Sessões criadas POR ESTE cliente — filtro do stream global de eventos. */
  private readonly ownSessions = new Set<string>();
  /** Subscribers do dispatcher SSE (fan-out para N listeners). */
  private readonly listeners = new Set<RawEventListener>();
  /** Conexão SSE única em andamento (null = ainda não aberta). */
  private streamPromise: Promise<void> | null = null;
  /** null desliga reconexão (padrão em testes); ms em produção. */
  private readonly reconnectMs: number | null;
  /** Timeout do prompt(): resolve com as partes de texto acumuladas até então. */
  private readonly promptTimeoutMs: number;
  /** Directory do opencode, usado nas consultas GET /api/session/{sid}. */
  private readonly directory: string | undefined;
  /** Cache da cadeia de sessões: sessionID → origem (undefined = não é nosso). */
  private readonly originCache = new Map<string, { rootSessionID: string; agent?: string } | undefined>();
  /** Sessões com prompt ATIVO (listener temporário de prompt() cuidando do ciclo). */
  private readonly activePrompts = new Set<string>();

  constructor(
    private readonly baseUrl: string,
    auth?: { username?: string; password?: string },
    private readonly fetchImpl: typeof fetch = fetch,
    opts: { reconnectMs?: number | null; promptTimeoutMs?: number; directory?: string } = {},
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
    const username = auth?.username;
    const password = auth?.password;
    this.authorization =
      username !== undefined && username !== "" && password !== undefined
        ? basicAuthHeader(username, password)
        : undefined;
    this.reconnectMs = opts.reconnectMs ?? null;
    this.promptTimeoutMs = opts.promptTimeoutMs ?? 120_000;
    this.directory = opts.directory;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.authorization) h.authorization = this.authorization;
    return h;
  }

  async createSession(opts: { permissionAction: PermissionAction; directory?: string }): Promise<{
    sessionID: string;
  }> {
    // POST /api/session com ruleset plural {action, resource, effect}
    // (schema Permission.Rule; effect ∈ allow|deny|ask). SDK não aceita
    // `permissions` — por isso HTTP cru (spike A1).
    //
    // Ciclo 2 (spike S2): modo ask NÃO injeta mais ruleset — ruleset global
    // `[{action:"*",resource:"*",effect:"ask"}]` SOBRESCREVE os allows da
    // `permissions:` da config do agente e o bridge passa a
    // perguntar até o que já é permitido. Em ask, os pedidos vêm apenas do
    // que a config marca como ask. deny-all/allow mantêm injeção.
    const body: Record<string, unknown> = {};
    if (opts.permissionAction !== "ask") {
      body.permissions = [
        { action: "*", resource: "*", effect: permissionEffectFor(opts.permissionAction) },
      ];
    }
    if (opts.directory !== undefined && opts.directory !== "") body.directory = opts.directory;
    const res = await this.fetchImpl(`${this.base}/api/session`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`OpenCode ${res.status} ao criar sessão`);
    const json = (await res.json()) as { data?: { id?: string }; id?: string };
    const sessionID = json.data?.id ?? json.id;
    if (typeof sessionID !== "string" || sessionID === "") {
      throw new Error("OpenCode: resposta de session.create sem id de sessão");
    }
    this.ownSessions.add(sessionID);
    return { sessionID };
  }

  async prompt(
    sessionID: string,
    parts: Array<{ type: "text"; text: string }>,
    opts?: { timeoutMs?: number },
  ): Promise<PromptPart[]> {
    // POST /api/session/{id}/prompt — server 2.4.4 espera {text}, não {parts}
    // (spike A1). Texto do bridge chega como parts [{type:"text"}]; junta.
    const text = parts
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("\n")
      .trim();
    // Sessão com prompt ATIVO: o listener persistente de onIdleReply ignora
    // esses eventos (quem acumula aqui é o listener temporário abaixo).
    this.activePrompts.add(sessionID);
    // Garante o stream ANTES do POST para não perder eventos iniciais.
    this.ensureEventStream();
    const textPartsFrom = (m: Map<string, TextPartData>): PromptPart[] =>
      [...m.values()]
        .sort((a, b) => a.ordinal - b.ordinal)
        .filter((t) => t.text !== "")
        .map((t) => ({ type: "text" as const, text: t.text }));
    return new Promise<PromptPart[]>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: PromptPart[]) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        this.listeners.delete(listener);
        this.activePrompts.delete(sessionID);
        resolve(result);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        this.listeners.delete(listener);
        this.activePrompts.delete(sessionID);
        reject(err);
      };
      // Partes de texto por (assistantMessageID, ordinal) — texto FINAL vem
      // em session.text.ended (delta é só streaming parcial; é ignorado).
      const endedByKey = new Map<string, TextPartData>();
      // Listener temporário DAQUELA sessão: acumula session.text.ended e
      // resolve no fim do ciclo (session.execution.*).
      const listener: RawEventListener = (ev) => {
        if (settled) return;
        // Stream GLOBAL: eventos de outra sessão são ignorados.
        if (sessionIDFromEvent(ev) !== sessionID) return;
        if (ev.type === "session.text.ended") {
          const t = textPartFromEvent(ev);
          if (t) endedByKey.set(`${t.assistantMessageID}:${t.ordinal}`, t);
          return;
        }
        // session.text.started/delta não carregam texto final: desnecessários.
        if (
          ev.type !== "session.execution.succeeded" &&
          ev.type !== "session.execution.failed" &&
          ev.type !== "session.execution.interrupted"
        ) {
          return;
        }
        // Fim do ciclo: partes concatenadas na ordem do ordinal (stable por
        // chegada para empates); partes sem texto são descartadas.
        const ordered = [...endedByKey.values()].sort((a, b) => a.ordinal - b.ordinal);
        const result: PromptPart[] = ordered
          .filter((t) => t.text !== "")
          .map((t) => ({ type: "text" as const, text: t.text }));
        if (ev.type === "session.execution.failed") {
          // Decisão: NÃO rejeita — resolve com o que acumulou e loga o erro.
          // O bridge já tem fallback de reply vazio; rejeitar viraria
          // exceção não tratada no fluxo WhatsApp.
          console.error(`opencode: session.execution.failed na sessão ${sessionID}`);
        } else if (ev.type === "session.execution.interrupted") {
          console.warn(`opencode: session.execution.interrupted na sessão ${sessionID}`);
        }
        finish(result);
      };
      this.listeners.add(listener);
      // Timeout por chamada (mídia usa PROMPT_MEDIA_TIMEOUT_MS, maior —
      // ciclo feat/media): fallback é o promptTimeoutMs do construtor.
      const timeoutMs = opts?.timeoutMs ?? this.promptTimeoutMs;
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(textPartsFrom(endedByKey)), timeoutMs);
      }
      void (async () => {
        try {
          const res = await this.fetchImpl(
            `${this.base}/api/session/${encodeURIComponent(sessionID)}/prompt`,
            { method: "POST", headers: this.headers(), body: JSON.stringify({ text }) },
          );
          if (!res.ok) throw new Error(`OpenCode ${res.status} no prompt da sessão ${sessionID}`);
          // Corpo é o registro do prompt do USUÁRIO ({data:{id,type:"user"}}),
          // SEM parts (opencode 2.4.4): a resposta do assistente chega pelo
          // stream SSE — nada a extrair aqui.
        } catch (err) {
          fail(err);
        }
      })();
    });
  }

  /**
   * Listener SSE PERSISTENTE para entregas FORA do ciclo prompt→resposta:
   * quando a sessão roda de novo sem prompt ativo do bridge (ex.: síntese do
   * PAI minutos depois de um subagente em background terminar), o ciclo
   * prompt() já não tem listener — sem isso o texto vai para o vácuo e o
   * dono nunca recebe no WhatsApp (bug de produção 2026-12-18).
   *
   * Para sessões em ownSessions SEM prompt ativo: acumula session.text.ended
   * (mesma lógica do prompt: texto FINAL por parte, ordenado por ordinal) e,
   * ao chegar session.execution.succeeded/failed/interrupted, chama
   * cb(sessionID, textoJunto) se houver texto não-vazio e limpa o acumulado.
   * Eventos de sessão com prompt ativo ou fora de ownSessions são ignorados.
   */
  onIdleReply(cb: (sessionID: string, text: string) => void): void {
    this.ensureEventStream();
    // Partes de texto acumuladas por sessão (sessionID → (msgID:ordinal → parte)).
    const idleTexts = new Map<string, Map<string, TextPartData>>();
    this.listeners.add((ev) => {
      const sid = sessionIDFromEvent(ev);
      if (sid === "") return;
      // Filtro do stream global: só sessões próprias; com prompt ATIVO o
      // listener temporário de prompt() é o responsável (sem duplicação).
      if (!this.isOwnSession(sid) || this.activePrompts.has(sid)) return;
      if (ev.type === "session.text.ended") {
        const t = textPartFromEvent(ev);
        if (t) {
          let m = idleTexts.get(sid);
          if (m === undefined) {
            m = new Map<string, TextPartData>();
            idleTexts.set(sid, m);
          }
          m.set(`${t.assistantMessageID}:${t.ordinal}`, t);
        }
        return;
      }
      if (
        ev.type !== "session.execution.succeeded" &&
        ev.type !== "session.execution.failed" &&
        ev.type !== "session.execution.interrupted"
      ) {
        return;
      }
      // Fim do ciclo idle: entrega se houver texto, SEMPRE limpa o acumulado.
      const parts = idleTexts.get(sid);
      idleTexts.delete(sid);
      const text = (parts === undefined ? [] : [...parts.values()])
        .sort((a, b) => a.ordinal - b.ordinal)
        .filter((t) => t.text !== "")
        .map((t) => t.text)
        .join("\n")
        .trim();
      if (text !== "") cb(sid, text);
    });
  }

  /**
   * GET /api/event (SSE) → filtra permission.asked das sessões próprias OU
   * de descendentes (subagentes) → handler.
   *
   * Ciclo 2 (spike S1): permission.asked de SUBAGENTE chega com o sessionID
   * do FILHO, que não está em ownSessions. Antes de descartar, resolve a
   * cadeia de parentID (resolveSessionOrigin): se sobe até uma sessão
   * própria, despacha com `originAgent` preenchido; se não (ex.: CLI local
   * do usuário), descarta COM LOG — todo drop loga motivo.
   */
  subscribe(handler: (ev: PermissionEvent) => void): void {
    this.ensureEventStream();
    this.listeners.add((ev) => {
      if (ev.type !== "permission.asked") return;
      const p = permissionEventFromAsked(ev.data);
      if (p.sessionID === "") {
        console.warn("permission.asked sem sessionID — descartado");
        return;
      }
      if (this.isOwnSession(p.sessionID)) {
        handler(p);
        return;
      }
      // Sessão desconhecida: pode ser subagente (cadeia sobe até a nossa).
      void this.resolveSessionOrigin(p.sessionID).then((origin) => {
        if (origin === undefined) {
          console.info(
            `permission.asked da sessão ${p.sessionID} descartado: fora da árvore de sessões do bridge (CLI local ou sessão de terceiros)`,
          );
          return;
        }
        handler({ ...p, ...(origin.agent !== undefined ? { originAgent: origin.agent } : {}) });
      }).catch((err) => {
        console.error(`falha ao resolver origem da sessão ${p.sessionID} — evento descartado:`, err);
      });
    });
  }

  /**
   * Resolve a origem de um sessionID: sobe a cadeia de `parentID`
   * (GET /api/session/{sid}?directory=… → `{id, parentID, agent}`, spike S1)
   * até bater em uma sessão própria (ownSessions), no MÁXIMO 5 níveis.
   * Retorna `{rootSessionID, agent}` — `agent` é o nome do subagente da
   * sessão CONSULTADA (undefined quando é a raiz própria ou o campo não
   * veio). Cadeia que não bate em sessão própria → undefined (não é nosso).
   * Cacheia sessionID → resultado (inclusive negativo) para não refazer
   * GETs a cada pedido. Defensivo como o resto do arquivo (deepGet).
   */
  async resolveSessionOrigin(
    sessionID: string,
  ): Promise<{ rootSessionID: string; agent?: string } | undefined> {
    if (this.originCache.has(sessionID)) return this.originCache.get(sessionID);
    const MAX_LEVELS = 5;
    let current = sessionID;
    let agent: string | undefined;
    for (let level = 0; level < MAX_LEVELS; level++) {
      // Raiz própria encontrada: é nosso (agent reportado é o da sessão
      // CONSULTADA — o subagente em que o pedido aconteceu).
      if (this.isOwnSession(current)) {
        const result = { rootSessionID: current, ...(agent !== undefined ? { agent } : {}) };
        this.originCache.set(sessionID, result);
        return result;
      }
      const info = await this.fetchSessionInfo(current);
      if (info === undefined) break; // inacessível: não é nosso
      const parentID = info.parentID;
      if (typeof parentID !== "string" || parentID === "") {
        break; // raiz da árvore sem ser nossa: sessão de terceiros
      }
      if (agent === undefined) {
        const a = info.agent;
        if (typeof a === "string" && a !== "") agent = a;
      }
      current = parentID;
    }
    this.originCache.set(sessionID, undefined);
    return undefined;
  }

  /** GET /api/session/{sid}?directory=… → {parentID, agent} (defensivo). */
  private async fetchSessionInfo(
    sessionID: string,
  ): Promise<{ parentID?: unknown; agent?: unknown } | undefined> {
    const qs = this.directory !== undefined && this.directory !== ""
      ? `?directory=${encodeURIComponent(this.directory)}`
      : "";
    try {
      const res = await this.fetchImpl(
        `${this.base}/api/session/${encodeURIComponent(sessionID)}${qs}`,
        { headers: this.headers() },
      );
      if (!res.ok) return undefined;
      const json = (await res.json()) as { data?: Record<string, unknown>; id?: string };
      const data = (json.data ?? json) as Record<string, unknown>;
      // Sessão inexistente/mudou de id: defensivo, trata como não-encontrada.
      const id = typeof data.id === "string" ? data.id : "";
      if (id !== "" && id !== sessionID) return undefined;
      return { parentID: deepGet(data, "parentID"), agent: deepGet(data, "agent") };
    } catch {
      return undefined;
    }
  }

  /**
   * Registra sessionID como sessão própria (filtro do stream SSE global).
   * Usado no reuso de sessão persistida no store após restart do bridge —
   * sem isso todo permission.asked da sessão real é descartado (bug pós-E2E
   * 2026-12-18: permissão órfã, sessão travada em busy).
   */
  markOwnSession(sessionID: string): void {
    this.ownSessions.add(sessionID);
  }

  /** Garante UMA conexão SSE compartilhada — fan-out para todos os listeners. */
  private ensureEventStream(): void {
    if (this.streamPromise) return;
    this.streamPromise = this.runEventStream();
  }

  private async runEventStream(): Promise<void> {
    for (;;) {
      try {
        const res = await this.fetchImpl(`${this.base}/api/event`, { headers: this.headers() });
        if (!res.ok || !res.body) throw new Error(`OpenCode ${res.status} em /api/event`);
        await this.readEventStream(res.body);
      } catch (err) {
        // Erro de stream não derruba o bridge — eventos são melhor-esforço.
        console.error("opencode event stream encerrado:", err);
      }
      if (this.reconnectMs === null) return;
      const delay = this.reconnectMs;
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  private isOwnSession(sessionID: string): boolean {
    return this.ownSessions.has(sessionID);
  }

  private async readEventStream(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
        if (!line.startsWith("data:")) continue;
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as {
            type?: string;
            data?: Record<string, unknown>;
            properties?: Record<string, unknown>;
          };
          if (typeof parsed.type !== "string" || parsed.type === "") continue;
          const data = parsed.data ?? parsed.properties ?? {};
          this.dispatch({ type: parsed.type, data });
        } catch {
          /* linha parcial/inválida: ignora */
        }
      }
    }
  }

  /** Fan-out: cada evento cru vai para todos os listeners; um listener que lança não derruba o stream. */
  private dispatch(ev: RawEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        /* listener com erro: segue */
      }
    }
  }

  async respondPermission(
    sessionID: string,
    permissionID: string,
    decision: PermissionDecision,
  ): Promise<void> {
    // POST /api/session/{sid}/permission/{rid}/reply {decision} → 204 (spike A1).
    const res = await this.fetchImpl(
      `${this.base}/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(permissionID)}/reply`,
      { method: "POST", headers: this.headers(), body: JSON.stringify({ decision }) },
    );
    if (!res.ok) throw new Error(`OpenCode ${res.status} ao responder permissão ${permissionID}`);
  }

  /**
   * GET /api/session/{sid}/permission — permissões PENDENTES da sessão no
   * servidor OpenCode (contrato citado no incidente 2026-12-18). Usado no
   * boot para rejeitar permissões órfãs (fail-closed). Parse defensivo: a
   * resposta pode vir como lista simples ou aninhada em {data}/{permissions};
   * entradas sem id conhecido são ignoradas. Erro HTTP/rede PROPAGA — quem
   * chama (rejectOrphanPermissions) decide degradar com warn.
   */
  async listPendingPermissions(sessionID: string): Promise<Array<{ id: string }>> {
    const res = await this.fetchImpl(
      `${this.base}/api/session/${encodeURIComponent(sessionID)}/permission`,
      { headers: this.headers() },
    );
    if (!res.ok) throw new Error(`OpenCode ${res.status} ao listar permissões de ${sessionID}`);
    const json = (await res.json()) as unknown;
    const list = Array.isArray(json)
      ? json
      : ((json as Record<string, unknown>)?.data ?? (json as Record<string, unknown>)?.permissions);
    if (!Array.isArray(list)) return [];
    return list
      .map((item): { id: string } | undefined => {
        const id =
          typeof item === "object" && item !== null
            ? ((item as Record<string, unknown>).id ??
              (item as Record<string, unknown>).permissionID)
            : undefined;
        return typeof id === "string" && id !== "" ? { id } : undefined;
      })
      .filter((p): p is { id: string } => p !== undefined);
  }
}

/** Wiring MVP. permissionsHandler injetável (B4 chega depois; placeholder loga). */
export async function main(opts: {
  env?: Record<string, string | undefined>;
  permissions?: PermissionHandler;
} = {}): Promise<{ stop: () => Promise<void> }> {
  const config = loadConfig(opts.env);
  const logger = pino({ level: config.logLevel });

  const client = new WahaClient(config);
  const groupJid = await client.resolveGroupJid();
  if (groupJid !== config.groupJid) config.groupJid = groupJid;
  logger.info({ groupJid }, "grupo alvo resolvido");

  const store = new BridgeStore(config.dbPath);
  // Validação de boot (ciclo 2): chats registrados exigem BOT_JID — sem ele
  // o roteamento multi-chat fica desligado e as mensagens de chats
  // registrados são descartadas. WARN claro, boot segue (legado monousuário).
  if (config.botJid === "" && store.listChats().length > 0) {
    logger.warn(
      { chatsRegistrados: store.listChats().length },
      "multi-chat requer BOT_JID: existem chats registrados no store, mas BOT_JID não está configurado — mensagens desses chats serão descartadas (roteamento multi-chat desligado)",
    );
  }
  const auth: { username?: string; password?: string } = {};
  if (config.opencodeUsername !== undefined) auth.username = config.opencodeUsername;
  if (config.opencodePassword !== undefined) auth.password = config.opencodePassword;
  // Reconexão do SSE habilitada em produção (stream único sobrevive aos ciclos);
// testes instalam reconnectMs null para não abrir loop de reconexão.
  const opencode = new OpencodeHttpClient(config.opencodeUrl, auth, fetch, {
    reconnectMs: 1000,
    ...(config.opencodeDirectory !== undefined ? { directory: config.opencodeDirectory } : {}),
  });
  // Cleanup de permissões órfãs no boot (incidente 2026-12-18, decisão de
  // produto do Vicente): sessão reiniciou com permissão pendente no servidor
  // → request órfão deixava a sessão travada em busy. Default seguro:
  // rejeita todas as pendências das sessões próprias (store) e segue.
  // Falha do endpoint degrada com warn — o boot NUNCA quebra aqui.
  await rejectOrphanPermissions({ opencode, sessions: store.listSessions(), logger });
  logger.info(
    { sessoesProprias: store.listSessions().length },
    "cleanup de permissões órfãs do boot concluído",
  );

  const adapter = new WahaAdapter(client);
  adapter.onSessionStatus((status) => {
    logger.info({ status }, "status da sessão WAHA");
    if (status === "SCAN_QR_CODE") {
      logger.info(`QR disponível em GET /api/${config.wahaSession}/auth/qr`);
    }
  });

  // Caminho ÚNICO de respond (decisão final do gestor): o handler responde
  // via callback `respond` injetado (com guard de 1 POST por permissionID);
  // o wiring NÃO responde também pelo retorno de onPermissionAsked.
  const permissions: PermissionHandler = opts.permissions ?? new GroupPermissionHandler({
    adapter,
    groupJid,
    botName: config.botName,
    respond: (sessionID, permissionID, decision) =>
      opencode.respondPermission(sessionID, permissionID, decision),
    // Regras SEMPRE do store aplicadas ANTES de perguntar no WhatsApp
    // (ciclo 2, spike S2): casamento action+resource com o mesmo glob do
    // store (findAlwaysRule usa globMatches). Casa → auto-responde "always".
    alwaysCheck: (action, resource) => store.findAlwaysRule(action, resource) !== undefined,
  });
  opencode.subscribe((ev) => {
    void permissions.onPermissionAsked(ev).catch((err) =>
      logger.error({ err }, "falha no ciclo de permissão"),
    );
  });

  // Anti-eco por id (ciclo 2): todo sendMessage do bridge grava os ids
  // retornados pelo WAHA (POST /api/sendText → WAMessage.id) no cache.
  const sentIds = new SentIds();
  // Comandos de administração do dono (/owners, /chats, /status, /reload…).
  // reloadSession vive no bridge (cadeia da fila de prompts) — late binding:
  // o hook é preenchido assim que startBridge devolve o handle.
  const reloadHook: { fn?: (chatJid: string) => Promise<string> } = {};
  const commands = new AdminCommands({
    store,
    waha: { listChats: () => client.listChats() },
    config,
    reloadSession: (chatJid) => {
      const fn = reloadHook.fn;
      if (fn === undefined) return Promise.reject(new Error("reload indisponível nesta build"));
      return fn(chatJid);
    },
  });

  // Entrega de retorno FORA do ciclo prompt→resposta (bug 2026-12-18): o
  // listener de idle precisa estar ativo DESDE O BOOT (antes do startBridge),
  // senão o retorno tardio do subagente em background vai para o vácuo.
  opencode.onIdleReply((sessionID, text) => {
    const chatJid = store.findChatBySessionID(sessionID);
    if (chatJid === undefined) {
      logger.warn(
        { sessionID },
        "retorno idle (background result) sem chat registrado no store — descartado",
      );
      return;
    }
    void adapter
      .sendMessage(chatJid, text)
      .then((result) => {
        // Mesma disciplina do sendTo do bridge: ids retornados → sentIds
        // (anti-eco por id). Texto PURO, sem prefixo (decisão do gestor).
        if (result && typeof result === "object") {
          for (const id of result.ids ?? (result.id !== undefined ? [result.id] : [])) {
            sentIds.record(id);
          }
        }
        logger.info({ sessionID, chatJid, bytes: text.length }, "retorno idle enviado ao chat");
      })
      .catch((err) => {
        logger.warn({ err, sessionID, chatJid }, "falha ao enviar retorno idle ao chat");
      });
  });

  // Mídia (feat/media): WahaClient + MEDIA_TMP_DIR; timeout de download
  // dedicado. Falhas viram mensagens claras no chat (nunca silêncio).
  const media = new MediaService({
    client,
    tmpDir: config.mediaTmpDir,
    maxBytes: config.mediaMaxMb * 1024 * 1024,
    videoFrames: config.mediaVideoFrames,
    // Transcrição de áudio (whisper.cpp): só habilitada com WHISPER_ENABLED=1.
    // bin/model ausentes NÃO desabilitam — o addendum vira fallback explícito
    // ("transcrição falhou") no chat em vez de silêncio.
    whisper: {
      enabled: config.whisper.enabled,
      bin: config.whisper.bin ?? "",
      model: config.whisper.model ?? "",
      timeoutMs: config.whisper.timeoutMs,
      language: config.whisper.language,
    },
  });
  // Log de mensagens (rag-historico, W5/W6): SQLite sempre; push ao history
  // só com HISTORY_URL configurado (vazio = desativado, default seguro).
  const historyPusher = new HistoryPusher({ url: config.historyUrl, logger });
  // Masking categorizado antes de gravar/push. Paridade de config com o
  // opencode-history: HISTORY_MASK_PATTERNS (mesma env var) aponta para um
  // arquivo JSON que substitui os padrões embutidos.
  const resolved = loadPatterns(process.env.HISTORY_MASK_PATTERNS ?? "patterns.json");
  if (resolved.warning !== undefined) logger.warn(resolved.warning);
  const messageLog = new MessageLogger(store, historyPusher, logger, resolved.patterns);
  if (config.historyUrl === "") {
    logger.info("history push desativado (HISTORY_URL vazio) — log só no SQLite");
  }
  const bridge = startBridge({ config, store, adapter, opencode, permissions, commands, sentIds, media, messageLog, logger });
  reloadHook.fn = bridge.reloadSession;
  logger.info("bridge iniciado");
  return {
    stop: async () => {
      await bridge.stop();
      await historyPusher.stop(); // flush best-effort do que ficou na fila
      store.close();
    },
  };
}

// Execução direta (npm run dev): só roda quando este módulo é o entrypoint.
const isMain = process.argv[1]?.replace(/\.ts$/, "").endsWith("index");
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
