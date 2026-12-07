// Same-origin entry point for Monaco's pinned AMD distribution.
const baseUrl = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.0/min/";
self.MonacoEnvironment = { baseUrl };
importScripts(`${baseUrl}vs/base/worker/workerMain.js`);
