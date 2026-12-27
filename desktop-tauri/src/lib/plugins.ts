import { invoke } from "@tauri-apps/api/core";
import type { PluginDetail } from "./protocol/v2/PluginDetail";
import type { PluginMarketplaceEntry } from "./protocol/v2/PluginMarketplaceEntry";
import type { PluginSummary } from "./protocol/v2/PluginSummary";

/** One plugin plus the marketplace it was listed under. */
export interface PluginEntry {
  /** Stable key: `<marketplace>/<id>`. */
  key: string;
  marketplaceName: string;
  marketplacePath: string | null;
  summary: PluginSummary;
}

export const POPULAR_FALLBACK_COUNT = 6;

export function pluginTitle(summary: PluginSummary): string {
  return summary.interface?.displayName?.trim() || summary.name;
}

export function pluginBlurb(summary: PluginSummary): string {
  return summary.interface?.shortDescription?.trim() || summary.interface?.longDescription?.trim() || "";
}

export function pluginCategory(summary: PluginSummary): string {
  return summary.interface?.category?.trim() || "Other";
}

export function flattenMarketplaces(marketplaces: PluginMarketplaceEntry[]): PluginEntry[] {
  const out: PluginEntry[] = [];
  for (const marketplace of marketplaces) {
    for (const summary of marketplace.plugins) {
      out.push({
        key: `${marketplace.name}/${summary.id}`,
        marketplaceName: marketplace.name,
        marketplacePath: marketplace.path,
        summary,
      });
    }
  }
  return out;
}

/**
 * ChatGPT-account-bound plugins are connector-only: they provide apps but no
 * MCP server and no skill, so nothing in them works without a ChatGPT login.
 * They are hidden entirely (no placeholder).
 */
export function isChatGptBound(detail: PluginDetail | null | undefined): boolean {
  if (!detail) return false;
  return detail.apps.length > 0 && detail.mcpServers.length === 0 && detail.skills.length === 0;
}

export function matchesQuery(entry: PluginEntry, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const { summary } = entry;
  const haystack = [
    pluginTitle(summary),
    summary.name,
    pluginBlurb(summary),
    pluginCategory(summary),
    summary.interface?.developerName ?? "",
    ...summary.keywords,
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(q);
}

export interface PluginSection {
  id: string;
  title: string;
  entries: PluginEntry[];
}

/**
 * Section heuristic (the engine exposes no popularity ranking):
 *  - "Popular": the engine's `featuredPluginIds` when any are visible,
 *    otherwise the first {@link POPULAR_FALLBACK_COUNT} plugins in marketplace order.
 *  - then one section per `interface.category` (alphabetical, "Other" last),
 *    skipping plugins already shown under "Popular".
 */
export function buildSections(entries: PluginEntry[], featuredIds: string[]): PluginSection[] {
  if (entries.length === 0) return [];
  const featured = new Set(featuredIds);
  let popular = entries.filter((entry) => featured.has(entry.summary.id));
  if (popular.length === 0) popular = entries.slice(0, POPULAR_FALLBACK_COUNT);
  const taken = new Set(popular.map((entry) => entry.key));
  const sections: PluginSection[] = [{ id: "popular", title: "Popular", entries: popular }];

  const byCategory = new Map<string, PluginEntry[]>();
  for (const entry of entries) {
    if (taken.has(entry.key)) continue;
    const category = pluginCategory(entry.summary);
    const list = byCategory.get(category) ?? [];
    list.push(entry);
    byCategory.set(category, list);
  }
  const names = [...byCategory.keys()].sort((a, b) => {
    if (a === "Other") return 1;
    if (b === "Other") return -1;
    return a.localeCompare(b);
  });
  for (const name of names) {
    sections.push({ id: `cat-${name}`, title: name, entries: byCategory.get(name) ?? [] });
  }
  return sections;
}

const BRAND_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Only well-formed hex colours reach inline styles; anything else is ignored. */
export function safeBrandColor(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return BRAND_COLOR.test(trimmed) ? trimmed : null;
}

export function safeExternalUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

export const MCP_OAUTH_COMPLETED_EVENT = "codex:mcp-oauth-completed";

export interface McpOauthCompletedDetail {
  name?: string;
  threadId?: string | null;
  loginId?: string | null;
  success?: boolean;
  error?: string | null;
}

/**
 * Opens an external http(s) URL via Tauri's `open_external_url` command, falling
 * back to `window.open` when running outside Tauri or if invoke fails.
 */
export async function openExternalAuthUrl(url: string): Promise<void> {
  const safeUrl = safeExternalUrl(url);
  if (!safeUrl) return;
  try {
    await invoke<void>("open_external_url", { url: safeUrl });
  } catch {
    if (typeof window !== "undefined") {
      try {
        window.open(safeUrl, "_blank", "noopener,noreferrer");
      } catch {
        // Best-effort browser open; the link banner remains visible to open or copy.
      }
    }
  }
}

export const BUILTIN_MARKETPLACES: ReadonlySet<string> = new Set([
  "openai-api-curated",
  "openai-curated",
]);

export function quoteKeySegment(segment: string): string {
  return `"${segment.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function pluginEnabledKeyPath(pluginId: string): string {
  return `plugins.${quoteKeySegment(pluginId)}.enabled`;
}

export function mcpEnabledKeyPath(name: string): string {
  return `mcp_servers.${quoteKeySegment(name)}.enabled`;
}

export function mcpServerKeyPath(name: string): string {
  return `mcp_servers.${quoteKeySegment(name)}`;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
