// Settings → Models & keys: provider list, key storage, test connection, default model.
import { getJson, sendJson, h } from "./api.js";
import { bindI18n, t, tr, translateError } from "./i18n.js";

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

export const providerRevisionKey = "burt:providers-revision";
let state = { providers: [], active: null, defaultProvider: null, shared: false, sharedDefault: null, selected: null, draft: null, status: null, busy: false };
let onChange = () => {};
let sharedOnly = false;
// Each project frame and the shared settings page have their own in-memory edits.
const drafts = new Map();
let baseline;
let loadRevision = 0;

function rememberEdit(key, value) {
  const d = state.draft;
  d[key] = value;
  const patch = drafts.get(d.id) ?? {};
  const unchanged = key === "models" ? value.length === baseline.models.length && value.every((m, i) => m === baseline.models[i]) : value === baseline[key];
  if (unchanged) delete patch[key]; else patch[key] = value;
  // A pending credential must stay paired with the endpoint the user saw when entering it.
  if (d.apiKey) patch.baseUrl = d.baseUrl;
  else if (patch.baseUrl === baseline.baseUrl) delete patch.baseUrl;
  if (Object.keys(patch).length) drafts.set(d.id, patch); else drafts.delete(d.id);
}

function changed() {
  onChange();
  document.dispatchEvent(new Event("burt:providers-changed"));
  if (state.shared) {
    try { localStorage.setItem(providerRevisionKey, crypto.randomUUID()); } catch { /* The current project's settings are still live. */ }
  }
}

function draftFor(p) {
  return { id: p.id, name: p.name, baseUrl: p.baseUrl, keySource: p.keySource === "none" ? (p.needsKey ? "stored" : "none") : p.keySource,
    keyRef: p.keyRef || (p.keySource === "env" ? "" : ""), envName: p.keySource === "env" ? p.keyRef : p.envName, filePath: p.keySource === "file" ? p.keyRef : "",
    apiKey: "", models: [...p.models], model: state.shared && state.active?.providerId === p.id ? state.active.model : p.defaultModel, custom: !p.preset, isNew: false };
}

async function load(selectId) {
  const revision = ++loadRevision;
  try {
    const data = await getJson("/api/providers");
    if (revision !== loadRevision) return;
    state.providers = data.providers;
    state.shared = data.shared === true;
    state.sharedDefault = data.sharedDefault;
    const sharedProvider = sharedOnly && data.providers.find(provider => provider.id === data.sharedDefault?.providerId);
    state.active = sharedOnly ? (sharedProvider ? { ...data.sharedDefault, providerName: sharedProvider.name } : null) : data.active;
    state.defaultProvider = sharedOnly ? sharedProvider?.id ?? null : data.defaultProvider;
    const keep = selectId ?? state.selected ?? state.defaultProvider ?? data.providers[0]?.id;
    select(keep, true);
  } catch (e) {
    if (revision !== loadRevision) return;
    if (state.draft) { state.status = { ok: false, text: e.message }; render(); return; }
    $("prov-detail").replaceChildren(h("div", { class: "card msg-error" }, t("common.error", { msg: e.message })));
  }
  renderActive();
}

function select(id, keepStatus) {
  const p = state.providers.find((x) => x.id === id);
  if (p) baseline = draftFor(p);
  else if (drafts.get(id)?.isNew) baseline = { id, name: "", baseUrl: "https://", keySource: "stored", apiKey: "", envName: "", filePath: "", models: [], model: "", custom: true, isNew: true };
  else if (state.providers.length) return select(state.providers[0].id, keepStatus);
  else return;
  state.selected = id;
  state.draft = { ...baseline, ...drafts.get(id) };
  if (!keepStatus) state.status = null;
  render();
}

function renderActive() {
  const a = state.active;
  const host = $("prov-active");
  host.replaceChildren(a
    ? h("div", { class: "active-model" }, providerMark({ id: a.providerId, name: a.providerName }, 28),
        h("div", { class: "col" }, h("b", {}, providerName(a)), h("span", { class: "mono small" }, a.model),
          sharedOnly ? null : h("span", { class: "muted small" }, a.source === "env" ? t("models.fromEnv") : t("models.fromUi"))))
    : h("span", {}, sharedOnly ? tr("尚未设置公共默认模型", "No shared default model set") : t("models.noneActive")));
  if (state.shared && !sharedOnly) host.append(h("p", { class: "muted small" }, tr("服务商和密钥供所有项目使用。每个项目可以选择自己的模型。", "Providers and keys are shared. Each project can choose its own model.")));
}

function renderPicker() {
  const choices = [...state.providers];
  for (const [id, edit] of drafts) {
    if (edit.isNew && !state.providers.some(p => p.id === id)) choices.push({ id, name: edit.name || t("models.customTitle") });
  }
  const unsaved = tr("未保存", "Unsaved");
  const label = p => drafts.has(p.id) ? `${providerName(p)} · ${unsaved}` : providerName(p);
  const picker = $("prov-picker");
  picker.replaceChildren(...choices.map(p => h("option", { value: p.id }, label(p))));
  picker.value = state.selected ?? "";
  picker.disabled = state.busy;
  $("prov-add").disabled = state.busy;
  $("prov-items").replaceChildren(...choices.map((p) => h("button", {
    type: "button", class: "prov-item", disabled: state.busy, "aria-pressed": String(p.id === state.selected), onclick: () => select(p.id),
  }, providerMark(p), h("span", { class: "col" }, h("b", {}, label(p)), h("span", { class: "muted small mono" }, p.configured ? (p.keyHint || t("models.noKeyNeeded")) : t("models.notConfigured"))),
    p.id === state.defaultProvider ? h("span", { class: "pill" }, sharedOnly ? tr("公共默认", "Shared default")
      : state.shared ? tr("本项目", "This project") : t("models.default")) : h("span", { class: `dot ${p.configured ? "on" : ""}`, "aria-hidden": "true" }))));
}

function render() {
  renderPicker();
  renderDetail();
}

function field(label, input, hint) {
  return h("label", { class: "field" }, h("span", { class: "field-label" }, label), input, hint ? h("span", { class: "muted small" }, hint) : null);
}

function renderDetail() {
  const d = state.draft;
  const p = state.providers.find((x) => x.id === d.id) ?? { id: d.id, name: d.name, needsKey: true, configured: false, preset: false, keyHint: "" };
  const needsKey = p.needsKey !== false;
  const dirty = drafts.has(d.id);
  const discard = h("button", { type: "button", class: "btn small", hidden: !dirty, onclick: () => {
    drafts.delete(d.id);
    select(d.id);
  } }, tr("放弃编辑", "Discard edits"));
  const edit = (key, value) => {
    const wasDirty = drafts.has(d.id);
    rememberEdit(key, value);
    discard.hidden = !drafts.has(d.id);
    if (wasDirty !== drafts.has(d.id) || (key === "name" && d.isNew)) renderPicker();
    if (state.status) {
      state.status = null;
      $("prov-detail").querySelector(".detail-foot .status")?.remove();
    }
  };
  const bind = (key) => (e) => edit(key, e.target.value);

  const keyInput = h("input", { class: "input mono", type: "password", autocomplete: "off", placeholder: p.keySource === "stored" && p.keyHint ? t("models.keySaved", { hint: p.keyHint }) : t("models.pasteKey"), oninput: bind("apiKey") });
  keyInput.value = d.apiKey;
  const sources = needsKey ? [["stored", t("models.srcStored"), t("models.srcStoredHint")], ["env", t("models.srcEnv"), ""], ["file", t("models.srcFile"), ""]] : [];
  const sourceBox = h("div", { class: "src-grid", role: "radiogroup", "aria-label": t("models.keySource") }, ...sources.map(([id, label, hint]) =>
    h("button", { type: "button", role: "radio", class: "src-opt", "aria-checked": String(d.keySource === id), onclick: () => { edit("keySource", id); renderDetail(); } },
      h("b", {}, label), hint ? h("span", { class: "muted small" }, hint) : null)));

  let keyArea = null;
  if (needsKey && d.keySource === "stored") keyArea = field("API Key", keyInput, p.keySource === "stored" ? t("models.keyKeepHint") : t("models.keyVerifyHint"));
  if (needsKey && d.keySource === "env") keyArea = field(t("models.envName"), h("input", { class: "input mono", value: d.envName || "", placeholder: p.envName || "MY_API_KEY", oninput: bind("envName") }), t("models.envHint"));
  if (needsKey && d.keySource === "file") keyArea = field(t("models.filePath"), h("input", { class: "input mono", value: d.filePath || "", placeholder: "/run/secrets/api_key", oninput: bind("filePath") }), t("models.fileHint"));

  const modelList = d.models.length
    ? h("div", { class: "model-list", role: "radiogroup", "aria-label": t("models.models") }, ...d.models.slice(0, 200).map((m) =>
        h("button", { type: "button", role: "radio", class: "model-opt", "aria-checked": String(d.model === m), onclick: () => { edit("model", m); renderDetail(); } }, h("span", { class: "mono" }, m))))
    : h("p", { class: "muted small" }, t("models.noModels"));
  const manualModel = h("input", { class: "input mono", value: d.model || "", placeholder: tr("输入服务商提供的准确模型 ID", "Enter the provider's exact model ID"), oninput: bind("model") });

  const status = state.status ? h("div", { class: `status ${state.status.ok ? "ok" : "err"}` }, state.status.text) : null;
  const isDefault = state.defaultProvider === d.id;

  $("prov-detail").replaceChildren(
    h("div", { class: "detail-head" }, providerMark(p, 44),
      h("div", { class: "col" }, h("h2", {}, d.custom ? (d.name || t("models.customTitle")) : providerName(p)), h("span", { class: "muted small mono" }, d.baseUrl)),
      h("div", { class: "spacer" }), state.sharedDefault?.providerId === d.id ? h("span", { class: "pill" }, tr("公共默认", "Shared default")) : null,
      isDefault && !sharedOnly ? h("span", { class: "pill strong" }, state.shared ? tr("本项目", "This project") : t("models.isDefault")) : null),
    h("div", { class: "card" },
      d.custom ? field(t("models.name"), h("input", { class: "input", value: d.name || "", oninput: bind("name") })) : null,
      needsKey ? h("div", { class: "field" }, h("span", { class: "field-label" }, t("models.keySource")), sourceBox) : h("p", { class: "muted" }, t("models.localNoKey")),
      keyArea,
      field("Base URL", h("input", { class: "input mono", type: "url", value: d.baseUrl || "", oninput: bind("baseUrl") }), t("models.baseUrlHint"))),
    h("div", { class: "card" },
      h("div", { class: "row" }, h("h3", {}, t("models.models")), h("div", { class: "spacer" }),
        h("button", { type: "button", class: "btn small", disabled: state.busy, onclick: () => test(true) }, t("models.refresh"))),
      modelList, field(t("models.modelManual"), manualModel)),
    h("div", { class: "detail-foot" }, status, discard, h("div", { class: "spacer" }),
      p.configured ? h("button", { type: "button", class: "btn danger", disabled: state.busy, onclick: remove }, t("models.remove")) : null,
      h("button", { type: "button", class: "btn", disabled: state.busy, onclick: () => test(false) }, t("models.test")),
      h("button", { type: "button", class: "btn", disabled: state.busy, onclick: save }, t("models.save")),
      state.shared && !sharedOnly ? h("button", { type: "button", class: "btn", disabled: state.busy || !p.configured, onclick: () => void makeDefault("shared") }, tr("设为公共默认", "Set shared default")) : null,
      sharedOnly ? h("button", { type: "button", class: "btn primary", disabled: state.busy || !state.shared, onclick: () => void makeDefault("shared") },
        p.configured ? tr("设为公共默认", "Set shared default") : tr("保存并设为公共默认", "Save and set shared default"))
        : h("button", { type: "button", class: "btn primary", disabled: state.busy || (state.shared && !p.configured), onclick: () => void makeDefault() },
          state.shared ? tr("在本项目使用", "Use in this project") : isDefault ? t("models.updateDefault") : t("models.setDefault"))),
  );
  $("prov-detail").inert = state.busy;
}

function payload() {
  const d = state.draft;
  const body = { baseUrl: d.baseUrl, models: d.models };
  if (d.custom) body.name = d.name;
  const p = state.providers.find((x) => x.id === d.id);
  if (!state.shared || !p?.configured) body.defaultModel = d.model || "";
  if (p && p.needsKey === false) { body.keySource = "none"; return body; }
  body.keySource = d.keySource;
  if (d.keySource === "stored" && d.apiKey.trim()) body.apiKey = d.apiKey.trim();
  if (d.keySource === "env") body.keyRef = (d.envName || p?.envName || "").trim();
  if (d.keySource === "file") body.keyRef = (d.filePath || "").trim();
  return body;
}

async function busy(fn) {
  if (state.busy) return;
  ++loadRevision;
  state.busy = true; render();
  try { await fn(); } finally { state.busy = false; render(); }
}

function test(fromRefresh) {
  return busy(async () => {
    const d = state.draft;
    try {
      const r = await sendJson(`/api/providers/${d.id}/test`, { apiKey: d.keySource === "stored" ? d.apiKey.trim() : "", baseUrl: d.baseUrl });
      if (r.ok) {
        rememberEdit("models", r.models);
        if (!d.model || !r.models.includes(d.model)) rememberEdit("model", pickModel(r.models) ?? d.model);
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
      const id = state.selected;
      await saveProvider(id);
      state.status = { ok: true, text: drafts.has(id)
        ? tr("服务商已保存。请选择在哪里使用新模型。", "Provider saved. Choose where to use the new model.")
        : t("models.saved") };
      await load(id);
      changed();
    } catch (e) { state.status = { ok: false, text: e.message }; }
  });
}

async function saveProvider(id) {
  const body = payload();
  const { provider } = await sendJson(`/api/providers/${id}`, body, "PUT");
  const index = state.providers.findIndex(p => p.id === id);
  if (index < 0) state.providers.push(provider); else state.providers[index] = provider;
  const edits = drafts.get(id);
  // A project/shared model selection is applied separately from connection settings.
  if (!Object.hasOwn(body, "defaultModel") && edits && Object.hasOwn(edits, "model")) drafts.set(id, { model: edits.model });
  else drafts.delete(id);
  select(id, true);
}

async function makeDefault(scope) {
  await busy(async () => {
    try {
      const { id, model } = state.draft;
      if (!model) throw new Error(t("models.pickModel"));
      const provider = state.providers.find(p => p.id === id);
      if (!state.shared || (sharedOnly && !provider?.configured)) await saveProvider(id);
      await sendJson(`/api/providers/${id}/default`, { model, scope });
      const edits = drafts.get(id);
      if (edits) {
        delete edits.model;
        if (!Object.keys(edits).length) drafts.delete(id);
      }
      state.status = { ok: true, text: t("models.defaultSet", { model }) };
      await load(id);
      changed();
    } catch (e) { state.status = { ok: false, text: e.message }; }
  });
}

async function remove() {
  const confirmation = t("models.removeConfirm", { name: state.draft.name });
  if (!window.confirm(state.shared ? confirmation + "\n" + tr("这会影响使用此服务商的所有项目。", "This affects every project using this provider.") : confirmation)) return;
  await busy(async () => {
    try {
      await sendJson(`/api/providers/${state.draft.id}`, {}, "DELETE");
      drafts.delete(state.draft.id);
      state.status = { ok: true, text: t("models.removed") };
      await load(state.draft.id);
      changed();
    } catch (e) { state.status = { ok: false, text: e.message }; }
  });
}

function addCustom() {
  const id = `custom-${Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("")}`;
  drafts.set(id, { isNew: true });
  select(id);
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

export function initProviders(changed, options = {}) {
  onChange = changed || (() => {});
  sharedOnly = options.sharedOnly === true;
  $("models-layout").append(
    h("div", { class: "settings-model-context" },
      bindI18n(h("strong"), sharedOnly ? "models.sharedDefaultLabel" : "models.inUse"),
      h("div", { id: "prov-active", class: "muted" }, "—")),
    h("aside", { class: "prov-list", "data-i18n-aria": "models.providers", "aria-label": t("models.providers") },
      h("label", { class: "provider-picker" }, bindI18n(h("span", { class: "settings-label" }), "models.providers"),
        h("select", { class: "input", id: "prov-picker" })),
      bindI18n(h("div", { class: "settings-label prov-list-label" }), "models.providers"),
      h("div", { id: "prov-items", class: "prov-items" }),
      bindI18n(h("button", { type: "button", class: "btn", id: "prov-add" }), "models.addCustom")),
    h("section", { class: "prov-detail", id: "prov-detail", "aria-live": "polite" }),
    h("details", { class: "settings-info settings-key-info" },
      bindI18n(h("summary"), "models.securityTitle"),
      bindI18n(h("p", { class: "muted small" }), "models.securityBody")),
  );
  $("prov-add").addEventListener("click", addCustom);
  $("prov-picker").addEventListener("change", event => select(event.currentTarget.value));
  document.addEventListener("burt:lang", () => { if (state.draft) render(); renderActive(); });
}

export function showProviders() {
  if (!state.busy) load();
}
