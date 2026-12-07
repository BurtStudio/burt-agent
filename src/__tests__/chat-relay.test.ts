import { describe, expect, it } from "vitest";
import { matchChatTargets, readChatQuestion } from "../web/chat-relay.js";

describe("cross-chat questions", () => {
  it.each([
    ["帮我问一下「发布准备」聊天，验收到哪了？", "发布准备", "验收到哪了？"],
    ["请帮我问问发布准备那个对话：测试过了吗？", "发布准备", "测试过了吗？"],
    ['Ask the "Release prep" chat: What passed?', "Release prep", "What passed?"],
    ["「リリース準備」のチャットに聞いて：進捗は？", "リリース準備", "進捗は？"],
  ])("reads %s as a target and a question", (text, name, question) => {
    expect(readChatQuestion(text)).toEqual({ name, question });
  });

  it("leaves ordinary questions and quoted dialogue alone", () => {
    expect(readChatQuestion("问一下，安装包在哪？")).toBeNull();
    expect(readChatQuestion("「发布准备」这几个字如何翻译？")).toBeNull();
    expect(readChatQuestion("Write a test for the chat tool")).toBeNull();
  });

  it("prioritizes exact and normalized titles and preserves ambiguity", () => {
    const rows = ["Release notes", "Release", "Ｒｅｌｅａｓｅ"].map((title, i) => ({ id: String(i), title, updatedAt: i, messages: 1 }));
    expect(matchChatTargets(rows, " release ").map(row => row.id)).toEqual(["1", "2"]);
    expect(matchChatTargets(rows, "release n").map(row => row.id)).toEqual(["0"]);
  });
});
