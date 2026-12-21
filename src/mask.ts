/**
 * Mascaramento categorizado de texto sensível no wa-bridge.
 *
 * PORTA da implementação canônica do projeto opencode-history
 * (~/Code/opencode-history/src/mask.ts — DEFAULT_PATTERNS + compilePatterns,
 * incl. conversão de flags inline PCRE (?i)/(?im) → flags de RegExp JS).
 * Sem dependência entre repos: cópia adaptada. A LISTA de padrões é mantida
 * IDÊNTICA à do history para os dois bancos (messages do bridge e índice do
 * history) ficarem consistentes — qualquer mudança deve ser espelhada.
 *
 * Aplicar ANTES de gravar na tabela `messages` e ANTES do push ao history.
 * NUNCA aplicar no texto que vai ao PROMPT do opencode (resposta ao usuário
 * precisa do texto cru).
 *
 * Paridade de config: HISTORY_MASK_PATTERNS (arquivo JSON, mesmo env var do
 * history) estende/substitui os padrões embutidos. Default embutido é obrigatório.
 */
import { existsSync, readFileSync } from "node:fs";

export type MaskPattern = { category: string; pattern: string; flags?: string };
export type CompiledPattern = { category: string; regex: RegExp };

export const DEFAULT_PATTERNS: MaskPattern[] = [
  // Chaves de API conhecidas
  { category: "chave_api", pattern: "\\bsk-[A-Za-z0-9_-]{10,}\\b" },
  { category: "chave_api", pattern: "\\bghp_[A-Za-z0-9]{20,}\\b" },
  { category: "chave_api", pattern: "\\bgho_[A-Za-z0-9]{20,}\\b" },
  { category: "chave_api", pattern: "\\bgithub_pat_[A-Za-z0-9_]{20,}\\b" },
  { category: "chave_api", pattern: "\\bAKIA[0-9A-Z]{12,}\\b" },
  { category: "chave_api", pattern: "\\bxox[abprs]-[A-Za-z0-9-]{10,}\\b" },
  { category: "chave_api", pattern: "\\bAIza[0-9A-Za-z_-]{30,}\\b" },
  { category: "chave_api", pattern: "\\bgsk_[A-Za-z0-9]{20,}\\b" },
  { category: "chave_api", pattern: "\\beyJvaXciOi(?:[A-Za-z0-9_-]{20,})\\b" },
  // Tokens genéricos: Bearer, JWT, headers de autorização
  { category: "token", pattern: "\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}" },
  { category: "token", pattern: "\\beyJ[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{5,}\\b" },
  { category: "token", pattern: "(?i)\\b(authorization|x-api-key|api[_-]?key|access[_-]?token)\\b\\s*[:=]\\s*\\S{8,}" },
  { category: "token", pattern: "(?i)\\b(token|sess[aã]o|session[_-]?id[_-]?secret)\\b\\s*[:=]\\s*\\S{16,}" },
  // Senhas
  { category: "senha", pattern: "(?i)\\b(senha|password|passwd|pwd|pass)\\b\\s*[:=]\\s*\\S+" },
  // Dados sensíveis de pessoa
  { category: "sensivel", pattern: "\\b\\d{3}\\.?\\d{3}\\.?\\d{3}-?\\d{2}\\b" }, // CPF
  { category: "sensivel", pattern: "(?i)\\bRG\\s*[:=]?\\s*[0-9Xx.\\-]{7,14}\\b" },
  { category: "sensivel", pattern: "(?i)\\bCNH\\s*[:=]?\\s*\\d{9,11}\\b" },
  { category: "sensivel", pattern: "\\b(?:\\d[ -]*?){13,19}\\b" }, // cartão (13-19 dígitos, com Luhn aplicado fora)
  { category: "sensivel", pattern: "(?im)^\\s*(?:Rua|Avenida|Av\\.?|Travessa|Tv\\.?|Alameda|Al\\.?|Pra\\u00e7a|R\\.?)\\s+\\S[^\\n]{5,120}\\b\\d{1,5}\\b[^\\n]*$" },
];

export function compilePatterns(patterns: MaskPattern[]): CompiledPattern[] {
  return patterns.map((p) => {
    let flags = p.flags ?? "gu";
    // (?i)/(?im) inline flags são PCRE e NÃO existem em RegExp JS (SyntaxError
    // em runtime). Converte para o flag equivalente e remove o prefixo.
    let pattern = p.pattern;
    while (true) {
      const m = /^\(\?([a-z]+)\)/.exec(pattern);
      if (m === null) break;
      for (const f of m[1]!) {
        if (!flags.includes(f)) flags += f;
      }
      pattern = pattern.slice(m[0].length);
    }
    if (!flags.includes("g")) flags += "g";
    if (!flags.includes("u")) flags += "u";
    return { category: p.category, regex: new RegExp(pattern, flags) };
  });
}

/**
 * Carrega arquivo de patterns extras (JSON: array de { category, pattern, flags? }).
 * Se existir e for válido, SUBSTITUI os padrões embutidos (controle total ao
 * operador). Caminho ausente/inválido → padrão embutido + aviso.
 */
export function loadPatterns(path: string): { patterns: CompiledPattern[]; warning?: string } {
  if (!existsSync(path)) return { patterns: compilePatterns(DEFAULT_PATTERNS) };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("patterns.json deve ser um array");
    return { patterns: compilePatterns(parsed as MaskPattern[]) };
  } catch (err) {
    return {
      patterns: compilePatterns(DEFAULT_PATTERNS),
      warning: `arquivo de patterns inválido (${(err as Error).message}); usando padrões embutidos`,
    };
  }
}

/**
 * Aceita MaskPattern[] (crus) OU CompiledPattern[] — único ponto de conversão.
 * Lição DevMemory (padroes-cru-compilado-fronteira-ingestao): padrão cru
 * chegando a maskText vira regex undefined e replace no-op silencioso.
 */
export function toCompiled(patterns: MaskPattern[] | CompiledPattern[]): CompiledPattern[] {
  const first = patterns[0];
  if (first && "regex" in first) return patterns as CompiledPattern[];
  return compilePatterns(patterns as MaskPattern[]);
}

export function maskText(text: string, patterns: CompiledPattern[]): string {
  let out = text;
  for (const { regex, category } of patterns) {
    out = out.replace(regex, `[REDACTED:${category}]`);
  }
  return out;
}
