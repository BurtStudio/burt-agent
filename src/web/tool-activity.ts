export type ToolActivity = "command" | "listFiles" | "read" | "search" | "write" | "fetch";
export type ToolDisplayDetail = { text: string; truncated?: true } | { redacted: true };

const maxDetailLength = 8192;
const credentialName = /(?:password|passwd|passphrase|token|secret|api[_-]?key|private[_-]?key|access[_-]?key)$/i;
const credentialValue = /(?:\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:|\bhttps?:\/\/[^\s/@]+@|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[a-z0-9]{15,}|github_pat_[a-z0-9_]{15,}|sk-[a-z0-9_-]{16,}|AKIA[A-Z0-9]{16})\b)/i;

/** Only project-chat display data. Never include write bodies, search expressions, or request URLs. */
export function toolDisplayDetail(name: string, input: Record<string, unknown>): ToolDisplayDetail | undefined {
  const value = name === "bash" ? input.command
    : ["file_read", "file_write", "file_edit"].includes(name) ? input.file_path
    : name === "glob" ? input.path ?? input.pattern
    : name === "grep" ? input.path
    : undefined;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const prefix = value.slice(0, maxDetailLength);
  const names = prefix.matchAll(/(?:^|[?&;\s'"])([\w-]+)\s*=|(?:^|\s)--([\w-]+)(?=\s|=)/g);
  for (const [, assignment, option] of names) {
    if (credentialName.test(assignment ?? option)) return { redacted: true };
  }
  if (credentialValue.test(prefix) || (name === "bash" && /\bcurl\b[\s\S]*?\s(?:-u|-b|--user|--cookie)(?:\s|=)/.test(prefix))) return { redacted: true };
  return value.length > maxDetailLength ? { text: prefix.replace(/[\ud800-\udbff]$/, ""), truncated: true } : { text: value };
}

/** A display label chosen from known actions. Never includes command arguments or paths. */
export function toolActivity(name: string, input: Record<string, unknown>): ToolActivity | undefined {
  switch (name) {
    case "glob": return "listFiles";
    case "file_read": return "read";
    case "grep": return "search";
    case "file_write":
    case "file_edit": return "write";
    case "web_fetch": return "fetch";
    case "bash": return commandActivity(input.command);
  }
}

export function commandActivity(value: unknown): ToolActivity {
  if (typeof value !== "string" || /[;&|<>`\r\n()]|\$\{/.test(value)) return "command";
  const command = value.trim();
  if (/^(?:(?:\/usr)?\/bin\/)?(?:ls|tree)(?:\s|$)/.test(command) || /^rg\s+--files(?:\s|$)/.test(command)) return "listFiles";
  if (/^(?:(?:\/usr)?\/bin\/)?(?:cat|head|tail)(?:\s|$)/.test(command)) return "read";
  if (/^(?:(?:\/usr)?\/bin\/)?(?:rg|grep)(?:\s|$)/.test(command)) return "search";
  return "command";
}
