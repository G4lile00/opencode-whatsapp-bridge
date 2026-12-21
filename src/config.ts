// Config via env (docs/architecture.md, seção "Env / config").
// Decisão declarada: SEM dotenv como dependência — lê process.env direto
// (o serviço systemd user define as vars; se o projeto quiser .env depois,
// o gestor decide adicionar dotenv como dep explícita).
import os from "node:os";
import path from "node:path";

import type { PermissionMode } from "./types.js";

export type Config = {
  wahaUrl: string;
  wahaApiKey: string;
  wahaSession: string;
  wahaWebhookPort: number;
  /**
   * JID do bot (env BOT_JID; número puro ou jid — normalizado para a user
   * part). Obrigatório na prática para o multi-chat do ciclo 2: é o que
   * distingue self-chat do dono de eco da própria sessão (classifyFromMe).
   * Vazio = bridge monousuário legado (anti-eco por fromMe puro).
   */
  botJid: string;
  /** JID do grupo alvo; pode ficar vazio quando a resolução é por nome no boot. */
  groupJid: string;
  /** Nome do grupo alvo usado no boot para resolver o JID via WAHA (default "IA"). */
  groupName: string;
  ownerJids: string[];
  opencodeUrl: string;
  opencodeDirectory?: string;
  opencodeUsername?: string;
  opencodePassword?: string;
  permissionMode: PermissionMode;
  permissionTimeoutMs: number;
  /** Porta da página de login QR live (env QR_LIVE_PORT; default 8933). Bind sempre 127.0.0.1. */
  qrLivePort: number;
  /**
   * Token do webhook do bridge (env BRIDGE_WEBHOOK_TOKEN). Opcional POR
   * DESIGN: vazio (default) = webhook NÃO valida token (MVP); com valor,
   * exige header X-Bridge-Token igual (403 se divergir — o WAHA retenta).
   * Configure junto com WHATSAPP_HOOK_CUSTOM_HEADERS no WAHA.
   */
  bridgeWebhookToken: string;
  dbPath: string;
  rateLimitPerMin: number;
  logLevel: string;
  /** Nome do bot exibido nas mensagens (env BOT_NAME; default "OpenCode"). */
  botName: string;
  /** Limite de tamanho de mídia em MB (env MEDIA_MAX_MB; default 20). */
  mediaMaxMb: number;
  /** Diretório de tmp de mídia (env MEDIA_TMP_DIR; default <dir do DB_PATH>/tmp). */
  mediaTmpDir: string;
  /** Timeout do prompt quando há mídia em ms (env PROMPT_MEDIA_TIMEOUT_MS; default 240000). */
  promptMediaTimeoutMs: number;
  /** Keyframes por vídeo (env MEDIA_VIDEO_FRAMES; default 3). */
  mediaVideoFrames: number;
  /**
   * Transcrição de áudio local via whisper.cpp (env WHISPER_*). Toggle
   * default OFF: sem binário/modelo configurados o bridge mantém o
   * comportamento atual (addendum pedindo transcrição ao agente).
   */
  whisper: WhisperConfig;
  /**
   * URL base do serviço opencode-history (env HISTORY_URL; ex.:
   * http://127.0.0.1:8787). Vazio/ausente (default) = push de log de
   * mensagens DESATIVADO — o log no SQLite continua sempre.
   */
  historyUrl: string;
};

export type WhisperConfig = {
  /** env WHISPER_ENABLED ("1"/"true" case-insensitive; default false). */
  enabled: boolean;
  /** env WHISPER_BIN — caminho do binário whisper-cli. */
  bin?: string;
  /** env WHISPER_MODEL — caminho do modelo .ggml. */
  model?: string;
  /** Timeout do whisper-cli em ms (env WHISPER_TIMEOUT_MS; default 120000). */
  timeoutMs: number;
  /** Idioma do áudio (env WHISPER_LANGUAGE; default "pt"). */
  language: string;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const PLACEHOLDER_GROUP_JID = "REPLACE_WITH_GROUP_JID@g.us";
const DEFAULT_GROUP_NAME = "IA";

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new ConfigError(`Variável de ambiente obrigatória ausente/vazia: ${name}`);
  }
  return value;
}

function optional(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function intEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConfigError(`Variável ${name} deve ser inteiro positivo (valor: "${raw}")`);
  }
  return parsed;
}

/** Bool tolerante: "1"/"true" (case-insensitive) = true; resto/falta = false. */
function boolEnv(env: Record<string, string | undefined>, name: string, fallback = false): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === "1" || raw === "true";
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

/**
 * Normaliza número puro ou jid para a user part ("5511@s.whatsapp.net" e
 * "5511" → "5511"). Cobre @s.whatsapp.net e @lid — a comparação de
 * self-chat é por user part, não por domínio (playbook redechat: LID≠JID).
 */
export function normalizeUserPart(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  return value.split("@")[0] ?? value;
}

/**
 * Self-chat ("message yourself"): user parts iguais. Cobre o dono falando
 * com o bot no próprio chat (@s.whatsapp.net) e variantes @lid.
 */
export function isSelfChat(chatJid: string, botJid: string): boolean {
  const bot = normalizeUserPart(botJid);
  if (!bot) return false;
  return normalizeUserPart(chatJid) === bot;
}

function parseList(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Validação condicional do GROUP_JID (contrato "Atualização 18/12"):
 * vazio/placeholder é aceito quando GROUP_NAME está presente — quem valida
 * a resolução nome→JID é o resolvedor/boot (resolveGroupJid, waha-client).
 * Ambos vazios → rejeita. JID presente e malformado → rejeita sempre.
 */
function validateGroupJid(value: string, groupName: string): string {
  const isEmptyOrPlaceholder =
    value === "" || value === PLACEHOLDER_GROUP_JID || /REPLACE_WITH/i.test(value);
  if (isEmptyOrPlaceholder) {
    if (!groupName) {
      throw new ConfigError(
        `GROUP_JID vazio/placeholder e GROUP_NAME vazio — configure GROUP_JID (JID real do grupo, termina em @g.us) ou GROUP_NAME (default "IA") para resolução no boot`,
      );
    }
    return value; // boot resolve nome → JID
  }
  if (!value.endsWith("@g.us")) {
    throw new ConfigError(`GROUP_JID deve terminar em @g.us (valor: "${value}")`);
  }
  return value;
}

function parsePermissionMode(raw: string): PermissionMode {
  if (raw === "ask" || raw === "deny-all" || raw === "allow") return raw;
  throw new ConfigError(
    `PERMISSION_MODE inválida: "${raw}" — valores aceitos: ask | deny-all | allow`,
  );
}

/**
 * Carrega e valida a configuração. `env` injetável para testes;
 * default = process.env. Lança ConfigError com o NOME da variável
 * em qualquer problema — falha no startup, não em runtime.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const wahaApiKey = required(env, "WAHA_API_KEY");
  // GROUP_NAME: default "IA"; se presente no env mas vazio, respeita o vazio
  // (permite detectar "ambos vazios" e rejeitar no startup).
  const groupName =
    env.GROUP_NAME !== undefined ? env.GROUP_NAME.trim() : DEFAULT_GROUP_NAME;
  const groupJid = validateGroupJid(env.GROUP_JID?.trim() ?? "", groupName);
  const permissionMode = parsePermissionMode(env.PERMISSION_MODE?.trim() || "ask");
  const ownerJids = parseList(env.OWNER_JIDS?.trim() ?? "");
  if (permissionMode === "ask" && ownerJids.length === 0) {
    throw new ConfigError(
      "OWNER_JIDS não pode ser vazio no modo ask — configure número/LID do dono separado por vírgula",
    );
  }

  const opencodeDirectory = optional(env, "OPENCODE_DIRECTORY");
  const opencodeUsername = optional(env, "OPENCODE_USERNAME");
  const opencodePassword = optional(env, "OPENCODE_PASSWORD");

  const whisperBin = optional(env, "WHISPER_BIN");
  const whisperModel = optional(env, "WHISPER_MODEL");
  const config: Config = {
    wahaUrl: env.WAHA_URL?.trim() || "http://127.0.0.1:3000",
    wahaApiKey,
    wahaSession: env.WAHA_SESSION?.trim() || "bridge",
    wahaWebhookPort: intEnv(env, "WAHA_WEBHOOK_PORT", 8932),
    botJid: normalizeUserPart(env.BOT_JID?.trim() ?? ""),
    groupJid,
    groupName,
    ownerJids,
    opencodeUrl: env.OPENCODE_URL?.trim() || "http://127.0.0.1:4096",
    permissionMode,
    permissionTimeoutMs: intEnv(env, "PERMISSION_TIMEOUT_MS", 60_000),
    qrLivePort: intEnv(env, "QR_LIVE_PORT", 8933),
    bridgeWebhookToken: env.BRIDGE_WEBHOOK_TOKEN?.trim() ?? "",
    dbPath: expandHome(
      env.DB_PATH?.trim() || "~/.local/share/wa-bridge/bridge.sqlite3",
    ),
    rateLimitPerMin: intEnv(env, "RATE_LIMIT_PER_MIN", 10),
    logLevel: env.LOG_LEVEL?.trim() || "info",
    botName: env.BOT_NAME?.trim() || "OpenCode",
    mediaMaxMb: intEnv(env, "MEDIA_MAX_MB", 20),
    mediaTmpDir: expandHome(
      env.MEDIA_TMP_DIR?.trim() ||
        path.join(path.dirname(env.DB_PATH?.trim() || "~/.local/share/wa-bridge/bridge.sqlite3"), "tmp"),
    ),
    promptMediaTimeoutMs: intEnv(env, "PROMPT_MEDIA_TIMEOUT_MS", 240_000),
    mediaVideoFrames: intEnv(env, "MEDIA_VIDEO_FRAMES", 3),
    historyUrl: env.HISTORY_URL?.trim() ?? "",
    whisper: {
      enabled: boolEnv(env, "WHISPER_ENABLED"),
      timeoutMs: intEnv(env, "WHISPER_TIMEOUT_MS", 120_000),
      language: env.WHISPER_LANGUAGE?.trim() || "pt",
      ...(whisperBin ? { bin: whisperBin } : {}),
      ...(whisperModel ? { model: whisperModel } : {}),
    },
  };
  if (opencodeDirectory) config.opencodeDirectory = opencodeDirectory;
  if (opencodeUsername) config.opencodeUsername = opencodeUsername;
  if (opencodePassword) config.opencodePassword = opencodePassword;
  return config;
}
