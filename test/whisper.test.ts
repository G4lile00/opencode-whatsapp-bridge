// Testes de transcrição de áudio via whisper.cpp (ciclo B1–B5).
// Nenhum teste depende do binário/modelo real: spawns usam scripts fake em tmp.
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, randomUUID: () => "00000000-0000-4000-8000-000000000000" };
});

import {
  isBridgeMediaFile,
  mediaPromptAddendum,
  MediaService,
  transcribeAudio,
  WhisperError,
  type MediaDownloader,
  type WhisperOptions,
} from "../src/media.js";
import { ConfigError, loadConfig, type Config } from "../src/config.js";

const VALID_ENV: Record<string, string> = {
  WAHA_API_KEY: "secret-key",
  GROUP_JID: "120363000000000000@g.us",
  OWNER_JIDS: "5599999999999@s.whatsapp.net,1234567890@lid",
  PERMISSION_MODE: "ask",
};

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "whisper-test-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }
});

function writeScript(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, body, { mode: 0o755 });
  chmodSync(p, 0o755);
  return p;
}

/** Script fake do whisper-cli: escreve o .txt do -of com texto embutido. */
function fakeWhisper(dir: string, text = "olá, tudo bem?"): string {
  return writeScript(
    dir,
    "fake-whisper.sh",
    `#!/usr/bin/env bash\nprefix=""\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "-of" ]; then prefix="$2"; fi\n  shift\ndone\nif [ -z "$prefix" ]; then echo "sem -of" >&2; exit 2; fi\nprintf '%s' '${text}' > "$prefix.txt"\n`,
  );
}

function whisperOpts(dir: string, overrides: Partial<WhisperOptions> = {}): WhisperOptions {
  return {
    enabled: true,
    bin: overrides.bin ?? fakeWhisper(dir),
    model: (() => {
      const m = join(dir, "ggml-small-q5_1.bin");
      writeFileSync(m, "fake-model");
      return m;
    })(),
    timeoutMs: 10_000,
    language: "pt",
    ffmpegBin: fileURLToPath(new URL("../fixtures/fake-ffmpeg.sh", import.meta.url)),
    ...overrides,
  };
}

function audioFile(dir: string): string {
  const p = join(dir, "media-11111111-2222-3333-4444-555555555555.ogg");
  writeFileSync(p, "fake-ogg-bytes");
  return p;
}

function fakeDownloader(): MediaDownloader {
  return { downloadMedia: async () => Buffer.from("audio-bytes") };
}

// ---- transcribeAudio ----

describe("transcribeAudio", () => {
  it("converte com ffmpeg, roda o whisper-cli e devolve o texto do .txt", async () => {
    const dir = makeTmp();
    const audio = audioFile(dir);
    const txt = await transcribeAudio(audio, whisperOpts(dir));
    expect(txt).toBe("olá, tudo bem?");
    const wav = join(dir, "media-11111111-2222-3333-4444-555555555555-pcm.wav");
    expect(existsSync(wav)).toBe(true);
    expect(existsSync(audio.replace(/\.ogg$/, "-pcm.txt"))).toBe(true);
  });

  it("reaproveita a transcrição em cache (whisper não é chamado de novo)", async () => {
    const dir = makeTmp();
    const audio = audioFile(dir);
    const txtPath = audio.replace(/\.ogg$/, "-pcm.txt");
    writeFileSync(txtPath, "texto em cache");
    const bin = fakeWhisper(dir, "texto NOVO que não deve ser usado");
    const txt = await transcribeAudio(audio, { ...whisperOpts(dir), bin });
    expect(txt).toBe("texto em cache");
  });

  it("binário ausente → WhisperError claro", async () => {
    const dir = makeTmp();
    await expect(
      transcribeAudio(audioFile(dir), whisperOpts(dir, { bin: join(dir, "nao-existe") })),
    ).rejects.toThrow(WhisperError);
  });

  it("modelo ausente → WhisperError claro", async () => {
    const dir = makeTmp();
    await expect(
      transcribeAudio(audioFile(dir), whisperOpts(dir, { model: join(dir, "sem-modelo.bin") })),
    ).rejects.toThrow(/modelo/i);
  });

  it("whisper-cli saindo com erro → WhisperError com stderr no detail", async () => {
    const dir = makeTmp();
    const bin = writeScript(dir, "bad-whisper.sh", '#!/usr/bin/env bash\necho "boom stderr" >&2\nexit 3\n');
    const err = await transcribeAudio(audioFile(dir), whisperOpts(dir, { bin })).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(WhisperError);
    expect((err as WhisperError).message).toMatch(/código 3/);
    expect((err as WhisperError).detail).toContain("boom stderr");
  });

  it("transcrição vazia (binário gera .txt vazio) → WhisperError", async () => {
    const dir = makeTmp();
    const bin = fakeWhisper(dir, "");
    await expect(transcribeAudio(audioFile(dir), whisperOpts(dir, { bin }))).rejects.toThrow(
      /vazia/i,
    );
  });

  it("timeout → SIGKILL e WhisperError", async () => {
    const dir = makeTmp();
    const bin = writeScript(dir, "slow-whisper.sh", "#!/usr/bin/env bash\nsleep 30\n");
    await expect(
      transcribeAudio(audioFile(dir), whisperOpts(dir, { bin, timeoutMs: 300 })),
    ).rejects.toThrow(WhisperError);
  }, 10_000);

  it("trunca transcrições longas a ~4000 chars com aviso", async () => {
    const dir = makeTmp();
    const long = "a".repeat(5000);
    const bin = fakeWhisper(dir, long);
    const txt = await transcribeAudio(audioFile(dir), whisperOpts(dir, { bin }));
    expect(txt.length).toBeLessThan(4100);
    expect(txt).toContain("[transcrição truncada]");
  });
});

// ---- integração no MediaService ----

describe("MediaService.saveForPrompt com whisper", () => {
  it("áudio transcrito com sucesso → att.transcription preenchida + arquivos extras em pathsOf", async () => {
    const dir = makeTmp();
    const svc = new MediaService({
      client: fakeDownloader(),
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      whisper: whisperOpts(dir),
    });
    const att = await svc.saveForPrompt({
      id: "m1",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "",
      timestamp: Date.now(),
      media: { mimetype: "audio/ogg; codec=opus", url: "http://127.0.0.1:3000/api/files?file=x" },
    });
    expect(att.transcription).toBe("olá, tudo bem?");
    expect(att.transcriptionError).toBeUndefined();
    expect(att.mimetype.startsWith("audio/")).toBe(true);
    const paths = MediaService.pathsOf(att);
    expect(paths.some((p) => p.endsWith("-pcm.wav"))).toBe(true);
    expect(paths.some((p) => p.endsWith("-pcm.txt"))).toBe(true);
    // cleanup alcança todos os arquivos gerados
    svc.cleanup(paths);
    for (const p of paths) expect(existsSync(p)).toBe(false);
  });

  it("falha de transcrição NÃO lança → att.transcriptionError preenchida", async () => {
    const dir = makeTmp();
    const svc = new MediaService({
      client: fakeDownloader(),
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      whisper: whisperOpts(dir, { bin: join(dir, "nao-existe") }),
    });
    const att = await svc.saveForPrompt({
      id: "m2",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "",
      timestamp: Date.now(),
      media: { mimetype: "audio/ogg; codec=opus", url: "http://127.0.0.1:3000/api/files?file=x" },
    });
    expect(att.transcription).toBeUndefined();
    expect(att.transcriptionError).toMatch(/.+/);
    const txt = mediaPromptAddendum(att);
    expect(txt).toContain("transcrição falhou");
    expect(txt).toContain("não conseguiu ouvir");
  });

  it("falha do whisper após ffmpeg ok → transcriptionFiles inclui o -pcm.wav e cleanup apaga", async () => {
    const dir = makeTmp();
    // whisper fake que falha DEPOIS do ffmpeg (stderr + exit != 0)
    const bin = writeScript(dir, "fail-whisper.sh", '#!/usr/bin/env bash\necho "boom" >&2\nexit 3\n');
    const svc = new MediaService({
      client: fakeDownloader(),
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      whisper: whisperOpts(dir, { bin }),
    });
    const att = await svc.saveForPrompt({
      id: "m6",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "",
      timestamp: Date.now(),
      media: { mimetype: "audio/ogg; codec=opus", url: "http://127.0.0.1:3000/api/files?file=x" },
    });
    expect(att.transcriptionError).toMatch(/código 3/);
    const paths = MediaService.pathsOf(att);
    const wav = paths.find((p) => p.endsWith("-pcm.wav"));
    expect(wav).toBeDefined();
    expect(existsSync(wav!)).toBe(true);
    svc.cleanup(paths);
    for (const p of paths) expect(existsSync(p)).toBe(false);
  });

  it("cache hit (txt pré-existente) → transcriptionFiles setado e cleanup apaga", async () => {
    const dir = makeTmp();
    const svc = new MediaService({
      client: fakeDownloader(),
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      whisper: whisperOpts(dir, { bin: writeScript(dir, "never.sh", "#!/usr/bin/env bash\nexit 9\n") }),
    });
    // Cache pré-existente para o arquivo que o saveForPrompt vai criar
    // (randomUUID mockado → media-00000000-...-pcm.txt). O bin fake acima
    // FALHARIA (exit 9), então o resultado só pode vir do cache.
    const base = join(dir, "media-00000000-0000-4000-8000-000000000000");
    writeFileSync(`${base}.ogg`, "audio-bytes");
    writeFileSync(`${base}-pcm.txt`, "do cache");
    writeFileSync(`${base}-pcm.wav`, Buffer.alloc(0));
    const att = await svc.saveForPrompt({
      id: "m7",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "",
      timestamp: Date.now(),
      media: { mimetype: "audio/ogg; codec=opus", url: "http://127.0.0.1:3000/api/files?file=x" },
    });
    expect(att.transcription).toBe("do cache");
    expect(att.transcriptionError).toBeUndefined();
    const paths = MediaService.pathsOf(att);
    expect(paths).toContain(`${base}-pcm.txt`);
    expect(paths).toContain(`${base}-pcm.wav`);
    svc.cleanup(paths);
    for (const p of paths) expect(existsSync(p)).toBe(false);
  });

  it("toggle off → nenhum spawn, addendum antigo de áudio preservado", async () => {
    const dir = makeTmp();
    const spyBin = fakeWhisper(dir, "NÃO DEVE SER GERADO");
    const svc = new MediaService({
      client: fakeDownloader(),
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      whisper: { ...whisperOpts(dir, { bin: spyBin }), enabled: false },
    });
    const att = await svc.saveForPrompt({
      id: "m3",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "",
      timestamp: Date.now(),
      media: { mimetype: "audio/ogg; codec=opus", url: "http://127.0.0.1:3000/api/files?file=x" },
    });
    expect(att.transcription).toBeUndefined();
    expect(att.transcriptionError).toBeUndefined();
    expect(mediaPromptAddendum(att)).toContain("capability de transcrição");
    expect(existsSync(spyBin.replace(/fake-whisper\.sh$/, ""))).toBe(true); // sanity: bin existe
    const entries = readdirSync(dir);
    expect(entries.some((f) => f.endsWith("-pcm.wav"))).toBe(false);
    expect(entries.some((f) => f.endsWith("-pcm.txt"))).toBe(false);
  });

  it("whisper.enabled sem bin/modelo → transcriptionError claro, sem lançar", async () => {
    const dir = makeTmp();
    const svc = new MediaService({
      client: fakeDownloader(),
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      whisper: whisperOpts(dir, { bin: undefined, model: undefined }) as WhisperOptions,
    });
    const att = await svc.saveForPrompt({
      id: "m4",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "",
      timestamp: Date.now(),
      media: { mimetype: "audio/mpeg", url: "http://127.0.0.1:3000/api/files?file=x" },
    });
    expect(att.transcriptionError).toMatch(/WHISPER_BIN|WHISPER_MODEL|binário|modelo/i);
  });

  it("imagem/vídeo não passam por transcrição", async () => {
    const dir = makeTmp();
    const svc = new MediaService({
      client: fakeDownloader(),
      tmpDir: dir,
      maxBytes: 1024 * 1024,
      whisper: whisperOpts(dir),
    });
    const att = await svc.saveForPrompt({
      id: "m5",
      chatJid: "1203630@g.us",
      senderJid: "559999999999@s.whatsapp.net",
      fromMe: false,
      text: "",
      timestamp: Date.now(),
      media: { mimetype: "image/png", url: "http://127.0.0.1:3000/api/files?file=x" },
    });
    expect(att.transcription).toBeUndefined();
    expect(att.transcriptionError).toBeUndefined();
  });
});

// ---- addendum ----

describe("mediaPromptAddendum — áudio com transcrição", () => {
  it("transcrição presente → substitui o addendum antigo", () => {
    const txt = mediaPromptAddendum({
      mimetype: "audio/ogg",
      path: "/tmp/m/media-abc.ogg",
      transcription: "reunião às 15h",
    });
    expect(txt).toContain('[Áudio recebido, transcrição: "reunião às 15h"');
    expect(txt).not.toContain("capability de transcrição");
  });

  it("transcriptionError → fallback explícito (nunca silêncio)", () => {
    const txt = mediaPromptAddendum({
      mimetype: "audio/ogg",
      path: "/tmp/m/media-abc.ogg",
      transcriptionError: "whisper saiu com código 1",
    });
    expect(txt).toContain("transcrição falhou");
    expect(txt).toContain("whisper saiu com código 1");
    expect(txt).toContain("não conseguiu ouvir");
  });

  it("audio/* sem transcrição nem erro (toggle off) → addendum antigo", () => {
    const txt = mediaPromptAddendum({ mimetype: "audio/ogg", path: "/tmp/m/media-abc.ogg" });
    expect(txt).toContain("capability de transcrição");
  });
});

// ---- guard de cleanup ----

describe("isBridgeMediaFile — novos sufixos de transcrição", () => {
  const uuid = "media-01234567-89ab-cdef-0123-456789abcdef";
  it("aceita -pcm.wav, -pcm.txt e o arquivo original", () => {
    for (const name of [`${uuid}.ogg`, `${uuid}-pcm.wav`, `${uuid}-pcm.txt`]) {
      expect(isBridgeMediaFile("/tmp/m", `/tmp/m/${name}`)).toBe(true);
    }
  });
  it("continua rejeitando path traversal e nomes estranhos", () => {
    expect(isBridgeMediaFile("/tmp/m", "/tmp/outros/media-abc.ogg")).toBe(false);
    expect(isBridgeMediaFile("/tmp/m", "/tmp/m/media-abc-pcm.wav")).toBe(false);
    expect(isBridgeMediaFile("/tmp/m", `/tmp/m/${uuid}-pcm.wav/../../evil`)).toBe(false);
    expect(isBridgeMediaFile("/tmp/m", `/tmp/m/${uuid}.ogg.bak`)).toBe(false);
  });
});

// ---- config ----

describe("loadConfig — WHISPER_*", () => {
  it("defaults: desligado, timeout 120000, language pt", () => {
    const cfg: Config = loadConfig({ ...VALID_ENV });
    expect(cfg.whisper.enabled).toBe(false);
    expect(cfg.whisper.bin).toBeUndefined();
    expect(cfg.whisper.model).toBeUndefined();
    expect(cfg.whisper.timeoutMs).toBe(120_000);
    expect(cfg.whisper.language).toBe("pt");
  });
  it("toggle tolerante: 1/true/TRUE ligam; 0/false/off deixam desligado", () => {
    expect(loadConfig({ ...VALID_ENV, WHISPER_ENABLED: "1" }).whisper.enabled).toBe(true);
    expect(loadConfig({ ...VALID_ENV, WHISPER_ENABLED: "TRUE" }).whisper.enabled).toBe(true);
    expect(loadConfig({ ...VALID_ENV, WHISPER_ENABLED: "true" }).whisper.enabled).toBe(true);
    expect(loadConfig({ ...VALID_ENV, WHISPER_ENABLED: "0" }).whisper.enabled).toBe(false);
    expect(loadConfig({ ...VALID_ENV, WHISPER_ENABLED: "false" }).whisper.enabled).toBe(false);
  });
  it("lê bin, model, timeout e language do env", () => {
    const cfg = loadConfig({
      ...VALID_ENV,
      WHISPER_ENABLED: "1",
      WHISPER_BIN: "/opt/whisper-cli",
      WHISPER_MODEL: "~/modelos/ggml-small-q5_1.bin",
      WHISPER_TIMEOUT_MS: "60000",
      WHISPER_LANGUAGE: "en",
    });
    expect(cfg.whisper.enabled).toBe(true);
    expect(cfg.whisper.bin).toBe("/opt/whisper-cli");
    expect(cfg.whisper.model).toBe("~/modelos/ggml-small-q5_1.bin");
    expect(cfg.whisper.timeoutMs).toBe(60_000);
    expect(cfg.whisper.language).toBe("en");
  });
  it("WHISPER_TIMEOUT_MS inválido → ConfigError", () => {
    expect(() => loadConfig({ ...VALID_ENV, WHISPER_TIMEOUT_MS: "abc" })).toThrow(ConfigError);
  });
});
