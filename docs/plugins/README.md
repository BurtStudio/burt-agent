# 插件面板与本地目录

`catalog.json` 是随仓库发布的目录，当前只列出仓库内可审查的两个示例，没有虚构社区条目。技能和插件安装后均为关闭状态；可在「技能与插件 → 浏览」查看中英日说明、来源和 SHA-256，再点击安装。

## 面板声明

参照 `examples/token-usage/burt-plugin.json`。每个 panel 必须声明唯一 `id`、`title`、`icon`、插件内部的相对 `.html` 入口、`location`（`workspace` 工作台右侧或 `page` 独立页面）与 `apis`。入口必须是自包含 HTML，JS/CSS 内联，图片仅 data URL。不加载外部脚本、字体、样式或其他文件。仅提供这两个只读 API：

| API | 返回 |
|---|---|
| `workspace.selection` | 当前工作台打开的相对文件路径或 null；无文件内容 |
| `run.events` | 当前工作台 URL 指定运行的状态、输入/输出 Token、费用，最近最多 200 个事件的序号、时间、成员、类型与 usage 数值；无事件正文、工具参数、提示词、模型配置 |

工作台地址 `#workspace/<runId>` 选择运行；独立页面沿用本次会话最近在工作台选择的运行，尚未选择时返回空数据。用户文件路径与运行 ID 属于申请的只读数据；没有任意路径或运行 ID 参数。修改插件任一受校验文件，原授权即失效，需要重新确认。启用确认同时列出命令工具、MCP、钩子的数量；这些功能继续使用既有权限规则，面板权限不替代工具权限。

## 通信协议与边界

父页面检查 iframe 的 Window 来源、opaque origin (`null`)、每次挂载生成的 nonce、请求 ID、声明的 API 和空参数。面板收到 `{type:'burt.init', nonce, apis, language, theme}` 后发送 `{type:'burt.request', nonce, id, api}`；结果为 `{type:'burt.response', nonce, id, data}` 或固定错误 `denied` / `busy` / `revoked`。每秒最多 12 请求，同时仅一笔读取，最近 256 个 ID 防重放。`burt.update` 不包含 nonce，只是重读信号，由共享 workspace SSE 和文件选择变化驱动，无新增轮询。隐藏、离开面板、禁用或自身导航后通信停止，读取会取消。父页面不给 iframe 任何密钥、Basic 凭据或通用 HTTP 代理。

iframe 与 HTML 响应的 CSP 都只允许 `sandbox allow-scripts`，没有 `allow-same-origin`；CSP 禁止 fetch/WebSocket、子框架、表单、对象与外部资源。其他 Burt 页面保留原来的禁止嵌入策略。opaque origin 和 postMessage 的来源语义依据 [HTML sandbox](https://html.spec.whatwg.org/multipage/iframe-embed-object.html#attr-iframe-sandbox)、[Web messaging](https://html.spec.whatwg.org/multipage/web-messaging.html#posting-messages)。

浏览器 sandbox 不是完全断网：脚本仍可能导航自身，导航后的第二次 load 会撤销 bridge，但这不阻止导航请求本身。面板脚本可以通过跳转，把已批准的数据（打开的文件路径、运行统计）发到任意网站，只启用可信来源。这是本任务单 iframe 机制的边界，不声明零网络能力。

## 来源与校验

包摘要算法：递归列举普通文件，排除 `.git`、`node_modules`、`.burt-install.json`；按相对 POSIX 路径的字典序，把 `path + NUL + sha256(file bytes) + LF` 连续输入 SHA-256。拒绝链接、特殊文件、大小写碰撞与超限包（200 文件、单文件 2 MiB、合计 5 MiB、目录深度 12）。安装先在私有临时目录校验，再复制到 staging，二次校验后原子移入目标，不覆盖已安装目录。

本地来源必须在目录 JSON 的目录内部。可另行添加 HTTPS Git 来源，必须固定 40 位 revision 和包摘要；浏览不会克隆，只有点击「确认来源并克隆安装」才启动 Git。关闭凭据助手、继承的全局配置、交互提示、hooks、子模块与重定向；不支持 URL 内凭据、任意归档下载、私有仓库认证或自动更新。外部 Git 来源仅通过本地替身测试，未访问真实远端。

安装收据 `.burt-install.json` 只保存公开来源和摘要，不包含凭据。示例 UI 及 E2E 数据均使用 mock，不修改 real-data。
