// CLI (ciclo 2, B3): commander com `login`, `status` e `permissions`.
// Estruturado para o gestor integrar no index.ts depois (este arquivo é o
// ponto de entrada alternativo: `npx tsx src/cli.ts <comando>`).
import { setTimeout as sleep } from "node:timers/promises";

import { Command } from "commander";

import { loadConfig } from "./config.js";
import { BridgeStore } from "./store.js";
import { WahaClient, WahaError } from "./waha-client.js";
import { startQrLive, type QrLiveWaha } from "./qrlive.js";

const QR_POLL_MS = 5_000;

/** Adapta o WahaClient (getQr único) à interface QrLiveWaha do qrlive. */
function qrLiveAdapter(waha: WahaClient): QrLiveWaha {
  return {
    getQrRaw: async () => (await waha.getQr()).raw,
    getQrImage: async () => (await waha.getQr()).json,
  };
}

async function commandLogin(): Promise<void> {
  const config = loadConfig();
  const waha = new WahaClient(config);
  const server = await startQrLive({
    waha: qrLiveAdapter(waha),
    port: config.qrLivePort,
    logger: {
      info: (m) => console.log(m),
      error: (m) => console.error(m),
    },
  });
  console.log(`Abra http://127.0.0.1:${server.port()}/ e escaneie o QR.`);
  try {
    while (true) {
      const status = await waha.sessionStatus();
      if (status === "WORKING") {
        console.log("Sessão conectada (WORKING).");
        return;
      }
      console.log(`Status da sessão: ${status || "desconhecido"} — aguardando escaneio...`);
      await sleep(QR_POLL_MS);
    }
  } finally {
    await server.stop();
  }
}

async function commandStatus(): Promise<void> {
  const config = loadConfig();
  const waha = new WahaClient(config);
  try {
    console.log(`WAHA (${config.wahaSession}): status ${await waha.sessionStatus()}`);
  } catch (err) {
    console.error(`WAHA inacessível: ${err instanceof WahaError ? err.message : String(err)}`);
  }
  try {
    const res = await fetch(config.opencodeUrl);
    console.log(`OpenCode (${config.opencodeUrl}): HTTP ${res.status}`);
  } catch (err) {
    console.error(`OpenCode inacessível: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function withStore<T>(fn: (store: BridgeStore) => Promise<T> | T): Promise<void> {
  const config = loadConfig();
  const store = new BridgeStore(config.dbPath);
  try {
    await fn(store);
  } finally {
    store.close();
  }
}

export function buildCli(): Command {
  const cli = new Command();
  cli.name("wa-bridge").description("Bridge WhatsApp → OpenCode").version("0.1.0");

  cli
    .command("login")
    .description("sobe a página de QR live e aguarda a sessão conectar")
    .action(() => commandLogin());

  cli
    .command("status")
    .description("mostra status do WAHA e do OpenCode")
    .action(() => commandStatus());

  const permissions = cli.command("permissions").description("regras SEMPRE do store");
  permissions
    .command("list")
    .description("lista as regras SEMPRE")
    .action(() =>
      withStore((store) => {
        const rules = store.listAlwaysRules();
        console.log(rules.length ? rules.map((r) => `- [${r.tool}] ${r.pattern}`).join("\n") : "Nenhuma regra SEMPRE.");
      }),
    );
  permissions
    .command("revoke")
    .description("revoga regras SEMPRE que casam o padrão (glob simples)")
    .argument("<padrão>")
    .action((pattern: string) =>
      withStore((store) => {
        const removed = store.removeAlwaysRule(undefined, pattern);
        console.log(removed > 0 ? `Removidas ${removed} regra(s).` : "Nenhuma regra casou.");
      }),
    );

  return cli;
}

// Executado direto (não importado): roda a CLI.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  buildCli().parseAsync(process.argv).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
