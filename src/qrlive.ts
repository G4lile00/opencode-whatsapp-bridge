// Página de login QR live (ciclo 2, B3): servidor HTTP em 127.0.0.1 que
// exibe o QR do WAHA e recarrega sozinho a cada 20s (QR expira ~60s).
// Sem dependências externas: HTML inline. NUNCA bind em 0.0.0.0 —
// o QR é segredo de sessão do WhatsApp; qualquer um na rede poderia
// escanear e sequestrar a sessão.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type QrLiveWaha = {
  /** GET /api/{session}/auth/qr?format=raw → {value} */
  getQrRaw(): Promise<{ value: string }>;
  /** GET /api/{session}/auth/qr (Accept: image/png) → {mimetype, data(base64)} */
  getQrImage(): Promise<{ mimetype: string; data: string }>;
};

export type QrLiveLogger = {
  info(msg: string): void;
  error(msg: string): void;
};

export type QrLiveOptions = {
  waha: QrLiveWaha;
  /** Porta do servidor (QR_LIVE_PORT; default 8933; 0 = efêmera, p/ testes). */
  port?: number;
  logger?: QrLiveLogger;
};

export type QrLiveServer = {
  /** Porta real após o bind (útil com porta efêmera em testes). */
  port(): number;
  stop(): Promise<void>;
};

const REFRESH_INTERVAL_MS = 20_000;

function htmlPage(): string {
  return `<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><title>wa-bridge — login QR</title></head>
<body>
  <h1>Conecte o WhatsApp</h1>
  <p>Abra o WhatsApp &gt; Aparelhos conectados &gt; Conectar aparelho e escaneie:</p>
  <img id="qr" alt="QR Code do WhatsApp" />
  <p id="msg"></p>
  <button onclick="refresh()">Atualizar agora</button>
  <script>
    function refresh() {
      fetch('/qr/image')
        .then(function (r) { if (!r.ok) throw new Error('WAHA indisponível'); return r.json(); })
        .then(function (j) {
          document.getElementById('qr').src = 'data:' + j.mimetype + ';base64,' + j.data;
          document.getElementById('msg').textContent = '';
        })
        .catch(function () {
          document.getElementById('msg').textContent = 'QR indisponível — tentando de novo...';
        });
    }
    refresh();
    setInterval(refresh, ${REFRESH_INTERVAL_MS});
  </script>
</body>
</html>`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

export function startQrLive(opts: QrLiveOptions): Promise<QrLiveServer> {
  const server: Server = createServer((req, res) => {
    void handle(req, res, opts);
  });
  const port = opts.port ?? 8933;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    // 127.0.0.1 SEMPRE: o QR nunca deve ser exposto na rede local.
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const bound = typeof addr === "object" && addr !== null ? addr.port : port;
      opts.logger?.info(`QR live em http://127.0.0.1:${bound}/`);
      resolve({
        port: () => bound,
        stop: () =>
          new Promise<void>((res2, rej) => {
            server.close((err) => (err ? rej(err) : res2()));
          }),
      });
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, opts: QrLiveOptions): Promise<void> {
  const path = (req.url ?? "").split("?")[0];
  try {
    if (req.method !== "GET" || (path !== "/" && path !== "/qr" && path !== "/qr/image")) {
      res.statusCode = 404;
      res.end();
      return;
    }
    if (path === "/") {
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(htmlPage());
      return;
    }
    if (path === "/qr") {
      const raw = await opts.waha.getQrRaw();
      sendJson(res, 200, { value: raw.value });
      return;
    }
    const image = await opts.waha.getQrImage();
    sendJson(res, 200, { mimetype: image.mimetype, data: image.data });
  } catch (err) {
    opts.logger?.error(`QR live: ${err instanceof Error ? err.message : String(err)}`);
    sendJson(res, 502, { error: "WAHA indisponível" });
  }
}
