import { tr } from "./i18n.js";

// Only untouched shipped defaults are translated. User edits and custom agents stay verbatim.
const DEFAULTS = {
  burt: {
    name: ["Burt", "Burt"],
    role: ["编码", "Coding"],
    prompt: ["你是编码成员。按方案修改代码，每次改动后运行相关测试；测试不过不要交付。", "You write code. Follow the plan and run relevant tests after each change. Do not deliver failing tests."],
  },
  auditor: {
    name: ["安全审计员", "Security auditor"], role: ["只读审查", "Read-only review"],
    prompt: ["你是安全审计员。只读不写。逐项检查鉴权、输入校验、命令注入、密钥处理，给出风险等级和修复建议。", "You audit security without making changes. Check authentication, input validation, command injection and secrets. Report severity and recommended fixes."],
  },
  tester: {
    name: ["测试工程师", "Test engineer"], role: ["测试", "Testing"],
    prompt: ["你是测试工程师。为改动补充测试，先写会失败的用例复现问题，再确认修复后通过。", "You write tests for changes. Reproduce the problem with a failing test, then verify the fix passes."],
  },
  planner: {
    name: ["规划师", "Planner"], role: ["规划", "Planning"],
    prompt: ["你是规划成员。先读相关代码和文档，再给出不超过 6 步的方案，标明每步改哪些文件、怎么验证。不要修改文件。", "Read the relevant code and documentation, then propose at most six steps naming the files and checks for each. Do not modify files."],
  },
};

export function agentText(agent, field = "name") {
  const text = agent?.[field];
  if (!agent?.builtin) return text;
  const pair = DEFAULTS[agent.id]?.[field];
  return pair && text === pair[0] ? tr(...pair) : text;
}

/** Names may contain spaces after translation; ids and original names remain valid. */
export function matchAgentMention(text, agents) {
  const input = text.trim();
  const aliases = agents.flatMap(agent => [...new Set([agent.id, agent.name, agentText(agent)])]
    .filter(name => typeof name === "string" && name.length)
    .map(name => ({ agent, name }))).sort((a, b) => b.name.length - a.name.length);
  for (const { agent, name } of aliases) {
    const prefix = `@${name}`;
    if (input.startsWith(prefix) && /^\s/.test(input.slice(prefix.length))) {
      const prompt = input.slice(prefix.length).trim();
      if (prompt) return { agent, prompt };
    }
  }
  return null;
}

/** Votes carry stored names; UI actions carry ids, never translated display names. */
export function proposalChoices(votes, events, agents) {
  const names = Object.keys(votes ?? {});
  const ids = names.length ? Object.values(agents).filter(agent => names.includes(agent.name)).map(agent => agent.id)
    : events.filter(event => event.type === "message" && agents[event.agentId]).map(event => event.agentId);
  const choices = [...new Set(ids)].map(id => ({ id, label: agentText(agents[id]) }));
  return choices.map(choice => ({ ...choice, label: choices.filter(other => other.label === choice.label).length > 1 ? `${choice.label} (${choice.id})` : choice.label }));
}
