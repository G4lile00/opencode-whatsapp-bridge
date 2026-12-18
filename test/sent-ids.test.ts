import { describe, expect, it, vi, afterEach } from "vitest";

import { isSelfChat, normalizeUserPart } from "../src/config.js";
import { classifyFromMe, SentIds } from "../src/sent-ids.js";

const BOT = "5511000000000";

function classify(over: Partial<Parameters<typeof classifyFromMe>[0]> = {}) {
  return classifyFromMe({
    fromMe: true,
    chatJid: "5511000000000@s.whatsapp.net",
    id: "MSG-1",
    botJid: BOT,
    sentIds: new SentIds(),
    ...over,
  });
}

describe("isSelfChat / normalizeUserPart", () => {
  it("compara por user part: cobre @s.whatsapp.net e @lid", () => {
    expect(isSelfChat("5511000000000@s.whatsapp.net", "5511000000000")).toBe(true);
    expect(isSelfChat("5511000000000@lid", BOT)).toBe(true);
    expect(isSelfChat(BOT, "5511000000000@s.whatsapp.net")).toBe(true);
    expect(isSelfChat("5511999999999@s.whatsapp.net", BOT)).toBe(false);
    expect(isSelfChat("5511999999999@lid", BOT)).toBe(false);
    // botJid vazio (monousuário legado) = nunca self-chat
    expect(isSelfChat(BOT, "")).toBe(false);
  });

  it("normalizeUserPart: número puro, @s.whatsapp.net e @lid", () => {
    expect(normalizeUserPart("5511")).toBe("5511");
    expect(normalizeUserPart("5511@s.whatsapp.net")).toBe("5511");
    expect(normalizeUserPart("5511@lid")).toBe("5511");
    expect(normalizeUserPart("")).toBe("");
  });
});

describe("SentIds", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("record → isEcho true; id desconhecido → false; vazio nunca é eco", () => {
    const sent = new SentIds();
    sent.record("MSG-1");
    expect(sent.isEcho("MSG-1")).toBe(true);
    expect(sent.isEcho("MSG-2")).toBe(false);
    expect(sent.isEcho("")).toBe(false);
    sent.record(""); // ignorado
  });

  it("TTL de 10min: vira eco-velho (false) e purge não cresce", () => {
    vi.useFakeTimers();
    const sent = new SentIds();
    vi.setSystemTime(0);
    sent.record("MSG-1");
    vi.setSystemTime(9 * 60 * 1000);
    expect(sent.isEcho("MSG-1")).toBe(true);
    vi.setSystemTime(11 * 60 * 1000);
    expect(sent.isEcho("MSG-1")).toBe(false);
  });
});

describe("classifyFromMe", () => {
  it("eco: id ∈ sentIds (mesmo em self-chat)", () => {
    const sent = new SentIds();
    sent.record("RESPOSTA-1");
    expect(classify({ id: "RESPOSTA-1", sentIds: sent })).toBe("echo");
    // eco tem prioridade sobre self-chat
    expect(classify({ id: "RESPOSTA-1", sentIds: sent, botJid: "" })).toBe("echo");
  });

  it("self-chat-owner: !eco && chatJid é self-chat do bot (inclui @lid)", () => {
    expect(classify({ id: "DONO-1", sentIds: new SentIds() })).toBe("self-chat-owner");
    expect(classify({ id: "DONO-1", chatJid: "5511000000000@lid" })).toBe("self-chat-owner");
  });

  it("from-me-other: fromMe fora do self-chat e fora do cache (grupo)", () => {
    expect(
      classify({ chatJid: "1203630@g.us", id: "DONO-GRUPO", sentIds: new SentIds() }),
    ).toBe("from-me-other");
    // !fromMe por convenção cai fora das classes "de mim"
    expect(classify({ fromMe: false, chatJid: "1203630@g.us" })).toBe("from-me-other");
  });
});
