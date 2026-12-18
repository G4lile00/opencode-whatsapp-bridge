import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BridgeStore, globMatches } from "../src/store.js";

describe("globMatches", () => {
  it('"git status*" casa "git status" e "git status -s", não "git commit"', () => {
    expect(globMatches("git status*", "git status")).toBe(true);
    expect(globMatches("git status*", "git status -s")).toBe(true);
    expect(globMatches("git status*", "git commit")).toBe(false);
  });

  it("* sozinho casa tudo; sem * é exato; * no meio também funciona", () => {
    expect(globMatches("*", "qualquer coisa")).toBe(true);
    expect(globMatches("npm install", "npm install")).toBe(true);
    expect(globMatches("npm install", "npm uninstall")).toBe(false);
    expect(globMatches("npm *", "npm install")).toBe(true);
    expect(globMatches("rm -rf *", "rm -rf /tmp/x")).toBe(true);
    expect(globMatches("rm -rf *", "rm -rf")).toBe(false);
  });
});

describe("BridgeStore", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("cria schema de forma idempotente (reabrir não quebra)", () => {
    store.addAlwaysRule("bash", "git *");
    const reopened = new BridgeStore(path.join(dir, "bridge.sqlite3"));
    expect(reopened.listAlwaysRules()).toEqual([{ tool: "bash", pattern: "git *" }]);
    reopened.close();
  });

  it("findChatBySessionID: reverse lookup sessionID → chatJid (background result)", () => {
    store.upsertSession("jid@g.us", "ses_1");
    expect(store.findChatBySessionID("ses_1")).toBe("jid@g.us");
    expect(store.findChatBySessionID("ses_desconhecida")).toBeUndefined();
  });

  it("findChatBySessionID: múltiplas rows com a mesma sessionID → última row", () => {
    store.upsertSession("jid_antigo@g.us", "ses_x");
    store.upsertSession("jid_novo@g.us", "ses_x");
    expect(store.findChatBySessionID("ses_x")).toBe("jid_novo@g.us");
  });

  it("regras SEMPRE: add/list/remove por tool e pattern", () => {
    store.addAlwaysRule("bash", "git *");
    store.addAlwaysRule("bash", "npm test");
    store.addAlwaysRule("fs", "*");
    expect(store.listAlwaysRules()).toHaveLength(3);
    expect(store.listAlwaysRules("bash")).toEqual([
      { tool: "bash", pattern: "git *" },
      { tool: "bash", pattern: "npm test" },
    ]);
    expect(store.removeAlwaysRule("bash", "npm test")).toBe(1);
    expect(store.listAlwaysRules("bash")).toEqual([{ tool: "bash", pattern: "git *" }]);
    expect(store.removeAlwaysRule("fs")).toBe(1);
    expect(store.listAlwaysRules()).toHaveLength(1);
    // re-add é idempotente
    store.addAlwaysRule("bash", "git *");
    expect(store.listAlwaysRules()).toHaveLength(1);
  });

  it("findAlwaysRule: hit e miss", () => {
    store.addAlwaysRule("bash", "git status*");
    expect(store.findAlwaysRule("bash", "git status")).toEqual({
      tool: "bash",
      pattern: "git status*",
    });
    expect(store.findAlwaysRule("bash", "git status -s")).toEqual({
      tool: "bash",
      pattern: "git status*",
    });
    expect(store.findAlwaysRule("bash", "git commit")).toBeUndefined();
    expect(store.findAlwaysRule("fs", "git status")).toBeUndefined(); // outra tool
    store.addAlwaysRule("fs", "*");
    expect(store.findAlwaysRule("fs", "ls -la")).toEqual({ tool: "fs", pattern: "*" });
  });

  it("sessões: upsert insere e atualiza (get/byChatJid)", () => {
    expect(store.getSession("120363@g.us")).toBeNull();
    store.upsertSession("120363@g.us", "ses_1");
    expect(store.byChatJid("120363@g.us")).toMatchObject({
      chatJid: "120363@g.us",
      sessionId: "ses_1",
    });
    store.upsertSession("120363@g.us", "ses_2");
    const row = store.getSession("120363@g.us");
    expect(row?.sessionId).toBe("ses_2");
    expect(row?.updatedAt).toBeGreaterThan(0);
    expect(store.getSession("outro@g.us")).toBeNull();
  });
});

// ---- ciclo 2: owners e chats ----
describe("BridgeStore owners/chats (ciclo 2)", () => {
  let dir: string;
  let store: BridgeStore;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "wa-bridge-c2-"));
    store = new BridgeStore(path.join(dir, "bridge.sqlite3"));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("owners: add/list/remove e add duplicado idempotente", () => {
    store.addOwner("5599999999999@s.whatsapp.net");
    store.addOwner("5599999999999@s.whatsapp.net"); // duplicado — não duplica
    store.addOwner("123456789@lid");
    expect(store.listOwners()).toEqual(["5599999999999@s.whatsapp.net", "123456789@lid"]);
    expect(store.removeOwner("123456789@lid")).toBe(true);
    expect(store.removeOwner("123456789@lid")).toBe(false); // já não existe
    expect(store.listOwners()).toEqual(["5599999999999@s.whatsapp.net"]);
  });

  it("seed: owners vazia popula do seedOwners; banco existente não re-semeia", () => {
    const seeded = new BridgeStore(path.join(dir, "seed.sqlite3"), {
      seedOwners: ["5511999999999@s.whatsapp.net"],
    });
    expect(seeded.listOwners()).toEqual(["5511999999999@s.whatsapp.net"]);
    seeded.addOwner("novo@lid");
    seeded.close();
    // reabrir com o mesmo seed NÃO duplica nem sobrescreve adds posteriores
    const reopened = new BridgeStore(path.join(dir, "seed.sqlite3"), {
      seedOwners: ["5511999999999@s.whatsapp.net", "outro@s.whatsapp.net"],
    });
    expect(reopened.listOwners()).toEqual(["5511999999999@s.whatsapp.net", "novo@lid"]);
    reopened.close();
  });

  it("chats: addChat/addGroup/listChats/removeChat com kind e name", () => {
    store.addChat("5511888888888@s.whatsapp.net", "Contato Teste");
    store.addGroup("120363@g.us", "IA");
    expect(store.listChats()).toEqual([
      { chatJid: "5511888888888@s.whatsapp.net", kind: "chat", name: "Contato Teste" },
      { chatJid: "120363@g.us", kind: "group", name: "IA" },
    ]);
    // sem nome é aceito (chat)
    store.addChat("5511777@s.whatsapp.net");
    expect(store.listChats()[2]).toEqual({ chatJid: "5511777@s.whatsapp.net", kind: "chat" });
    // re-add é idempotente (upsert)
    store.addChat("5511888888888@s.whatsapp.net", "Contato Teste 2");
    expect(store.listChats()).toHaveLength(3);
    expect(store.removeChat("5511777@s.whatsapp.net")).toBe(true);
    expect(store.removeChat("5511777@s.whatsapp.net")).toBe(false);
    expect(store.listChats()).toHaveLength(2);
  });

  it("listSessions e listRecentAlwaysRules (mais recentes primeiro)", () => {
    store.upsertSession("c1@g.us", "ses-1");
    store.upsertSession("c2@s.whatsapp.net", "ses-2");
    expect(store.listSessions().map((s) => s.sessionId)).toEqual(["ses-1", "ses-2"]);
    store.addAlwaysRule("bash", "git *");
    store.addAlwaysRule("bash", "npm test");
    store.addAlwaysRule("fs", "*");
    expect(store.listRecentAlwaysRules(2)).toEqual([
      { tool: "fs", pattern: "*" },
      { tool: "bash", pattern: "npm test" },
    ]);
    expect(store.listRecentAlwaysRules()).toHaveLength(3);
  });
});

describe("BridgeStore deleteSession (/reload)", () => {
  it("remove sessão existente → true; inexistente → false; getSession null após delete", () => {
    const store = new BridgeStore(path.join(mkdtempSync(path.join(tmpdir(), "wa-store-del-")), "bridge.sqlite3"));
    try {
      store.upsertSession("c-del@s.whatsapp.net", "ses-del");
      expect(store.getSession("c-del@s.whatsapp.net")?.sessionId).toBe("ses-del");
      expect(store.deleteSession("c-del@s.whatsapp.net")).toBe(true);
      expect(store.getSession("c-del@s.whatsapp.net")).toBeNull();
      // idempotente: segunda remoção não encontra nada
      expect(store.deleteSession("c-del@s.whatsapp.net")).toBe(false);
    } finally {
      store.close();
    }
  });
});
