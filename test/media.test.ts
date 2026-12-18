// Testes do serviço de mídia (feat/media — A3/A5/A6/A8).
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  extensionForMimetype,
  extractVideoKeyframes,
  hasFfmpeg,
  isBridgeMediaFile,
  isSupportedMediaMimetype,
  mediaFallbackMessage,
  mediaPromptAddendum,
  MediaService,
  MediaUnsupportedError,
  type MediaDownloader,
} from "../src/media.js";
import type { InboundMessage } from "../src/types.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "media-test-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
});

function mediaMsg(overrides: Partial<NonNullable<InboundMessage["media"]>> = {}): InboundMessage {
  return {
    id: "m1",
    chatJid: "1203630@g.us",
    senderJid: "559999999999@s.whatsapp.net",
    fromMe: false,
    text: "[imagem] (image/png)",
    timestamp: Date.now(),
    media: { mimetype: "image/png", url: "http://127.0.0.1:3000/api/files?file=x", ...overrides },
  };
}

function fakeDownloader(overrides: Partial<MediaDownloader> = {}): MediaDownloader {
  return {
    downloadMedia: vi.fn(async () => Buffer.from("media-bytes")),
    ...overrides,
  };
}

// ---- A3: tipos suportados, extensão e addendum do prompt ----

describe("isSupportedMediaMimetype", () => {
  it("aceita image/*, audio/*, video/* e application/pdf (com ou sem parâmetros)", () => {
    for (const mt of ["image/png", "image/jpeg", "audio/ogg; codec=opus", "video/mp4", "application/pdf", "IMAGE/JPEG"]) {
      expect(isSupportedMediaMimetype(mt)).toBe(true);
    }
  });
  it("rejeita outros mimetypes e vazio", () => {
    for (const mt of ["application/zip", "text/html", "", "application/json"]) {
      expect(isSupportedMediaMimetype(mt)).toBe(false);
    }
  });
});

describe("extensionForMimetype", () => {
  it("mapeia mimetypes comuns; fallback = subtipo saneado", () => {
    expect(extensionForMimetype("image/jpeg")).toBe(".jpg");
    expect(extensionForMimetype("audio/ogg; codec=opus")).toBe(".ogg");
    expect(extensionForMimetype("application/pdf")).toBe(".pdf");
    expect(extensionForMimetype("image/x-exotic+v2")).toBe(".xexoticv2");
  });
});

describe("mediaPromptAddendum (formato do anexo — decisão A3)", () => {
  it("imagem/pdf: caminho + mimetype no prompt (agente lê do disco)", () => {
    const txt = mediaPromptAddendum({ mimetype: "image/png", path: "/tmp/x/media-abc.png" });
    expect(txt).toContain("/tmp/x/media-abc.png");
    expect(txt).toContain("image/png");
  });
  it("áudio: instrução explícita de transcrição ou recusa declarada", () => {
    const txt = mediaPromptAddendum({ mimetype: "audio/ogg", path: "/tmp/x/media-abc.ogg" });
    expect(txt).toContain("transcreva");
    expect(txt).toContain("não conseguiu transcrever");
  });
  it("vídeo: lista frames em ordem", () => {
    const txt = mediaPromptAddendum({
      mimetype: "video/mp4",
      path: "/tmp/x/media-abc.mp4",
      frames: ["/tmp/x/f1.jpg", "/tmp/x/f2.jpg"],
    });
    expect(txt).toContain("Keyframes");
    expect(txt).toContain("/tmp/x/f1.jpg");
  });
});

describe("MediaService.saveForPrompt (A3)", () => {
  it("baixa e grava arquivo media-<uuid>.<ext> no tmpDir", async () => {
    const dir = makeTmp();
    const svc = new MediaService({ client: fakeDownloader(), tmpDir: dir, maxBytes: 1024 });
    const att = await svc.saveForPrompt(mediaMsg());
    expect(att.path.startsWith(dir)).toBe(true);
    expect(att.path.endsWith(".png")).toBe(true);
    expect(isBridgeMediaFile(dir, att.path)).toBe(true);
    expect(existsSync(att.path)).toBe(true);
  });

  it("tipo não suportado → MediaUnsupportedError ANTES de baixar", async () => {
    const dir = makeTmp();
    const dl = fakeDownloader();
    const svc = new MediaService({ client: dl, tmpDir: dir, maxBytes: 1024 });
    await expect(svc.saveForPrompt(mediaMsg({ mimetype: "application/zip" }))).rejects.toBeInstanceOf(
      MediaUnsupportedError,
    );
    expect(dl.downloadMedia).not.toHaveBeenCalled();
  });

  it("sem url e sem filename → erro claro (nada para baixar)", async () => {
    const dir = makeTmp();
    const svc = new MediaService({ client: fakeDownloader(), tmpDir: dir, maxBytes: 1024 });
    await expect(svc.saveForPrompt(mediaMsg({ url: undefined }))).rejects.toThrow(/sem url nem filename/);
  });

  it("falha de download propaga (bridge traduz em fallback)", async () => {
    const dir = makeTmp();
    const svc = new MediaService({
      client: fakeDownloader({ downloadMedia: async () => { throw new Error("boom"); } }),
      tmpDir: dir,
      maxBytes: 1024,
    });
    await expect(svc.saveForPrompt(mediaMsg())).rejects.toThrow("boom");
  });
});

// ---- Fallbacks (A5): textos NUNCA silenciosos ----

describe("mediaFallbackMessage", () => {
  it("todos os tipos geram texto não vazio e específico", () => {
    expect(mediaFallbackMessage("download")).toMatch(/não consegui baixar/i);
    expect(mediaFallbackMessage("large", "20 MB")).toMatch(/limite/i);
    expect(mediaFallbackMessage("unsupported", "application/zip")).toMatch(/imagem, áudio, vídeo e PDF/);
    expect(mediaFallbackMessage("video", "ffmpeg ausente")).toMatch(/frames/i);
    expect(mediaFallbackMessage("disabled")).toMatch(/não está habilitado/i);
  });
});

// ---- A6: limpeza de tmp com guard anti path traversal ----

describe("isBridgeMediaFile / MediaService.cleanup (A6)", () => {
  const dir = () => makeTmp();

  it("aceita só media-<uuid>.<ext> DENTRO de tmpDir", () => {
    const d = dir();
    expect(isBridgeMediaFile(d, join(d, "media-123e4567-e89b-42d3-a456-426614174000.png"))).toBe(true);
    expect(isBridgeMediaFile(d, join(d, "media-123e4567-e89b-42d3-a456-426614174000-frame-01.jpg"))).toBe(true);
  });

  it("rejeita path traversal, nomes estranhos e arquivos fora do tmpDir", () => {
    const d = dir();
    expect(isBridgeMediaFile(d, join(d, "..", "media-123e4567-e89b-42d3-a456-426614174000.png"))).toBe(false);
    expect(isBridgeMediaFile(d, join(d, "outro-arquivo.png"))).toBe(false);
    expect(isBridgeMediaFile(d, join(d, "media-nao-uuid.png"))).toBe(false);
    expect(isBridgeMediaFile(d, "/etc/passwd")).toBe(false);
    expect(isBridgeMediaFile(d, join(makeTmp(), "media-123e4567-e89b-42d3-a456-426614174000.png"))).toBe(false);
  });

  it("cleanup apaga arquivos gerados e IGNORA caminhos bloqueados pelo guard", () => {
    const d = dir();
    mkdirSync(d, { recursive: true });
    const ok = join(d, "media-123e4567-e89b-42d3-a456-426614174000.png");
    writeFileSync(ok, "x");
    const svc = new MediaService({ client: fakeDownloader(), tmpDir: d, maxBytes: 100 });
    svc.cleanup([ok, join(d, "..", "media-123e4567-e89b-42d3-a456-426614174000.png"), "/etc/passwd"]);
    expect(existsSync(ok)).toBe(false);
  });

  it("cleanup com undefined/string única funciona (best-effort, sem lançar)", () => {
    const d = dir();
    const svc = new MediaService({ client: fakeDownloader(), tmpDir: d, maxBytes: 100 });
    expect(() => svc.cleanup(undefined)).not.toThrow();
    expect(() => svc.cleanup("/nao/existe/media-123e4567-e89b-42d3-a456-426614174000.png")).not.toThrow();
  });
});

// ---- A8: extração de keyframes de vídeo via ffmpeg ----

describe("extractVideoKeyframes (A8)", () => {
  it("extrai até N keyframes jpg de um vídeo de teste", async (ctx) => {
    if (!(await hasFfmpeg())) ctx.skip(); // ambiente sem ffmpeg: outro teste cobre o erro claro
    const d = makeTmp();
    const video = join(d, "media-123e4567-e89b-42d3-a456-426614174000.mp4");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("ffmpeg", [
        "-y", "-f", "lavfi", "-i", "testsrc=duration=2:size=128x72:rate=5",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", video,
      ], { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}`))));
    });
    const frames = await extractVideoKeyframes(video, d, 3);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.length).toBeLessThanOrEqual(3);
    for (const f of frames) {
      expect(isBridgeMediaFile(d, f)).toBe(true);
      expect(existsSync(f)).toBe(true);
    }
  }, 30_000);

  it("sem ffmpeg disponível → erro claro", async (ctx) => {
    if (await hasFfmpeg()) ctx.skip(); // ambiente com ffmpeg: caminho anterior cobre
    const d = makeTmp();
    await expect(extractVideoKeyframes(join(d, "v.mp4"), d, 3)).rejects.toThrow(/ffmpeg não encontrado/);
  });
});
