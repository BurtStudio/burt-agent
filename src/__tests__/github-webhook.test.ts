import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseGitHubLabelEvent, verifyGitHubSignature } from "../web/platform/github-webhook.js";
const secret = "test-only-webhook-secret";
const signed = (raw: Buffer) => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
const event = () => ({ action: "labeled", repository: { full_name: "Owner/Project" }, label: { name: "agent:review" }, sender: { login: "sample-user" }, issue: { updated_at: new Date().toISOString(), number: 42, title: "Review this", body: "Source text", html_url: "http://127.0.0.1/private" } });

describe("exact GitHub signatures", () => {
  it("uses exact raw UTF-8 bytes rather than reserialized JSON", () => {
    const raw = Buffer.from('{ "title": "日本語", "body":"line 1\\nline 2" }\r\n');
    expect(verifyGitHubSignature(raw, signed(raw), secret)).toBe(true);
    expect(verifyGitHubSignature(Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), signed(raw), secret)).toBe(false);
    expect(verifyGitHubSignature(Buffer.concat([raw, Buffer.from(" ")]), signed(raw), secret)).toBe(false);
    expect(verifyGitHubSignature(raw, signed(raw), "a different test secret")).toBe(false);
  });
  it("accepts the published GitHub signature test vector", () => {
    expect(verifyGitHubSignature(Buffer.from("Hello, World!"), "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17", "It's a Secret to Everybody")).toBe(true);
  });
  it.each(["", "sha1=" + "a".repeat(40), "sha256=" + "a".repeat(63), "sha256=" + "g".repeat(64), "sha256=" + "a".repeat(64) + ",sha256=" + "b".repeat(64)])("rejects malformed signature %#", signature => {
    expect(verifyGitHubSignature(Buffer.from("payload"), signature, secret)).toBe(false);
  });
  it("does not accept a signature when no secret is configured", () => {
    const raw = Buffer.from("payload"), signature = "sha256=" + createHmac("sha256", "").update(raw).digest("hex");
    expect(verifyGitHubSignature(raw, signature, "")).toBe(false);
  });
});

describe("GitHub labeled-event parsing", () => {
  it("returns only normalized event facts and constructs a canonical URL", () => {
    const body = { ...event(), groupId: "attacker-group", permission: "auto", command: "never run" };
    expect(parseGitHubLabelEvent("issues", body)).toEqual({ repository: "owner/project", number: 42, subject: "issue", label: "agent:review", title: "Review this", body: "Source text", sender: "sample-user", url: "https://github.com/owner/project/issues/42" });
    expect(JSON.stringify(parseGitHubLabelEvent("issues", body))).not.toContain("127.0.0.1");
    expect(JSON.stringify(parseGitHubLabelEvent("issues", body))).not.toContain("attacker-group");
  });
  it("supports pull-request numbering but does not misclassify a PR as an issue", () => {
    const { issue, ...base } = event();
    expect(parseGitHubLabelEvent("pull_request", { ...base, number: 42, pull_request: issue })).toMatchObject({ subject: "pr", url: "https://github.com/owner/project/pull/42" });
    expect(parseGitHubLabelEvent("issues", { ...base, issue: { ...issue, pull_request: {} } })).toBeNull();
    expect(parseGitHubLabelEvent("pull_request", { ...base, number: 99, pull_request: issue })).toBeNull();
  });
  it.each(["opened", "unlabeled", "edited", "closed"])("ignores the %s action", action => {
    expect(parseGitHubLabelEvent("issues", { ...event(), action })).toBeNull();
  });
  it("does not accept comments, missing objects or malformed identities", () => {
    expect(parseGitHubLabelEvent("issue_comment", event())).toBeNull();
    for (const body of [null, [], {}, { ...event(), repository: { full_name: "../private" } }, { ...event(), repository: { full_name: "owner/a/b" } }, { ...event(), issue: { number: -1, title: "no" } }, { ...event(), label: { name: "a".repeat(101) } }, { ...event(), label: { name: "agent:review\n" } }]) {
      expect(parseGitHubLabelEvent("issues", body)).toBeNull();
    }
  });
  it("bounds descriptive text without cutting a surrogate pair and keeps label identity exact", () => {
    const body = event(); body.issue.title = "a".repeat(499) + "🙂"; body.issue.body = "a".repeat(11999) + "🙂";
    const parsed = parseGitHubLabelEvent("issues", body)!;
    expect(parsed.title).toBe("a".repeat(499)); expect(parsed.body).toBe("a".repeat(11999));
    expect(parsed.label).toBe("agent:review");
    body.label.name = " agent:review "; expect(parseGitHubLabelEvent("issues", body)?.label).toBe(" agent:review ");
  });
  it("allows an absent/null body and reports missing sender as unknown text", () => {
    const body: any = event(); body.issue.body = null; delete body.sender;
    expect(parseGitHubLabelEvent("issues", body)).toMatchObject({ body: "", sender: "" });
  });
});

it('enforces the 24-hour timestamp boundary without accepting invalid dates or future packets',()=>{
 const now=Date.parse('2026-11-10T12:00:00Z'), input=event();input.issue.updated_at=new Date(now-24*3600_000).toISOString();expect(parseGitHubLabelEvent('issues',input,now)).not.toBeNull();input.issue.updated_at=new Date(now-24*3600_000-1).toISOString();expect(parseGitHubLabelEvent('issues',input,now)).toBeNull();input.issue.updated_at=new Date(now+6*60_000).toISOString();expect(parseGitHubLabelEvent('issues',input,now)).toBeNull();
});
