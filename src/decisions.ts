// Parsing de decisões de permissão (fix pós-E2E 2026-12-18).
//
// Caso real: dono digitou "yes" → não casava com SIM/NÃO/NAO → virou prompt
// ao OpenCode. Este módulo é a fonte única de parsing usada por
// permissions.ts (onOwnerMessage) e bridge.ts (roteamento de decisões) —
// extraído para cá para evitar import circular (permissions importa tipos
// de bridge).
//
// Regras: trim, strip de pontuação final, lowercase, remoção de acentos
// (ambos os lados: "não" e "nao" caem no mesmo branch "nao").

/** Decisões aceitas pelo ciclo de permissão (contrato 2.4.4). */
export type Decision = "once" | "always" | "reject";

/** Mapa de vocabulário aceito (já normalizado, sem acento). */
const DECISION_WORDS: Record<string, Decision> = {
  sim: "once",
  yes: "once",
  y: "once",
  s: "once",
  sempre: "always",
  nao: "reject",
  no: "reject",
  n: "reject",
};

/** Remove acentos: "não" → "nao" (NFD + strip de \p{Diacritic}). */
function stripAccents(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "");
}

/**
 * Normaliza texto de decisão: trim, strip de pontuação final ("sim!" →
 * "sim"), lowercase e remoção de acentos.
 */
export function normalizeDecisionText(text: string): string {
  return stripAccents(text.trim().toLowerCase()).replace(/[!.,;:?]+$/, "");
}

/**
 * Parseia uma mensagem do dono como decisão de permissão.
 * Retorna null quando o texto não é decisão (vai como prompt normal).
 *
 * Aceita: sim/yes/y/s → once · sempre → always · não/nao/no/n → reject,
 * case-insensitive, com/sem acento, com pontuação final ("sim!", "yes.").
 */
export function parseDecision(text: string): Decision | null {
  const normalized = normalizeDecisionText(text);
  if (normalized === "") return null;
  return DECISION_WORDS[normalized] ?? null;
}
