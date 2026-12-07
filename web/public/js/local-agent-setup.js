import { getJson, h, sendJson } from "./api.js";
import { tr } from "./i18n.js";
import { agentAvatar } from "./ui.js";

const endpoint = "/api/local-agents/setup";
export const localSetupLabel = () => tr("连接本机智能体", "Connect local agents");

function caption(text, input, picker) {
  return h("div", { class: "local-setup-field" }, h("label", { for: input.id }, text),
    picker ? h("div", { class: "local-setup-path" }, input, picker) : input);
}
function picker(input, kind) {
  if (!window.burtMacDesktop?.pickHermesPath) return null;
  return h("button", { type: "button", class: "btn", "aria-label": kind === "home"
    ? tr("选择配置目录", "Choose configuration folder") : tr("选择程序", "Choose executable"), onclick: async () => {
    try {
      const path = await window.burtMacDesktop.pickHermesPath(kind);
      if (path) input.value = path;
    } catch { /* Manual entry remains available. */ }
  } }, tr("选择…", "Choose…"));
}
function connectionError(code, agent) {
  if (code === "LOCAL_AUTHENTICATION") return tr("Gateway 凭据验证失败，请检查令牌和地址。", "Gateway authentication failed. Check the token and address.");
  if (code === "LOCAL_BAD_REQUEST") return agent === "openclaw"
    ? tr("请输入本机 Gateway 地址，例如 http://127.0.0.1:18789/v1。", "Enter a local Gateway address, such as http://127.0.0.1:18789/v1.")
    : tr("请选择 Hermes 程序和配置目录。", "Choose the Hermes executable and configuration folder.");
  if (code === "LOCAL_TIMEOUT") return tr("检查连接超时，请确认本机服务已启动。", "The check timed out. Make sure the local service is running.");
  return agent === "openclaw"
    ? tr("无法连接 Gateway，请检查本机地址和 HTTP API 设置。", "Could not connect. Check the local Gateway address and HTTP API settings.")
    : tr("无法运行 Hermes，请检查所选程序和配置目录。", "Could not run Hermes. Check the executable and configuration folder.");
}

function connectionForm(agent, heading, controls, values, current, afterSave) {
  const result = h("p", { class: "local-setup-result", role: "status", hidden: true });
  const save = h("button", { type: "submit", class: "btn primary" }, tr("测试并保存", "Test and save"));
  const form = h("form", { class: "local-setup-form", "aria-labelledby": `setup-${agent}-heading` },
    h("div", { class: "local-setup-heading" }, agentAvatar({ name: heading, icon: agent }, 30),
      h("h2", { id: `setup-${agent}-heading` }, heading)),
    h("fieldset", {}, ...controls),
    h("div", { class: "local-setup-actions" }, save, result));
  const fieldset = form.querySelector("fieldset");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (save.disabled) return;
    const draft = { agent, ...values() };
    save.disabled = fieldset.disabled = true;
    result.dataset.state = "";
    result.hidden = false;
    result.textContent = tr("正在测试…", "Testing…");
    try {
      const response = await sendJson(endpoint, draft);
      afterSave(response);
      if (!current()) return;
      result.dataset.state = "success";
      result.textContent = response.running ? tr("连接成功，已保存。", "Connection verified and saved.")
        : tr("配置已保存，暂未检测到 Gateway。", "Saved. Gateway is currently offline.");
    } catch (cause) {
      if (!current()) return;
      result.dataset.state = "error";
      result.textContent = connectionError(cause.message, agent);
    } finally { save.disabled = fieldset.disabled = false; }
  });
  return form;
}

function openclawForm(config, current) {
  const address = h("input", { id: "setup-openclaw-url", type: "url", class: "input", required: true, value: config.url,
    placeholder: "http://127.0.0.1:18789/v1", spellcheck: "false" });
  const token = h("input", { id: "setup-openclaw-token", type: "password", class: "input", autocomplete: "new-password",
    placeholder: config.hasCredential ? tr("已保存，留空沿用", "Saved. Leave blank to keep it.") : "" });
  const source = h("input", { id: "setup-openclaw-import", type: "checkbox" });
  const detected = h("button", { type: "button", class: "btn small", onclick: () => { address.value = config.detectedUrl; syncImport(); } },
    tr("使用检测地址", "Use detected address"));
  const syncImport = () => {
    source.disabled = address.value.trim().replace(/\/$/, "") !== config.detectedUrl || Boolean(token.value.trim());
    if (source.disabled) source.checked = false;
  };
  address.addEventListener("input", syncImport);
  token.addEventListener("input", syncImport);
  syncImport();
  return connectionForm("openclaw", "OpenClaw", [
    caption(tr("Gateway 地址", "Gateway address"), address),
    config.detectedUrl !== config.url ? h("div", { class: "local-setup-detected" },
      h("span", { class: "muted small" }, config.detectedUrl), detected) : null,
    caption(tr("Gateway 令牌", "Gateway token"), token),
    config.canImport ? h("label", { class: "local-setup-check", for: source.id },
      source, tr("使用本机 OpenClaw 的 Gateway 凭据", "Use the local OpenClaw Gateway credential")) : null,
  ], () => ({ url: address.value, token: token.value, importCredential: source.checked }), current, response => {
    token.value = "";
    token.placeholder = response.hasCredential ? tr("已保存，留空沿用", "Saved. Leave blank to keep it.") : "";
    source.checked = false;
    syncImport();
  });
}

function hermesForm(config, current) {
  const home = h("input", { id: "setup-hermes-home", class: "input", required: true, value: config.home, spellcheck: "false" });
  const bin = h("input", { id: "setup-hermes-bin", class: "input", required: true, value: config.bin, spellcheck: "false" });
  const detected = config.detectedBin && (config.detectedBin !== config.bin || config.detectedHome !== config.home);
  return connectionForm("hermes", "Hermes", [
    config.running ? h("p", { class: "local-setup-running small" }, tr("检测到本机 Hermes Gateway 正在运行。", "Local Hermes Gateway is running.")) : null,
    caption(tr("Hermes 程序", "Hermes executable"), bin, picker(bin, "program")),
    caption(tr("Hermes 配置目录", "Hermes configuration folder"), home, picker(home, "home")),
    detected ? h("button", { type: "button", class: "btn small", onclick: () => {
      bin.value = config.detectedBin; home.value = config.detectedHome;
    } }, tr("使用检测配置", "Use detected setup")) : null,
  ], () => ({ bin: bin.value.trim(), home: home.value.trim() }), current, () => {});
}

export function showLocalAgentSetup(root, current) {
  const content = h("div", { class: "local-setup-content" });
  root.replaceChildren(h("div", { class: "local-page-pad local-setup" },
    h("header", { class: "local-page-head" }, h("h1", { id: "local-page-title" }, localSetupLabel()),
      h("a", { class: "btn small", href: "#local-agents" }, tr("返回智能体", "Back to Agents"))),
    h("p", { class: "muted" }, tr("连接后可以直接聊天和查看定时任务。", "Connect to chat and view scheduled tasks.")), content));
  async function load() {
    content.replaceChildren(h("p", { role: "status", class: "muted" }, tr("正在检测本机连接…", "Detecting local connections…")));
    try {
      const config = await getJson(endpoint);
      if (current()) content.replaceChildren(openclawForm(config.openclaw, current), hermesForm(config.hermes, current));
    } catch {
      if (current()) content.replaceChildren(h("p", { role: "status" }, tr("无法读取本机连接设置。", "Could not load local connection settings.")),
        h("button", { type: "button", class: "btn", onclick: load }, tr("重试", "Retry")));
    }
  }
  void load();
}
