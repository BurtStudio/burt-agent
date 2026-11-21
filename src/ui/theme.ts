/**
 * Color theme tokens for terminal UI.
 */

import chalk from "chalk";

export interface Theme {
  // Brand
  brand: (text: string) => string;
  brandDim: (text: string) => string;

  // Semantic
  success: (text: string) => string;
  error: (text: string) => string;
  warning: (text: string) => string;
  info: (text: string) => string;

  // Text
  text: (text: string) => string;
  textDim: (text: string) => string;
  textMuted: (text: string) => string;
  textBold: (text: string) => string;

  // Code
  code: (text: string) => string;
  codeBlock: (text: string) => string;

  // Diff
  diffAdd: (text: string) => string;
  diffRemove: (text: string) => string;
  diffContext: (text: string) => string;

  // UI elements
  border: (text: string) => string;
  spinner: (text: string) => string;
  prompt: (text: string) => string;
  toolName: (text: string) => string;
}

export const darkTheme: Theme = {
  brand: chalk.hex("#6C63FF"),
  brandDim: chalk.hex("#6C63FF").dim,

  success: chalk.green,
  error: chalk.red,
  warning: chalk.yellow,
  info: chalk.cyan,

  text: chalk.white,
  textDim: chalk.gray,
  textMuted: chalk.dim,
  textBold: chalk.bold,

  code: chalk.yellow,
  codeBlock: chalk.gray,

  diffAdd: chalk.green,
  diffRemove: chalk.red,
  diffContext: chalk.gray,

  border: chalk.gray,
  spinner: chalk.cyan,
  prompt: chalk.hex("#6C63FF").bold,
  toolName: chalk.cyan.bold,
};

export const lightTheme: Theme = {
  brand: chalk.hex("#4B47CC"),
  brandDim: chalk.hex("#4B47CC").dim,

  success: chalk.green,
  error: chalk.red,
  warning: chalk.yellow,
  info: chalk.blue,

  text: chalk.black,
  textDim: chalk.gray,
  textMuted: chalk.dim,
  textBold: chalk.bold,

  code: chalk.magenta,
  codeBlock: chalk.gray,

  diffAdd: chalk.green,
  diffRemove: chalk.red,
  diffContext: chalk.gray,

  border: chalk.gray,
  spinner: chalk.blue,
  prompt: chalk.hex("#4B47CC").bold,
  toolName: chalk.blue.bold,
};

/**
 * Get the theme based on terminal color scheme or preference.
 */
export function getTheme(preference: "auto" | "dark" | "light" = "auto"): Theme {
  if (preference === "light") return lightTheme;
  if (preference === "dark") return darkTheme;

  // Auto-detect: assume dark terminal (most common for developers)
  // TODO: Detect COLORFGBG or similar env vars
  return darkTheme;
}
