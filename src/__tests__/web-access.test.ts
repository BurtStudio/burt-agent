import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { loadWebAccessPolicy, type AccessRequest } from "../web/access.js";

let root: string;
let file: string;
let password: string;
const origin = "https://burt.example.invalid";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "burt-access-")));
  file = join(root, "password");
  password = randomBytes(32).toString("hex");
  writeFileSync(file, password + "\n", { mode: 0o600 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const env = () => ({ BURT_ADMIN_PASSWORD_FILE: file, BURT_PUBLIC_ORIGIN: origin });
const request = (method = "GET", suppliedOrigin?: string, authorization?: string): AccessRequest => ({
  method, headers: { authorization: authorization ?? "Basic " + Buffer.from("burt:" + password).toString("base64"), ...(suppliedOrigin === undefined ? {} : { origin: suppliedOrigin }) }, rawHeaders: [],
});

describe("fail-closed web access configuration", () => {
  it("rejects absent configuration in every environment", () => {
    for (const NODE_ENV of ["production", "development", "test", undefined]) expect(() => loadWebAccessPolicy({ NODE_ENV })).toThrow("Invalid web access configuration");
  });
  it("does not accept a password environment variable instead of a file", () => expect(() => loadWebAccessPolicy({ BURT_PUBLIC_ORIGIN: origin, BURT_ADMIN_PASSWORD: password })).toThrow());
  it("rejects non-HTTPS, noncanonical and credential-bearing origins", () => {
    for (const value of ["http://burt.example.invalid", origin + "/", origin + "/path", origin + "?x", "https://name@example.invalid", origin + ":443", "null"]) expect(() => loadWebAccessPolicy({ ...env(), BURT_PUBLIC_ORIGIN: value })).toThrow();
  });
  it("rejects group/world-readable files", () => { chmodSync(file, 0o640); expect(() => loadWebAccessPolicy(env())).toThrow(); });
  it("rejects symlinks and directories", () => {
    symlinkSync(file, join(root, "link"));
    for (const value of [join(root, "link"), root]) expect(() => loadWebAccessPolicy({ ...env(), BURT_ADMIN_PASSWORD_FILE: value })).toThrow();
  });
  it("rejects short, multiline, control and oversized passwords", () => {
    for (const value of ["short", password + "\nextra", password + "\0", "a".repeat(4097)]) {
      writeFileSync(file, value); expect(() => loadWebAccessPolicy(env())).toThrow();
    }
  });
  it("accepts one trailing file newline without adding it to the credential", () => expect(loadWebAccessPolicy(env()).authorize(request())).toBeNull());
  it("keeps the loaded credential fixed until restart", () => {
    const policy = loadWebAccessPolicy(env()); writeFileSync(file, randomBytes(32).toString("hex"));
    expect(policy.authorize(request())).toBeNull(); expect(loadWebAccessPolicy(env()).authorize(request())).toBe(401);
  });
});
describe("shared HTTP and WebSocket policy", () => {
  it("rejects missing, wrong, non-Basic and malformed credentials", () => {
    const policy = loadWebAccessPolicy(env());
    for (const value of ["", "Bearer invalid", "Basic !!!", "Basic YTpi", "Basic " + Buffer.from("wrong:" + password).toString("base64")]) expect(policy.authorize(request("GET", undefined, value))).toBe(401);
  });
  it("rejects duplicate authorization fields", () => {
    const r = request(); r.rawHeaders = ["Authorization", "a", "authorization", "b"]; expect(loadWebAccessPolicy(env()).authorize(r)).toBe(401);
  });
  it("allows authenticated safe reads without Origin", () => {
    for (const method of ["GET", "HEAD"]) expect(loadWebAccessPolicy(env()).authorize(request(method))).toBeNull();
  });
  it("requires exact Origin for every non-read method", () => {
    const policy = loadWebAccessPolicy(env());
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "TRACE"]) {
      for (const supplied of [undefined, "null", "https://evil.invalid", origin + "/", origin + ".evil.invalid"]) expect(policy.authorize(request(method, supplied))).toBe(403);
      expect(policy.authorize(request(method, origin))).toBeNull();
    }
  });
  it("rejects cross-origin fetches while allowing credentialed top-level read navigation", () => {
    const policy = loadWebAccessPolicy(env()); expect(policy.authorize(request("GET", "https://evil.invalid"))).toBe(403);
    const r = request(); r.headers["sec-fetch-site"] = "cross-site"; expect(policy.authorize(r)).toBeNull();
  });
  it("rejects duplicate Origin fields", () => {
    const r = request("POST", origin); r.rawHeaders = ["Origin", origin, "origin", origin]; expect(loadWebAccessPolicy(env()).authorize(r)).toBe(403);
  });
  it("requires both credentials and exact Origin before a WebSocket handshake", () => {
    const policy = loadWebAccessPolicy(env()); expect(policy.authorize(request(), true)).toBe(403);
    expect(policy.authorize(request("GET", origin, ""), true)).toBe(401);
    expect(policy.authorize(request("GET", "https://evil.invalid"), true)).toBe(403);
    expect(policy.authorize(request("GET", origin), true)).toBeNull();
  });
});
