// Serviço de mídia (ciclo feat/media — A3/A5/A6/A8).
//
// DECISÃO A3 (por evidência): o opencode 2.4.4 aceita apenas {text} no
// POST /api/session/{id}/prompt (lição DevMemory: opencode-sse-prompt-contract;
// spike A1 do MVP rejeitou {parts}). Não há contrato verificável de parte
// file/dataURL via HTTP cru → anexo segue por ARQUIVO em MEDIA_TMP_DIR +
// instrução textual no prompt (o agente OpenCode lê o arquivo do disco).
// Detalhes em docs/architecture.md.
//
// Segurança: nada aqui pula permissões — mídia é CONTEÚDO do prompt; o fluxo
// continua passando pelas regras de dono/chat do bridge. Limpeza só apaga
// arquivos com nome gerado pelo bridge (randomUUID) dentro de MEDIA_TMP_DIR
// (guard anti path traversal).
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

import type { InboundMessage } from "./types.js";

export class MediaUnsupportedError extends Error {
  constructor(readonly mimetype: string) {
    super(`mimetype não suportado: ${mimetype}`);
    this.name = "MediaUnsupportedError";
  }
}

/** Famílias e mimetypes exatos suportados (documentado no README). */
const SUPPORTED_FAMILIES = ["image/", "audio/", "video/"];
const SUPPORTED_EXACT = ["application/pdf"];

export function isSupportedMediaMimetype(mimetype: string): boolean {
  const mt = mimetype.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mt === "") return false;
  return SUPPORTED_EXACT.includes(mt) || SUPPORTED_FAMILIES.some((f) => mt.startsWith(f));
}

/** Textos de fallback — NUNCA silenciosos (regra da lição E2E 2026-12). */
export function mediaFallbackMessage(
  kind: "download" | "large" | "unsupported" | "video" | "disabled",
  detail = "",
): string {
  switch (kind) {
    case "download":
      return `Não consegui baixar a mídia${detail ? ` (${detail})` : ""}. Tenta reenviar.`;
    case "large":
      return `A mídia excede o limite de tamanho${detail ? ` (${detail})` : ""}. Comprimi ou envie menor.`;
    case "unsupported":
      return `Tipo de arquivo não suportado${detail ? ` (${detail})` : ""}. Tipos aceitos: imagem, áudio, vídeo e PDF.`;
    case "video":
      return `Não consegui extrair frames do vídeo${detail ? ` (${detail})` : ""}. Envie o conteúdo de outra forma.`;
    case "disabled":
      return "Recebi uma mídia, mas o suporte a mídia não está habilitado neste bridge (defina MEDIA_TMP_DIR/rodando com o cliente WAHA completo).";
  }
}

/** Extensão de arquivo por mimetype (mapa curto; fallback = subtipo). */
export function extensionForMimetype(mimetype: string): string {
  const mt = mimetype.toLowerCase().split(";")[0]?.trim() ?? "";
  const map: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "audio/ogg": ".ogg",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/wav": ".wav",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "application/pdf": ".pdf",
  };
  if (map[mt]) return map[mt];
  const sub = mt.split("/")[1] ?? "bin";
  return `.${sub.replace(/[^a-z0-9]/g, "") || "bin"}`;
}

const MEDIA_BASENAME = /^media-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.\w+|-frame-\d+\.jpg)$/;

/**
 * Guard anti path traversal (A6): só arquivos com nome gerado pelo bridge
 * (media-<uuid>...) DENTRO de tmpDir podem ser apagados. Qualquer outra
 * coisa → false (não apaga, não lança).
 */
export function isBridgeMediaFile(tmpDir: string, filePath: string): boolean {
  try {
    const resolved = path.resolve(filePath);
    const inside = path.resolve(tmpDir);
    if (!resolved.startsWith(inside + path.sep)) return false;
    return MEDIA_BASENAME.test(path.basename(resolved));
  } catch {
    return false;
  }
}

/** Anexo pronto para o prompt (imagem/áudio/pdf = arquivo; vídeo = + frames). */
export type MediaAttachment = {
  mimetype: string;
  path: string;
  /** Vídeo: keyframes extraídos (jpg) no tmpDir. */
  frames?: string[];
};

/** Instruções textuais do anexo — único "formato de anexo" suportado (A3). */
export function mediaPromptAddendum(att: MediaAttachment): string {
  if (att.frames && att.frames.length > 0) {
    const list = att.frames.map((f, i) => `${i + 1}. ${f}`).join("\n");
    return `\n\n[Vídeo anexado. Keyframes extraídos (jpg, em ordem de aparição):\n${list}\nUse uma ferramenta de leitura de imagem para analisar cada frame.]`;
  }
  if (att.mimetype.startsWith("audio/")) {
    return `\n\n[Arquivo de áudio anexado: ${att.path} (mimetype: ${att.mimetype}). Se você tem capability de transcrição de áudio, transcreva e considere o conteúdo; caso contrário, diga EXPLICITAMENTE que não conseguiu transcrever o áudio.]`;
  }
  return `\n\n[Arquivo anexado: ${att.path} (mimetype: ${att.mimetype}). Use uma ferramenta de leitura adequada ao tipo para acessar o conteúdo.]`;
}

/** Dependência mínima do WahaClient usada pelo MediaService (mockável). */
export type MediaDownloader = {
  downloadMedia(ref: { url?: string; file?: string }, opts: { maxBytes: number; timeoutMs?: number }): Promise<Buffer>;
};

export type MediaServiceOptions = {
  client: MediaDownloader;
  tmpDir: string;
  maxBytes: number;
  downloadTimeoutMs?: number;
  /** Vídeo: nº de keyframes (A8; default 3). */
  videoFrames?: number;
};

/** ffmpeg presente? (checagem barata, A8). */
export function hasFfmpeg(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-version"], { stdio: "ignore" });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

/**
 * Extrai até `count` keyframes do vídeo (jpg) em outDir. Sem ffmpeg → erro
 * com mensagem clara (vira fallback "video" no bridge). Limitação
 * documentada: não reporta timestamp exato de cada keyframe — os frames são
 * nomeados em ordem de aparição.
 */
export async function extractVideoKeyframes(
  videoPath: string,
  outDir: string,
  count: number,
  timeoutMs = 30_000,
): Promise<string[]> {
  const ok = await hasFfmpeg();
  if (!ok) throw new Error("ffmpeg não encontrado no sistema — extração de frames de vídeo indisponível");
  const prefix = `media-${randomUUID()}`;
  const pattern = path.join(outDir, `${prefix}-frame-%02d.jpg`);
  const args = [
    "-y",
    "-skip_frame",
    "nokey",
    "-i",
    videoPath,
    "-vf",
    "scale=1280:-2",
    "-fps_mode",
    "vfr", // (ffmpeg ≥5/8; -vsync foi removido no 8.x)
    "-frames:v",
    String(count),
    "-q:v",
    "2",
    pattern,
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("ffmpeg excedeu o timeout de extração de frames"));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg saiu com código ${code}: ${stderr.slice(-400)}`));
    });
  });
  const frames = readdirSync(outDir)
    .filter((f) => f.startsWith(`${prefix}-frame-`) && f.endsWith(".jpg"))
    .sort()
    .map((f) => path.join(outDir, f));
  if (frames.length === 0) throw new Error("ffmpeg não gerou nenhum frame do vídeo");
  return frames;
}

/**
 * MediaService (A3/A5/A6/A8): baixa mídia do WAHA, grava em tmpDir com nome
 * gerado (media-<uuid>.<ext>), extrai keyframes de vídeo e limpa pós-ciclo.
 * Erros tipados para o bridge traduzir em mensagens claras no chat.
 */
export class MediaService {
  private readonly client: MediaDownloader;
  private readonly tmpDir: string;
  private readonly maxBytes: number;
  private readonly downloadTimeoutMs: number;
  private readonly videoFrames: number;

  constructor(opts: MediaServiceOptions) {
    this.client = opts.client;
    this.tmpDir = opts.tmpDir;
    this.maxBytes = opts.maxBytes;
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? 30_000;
    this.videoFrames = Math.max(1, opts.videoFrames ?? 3);
    mkdirSync(this.tmpDir, { recursive: true });
  }

  get dir(): string {
    return this.tmpDir;
  }

  /**
   * Baixa + salva o anexo (vídeo: também keyframes). Lança
   * MediaTooLargeError (waha-client), MediaUnsupportedError ou erro de
   * download/ffmpeg — o bridge mapeia para fallbacks.
   */
  async saveForPrompt(msg: InboundMessage): Promise<MediaAttachment> {
    const media = msg.media;
    if (!media) throw new Error("saveForPrompt: mensagem sem mídia");
    if (!isSupportedMediaMimetype(media.mimetype)) throw new MediaUnsupportedError(media.mimetype);
    if (!media.url && !media.filename) {
      throw new Error("payload da WAHA sem url nem filename de mídia");
    }
    const buf = await this.client.downloadMedia(
      { ...(media.url ? { url: media.url } : {}), ...(media.filename ? { file: media.filename } : {}) },
      { maxBytes: this.maxBytes, timeoutMs: this.downloadTimeoutMs },
    );
    const file = path.join(this.tmpDir, `media-${randomUUID()}${extensionForMimetype(media.mimetype)}`);
    writeFileSync(file, buf);
    const att: MediaAttachment = { mimetype: media.mimetype, path: file };
    if (media.mimetype.toLowerCase().startsWith("video/")) {
      att.frames = await extractVideoKeyframes(file, this.tmpDir, this.videoFrames);
    }
    return att;
  }

  /** Limpeza (A6): apaga apenas arquivos gerados pelo bridge (guard acima). */
  cleanup(paths: string | string[] | undefined): void {
    if (paths === undefined) return;
    const list = Array.isArray(paths) ? paths : [paths];
    for (const p of list) {
      if (!isBridgeMediaFile(this.tmpDir, p)) continue;
      try {
        unlinkSync(p);
      } catch {
        // Arquivo já removido/inacessível: limpeza é best-effort.
      }
    }
  }

  /** Todos os caminhos de um anexo (arquivo + frames) para cleanup. */
  static pathsOf(att: MediaAttachment): string[] {
    return att.frames && att.frames.length > 0 ? [att.path, ...att.frames] : [att.path];
  }
}
