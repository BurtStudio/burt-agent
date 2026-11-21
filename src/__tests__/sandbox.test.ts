import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Tool } from "../core/tool.js";
import { getAllTools } from "../core/tool-registry.js";
import "../tools/index.js";
import { DEFAULT_SANDBOX, dockerArgs, guardTools, hostAllowed, normalizePolicy, scrubbedEnv } from "../web/platform/sandbox.js";

const ctx = (cwd: string) => ({ cwd, abortSignal: new AbortController().signal, getTools: () => [], getMessages: () => [], sessionData: new Map() });
const tool = (tools: Tool[], name: string) => tools.find((t) => t.name === name)!;

describe("sandbox policy", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("normalizes input and rejects bad domains and images", () => {
    const p = normalizePolicy({ mode: "container", image: "bad image!", network: "off", domains: ["GitHub.com", "not a domain", "x"], cpus: 999, commandSeconds: 1 });
    expect(p).toMatchObject({ mode: "container", image: DEFAULT_SANDBOX.image, network: "off", domains: ["github.com"], cpus: 64, commandSeconds: 5 });
    expect(normalizePolicy(null)).toEqual(DEFAULT_SANDBOX);
  });

  it("matches the domain allowlist including subdomains", () => {
    const p = normalizePolicy({ network: "allowlist", domains: ["github.com"] });
    expect(hostAllowed("https://api.github.com/x", p)).toBe(true);
    expect(hostAllowed("https://github.com.evil.io/", p)).toBe(false);
    expect(hostAllowed("not a url", p)).toBe(false);
    expect(hostAllowed("https://x.io", { ...p, network: "open" })).toBe(true);
    expect(hostAllowed("https://github.com", { ...p, network: "off" })).toBe(false);
  });

  it("drops secrets from the command environment", () => {
    const env = scrubbedEnv({ PATH: "/bin", LLM_API_KEY: "a", GITHUB_TOKEN: "b", BURT_ADMIN_PASSWORD_FILE: "c", MY_SECRET: "d", HOME: "/h" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });

  it("builds a locked-down docker command", () => {
    const a = dockerArgs("npm test", "/w", normalizePolicy({ network: "off", cpus: 1, memoryMb: 512 }));
    expect(a.join(" ")).toContain("--network none --cpus 1 --memory 512m");
    expect(a).toContain("--cap-drop");
    expect(a.slice(-3)).toEqual(["sh", "-lc", "npm test"]);
  });

  it("guards web_fetch, bash and writes", async () => {
    dir = mkdtempSync(join(tmpdir(), "burt-sbx-"));
    const labels: string[] = [];
    const p = normalizePolicy({ network: "allowlist", domains: ["example.org"], commandSeconds: 5, checkpoints: { beforeWrite: true, beforeCommand: true } });
    const tools = guardTools(getAllTools(), p, { checkpoint: async (l) => { labels.push(l); } });

    const fetched = await tool(tools, "web_fetch").call({ url: "https://evil.example.com/" }, ctx(dir));
    expect((fetched.data as { content: string }).content).toMatch(/Blocked by the sandbox policy/);

    process.env.LLM_API_KEY = "should-not-leak";
    const out = await tool(tools, "bash").call({ command: "echo ${LLM_API_KEY:-none}" }, ctx(dir));
    delete process.env.LLM_API_KEY;
    expect((out.data as { stdout: string }).stdout.trim()).toBe("none");

    const slow = await tool(tools, "bash").call({ command: "sleep 30", timeout: 600_000 }, ctx(dir));
    expect((slow.data as { stderr: string }).stderr).toMatch(/timed out/);

    await tool(tools, "file_write").call({ file_path: join(dir, "a.txt"), content: "x" }, ctx(dir));
    expect(labels[0]).toMatch(/^before: echo/);
    expect(labels.at(-1)).toMatch(/^before file_write/);
  }, 20_000);
});
