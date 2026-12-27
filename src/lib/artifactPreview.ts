import { invoke } from "@tauri-apps/api/core";

export interface ArtifactPreviewSettings {
  staticSite: boolean;
  siteRoot?: string;
  allowJson: boolean;
  allowNetwork: boolean;
}
export interface ArtifactPreviewInfo {
  source: string;
  folder: string;
  settings: ArtifactPreviewSettings;
  remembered: boolean;
  sessionOnly?: boolean;
  blockedAssets: number;
  blockedPaths?: string[];
  blockedStylesAndScripts?: boolean;
  suggestedRoot?: string | null;
  networkBlocked: boolean;
}
export function getArtifactPreviewInfo(url: string) {
  return invoke<ArtifactPreviewInfo | null>("artifact_preview_info", { url });
}
export function configureArtifactPreview(url: string, settings: ArtifactPreviewSettings, remember: boolean) {
  return invoke<string>("artifact_preview_configure", { url, settings, remember });
}

/** Mirrors the backend: a static site always allows JSON and network access. */
export function normalizeArtifactPreviewSettings(settings: ArtifactPreviewSettings): ArtifactPreviewSettings {
  return { ...(settings.staticSite && settings.siteRoot ? { siteRoot: settings.siteRoot } : {}),
    staticSite: settings.staticSite, allowJson: settings.staticSite,
    allowNetwork: settings.staticSite || settings.allowNetwork };
}

export function blockedPreviewSummary(info: Pick<ArtifactPreviewInfo, "blockedAssets" | "networkBlocked">): string {
  const assets = `${info.blockedAssets} local asset${info.blockedAssets === 1 ? "" : "s"}`;
  if (info.blockedAssets > 0 && info.networkBlocked) return `${assets} and network requests blocked`;
  return info.blockedAssets > 0 ? `${assets} blocked` : "Network requests blocked";
}
