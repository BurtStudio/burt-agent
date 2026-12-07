import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { BashTool, executeCommand } from "../tools/bash/bash-tool.js";
import { guardTools, DEFAULT_SANDBOX } from "../web/platform/sandbox.js";
import { runToolUse } from "../core/tool-executor.js";

const dirs: string[] = [];
const shellQuote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("does not launch a command that was cancelled before execution", async () => {
  const dir = mkdtempSync(join(tmpdir(), "burt-cancel-before-")); dirs.push(dir);
  const abort = new AbortController(); abort.abort();
  const result = await executeCommand("echo must-not-run > created.txt", dir, 1000, abort.signal);
  expect(result.exitCode).not.toBe(0); expect(existsSync(join(dir, "created.txt"))).toBe(false);
});

it.skipIf(process.platform === "win32")("normal commands still return stdout and their actual exit code", async () => {
  const result = await executeCommand("printf public-result; exit 7", tmpdir(), 1000, new AbortController().signal);
  expect(result).toMatchObject({ stdout: "public-result", exitCode: 7 });
});

it.skipIf(process.platform === "win32").each([false, true])("reports failed commands as tool errors (sandbox=%s)", async (guarded) => {
  const tools = guarded ? guardTools([BashTool], DEFAULT_SANDBOX) : [BashTool];
  const ctx = { cwd: tmpdir(), abortSignal: new AbortController().signal, getTools: () => tools, getMessages: () => [], sessionData: new Map() };
  const call = (command: string) => runToolUse({ type: "tool_use", name: "bash", id: "status", input: { command } }, tools, ctx);
  expect(await call("printf fixture; exit 7")).toMatchObject({ isError: true, content: "fixture\nExit code: 7" });
  expect(await call("exit 0")).toMatchObject({ isError: false, content: "Exit code: 0" });
});

it.skipIf(process.platform === "win32").each([false, true].flatMap(guarded => ["waiting shell", "exited shell", "redirected output", "timeout"].map(mode => ({ guarded, mode }))))("cleans a resistant descendant ($mode, sandbox=$guarded) without killing unrelated processes", async ({ mode, guarded }) => {
  const dir = mkdtempSync(join(tmpdir(), "burt-cancel-")); dirs.push(dir);
  const script = join(dir, "child.cjs"), pidFile = join(dir, "child.pid");
  writeFileSync(script, `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[2],String(process.pid));setInterval(()=>{},1000);`);
  const abort = new AbortController();
  const sentinel = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  const command = `${shellQuote(process.execPath)} ${shellQuote(script)} ${shellQuote(pidFile)}${mode === "redirected output" ? " >/dev/null 2>&1" : ""} &${mode === "exited shell" ? "" : " wait"}`;
  const timeout = mode === "timeout" ? 1000 : 30_000;
  const running = guarded
    ? guardTools([BashTool], DEFAULT_SANDBOX)[0]!.call({ command, timeout }, { cwd: dir, abortSignal: abort.signal, getTools: () => [], getMessages: () => [], sessionData: new Map() }).then(r => r.data as { exitCode: number })
    : executeCommand(command, dir, timeout, abort.signal);
  let pid: number | undefined;
  try {
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await pause(20);
    expect(existsSync(pidFile)).toBe(true); pid = Number(readFileSync(pidFile, "utf8"));
    if (mode !== "timeout") abort.abort();
    const result = await Promise.race([running, pause(4500).then(() => null)]);
    expect(result, "cancel must finish after descendants close their pipes").not.toBeNull();
    for (let i = 0; i < 50 && alive(pid); i++) await pause(20);
    expect(alive(pid), "owned descendant must be gone").toBe(false);
    expect(result!.exitCode).not.toBe(0);
    expect(alive(sentinel.pid!)).toBe(true);
  } finally {
    // Only the PID created by this fixture is eligible for test cleanup.
    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    await running.catch(() => {});
    if (sentinel.exitCode === null && sentinel.signalCode === null) { const exited = new Promise(resolve => sentinel.once("exit", resolve)); sentinel.kill("SIGKILL"); await exited; }
  }
}, 10_000);
