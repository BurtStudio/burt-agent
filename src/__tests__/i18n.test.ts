import { afterEach, expect, it, vi } from "vitest";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";

const root = new URL("../../", import.meta.url).pathname;
function interfaceModule(language = "ja-JP", saved: string | null = null, unavailable = false) {
  const storage = new Map(saved ? [["burt-lang", saved]] : []);
  const nodes: Array<{ dataset: Record<string, string>; textContent?: string }> = [];
  const warn = vi.fn(), events: string[] = [];
  const document = { documentElement: { lang: "" }, querySelectorAll: (selector: string) => selector === "[data-i18n]" ? nodes : [], dispatchEvent: (e: { type: string }) => events.push(e.type) };
  const source = readFileSync(join(root, "web/public/js/ja.js"), "utf8").replace("export const JA", "const JA") + "\n" +
    readFileSync(join(root, "web/public/js/i18n.js"), "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "") +
    "\n({lang,setLang,t,tr,formatText,bindI18n,translateError,LANGUAGES});";
  const api = runInNewContext(source, { navigator: { language }, document, BURT_DEV: true, console: { warn },
    CustomEvent: class { constructor(public type: string) {} },
    localStorage: { getItem: (key: string) => { if (unavailable) throw new Error("disabled"); return storage.get(key); }, setItem: (key: string, value: string) => { if (unavailable) throw new Error("disabled"); storage.set(key, value); } },
  });
  return { api, storage, nodes, document, events, warn };
}

afterEach(() => vi.restoreAllMocks());

it("detects Japanese locales and respects valid saved preferences without requiring storage", () => {
  expect(interfaceModule().api.lang()).toBe("ja");
  expect(interfaceModule("ja", "en").api.lang()).toBe("en");
  expect(interfaceModule("ja-JP", "invalid").api.lang()).toBe("ja");
  expect(interfaceModule("ja-JP", null, true).api.lang()).toBe("ja");
  expect(interfaceModule("zh-TW").api.lang()).toBe("zh-CN");
  expect(interfaceModule("fr-FR").api.lang()).toBe("en");
});

it("translates both source styles, persists changes and falls back with one development warning", () => {
  const { api, storage, warn } = interfaceModule();
  expect(api.t("nav.tasks")).toBe("タスク");
  expect(api.tr("任务", "Tasks")).toBe("タスク");
  expect(api.LANGUAGES.find((l: { id: string }) => l.id === "ja").progress).toBe("100%");
  expect(api.tr("测试未翻译", "Missing source for test")).toBe("Missing source for test");
  api.tr("测试未翻译", "Missing source for test"); expect(warn).toHaveBeenCalledTimes(1);
  api.setLang("en"); expect(api.tr("任务", "Tasks")).toBe("Tasks");
  api.setLang("zh-CN"); expect(api.t("nav.tasks")).toBe("任务");
  api.setLang("invalid"); expect(api.lang()).toBe("zh-CN");
  expect(storage.get("burt-lang")).toBe("zh-CN");
});

it("formats after translation without interpreting replacement values or recursively substituting them", () => {
  const { api } = interfaceModule();
  expect(api.formatText("{b} {a} {b}", { a: "$&", b: "{a}" })).toBe("{a} $& {a}");
  expect(api.formatText("{0} / {1} / {2}", [0, "<script>"])).toBe("0 / <script> / {2}");
  expect(api.formatText(api.tr("第 {0} 轮", "Round {0}"), [3])).toContain("3");
});

it("updates existing approval text and keeps unknown diagnostic and custom agent text intact", () => {
  const { api, nodes, document } = interfaceModule("en");
  const node = { dataset: {} as Record<string, string>, textContent: "" }; nodes.push(node);
  api.bindI18n(node, "perm.title", { tool: "file_write" });
  const english = node.textContent; api.setLang("ja");
  expect(node.textContent).not.toBe(english); expect(node.textContent).toContain("file_write");
  expect(document.documentElement.lang).toBe("ja");
  expect(api.translateError("name is required")).toBe("名前を指定してください");
  expect(api.translateError("custom provider diagnostic 123")).toBe("custom provider diagnostic 123");
  const labels = readFileSync(join(root, "web/public/js/agent-labels.js"), "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\nagentText;";
  const agentText = runInNewContext(labels, { tr: api.tr });
  const original = { id: "planner", builtin: true, name: "规划师" };
  expect(agentText(original)).toBe("計画担当"); expect(original.name).toBe("规划师");
  expect(agentText({ ...original, name: "自定义规划师" })).toBe("自定义规划师");
  expect(agentText({ ...original, builtin: false })).toBe("规划师");
  expect(agentText(undefined)).toBeUndefined();
});

it("checks every shipped source and refuses omitted table strings, unresolved calls and broken placeholders", async () => {
  const script = new URL("../../scripts/check-ja.mjs", import.meta.url).href;
  const { checkJapanese } = await import(script);
  const report = checkJapanese(root);
  expect(report.missing).toEqual([]); expect(report.unresolved).toEqual([]);
  expect(report.placeholderMismatch).toEqual([]); expect(report.errors).toEqual([]);
  const fixture = mkdtempSync(join(tmpdir(), "burt-ja-check-"));
  try {
    mkdirSync(join(fixture, "web/public/js"), { recursive: true });
    writeFileSync(join(fixture, "web/public/app.js"), "");
    writeFileSync(join(fixture, "web/public/index.html"), '<p data-i18n="base"></p>');
    writeFileSync(join(fixture, "web/public/js/i18n.js"), 'const DICT={en:{base:"Hello {name}"}};');
    writeFileSync(join(fixture, "web/public/js/ja.js"), 'export const JA={"Hello {name}":"こんにちは"};');
    writeFileSync(join(fixture, "web/public/js/page.js"), 'const rows=[["id","读取","Read"],["写入","Write","帮助","Help"]]; tr("动态",getUnknown());');
    const broken = checkJapanese(fixture);
    expect(broken.missing).toEqual(expect.arrayContaining(["Read", "Write", "Help"]));
    expect(broken.unresolved).toHaveLength(1);
    expect(broken.placeholderMismatch[0].source).toBe("Hello {name}");
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});

it("keeps mentions and proposal choices bound to agents when translations contain spaces or collide", () => {
  const { api } = interfaceModule("en");
  const source = readFileSync(join(root, "web/public/js/agent-labels.js"), "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\n({matchAgentMention,proposalChoices});";
  const { matchAgentMention, proposalChoices } = runInNewContext(source, { tr: api.tr });
  const auditor = { id: "auditor", builtin: true, name: "安全审计员" };
  for (const alias of ["Security auditor", "安全审计员", "auditor"]) {
    expect(matchAgentMention(`@${alias} check permissions`, [auditor])).toMatchObject({ agent: { id: "auditor" }, prompt: "check permissions" });
  }
  expect(matchAgentMention("@Security unrelated", [auditor])).toBeNull();
  const planner = { id: "planner", builtin: true, name: "规划师" }, custom = { id: "custom", name: "Planner" };
  const agents = { planner, custom }, events = [{ type: "message", agentId: "planner" }, { type: "message", agentId: "custom" }];
  expect(matchAgentMention("@custom implement", [planner, custom]).agent.id).toBe("custom");
  expect(matchAgentMention("@planner implement", [planner, custom]).agent.id).toBe("planner");
  expect(proposalChoices({ Planner: 1 }, events, agents)).toMatchObject([{ id: "custom" }]);
  expect(proposalChoices({}, events, agents)).toMatchObject([{ id: "planner", label: "Planner (planner)" }, { id: "custom", label: "Planner (custom)" }]);
});
