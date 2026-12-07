/**
 * Model providers and their API keys for the web UI.
 *
 * - Presets cover Anthropic and OpenAI-compatible services; users can add any
 *   other OpenAI-compatible endpoint.
 * - A key can be stored encrypted on the server (AES-256-GCM), read from an
 *   environment variable, or read from a private key file. The full key never
 *   leaves the server: views only carry the last four characters.
 * - Settings live in SQLite (node:sqlite) next to the session database.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ProviderKind = "anthropic" | "openai";
export type KeySource = "stored" | "env" | "file" | "none";
export interface ModelSelection { providerId: string; model: string }

export interface ProviderPreset {
  id: string;
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  envName: string;
  needsKey: boolean;
}

export const PRESETS: ProviderPreset[] = [
  { id: "anthropic", kind: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com", envName: "ANTHROPIC_API_KEY", needsKey: true },
  { id: "openai", kind: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", envName: "OPENAI_API_KEY", needsKey: true },
  { id: "deepseek", kind: "openai", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", envName: "DEEPSEEK_API_KEY", needsKey: true },
  { id: "openrouter", kind: "openai", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", envName: "OPENROUTER_API_KEY", needsKey: true },
  { id: "dashscope", kind: "openai", name: "通义千问", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", envName: "DASHSCOPE_API_KEY", needsKey: true },
  { id: "ollama", kind: "openai", name: "Ollama", baseUrl: "http://localhost:11434/v1", envName: "OLLAMA_API_KEY", needsKey: false },
];

const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{1,40}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

export interface ProviderRecord {
  id: string;
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  keySource: KeySource;
  /** Env var name or file path, depending on keySource. */
  keyRef: string;
  last4: string;
  models: string[];
  defaultModel: string;
  updatedAt: number;
}

/** What the browser may see about a provider. */
export interface ProviderView {
  id: string;
  kind: ProviderKind;
  name: string;
  baseUrl: string;
  preset: boolean;
  needsKey: boolean;
  envName: string;
  configured: boolean;
  keySource: KeySource;
  keyRef: string;
  keyHint: string;
  models: string[];
  defaultModel: string;
}

export interface ProviderUpdate {
  name?: string;
  baseUrl?: string;
  keySource?: KeySource;
  apiKey?: string;
  keyRef?: string;
  models?: string[];
  defaultModel?: string;
}

export class ProviderError extends Error {}

// ---------------------------------------------------------------- secrets

export class SecretBox {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new ProviderError("Secret key must be 32 bytes");
  }

  /** Load the master key from BURT_SECRET_KEY_FILE, or create one (0600) in the data dir. */
  static open(dataDir: string, env: NodeJS.ProcessEnv = process.env): SecretBox {
    const fromEnv = env.BURT_SECRET_KEY_FILE;
    const path = fromEnv && fromEnv.trim() ? fromEnv : join(dataDir, "secret.key");
    if (!existsSync(path)) {
      if (fromEnv) throw new ProviderError("BURT_SECRET_KEY_FILE does not exist");
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const temporary = join(dataDir, `.secret-${randomBytes(12).toString("hex")}`);
      try {
        writeFileSync(temporary, randomBytes(32).toString("base64") + "\n", { mode: 0o600, flag: "wx" });
        try { linkSync(temporary, path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      } finally { rmSync(temporary, { force: true }); }
    }
    const raw = readPrivateFile(path).trim();
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
    return new SecretBox(key);
  }

  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
  }

  open(sealed: string, context: string): string {
    const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64"));
    if (!iv || !tag || !body) throw new ProviderError("Stored key is corrupted");
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  }
}

/** Read a small private regular file (no symlink, not group/world readable). */
export function readPrivateFile(path: string, limit = 4096): string {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile()) throw new ProviderError("Key file must be a regular file");
  if ((st.mode & 0o077) !== 0) throw new ProviderError("Key file must not be readable by group or others (chmod 600)");
  if (st.size > limit) throw new ProviderError("Key file is too large");
  const fd = openSync(path, "r");
  try {
    if (fstatSync(fd).size > limit) throw new ProviderError("Key file is too large");
    const buf = Buffer.alloc(limit);
    const n = readSync(fd, buf, 0, limit, 0);
    return buf.subarray(0, n).toString("utf8").replace(/\r?\n$/, "");
  } finally {
    closeSync(fd);
  }
}

const last4 = (key: string) => (key.length >= 8 ? key.slice(-4) : "");

// ---------------------------------------------------------------- store

interface Statement { run(...p: unknown[]): unknown; get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[]; }
interface Database { exec(sql: string): void; prepare(sql: string): Statement; close(): void; }

export class ProviderStore {
  private readonly db: Database;
  private readonly secrets: SecretBox;

  private constructor(db: Database, secrets: SecretBox, private readonly env: NodeJS.ProcessEnv) {
    this.db = db;
    this.secrets = secrets;
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(
      "CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, " +
        "base_url TEXT NOT NULL, key_source TEXT NOT NULL, key_ref TEXT NOT NULL DEFAULT '', sealed_key TEXT, " +
        "last4 TEXT NOT NULL DEFAULT '', models TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL)",
    );
    db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  static async open(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<ProviderStore> {
    const specifier = "node:sqlite";
    const { DatabaseSync } = (await import(specifier)) as { DatabaseSync: new (path: string) => Database };
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, "settings.db");
    const db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      return new ProviderStore(db, SecretBox.open(dataDir, env), env);
    } catch (error) { db.close(); throw error; }
  }

  close(): void {
    this.db.close();
  }

  private row(id: string): (ProviderRecord & { sealed: string | null }) | null {
    const r = this.db.prepare("SELECT * FROM providers WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id), kind: r.kind as ProviderKind, name: String(r.name), baseUrl: String(r.base_url),
      keySource: r.key_source as KeySource, keyRef: String(r.key_ref ?? ""), last4: String(r.last4 ?? ""),
      models: safeList(r.models), defaultModel: String(r.default_model ?? ""), updatedAt: Number(r.updated_at),
      sealed: (r.sealed_key as string | null) ?? null,
    };
  }

  private allRows(): ProviderRecord[] {
    const ids = (this.db.prepare("SELECT id FROM providers ORDER BY updated_at").all() as { id: string }[]).map((r) => r.id);
    return ids.map((id) => this.row(id)!).filter(Boolean);
  }

  getSetting(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return r ? r.value : null;
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  private selection(key: string): ModelSelection | null {
    const raw = this.getSetting(key);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as ModelSelection;
      return typeof value?.providerId === "string" && typeof value.model === "string" && this.get(value.providerId)?.configured ? value : null;
    } catch { return null; }
  }

  private legacyDefault(): ModelSelection | null {
    const providerId = this.getSetting("default_provider");
    const provider = providerId ? this.get(providerId) : null;
    return provider?.configured ? { providerId: provider.id, model: provider.defaultModel } : null;
  }

  sharedDefault(): ModelSelection | null {
    return this.selection("shared_model") ?? this.legacyDefault();
  }

  defaultModel(projectId?: string): ModelSelection | null {
    return projectId ? this.selection(`project_model:${projectId}`) ?? this.sharedDefault() : this.legacyDefault();
  }

  setModel(selection: ModelSelection, projectId?: string, forAll = false): void {
    const model = clean(selection.model, 200);
    if (!model || !this.get(selection.providerId)?.configured) throw new ProviderError("Configure this provider before making it the default");
    if (!projectId) {
      this.save(selection.providerId, { defaultModel: model });
      this.setSetting("default_provider", selection.providerId);
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.sharedDefault();
      const value = { providerId: selection.providerId, model };
      if (forAll || !this.selection("shared_model")) {
        this.setSetting("shared_model", JSON.stringify(forAll || !current ? value : current));
      }
      if (!forAll) this.setSetting(`project_model:${projectId}`, JSON.stringify(value));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Carry forward a legacy project catalog once, without replacing any shared provider. */
  importProject(local: ProviderStore, id: string, name: string): Record<string, string> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const marker = `provider_import:${id}`;
      const previous = this.getSetting(marker);
      if (previous) {
        const names = JSON.parse(previous) as Record<string, string>;
        this.db.exec("COMMIT");
        return names;
      }
      const names: Record<string, string> = Object.create(null);
      for (const row of local.allRows()) {
        if (!local.get(row.id)?.configured) continue;
        let nextId = row.id;
        if (this.row(nextId)) {
          const stem = `imported-${id.replace(/-/g, "").slice(0, 10)}-${row.id.slice(0, 15)}`;
          nextId = stem;
          for (let suffix = 2; this.row(nextId); suffix++) nextId = `${stem}-${suffix}`;
        }
        const saved = local.row(row.id)!;
        const sealed = saved.sealed ? this.secrets.seal(local.secrets.open(saved.sealed, saved.id), nextId) : null;
        const label = nextId === row.id ? row.name : `${row.name} · ${name}`.slice(0, 60);
        this.db.prepare(
          "INSERT INTO providers (id, kind, name, base_url, key_source, key_ref, sealed_key, last4, models, default_model, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(nextId, row.kind, label, row.baseUrl, row.keySource, row.keyRef, sealed, row.last4, JSON.stringify(row.models), row.defaultModel, Date.now());
        names[row.id] = nextId;
      }
      const selected = local.defaultModel();
      if (selected && names[selected.providerId]) {
        const value = JSON.stringify({ providerId: names[selected.providerId], model: selected.model });
        this.setSetting(`project_model:${id}`, value);
        if (!this.sharedDefault()) this.setSetting("shared_model", value);
      }
      this.setSetting(marker, JSON.stringify(names));
      this.db.exec("COMMIT");
      return names;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Presets first (configured or not), then custom providers. */
  list(): ProviderView[] {
    const stored = new Map(this.allRows().map((r) => [r.id, r]));
    const views = PRESETS.map((p) => this.view(p, stored.get(p.id) ?? null));
    for (const r of stored.values()) {
      if (!PRESETS.some((p) => p.id === r.id)) {
        views.push(this.view({ id: r.id, kind: r.kind, name: r.name, baseUrl: r.baseUrl, envName: "", needsKey: true }, r));
      }
    }
    return views;
  }

  get(id: string): ProviderView | null {
    return this.list().find((v) => v.id === id) ?? null;
  }

  private view(preset: ProviderPreset, r: ProviderRecord | null): ProviderView {
    const isPreset = PRESETS.some((p) => p.id === preset.id);
    const keySource = r?.keySource ?? "none";
    const needsKey = preset.needsKey && !(r?.id.startsWith("imported-") && keySource === "none");
    const configured = !!r && (keySource !== "none" || !needsKey);
    let keyHint = "";
    if (keySource === "stored") keyHint = r?.last4 ? `••••${r.last4}` : "••••";
    else if (keySource === "env") keyHint = `$${r?.keyRef}`;
    else if (keySource === "file") keyHint = r?.keyRef ?? "";
    return {
      id: preset.id, kind: r?.kind ?? preset.kind, name: r?.name ?? preset.name, baseUrl: r?.baseUrl ?? preset.baseUrl,
      preset: isPreset, needsKey, envName: preset.envName, configured, keySource,
      keyRef: keySource === "stored" ? "" : (r?.keyRef ?? ""), keyHint, models: r?.models ?? [], defaultModel: r?.defaultModel ?? "",
    };
  }

  /** Create or update a provider. A custom id becomes an OpenAI-compatible provider. */
  save(id: string, u: ProviderUpdate): ProviderView {
    if (!PROVIDER_ID_RE.test(id)) throw new ProviderError("Invalid provider id");
    const preset = PRESETS.find((p) => p.id === id);
    const prev = this.row(id);
    if (!preset && !prev && !(u.name && u.baseUrl)) throw new ProviderError("A custom provider needs a name and base URL");
    const kind: ProviderKind = preset?.kind ?? prev?.kind ?? "openai";
    const name = clean(u.name, 60) ?? prev?.name ?? preset?.name ?? id;
    const baseUrl = u.baseUrl !== undefined ? checkUrl(u.baseUrl) : (prev?.baseUrl ?? preset!.baseUrl);
    let keySource: KeySource = u.keySource ?? prev?.keySource ?? (u.apiKey ? "stored" : "none");
    let keyRef = prev?.keyRef ?? "";
    let sealed = prev?.sealed ?? null;
    let tail = prev?.last4 ?? "";
    if (u.apiKey !== undefined && u.apiKey.trim()) {
      const key = u.apiKey.trim();
      if (key.length > 1024 || /\s/.test(key)) throw new ProviderError("API key looks invalid");
      keySource = "stored";
      sealed = this.secrets.seal(key, id);
      tail = last4(key);
      keyRef = "";
    }
    if (keySource === "env") {
      const ref = u.keyRef || keyRef || preset?.envName || "";
      if (!ENV_NAME_RE.test(ref)) throw new ProviderError("Environment variable name must look like MY_API_KEY");
      keyRef = ref; sealed = null; tail = "";
    } else if (keySource === "file") {
      const ref = u.keyRef || keyRef;
      if (!ref || !ref.startsWith("/")) throw new ProviderError("Key file must be an absolute path");
      readPrivateFile(ref);
      keyRef = ref; sealed = null; tail = "";
    } else if (keySource === "stored" && !sealed) {
      throw new ProviderError("Paste an API key to store it");
    } else if (keySource === "none") {
      sealed = null; tail = ""; keyRef = "";
    }
    const models = u.models !== undefined ? u.models.filter((m) => typeof m === "string" && m.length <= 200).slice(0, 500) : (prev?.models ?? []);
    const defaultModel = u.defaultModel !== undefined ? (clean(u.defaultModel, 200) ?? "") : (prev?.defaultModel ?? "");
    this.db.prepare(
      "INSERT INTO providers (id, kind, name, base_url, key_source, key_ref, sealed_key, last4, models, default_model, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, " +
        "base_url = excluded.base_url, key_source = excluded.key_source, key_ref = excluded.key_ref, sealed_key = excluded.sealed_key, " +
        "last4 = excluded.last4, models = excluded.models, default_model = excluded.default_model, updated_at = excluded.updated_at",
    ).run(id, kind, name, baseUrl, keySource, keyRef, sealed, tail, JSON.stringify(models), defaultModel, Date.now());
    return this.get(id)!;
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM providers WHERE id = ?").run(id);
    if (this.getSetting("default_provider") === id) this.setSetting("default_provider", null);
  }

  /** The usable API key for a provider ("" when it needs none). Never sent to the browser. */
  resolveKey(id: string): string {
    const r = this.row(id);
    if (!r) throw new ProviderError("Provider is not configured");
    switch (r.keySource) {
      case "stored": return r.sealed ? this.secrets.open(r.sealed, id) : "";
      case "env": return this.env[r.keyRef] ?? "";
      case "file": return readPrivateFile(r.keyRef);
      default: if (this.get(id)?.needsKey === false) return ""; throw new ProviderError("Provider has no API key");
    }
  }

  /** Internal: baseUrl/kind for building a client. */
  connection(id: string): { kind: ProviderKind; baseUrl: string; defaultModel: string; name: string; updatedAt: number } | null {
    const r = this.row(id);
    return r ? { kind: r.kind, baseUrl: r.baseUrl, defaultModel: r.defaultModel, name: r.name, updatedAt: r.updatedAt } : null;
  }

  keyForEndpoint(id: string, endpoint: string): string {
    const connection = this.connection(id);
    if (!connection || !this.get(id)?.configured) return "";
    if (connection.baseUrl !== checkUrl(endpoint)) throw new ProviderError("The saved key belongs to a different endpoint.");
    return this.resolveKey(id);
  }
}

function safeList(v: unknown): string[] {
  try { const x = JSON.parse(String(v ?? "[]")); return Array.isArray(x) ? x.filter((s) => typeof s === "string") : []; } catch { return []; }
}

function clean(v: string | undefined, max: number): string | undefined {
  if (v === undefined) return undefined;
  const s = String(v).trim();
  if (!s) return undefined;
  if (s.length > max) throw new ProviderError("Value is too long");
  return s;
}

export function checkUrl(v: string): string {
  let u: URL;
  try { u = new URL(String(v).trim()); } catch { throw new ProviderError("Base URL is not a valid URL"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ProviderError("Base URL must use http or https");
  if (u.username || u.password) throw new ProviderError("Base URL must not contain credentials");
  return u.toString().replace(/\/+$/, "");
}

// ---------------------------------------------------------------- probe

export interface ProbeResult { ok: boolean; models: string[]; error?: string; status?: number }

/** Ask the provider for its model list; doubles as a connection test. */
export async function probeModels(kind: ProviderKind, baseUrl: string, apiKey: string, timeoutMs = 10_000): Promise<ProbeResult> {
  const root = checkUrl(baseUrl);
  const url = kind === "anthropic" ? `${root.replace(/\/v1$/, "")}/v1/models?limit=100` : `${root}/models`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (kind === "anthropic") { headers["x-api-key"] = apiKey; headers["anthropic-version"] = "2023-06-01"; }
  else if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? "The API key was rejected" : `The provider answered HTTP ${res.status}`;
      return { ok: false, models: [], error: hint, status: res.status };
    }
    const body = (await res.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown }> };
    const ids = (body.data ?? []).map((m) => m.id).filter((x): x is string => typeof x === "string");
    return { ok: true, models: [...new Set(ids)].sort() };
  } catch (e) {
    const msg = e instanceof Error && e.name === "TimeoutError" ? "The provider did not answer in time" : "Could not reach the provider";
    return { ok: false, models: [], error: msg };
  }
}
