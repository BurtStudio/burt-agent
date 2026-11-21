# Burt Architecture

## Overview

Burt is an AI-powered coding assistant for the terminal. It runs as an interactive REPL
that connects to LLM APIs (Anthropic, OpenAI, etc.) and provides a rich set of tools
for reading, writing, searching, and executing code.

## Design Principles

1. **Explicit context passing** — No global singletons or DI containers. Context flows
   through `ToolUseContext` and function parameters.
2. **Async generators for streaming** — The query loop is an async generator that yields
   events, enabling backpressure and clean cancellation.
3. **Data-driven tool registry** — Tools are plain objects built with `buildTool()`,
   registered in a list, filtered by permissions, and serialized to API schemas.
4. **Multi-provider LLM support** — A `Provider` interface abstracts away API differences
   between Anthropic, OpenAI, and future providers.
5. **Layered configuration** — Settings merge from defaults → global → project → env → CLI flags.
6. **React terminal UI** — Ink (React for terminals) powers the UI with component composition,
   streaming markdown, and virtual scrolling.

## Directory Structure

```
src/
├── main.ts                     # CLI entry point (Commander setup)
├── app.tsx                     # Root Ink app component
├── index.ts                    # Public API for SDK/library usage
│
├── core/                       # Core abstractions (no dependencies on tools/ui)
│   ├── types.ts                # Shared types: Message, ContentBlock, etc.
│   ├── tool.ts                 # Tool type, ToolUseContext, buildTool()
│   ├── tool-registry.ts        # getAllTools(), getTools(), assembleToolPool()
│   ├── tool-executor.ts        # runToolUse(), runTools() with concurrency
│   ├── query.ts                # queryLoop() async generator — the agentic loop
│   └── store.ts                # Minimal reactive state store
│
├── providers/                  # LLM provider abstraction
│   ├── provider.ts             # Provider interface & types
│   ├── anthropic.ts            # Anthropic Messages API implementation
│   ├── openai.ts               # OpenAI Chat Completions implementation
│   └── index.ts                # createProvider() factory
│
├── tools/                      # Built-in tool implementations
│   ├── index.ts                # Exports all tools
│   ├── bash/                   # Shell command execution
│   │   ├── bash-tool.ts
│   │   └── ui.tsx
│   ├── file-read/              # Read files, images, PDFs
│   │   ├── file-read-tool.ts
│   │   └── ui.tsx
│   ├── file-write/             # Create/overwrite files
│   │   ├── file-write-tool.ts
│   │   └── ui.tsx
│   ├── file-edit/              # Patch/str-replace edits
│   │   ├── file-edit-tool.ts
│   │   └── ui.tsx
│   ├── grep/                   # Ripgrep content search
│   │   ├── grep-tool.ts
│   │   └── ui.tsx
│   ├── glob/                   # File path glob search
│   │   ├── glob-tool.ts
│   │   └── ui.tsx
│   └── web-fetch/              # Fetch URLs
│       ├── web-fetch-tool.ts
│       └── ui.tsx
│
├── permissions/                # Permission / security model
│   ├── permission.ts           # Types, evaluate(), PermissionMode
│   ├── rules.ts                # Rule matching (allow/deny/ask)
│   └── filesystem.ts           # FS-specific read/write checks
│
├── config/                     # Configuration system
│   ├── config.ts               # Load, merge, persist config
│   ├── settings.ts             # Settings Zod schema & validation
│   └── defaults.ts             # Default values
│
├── ui/                         # Terminal UI (Ink/React)
│   ├── components/
│   │   ├── repl.tsx            # Main REPL screen
│   │   ├── messages.tsx        # Message list rendering
│   │   ├── message-row.tsx     # Single message router
│   │   ├── prompt-input.tsx    # Multi-line text input
│   │   ├── spinner.tsx         # Loading/progress indicators
│   │   ├── markdown.tsx        # Terminal markdown renderer
│   │   ├── diff.tsx            # Structured diff display
│   │   └── tool-result.tsx     # Generic tool result display
│   └── theme.ts                # Color palette & theme tokens
│
├── commands/                   # Slash commands (/help, /config, etc.)
│   ├── command.ts              # Command type definition
│   ├── index.ts                # Command registry
│   ├── help.ts
│   ├── config-cmd.ts
│   ├── clear.ts
│   └── model.ts
│
└── utils/                      # Cross-cutting utilities
    ├── fs.ts                   # File system helpers
    ├── git.ts                  # Git operations
    ├── path.ts                 # Path expansion, normalization
    ├── markdown.ts             # Markdown lexing/formatting
    └── stream.ts               # Async iterator helpers
```

## Core Concepts

### 1. The Agentic Loop (`core/query.ts`)

The heart of burt is an async generator that drives multi-turn conversations:

```
User prompt
  → Build messages array
  → Send to LLM provider (streaming)
  → Yield stream events (text deltas, tool_use blocks)
  → If tool_use blocks present:
      → Execute tools (concurrent if safe, serial otherwise)
      → Append tool_result messages
      → Continue loop (next LLM turn)
  → If no tool_use:
      → Yield terminal event
      → Exit loop
```

Events yielded by the generator:

- `stream_start` — API request initiated
- `text_delta` — Incremental text from the assistant
- `tool_use_start` — Tool call identified
- `tool_result` — Tool execution completed
- `message_complete` — Full assistant message received
- `turn_complete` — Agentic turn finished (no more tool calls)
- `error` — Recoverable or fatal error

### 2. Tool System (`core/tool.ts`)

Tools are plain objects conforming to `Tool<Input, Output>`:

- **`name`** — Unique identifier sent to the API
- **`description`** — Human-readable description
- **`inputSchema`** — Zod schema for input validation
- **`call(input, context)`** — Async implementation returning `ToolResult<Output>`
- **`prompt()`** — Dynamic description sent to the LLM
- **`isConcurrencySafe()`** — Whether this tool can run in parallel
- **`isReadOnly()`** — Whether this tool only reads (no side effects)
- **`checkPermissions(input, context)`** — Permission evaluation

`buildTool(def)` fills safe defaults (fail-closed for concurrency/writes).

### 3. Provider Abstraction (`providers/provider.ts`)

```typescript
interface Provider {
  createMessage(params: MessageParams): AsyncGenerator<StreamEvent>;
  listModels(): Promise<ModelInfo[]>;
  readonly name: string;
  readonly defaultModel: string;
}
```

Each provider translates burt's internal message format to the API's native format,
handles streaming, retries, and error normalization.

### 4. Permission Model (`permissions/`)

Three-outcome evaluation: **allow** | **deny** | **ask**

Rule sources (in priority order):
1. CLI flags (`--dangerously-skip-permissions`)
2. Managed/enterprise policy
3. Project-level `.burt/settings.json`
4. User-level `~/.config/burt/settings.json`
5. Built-in defaults

For `ask` outcomes, the UI shows an interactive permission prompt.

### 5. Configuration (`config/`)

Layered merge order (later wins):
1. Built-in defaults
2. Global config `~/.config/burt/config.json`
3. Project config `.burt/config.json`
4. Environment variables (`BURT_*`)
5. CLI flags

All settings are validated with Zod schemas.

### 6. State Management (`core/store.ts`)

Minimal reactive store with `get()`, `set()`, and `subscribe()`. No external
state library — keeps the dependency tree small. Used for:

- Session state (messages, current model, cwd)
- Permission decisions cache
- UI state (loading, streaming text)

### 7. Terminal UI (`ui/`)

React + Ink component tree:

```
<App>
  <ThemeProvider>
    <REPL>
      <Messages>
        <MessageRow />   ← routes to assistant/user/tool-result components
        ...
        <StreamingMarkdown />  ← partial assistant response
      </Messages>
      <Spinner />        ← loading/thinking indicator
      <PromptInput />    ← user text input
    </REPL>
  </ThemeProvider>
</App>
```

Key UI patterns:
- **Streaming markdown** — Incremental parsing with `marked`, rendered as ANSI
- **Structured diffs** — `diff` library produces hunks, rendered with syntax coloring
- **Virtual scrolling** — Large message lists use viewport windowing
- **Permission prompts** — Inline y/n prompts for tool approval

## Data Flow

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐
│ PromptInput │────▶│  query loop  │────▶│   Provider   │
│   (UI)      │     │  (generator) │     │  (API call)  │
└─────────────┘     └──────┬───────┘     └──────┬───────┘
                           │                     │
                    yield events          stream response
                           │                     │
                    ┌──────▼───────┐     ┌──────▼───────┐
                    │   Messages   │     │  Tool calls  │
                    │   (UI)       │     │  (executor)  │
                    └──────────────┘     └──────┬───────┘
                                                │
                                         ┌──────▼───────┐
                                         │  Permission  │
                                         │   check      │
                                         └──────┬───────┘
                                                │
                                         ┌──────▼───────┐
                                         │  tool.call() │
                                         │  (execute)   │
                                         └──────────────┘
```

## Extension Points

1. **Custom tools** — Implement `Tool<I, O>` interface, register in `tool-registry.ts`
2. **New providers** — Implement `Provider` interface for any LLM API
3. **Slash commands** — Add a `Command` to the commands registry
4. **Themes** — Customize `theme.ts` color tokens
5. **MCP support** — Future: Model Context Protocol client for external tool servers

## Key Differences from Claude Code

| Aspect | Claude Code | Burt |
|--------|-------------|------|
| Providers | Anthropic only | Multi-provider (Anthropic, OpenAI, ...) |
| Bundling | Single monolithic bundle | tsup with code splitting |
| Complexity | Enterprise features, coordinator mode, swarm | Focused on single-user coding |
| UI | Heavily customized Ink fork | Standard Ink |
| Config | 5+ layers incl. MDM/enterprise | 3 layers (global, project, env) |
| Permissions | ML classifiers, coordinator/swarm paths | Simple rule-based allow/deny/ask |
