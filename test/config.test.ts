import { describe, expect, it } from "vitest";

import { ConfigError, loadConfig } from "../src/config.js";

const VALID_ENV = {
  WAHA_API_KEY: "secret-key",
  GROUP_JID: "120363000000000000@g.us",
  OWNER_JIDS: "5599999999999@s.whatsapp.net,1234567890@lid",
  PERMISSION_MODE: "ask",
};

describe("loadConfig", () => {
  it("aceita env válida e aplica defaults", () => {
    const cfg = loadConfig({ ...VALID_ENV });
    expect(cfg.wahaUrl).toBe("http://127.0.0.1:3000");
    expect(cfg.wahaSession).toBe("bridge");
    expect(cfg.botName).toBe("OpenCode");
    expect(cfg.wahaWebhookPort).toBe(8932);
    expect(cfg.permissionMode).toBe("ask");
    expect(cfg.permissionTimeoutMs).toBe(60_000);
    expect(cfg.rateLimitPerMin).toBe(10);
    expect(cfg.logLevel).toBe("info");
    expect(cfg.dbPath).toContain("bridge.sqlite3");
    expect(cfg.ownerJids).toHaveLength(2);
  });

  it("rejeita WAHA_API_KEY vazia/ausente com nome da variável", () => {
    expect(() => loadConfig({ ...VALID_ENV, WAHA_API_KEY: "" })).toThrow(/WAHA_API_KEY/);
    const { WAHA_API_KEY: _omitted, ...rest } = VALID_ENV;
    expect(() => loadConfig(rest)).toThrow(/WAHA_API_KEY/);
  });

  it("rejeita GROUP_JID placeholder sem GROUP_NAME", () => {
    expect(() =>
      loadConfig({ ...VALID_ENV, GROUP_JID: "REPLACE_WITH_GROUP_JID@g.us", GROUP_NAME: "" }),
    ).toThrow(/GROUP_JID/);
  });

  it("aceita GROUP_JID vazio quando GROUP_NAME está setado (resolução no boot)", () => {
    const cfg = loadConfig({ ...VALID_ENV, GROUP_JID: "" });
    expect(cfg.groupJid).toBe("");
    expect(cfg.groupName).toBe("IA"); // default
    const cfg2 = loadConfig({ ...VALID_ENV, GROUP_JID: "", GROUP_NAME: "MeuGrupo" });
    expect(cfg2.groupName).toBe("MeuGrupo");
    expect(cfg2.groupJid).toBe("");
  });

  it("aceita GROUP_JID placeholder quando GROUP_NAME está setado", () => {
    const cfg = loadConfig({ ...VALID_ENV, GROUP_JID: "REPLACE_WITH_GROUP_JID@g.us" });
    expect(cfg.groupName).toBe("IA");
  });

  it("rejeita quando GROUP_JID e GROUP_NAME ambos vazios", () => {
    expect(() => loadConfig({ ...VALID_ENV, GROUP_JID: "", GROUP_NAME: "" })).toThrow(
      /GROUP_JID|GROUP_NAME/,
    );
    const { GROUP_JID: _omitted, ...semJid } = VALID_ENV;
    expect(() => loadConfig({ ...semJid, GROUP_NAME: "" })).toThrow(/GROUP_JID/);
  });

  it("GROUP_JID presente e malformado continua rejeitando mesmo com GROUP_NAME", () => {
    expect(() => loadConfig({ ...VALID_ENV, GROUP_JID: "5511999999999@s.whatsapp.net" })).toThrow(
      /GROUP_JID/,
    );
  });

  it("rejeita modo inválido", () => {
    expect(() => loadConfig({ ...VALID_ENV, PERMISSION_MODE: "yolo" })).toThrow(
      /PERMISSION_MODE/,
    );
  });

  it("aceita os três modos válidos", () => {
    for (const mode of ["ask", "deny-all", "allow"] as const) {
      expect(loadConfig({ ...VALID_ENV, PERMISSION_MODE: mode }).permissionMode).toBe(mode);
    }
  });

  it("exige OWNER_JIDS não vazio apenas no modo ask", () => {
    expect(() => loadConfig({ ...VALID_ENV, OWNER_JIDS: "" })).toThrow(/OWNER_JIDS/);
    expect(() =>
      loadConfig({ ...VALID_ENV, OWNER_JIDS: "", PERMISSION_MODE: "deny-all" }),
    ).not.toThrow();
    expect(() =>
      loadConfig({ ...VALID_ENV, OWNER_JIDS: "", PERMISSION_MODE: "allow" }),
    ).not.toThrow();
  });

  it("BRIDGE_WEBHOOK_TOKEN: default vazio (validação off) e valor setado", () => {
    const cfg = loadConfig({ ...VALID_ENV });
    expect(cfg.bridgeWebhookToken).toBe("");
    const cfg2 = loadConfig({ ...VALID_ENV, BRIDGE_WEBHOOK_TOKEN: " segredo " });
    expect(cfg2.bridgeWebhookToken).toBe("segredo");
  });

  it("erro é ConfigError (falha clara no startup)", () => {
    try {
      loadConfig({ ...VALID_ENV, GROUP_JID: "abc" });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
    }
  });
});
