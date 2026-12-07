import { invoke } from "@tauri-apps/api/core";

export interface ArtifactPreviewSettings {
  staticSite: boolean;
  allowJson: boolean;
  allowNetwork: boolean;
}
export interface ArtifactPreviewInfo {
  source: string;
  folder: string;
  settings: ArtifactPreviewSettings;
  remembered: boolean;
  blockedAssets: number;
}
export function getArtifactPreviewInfo(url: string) {
  return invoke<ArtifactPreviewInfo | null>("artifact_preview_info", { url });
}
export function configureArtifactPreview(url: string, settings: ArtifactPreviewSettings, remember: boolean) {
  return invoke<string>("artifact_preview_configure", { url, settings, remember });
}
