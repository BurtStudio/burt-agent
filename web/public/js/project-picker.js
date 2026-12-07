import { h, icon, ICONS } from "./api.js";
import { confirmChatDeletion, createConversation } from "./chat.js";
import { formatText, lang, t, tr, translateError } from "./i18n.js";
import { chatOrdering } from "./chat-order.js";
import { agentAvatar, confirmRemoval } from "./ui.js";
import { providerRevisionKey } from "./providers.js";
import { setProjectDisplayName } from "./workspace.js";

const projectLink = (id, route = "") => `/#project/${id}${route ? `/${route}` : ""}`;
const defaultChatAgent = { id: "burt", name: "Burt", icon: "burt" };
const chatStatusIcons = {
  idle: [{ tag: "circle", cx: 12, cy: 12, r: 4 }],
  running: ["M12 4a8 8 0 1 1-8 8"],
  waiting: ICONS.shield,
  done: ["m5 12 4 4L19 6"],
  failed: [{ tag: "circle", cx: 12, cy: 12, r: 9 }, "M12 7v6m0 4h.01"],
  stopped: [{ tag: "rect", x: 6, y: 6, width: 12, height: 12, rx: 2 }],
};
export function projectPicker(onOpen) {
  const expanded = new Map();
  const catalogs = new Map();
  const creating = new Set();
  const createErrors = new Set();
  let projects = [], selected = "", connected = false, loading = true;
  let catalogRevision = 0, structure = "";
  const list = h("nav", { id: "project-list", "aria-labelledby": "project-label" });
  const order = chatOrdering(list, render);
  const add = h("button", { id: "project-add", class: "icon-btn", type: "button", disabled: true, "aria-haspopup": "dialog" }, "+");
  const currentName = h("span", { class: "project-current ellipsis" });
  const summary = h("summary", { id: "project-summary" }, h("span", { id: "project-summary-label" }), currentName, icon(ICONS.chevron, 16));
  const details = h("details", { class: "project-picker" },
    summary,
    h("div", { class: "project-picker-content" },
      h("div", { class: "project-heading" }, h("h2", { id: "project-label" }), add),
      list,
      order.announcement,
      h("p", { id: "project-connection", class: "small muted", role: "status" })));
  const mobile = matchMedia("(max-width: 760px)");
  details.open = Boolean(onOpen) || !mobile.matches;
  mobile.addEventListener("change", () => { details.open = Boolean(onOpen) || !mobile.matches; });
  const mobileMenuOpen = () => !onOpen && mobile.matches && details.open;
  details.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !mobileMenuOpen()) return;
    event.preventDefault();
    details.open = false;
    summary.focus();
  });

  function openProject(id, route = "") {
    if (mobileMenuOpen()) {
      details.open = false;
      summary.focus();
    }
    if (onOpen) onOpen(id, route);
    else window.parent.postMessage({ type: "burt:project-open", id, route }, location.origin);
  }

  function chooseProject(event, id, route) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openProject(id, route);
  }

  const directory = h("input", { id: "project-directory", type: "text", required: true, autocomplete: "off", spellcheck: "false" });
  const browse = h("button", { id: "project-browse", class: "btn", type: "button" });
  const inputFields = h("div", {},
    h("label", { for: directory.id, id: "project-directory-label" }),
    h("div", { class: "project-directory-row" }, directory, browse));
  const folderPath = h("p", { class: "project-folder-path small mono", "aria-live": "polite" });
  const folderList = h("ul", { class: "project-folder-list" });
  const up = h("button", { id: "project-folder-up", class: "btn", type: "button", disabled: true });
  const back = h("button", { id: "project-folder-back", class: "btn", type: "button" });
  const browser = h("section", { class: "project-folder-browser", hidden: true, "aria-labelledby": "project-folder-path" },
    h("div", { class: "project-folder-actions" }, up, back), folderPath, folderList);
  folderPath.id = "project-folder-path";
  const error = h("p", { id: "project-error", class: "small", role: "alert", hidden: true });
  const submit = h("button", { id: "project-submit", class: "btn primary", type: "submit" });
  const form = h("form", {},
    h("h2", { id: "project-dialog-title" }),
    inputFields, browser, error,
    h("div", { class: "project-dialog-actions" }, h("button", { id: "project-cancel", class: "btn", type: "button" }), submit));
  const dialog = h("dialog", { class: "project-dialog", "aria-labelledby": "project-dialog-title" }, form);
  const rowActions = h("div", { class: "project-row-actions", popover: "auto", id: "project-row-actions" });
  let actionTrigger;
  rowActions.addEventListener("beforetoggle", event => {
    if (event.newState === "closed") actionTrigger?.setAttribute("aria-expanded", "false");
  });
  document.body.append(dialog, rowActions);
  document.addEventListener("click", event => {
    if (mobileMenuOpen() && !details.contains(event.target) && !dialog.open && !rowActions.contains(event.target)
      && !event.target.closest?.(".rename-dialog, .removal-dialog")) details.open = false;
  });
  const $ = id => details.querySelector(`#${id}`) || dialog.querySelector(`#${id}`);
  let listing, folderRequest, dialogTrigger, saving = false;

  function dialogState() {
    const browsing = !browser.hidden;
    submit.textContent = browsing ? tr("添加此文件夹", "Add this folder") : tr("添加项目", "Add project");
    submit.disabled = saving || (browsing && !listing?.selectable);
    up.disabled = !listing?.parent;
  }

  async function loadFolders(path) {
    folderRequest?.abort();
    const controller = new AbortController();
    folderRequest = controller;
    listing = null;
    error.hidden = true;
    folderPath.textContent = tr("加载中…", "Loading…");
    folderList.replaceChildren();
    dialogState();
    try {
      const url = "/api/projects/folders" + (path ? "?" + new URLSearchParams({ directory: path }) : "");
      const response = await fetch(url, { signal: controller.signal });
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(translateError(data.error));
      listing = data;
      folderPath.textContent = listing.directory;
      folderList.replaceChildren(...listing.folders.map(folder =>
        h("li", {}, h("button", { class: "project-folder", type: "button", onclick: () => void loadFolders(folder.directory) },
          icon(ICONS.folder, 18), h("span", { class: "ellipsis" }, folder.name), icon(ICONS.chevron, 13)))));
      if (!listing.folders.length) folderList.append(h("li", { class: "small muted project-no-folders" }, tr("此处没有子文件夹", "No subfolders here")));
    } catch (cause) {
      if (controller.signal.aborted) return;
      folderPath.textContent = "";
      error.textContent = cause.message;
      error.hidden = false;
    } finally {
      if (folderRequest === controller) dialogState();
    }
  }

  function showInput() {
    folderRequest?.abort();
    folderRequest = null;
    listing = null;
    inputFields.hidden = false;
    directory.disabled = false;
    browser.hidden = true;
    error.hidden = true;
    dialogState();
  }

  function itemLabel(status) {
    if (status === "waiting") return tr("等你确认", "Needs approval");
    if (status === "failed") return tr("失败", "Failed");
    if (status === "done") return tr("完成", "Done");
    if (status === "stopped") return tr("已停止", "Stopped");
    if (status === "running") return tr("运行中", "Running");
    return tr("空闲", "Idle");
  }

  function loadChats(project, retry = false) {
    if (!connected || document.hidden || window.frameElement?.hidden) return;
    const { id, chatVersion } = project;
    const previous = catalogs.get(id);
    if (previous?.pending || (!retry && previous?.revision === catalogRevision &&
      (previous.version === chatVersion || previous.loadedVersion === chatVersion))) return;
    const entry = { version: chatVersion, revision: catalogRevision, sessions: previous?.sessions ?? [], pending: true, error: false };
    catalogs.set(id, entry);
    void fetch(`/projects/${id}/api/chat/sessions?all=1`).then(async response => {
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!Array.isArray(data.sessions)) throw new Error();
      entry.sessions = data.sessions;
      entry.loadedVersion = data.version;
    }).catch(() => { entry.error = true; }).finally(() => {
      entry.pending = false;
      render();
    });
  }

  async function addChat(id) {
    creating.add(id);
    createErrors.delete(id);
    render();
    try {
      const chat = await createConversation(id);
      expanded.set(id, true);
      openProject(id, `workspace/chat/${chat}`);
    } catch {
      createErrors.add(id);
    } finally {
      creating.delete(id);
      render();
    }
  }

  function updateChatStatus(link, badge, status) {
    const label = `${link.dataset.chatLabel} · ${itemLabel(status)}`;
    link.title = label;
    link.setAttribute("aria-label", label);
    badge.replaceChildren(icon(Object.hasOwn(chatStatusIcons, status) ? chatStatusIcons[status] : chatStatusIcons.idle, 14));
  }

  function itemLink(projectId, item, agent) {
    const status = itemLabel(item.status);
    const badge = agent ? h("span", { class: "project-chat-status", "aria-hidden": "true" })
      : h("span", { class: "project-state", title: status }, status);
    const link = h("a", { class: "project-item", href: projectLink(projectId, item.route), title: item.title,
      "data-state": item.status, "data-item-route": item.route, "data-project-focus": `item:${projectId}:${item.id}`,
      onclick: event => chooseProject(event, projectId, item.route) },
    agent ? h("span", { class: "project-chat-avatar" }, agentAvatar(agent, 18))
      : h("i", { class: `project-dot ${item.status}`, "aria-hidden": "true" }),
    h("span", { class: "ellipsis" }, item.title), badge);
    if (agent) {
      link.dataset.chatLabel = `${item.title} · ${agent.brand?.label || agent.name}`;
      updateChatStatus(link, badge, item.status);
    }
    return link;
  }

  function rowMenu(label, focus, rename, remove) {
    return h("button", { class: "icon-btn picker-more", type: "button", title: label,
      "aria-label": label, "aria-controls": rowActions.id, "aria-expanded": "false", "data-project-focus": focus, onclick: event => {
        const trigger = event.currentTarget;
        if (rowActions.matches(":popover-open")) {
          rowActions.hidePopover();
          if (actionTrigger === trigger) return;
        }
        actionTrigger = trigger;
        const option = (caption, action, danger = false) => h("button", {
          class: danger ? "project-action-danger" : "", type: "button", onclick: () => {
            rowActions.hidePopover();
            action(trigger);
          },
        }, caption);
        rowActions.replaceChildren(option(tr("重命名", "Rename"), rename),
          option(remove.label, remove.action, true));
        rowActions.showPopover();
        trigger.setAttribute("aria-expanded", "true");
        const rect = trigger.getBoundingClientRect();
        rowActions.style.left = Math.max(8, Math.min(rect.right - rowActions.offsetWidth, innerWidth - rowActions.offsetWidth - 8)) + "px";
        const below = rect.bottom + 4;
        rowActions.style.top = (below + rowActions.offsetHeight < innerHeight ? below : Math.max(8, rect.top - rowActions.offsetHeight - 4)) + "px";
        rowActions.querySelector("button").focus({ preventScroll: true });
      } }, icon(ICONS.more, 16));
  }

  function renameItem(trigger, id, current, chatId) {
    const title = chatId ? tr("重命名聊天", "Rename chat") : tr("重命名项目", "Rename project");
    const input = h("input", { class: "input", required: true, maxlength: 120, value: current, autocomplete: "off" });
    const warning = h("p", { class: "removal-error small", role: "alert", hidden: true });
    const cancel = h("button", { class: "btn", type: "button", onclick: () => modal.close() }, tr("取消", "Cancel"));
    const save = h("button", { class: "btn primary", type: "submit" }, tr("保存", "Save"));
    const editor = h("form", {}, h("h2", {}, title), h("label", {}, tr("名称", "Name"), input), warning,
      h("div", { class: "removal-actions" }, cancel, save));
    const modal = h("dialog", { class: "removal-dialog rename-dialog", "aria-label": title }, editor);
    const key = trigger.dataset.projectFocus;
    modal.addEventListener("close", () => {
      modal.remove();
      list.querySelector(`[data-project-focus="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
    });
    modal.addEventListener("cancel", event => { if (save.disabled) event.preventDefault(); });
    input.addEventListener("input", () => { input.setCustomValidity(""); warning.hidden = true; });
    editor.addEventListener("submit", async event => {
      event.preventDefault();
      if (save.disabled) return;
      const name = input.value.trim();
      if (!name) {
        input.setCustomValidity(tr("请输入名称。", "Enter a name."));
        input.reportValidity();
        return;
      }
      if (name === current) { modal.close(); return; }
      save.disabled = cancel.disabled = input.disabled = true;
      warning.hidden = true;
      try {
        const response = await fetch(chatId ? `/projects/${id}/api/chat/sessions` : `/api/projects/${id}`, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(chatId ? { sessionId: chatId, title: name } : { name }),
        });
        if (!response.ok) throw new Error();
        if (chatId) {
          const catalog = catalogs.get(id);
          if (catalog) catalog.sessions = catalog.sessions.map(chat => chat.id === chatId ? { ...chat, title: name } : chat);
        } else {
          projects = projects.map(project => project.id === id ? { ...project, name } : project);
          if (!onOpen && selected === id) setProjectDisplayName(name);
        }
        render();
        modal.close();
      } catch {
        warning.textContent = tr("无法保存名称，请重试。", "Could not save the name. Try again.");
        warning.hidden = false;
      } finally { save.disabled = cancel.disabled = input.disabled = false; }
    });
    document.body.append(modal);
    modal.showModal();
    input.focus();
    input.select();
  }

  function removeProject(trigger, id, name) {
    confirmRemoval(trigger, {
      title: formatText(tr("从 Burt 移除「{0}」？", "Remove {0} from Burt?"), [name]),
      body: tr("项目只会从 Burt 列表移除。本机文件和聊天记录会保留，重新添加同一文件夹即可恢复。", "The project will disappear from Burt's list. Your files and chats will be kept. Add the same folder to restore it."),
      label: tr("移除项目", "Remove project"),
      async remove() {
        const response = await fetch(`/api/projects/${id}`, { method: "DELETE" });
        if (!response.ok) throw new Error(tr("无法移除项目，请重试。", "Could not remove the project. Try again."));
      },
    });
  }

  function markCurrent(element, active) {
    if (active && element.getAttribute("aria-current") !== "page") element.setAttribute("aria-current", "page");
    else if (!active && element.hasAttribute("aria-current")) element.removeAttribute("aria-current");
  }

  function render() {
    const groups = projects.map(project => {
      const { id, name, state, activity } = project;
      const approvals = activity?.approvals ?? 0;
      const items = (activity?.items ?? []).filter(item => !item.route.startsWith("workspace/chat/"));
      const open = expanded.get(id) ?? id === selected;
      if (open) loadChats(project);
      const catalog = catalogs.get(id);
      const scope = `project:${id}`;
      const chats = order.sort(scope, catalog?.sessions ?? []);
      const status = !connected ? tr("重连中", "Reconnecting…")
        : state === "unavailable" ? tr("不可用", "Unavailable")
        : state === "starting" ? tr("启动中", "Starting…")
        : approvals ? `${itemLabel("waiting")} ${approvals}`
        : activity?.running ? `${itemLabel("running")} ${activity.running}`
        : activity?.attention ? `${tr("待处理", "Needs attention")} ${activity.attention}`
        : tr("空闲", "Idle");
      return { id, name, directory: project.directory, scope, open, items, chats, status, approvals: connected ? approvals : 0,
        agent: activity?.chatAgent ?? defaultChatAgent,
        pending: Boolean(catalog?.pending && !chats.length), error: Boolean(catalog?.error), createError: createErrors.has(id) };
    });
    const key = JSON.stringify([lang(), groups.map(({ id, name, directory, open, items, chats, agent, pending, error, createError }) =>
      [id, name, directory, open, pending, error, createError,
        open && [agent, chats.map(({ id, title, brand }) => [id, title, brand]), items.map(({ id, title, route }) => [id, title, route])]])]);
    if (!order.defer() && structure !== key) {
      const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset.projectFocus : undefined;
      const scrollOffsets = new Map([...list.querySelectorAll(".project-items")].map(group => [group.id, group.scrollTop]));
      list.replaceChildren(...groups.map(({ id, name, directory, scope, open, items, chats, agent, pending, error, createError }) => h("div", { "data-project-group": id },
        h("div", { class: "project-row" },
          h("button", {
            type: "button", class: "icon-btn project-expand", "data-project-focus": `expand:${id}`,
            "aria-expanded": String(open), "aria-controls": `project-items-${id}`, "aria-label": tr("项目聊天和活动", "Project chats and activity") + ` · ${name}`,
            onclick: () => { expanded.set(id, !open); render(); },
          }, icon(ICONS.chevron, 13)),
          h("a", { class: "project-open", href: projectLink(id), title: directory, "data-project-focus": `open:${id}`,
            onclick: event => chooseProject(event, id) },
            h("span", { class: "project-name ellipsis" }, name),
            h("span", { class: "project-state" })),
          h("a", { class: "project-state project-approval", href: projectLink(id, "tasks/overview"), "data-project-focus": `approve:${id}`, onclick: event => chooseProject(event, id, "tasks/overview") },
            icon(ICONS.shield, 13), h("span", {})),
          h("button", { type: "button", class: "icon-btn project-new-chat", disabled: !connected || creating.has(id),
            "data-project-focus": `new:${id}`, "aria-label": formatText(tr("在「{0}」中新建聊天", "New chat in {0}"), [name]),
            title: t("agent.new"), onclick: () => void addChat(id) }, "+"),
          rowMenu(formatText(tr("项目「{0}」的操作", "Actions for project {0}"), [name]), `project-menu:${id}`,
            trigger => renameItem(trigger, id, name), { label: tr("移除项目", "Remove project"), action: trigger => removeProject(trigger, id, name) }),
        ),
        createError ? h("p", { class: "small project-chat-error", role: "alert" }, t("agent.createFailed")) : null,
        open ? h("div", { class: "project-items", id: `project-items-${id}` },
          pending ? h("span", { class: "small muted" }, tr("加载中…", "Loading…")) : null,
          error ? h("button", { type: "button", class: "project-new-chat",
            onclick: () => { const project = projects.find(p => p.id === id); if (project) loadChats(project, true); render(); } }, tr("重试加载聊天", "Retry loading chats")) : null,
          h("div", { "data-chat-order": scope }, ...chats.map(chat => {
            const title = chat.title || t("agent.new");
            const row = order.row(chat.id, title, itemLink(id, { ...chat, title, route: `workspace/chat/${chat.id}` }, { ...agent, brand: chat.brand }),
              { "data-project-focus": `sort:${id}:${chat.id}` }, chats.length > 1);
            row.append(rowMenu(formatText(tr("聊天「{0}」的操作", "Actions for chat {0}"), [title]), `chat-menu:${id}:${chat.id}`,
              trigger => renameItem(trigger, id, chat.title, chat.id),
              { label: t("agent.delete"), action: trigger => confirmChatDeletion(trigger, chat.id, id) }));
            return row;
          })),
          ...items.map(item => itemLink(id, item))) : h("div", { id: `project-items-${id}`, hidden: true }),
      )));
      structure = key;
      for (const group of list.querySelectorAll(".project-items")) group.scrollTop = scrollOffsets.get(group.id) ?? 0;
      if (focusKey) ([...list.querySelectorAll("[data-project-focus]")].find(el => el.dataset.projectFocus === focusKey) ?? add).focus({ preventScroll: true });
    }
    const byId = new Map(groups.map(group => [group.id, group]));
    for (const area of list.children) {
      const group = byId.get(area.dataset.projectGroup);
      if (!group) continue;
      const { id, status, approvals, chats, items } = group;
      const current = id === selected;
      area.querySelector(".project-row").classList.toggle("selected", current);
      const opening = area.querySelector(".project-open"), approval = area.querySelector(".project-approval");
      markCurrent(opening, current);
      const badge = opening.querySelector(".project-state");
      if (badge.hidden !== Boolean(approvals)) badge.hidden = Boolean(approvals);
      if (approval.hidden !== !approvals) {
        const moveFocus = !approvals && document.activeElement === approval;
        approval.hidden = !approvals;
        if (moveFocus) opening.focus({ preventScroll: true });
      }
      if (approvals) {
        approval.title = status;
        approval.setAttribute("aria-label", status);
        approval.querySelector("span").textContent = approvals;
      }
      else if (badge.textContent !== status) badge.textContent = status;
      const add = area.querySelector("button.project-new-chat");
      const disabled = !connected || creating.has(id);
      if (add && add.disabled !== disabled) add.disabled = disabled;
      const statuses = new Map([...chats.map(chat => [`workspace/chat/${chat.id}`, chat.status]), ...items.map(item => [item.route, item.status])]);
      for (const link of area.querySelectorAll(".project-item")) {
        const route = link.dataset.itemRoute;
        markCurrent(link, current && location.hash === "#" + route);
        const state = statuses.get(route);
        if (!state || link.dataset.state === state) continue;
        link.dataset.state = state;
        const chatBadge = link.querySelector(".project-chat-status");
        if (chatBadge) updateChatStatus(link, chatBadge, state);
        else {
          link.querySelector(".project-dot").className = `project-dot ${state}`;
          const badge = link.querySelector(".project-state");
          badge.textContent = badge.title = itemLabel(state);
        }
      }
    }
    add.disabled = !connected;
    currentName.textContent = projects.find(project => project.id === selected)?.name ?? "";
    $("project-connection").textContent = connected ? "" : loading ? tr("加载中…", "Loading…") : tr("正在重新连接项目状态", "Reconnecting to project status");
  }

  function applyText() {
    $("project-label").textContent = tr("项目", "Projects");
    $("project-summary-label").textContent = tr("项目", "Projects");
    $("project-dialog-title").textContent = tr("添加项目", "Add project");
    add.setAttribute("aria-label", $("project-dialog-title").textContent);
    add.title = $("project-dialog-title").textContent;
    $("project-directory-label").textContent = tr("文件夹名称或路径", "Folder name or path");
    directory.placeholder = "hermes-agent";
    browse.textContent = tr("选择文件夹…", "Choose folder…");
    up.textContent = tr("上一级", "Parent folder");
    back.textContent = tr("返回输入", "Back to entry");
    $("project-cancel").textContent = tr("取消", "Cancel");
    dialogState();
    render();
  }
  function showFolderBrowser() {
    inputFields.hidden = true;
    directory.disabled = true;
    browser.hidden = false;
    back.focus();
    void loadFolders();
  }
  function openDialog(trigger, mode = "name") {
    if (!connected || dialog.open) return;
    dialogTrigger = trigger;
    form.reset();
    showInput();
    dialog.showModal();
    if (mode === "browse") showFolderBrowser();
    else if (mode === "new" && window.burtMacDesktop) {
      void window.burtMacDesktop.pickNewProjectFolder().then(path => {
        if (!dialog.open) return;
        if (!path) { dialog.close(); return; }
        directory.value = path;
        form.requestSubmit();
      }).catch(() => {
        if (!dialog.open) return;
        error.textContent = tr("无法打开文件夹选择器，请重试。", "Could not open the folder picker. Try again.");
        error.hidden = false;
      });
    } else directory.focus();
  }
  add.addEventListener("click", () => openDialog(add));
  browse.addEventListener("click", showFolderBrowser);
  back.addEventListener("click", () => { showInput(); directory.focus(); });
  up.addEventListener("click", () => { if (listing?.parent) void loadFolders(listing.parent); });
  $("project-cancel").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    showInput();
    (mobile.matches && !details.open ? summary : dialogTrigger)?.focus();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    error.hidden = true;
    const target = browser.hidden ? directory.value : listing?.directory;
    if (saving || !target || (!browser.hidden && !listing?.selectable)) return;
    saving = true;
    dialogState();
    try {
      const response = await fetch("/api/projects", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ directory: target }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(translateError(data.error));
      dialog.close();
      openProject(data.id);
    } catch (cause) {
      error.textContent = cause.message; error.hidden = false;
      (browser.hidden ? directory : back).focus();
    } finally { saving = false; dialogState(); }
  });
  function update(data) {
    ({ projects, selected, connected, loading } = data);
    if (!onOpen) {
      const projectId = location.pathname.split("/")[2];
      setProjectDisplayName(projects.find(project => project.id === projectId)?.name);
    }
    render();
  }
  if (onOpen) details.addEventListener("burt:projects", event => update(event.detail));
  else window.addEventListener("message", event => {
    if (event.origin === location.origin && event.source === window.parent && event.data?.type === "burt:projects") update(event.data);
  });
  window.addEventListener("hashchange", render);
  document.addEventListener("visibilitychange", render);
  document.addEventListener("burt:lang", applyText);
  function modelsChanged() { catalogRevision++; render(); }
  document.addEventListener("burt:providers-changed", modelsChanged);
  window.addEventListener("storage", event => { if (event.key === providerRevisionKey) modelsChanged(); });
  applyText();
  if (!onOpen) window.parent.postMessage({ type: "burt:projects-ready" }, location.origin);
  return { node: details, open: openDialog };
}
