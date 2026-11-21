/**
 * Root Ink app component.
 *
 * Sets up providers and renders the REPL.
 */

import React from "react";
import { Box, Text } from "ink";
import type { Provider } from "./providers/provider.js";
import type { Tool } from "./core/tool.js";
import type { BurtConfig } from "./config/defaults.js";
import { REPL } from "./ui/components/repl.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AppProps {
  provider: Provider;
  config: BurtConfig;
  tools: Tool[];
  initialPrompt?: string;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function App({ provider, config, tools, initialPrompt }: AppProps) {
  return (
    <Box flexDirection="column">
      <REPL
        provider={provider}
        config={config}
        tools={tools}
        initialPrompt={initialPrompt}
      />
    </Box>
  );
}
