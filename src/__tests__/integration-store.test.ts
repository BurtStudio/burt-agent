import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationStore, type DraftInput } from "../web/integration-store.js";
let directory: string, store: IntegrationStore;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const draft = (text = "Actual discussion result"): DraftInput => ({ groupId: "group", runId: "run", repository: "Owner/Repo", number: 12, subject: "issue", text });
beforeEach(async () => { directory = mkdtempSync(join(tmpdir(), "burt-integrations-")); store = await IntegrationStore.open(directory, {}); });
afterEach(() => { store.close(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });
async function withDatabase<T>(work: (db: { exec(sql: string): void; prepare(sql: string): { run(...values: unknown[]): unknown; get(...values: unknown[]): unknown } }) => T): Promise<T> {
  const specifier = "node:sqlite";
  const { DatabaseSync } = await import(specifier) as { DatabaseSync: new(path: string) => { exec(sql: string): void; prepare(sql: string): { run(...values: unknown[]): unknown; get(...values: unknown[]): unknown }; close(): void } };
  const db = new DatabaseSync(join(directory, "integrations.db"));
  try { return work(db); } finally { db.close(); }
}

describe("integration secrets and persistence", () => {
  it("stores only ciphertext, has no token capability and reopens correctly", async () => {
    const secret = "task8-fake-secret-for-storage-test";
    expect(store.githubView()).toEqual({ secretConfigured: false, tokenConfigured: false });
    store.setGithubSecret(secret); store.setGithubSecret(undefined);
    expect(store.githubView()).toEqual({ secretConfigured: true, tokenConfigured: false });
    expect(store.githubSecret()).toBe(secret); expect(JSON.stringify(store)).toBe("{}");
    expect(statSync(join(directory, "integrations.db")).mode & 0o777).toBe(0o600);
    for (const file of readdirSync(directory).filter(name => name.startsWith("integrations.db"))) expect(readFileSync(join(directory, file)).includes(Buffer.from(secret))).toBe(false);
    store.close(); store = await IntegrationStore.open(directory, { GH_TOKEN: "must-not-be-used", GITHUB_TOKEN: "must-not-be-used" });
    expect(store.githubSecret()).toBe(secret); expect(store.githubView().tokenConfigured).toBe(false);
    store.setGithubSecret(null); expect(store.githubSecret()).toBe(""); expect(store.githubView().secretConfigured).toBe(false);
  });
  it("rejects invalid replacements without deleting a working secret", () => {
    store.setGithubSecret("unchanged-test-secret-123");
    for (const secret of ["short", "x".repeat(4097), "test-secret\nmalformed"]) expect(() => store.setGithubSecret(secret)).toThrow();
    expect(store.githubSecret()).toBe("unchanged-test-secret-123");
  });
  it("reports corrupted encryption without returning ciphertext or secret values", async () => {
    store.setGithubSecret("task8-fake-secret-for-tampering");
    await withDatabase(db => db.prepare("UPDATE integration_secrets SET sealed = ? WHERE id = 'github-webhook'").run("not-a-valid-ciphertext"));
    expect(() => store.githubSecret()).toThrow("Stored webhook secret is unavailable");
    expect(store.githubView()).toEqual({ secretConfigured: false, tokenConfigured: false });
  });
});

describe("atomic delivery claims", () => {
  it("deduplicates both delivery identity and exact-byte digest across reopen", async () => {
    const raw = '{ "unicode": "日本語" }\n', changed = JSON.stringify(JSON.parse(raw));
    expect(store.claimDelivery("delivery-1", digest(raw))).toBe(true);
    expect(store.claimDelivery("delivery-1", digest(raw))).toBe(false);
    expect(store.claimDelivery("changed-header", digest(raw))).toBe(false);
    expect(store.claimDelivery("delivery-1", digest(changed))).toBe(false);
    expect(store.claimDelivery("delivery-2", digest(changed))).toBe(true);
    store.close(); store = await IntegrationStore.open(directory, {});
    expect(store.claimDelivery("delivery-2", digest(changed).toUpperCase())).toBe(false);
  });
  it("preserves dual uniqueness with a second connection and does not claim invalid input", async () => {
    const other = await IntegrationStore.open(directory, {});
    try {
      expect(store.claimDelivery("first", digest("one"))).toBe(true);
      expect(other.claimDelivery("second", digest("one"))).toBe(false);
      expect(other.claimDelivery("first", digest("two"))).toBe(false);
      expect(() => store.claimDelivery("bad\nheader", digest("one"))).toThrow();
      expect(() => store.claimDelivery("new", "not a digest")).toThrow();
      expect(store.claimDelivery("new", digest("three"))).toBe(true);
    } finally { other.close(); }
  });
  it("expires entries at seven days without evicting current claims", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    expect(store.claimDelivery("old", digest("payload"))).toBe(true);
    now.mockReturnValue(1000 + 7 * 86400_000 - 1);
    expect(store.claimDelivery("another-header", digest("payload"))).toBe(false);
    now.mockReturnValue(1000 + 7 * 86400_000);
    expect(store.claimDelivery("old", digest("payload"))).toBe(true);
  });
  it("fails closed at 10000 live records, permits duplicate checks, and accepts after expiry", async () => {
    const time = Date.now(), now = vi.spyOn(Date, "now").mockReturnValue(time);
    await withDatabase(db => {
      db.exec("BEGIN"); const insert = db.prepare("INSERT INTO github_deliveries (delivery_id,digest,created_at) VALUES (?,?,?)");
      for (let i = 0; i < 10000; i++) insert.run("d" + i, i.toString(16).padStart(64, "0"), time);
      db.exec("COMMIT");
    });
    expect(store.claimDelivery("d0", "0".repeat(64))).toBe(false);
    expect(() => store.claimDelivery("fresh", digest("fresh"))).toThrow("capacity");
    expect(await withDatabase(db => db.prepare("SELECT COUNT(*) AS n FROM github_deliveries").get())).toEqual({ n: 10000 });
    now.mockReturnValue(time + 8 * 86400_000);
    expect(store.claimDelivery("fresh", digest("fresh"))).toBe(true);
  });
});

describe("comment drafts", () => {
  it("keeps targets immutable, persists local approval and never revives rejection", () => {
    const original = store.addDraft(draft());
    expect(original).toMatchObject({ repository: "owner/repo", status: "draft" }); expect(store.pendingDraftCount()).toBe(1);
    const approved = store.reviewDraft(original.id, "approve", "Human-reviewed draft");
    expect(approved).toMatchObject({ repository: original.repository, number: original.number, groupId: original.groupId, runId: original.runId, text: "Human-reviewed draft", status: "approved" });
    expect(store.pendingDraftCount()).toBe(0); expect(store.listDrafts()).toHaveLength(1);
    const rejected = store.reviewDraft(original.id, "reject");
    expect(store.listDrafts()).toEqual([]);
    expect(store.reviewDraft(original.id, "reject")).toEqual(rejected);
    expect(() => store.reviewDraft(original.id, "approve", "revive")).toThrow("cannot be approved");
    expect(store.listDrafts()).toEqual([]);
  });
  it("returns the newest 100 un-rejected drafts while counting every pending draft", () => {
    const items = Array.from({ length: 105 }, (_, i) => store.addDraft(draft("result-" + i)));
    expect(store.listDrafts()).toHaveLength(100); expect(store.listDrafts()[0].id).toBe(items[104].id); expect(store.pendingDraftCount()).toBe(105);
    store.reviewDraft(items[0].id, "approve"); store.reviewDraft(items[104].id, "reject");
    expect(store.pendingDraftCount()).toBe(103); expect(store.listDrafts()).toHaveLength(100);
  });
  it("rejects invalid targets, text and decisions", () => {
    expect(() => store.addDraft({ ...draft(), repository: "../private" })).toThrow();
    expect(() => store.addDraft({ ...draft(), number: 0 })).toThrow();
    expect(() => store.addDraft(draft("x".repeat(20001)))).toThrow();
    const item = store.addDraft(draft());
    expect(() => store.reviewDraft(item.id, "reject", "edited while rejecting")).toThrow();
    expect(() => store.reviewDraft("unknown", "approve")).toThrow("Unknown");
  });
});

describe("local channel history", () => {
  it("returns latest initial history in order and forward pages without crossing groups", () => {
    expect(store.messages("g")).toEqual({ messages: [], nextAfter: 0, hasMore: false, hasOlder: false });
    const append = (text: string, groupId = "g") => store.appendMessage({ groupId, senderId: "sender", kind: "user", text });
    const records = Array.from({ length: 150 }, (_, i) => append("m" + (i + 1)));
    append("other group", "other");
    const latest = store.messages("g"); expect(latest.messages).toHaveLength(100); expect(latest.messages[0].text).toBe("m51"); expect(latest.messages.at(-1)?.text).toBe("m150");
    expect(latest).toMatchObject({ nextAfter: records[149].seq, hasMore: false, hasOlder: true });
    const forward = store.messages("g", records[0].seq); expect(forward.messages[0].text).toBe("m2"); expect(forward.messages).toHaveLength(100); expect(forward.hasMore).toBe(true);
    const tail = store.messages("g", forward.nextAfter); expect(tail.messages).toHaveLength(49); expect(tail.hasMore).toBe(false);
    expect(tail.messages.some(message => message.groupId !== "g")).toBe(false);
  });
  it("preserves approval binding fields and enforces cursor/content bounds", () => {
    const message = store.appendMessage({ groupId: "g", runId: "r", senderId: "Burt", kind: "approval", text: "Approve this request", requestId: "p" });
    expect(store.messages("g").messages).toEqual([message]);
    expect(() => store.appendMessage({ groupId: "g", senderId: "Burt", kind: "approval", text: "Unbound" })).toThrow("require a run");
    expect(() => store.appendMessage({ groupId: "g", senderId: "s", kind: "user", text: "x".repeat(8001) })).toThrow();
    for (const after of [-1, 1.5, Infinity]) expect(() => store.messages("g", after)).toThrow("cursor");
  });
});
