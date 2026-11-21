/**
 * Import all tool modules to trigger registration via registerTool().
 *
 * Each tool module's top-level code calls registerTool(XxxTool) which
 * adds it to the global tool catalog.
 */

import "./bash/bash-tool.js";
import "./file-read/file-read-tool.js";
import "./file-write/file-write-tool.js";
import "./file-edit/file-edit-tool.js";
import "./grep/grep-tool.js";
import "./glob/glob-tool.js";
import "./web-fetch/web-fetch-tool.js";

// Re-export for convenience
export { BashTool } from "./bash/bash-tool.js";
export { FileReadTool } from "./file-read/file-read-tool.js";
export { FileWriteTool } from "./file-write/file-write-tool.js";
export { FileEditTool } from "./file-edit/file-edit-tool.js";
export { GrepTool } from "./grep/grep-tool.js";
export { GlobTool } from "./glob/glob-tool.js";
export { WebFetchTool } from "./web-fetch/web-fetch-tool.js";
