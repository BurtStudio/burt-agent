import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function preview(sendJson: (path: string, body: unknown) => Promise<unknown>) {
  const source = readFileSync(new URL("../../web/public/js/preview.js", import.meta.url), "utf8").replace(/^import .*$/gm, "");
  return runInNewContext(source + `
    render = () => {};
    cfg = {url:"http://local.test/old", designs:["design.html"], inspector:true}; design="design.html"; agentId="burt";
    ({
      addNote(text, withElement=false) { notes.push({context:contextKey(),x:0.5,y:0.5,text,el:withElement?{selector:"#button",text:"",rect:{w:20,h:20},styles:{}}:null}); },
      changeURL(url) { cfg.url=url; },
      setInspection(value) { insp=value; },
      context:contextKey, send:sendNotes, consolePane, stage,
      notes:()=>notes, status:()=>status, sending:()=>sendingNotes
    });`, {
    sendJson, structuredClone, URL, window: { location: { href: "http://local.test/" } }, requestAnimationFrame() {},
    tr: (_zh: string, en: string) => en,
    formatText: (text: string, values: string[]) => text.replace(/\{(\d+)\}/g, (_match, index) => String(values[Number(index)])),
    registerView: () => {}, document: { addEventListener: () => {} },
    h: (tag: string, attrs: unknown, ...children: unknown[]) => ({ tag, attrs, children }),
    emptyState: (...children: unknown[]) => ({ tag: "placeholder", children }),
  });
}

it("cancels note dispatch if the source changes while element inspection is pending", async () => {
  const requests: string[] = [];
  let resolveInspection!: (value: unknown) => void;
  const view = preview((path) => { requests.push(path); return new Promise(resolve => { resolveInspection = resolve; }); });
  view.addNote("Use a 12px radius");
  const sending = view.send();
  expect(view.sending()).toBe(true);
  view.changeURL("http://local.test/new");
  resolveInspection({ url: "http://local.test/old", elements: [] });
  await sending;
  expect(requests).toEqual(["/api/preview/inspect"]);
  expect(view.notes()).toHaveLength(1);
  expect(view.status().text).toMatch(/canceled.*kept/);
  expect(view.sending()).toBe(false);
});

it("previews a captured page from the same origin without creating a blocked self-frame", () => {
  const view = preview(async () => ({}));
  expect(JSON.stringify(view.stage())).toContain("Capture this page");
  expect(JSON.stringify(view.stage())).not.toContain('"iframe"');
  view.setInspection({ context: view.context(), comparisonMode: "pixels", shot: "data:image/png;base64,fixture" });
  const captured = JSON.stringify(view.stage());
  expect(captured).toContain("pv-capture"); expect(captured).toContain("data:image/png;base64,fixture");
  expect(captured).not.toContain('"iframe"');
});

it("retains a live frame for other applications until an inspection is captured", () => {
  const view = preview(async () => ({})); view.changeURL("http://other.test/app");
  expect(JSON.stringify(view.stage())).toContain('"iframe"');
  view.setInspection({ context: view.context(), comparisonMode: "pixels", shot: "data:image/png;base64,current" });
  expect(JSON.stringify(view.stage())).not.toContain('"iframe"');
});

it("freezes task context, prevents duplicate sends and retains notes added during dispatch", async () => {
  const requests: Array<{ path: string; body: any }> = [];
  let finish!: (value: unknown) => void;
  const view = preview((path, body) => { requests.push({ path, body }); return new Promise(resolve => { finish = resolve; }); });
  view.addNote("Original style note", true);
  const sending = view.send();
  await view.send();
  view.changeURL("http://local.test/new"); view.addNote("New page note", true);
  finish({ task: { id: "fixture" } }); await sending;
  expect(requests).toHaveLength(1);
  expect(requests[0].path).toBe("/api/tasks");
  expect(requests[0].body.prompt).toContain("http://local.test/old @ 1280×800");
  expect(requests[0].body.prompt).not.toContain("http://local.test/new");
  expect(view.notes()).toHaveLength(1); expect(view.notes()[0].text).toBe("New page note");
});

it("does not offer note creation from an expired console snapshot", () => {
  const view = preview(async () => ({}));
  view.setInspection({context:view.context(),comparisonMode:"pixels",device:"desktop",counts:{error:1},console:[{level:"error",text:"old page error"}],failed:[]});
  view.changeURL("http://local.test/new");
  const pane = view.consolePane();
  expect(pane).toHaveLength(1);
  expect(JSON.stringify(pane)).toContain("Compare again");
  expect(JSON.stringify(pane)).not.toContain("Add problems as a note");
});
