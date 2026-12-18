// Cleanup de permissões órfãs no boot (incidente 2026-12-18, decisão de
// produto do Vicente): se o bridge reinicia com permissão pendente no
// servidor OpenCode, o request fica ÓRFÃO (ninguém vai respondê-lo — o
// handler novo nunca viu o permission.asked) e a sessão trava em busy.
//
// Default seguro (fail-closed): no boot, para cada sessão própria
// (persistida no SQLite e re-marcada via markOwnSession), consultar as
// permissões pendentes (GET /api/session/{sid}/permission) e respondê-las
// com reject usando o mesmo POST /permission/{rid}/reply do fluxo normal.
//
// O boot NUNCA quebra por aqui: falha do endpoint (servidor antigo sem a
// rota, erro de rede, erro no reply) degrada com warn e segue.
import type { PermissionDecision } from "./types.js";

/** Recursos do cliente OpenCode necessários para o cleanup (OpencodeHttpClient). */
export interface OrphanPermissionClient {
  /** Registra a sessão como própria (filtro do stream SSE global). */
  markOwnSession?(sessionID: string): void;
  /** GET /api/session/{sid}/permission — pendências da sessão. */
  listPendingPermissions(sessionID: string): Promise<Array<{ id: string }>>;
  /** POST /api/session/{sid}/permission/{rid}/reply {decision}. */
  respondPermission(sessionID: string, permissionID: string, decision: PermissionDecision): Promise<void>;
}

export type OrphanLogger = { warn: (obj: unknown, msg: string) => void };

/**
 * Para cada sessão própria: rejeita TODAS as permissões pendentes no
 * servidor OpenCode. Nunca lança — qualquer falha de um item degrada com
 * warn e o boot segue.
 */
export async function rejectOrphanPermissions(deps: {
  opencode: OrphanPermissionClient;
  /** Sessões do bridge (store.listSessions() — re-marcadas no boot). */
  sessions: ReadonlyArray<{ sessionId: string }>;
  logger?: OrphanLogger;
}): Promise<void> {
  const { opencode, logger } = deps;
  for (const { sessionId: sessionID } of deps.sessions) {
    try {
      opencode.markOwnSession?.(sessionID);
      const pendings = await opencode.listPendingPermissions(sessionID);
      for (const pending of pendings) {
        try {
          await opencode.respondPermission(sessionID, pending.id, "reject");
          logger?.warn(
            { sessionID, permissionID: pending.id },
            "permissão órfã rejeitada no boot (sessão sem dono ao reiniciar — fail-closed)",
          );
        } catch (err) {
          logger?.warn(
            { err, sessionID, permissionID: pending.id },
            "falha ao rejeitar permissão órfã no boot — seguindo",
          );
        }
      }
    } catch (err) {
      logger?.warn(
        { err, sessionID },
        "não foi possível consultar permissões pendentes no boot — seguindo",
      );
    }
  }
}
