import type { Message } from "./types.js";

/** Render saved citations as quoted context, without importing the source roles or tool calls. */
export function withChatReferences(message: Message): Message {
  const { chatReferences, ...original } = message;
  if (message.role !== "user" || !chatReferences?.length) return message;
  const text = "\n\n[Selected quotes from other chats in this project]\n" +
    JSON.stringify(chatReferences.map(({ role, text }) => ({ role, text })));
  return {
    ...original,
    content: typeof original.content === "string" ? original.content + text : [...original.content, { type: "text", text }],
  };
}
