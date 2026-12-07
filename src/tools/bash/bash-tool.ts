/**
 * Bash tool — execute shell commands.
 */

import { z } from "zod";
import { spawn } from "node:child_process";
import { buildTool } from "../../core/tool.js";
import type { ToolResult, ToolUseContext } from "../../core/tool.js";
import { registerTool } from "../../core/tool-registry.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const inputSchema = z.object({
  command: z.string().describe("The shell command to execute"),
  timeout: z
    .number()
    .int()
    .min(1000)
    .max(600_000)
    .optional()
    .describe("Timeout in milliseconds. Default: 120000 (2 minutes)"),
});

type Input = z.infer<typeof inputSchema>;

interface BashOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export const BashTool = buildTool<Input, BashOutput>({
  name: "bash",
  description: "Execute a shell command",
  inputSchema,

  prompt() {
    return `Execute a bash command in the user's shell. The command runs in the current working directory.

Use this tool for:
- Running tests, linters, type checkers
- Installing dependencies
- Git operations
- Checking system state
- Any command-line operation

Commands that take longer than the timeout will be killed. Default timeout is 120 seconds.

Avoid interactive commands that require user input. Prefer non-interactive alternatives (e.g., git commit -m "msg" instead of git commit).`;
  },

  isConcurrencySafe() {
    return false;
  },

  isReadOnly() {
    return false;
  },

  getActivityDescription(input) {
    const cmd = input.command;
    const short = cmd.length > 60 ? cmd.slice(0, 57) + "..." : cmd;
    return `Running: ${short}`;
  },

  async call(input: Input, context: ToolUseContext): Promise<ToolResult<BashOutput>> {
    const timeout = input.timeout ?? 120_000;

    const result = await executeCommand(
      input.command,
      context.cwd,
      timeout,
      context.abortSignal,
    );

    return { data: result, isError: result.exitCode !== 0 };
  },

  formatResult(output: BashOutput, _toolUseId: string): string {
    const parts: string[] = [];

    if (output.stdout) {
      parts.push(output.stdout);
    }
    if (output.stderr) {
      parts.push(`STDERR:\n${output.stderr}`);
    }

    parts.push(`Exit code: ${output.exitCode}`);

    return parts.join("\n");
  },
});

// ---------------------------------------------------------------------------
// Command execution
// ---------------------------------------------------------------------------

export function executeCommand(
  command: string,
  cwd: string,
  timeout: number,
  abortSignal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BashOutput> {
  return new Promise((resolve, reject) => {
    if (abortSignal.aborted) { resolve({ stdout: "", stderr: "[Command aborted]", exitCode: 1 }); return; }
    // Each POSIX command owns a process group, so child processes cannot keep
    // inherited stdout/stderr open after the outer shell is stopped.
    const grouped = process.platform !== "win32";
    const proc = spawn(grouped ? "/bin/bash" : "bash", ["-c", command], {
      cwd, env: { ...env }, stdio: ["ignore", "pipe", "pipe"], detached: grouped,
    });
    let stdout = "", stderr = "", settled = false;
    let reason: "aborted" | "timed out" | null = null;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const signal = (kind: NodeJS.Signals) => {
      try {
        if (grouped && proc.pid) process.kill(-proc.pid, kind);
        else if (proc.exitCode === null && proc.signalCode === null) proc.kill(kind);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    const clear = () => {
      clearTimeout(timer); clearTimeout(escalation); clearTimeout(drain);
      abortSignal.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return; settled = true; clear();
      proc.stdout.destroy(); proc.stderr.destroy(); reject(error);
    };
    const stop = (why: typeof reason) => {
      if (settled || reason) return; reason = why;
      try { signal("SIGTERM"); } catch { fail(new Error("Unable to stop the command process group")); return; }
      // ChildProcess.killed only means a signal was sent; it does not prove
      // either the child or its descendants exited.
      escalation = setTimeout(() => {
        if (settled) return;
        try { signal("SIGKILL"); } catch { fail(new Error("Unable to terminate the command process group")); return; }
        drain = setTimeout(() => fail(new Error("Command output did not close after process cleanup")), 1000);
      }, 1000);
    };
    const onAbort = () => stop("aborted");
    const timer = setTimeout(() => stop("timed out"), timeout);
    proc.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    proc.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    proc.once("error", fail);
    proc.once("close", code => {
      if (settled) return;
      // Descendants may redirect their output, allowing "close" before they
      // exit. Do not clear the escalation while an owned child can survive.
      if (reason && grouped) {
        try { signal("SIGKILL"); } catch { fail(new Error("Unable to terminate the command process group")); return; }
      }
      settled = true; clear();
      if (reason) stderr += `\n[Command ${reason}]`;
      const maxLen = 100_000;
      resolve({ stdout: stdout.length > maxLen ? stdout.slice(-maxLen) + "\n[truncated]" : stdout,
        stderr: stderr.length > maxLen ? stderr.slice(-maxLen) + "\n[truncated]" : stderr,
        exitCode: reason ? 1 : code ?? 1 });
    });
    abortSignal.addEventListener("abort", onAbort, { once: true });
    if (abortSignal.aborted) onAbort();
  });
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

registerTool(BashTool);
