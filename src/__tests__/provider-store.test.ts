import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderStore, SecretBox, checkUrl, probeModels } from "../web/provider-store.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "burt-providers-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("SecretBox", () => {
  it("round-trips and binds the ciphertext to its provider", () => {
    const box = SecretBox.open(dir, {});
    const sealed = box.seal("sk-test-1234567890", "anthropic");
    expect(sealed).not.toContain("sk-test");
    expect(box.open(sealed, "anthropic")).toBe("sk-test-1234567890");
    expect(() => box.open(sealed, "openai")).toThrow();
    expect(statSync(join(dir, "secret.key")).mode & 0o777).toBe(0o600);
  });
});

describe("ProviderStore", () => {
  it("stores keys encrypted and only ever shows the last four characters", async () => {
    const store = await ProviderStore.open(dir, {});
    const view = store.save("anthropic", { apiKey: "sk-ant-secret-abcd" });
    expect(view.configured).toBe(true);
    expect(view.keyHint).toBe("••••abcd");
    expect(JSON.stringify(store.list())).not.toContain("sk-ant-secret");
    expect(store.resolveKey("anthropic")).toBe("sk-ant-secret-abcd");
    store.close();
    const reopened = await ProviderStore.open(dir, {});
    expect(reopened.resolveKey("anthropic")).toBe("sk-ant-secret-abcd");
    reopened.close();
  });

  it("reads keys from an environment variable or a private file", async () => {
    const store = await ProviderStore.open(dir, { MY_KEY: "from-env-0000" });
    store.save("openai", { keySource: "env", keyRef: "MY_KEY" });
    expect(store.resolveKey("openai")).toBe("from-env-0000");
    const file = join(dir, "k.txt");
    writeFileSync(file, "from-file-1111\n");
    chmodSync(file, 0o644);
    expect(() => store.save("deepseek", { keySource: "file", keyRef: file })).toThrow(/chmod 600/);
    chmodSync(file, 0o600);
    store.save("deepseek", { keySource: "file", keyRef: file });
    expect(store.resolveKey("deepseek")).toBe("from-file-1111");
    store.close();
  });

  it("supports keyless local providers and custom OpenAI-compatible services", async () => {
    const store = await ProviderStore.open(dir, {});
    expect(store.save("ollama", { keySource: "none" }).configured).toBe(true);
    expect(store.resolveKey("ollama")).toBe("");
    expect(() => store.save("custom-1", { apiKey: "x-12345678" })).toThrow(/name and base URL/);
    const c = store.save("custom-1", { name: "My gateway", baseUrl: "https://llm.example.invalid/v1/", apiKey: "key-12345678" });
    expect(c.preset).toBe(false);
    expect(c.baseUrl).toBe("https://llm.example.invalid/v1");
    expect(store.list().map((p) => p.id)).toContain("custom-1");
    store.remove("custom-1");
    expect(store.get("custom-1")).toBeNull();
    store.close();
  });

  it("rejects unsafe input", async () => {
    const store = await ProviderStore.open(dir, {});
    expect(() => store.save("../x", { apiKey: "abcdefgh" })).toThrow(/Invalid provider id/);
    expect(() => store.save("openai", { keySource: "env", keyRef: "lower-case" })).toThrow(/Environment variable/);
    expect(() => store.save("openai", { keySource: "file", keyRef: "relative.txt" })).toThrow(/absolute/);
    expect(() => checkUrl("ftp://x")).toThrow(/http or https/);
    expect(() => checkUrl("https://fixture:fixture@example.invalid")).toThrow(/credentials/);
    store.close();
  });

  it("shares the catalog and inherited default while each project can choose its own model", async () => {
    const a = await ProviderStore.open(dir, {});
    const b = await ProviderStore.open(dir, {});
    try {
      a.save("dashscope", { apiKey: "fixture-qwen-key", defaultModel: "qwen-plus" });
      a.setSetting("default_provider", "dashscope");
      expect(b.defaultModel("notes")).toEqual({ providerId: "dashscope", model: "qwen-plus" });
      expect(b.resolveKey("dashscope")).toBe("fixture-qwen-key");
      b.setModel({ providerId: "dashscope", model: "qwen-coder" }, "notes");
      expect(a.defaultModel("notes")?.model).toBe("qwen-coder");
      expect(a.defaultModel("current")?.model).toBe("qwen-plus");
      a.setModel({ providerId: "dashscope", model: "qwen-max" }, "current", true);
      expect(b.defaultModel("new")?.model).toBe("qwen-max");
      expect(b.defaultModel("notes")?.model).toBe("qwen-coder");
    } finally { a.close(); b.close(); }
  });

  it("preserves legacy project choices and distinct credentials when importing a conflicting provider", async () => {
    const catalog = await ProviderStore.open(join(dir, "catalog"), {});
    const legacy = await ProviderStore.open(join(dir, "legacy"), {});
    try {
      catalog.save("dashscope", { apiKey: "fixture-catalog-key", defaultModel: "qwen-plus" });
      catalog.setSetting("default_provider", "dashscope");
      legacy.save("dashscope", { apiKey: "fixture-legacy-key", defaultModel: "qwen-coder" });
      legacy.setSetting("default_provider", "dashscope");
      const ids = catalog.importProject(legacy, "8c4d931f-5fee-467f-8d1b-b2ae982de8ae", "Hermes");
      expect(ids.dashscope).not.toBe("dashscope");
      expect(catalog.resolveKey(ids.dashscope)).toBe("fixture-legacy-key");
      expect(catalog.resolveKey("dashscope")).toBe("fixture-catalog-key");
      expect(catalog.defaultModel("8c4d931f-5fee-467f-8d1b-b2ae982de8ae")).toEqual({ providerId: ids.dashscope, model: "qwen-coder" });
      expect(catalog.importProject(legacy, "8c4d931f-5fee-467f-8d1b-b2ae982de8ae", "Hermes")).toEqual(ids);
      expect(catalog.defaultModel("current")?.model).toBe("qwen-plus");
      expect(legacy.resolveKey("dashscope")).toBe("fixture-legacy-key");
    } finally { catalog.close(); legacy.close(); }
  });

  it("reuses a shared credential only for the provider's saved endpoint", async () => {
    const store = await ProviderStore.open(dir, {});
    try {
      store.save("custom-1", { name: "Fixture", baseUrl: "http://127.0.0.1:19001/v1", apiKey: "fixture-api-key" });
      expect(store.keyForEndpoint("custom-1", "http://127.0.0.1:19001/v1/")).toBe("fixture-api-key");
      expect(() => store.keyForEndpoint("custom-1", "http://127.0.0.1:19002/v1")).toThrow("different endpoint");
    } finally { store.close(); }
  });
});

describe("probeModels", () => {
  let server: http.Server;
  let base: string;
  const seen: Record<string, string | undefined>[] = [];
  beforeEach(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization, xkey: req.headers["x-api-key"] as string | undefined });
      const ok = req.headers.authorization === "Bearer good" || req.headers["x-api-key"] === "good";
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ok ? { data: [{ id: "m-b" }, { id: "m-a" }, { id: "m-a" }] } : { error: "no" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it("lists models from an OpenAI-compatible endpoint", async () => {
    expect(await probeModels("openai", `${base}/v1`, "good")).toEqual({ ok: true, models: ["m-a", "m-b"] });
    expect(seen.at(-1)).toMatchObject({ url: "/v1/models", auth: "Bearer good" });
  });

  it("uses the Anthropic header and path", async () => {
    expect((await probeModels("anthropic", base, "good")).ok).toBe(true);
    expect(seen.at(-1)).toMatchObject({ url: "/v1/models?limit=100", xkey: "good" });
  });

  it("reports a rejected key without leaking it", async () => {
    const r = await probeModels("openai", `${base}/v1`, "bad");
    expect(r).toMatchObject({ ok: false, status: 401, error: "The API key was rejected" });
    expect(JSON.stringify(r)).not.toContain("bad");
  });
});
