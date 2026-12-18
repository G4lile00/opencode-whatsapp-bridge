// Testes do parsing de decisões (fix pós-E2E 2026-12-18: "yes" não casava
// com SIM/NÃO/NAO e virava prompt ao OpenCode).
import { describe, expect, it } from "vitest";

import { normalizeDecisionText, parseDecision } from "../src/decisions.js";

describe("parseDecision", () => {
  it("vocabulário completo: sim/yes/y/s → once", () => {
    for (const t of ["sim", "SIM", "Sim!", "  sim  ", "sim.", "yes", "YES.", "Yes?", "y", "Y", "s", "S"]) {
      expect(parseDecision(t), t).toBe("once");
    }
  });

  it("sempre → always (com acento não existe, mas case/pontuação sim)", () => {
    for (const t of ["sempre", "SEMPRE", "Sempre!", " sempre "]) {
      expect(parseDecision(t), t).toBe("always");
    }
  });

  it("não/nao/no/n → reject (não remove acento antes de casar: ambos viram 'nao')", () => {
    for (const t of ["não", "NAO", "NÃO", "nao", "no", "No.", "n", "N", " não! "]) {
      expect(parseDecision(t), t).toBe("reject");
    }
  });

  it("não-decisões → null", () => {
    for (const t of ["", "   ", "blz", "bom dia", "simule isso", "não sei", "agora sim faz", "/status", "!!", "?"]) {
      expect(parseDecision(t), t).toBeNull();
    }
  });

  it("normalizeDecisionText: trim, pontuação final, case, acento", () => {
    expect(normalizeDecisionText("  NÃO!! ")).toBe("nao");
    expect(normalizeDecisionText("Yes.")).toBe("yes");
    expect(normalizeDecisionText("sim!")).toBe("sim");
    // pontuação no MEIO não é stripada (não é decisão de qualquer forma)
    expect(normalizeDecisionText("a.b")).toBe("a.b");
  });
});
