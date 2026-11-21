---
name: panel-author-guide
description: Explain how to build a self-contained, read-only Burt panel.
---
Use burt-plugin.json panels with id, title, icon, entry, location and apis.
Supported APIs: workspace.selection (relative file path only), run.events (bounded numeric usage and event types only).
Use the burt.init nonce in every burt.request message. No key, login, write or arbitrary HTTP proxy API exists.
The iframe allows scripts only. Keep HTML, CSS and JavaScript self-contained. Review docs/plugins/README.md before enabling.
