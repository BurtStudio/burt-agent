export interface PreviewViewport { name?: string; width: number; height: number }
export const DEFAULT_PREVIEW_SIZES: readonly PreviewViewport[] = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "phone", width: 390, height: 844 },
];
export interface PreviewCheckSummary {
  id: string;
  target: string;
  source: "path" | "url";
  /** Normalized path relative to the tool's bound workspace. */
  path?: string;
  /** Workspace-relative design used in this check; empty means no design. */
  design?: string;
  sizes: PreviewViewport[];
  serious: boolean;
  blocked: boolean;
  summary: string;
  /** Only set when the same source fingerprint was observed before and after checking. */
  fingerprint?: string;
}
export interface AutoPreviewSettings {
  previewCheck?: boolean;
  previewFixRounds?: number;
  previewEntry?: string;
  previewDesign?: string;
}
