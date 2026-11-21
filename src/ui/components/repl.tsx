/**
 * Main REPL screen — the primary interactive interface.
 *
 * This component orchestrates:
 * - Message display
 * - Streaming responses
 * - Tool execution visualization
 * - User input
 *
 * TODO: Implement full features:
 * - Virtual scrolling for long conversations
 * - Permission prompts
 * - Slash command handling
 * - Image/file attachments
 */

import React, { useState, useCallback, useRef, useMemo } from "react";
import { Box, Text, useApp } from "ink";
import type { Message, QueryEvent } from "../../core/types.js";
import type { Provider } from "../../providers/provider.js";
import type { Tool } from "../../core/tool.js";
import type { BurtConfig } from "../../config/defaults.js";
import { queryLoop } from "../../core/query.js";
import type { SpinnerMode } from "./spinner.js";
import { Messages } from "./messages.js";
import { PromptInput } from "./prompt-input.js";
import { PermissionPrompt } from "./permission-prompt.js";
import { getCommands, processSlashCommand } from "../../commands/index.js";
import {
  createPermissionContext,
  addSessionOverride,
} from "../../permissions/permission.js";
import type { PermissionContext } from "../../permissions/permission.js";
import { DEFAULT_RULES } from "../../permissions/rules.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface REPLProps {
  provider: Provider;
  config: BurtConfig;
  tools: Tool[];
  initialPrompt?: string;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function REPL({ provider, config, tools, initialPrompt }: REPLProps) {
  const { exit } = useApp();
  const [messages, setMessages] = useState<Message[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [streamingText, setStreamingText] = useState<string | null>(null);
  const [spinnerMode, setSpinnerMode] = useState<SpinnerMode>("thinking");
  const [activeToolName, setActiveToolName] = useState<string | undefined>();
  const [permissionPrompt, setPermissionPrompt] = useState<{
    toolName: string;
    activityDescription?: string;
    reason?: string;
    resolve: (allow: boolean) => void;
  } | null>(null);
  const [showThinking, setShowThinking] = useState(config.showThinking);
  const abortControllerRef = useRef<AbortController | null>(null);
  const initialPromptHandled = useRef(false);
  const pendingPermissionResolve = useRef<((allow: boolean) => void) | null>(null);

  const permissionContext = useMemo<PermissionContext>(() => {
    return createPermissionContext(config.permissionMode, [
      ...DEFAULT_RULES,
      ...config.permissionRules,
    ]);
  }, [config.permissionMode, config.permissionRules]);

  // Handle initial prompt (e.g., from CLI argument)
  React.useEffect(() => {
    if (initialPrompt && !initialPromptHandled.current) {
      initialPromptHandled.current = true;
      handleUserInput(initialPrompt);
    }
  }, [initialPrompt]);

  const handleUserInput = useCallback(
    async (input: string) => {
      // Check for slash commands
      if (input.startsWith("/")) {
        const result = await handleSlashCommand(input);
        if (result) {
          // Display command output as a system message
          setMessages((prev) => [
            ...prev,
            { role: "system", content: result } as any,
          ]);
        }
        return;
      }

      // Build user message
      const userMessage: Message = {
        role: "user",
        content: input,
      };

      const updatedMessages = [...messages, userMessage];
      setMessages(updatedMessages);
      setIsLoading(true);
      setStreamingText(null);
      setSpinnerMode("thinking");

      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      // Hydrate system prompt
      const systemPrompt = config.systemPrompt
        .replace("{{cwd}}", process.cwd())
        .replace("{{os}}", process.platform)
        .replace("{{date}}", new Date().toISOString().split("T")[0]);

      try {
        const eventStream = queryLoop({
          provider,
          model: config.model,
          messages: updatedMessages,
          systemPrompt,
          tools,
          maxTokens: config.maxTokens,
          temperature: config.temperature,
          abortSignal: abortController.signal,
          thinking: config.enableThinking
            ? { enabled: true, budgetTokens: config.thinkingBudget }
            : undefined,
          executorOptions: {
            permissionContext,
            onPermissionAsk: async (toolName, input, decision) => {
              // Show interactive permission prompt
              const tool = tools.find((t) => t.name === toolName);
              const activityDescription = tool?.getActivityDescription(input as any);

              return new Promise<boolean>((resolve) => {
                setPermissionPrompt({
                  toolName,
                  activityDescription,
                  reason: decision.message,
                  resolve,
                });
                pendingPermissionResolve.current = resolve;
              });
            },
          },
        });

        for await (const event of eventStream) {
          handleQueryEvent(event, updatedMessages);
        }
      } catch (error) {
        console.error("Query error:", error);
      } finally {
        setIsLoading(false);
        setStreamingText(null);
        setActiveToolName(undefined);
        abortControllerRef.current = null;
        // Update messages to final state (query loop mutates in place)
        setMessages([...updatedMessages]);
      }
    },
    [messages, config, provider, tools, permissionContext],
  );

  const handleQueryEvent = useCallback(
    (event: QueryEvent, _msgs: Message[]) => {
      switch (event.type) {
        case "stream_start":
          setSpinnerMode("thinking");
          break;

        case "text_delta":
          setSpinnerMode("responding");
          setStreamingText((prev) => (prev ?? "") + event.text);
          break;

        case "thinking_delta":
          setSpinnerMode("thinking");
          break;

        case "tool_use_start":
          setStreamingText(null);
          setSpinnerMode("tool_calling");
          setActiveToolName(event.toolName);
          break;

        case "tool_result":
          setActiveToolName(undefined);
          break;

        case "message_complete":
          setStreamingText(null);
          break;

        case "turn_complete":
          setIsLoading(false);
          setMessages([...event.messages]);
          break;

        case "error":
          if (!event.recoverable) {
            setIsLoading(false);
          }
          break;
      }
    },
    [],
  );

  const handleSlashCommand = useCallback(
    async (input: string) => {
      const commands = getCommands();
      const context = {
        cwd: process.cwd(),
        messages,
        setMessages,
      };

      const result = await processSlashCommand(input, context as any);
      return result;
    },
    [messages],
  );

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* Header */}
      <Box marginBottom={1}>
        <Text color="#6C63FF" bold>
          burt
        </Text>
        <Text color="gray">
          {" "}
          — {config.model} ({provider.name})
        </Text>
        <Text color="gray">
          {" "}
          | Thinking: {showThinking ? "On" : "Off"}
        </Text>
      </Box>

      {/* Messages */}
      <Messages
        messages={messages}
        streamingText={streamingText}
        isLoading={isLoading}
        spinnerMode={spinnerMode}
        activeToolName={activeToolName}
        showThinking={showThinking}
      />

      {/* Permission Prompt */}
      {permissionPrompt && (
        <PermissionPrompt
          toolName={permissionPrompt.toolName}
          activityDescription={permissionPrompt.activityDescription}
          reason={permissionPrompt.reason}
          onDecision={(decision) => {
            const allow = decision === "allow" || decision === "allow_always";
            if (decision === "allow_always") {
              addSessionOverride(permissionContext, permissionPrompt.toolName, "allow");
            } else if (decision === "deny_always") {
              addSessionOverride(permissionContext, permissionPrompt.toolName, "deny");
            }
            setPermissionPrompt(null);
            if (pendingPermissionResolve.current) {
              pendingPermissionResolve.current(allow);
              pendingPermissionResolve.current = null;
            }
          }}
        />
      )}

      {/* Input */}
      <Box marginTop={1}>
        <PromptInput
          onSubmit={handleUserInput}
          isLoading={isLoading || permissionPrompt !== null}
          slashCommands={getCommands().map((c) => c.name)}
        />
      </Box>
    </Box>
  );
}
