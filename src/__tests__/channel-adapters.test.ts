import { describe, expect, it } from "vitest";
import { buildChannelText, channelCatalog, getChannelAdapter, normalizeChannelMessage, parseChannelDecision, senderAllowed } from "../web/platform/channel-adapters.js";

const requestId = "99112233-4455-4677-8899-aabbccddeeff";
const telegram = () => ({ update_id: 1001, message: { message_id: 22, date: 1794182400, from: { id: 12345, is_bot: false, first_name: "Fixture" }, chat: { id: -1009876543210, type: "supergroup" }, text: "hello 日本語 中文 👋" } });
const feishu = () => ({ schema: "2.0", header: { event_id: "evt_fixture", event_type: "im.message.receive_v1", app_id: "cli_fixture", tenant_key: "tenant_fixture" }, event: { sender: { sender_type: "user", tenant_key: "tenant_fixture", sender_id: { open_id: "ou_fixture", user_id: "not_an_open_id" } }, message: { message_id: "om_fixture", chat_id: "oc_fixture", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "hello\n日本語" }) } } });
const wecom = () => ({ ToUserName: "corp_fixture", FromUserName: "member.fixture", CreateTime: "1794182400", MsgType: "text", Content: "hello", MsgId: "9007199254740993123", AgentID: "1000002" });

describe("channel format adapters", () => {
  it("advertises only a local transport and returns independent descriptors", () => {
    const all = channelCatalog();
    expect(all.map(c => [c.id, c.available])).toEqual([["local", true], ["telegram", false], ["feishu", false], ["wecom", false]]);
    expect(all.flatMap(c => c.fields.filter(f => f.secret).map(f => f.key))).toEqual(["botToken", "webhookSecret", "appSecret", "verificationToken", "encryptKey", "corpSecret", "token", "encodingAESKey"]);
    all[1]!.fields[0]!.key = "mutated";
    expect(channelCatalog()[1]!.fields[0]!.key).toBe("botUsername");
  });
  it("accepts bounded local messages without rewriting user text", () => {
    const input = { senderId: "owner-1", chatId: "local:chat-1", messageId: "message-1", text: "  /allow is quoted text\n中文  " };
    expect(normalizeChannelMessage("local", input)).toEqual(input);
    expect(normalizeChannelMessage("local", { ...input, senderId: "@owner" })).toBeNull();
  });
  it("uses Telegram numeric sender/chat/message identities and preserves negative chat IDs", () => {
    expect(normalizeChannelMessage("telegram", telegram())).toEqual({ senderId: "12345", chatId: "-1009876543210", messageId: "22", text: "hello 日本語 中文 👋" });
  });
  it("does not mistake Telegram bot, channel, edited, media, topic or unsafe integer updates for user text", () => {
    const p = telegram();
    expect(normalizeChannelMessage("telegram", { ...p, message: { ...p.message, from: { ...p.message.from, is_bot: true } } })).toBeNull();
    expect(normalizeChannelMessage("telegram", { update_id: 1001, edited_message: p.message })).toBeNull();
    expect(normalizeChannelMessage("telegram", { ...p, message: { ...p.message, text: undefined, caption: "hi", photo: [] } })).toBeNull();
    expect(normalizeChannelMessage("telegram", { ...p, message: { ...p.message, message_thread_id: 3 } })).toBeNull();
    expect(normalizeChannelMessage("telegram", { ...p, message: { ...p.message, sender_chat: { id: -100 } } })).toBeNull();
    expect(normalizeChannelMessage("telegram", { ...p, message: { ...p.message, from: { ...p.message.from, id: Number.MAX_SAFE_INTEGER + 1 } } })).toBeNull();
  });
  it("decodes Feishu content exactly once, using open_id and message_id", () => {
    expect(normalizeChannelMessage("feishu", feishu())).toEqual({ senderId: "ou_fixture", chatId: "oc_fixture", messageId: "om_fixture", text: "hello\n日本語" });
    const p = feishu(); p.event.message.content = JSON.stringify({ text: '<at user_id="all">literal input</at>' });
    expect(normalizeChannelMessage("feishu", p)?.text).toBe('<at user_id="all">literal input</at>');
  });
  it("rejects Feishu non-text, bot senders, broken content, mismatched tenant and encrypted envelopes", () => {
    const p = feishu();
    for (const content of ["{", "[]", '"hi"', '{"text":42}', "x".repeat(32769)]) {
      expect(normalizeChannelMessage("feishu", { ...p, event: { ...p.event, message: { ...p.event.message, content } } })).toBeNull();
    }
    expect(normalizeChannelMessage("feishu", { ...p, event: { ...p.event, sender: { ...p.event.sender, sender_type: "bot" } } })).toBeNull();
    expect(normalizeChannelMessage("feishu", { ...p, event: { ...p.event, sender: { ...p.event.sender, tenant_key: "other" } } })).toBeNull();
    expect(normalizeChannelMessage("feishu", { ...p, event: { ...p.event, message: { ...p.event.message, message_type: "file" } } })).toBeNull();
    expect(normalizeChannelMessage("feishu", { encrypt: "fixture-not-real-encrypted" })).toBeNull();
  });
  it("takes only decrypted WeCom application text objects and keeps large XML IDs as strings", () => {
    expect(normalizeChannelMessage("wecom", wecom())).toEqual({ senderId: "member.fixture", chatId: "member.fixture", messageId: "9007199254740993123", text: "hello" });
    expect(normalizeChannelMessage("wecom", { ...wecom(), MsgId: 9007199254740993123 })).toBeNull();
    expect(normalizeChannelMessage("wecom", { ...wecom(), MsgType: "event" })).toBeNull();
    expect(normalizeChannelMessage("wecom", { ...wecom(), FromUserName: "@all" })).toBeNull();
    expect(normalizeChannelMessage("wecom", { Encrypt: "fixture-encrypted", AgentID: "1000002" })).toBeNull();
    expect(normalizeChannelMessage("wecom", "<xml><Content>hi</Content></xml>")).toBeNull();
    expect(normalizeChannelMessage("wechat", wecom())).toBeNull();
  });
  it("rejects overlong or empty text instead of truncating it into a valid decision", () => {
    for (const invalid of ["", " \n ", "a".repeat(4097), "hello\0world"]) {
      expect(normalizeChannelMessage("local", { senderId: "a", chatId: "b", messageId: "c", text: invalid })).toBeNull();
      expect(() => buildChannelText("local", "b", invalid)).toThrow("CHANNEL_INVALID_MESSAGE");
    }
    for (const payload of [null, undefined, [], "hello", 42]) expect(normalizeChannelMessage("local", payload)).toBeNull();
  });
  it("builds platform JSON bodies without endpoints, credentials or implicit markup flags", () => {
    expect(buildChannelText("local", "room-1", "hi")).toEqual({ chatId: "room-1", text: "hi" });
    expect(buildChannelText("telegram", "-1009876543210", "<b>plain input</b>")).toEqual({ chat_id: "-1009876543210", text: "<b>plain input</b>" });
    expect(buildChannelText("feishu", "oc_fixture", "line 1\n\"line 2\"")).toEqual({ receive_id: "oc_fixture", msg_type: "text", content: '{"text":"line 1\\n\\\"line 2\\\""}' });
    expect(buildChannelText("wecom", "member.fixture", "hi", { agentId: 1000002 })).toEqual({ touser: "member.fixture", msgtype: "text", agentid: 1000002, text: { content: "hi" } });
    expect(() => buildChannelText("wecom", "member.fixture", "hi")).toThrow("CHANNEL_AGENT_ID_REQUIRED");
  });
  it("rejects guessed destinations, broadcasts, oversized WeCom bytes and unsupported channels", () => {
    expect(() => buildChannelText("telegram", "@user", "hi")).toThrow("CHANNEL_INVALID_MESSAGE");
    expect(() => buildChannelText("telegram", "9007199254740992", "hi")).toThrow("CHANNEL_INVALID_MESSAGE");
    expect(() => buildChannelText("feishu", "ou_user", "hi")).toThrow("CHANNEL_INVALID_MESSAGE");
    for (const target of ["@all", "member1|member2", "member1\nmember2"]) expect(() => buildChannelText("wecom", target, "hi", { agentId: 1 })).toThrow("CHANNEL_INVALID_MESSAGE");
    expect(() => buildChannelText("wecom", "member", "中".repeat(683), { agentId: 1 })).toThrow("CHANNEL_INVALID_MESSAGE");
    expect(() => buildChannelText("wechat", "member", "hi")).toThrow("CHANNEL_UNSUPPORTED");
  });
});

describe("channel decision syntax and exact sender allowlist", () => {
  it("requires complete explicit commands and preserves reply text", () => {
    expect(parseChannelDecision(`/allow ${requestId}`)).toEqual({ requestId, decision: "allow" });
    expect(parseChannelDecision(`/deny\t${requestId}`)).toEqual({ requestId, decision: "deny" });
    expect(parseChannelDecision(`/ALLOW ${requestId.toUpperCase()} `)).toEqual({ requestId, decision: "allow" });
    expect(parseChannelDecision(`/reply ${requestId} answer\n第二行`)).toEqual({ requestId, decision: "allow", text: "answer\n第二行" });
  });
  it("cannot treat ordinary chat, quoted commands, aliases or malformed requests as approval", () => {
    for (const input of ["允许", "allow", "yes", "/allow", `/allow ${requestId} extra`, `please /allow ${requestId}`, `> /allow ${requestId}`, `/allow@bot ${requestId}`, `/reply ${requestId}`, `/reply ${requestId}  `, "/allow short", `/allow ${requestId}\n/deny ${requestId}`, `/allow ${requestId}\0`, null, 123]) {
      expect(parseChannelDecision(input)).toBeNull();
    }
  });
  it("has no wildcard, display-name, substring, coercion or case-insensitive fallback", () => {
    expect(senderAllowed("12345", ["12345"])).toBe(true);
    expect(senderAllowed("ou_fixture", ["ou_fixture"])).toBe(true);
    expect(senderAllowed("Member", ["member"])).toBe(false);
    expect(senderAllowed("12345", [12345])).toBe(false);
    expect(senderAllowed("12345", ["*"])).toBe(false);
    expect(senderAllowed("12345", ["123"])).toBe(false);
    expect(senderAllowed("12345", [" 12345"])).toBe(false);
    expect(senderAllowed("@owner", ["@owner"])).toBe(false);
    expect(senderAllowed("12345", "12345")).toBe(false);
    expect(senderAllowed(null, [])).toBe(false);
  });
});

describe("channel adapter facade", () => {
  it("delegates receive/send/parseReply while external adapters remain unavailable", () => {
    const adapter = getChannelAdapter("telegram");
    expect(adapter.id).toBe("telegram"); expect(adapter.available).toBe(false);
    expect(adapter.receive(telegram())).toEqual(normalizeChannelMessage("telegram", telegram()));
    expect(adapter.send("12345", "hello")).toEqual(buildChannelText("telegram", "12345", "hello"));
    expect(adapter.parseReply(`/allow ${requestId}`)).toEqual({ requestId, decision: "allow" });
    expect(getChannelAdapter("local").available).toBe(true);
    expect(() => getChannelAdapter("wechat")).toThrow("CHANNEL_UNSUPPORTED");
  });
  it("formats complete UUID commands, requiring an answer for agent input and configuration for auth", () => {
    const adapter = getChannelAdapter("local");
    const ordinary = adapter.pushApproval("local:chat", { id: requestId, summary: "Allow this fixture action?" });
    expect(ordinary.text).toContain(`/allow ${requestId}`); expect(ordinary.text).toContain(`/deny ${requestId}`);
    const question = adapter.pushApproval("local:chat", { id: requestId, summary: "Which fixture?", kind: "agent-input" });
    expect(question.text).toContain(`/reply ${requestId}`); expect(question.text).not.toContain(`/allow ${requestId}`);
    const auth = adapter.pushApproval("local:chat", { id: requestId, summary: "Authentication required", kind: "agent-auth" });
    expect(auth.text).toContain("Configure this agent's authentication in Burt");
    expect(auth.text).toContain(`recheck with /allow ${requestId}`);
    expect(auth.text).toContain("Never send credentials or secrets in this chat");
    expect(auth.text).not.toContain("/reply");
  });
  it("formats WeCom approvals with explicit agent config and rejects incomplete request IDs", () => {
    const body = getChannelAdapter("wecom").pushApproval("member.fixture", { id: requestId, summary: "Fixture approval" }, { agentId: 1000002 });
    expect(body.agentid).toBe(1000002);
    expect((body.text as { content: string }).content).toContain(`/deny ${requestId}`);
    for (const id of ["short", `${requestId}\n`, `${requestId}extra`]) {
      expect(() => getChannelAdapter("local").pushApproval("room", { id, summary: "Fixture" })).toThrow("CHANNEL_INVALID_MESSAGE");
    }
  });
});
