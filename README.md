# Burt

Burt is an open-source coding assistant that runs in your terminal, in a local web workspace, or as a macOS desktop app. Use your own model credentials with Anthropic, OpenAI, Qwen, or another configured compatible provider.

- Stream chats with tool activity, approvals, and conversation history.
- Browse, edit, and review project files alongside Git changes in the web workspace.
- Assign work to agents in separate Git worktrees. Follow group runs, review changes, and approve tools from the inbox.

## Build from source

Use the Node.js and npm versions declared in `package.json` and `.node-version`.

```sh
npm ci --ignore-scripts
npm run build
node dist/cli.js --help
```

### Terminal

Set `ANTHROPIC_API_KEY` in your local environment and run `node dist/cli.js`. For an OpenAI-compatible provider, set `BURT_PROVIDER=openai`, `OPENAI_API_KEY`, and, if needed, `OPENAI_BASE_URL` and `BURT_MODEL`. See `node dist/cli.js --help` for model and one-shot options.

### Web workspace

Run the server from the project directory you want Burt to work on. Use the built CLI by absolute path if that directory differs from the source checkout.

The standalone web server is designed for a single trusted administrator. Before starting it, configure `BURT_ADMIN_USER`, an exact HTTPS `BURT_PUBLIC_ORIGIN`, and `BURT_ADMIN_PASSWORD_FILE` pointing to an absolute, non-symlinked password file with mode `0600`. Use a unique password of at least 16 bytes. Place the service behind an HTTPS reverse proxy for that origin.

```sh
node /path/to/burt/dist/cli.js web --host 127.0.0.1 --port 3025
```

Open the configured HTTPS address and enter the administrator credentials. Configure the model under **Settings → Models & keys**. Keep the backend port on loopback. Terminal, edit, and shell features can modify the selected workspace according to the permissions you grant.

### macOS desktop

The [desktop build instructions](desktop/README.md) cover the Apple Silicon build. The desktop app starts and authenticates its own local backend. The [iPhone build instructions](ios/README.md) cover the native client.

## Development

```sh
npm run typecheck
npm test
node scripts/check-ja.mjs
npm --prefix desktop test
```

See the [architecture](ARCHITECTURE.md), [plugin author guide](docs/plugins/README.md), and [release history](CHANGELOG.md).

## License

Burt source code is under the [MIT License](LICENSE). Bundled fonts retain their own licenses. See the [asset notice](web/public/assets/NOTICE.md).
