# Changelog

## [0.0.2] - 2026-12-07

- Add desktop project management, project and chat renaming, project agents, and direct chats.
- Improve desktop settings, chat activity, Git history, and local schedule views.
- Support searching an Obsidian folder during chats and confirming updates to Markdown notes.
- Add an iPhone client for a reachable HTTPS Burt server and optional authenticated desktop access through Tailscale.

- Publish an Apple Silicon macOS installer with the source release.

## [0.0.1] - 2026-11-21

First public source release. The notes below summarize the project's development milestones.

### Terminal and workspace

- Built an interactive terminal assistant with streaming replies, an optional one-shot mode, and Anthropic and OpenAI-compatible providers.
- Added a browser workspace with a file explorer, search, editing, Git branches, diff review, and an integrated terminal.
- Added encrypted model credentials, first-run setup, Qwen presets, and the configured model name on each reply.

### Tasks, runs, and permissions

- Added worktree-based tasks, multi-agent groups, run timelines, checkpoints, and local review comments.
- Added session and run approvals, shared activity updates, budget and token accounting, and configurable sandbox rules.
- Added UI previews and bounded comparisons, A2A text agents, local plugin examples, and signed GitHub event triggers.
- Added Chinese, English, and Japanese UI text, mobile group chat, and a shared dashboard layout for tasks and runs.

### Desktop and reliability

- Added an Apple Silicon macOS desktop shell with an authenticated local backend and persistent application data.
- Restored older chats from History and retained drafts while switching conversations.
- Fixed chat cancellation to wait for command cleanup, preserve tool results, and reopen the composer only when the current request ends.
- Re-signed the bundled Node runtime during macOS staging so the nested executable can be verified as part of the app bundle.

### Distribution

- Published a source snapshot under the MIT License. Inter and JetBrains Mono retain their SIL Open Font License notices.
- macOS source is included. Installer distribution and a separate-machine installation test are pending.
