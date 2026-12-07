/** Server-only A2A authentication headers, independent of exported Agent JSON. */
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { SecretBox } from "./provider-store.js";

export class A2ACredentialError extends Error {
  constructor(message: string) { super(message); this.name = "A2ACredentialError"; }
}

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN = new Set([
  "host", "cookie", "set-cookie", "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "expect",
  "content-length", "content-type", "accept", "accept-encoding", "a2a-version", "origin", "referer",
  "__proto__", "constructor", "prototype",
]);
class HeaderValidationError extends Error {}
const MAX_HEADERS = 8, MAX_VALUE_BYTES = 4096, MAX_TOTAL_BYTES = 16 * 1024;

function owner(value: string): string {
  if (typeof value !== "string" || !AGENT_ID.test(value)) throw new A2ACredentialError("Invalid A2A agent identifier");
  return value;
}

/** The exact origin to which a stored header set is bound; path is not authority. */
export function a2aOrigin(endpoint: string): string {
  if (typeof endpoint !== "string" || !endpoint || endpoint.length > 2048 || /[\x00-\x20\x7f?#]/.test(endpoint)) {
    throw new A2ACredentialError("A2A endpoint must be an HTTP(S) URL without credentials, query or fragment");
  }
  let url: URL;
  try {
    url = new URL(endpoint);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new Error();
  } catch {
    throw new A2ACredentialError("A2A endpoint must be an HTTP(S) URL without credentials, query or fragment");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, ""), ip = host.replace(/^\[|\]$/g, "");
  // WHATWG URL canonicalizes numeric IPv4 and compressed/mapped IPv6 forms.
  if (/^169\.254\./.test(ip) || ip === "fd00:ec2::254" || /^::ffff:a9fe:/.test(ip)
    || ["metadata.google.internal", "instance-data", "instance-data.ec2.internal"].includes(host)) {
    throw new A2ACredentialError("A2A cloud metadata addresses are blocked");
  }
  // Block RFC 1918 private networks to prevent SSRF against internal infrastructure.
  if (/^10\./.test(ip)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    || /^192\.168\./.test(ip)
    || ip === "0.0.0.0"
    || /^f[cd][0-9a-f]{2}:/i.test(ip)
    || /^::ffff:(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/i.test(ip)) {
    throw new A2ACredentialError("A2A private network addresses are blocked");
  }
  return url.origin;
}

/** Also used at send time: old encrypted credentials cannot bypass this rule. */
export function assertA2AAuthentication(endpoint: string, headers: Record<string, string>): void {
  const url = new URL(a2aOrigin(endpoint)), host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (Object.keys(headers).length && url.protocol === "http:" && host !== "localhost" && host !== "[::1]" && !/^127(?:\.\d{1,3}){3}$/.test(host)) {
    throw new A2ACredentialError("A2A authentication requires HTTPS except on loopback addresses");
  }
}

/** Returns a new normalized map. Empty object means explicitly clear authentication. */
export function validateA2AHeaders(raw: unknown): Record<string, string> {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HeaderValidationError("A2A authentication headers must be an object");
    const prototype = Object.getPrototypeOf(raw);
    if (prototype !== Object.prototype && prototype !== null) throw new HeaderValidationError("A2A authentication headers must be a plain object");
    if (Object.getOwnPropertySymbols(raw).length) throw new HeaderValidationError("Invalid A2A authentication header name");
    const descriptors = Object.getOwnPropertyDescriptors(raw);
    const keys = Object.keys(descriptors);
    if (keys.length > MAX_HEADERS) throw new HeaderValidationError("A2A authentication supports at most 8 headers");
    const names = new Set<string>(), entries: [string, string][] = [];
    let bytes = 0;
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!HEADER_NAME.test(key) || key.length > 128 || !descriptor.enumerable || !("value" in descriptor)) throw new HeaderValidationError("Invalid A2A authentication header name or value");
      const name = key.toLowerCase();
      if (FORBIDDEN.has(name) || name.startsWith("proxy-") || name.startsWith("sec-")) throw new HeaderValidationError("A reserved transport header cannot be used for A2A authentication");
      if (names.has(name)) throw new HeaderValidationError("Duplicate A2A authentication header names");
      const value: unknown = descriptor.value;
      // Native fetch headers are byte strings: permit HTAB/SP and visible
      // Latin-1, but never CR/LF/NUL, DEL or other control characters.
      if (typeof value !== "string" || !value.trim() || /[\x00-\x08\x0a-\x1f\x7f\u0100-\uffff]/.test(value)) throw new HeaderValidationError("Invalid A2A authentication header value");
      const length = Buffer.byteLength(value, "utf8");
      if (length > MAX_VALUE_BYTES) throw new HeaderValidationError("An A2A authentication header exceeds 4096 bytes");
      bytes += Buffer.byteLength(name, "utf8") + length;
      if (bytes > MAX_TOTAL_BYTES) throw new HeaderValidationError("A2A authentication headers exceed 16 KiB");
      names.add(name); entries.push([name, value]);
    }
    return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  } catch (error) {
    if (error instanceof HeaderValidationError) throw new A2ACredentialError(error.message);
    // Do not forward getter/proxy/other errors that may contain input values.
    throw new A2ACredentialError("Invalid A2A authentication headers");
  }
}

interface Statement { run(...values: unknown[]): unknown; get(...values: unknown[]): unknown }
interface Database { exec(sql: string): void; prepare(sql: string): Statement; close(): void }
interface StoredHeaders { allowed_origin: unknown; sealed_headers: unknown }
export interface A2ACredentialView { configured: boolean; headerNames: string[] }
const context = (agentId: string, origin: string) => JSON.stringify(["burt:a2a-headers", 1, agentId, origin]);

export class A2ACredentialStore {
  private closed = false;
  private constructor(private readonly db: Database, private readonly secrets: SecretBox) {}

  static async open(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<A2ACredentialStore> {
    let db: Database | undefined;
    try {
      const specifier = "node:sqlite";
      const { DatabaseSync } = await import(specifier) as { DatabaseSync: new (path: string) => Database };
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const file = join(dataDir, "agent-credentials.db");
      if (existsSync(file)) {
        const info = lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error();
      }
      const secrets = SecretBox.open(dataDir, env);
      db = new DatabaseSync(file);
      chmodSync(file, 0o600);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("CREATE TABLE IF NOT EXISTS a2a_credentials (agent_id TEXT PRIMARY KEY, allowed_origin TEXT NOT NULL, sealed_headers TEXT NOT NULL, updated_at INTEGER NOT NULL)");
      return new A2ACredentialStore(db, secrets);
    } catch {
      try { db?.close(); } catch { /* The original failure remains sanitized. */ }
      throw new A2ACredentialError("A2A authentication storage is unavailable");
    }
  }

  private ready(): void {
    if (this.closed) throw new A2ACredentialError("A2A authentication storage is closed");
  }
  private row(agentId: string): StoredHeaders | null {
    this.ready();
    try { return this.db.prepare("SELECT allowed_origin, sealed_headers FROM a2a_credentials WHERE agent_id = ?").get(agentId) as StoredHeaders | undefined ?? null; }
    catch { throw new A2ACredentialError("A2A authentication storage is unavailable"); }
  }

  set(agentId: string, endpoint: string, headers: Record<string, string>): void {
    this.ready();
    const id = owner(agentId), origin = a2aOrigin(endpoint), normalized = validateA2AHeaders(headers);
    assertA2AAuthentication(endpoint, normalized);
    if (!Object.keys(normalized).length) { this.delete(id); return; }
    try {
      const sealed = this.secrets.seal(JSON.stringify(normalized), context(id, origin));
      this.db.prepare("INSERT INTO a2a_credentials (agent_id, allowed_origin, sealed_headers, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET allowed_origin = excluded.allowed_origin, sealed_headers = excluded.sealed_headers, updated_at = excluded.updated_at")
        .run(id, origin, sealed, Date.now());
    } catch { throw new A2ACredentialError("Could not save A2A authentication"); }
  }

  view(agentId: string, endpoint: string): A2ACredentialView {
    const id = owner(agentId);
    let origin: string;
    // A legacy blocked endpoint must remain editable in the agent list.
    try { origin = a2aOrigin(endpoint); } catch { return { configured: false, headerNames: [] }; }
    const row = this.row(id);
    if (!row || row.allowed_origin !== origin) return { configured: false, headerNames: [] };
    try {
      const headers = this.decrypt(id, origin, row), headerNames = Object.keys(headers);
      assertA2AAuthentication(endpoint, headers);
      return { configured: headerNames.length > 0, headerNames };
    } catch { return { configured: false, headerNames: [] }; }
  }

  /** Only the server's transport receives values. Other origins get no credentials. */
  resolve(agentId: string, endpoint: string): Record<string, string> {
    const id = owner(agentId), origin = a2aOrigin(endpoint), row = this.row(id);
    if (!row || row.allowed_origin !== origin) return {};
    const headers = this.decrypt(id, origin, row); assertA2AAuthentication(endpoint, headers); return headers;
  }

  private decrypt(agentId: string, origin: string, row: StoredHeaders): Record<string, string> {
    try {
      if (typeof row.sealed_headers !== "string" || row.sealed_headers.length > 64 * 1024) throw new Error();
      return validateA2AHeaders(JSON.parse(this.secrets.open(row.sealed_headers, context(agentId, origin))));
    } catch { throw new A2ACredentialError("Stored A2A authentication is unavailable"); }
  }

  delete(agentId: string): void {
    this.ready(); const id = owner(agentId);
    try { this.db.prepare("DELETE FROM a2a_credentials WHERE agent_id = ?").run(id); }
    catch { throw new A2ACredentialError("Could not remove A2A authentication"); }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); }
    catch { throw new A2ACredentialError("Could not close A2A authentication storage"); }
  }
}
