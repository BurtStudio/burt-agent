// Settings → Models & keys: provider list, key storage, test connection, default model.
import { getJson, sendJson, h } from "./api.js";
import { t, tr, translateError } from "./i18n.js";

const $ = (id) => document.getElementById(id);
// Shipped preset names that differ by language. A provider the user renamed keeps its own text.
export function providerName(p) {
  const id = p?.id ?? p?.providerId, name = p?.name ?? p?.providerName ?? "";
  if (id === "dashscope" && (name === "通义千问" || name === "Qwen")) return tr("通义千问", "Qwen");
  return name;
}

export function providerMark(p, size = 34) {
  return h("span", { class: "prov-logo mono-mark", style: `width:${size}px;height:${size}px`, "aria-hidden": "true" }, (p.name || "?").slice(0, 1).toUpperCase());
}

let state = { providers: [], active: null, defaultProvider: null, selected: null, draft: null, status: null, busy: false };
let onChange = () => {};

function draftFor(p) {
  return { id: p.id, name: p.name, baseUrl: p.baseUrl, keySource: p.keySource === "none" ? (p.needsKey ? "stored" : "none") : p.keySource,
    keyRef: p.keyRef || (p.keySource === "env" ? "" : ""), envName: p.keySource === "env" ? p.keyRef : p.envName, filePath: p.keySource === "file" ? p.keyRef : "",
    apiKey: "", models: [...p.models], model: p.defaultModel, custom: !p.preset, isNew: false };
}

async function load(selectId) {
  try {
    const data = await getJson("/api/providers");
    state.providers = data.providers;
    state.active = data.active;
    state.defaultProvider = data.defaultProvider;
    const keep = selectId ?? state.selected ?? data.defaultProvider ?? data.providers[0]?.id;
    select(keep, true);
  } catch (e) {
    $("prov-detail").replaceChildren(h("div", { class: "card msg-error" }, t("common.error", { msg: e.message })));
  }
  renderActive();
}

function select(id, keepStatus) {
  const p = state.providers.find((x) => x.id === id) ?? state.providers[0];
  if (!p) return;
  state.selected = p.id;
  state.draft = draftFor(p);
  if (!keepStatus) state.status = null;
  render();
}

function renderActive() {
  const a = state.active;
  $("prov-active").replaceChildren(a
    ? h("div", { class: "active-model" }, providerMark({ id: a.providerId, name: a.providerName }, 28),
        h("div", { class: "col" }, h("b", {}, providerName(a)), h("span", { class: "mono small" }, a.model),
          h("span", { class: "muted small" }, a.source === "env" ? t("models.fromEnv") : t("models.fromUi"))))
    : h("span", {}, t("models.noneActive")));
}

function render() {
  $("prov-items").replaceChildren(...state.providers.map((p) => h("button", {
    type: "button", class: "prov-item", "aria-pressed": String(p.id === state.selected), onclick: () => select(p.id),
  }, providerMark(p), h("span", { class: "col" }, h("b", {}, providerName(p)), h("span", { class: "muted small mono" }, p.configured ? (p.keyHint || t("models.noKeyNeeded")) : t("models.notConfigured"))),
    p.id === state.defaultProvider ? h("span", { class: "pill" }, t("models.default")) : h("span", { class: `dot ${p.configured ? "on" : ""}`, "aria-hidden": "true" }))));
  renderDetail();
}

function field(label, input, hint) {
  return h("label", { class: "field" }, h("span", { class: "field-label" }, label), input, hint ? h("span", { class: "muted small" }, hint) : null);
}

function renderDetail() {
  const d = state.draft;
  const p = state.providers.find((x) => x.id === d.id) ?? { id: d.id, name: d.name, needsKey: true, configured: false, preset: false, keyHint: "" };
  const needsKey = p.needsKey !== false;
  const bind = (key) => (e) => { d[key] = e.target.value; };

  const keyInput = h("input", { class: "input mono", type: "password", autocomplete: "off", placeholder: p.keySource === "stored" && p.keyHint ? t("models.keySaved", { hint: p.keyHint }) : t("models.pasteKey"), oninput: bind("apiKey") });
  const sources = needsKey ? [["stored", t("models.srcStored"), t("models.srcStoredHint")], ["env", t("models.srcEnv"), ""], ["file", t("models.srcFile"), ""]] : [];
  const sourceBox = h("div", { class: "src-grid", role: "radiogroup", "aria-label": t("models.keySource") }, ...sources.map(([id, label, hint]) =>
    h("button", { type: "button", role: "radio", class: "src-opt", "aria-checked": String(d.keySource === id), onclick: () => { d.keySource = id; renderDetail(); } },
      h("b", {}, label), hint ? h("span", { class: "muted small" }, hint) : null)));

  let keyArea = null;
  if (needsKey && d.keySource === "stored") keyArea = field("API Key", keyInput, p.keySource === "stored" ? t("models.keyKeepHint") : t("models.keyVerifyHint"));
  if (needsKey && d.keySource === "env") keyArea = field(t("models.envName"), h("input", { class: "input mono", value: d.envName || "", placeholder: p.envName || "MY_API_KEY", oninput: bind("envName") }), t("models.envHint"));
  if (needsKey && d.keySource === "file") keyArea = field(t("models.filePath"), h("input", { class: "input mono", value: d.filePath || "", placeholder: "/run/secrets/api_key", oninput: bind("filePath") }), t("models.fileHint"));

  const modelList = d.models.length
    ? h("div", { class: "model-list", role: "radiogroup", "aria-label": t("models.models") }, ...d.models.slice(0, 200).map((m) =>
        h("button", { type: "button", role: "radio", class: "model-opt", "aria-checked": String(d.model === m), onclick: () => { d.model = m; renderDetail(); } }, h("span", { class: "mono" }, m))))
    : h("p", { class: "muted small" }, t("models.noModels"));
  const manualModel = h("input", { class: "input mono", value: d.model || "", placeholder: tr("输入服务商提供的准确模型 ID", "Enter the provider's exact model ID"), oninput: bind("model") });

  const status = state.status ? h("div", { class: `status ${state.status.ok ? "ok" : "err"}` }, state.status.text) : null;
  const isDefault = state.defaultProvider === d.id;

  $("prov-detail").replaceChildren(
    h("div", { class: "detail-head" }, providerMark(p, 44),
      h("div", { class: "col" }, h("h2", {}, d.custom ? (d.name || t("models.customTitle")) : providerName(p)), h("span", { class: "muted small mono" }, d.baseUrl)),
      h("div", { class: "spacer" }), isDefault ? h("span", { class: "pill strong" }, t("models.isDefault")) : null),
    h("div", { class: "card" },
      d.custom ? field(t("models.name"), h("input", { class: "input", value: d.name || "", oninput: bind("name") })) : null,
      needsKey ? h("div", { class: "field" }, h("span", { class: "field-label" }, t("models.keySource")), sourceBox) : h("p", { class: "muted" }, t("models.localNoKey")),
      keyArea,
      field("Base URL", h("input", { class: "input mono", type: "url", value: d.baseUrl || "", oninput: bind("baseUrl") }), t("models.baseUrlHint"))),
    h("div", { class: "card" },
      h("div", { class: "row" }, h("h3", {}, t("models.models")), h("div", { class: "spacer" }),
        h("button", { type: "button", class: "btn small", disabled: state.busy, onclick: () => test(true) }, t("models.refresh"))),
      modelList, field(t("models.modelManual"), manualModel)),
    h("div", { class: "detail-foot" }, status, h("div", { class: "spacer" }),
      p.configured ? h("button", { type: "button", class: "btn danger", disabled: state.busy, onclick: remove }, t("models.remove")) : null,
      h("button", { type: "button", class: "btn", disabled: state.busy, onclick: () => test(false) }, t("models.test")),
      h("button", { type: "button", class: "btn", disabled: state.busy, onclick: save }, t("models.save")),
      h("button", { type: "button", class: "btn primary", disabled: state.busy, onclick: makeDefault }, isDefault ? t("models.updateDefault") : t("models.setDefault"))),
  );
}

function payload() {
  const d = state.draft;
  const body = { baseUrl: d.baseUrl, models: d.models, defaultModel: d.model || "" };
  if (d.custom) body.name = d.name;
  const p = state.providers.find((x) => x.id === d.id);
  if (p && p.needsKey === false) { body.keySource = "none"; return body; }
  body.keySource = d.keySource;
  if (d.keySource === "stored" && d.apiKey.trim()) body.apiKey = d.apiKey.trim();
  if (d.keySource === "env") body.keyRef = (d.envName || p?.envName || "").trim();
  if (d.keySource === "file") body.keyRef = (d.filePath || "").trim();
  return body;
}

async function busy(fn) {
  state.busy = true; renderDetail();
  try { await fn(); } finally { state.busy = false; renderDetail(); }
}

function test(fromRefresh) {
  return busy(async () => {
    const d = state.draft;
    try {
      const r = await sendJson(`/api/providers/${d.id}/test`, { apiKey: d.keySource === "stored" ? d.apiKey.trim() : "", baseUrl: d.baseUrl });
      if (r.ok) {
        d.models = r.models;
        if (!d.model || !r.models.includes(d.model)) d.model = pickModel(r.models) ?? d.model;
        state.status = { ok: true, text: t("models.testOk", { n: r.models.length }) };
      } else state.status = { ok: false, text: translateError(r.error) || t("models.testFailed") };
    } catch (e) {
      state.status = { ok: false, text: e.message };
    }
    if (fromRefresh && state.status.ok) state.status.text = t("models.refreshed", { n: d.models.length });
  });
}

async function save() {
  await busy(async () => {
    try {
      await sendJson(`/api/providers/${state.draft.id}`, payload(), "PUT");
      state.status = { ok: true, text: t("models.saved") };
      await load(state.draft.id);
      onChange();
    } catch (e) { state.status = { ok: false, text: e.message }; }
  });
}

async function makeDefault() {
  await busy(async () => {
    try {
      await sendJson(`/api/providers/${state.draft.id}`, payload(), "PUT");
      if (!state.draft.model) throw new Error(t("models.pickModel"));
      await sendJson(`/api/providers/${state.draft.id}/default`, { model: state.draft.model });
      state.status = { ok: true, text: t("models.defaultSet", { model: state.draft.model }) };
      await load(state.draft.id);
      onChange();
    } catch (e) { state.status = { ok: false, text: e.message }; }
  });
}

async function remove() {
  if (!window.confirm(t("models.removeConfirm", { name: state.draft.name }))) return;
  await busy(async () => {
    try {
      await fetch(`/api/providers/${state.draft.id}`, { method: "DELETE" });
      state.status = { ok: true, text: t("models.removed") };
      await load(state.draft.id);
      onChange();
    } catch (e) { state.status = { ok: false, text: e.message }; }
  });
}

function addCustom() {
  let n = 1;
  while (state.providers.some((p) => p.id === `custom-${n}`)) n++;
  state.selected = `custom-${n}`;
  state.draft = { id: `custom-${n}`, name: "", baseUrl: "https://", keySource: "stored", apiKey: "", envName: "", filePath: "", models: [], model: "", custom: true, isNew: true };
  state.status = null;
  renderDetail();
}

/** Prefer a capable general model when the user has not picked one. */
// Qwen names carry a version (qwen-max, qwen3-max, qwen3.7-plus); prefer the newest of a tier.
const qwenVersion = (name) => (/^qwen(\d+(?:\.\d+)*)?-/i.exec(name)?.[1] ?? "0").split(".").map(Number);
function newestQwen(names) {
  return names.reduce((best, name) => {
    const a = qwenVersion(name), b = qwenVersion(best);
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0) ? name : best;
    return best;
  });
}

export function pickModel(models) {
  const prefs = [/claude-sonnet/, /claude-opus/, /gpt-5/, /gpt-4\.1/, /gpt-4o/, /deepseek-chat/];
  for (const re of prefs) { const m = models.find((x) => re.test(x)); if (m) return m; }
  // Qwen-family endpoints (DashScope, including the Coding Plan) also list third-party models first.
  for (const re of [/^qwen[\d.]*-max\b/i, /^qwen[\d.]*-plus\b/i, /^qwen[\d.]*-coder/i, /^qwen/i]) {
    const matches = models.filter((x) => re.test(x));
    if (matches.length) return newestQwen(matches);
  }
  return models.find((x) => /llama/.test(x)) ?? models[0] ?? null;
}

export function initProviders(changed) {
  onChange = changed || (() => {});
  $("prov-add").addEventListener("click", addCustom);
  document.addEventListener("burt:lang", () => { if (state.draft) render(); renderActive(); });
}

export function showProviders() {
  load();
}
