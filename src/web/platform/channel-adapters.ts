/** Pure codecs only. No transport, webhook authentication, XML parsing or secret storage.
 * External payloads MUST have been authenticated/decrypted and bound to the configured
 * app/tenant by a trusted transport before calling normalizeChannelMessage.
 */
export type ChannelProvider = "local" | "telegram" | "feishu" | "wecom";
export interface ChannelField { key: string; label: string; secret: boolean }
export interface ChannelDescriptor { id: ChannelProvider; name: string; available: boolean; fields: ChannelField[] }
export interface ChannelPublicConfig {
  local: Record<string, never>;
  telegram: { botUsername?: string };
  feishu: { appId?: string };
  wecom: { corpId?: string; agentId?: number };
}
export interface ChannelMessage { senderId: string; chatId: string; messageId: string; text: string }
export interface ChannelDecision { requestId: string; decision: "allow" | "deny"; text?: string }
export interface ChannelSendConfig { agentId?: number }
export interface ChannelApproval { id: string; summary: string; kind?: "agent-input" | "agent-auth" }
/** All methods are synchronous pure conversions. send/pushApproval do NOT deliver
 * anything; only the local service records/pushes the resulting local message body.
 */
export interface ChannelAdapter {
  readonly id: ChannelProvider;
  readonly available: boolean;
  receive(payloadVerified: unknown): ChannelMessage | null;
  send(chatId: string, text: string, config?: ChannelSendConfig): Record<string, unknown>;
  pushApproval(chatId: string, request: ChannelApproval, config?: ChannelSendConfig): Record<string, unknown>;
  parseReply(text: unknown): ChannelDecision | null;
}
export class ChannelAdapterError extends Error {
  constructor(readonly code: "CHANNEL_UNSUPPORTED" | "CHANNEL_INVALID_MESSAGE" | "CHANNEL_AGENT_ID_REQUIRED") {
    super(code); this.name = "ChannelAdapterError";
  }
}

const MAX_TEXT = 4096; // Local supported subset; never silently truncate a command.
const MAX_CONTENT = 32768;
const ID = /^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,255}$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const COMMAND = new RegExp("^/(allow|deny)[ \\t]+(" + UUID + ")$", "i");
const REPLY = new RegExp("^/reply[ \\t]+(" + UUID + ")[ \\t]+([\\s\\S]+)$", "i");
type Obj = Record<string, unknown>;
function object(value: unknown): Obj | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : null;
}
function id(value: unknown): string | null { return typeof value === "string" && ID.test(value) ? value : null; }
function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT && value.trim().length > 0
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) ? value : null;
}
function integerId(value: unknown, signed = false): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && (signed ? value !== 0 : value > 0) ? String(value) : null;
  return null; // Telegram wire IDs are JSON numbers, not user names or arbitrary coercions.
}
function normalized(senderId: string | null, chatId: string | null, messageId: string | null, value: unknown): ChannelMessage | null {
  const messageText = text(value);
  return senderId && chatId && messageId && messageText !== null ? { senderId, chatId, messageId, text: messageText } : null;
}

/** available means a working transport exists; external formats remain preview-only. */
export function channelCatalog(): ChannelDescriptor[] {
  const field = (key: string, label: string, secret = false): ChannelField => ({ key, label, secret });
  return [
    { id: "local", name: "Local", available: true, fields: [] },
    { id: "telegram", name: "Telegram", available: false, fields: [field("botUsername", "Bot username"), field("botToken", "Bot token", true), field("webhookSecret", "Webhook secret", true)] },
    { id: "feishu", name: "Feishu", available: false, fields: [field("appId", "App ID"), field("appSecret", "App secret", true), field("verificationToken", "Verification token", true), field("encryptKey", "Encrypt key", true)] },
    { id: "wecom", name: "WeCom", available: false, fields: [field("corpId", "Corp ID"), field("agentId", "Agent ID"), field("corpSecret", "Corp secret", true), field("token", "Callback token", true), field("encodingAESKey", "Encoding AES key", true)] },
  ];
}

/** IDs are native IDs. Dedup MUST be scoped by connection/provider + chatId + messageId.
 * In the local simulator, an authenticated Burt administrator may select a simulated
 * sender; the service binds that choice to the session. It is not external authentication.
 * This function neither authorizes a decision nor establishes a trusted sender identity.
 */
export function normalizeChannelMessage(provider: string, payloadVerified: unknown): ChannelMessage | null {
  const p = object(payloadVerified); if (!p) return null;
  switch (provider) {
    case "local": return normalized(id(p.senderId), id(p.chatId), id(p.messageId), p.text);
    case "telegram": {
      if (!Number.isSafeInteger(p.update_id) || (p.update_id as number) < 0) return null;
      const m = object(p.message), from = object(m?.from), chat = object(m?.chat);
      if (!m || !from || !chat || from.is_bot !== false || !["private", "group", "supergroup"].includes(String(chat.type))) return null;
      // Unsupported channel, anonymous/business sender and topic routing must not fall back
      // to a guessed user/chat. This minimal codec has no threadId in its output contract.
      if (m.sender_chat != null || m.business_connection_id != null || m.message_thread_id != null || m.direct_messages_topic != null) return null;
      return normalized(integerId(from.id), integerId(chat.id, true), integerId(m.message_id), m.text);
    }
    case "feishu": {
      const h = object(p.header), e = object(p.event), sender = object(e?.sender), m = object(e?.message), senderId = object(sender?.sender_id);
      if (p.schema !== "2.0" || h?.event_type !== "im.message.receive_v1" || sender?.sender_type !== "user" || m?.message_type !== "text") return null;
      if (!id(h.app_id) || !id(h.tenant_key) || !id(h.event_id) || !["p2p", "group"].includes(String(m.chat_type))) return null;
      if (sender.tenant_key != null && sender.tenant_key !== h.tenant_key) return null;
      if (typeof m.content !== "string" || m.content.length > MAX_CONTENT) return null;
      let content: Obj | null; try { content = object(JSON.parse(m.content)); } catch { return null; }
      return normalized(id(senderId?.open_id), id(m.chat_id), id(m.message_id), content?.text);
    }
    case "wecom": {
      // Object produced from authenticated/decrypted enterprise APPLICATION XML.
      // Raw XML, encrypted envelopes, smart-bot JSON and personal WeChat are unsupported.
      if (p.MsgType !== "text" || !id(p.ToUserName) || !positiveDecimal(p.AgentID)) return null;
      const sender = wecomUser(p.FromUserName), messageId = decimalString(p.MsgId);
      return normalized(sender, sender, messageId, p.Content);
    }
    default: return null;
  }
}
function decimalString(value: unknown): string | null {
  // XML MsgId can exceed JavaScript safe integer precision; its decoded value stays a string.
  return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) ? value : null;
}
function positiveDecimal(value: unknown): boolean {
  return typeof value === "number" ? Number.isSafeInteger(value) && value > 0 : typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value);
}
function wecomUser(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/.test(value) ? value : null;
}

/** Return a JSON body, never an endpoint, token, request or transport side effect.
 * Feishu transport must set receive_id_type=chat_id. WeCom requires the application's
 * public Agent ID; no safe default can be inferred from a member's UserID.
 */
export function buildChannelText(provider: string, chatId: string, value: string, options: ChannelSendConfig = {}): Record<string, unknown> {
  if (!["local", "telegram", "feishu", "wecom"].includes(provider)) throw new ChannelAdapterError("CHANNEL_UNSUPPORTED");
  const messageText = text(value);
  if (messageText === null) throw new ChannelAdapterError("CHANNEL_INVALID_MESSAGE");
  switch (provider) {
    case "local":
      if (id(chatId)) return { chatId, text: messageText };
      break;
    case "telegram":
      // Numeric string preserves a signed chat ID without accepting @username routing.
      if (/^-?[1-9][0-9]{0,15}$/.test(chatId) && Number.isSafeInteger(Number(chatId))) return { chat_id: chatId, text: messageText };
      break;
    case "feishu":
      if (/^oc_[A-Za-z0-9_-]+$/.test(chatId) && chatId.length <= 256) return { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: messageText }) };
      break;
    case "wecom":
      if (!Number.isSafeInteger(options.agentId) || (options.agentId ?? 0) <= 0) throw new ChannelAdapterError("CHANNEL_AGENT_ID_REQUIRED");
      // Conservative local subset: one member, at most 2,048 UTF-8 bytes; no broadcasts.
      if (wecomUser(chatId) && new TextEncoder().encode(messageText).length <= 2048) return { touser: chatId, msgtype: "text", agentid: options.agentId, text: { content: messageText } };
      break;
  }
  throw new ChannelAdapterError("CHANNEL_INVALID_MESSAGE");
}

/** Syntax recognition only. Caller MUST verify sender, pending request type, scope and
 * expiry, then resolve through the permission broker. /reply is an allow with reply text;
 * it is valid only for a question, never an alternative approval for a tool permission.
 */
export function parseChannelDecision(value: unknown): ChannelDecision | null {
  const commandText = text(value); if (commandText === null) return null;
  const trimmed = commandText.trim();
  const decision = COMMAND.exec(trimmed);
  if (decision) return { requestId: decision[2]!.toLowerCase(), decision: decision[1]!.toLowerCase() as "allow" | "deny" };
  const reply = REPLY.exec(trimmed);
  if (reply && text(reply[2]) !== null) return { requestId: reply[1]!.toLowerCase(), decision: "allow", text: reply[2]! };
  return null;
}

/** Exact IDs only: no display-name fallback, wildcard, substring or case folding. */
export function senderAllowed(senderId: unknown, whitelist: unknown): boolean {
  return typeof senderId === "string" && id(senderId) !== null && !senderId.startsWith("@")
    && Array.isArray(whitelist) && whitelist.some(entry => typeof entry === "string" && entry === senderId);
}

/** A single facade over the codecs, never an external channel connection. */
export function getChannelAdapter(provider: string): ChannelAdapter {
  const descriptor = channelCatalog().find(channel => channel.id === provider);
  if (!descriptor) throw new ChannelAdapterError("CHANNEL_UNSUPPORTED");
  return {
    id: descriptor.id,
    available: descriptor.available,
    receive: payloadVerified => normalizeChannelMessage(provider, payloadVerified),
    send: (chatId, value, config) => buildChannelText(provider, chatId, value, config),
    parseReply: parseChannelDecision,
    pushApproval(chatId, request, config) {
      if (!request || typeof request.id !== "string" || request.id.length !== 36
        || !new RegExp("^" + UUID + "$", "i").test(request.id) || text(request.summary) === null
        || (request.kind !== undefined && request.kind !== "agent-input" && request.kind !== "agent-auth")) {
        throw new ChannelAdapterError("CHANNEL_INVALID_MESSAGE");
      }
      const requestId = request.id.toLowerCase();
      let instruction: string;
      if (request.kind === "agent-input") {
        instruction = `Reply with /reply ${requestId} followed by your answer.\nTo decline: /deny ${requestId}`;
      } else if (request.kind === "agent-auth") {
        instruction = `Configure this agent's authentication in Burt, then recheck with /allow ${requestId}.\nNever send credentials or secrets in this chat.\nTo cancel: /deny ${requestId}`;
      } else {
        instruction = `Allow once: /allow ${requestId}\nDeny: /deny ${requestId}`;
      }
      return buildChannelText(provider, chatId, `${request.summary}\n\nRequest: ${requestId}\n${instruction}`, config);
    },
  };
}
