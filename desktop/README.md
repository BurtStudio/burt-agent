# Burt desktop for macOS

The desktop app embeds the Burt web workspace and starts its backend on loopback with a per-launch administrator credential. It stores profiles and conversations under `~/Library/Application Support/Burt/`. On first launch, select a project folder and configure a model in Settings.

The Mac installer is available from [GitHub Releases](https://github.com/BurtStudio/burt-agent/releases). It targets Apple Silicon and uses ad-hoc signatures. Apple has not notarized this build.

## Build on Apple Silicon

Use the Node.js and npm versions pinned in the root `package.json`. From the repository root:

```sh
npm ci --ignore-scripts
npm run build
npm --prefix desktop ci
npm --prefix desktop run dist
```

The build writes a DMG and a `.app` bundle to `desktop/release/`. It packages the web assets and a host-architecture Node runtime, signs that runtime, and then packages the app. Build inputs come from the lockfiles and the staged server. Configure your own Developer ID signing and notarization for distribution through Gatekeeper.

## Installation

On a compatible Mac, mount the installer DMG and drag `Burt.app` into Applications. Open Burt and choose a project. Model keys and chat history are stored separately on each Mac.

The editor and terminal load Monaco and xterm from a CDN. Changing project folders restarts the backend. Quit Burt to stop the backend.
