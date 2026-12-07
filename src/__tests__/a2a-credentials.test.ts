import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { A2ACredentialError, A2ACredentialStore, a2aOrigin, validateA2AHeaders } from "../web/a2a-credentials.js";

const endpoint = "https://agent.example.invalid/.well-known/agent-card.json";
const secret = "Bearer test-only-auth-marker-0192837465";
let directory: string, store: A2ACredentialStore | undefined;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "burt-a2a-credentials-")); });
afterEach(() => { store?.close(); store = undefined; rmSync(directory, { recursive: true, force: true }); });
async function open() { return store = await A2ACredentialStore.open(directory, {}); }
async function sql(statement: string, values: unknown[] = [], read = false): Promise<unknown> {
  const specifier = "node:sqlite";
  const { DatabaseSync } = await import(specifier) as { DatabaseSync: new(path: string) => { prepare(sql: string): { run(...values: unknown[]): unknown; get(...values: unknown[]): unknown }; close(): void } };
  const db = new DatabaseSync(join(directory, "agent-credentials.db"));
  try { const prepared = db.prepare(statement); return read ? prepared.get(...values) : prepared.run(...values); }
  finally { db.close(); }
}

describe("A2A credential storage", () => {
  it("encrypts on disk, exposes only normalized names, and survives reopening", async () => {
    const current = await open();
    current.set("agent-a", endpoint, { Authorization: secret, "X-API-Key": "test-only-api-marker-6574839201" });
    expect(current.view("agent-a", endpoint)).toEqual({ configured: true, headerNames: ["authorization", "x-api-key"] });
    expect(JSON.stringify(current.view("agent-a", endpoint))).not.toContain(secret);
    expect(current.resolve("agent-a", "https://agent.example.invalid/rpc")).toEqual({ authorization: secret, "x-api-key": "test-only-api-marker-6574839201" });
    expect(statSync(join(directory, "agent-credentials.db")).mode & 0o777).toBe(0o600);
    for (const file of readdirSync(directory).filter(name => name.startsWith("agent-credentials.db"))) {
      const contents = readFileSync(join(directory, file)).toString("utf8");
      expect(contents).not.toContain(secret); expect(contents).not.toContain("test-only-api-marker-6574839201");
    }
    current.close(); store = undefined;
    const reopened = await open(); expect(reopened.resolve("agent-a", endpoint).authorization).toBe(secret);
  });

  it("isolates agents and returns no old credentials for another origin", async () => {
    const current = await open();
    current.set("agent-a", endpoint, { Authorization: secret });
    current.set("agent-b", endpoint, { Authorization: "Bearer another-test-only-key" });
    expect(current.resolve("agent-b", endpoint).authorization).toBe("Bearer another-test-only-key");
    expect(current.resolve("missing-agent", endpoint)).toEqual({});
    for (const other of ["https://other.example.invalid/card", "http://agent.example.invalid/card", "https://agent.example.invalid:444/card"]) {
      expect(current.view("agent-a", other)).toEqual({ configured: false, headerNames: [] });
      expect(current.resolve("agent-a", other)).toEqual({});
    }
    expect(current.resolve("agent-a", endpoint).authorization).toBe(secret);
  });

  it("validates the full replacement before changing previously saved authentication", async () => {
    const current = await open(); current.set("agent-a", endpoint, { Authorization: secret });
    expect(() => current.set("agent-a", endpoint, { Authorization: "replacement", Cookie: "private-input-marker" })).toThrow(A2ACredentialError);
    expect(current.resolve("agent-a", endpoint)).toEqual({ authorization: secret });
    current.set("agent-a", "https://new.example.invalid/card", { Authorization: "Bearer replacement-test-key" });
    expect(current.resolve("agent-a", endpoint)).toEqual({});
    expect(current.resolve("agent-a", "https://new.example.invalid/rpc")).toEqual({ authorization: "Bearer replacement-test-key" });
  });

  it("clears with an empty object or delete without affecting another agent", async () => {
    const current = await open();
    current.set("agent-a", endpoint, { Authorization: secret }); current.set("agent-b", endpoint, { "X-Token": "other" });
    current.set("agent-a", endpoint, {});
    expect(current.view("agent-a", endpoint)).toEqual({ configured: false, headerNames: [] });
    expect(current.resolve("agent-a", endpoint)).toEqual({});
    expect(current.resolve("agent-b", endpoint)).toEqual({ "x-token": "other" });
    current.delete("agent-b"); current.delete("agent-b");
    expect(current.resolve("agent-b", endpoint)).toEqual({});
  });

  it("authenticates the owner in AAD instead of allowing ciphertext reassignment", async () => {
    const current = await open(); current.set("agent-a", endpoint, { Authorization: secret });
    await sql("UPDATE a2a_credentials SET agent_id = ? WHERE agent_id = ?", ["agent-b", "agent-a"]);
    expect(current.resolve("agent-a", endpoint)).toEqual({});
    expect(() => current.resolve("agent-b", endpoint)).toThrow("Stored A2A authentication is unavailable");
    expect(current.view("agent-b", endpoint)).toEqual({ configured: false, headerNames: [] });
  });

  it("authenticates the origin in AAD instead of trusting a modified origin column", async () => {
    const current = await open(); current.set("agent-a", endpoint, { Authorization: secret });
    await sql("UPDATE a2a_credentials SET allowed_origin = ? WHERE agent_id = ?", ["https://other.example.invalid", "agent-a"]);
    expect(current.resolve("agent-a", endpoint)).toEqual({});
    expect(() => current.resolve("agent-a", "https://other.example.invalid/rpc")).toThrow("Stored A2A authentication is unavailable");
    expect(current.view("agent-a", "https://other.example.invalid/card")).toEqual({ configured: false, headerNames: [] });
  });

  it("fails safely when encrypted bytes are changed", async () => {
    const current = await open(); current.set("agent-a", endpoint, { Authorization: secret });
    const row = await sql("SELECT sealed_headers FROM a2a_credentials WHERE agent_id = ?", ["agent-a"], true) as { sealed_headers: string };
    const parts = row.sealed_headers.split("."); parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
    await sql("UPDATE a2a_credentials SET sealed_headers = ? WHERE agent_id = ?", [parts.join("."), "agent-a"]);
    let message = "";
    try { current.resolve("agent-a", endpoint); } catch (error) { message = (error as Error).message; }
    expect(message).toBe("Stored A2A authentication is unavailable");
    expect(message).not.toContain(secret); expect(message).not.toContain(parts.join("."));
    expect(current.view("agent-a", endpoint)).toEqual({ configured: false, headerNames: [] });
  });

  it("handles legal escaped values at the total limit without rejecting its own ciphertext", async () => {
    const current = await open();
    const headers = Object.fromEntries(["x-a", "x-b", "x-c", "x-d"].map(name => [name, "\\".repeat(4090)]));
    current.set("agent-a", endpoint, headers);
    expect(current.resolve("agent-a", endpoint)).toEqual(headers);
  });

  it("never leaks key-file paths through open errors", async () => {
    const privatePath = join(directory, "private-input-marker.key");
    await expect(A2ACredentialStore.open(directory, { BURT_SECRET_KEY_FILE: privatePath })).rejects.toThrow("A2A authentication storage is unavailable");
  });

  it("does not reveal credentials after the master key changes", async () => {
    const keyPath = join(directory, "test-key"); writeFileSync(keyPath, "11".repeat(32), { mode: 0o600 });
    store = await A2ACredentialStore.open(directory, { BURT_SECRET_KEY_FILE: keyPath });
    store.set("agent-a", endpoint, { Authorization: secret }); store.close(); store = undefined;
    writeFileSync(keyPath, "22".repeat(32));
    store = await A2ACredentialStore.open(directory, { BURT_SECRET_KEY_FILE: keyPath });
    expect(() => store!.resolve("agent-a", endpoint)).toThrow("Stored A2A authentication is unavailable");
    expect(store.view("agent-a", endpoint)).toEqual({ configured: false, headerNames: [] });
  });
});

describe("A2A header validation", () => {
  it("accepts and copies ordinary authorization/custom headers without changing values", () => {
    const original = { Authorization: "Bearer test-key", "X-API-Key": "sample\tkey" };
    const normalized = validateA2AHeaders(original);
    expect(normalized).toEqual({ authorization: "Bearer test-key", "x-api-key": "sample\tkey" });
    original.Authorization = "changed"; expect(normalized.authorization).toBe("Bearer test-key");
    expect(validateA2AHeaders({})).toEqual({});
  });

  it.each([null, [], 1, true, "Authorization: private-input-marker", new Date()])("rejects a non-object header input %#", raw => {
    expect(() => validateA2AHeaders(raw)).toThrow(A2ACredentialError);
  });

  it.each(["Host", "Cookie", "Set-Cookie", "Proxy-Authorization", "Content-Length", "Content-Type", "Accept", "A2A-Version", "Connection", "Transfer-Encoding", "Upgrade", "TE", "Trailer", "Keep-Alive"])("rejects reserved %s headers", name => {
    expect(() => validateA2AHeaders({ [name]: "private-input-marker" })).toThrow("reserved transport header");
  });

  it("rejects duplicate case-insensitive names, invalid names, and non-string values", () => {
    for (const raw of [{ Authorization: "a", authorization: "b" }, { "X Bad": "a" }, { "X-密钥": "a" }, { "X-Test": 4 }, { "X-Test": {} }, { "X-Test": "" }, { "X-Test": "  " }]) {
      expect(() => validateA2AHeaders(raw)).toThrow(A2ACredentialError);
    }
  });

  it.each(["secret\rInjected: yes", "secret\nInjected: yes", "secret\0value", "secret\u0001value", "secret\u007fvalue", "secret你好"])("rejects unsafe header values without reflecting them %#", value => {
    try { validateA2AHeaders({ "X-Test": value }); throw new Error("Expected rejection"); }
    catch (error) { expect(error).toBeInstanceOf(A2ACredentialError); expect((error as Error).message).not.toContain(value); expect((error as Error).message).not.toContain("secret"); }
  });

  it("enforces count, individual value and cumulative byte bounds", () => {
    expect(Object.keys(validateA2AHeaders(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`X-Key-${i}`, "ok"]))))).toHaveLength(8);
    expect(() => validateA2AHeaders(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`X-Key-${i}`, "ok"])))).toThrow("at most 8");
    expect(validateA2AHeaders({ "X-Key": "a".repeat(4096) })["x-key"]).toHaveLength(4096);
    expect(() => validateA2AHeaders({ "X-Key": "a".repeat(4097) })).toThrow("4096 bytes");
    expect(() => validateA2AHeaders(Object.fromEntries(["x-a", "x-b", "x-c", "x-d"].map(name => [name, "a".repeat(4096)])))).toThrow("16 KiB");
  });

  it("does not invoke getters or forward arbitrary proxy errors containing values", () => {
    const getter = Object.defineProperty({}, "Authorization", { enumerable: true, get() { throw new Error("private-input-marker"); } });
    const proxy = new Proxy({}, { getPrototypeOf() { throw new A2ACredentialError("private-input-marker"); } });
    for (const raw of [getter, proxy]) {
      try { validateA2AHeaders(raw); throw new Error("Expected rejection"); }
      catch (error) { expect(error).toBeInstanceOf(A2ACredentialError); expect((error as Error).message).not.toContain("private-input-marker"); }
    }
  });
});

describe("A2A endpoint origin", () => {
  it("normalizes same-origin paths and explicit default ports", () => {
    expect(a2aOrigin("HTTPS://EXAMPLE.invalid:443/path/card.json")).toBe("https://example.invalid");
    expect(a2aOrigin("http://127.0.0.1:8123/card")).toBe("http://127.0.0.1:8123");
    expect(a2aOrigin("http://[::1]:8123/card")).toBe("http://[::1]:8123");
  });
  it.each(["not-a-url", "file:///private/tmp/card", "ftp://example.invalid/card", "https://fixture:private-input-marker@example.invalid", "https://example.invalid/card?token=private-input-marker", "https://example.invalid/card#private-input-marker", "https://example.invalid/card?", "https://example.invalid/card#", "https://example.invalid/\ncard"])("rejects unsafe endpoint input %# without reflecting it", value => {
    try { a2aOrigin(value); throw new Error("Expected rejection"); }
    catch (error) { expect(error).toBeInstanceOf(A2ACredentialError); expect((error as Error).message).not.toContain(value); expect((error as Error).message).not.toContain("private-input-marker"); }
  });
});

it.each(['http://agent.example.invalid','http://127.0.0.1.example.invalid','http://localhost.example.invalid'])('refuses remote plaintext authentication at save: %s',async url=>{const current=await open();expect(()=>current.set('agent-a',url,{Authorization:secret})).toThrow('A2A authentication requires HTTPS except on loopback addresses');expect(current.view('agent-a',url).configured).toBe(false);});
it.each(['http://localhost','http://LOCALHOST.','http://127.0.0.1','http://127.255.2.3','http://[::1]','https://remote.example.invalid'])('allows approved authentication transport: %s',async url=>{const current=await open();current.set('agent-a',url,{Authorization:secret});expect(current.view('agent-a',url).configured).toBe(true);expect(Object.keys(current.resolve('agent-a',url))).toEqual(['authorization']);});
it.each(['http://169.254.169.254','https://169.254.1.2','http://2852039166','http://0xa9fea9fe','http://[fd00:ec2::254]','http://[fd00:0ec2:0:0:0:0:0:0254]','http://[::ffff:169.254.169.254]','https://metadata.google.internal.'])('blocks metadata before a request: %s',url=>{expect(()=>a2aOrigin(url)).toThrow('A2A cloud metadata addresses are blocked');});
it.each(['http://10.0.0.1','https://10.255.0.1','http://172.16.0.1','http://172.31.255.255','http://192.168.1.1','https://192.168.0.100','http://192.168.0.0','http://0.0.0.0'])('blocks private network addresses: %s',url=>{expect(()=>a2aOrigin(url)).toThrow('A2A private network addresses are blocked');});

it('keeps legacy blocked endpoints readable for editing while refusing transport',async()=>{const current=await open();expect(current.view('agent-a','http://169.254.169.254')).toEqual({configured:false,headerNames:[]});expect(()=>current.resolve('agent-a','http://169.254.169.254')).toThrow('A2A cloud metadata addresses are blocked');});
