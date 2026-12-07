export interface ObsidianNote { path: string; text: string; revision: string }
export function obsidianMemory(dataDir: string): {
  configured(): boolean;
  folder(): string | null;
  list(): { folder: string | null; notes: string[]; limited?: boolean };
  read(path: string): { note: ObsidianNote };
  save(path: string, revision: string, text: string): { note: ObsidianNote };
  create(folder: string, path: string, text: string): void;
};
