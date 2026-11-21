// Chinese and English stay at call sites; Japanese uses the English source as its key.
import { JA } from "./ja.js";
const DICT = {
  "zh-CN": {
    "nav.main": "主导航", "nav.workspace": "工作台", "nav.settings": "设置", "nav.tasks": "任务", "nav.groups": "群组", "nav.agents": "智能体", "nav.memory": "记忆", "nav.skills": "技能", "nav.runs": "运行记录", "nav.inbox": "待确认", "top.preview": "UI 预览",
    "theme.toggle": "切换浅色 / 深色", "theme.light": "浅色", "theme.dark": "深色", "theme.system": "跟随系统",
    "top.save": "保存", "top.terminal": "终端", "top.agent": "智能体", "top.branch": "分支", "top.newBranch": "新建分支",
    "side.label": "工作区", "side.files": "文件", "side.search": "搜索", "side.git": "Git", "side.refresh": "刷新",
    "search.placeholder": "在工作区中搜索", "search.none": "没有找到结果", "search.failed": "搜索失败",
    "tree.empty": "空文件夹", "tree.failed": "读取失败",
    "git.staged": "已暂存", "git.changes": "更改", "git.clean": "没有未提交的更改", "git.notRepo": "当前工作区不是 Git 仓库",
    "git.commit": "提交", "git.push": "推送", "git.commitPush": "暂存全部、提交并推送", "git.pushed": "已推送", "top.changes": "改动 · {n}", "git.commitPlaceholder": "提交信息（Ctrl+Enter 提交）", "git.stageAll": "全部暂存", "git.unstageAll": "全部取消",
    "git.history": "最近提交", "git.noCommits": "还没有提交", "git.msgRequired": "请先填写提交信息", "git.newBranchPrompt": "新分支名称",
    "git.stage": "暂存", "git.unstage": "取消暂存", "git.diff": "查看差异",
    "editor.empty": "从左侧打开一个文件", "editor.saved": "已保存", "editor.saveFailed": "保存失败：{msg}", "editor.openFailed": "打开失败：{msg}",
    "editor.loading": "编辑器加载中…", "editor.unavailable": "编辑器组件加载失败（需要访问 cdn.jsdelivr.net）",
    "term.closed": "[终端已关闭]", "term.error": "[终端连接出错]", "term.unavailable": "终端组件加载失败（需要访问 cdn.jsdelivr.net）",
    "common.close": "关闭", "common.error": "出错了：{msg}",
    "agent.new": "新对话", "agent.history": "历史对话", "agent.stopNew": "停止并新建", "agent.close": "关闭对话面板", "tool.cancelled": "已取消", "tool.unknown": "结果未记录", "agent.send": "发送", "agent.placeholder": "发消息给 Burt…（Ctrl+Enter 发送）",
    "agent.hint": "写文件和执行命令前会先问你", "agent.emptyTitle": "有什么可以帮你？",
    "agent.emptyBody": "我可以读代码、改文件、运行命令。写文件和执行命令前都会先征求你的同意。",
    "agent.failed": "请求失败（{status}）：{msg}", "agent.network": "网络错误：{msg}",
    "tool.running": "运行中", "tool.ok": "完成", "tool.error": "失败", "tool.denied": "已拒绝",
    "perm.title": "{tool} 请求执行", "perm.allowOnce": "允许一次", "perm.allowSession": "本会话始终允许", "perm.deny": "拒绝",
    "perm.sending": "发送中…", "perm.expired": "这个请求已过期", "perm.sendFailed": "发送失败：{msg}",
    "perm.allowedOnce": "已允许一次", "perm.allowedSession": "本会话已允许", "perm.denied": "已拒绝",
    "usage.tokens": "{n} tokens", "usage.detail": "本次对话：输入 {in} · 输出 {out}",
    "settings.general": "通用", "settings.models": "模型与密钥", "settings.policies": "沙箱与权限", "settings.budget": "价格与预算", "settings.currentModel": "当前模型",
    "models.providers": "模型服务商", "models.addCustom": "+ 添加 OpenAI 兼容服务", "models.inUse": "当前对话使用",
    "models.securityTitle": "密钥安全", "models.securityBody": "完整密钥只保存在服务端（加密存储，或引用环境变量 / 密钥文件），界面只显示末 4 位，日志里不会出现。",
    "models.fromEnv": "来自环境变量配置", "models.fromUi": "在界面中设置", "models.noneActive": "还没有可用的模型", "models.noKeyNeeded": "无需密钥",
    "models.notConfigured": "未配置", "models.default": "默认", "models.isDefault": "当前默认", "models.keySaved": "已保存 · {hint}（留空表示不修改）",
    "models.pasteKey": "粘贴你的 API Key", "models.srcStored": "服务端加密保存", "models.srcStoredHint": "在这里填写，落盘加密", "models.srcEnv": "环境变量",
    "models.srcFile": "密钥文件", "models.keySource": "密钥存放方式", "models.keyKeepHint": "已保存的密钥只显示末 4 位，填入新值会覆盖。", "models.keyVerifyHint": "保存前可以先「测试连接」验证。",
    "models.envName": "环境变量名", "models.envHint": "服务启动时读取，修改环境变量后需要重启服务。", "models.filePath": "密钥文件路径（绝对路径）", "models.fileHint": "文件需为普通文件且权限 600。",
    "models.models": "可用模型", "models.noModels": "点「从接口刷新」获取模型列表，或在下面手动填写。", "models.modelPlaceholder": "例如 claude-sonnet-5-5", "models.modelManual": "使用的模型",
    "models.customTitle": "自定义服务", "models.name": "名称", "models.localNoKey": "本地模型服务，不需要 API Key。", "models.baseUrlHint": "可改为自建代理或网关地址。",
    "models.refresh": "从接口刷新", "models.remove": "移除", "models.test": "测试连接", "models.save": "保存", "models.setDefault": "设为默认", "models.updateDefault": "保存为默认",
    "models.testOk": "连接正常 · {n} 个模型可用", "models.testFailed": "连接失败", "models.refreshed": "已刷新 · {n} 个模型", "models.saved": "已保存",
    "models.pickModel": "请先选择一个模型", "models.defaultSet": "已设为默认：{model}", "models.removeConfirm": "移除「{name}」的配置和已保存的密钥？", "models.removed": "已移除",
    "ob.selfHosted": "自托管", "ob.steps": "设置步骤", "ob.s1": "管理员账号", "ob.s1sub": "已从密码文件读取", "ob.s2": "连接模型", "ob.s2sub": "至少一个服务商", "ob.s3": "工作区",
    "ob.privacyTitle": "你的数据留在这台服务器", "ob.privacyBody": "代码、对话和密钥只会发给你配置的模型服务商。", "ob.stepOf": "第 {n} 步，共 {total} 步",
    "ob.title": "连接一个模型服务商", "ob.lead": "选一个你已有密钥的服务商；没有密钥也可以先用本机的 Ollama。", "ob.noKey": "本机 · 免密钥",
    "ob.keyHint": "会先用它请求一次模型列表来验证；也可以之后改用环境变量 {env}。", "ob.ollamaHint": "会连接本机 Ollama（默认 http://localhost:11434），不需要密钥。",
    "ob.advanced": "高级：自定义 Base URL / 代理", "ob.later": "稍后配置", "ob.checking": "验证中…", "ob.connect": "验证并继续", "ob.needKey": "请先粘贴 API Key",
    "ob.noModels": "连接成功，但没有返回可用模型", "agent.needsSetup": "还没有配置模型。", "agent.openSettings": "去设置",
    "settings.title": "设置", "settings.language": "语言", "settings.languageHint": "界面立即切换，不用刷新。",
    "settings.moreLanguages": "更多语言欢迎社区翻译。", "settings.appearance": "外观", "settings.model": "模型",
    "settings.provider": "服务商", "settings.modelName": "模型",
    "settings.modelHint": "模型和 API Key 目前在服务端配置（环境变量或密钥文件），界面管理会在后续版本加入。",
    "settings.about": "关于", "settings.version": "版本", "settings.workspace": "工作区", "settings.license": "许可证",
  },
  en: {
    "nav.main": "Main", "nav.workspace": "Workspace", "nav.settings": "Settings", "nav.tasks": "Tasks", "nav.groups": "Groups", "nav.agents": "Agents", "nav.memory": "Memory", "nav.skills": "Skills", "nav.runs": "Runs", "nav.inbox": "Approvals", "top.preview": "UI preview",
    "theme.toggle": "Toggle light / dark", "theme.light": "Light", "theme.dark": "Dark", "theme.system": "System",
    "top.save": "Save", "top.terminal": "Terminal", "top.agent": "Agent", "top.branch": "Branch", "top.newBranch": "New branch",
    "side.label": "Workspace", "side.files": "Files", "side.search": "Search", "side.git": "Git", "side.refresh": "Refresh",
    "search.placeholder": "Search the workspace", "search.none": "No results", "search.failed": "Search failed",
    "tree.empty": "Empty folder", "tree.failed": "Could not read folder",
    "git.staged": "Staged", "git.changes": "Changes", "git.clean": "No uncommitted changes", "git.notRepo": "This workspace is not a Git repository",
    "git.commit": "Commit", "git.push": "Push", "git.commitPush": "Stage all, commit and push", "git.pushed": "Pushed", "top.changes": "Changes · {n}", "git.commitPlaceholder": "Commit message (Ctrl+Enter to commit)", "git.stageAll": "Stage all", "git.unstageAll": "Unstage all",
    "git.history": "Recent commits", "git.noCommits": "No commits yet", "git.msgRequired": "Write a commit message first", "git.newBranchPrompt": "New branch name",
    "git.stage": "Stage", "git.unstage": "Unstage", "git.diff": "View diff",
    "editor.empty": "Open a file from the sidebar", "editor.saved": "Saved", "editor.saveFailed": "Save failed: {msg}", "editor.openFailed": "Could not open: {msg}",
    "editor.loading": "Loading editor…", "editor.unavailable": "Editor failed to load (needs access to cdn.jsdelivr.net)",
    "term.closed": "[terminal closed]", "term.error": "[terminal connection error]", "term.unavailable": "Terminal failed to load (needs access to cdn.jsdelivr.net)",
    "common.close": "Close", "common.error": "Something went wrong: {msg}",
    "agent.new": "New chat", "agent.history": "History", "agent.stopNew": "Stop & new chat", "agent.close": "Close chat panel", "tool.cancelled": "Cancelled", "tool.unknown": "Result not recorded", "agent.send": "Send", "agent.placeholder": "Message Burt… (Ctrl+Enter to send)",
    "agent.hint": "Asks before writing files or running commands", "agent.emptyTitle": "What can I help with?",
    "agent.emptyBody": "I can read code, edit files and run commands. I ask before writing files or running anything.",
    "agent.failed": "Request failed ({status}): {msg}", "agent.network": "Network error: {msg}",
    "tool.running": "Running", "tool.ok": "Done", "tool.error": "Failed", "tool.denied": "Denied",
    "perm.title": "{tool} wants to run", "perm.allowOnce": "Allow once", "perm.allowSession": "Allow for this session", "perm.deny": "Deny",
    "perm.sending": "Sending…", "perm.expired": "This request has expired", "perm.sendFailed": "Could not send: {msg}",
    "perm.allowedOnce": "Allowed once", "perm.allowedSession": "Allowed for this session", "perm.denied": "Denied",
    "usage.tokens": "{n} tokens", "usage.detail": "This chat: input {in} · output {out}",
    "settings.general": "General", "settings.models": "Models & keys", "settings.policies": "Sandbox & permissions", "settings.budget": "Prices & budget", "settings.currentModel": "Current model",
    "models.providers": "Model providers", "models.addCustom": "+ Add OpenAI-compatible service", "models.inUse": "Used by chat",
    "models.securityTitle": "Key safety", "models.securityBody": "Full keys stay on the server (encrypted, or referenced from an environment variable / key file). The UI only shows the last 4 characters and keys never appear in logs.",
    "models.fromEnv": "From environment configuration", "models.fromUi": "Set in the UI", "models.noneActive": "No model available yet", "models.noKeyNeeded": "No key needed",
    "models.notConfigured": "Not configured", "models.default": "Default", "models.isDefault": "Current default", "models.keySaved": "Saved · {hint} (leave empty to keep)",
    "models.pasteKey": "Paste your API key", "models.srcStored": "Encrypted on server", "models.srcStoredHint": "Enter it here, encrypted at rest", "models.srcEnv": "Environment variable",
    "models.srcFile": "Key file", "models.keySource": "Where the key lives", "models.keyKeepHint": "Saved keys show only the last 4 characters; a new value replaces it.", "models.keyVerifyHint": "Use Test connection to verify before saving.",
    "models.envName": "Environment variable", "models.envHint": "Read by the server process; restart after changing it.", "models.filePath": "Key file (absolute path)", "models.fileHint": "Must be a regular file with mode 600.",
    "models.models": "Available models", "models.noModels": "Use Refresh to load the model list, or type a model below.", "models.modelPlaceholder": "e.g. claude-sonnet-5-5", "models.modelManual": "Model to use",
    "models.customTitle": "Custom service", "models.name": "Name", "models.localNoKey": "Local model server, no API key needed.", "models.baseUrlHint": "Can point at your own proxy or gateway.",
    "models.refresh": "Refresh from API", "models.remove": "Remove", "models.test": "Test connection", "models.save": "Save", "models.setDefault": "Set as default", "models.updateDefault": "Save as default",
    "models.testOk": "Connected · {n} models available", "models.testFailed": "Connection failed", "models.refreshed": "Refreshed · {n} models", "models.saved": "Saved",
    "models.pickModel": "Pick a model first", "models.defaultSet": "Default set: {model}", "models.removeConfirm": "Remove the configuration and stored key for \"{name}\"?", "models.removed": "Removed",
    "ob.selfHosted": "Self-hosted", "ob.steps": "Setup steps", "ob.s1": "Admin account", "ob.s1sub": "Read from the password file", "ob.s2": "Connect a model", "ob.s2sub": "At least one provider", "ob.s3": "Workspace",
    "ob.privacyTitle": "Your data stays on this server", "ob.privacyBody": "Code, chats and keys only go to the model provider you configure.", "ob.stepOf": "Step {n} of {total}",
    "ob.title": "Connect a model provider", "ob.lead": "Pick a provider you have a key for. No key? Start with Ollama on this machine.", "ob.noKey": "Local · no key",
    "ob.keyHint": "We list models once to verify it. You can switch to the {env} environment variable later.", "ob.ollamaHint": "Connects to Ollama on this machine (default http://localhost:11434). No key needed.",
    "ob.advanced": "Advanced: custom base URL / proxy", "ob.later": "Set up later", "ob.checking": "Checking…", "ob.connect": "Verify and continue", "ob.needKey": "Paste an API key first",
    "ob.noModels": "Connected, but no models were returned", "agent.needsSetup": "No model is configured yet.", "agent.openSettings": "Open settings",
    "settings.title": "Settings", "settings.language": "Language", "settings.languageHint": "Applies immediately, no reload.",
    "settings.moreLanguages": "More languages welcome from the community.", "settings.appearance": "Appearance", "settings.model": "Model",
    "settings.provider": "Provider", "settings.modelName": "Model",
    "settings.modelHint": "Models and API keys are configured on the server for now (environment variables or key files). Managing them in the UI comes in a later version.",
    "settings.about": "About", "settings.version": "Version", "settings.workspace": "Workspace", "settings.license": "License",
  },
};

const NAMES = { "zh-CN": "简体中文", en: "English", ja: "日本語" };
export const LANGUAGES = Object.keys(NAMES).map((id) => ({
  id, name: NAMES[id] ?? id,
  progress: `${Math.round(((id === "ja" ? Object.values(DICT.en).filter(text => Object.hasOwn(JA, text) && JA[text]).length : Object.keys(DICT[id]).length) / Object.keys(DICT.en).length) * 100)}%`,
}));

const KEY = "burt-lang";

function detect() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && Object.hasOwn(NAMES, saved)) return saved;
  } catch {}
  const nav = (navigator.language || "en").toLowerCase();
  return nav.startsWith("ja") ? "ja" : nav.startsWith("zh") ? "zh-CN" : "en";
}

let current = detect();

export function lang() {
  return current;
}

export function t(key, vars) {
  const source = DICT.en[key] ?? key;
  return formatText(current === "ja" ? japanese(source) : DICT[current]?.[key] ?? source, vars);
}

const missingJapanese = new Set();
function japanese(source) {
  if (Object.hasOwn(JA, source) && JA[source]) return JA[source];
  if (globalThis.BURT_DEV === true && !missingJapanese.has(source)) {
    missingJapanese.add(source);
    console.warn("[i18n] Missing Japanese translation:", source);
  }
  return source;
}

/** Substitute after translation so source keys are stable and values stay literal. */
export function formatText(text, values) {
  return values ? text.replace(/\{([\w]+)\}/g, (placeholder, key) => Object.hasOwn(values, key) ? String(values[key]) : placeholder) : text;
}

/** Only known application errors are translated; external diagnostics remain verbatim. */
const APPLICATION_MESSAGES = {
  "This chat already has a reply in progress.": ["这个对话正在回复，请等待完成或先停止。", "This chat already has a reply in progress."],
  "Command cancelled before execution": ["命令在执行前已取消", "Command cancelled before execution"],
  "Container cleanup could not be verified. Stop this run and check Docker.": ["无法确认容器已清理。请停止本次运行并检查 Docker。", "Container cleanup could not be verified. Stop this run and check Docker."],
  "A rejected draft cannot be approved": ["已拒绝的草稿不能再确认。", "A rejected draft cannot be approved"],
  "An enabled GitHub trigger needs a repository, label and prompt": ["启用 GitHub 触发器需要填写仓库、标签和任务模板。", "An enabled GitHub trigger needs a repository, label and prompt"],
  "An enabled local channel needs an allowed sender": ["启用本地渠道需要至少一个允许的发送者。", "An enabled local channel needs an allowed sender"],
  "Approval messages require a run and request identifier": ["确认消息必须包含运行和请求标识。", "Approval messages require a run and request identifier"],
  "Channel approvals are one-time only": ["渠道确认只能使用一次性授权。", "Channel approvals are one-time only"],
  "Channel configuration accepts public fields only": ["渠道配置只能保存公开字段。", "Channel configuration accepts public fields only"],
  "Channel sender allowlist must contain at most 50 identities": ["渠道发送者白名单最多包含 50 个 ID。", "Channel sender allowlist must contain at most 50 identities"],
  "Channel sender identities must be stable IDs without whitespace": ["发送者必须使用不含空白字符的稳定 ID。", "Channel sender identities must be stable IDs without whitespace"],
  "Could not close integration storage": ["无法关闭集成存储。", "Could not close integration storage"],
  "GitHub repository must be owner/name": ["GitHub 仓库必须使用 owner/name 格式。", "GitHub repository must be owner/name"],
  "GitHub trigger capacity is busy": ["GitHub 触发器已达到并发上限，请稍后再试。", "GitHub trigger capacity is busy"],
  "GitHub triggers need a group member": ["GitHub 触发器需要至少一个群组成员。", "GitHub triggers need a group member"],
  "GitHub triggers require enabled built-in members and leader": ["GitHub 触发器的成员和主持人必须是已启用的内置智能体。", "GitHub triggers require enabled built-in members and leader"],
  "GitHub webhook body is too large": ["GitHub Webhook 请求体过大。", "GitHub webhook body is too large"],
  "GitHub webhook body must be JSON": ["GitHub Webhook 请求体必须是 JSON。", "GitHub webhook body must be JSON"],
  "GitHub webhook body timed out": ["读取 GitHub Webhook 请求体超时。", "GitHub webhook body timed out"],
  "GitHub webhook requires an uncompressed JSON body": ["GitHub Webhook 需要未压缩的 JSON 请求体。", "GitHub webhook requires an uncompressed JSON body"],
  "GitHub webhook secret is not configured": ["尚未配置 GitHub Webhook 签名密钥。", "GitHub webhook secret is not configured"],
  "GitHub webhook signature is invalid": ["GitHub Webhook 签名无效。", "GitHub webhook signature is invalid"],
  "Invalid GitHub webhook event": ["GitHub Webhook 事件无效。", "Invalid GitHub webhook event"],
  "Integration service is unavailable": ["集成服务不可用。", "Integration service is unavailable"],
  "Integration storage is closed": ["集成存储已关闭。", "Integration storage is closed"],
  "Integration storage is unavailable": ["集成存储不可用。", "Integration storage is unavailable"],
  "Integration storage operation failed": ["集成存储操作失败。", "Integration storage operation failed"],
  "Invalid GitHub delivery identifier": ["GitHub 投递标识无效。", "Invalid GitHub delivery identifier"],
  "Invalid GitHub event type": ["GitHub 事件类型无效。", "Invalid GitHub event type"],
  "Invalid GitHub trigger settings": ["GitHub 触发器设置无效。", "Invalid GitHub trigger settings"],
  "Invalid GitHub webhook headers": ["GitHub Webhook 请求头无效。", "Invalid GitHub webhook headers"],
  "Invalid channel approval decision": ["渠道确认的答复无效。", "Invalid channel approval decision"],
  "Invalid channel message cursor": ["渠道消息分页标识无效。", "Invalid channel message cursor"],
  "Invalid channel message kind": ["渠道消息类型无效。", "Invalid channel message kind"],
  "Invalid channel message text": ["渠道消息正文无效。", "Invalid channel message text"],
  "Invalid channel public configuration": ["渠道公开配置无效。", "Invalid channel public configuration"],
  "Invalid channel settings": ["渠道设置无效。", "Invalid channel settings"],
  "Invalid comment draft target": ["评论草稿的目标无效。", "Invalid comment draft target"],
  "Invalid comment draft text": ["评论草稿正文无效。", "Invalid comment draft text"],
  "Invalid draft decision": ["草稿审核决定无效。", "Invalid draft decision"],
  "Invalid draft identifier": ["草稿标识无效。", "Invalid draft identifier"],
  "Invalid draft review decision": ["草稿审核决定无效。", "Invalid draft review decision"],
  "Invalid group identifier": ["群组标识无效。", "Invalid group identifier"],
  "Invalid integration text": ["集成配置文本无效。", "Invalid integration text"],
  "Invalid request identifier": ["请求标识无效。", "Invalid request identifier"],
  "Invalid run identifier": ["运行标识无效。", "Invalid run identifier"],
  "Invalid sender identifier": ["发送者标识无效。", "Invalid sender identifier"],
  "Invalid webhook delivery identity": ["Webhook 投递身份无效。", "Invalid webhook delivery identity"],
  "Local channel messages need 1–8000 characters without control characters": ["本地渠道消息需要 1–8,000 个字符，且不能包含控制字符。", "Local channel messages need 1–8000 characters without control characters"],
  "Stored webhook secret is unavailable": ["已保存的 Webhook 签名密钥不可用。", "Stored webhook secret is unavailable"],
  "Text can only be edited while approving a draft": ["只能在确认草稿时编辑正文。", "Text can only be edited while approving a draft"],
  "This channel reply does not match the request": ["渠道回复与当前请求不匹配。", "This channel reply does not match the request"],
  "This external channel has no live connection yet": ["此外部渠道尚未建立真实连接。", "This external channel has no live connection yet"],
  "This group already has an active channel task": ["该群组已有正在进行的渠道任务。", "This group already has an active channel task"],
  "This local test channel is not enabled": ["此本地测试渠道尚未启用。", "This local test channel is not enabled"],
  "This request does not belong to the channel": ["该请求不属于此渠道。", "This request does not belong to the channel"],
  "This request has already ended": ["该请求已经结束。", "This request has already ended"],
  "This sender is not allowed in the channel": ["该发送者不在此渠道的白名单中。", "This sender is not allowed in the channel"],
  "Unknown comment draft": ["找不到该评论草稿。", "Unknown comment draft"],
  "Unsupported chat channel": ["不支持此聊天渠道。", "Unsupported chat channel"],
  "Webhook delivery capacity reached; try again after retained records expire": ["Webhook 投递记录已达到容量上限，请在保留记录过期后重试。", "Webhook delivery capacity reached; try again after retained records expire"],
  "Webhook secret must contain 16 to 4096 bytes without control characters": ["Webhook 签名密钥必须为 16–4096 字节，且不能包含控制字符。", "Webhook secret must contain 16 to 4096 bytes without control characters"],
  "draft text is required": ["请填写草稿正文。", "draft text is required"],
  "draft text is too long": ["草稿正文过长。", "draft text is too long"],
  "draft text must be text": ["草稿正文必须是文本。", "draft text must be text"],
  "requestId is required": ["缺少请求标识。", "requestId is required"],
  "requestId is too long": ["请求标识过长。", "requestId is too long"],
  "requestId must be text": ["请求标识必须是文本。", "requestId must be text"],
  "senderId is required": ["请填写发送者 ID。", "senderId is required"],
  "senderId is too long": ["发送者 ID 过长。", "senderId is too long"],
  "senderId must be text": ["发送者 ID 必须是文本。", "senderId must be text"],
  "text is required": ["请填写文本。", "text is required"],
  "text is too long": ["文本过长。", "text is too long"],
  "text must be text": ["内容必须是文本。", "text must be text"],
  "Invalid A2A agent identifier": ["A2A 智能体标识无效。", "Invalid A2A agent identifier"],
  "A2A authentication requires HTTPS except on loopback addresses": ["A2A 认证头必须通过 HTTPS 发送，仅回环地址允许 HTTP。", "A2A authentication requires HTTPS except on loopback addresses"],
  "A2A cloud metadata addresses are blocked": ["禁止访问 A2A 云元数据地址。", "A2A cloud metadata addresses are blocked"],
  "A2A_INSECURE_AUTH": ["A2A 认证头必须通过 HTTPS 发送，仅回环地址允许 HTTP。", "A2A authentication requires HTTPS except on loopback addresses"],
  "A2A endpoint must be an HTTP(S) URL without credentials, query or fragment": ["A2A 地址必须是 HTTP(S) URL，且不能包含凭据、查询参数或片段。", "A2A endpoint must be an HTTP(S) URL without credentials, query or fragment"],
  "A2A authentication headers must be an object": ["A2A 认证头必须是对象。", "A2A authentication headers must be an object"],
  "A2A authentication headers must be a plain object": ["A2A 认证头必须是普通对象。", "A2A authentication headers must be a plain object"],
  "Invalid A2A authentication header name": ["A2A 认证头名称无效。", "Invalid A2A authentication header name"],
  "A2A authentication supports at most 8 headers": ["A2A 认证最多支持 8 个头。", "A2A authentication supports at most 8 headers"],
  "Invalid A2A authentication header name or value": ["A2A 认证头名称或值无效。", "Invalid A2A authentication header name or value"],
  "A reserved transport header cannot be used for A2A authentication": ["保留的传输头不能用于 A2A 认证。", "A reserved transport header cannot be used for A2A authentication"],
  "Duplicate A2A authentication header names": ["A2A 认证头名称重复（不区分大小写）。", "Duplicate A2A authentication header names"],
  "Invalid A2A authentication header value": ["A2A 认证头的值无效。", "Invalid A2A authentication header value"],
  "An A2A authentication header exceeds 4096 bytes": ["单个 A2A 认证头的值超过 4096 字节。", "An A2A authentication header exceeds 4096 bytes"],
  "A2A authentication headers exceed 16 KiB": ["A2A 认证头总大小超过 16 KiB。", "A2A authentication headers exceed 16 KiB"],
  "Invalid A2A authentication headers": ["A2A 认证头无效。", "Invalid A2A authentication headers"],
  "A2A authentication storage is unavailable": ["A2A 认证存储不可用。", "A2A authentication storage is unavailable"],
  "A2A authentication storage is closed": ["A2A 认证存储已关闭。", "A2A authentication storage is closed"],
  "Could not save A2A authentication": ["无法保存 A2A 认证信息。", "Could not save A2A authentication"],
  "Stored A2A authentication is unavailable": ["已保存的 A2A 认证信息不可用。", "Stored A2A authentication is unavailable"],
  "Could not remove A2A authentication": ["无法移除 A2A 认证信息。", "Could not remove A2A authentication"],
  "Could not close A2A authentication storage": ["无法关闭 A2A 认证存储。", "Could not close A2A authentication storage"],
  "A2A_INVALID_URL": ["A2A 地址无效，请使用不含凭据、查询参数或片段的 HTTP(S) 地址。", "Invalid A2A URL. Use an HTTP(S) URL without credentials, query parameters or a fragment."],
  "A2A_INVALID_HEADERS": ["A2A 认证头无效，请检查名称、值和允许的头类型。", "Invalid A2A authentication headers. Check their names, values and allowed header types."],
  "A2A_INVALID_OPTIONS": ["A2A 请求选项无效。", "The A2A request options are invalid."],
  "A2A_REDIRECT_BLOCKED": ["A2A 重定向已阻止，请直接填写目标地址。", "The A2A redirect was blocked. Configure the destination URL directly."],
  "A2A_NETWORK_ERROR": ["无法连接远端 A2A 服务。", "Could not reach the remote A2A service."],
  "A2A_NETWORK_TIMEOUT": ["远端 A2A 服务的网络请求超时。", "The network request to the remote A2A service timed out."],
  "A2A_TIMEOUT": ["A2A 任务超过执行时限。", "The A2A task exceeded its execution time limit."],
  "A2A_ABORTED": ["A2A 请求已停止。", "The A2A request was stopped."],
  "A2A_HTTP_ERROR": ["远端 A2A 服务返回了 HTTP 错误。", "The remote A2A service returned an HTTP error."],
  "A2A_AUTHENTICATION_REQUIRED": ["远端 A2A 服务要求认证，请检查智能体认证设置。", "The remote A2A service requires authentication. Check the agent authentication settings."],
  "A2A_PROTOCOL_ERROR": ["远端智能体返回了无效的 A2A 数据。", "The remote agent returned invalid A2A data."],
  "A2A_REMOTE_ERROR": ["远端智能体报告 A2A 错误。", "The remote agent reported an A2A error."],
  "A2A_UNSUPPORTED_VERSION": ["不支持该 A2A 版本，目前仅支持 A2A 1.0 JSON-RPC。", "Unsupported A2A version. Only A2A 1.0 JSON-RPC is supported."],
  "A2A_UNSUPPORTED_EXTENSION": ["不支持该智能体的 A2A 扩展。", "This agent's A2A extensions are not supported."],
  "A2A_LIMIT_EXCEEDED": ["A2A 数据或执行超出限制。", "A2A data or execution exceeded a limit."],
  "A2A_CALLBACK_FAILED": ["Burt 无法处理 A2A 更新或请求。", "Burt could not process an A2A update or request."],
  "A2A_INPUT_REQUIRED": ["远端智能体需要补充回复，请查看待确认。", "The remote agent needs a reply. Open Approvals to respond."],
  "A2A_INPUT_DECLINED": ["未提供可用的补充回复。", "No usable reply was provided."],
  "A2A_AUTH_DECLINED": ["A2A 认证未获确认。", "A2A authentication was not approved."],
  "A2A_TASK_FAILED": ["远端 A2A 任务执行失败。", "The remote A2A task failed."],
  "A2A_TASK_REJECTED": ["远端智能体拒绝了 A2A 任务。", "The remote agent rejected the A2A task."],
  "A2A_TASK_CANCELED": ["远端 A2A 任务已取消。", "The remote A2A task was canceled."],
  "A2A request failed": ["A2A 请求失败。", "The A2A request failed."],
  "A2A credential storage unavailable": ["A2A 凭据存储不可用。", "A2A credential storage is unavailable."],
  "A2A connection failed": ["A2A 连接失败。", "The A2A connection failed."],
  "A2A 1.0 connected": ["已连接 A2A 1.0。", "Connected to A2A 1.0."],
  "Authentication is required to continue this task.": ["需要完成认证才能继续此任务。", "Authentication is required to continue this task."],
  "More input is required to continue this task.": ["需要补充信息才能继续此任务。", "More input is required to continue this task."],
};

export function translateError(text) {
  if (Object.hasOwn(APPLICATION_MESSAGES, text)) return tr(...APPLICATION_MESSAGES[text]);
  return current === "ja" && Object.hasOwn(JA, text) ? JA[text] : text;
}

export function applyI18n(root = document) {
  document.documentElement.lang = current;
  for (const el of root.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n, textVariables.get(el));
  for (const el of root.querySelectorAll("[data-i18n-placeholder]")) el.placeholder = t(el.dataset.i18nPlaceholder);
  for (const el of root.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria));
}

const textVariables = new WeakMap();
/** Keep existing chat/approval nodes live when the interface language changes. */
export function bindI18n(el, key, values) {
  el.dataset.i18n = key;
  textVariables.set(el, values);
  el.textContent = t(key, values);
  return el;
}

export function setLang(id) {
  if (!Object.hasOwn(NAMES, id)) return;
  current = id;
  try { localStorage.setItem(KEY, id); } catch {}
  applyI18n();
  document.dispatchEvent(new CustomEvent("burt:lang", { detail: id }));
}

export function formatTokens(n) {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Inline bilingual source, with Japanese looked up by its unchanged English text. */
export function tr(zh, en) {
  return current === "zh-CN" ? zh : current === "ja" ? japanese(en) : en;
}
