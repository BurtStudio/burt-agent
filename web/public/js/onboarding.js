// First-run setup: shown until a model provider is connected.
import { getJson, sendJson, h } from "./api.js";
import { t } from "./i18n.js";
import { providerMark, providerName, pickModel } from "./providers.js";

const $ = (id) => document.getElementById(id);
let presets = [];
let chosen = "anthropic";
let status = null;
let busy = false;
let workspace = "";
let done = () => {};

function step(n, title, sub, state) {
  const mark = state === "done" ? "✓" : String(n);
  return h("li", { class: `ob-step ${state}`, "aria-current": state === "current" ? "step" : null },
    h("span", { class: "ob-num" }, mark), h("span", { class: "col" }, h("b", {}, title), h("span", { class: "muted small" }, sub)));
}

function render() {
  const p = presets.find((x) => x.id === chosen) ?? presets[0];
  const keyInput = h("input", { class: "input mono big", id: "ob-key", type: "password", autocomplete: "off", placeholder: t("models.pasteKey") });
  const urlInput = h("input", { class: "input mono", id: "ob-url", type: "url", value: p?.baseUrl ?? "" });
  $("view-onboarding").replaceChildren(
    h("header", { class: "ob-top" },
      h("img", { src: "./favicon.svg", alt: "", width: 32, height: 32, class: "ob-logo" }),
      h("b", { class: "ob-brand" }, "Burt"), h("span", { class: "muted small" }, t("ob.selfHosted")), h("div", { class: "spacer" })),
    h("div", { class: "ob-body" },
      h("ol", { class: "ob-steps", "aria-label": t("ob.steps") },
        step(1, t("ob.s1"), t("ob.s1sub"), "done"),
        step(2, t("ob.s2"), t("ob.s2sub"), "current"),
        step(3, t("ob.s3"), workspace || "—", "pending"),
        h("li", { class: "ob-privacy" }, h("b", {}, t("ob.privacyTitle")), h("span", { class: "muted small" }, t("ob.privacyBody")))),
      h("section", { class: "ob-main" },
        h("span", { class: "muted small" }, t("ob.stepOf", { n: 2, total: 3 })),
        h("h1", {}, t("ob.title")),
        h("p", { class: "muted" }, t("ob.lead")),
        h("div", { class: "ob-tiles", role: "radiogroup", "aria-label": t("models.providers") }, ...presets.map((x) =>
          h("button", { type: "button", role: "radio", class: "ob-tile", "aria-checked": String(x.id === chosen), onclick: () => { chosen = x.id; status = null; render(); } },
            providerMark(x, 36), h("span", { class: "col" }, h("b", {}, providerName(x)), h("span", { class: "muted small" }, x.needsKey ? x.envName : t("ob.noKey")))))),
        h("div", { class: "card" },
          p?.needsKey ? h("label", { class: "field" }, h("span", { class: "field-label" }, `${providerName(p)} API Key`), keyInput,
            h("span", { class: "muted small" }, t("ob.keyHint", { env: p.envName }))) : h("p", {}, t("ob.ollamaHint")),
          h("details", {}, h("summary", {}, t("ob.advanced")), h("label", { class: "field" }, h("span", { class: "field-label" }, "Base URL"), urlInput))),
        status ? h("div", { class: `status ${status.ok ? "ok" : "err"}` }, status.text) : null,
        h("div", { class: "row" },
          h("div", { class: "spacer" }),
          h("button", { type: "button", class: "btn", onclick: () => { location.hash = "#settings/models"; } }, t("ob.later")),
          h("button", { type: "button", class: "btn primary big", disabled: busy, onclick: connect }, busy ? t("ob.checking") : t("ob.connect"))))),
  );
}

async function connect() {
  const p = presets.find((x) => x.id === chosen);
  const apiKey = $("ob-key")?.value.trim() ?? "";
  const baseUrl = $("ob-url")?.value.trim() || p.baseUrl;
  if (p.needsKey && !apiKey) { status = { ok: false, text: t("ob.needKey") }; render(); return; }
  busy = true; status = null; render();
  try {
    const probe = await sendJson(`/api/providers/${p.id}/test`, { apiKey, baseUrl }).catch((e) => ({ ok: false, error: e.message }));
    if (!probe.ok) throw new Error(probe.error || t("models.testFailed"));
    const model = pickModel(probe.models);
    if (!model) throw new Error(t("ob.noModels"));
    await sendJson(`/api/providers/${p.id}`, { baseUrl, keySource: p.needsKey ? "stored" : "none", ...(apiKey ? { apiKey } : {}), models: probe.models, defaultModel: model }, "PUT");
    await sendJson(`/api/providers/${p.id}/default`, { model });
    done(model);
  } catch (e) {
    status = { ok: false, text: e.message };
  } finally {
    busy = false;
    if (location.hash === "#onboarding") render();
  }
}

export async function showOnboarding(onDone) {
  done = onDone || (() => {});
  try {
    const [data, setup] = await Promise.all([getJson("/api/providers"), getJson("/api/setup")]);
    presets = data.providers.filter((x) => x.preset);
    workspace = setup.workspace ?? "";
  } catch {}
  render();
}

export async function needsSetup() {
  try { return (await getJson("/api/setup")).needsSetup === true; } catch { return false; }
}
