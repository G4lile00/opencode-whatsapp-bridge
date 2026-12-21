// Tipos compartilhados — fonte de verdade: docs/architecture.md.
//
// ownership (ciclo 2): NESTE CICLO o dono deste arquivo é o dev da branch
// feat/subagentes-permissoes-config (plano docs/plans/ciclo2.md, passo A1).
// Qualquer OUTRA mudança aqui continua passando pelo GESTOR — não edite
// sem acordo.
export type PermissionMode = "ask" | "deny-all" | "allow";

export type InboundMessage = {
  id: string;
  chatJid: string;
  senderJid: string;
  fromMe: boolean;
  text: string;
  timestamp: number;
  /**
   * Mídia anexa (mídia, ciclo feat/media). Ausente = mensagem só texto.
   * `text` carrega a caption quando existe; sem caption o adapter põe um
   * rótulo default (ex.: "[imagem]"). NUNCA influencia permissões — mídia é
   * conteúdo do prompt e segue as mesmas regras de dono/chat.
   */
  media?: { mimetype: string; filename?: string; size?: number; url?: string };
  /**
   * Contexto de reply (quoted, feat/quoted-context-reply). Presente quando a
   * mensagem é uma RESPOSTA a outra mensagem do WhatsApp. `text` é o texto
   * extraído do quoted (vazio se indisponível); `hasMedia` + `mediaMimetype`
   * sinalizam mídia citada — a mídia citada NUNCA é baixada (fora de escopo),
   * vai ao prompt só como indicação textual. NUNCA influencia permissões.
   */
  quoted?: { senderJid?: string; text: string; hasMedia: boolean; mediaMimetype?: string };
};

export type OutboundMessage = {
  chatJid: string;
  text: string;
};

/** pattern estilo glob simples, ex: "git *" */
export type AlwaysRule = { tool: string; pattern: string };

export type PermissionDecision = "once" | "always" | "reject";

// Shape real do evento permission (spike A1, opencode 2.4.4):
// { id, sessionID, action, resources, save? } — sem tool/pattern/title.
//
// Ciclo 2 (spike S1): `sessionID` pode ser de sessão-FILHA (subagente via
// task tool) — o dispatcher resolve a cadeia de parentID até uma sessão
// própria antes de despachar. `originAgent` é o nome do subagente
// (`agent` em GET /api/session/{sid}, ex. "agro/coelhos") quando o pedido
// veio de descendente; ausente = sessão própria do bridge.
export type PermissionEvent = {
  permissionID: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  originAgent?: string;
};
