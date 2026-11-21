/** Pure GitHub label-event parsing and exact-byte signature checks; no network or execution. */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface GitHubLabelEvent {
  repository: string;
  number: number;
  subject: "issue" | "pr";
  label: string;
  title: string;
  body: string;
  url: string;
  sender: string;
}
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export const GITHUB_EVENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export function canonicalGitHubRepository(value: unknown): string | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(value)) return null;
  const name = value.split("/")[1];
  return name === "." || name === ".." ? null : value.toLowerCase();
}
function clip(value: string, limit: number): string {
  let text = value.slice(0, limit);
  if (text.length < value.length && /[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
  return text;
}

export function verifyGitHubSignature(raw: Buffer, signature: string, secret: string): boolean {
  if (!Buffer.isBuffer(raw) || typeof signature !== "string" || typeof secret !== "string" || !secret || Buffer.byteLength(secret) > 4096 || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) return false;
  try {
    const expected = createHmac("sha256", secret).update(raw).digest();
    const supplied = Buffer.from(signature.slice(7), "hex");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  } catch { return false; }
}

/** Label/repository/number are identities and never truncated; descriptive text is bounded. */
export function parseGitHubLabelEvent(eventHeader: string, body: unknown, now = Date.now(), maxAge = GITHUB_EVENT_MAX_AGE_MS): GitHubLabelEvent | null {
  try {
    if ((eventHeader !== "issues" && eventHeader !== "pull_request") || !plain(body) || body.action !== "labeled" || !plain(body.repository) || !plain(body.label)) return null;
    const repository = canonicalGitHubRepository(body.repository.full_name);
    const label = body.label.name;
    if (!repository || typeof label !== "string" || !label.trim() || label.length > 100 || /[\x00-\x1f\x7f]/.test(label)) return null;
    const subject = eventHeader === "issues" ? "issue" : "pr";
    const target = subject === "issue" ? body.issue : body.pull_request;
    if (!plain(target) || (subject === "issue" && Object.prototype.hasOwnProperty.call(target, "pull_request"))) return null;
    if (typeof target.updated_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(target.updated_at)) return null;
    const updated = Date.parse(target.updated_at), canonical = target.updated_at.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction = "") => `.${fraction.padEnd(3, "0")}Z`);
    if (!Number.isFinite(updated) || new Date(updated).toISOString() !== canonical || now - updated > Math.min(maxAge, GITHUB_EVENT_MAX_AGE_MS) || updated - now > 5 * 60 * 1000) return null;
    const number = target.number ?? (subject === "pr" ? body.number : undefined);
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || (body.number !== undefined && body.number !== number)) return null;
    if (typeof target.title !== "string" || !target.title.trim() || (target.body !== undefined && target.body !== null && typeof target.body !== "string")) return null;
    let sender = "";
    if (body.sender !== undefined) {
      if (!plain(body.sender) || typeof body.sender.login !== "string" || !body.sender.login.trim() || body.sender.login.length > 100 || /[\x00-\x1f\x7f]/.test(body.sender.login)) return null;
      sender = body.sender.login;
    }
    return {
      repository, number, subject, label, title: clip(target.title, 500), body: clip(typeof target.body === "string" ? target.body : "", 12_000),
      url: `https://github.com/${repository}/${subject === "pr" ? "pull" : "issues"}/${number}`, sender,
    };
  } catch { return null; }
}
