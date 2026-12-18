// Persistência SQLite (better-sqlite3): regras SEMPRE + sessão↔chat.
// Adaptado do owpenbot (MIT) para os contratos do v2.
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import type { AlwaysRule } from "./types.js";

export type ChatKind = "chat" | "group";

export type ChatEntry = {
  chatJid: string;
  kind: ChatKind;
  name?: string;
};

type SessionRow = {
  chat_jid: string;
  session_id: string;
  updated_at: number;
};

export type ChatSession = {
  chatJid: string;
  sessionId: string;
  updatedAt: number;
};

/**
 * Glob simples dos contratos: "*" = curinga (no fim ou no meio);
 * pattern "*" (só curinga) casa tudo da tool; sem "*" casa exato.
 * "git status*" casa "git status" e "git status -s", não "git commit".
 */
export function globMatches(pattern: string, text: string): boolean {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(text);
}

export class BridgeStore {
  private db: Database.Database;

  constructor(dbPath: string, opts: { seedOwners?: string[] } = {}) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS always_rules (
        tool TEXT NOT NULL,
        pattern TEXT NOT NULL,
        PRIMARY KEY (tool, pattern)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        chat_jid TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owners (
        jid TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS chats (
        chat_jid TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT
      );
    `);
    // Seed (ciclo 2): banco novo (owners vazia) herda OWNER_JIDS da env.
    // Backward compat: option opcional; banco existente nunca é re-semeado.
    const seed = opts.seedOwners ?? [];
    if (seed.length > 0 && this.countOwners() === 0) {
      for (const jid of seed) this.addOwner(jid);
    }
  }

  private countOwners(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM owners").get() as { n: number };
    return row.n;
  }

  // ---- owners (ciclo 2: multi-dono) ----

  listOwners(): string[] {
    const rows = this.db.prepare("SELECT jid FROM owners ORDER BY rowid").all() as Array<{ jid: string }>;
    return rows.map((r) => r.jid);
  }

  /** Idempotente (INSERT OR IGNORE): add duplicado não duplica nem falha. */
  addOwner(jid: string): void {
    this.db.prepare("INSERT OR IGNORE INTO owners (jid) VALUES (?)").run(jid);
  }

  /** true se removeu alguém (0 = owner não existia). */
  removeOwner(jid: string): boolean {
    return this.db.prepare("DELETE FROM owners WHERE jid = ?").run(jid).changes > 0;
  }

  // ---- chats registrados (ciclo 2: multi-chat) ----

  private rowToChatEntry(row: { chat_jid: string; kind: string; name: string | null }): ChatEntry {
    return row.name === null
      ? { chatJid: row.chat_jid, kind: row.kind as ChatKind }
      : { chatJid: row.chat_jid, kind: row.kind as ChatKind, name: row.name };
  }

  listChats(): ChatEntry[] {
    const rows = this.db
      .prepare("SELECT chat_jid, kind, name FROM chats ORDER BY rowid")
      .all() as Array<{ chat_jid: string; kind: string; name: string | null }>;
    return rows.map((r) => this.rowToChatEntry(r));
  }

  /** Idempotente: re-add atualiza name/kind (upsert). */
  addChat(chatJid: string, name?: string): void {
    this.upsertChat(chatJid, "chat", name);
  }

  addGroup(chatJid: string, name: string): void {
    this.upsertChat(chatJid, "group", name);
  }

  private upsertChat(chatJid: string, kind: ChatKind, name: string | undefined): void {
    this.db
      .prepare(
        `INSERT INTO chats (chat_jid, kind, name) VALUES (?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET kind = excluded.kind, name = excluded.name`,
      )
      .run(chatJid, kind, name ?? null);
  }

  /** true se removeu alguém (0 = chat não estava registrado). */
  removeChat(chatJid: string): boolean {
    return this.db.prepare("DELETE FROM chats WHERE chat_jid = ?").run(chatJid).changes > 0;
  }

  /** Todas as sessões registradas (para /status do ciclo 2). */
  listSessions(): ChatSession[] {
    const rows = this.db
      .prepare("SELECT chat_jid, session_id, updated_at FROM sessions ORDER BY rowid")
      .all() as SessionRow[];
    return rows.map((r) => ({ chatJid: r.chat_jid, sessionId: r.session_id, updatedAt: r.updated_at }));
  }

  /** Regras SEMPRE mais recentes (ordem de inserção, p/ /revoke sem padrão). */
  listRecentAlwaysRules(limit: number = 10): AlwaysRule[] {
    const rows = this.db
      .prepare("SELECT tool, pattern FROM always_rules ORDER BY rowid DESC LIMIT ?")
      .all(limit) as Array<{ tool: string; pattern: string }>;
    return rows.map((r) => ({ tool: r.tool, pattern: r.pattern }));
  }

  close(): void {
    this.db.close();
  }

  // ---- sessões (sessionID ↔ chatJid) ----

  upsertSession(chatJid: string, sessionId: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (chat_jid, session_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )
      .run(chatJid, sessionId, now);
  }

  getSession(chatJid: string): ChatSession | null {
    const row = this.db
      .prepare("SELECT chat_jid, session_id, updated_at FROM sessions WHERE chat_jid = ?")
      .get(chatJid) as SessionRow | undefined;
    return row ? { chatJid: row.chat_jid, sessionId: row.session_id, updatedAt: row.updated_at } : null;
  }

  /**
   * Reverse lookup sessionID → chatJid: entrega de retorno FORA do ciclo
   * prompt→resposta (background result de subagente — bug 2026-12-18).
   * Última row em caso de múltiplas (ORDER BY rowid DESC LIMIT 1).
   */
  findChatBySessionID(sessionID: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT chat_jid FROM sessions WHERE session_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionID) as { chat_jid: string } | undefined;
    return row?.chat_jid;
  }

  // alias de leitura por chat (mesma chave primária)
  byChatJid(chatJid: string): ChatSession | null {
    return this.getSession(chatJid);
  }

  /** true se removeu (0 = não havia sessão para o chat). Usado pelo /reload. */
  deleteSession(chatJid: string): boolean {
    return this.db.prepare("DELETE FROM sessions WHERE chat_jid = ?").run(chatJid).changes > 0;
  }

  // ---- regras SEMPRE ----

  addAlwaysRule(tool: string, pattern: string): void {
    this.db
      .prepare(
        `INSERT INTO always_rules (tool, pattern) VALUES (?, ?)
         ON CONFLICT(tool, pattern) DO NOTHING`,
      )
      .run(tool, pattern);
  }

  listAlwaysRules(tool?: string, pattern?: string): AlwaysRule[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (tool !== undefined) {
      clauses.push("tool = ?");
      params.push(tool);
    }
    if (pattern !== undefined) {
      clauses.push("pattern = ?");
      params.push(pattern);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT tool, pattern FROM always_rules${where} ORDER BY tool, pattern`)
      .all(...params) as Array<{ tool: string; pattern: string }>;
    return rows.map((r) => ({ tool: r.tool, pattern: r.pattern }));
  }

  removeAlwaysRule(tool?: string, pattern?: string): number {
    if (tool === undefined && pattern === undefined) {
      return this.db.prepare("DELETE FROM always_rules").run().changes;
    }
    const clauses: string[] = [];
    const params: string[] = [];
    if (tool !== undefined) {
      clauses.push("tool = ?");
      params.push(tool);
    }
    if (pattern !== undefined) {
      clauses.push("pattern = ?");
      params.push(pattern);
    }
    return this.db.prepare(`DELETE FROM always_rules WHERE ${clauses.join(" AND ")}`).run(...params)
      .changes;
  }

  /** Primeira regra SEMPRE da tool cujo pattern casa o texto (ou undefined). */
  findAlwaysRule(tool: string, text: string): AlwaysRule | undefined {
    const rows = this.db
      .prepare("SELECT tool, pattern FROM always_rules WHERE tool = ?")
      .all(tool) as Array<{ tool: string; pattern: string }>;
    return rows.map((r) => ({ tool: r.tool, pattern: r.pattern })).find((rule) =>
      globMatches(rule.pattern, text),
    );
  }
}
