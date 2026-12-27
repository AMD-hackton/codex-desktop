import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  batchWriteConfig,
  listAllExperimentalFeatures,
  readConfigRequirements,
  setExperimentalFeatureEnablement,
} from "../../lib/api/config";
import { isMultiAgentDeprecationWarning } from "../../lib/api/liveProgress";
import type { JsonValue } from "../../lib/protocol/serde_json/JsonValue";
import type { ConfigRequirements } from "../../lib/protocol/v2/ConfigRequirements";
import type { ExperimentalFeature } from "../../lib/protocol/v2/ExperimentalFeature";
import type { ExperimentalFeatureStage } from "../../lib/protocol/v2/ExperimentalFeatureStage";
import { Icon } from "../icons";
import type { ConfigWarningBanner } from "./ConfigSettingsPanel";

export interface ExperimentalSettingsPanelProps {
  open: boolean;
  active: boolean;
  connected: boolean;
  threadId?: string | null;
  configWarnings?: ConfigWarningBanner[];
  onClearConfigWarnings?: (matcher: (warning: ConfigWarningBanner) => boolean) => void;
}

const FEATURE_FALLBACK_COPY: Record<string, { displayName: string; description: string }> = {
  multi_agent: {
    displayName: "Multi-agent (legacy V1)",
    description:
      "Deprecated V1 fallback flag ([features].multi_agent). Default sub-agents work without setting this key.",
  },
  multi_agent_v2: {
    displayName: "Multi-agent V2 (Sub-agents)",
    description:
      "Enable the modern Multi-Agent V2 sub-agent collaboration runtime ([features].multi_agent_v2).",
  },
};

type StageFilter = "all" | "beta" | "underDevelopment" | "stable" | "deprecated";

const STAGE_FILTERS: ReadonlyArray<{ id: StageFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "beta", label: "Beta" },
  { id: "underDevelopment", label: "Under development" },
  { id: "stable", label: "Stable" },
  { id: "deprecated", label: "Deprecated" },
];

function stageLabel(stage: ExperimentalFeatureStage): string {
  switch (stage) {
    case "beta":
      return "Beta";
    case "underDevelopment":
      return "Under development";
    case "stable":
      return "Stable";
    case "deprecated":
      return "Deprecated";
    case "removed":
      return "Removed";
  }
}

function stageToneClass(stage: ExperimentalFeatureStage): string {
  switch (stage) {
    case "beta":
      return "settings-badge settings-badge--accent";
    case "underDevelopment":
      return "settings-badge settings-badge--warning";
    case "stable":
      return "settings-badge settings-badge--success";
    case "deprecated":
    case "removed":
      return "settings-badge settings-badge--danger";
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return String(err);
}

export function ExperimentalSettingsPanel({
  open,
  active,
  connected,
  threadId = null,
  configWarnings = [],
  onClearConfigWarnings,
}: ExperimentalSettingsPanelProps): ReactElement {
  const [features, setFeatures] = useState<ExperimentalFeature[]>([]);
  const [requirements, setRequirements] = useState<ConfigRequirements | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [busyFeatures, setBusyFeatures] = useState<ReadonlySet<string>>(new Set());

  const [query, setQuery] = useState("");
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");

  const mountedRef = useRef(true);
  const loadGenRef = useRef(0);
  const sessionGenRef = useRef(0);
  const busyRef = useRef<Set<string>>(new Set());
  const connectedRef = useRef(connected);
  const loadingRef = useRef(false);

  connectedRef.current = connected;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current += 1;
      sessionGenRef.current += 1;
      busyRef.current.clear();
      loadingRef.current = false;
    };
  }, []);

  const refreshFeatures = useCallback(async () => {
    if (!connectedRef.current || busyRef.current.size > 0) return;
    const sessionGen = sessionGenRef.current;
    const gen = ++loadGenRef.current;
    loadingRef.current = true;
    setLoading(true);
    setLoadError(null);
    setToggleError(null);

    try {
      const [featRes, reqRes] = await Promise.allSettled([
        listAllExperimentalFeatures(threadId ?? null),
        readConfigRequirements(),
      ]);
      if (
        !mountedRef.current ||
        !connectedRef.current ||
        sessionGen !== sessionGenRef.current ||
        gen !== loadGenRef.current
      ) {
        return;
      }

      if (featRes.status === "fulfilled") {
        setFeatures(Array.isArray(featRes.value) ? featRes.value : []);
        setLoaded(true);
      } else {
        setLoadError(errorMessage(featRes.reason));
        setLoaded(true);
      }

      if (reqRes.status === "fulfilled") {
        setRequirements(reqRes.value?.requirements ?? null);
      } else {
        setRequirements(null);
      }
    } finally {
      if (
        mountedRef.current &&
        sessionGen === sessionGenRef.current &&
        gen === loadGenRef.current
      ) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [threadId]);

  useEffect(() => {
    if (!connected) {
      sessionGenRef.current += 1;
      loadGenRef.current += 1;
      busyRef.current.clear();
      loadingRef.current = false;
      setFeatures([]);
      setRequirements(null);
      setLoaded(false);
      setLoading(false);
      setLoadError(null);
      setToggleError(null);
      setBusyFeatures(new Set());
      return;
    }

    if (!open || !active) {
      loadGenRef.current += 1;
      loadingRef.current = false;
      setLoading(false);
      return;
    }

    void refreshFeatures();
    return () => {
      loadGenRef.current += 1;
    };
  }, [open, active, connected, refreshFeatures]);

  const featureLocks = requirements?.featureRequirements ?? null;

  const filteredFeatures = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return features.filter((feature) => {
      if (stageFilter !== "all" && feature.stage !== stageFilter) {
        return false;
      }
      if (!needle) return true;
      const haystack = [
        feature.name,
        feature.displayName ?? FEATURE_FALLBACK_COPY[feature.name]?.displayName ?? "",
        feature.description ?? FEATURE_FALLBACK_COPY[feature.name]?.description ?? "",
        feature.announcement ?? "",
      ]
        .join("\n")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [features, query, stageFilter]);

  const stageCounts = useMemo(() => {
    const counts: Record<StageFilter, number> = {
      all: features.length,
      beta: 0,
      underDevelopment: 0,
      stable: 0,
      deprecated: 0,
    };
    for (const feature of features) {
      if (
        feature.stage === "beta" ||
        feature.stage === "underDevelopment" ||
        feature.stage === "stable" ||
        feature.stage === "deprecated"
      ) {
        counts[feature.stage] += 1;
      }
    }
    return counts;
  }, [features]);

  const multiAgentFeature = useMemo(
    () => features.find((f) => f.name === "multi_agent") ?? null,
    [features],
  );
  const multiAgentV2Feature = useMemo(
    () => features.find((f) => f.name === "multi_agent_v2") ?? null,
    [features],
  );
  const hasMultiAgentWarning = useMemo(
    () => configWarnings.some((w) => isMultiAgentDeprecationWarning(w.summary)),
    [configWarnings],
  );
  const v2LockedVal =
    featureLocks && Object.hasOwn(featureLocks, "multi_agent_v2")
      ? featureLocks.multi_agent_v2
      : undefined;
  const v2Locked = typeof v2LockedVal === "boolean";
  const v2Enabled = v2Locked ? v2LockedVal : Boolean(multiAgentV2Feature?.enabled);

  const handleToggle = async (feature: ExperimentalFeature) => {
    if (!connected || loadingRef.current || busyRef.current.has(feature.name)) return;
    const lockedValue =
      featureLocks && Object.hasOwn(featureLocks, feature.name)
        ? featureLocks[feature.name]
        : undefined;
    if (typeof lockedValue === "boolean") return;

    const sessionGen = sessionGenRef.current;
    const prevEnabled = feature.enabled;
    const nextEnabled = !prevEnabled;

    busyRef.current.add(feature.name);
    setBusyFeatures(new Set(busyRef.current));
    setToggleError(null);
    setFeatures((current) =>
      current.map((entry) =>
        entry.name === feature.name ? { ...entry, enabled: nextEnabled } : entry,
      ),
    );

    try {
      const res = await setExperimentalFeatureEnablement({
        enablement: { [feature.name]: nextEnabled },
      });
      if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;

      const resolved = res?.enablement?.[feature.name];
      const effectiveEnabled = typeof resolved === "boolean" ? resolved : nextEnabled;
      if (typeof resolved === "boolean") {
        setFeatures((current) =>
          current.map((entry) =>
            entry.name === feature.name ? { ...entry, enabled: resolved } : entry,
          ),
        );
      }

      // Persist into config.toml while holding the per-feature busy lock, without rolling back runtime state on failure/override.
      try {
        let writeRes;
        if (feature.name === "multi_agent_v2" && effectiveEnabled) {
          writeRes = await batchWriteConfig({
            edits: [
              { keyPath: "features.multi_agent", value: null, mergeStrategy: "replace" },
              { keyPath: "features.multi_agent_v2", value: true, mergeStrategy: "upsert" },
            ],
            reloadUserConfig: true,
          });
          if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
          onClearConfigWarnings?.((w) => isMultiAgentDeprecationWarning(w.summary));
        } else if (feature.name === "multi_agent" && effectiveEnabled === feature.defaultEnabled) {
          writeRes = await batchWriteConfig({
            edits: [{ keyPath: "features.multi_agent", value: null, mergeStrategy: "replace" }],
            reloadUserConfig: true,
          });
          if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
          onClearConfigWarnings?.((w) => isMultiAgentDeprecationWarning(w.summary));
        } else {
          writeRes = await batchWriteConfig({
            edits: [
              {
                keyPath: `features.${feature.name}`,
                value: effectiveEnabled,
                mergeStrategy: "upsert",
              },
            ],
            reloadUserConfig: true,
          });
          if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
        }

        if (writeRes?.status === "okOverridden") {
          const overrideDetail = writeRes.overriddenMetadata?.message
            ? ` (${writeRes.overriddenMetadata.message})`
            : "";
          setToggleError(
            `Runtime state for ${feature.name} is now ${effectiveEnabled ? "enabled" : "disabled"}, but the config.toml update was overridden by a higher-precedence layer${overrideDetail}.`,
          );
        }
      } catch (writeErr) {
        if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
        setToggleError(
          `Runtime state for ${feature.name} is now ${effectiveEnabled ? "enabled" : "disabled"}, but updating config.toml failed: ${errorMessage(writeErr)}`,
        );
      }
    } catch (err) {
      if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
      setFeatures((current) =>
        current.map((entry) =>
          entry.name === feature.name ? { ...entry, enabled: prevEnabled } : entry,
        ),
      );
      setToggleError(errorMessage(err));
    } finally {
      if (sessionGen === sessionGenRef.current) {
        busyRef.current.delete(feature.name);
        if (mountedRef.current) {
          setBusyFeatures(new Set(busyRef.current));
        }
      }
    }
  };

  const handleQuickMultiAgentAction = async (enableV2: boolean) => {
    const busyKey = enableV2 ? "multi_agent_v2" : "multi_agent";
    if (!connected || loadingRef.current || busyRef.current.has(busyKey)) return;
    const sessionGen = sessionGenRef.current;
    busyRef.current.add(busyKey);
    setBusyFeatures(new Set(busyRef.current));
    setToggleError(null);
    try {
      const edits: Array<{ keyPath: string; value: JsonValue; mergeStrategy: "upsert" | "replace" }> = [
        { keyPath: "features.multi_agent", value: null, mergeStrategy: "replace" },
      ];
      if (enableV2) {
        await setExperimentalFeatureEnablement({ enablement: { multi_agent_v2: true } }).catch(
          () => undefined,
        );
        if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
        edits.push({ keyPath: "features.multi_agent_v2", value: true, mergeStrategy: "upsert" });
        setFeatures((current) =>
          current.map((entry) =>
            entry.name === "multi_agent_v2" ? { ...entry, enabled: true } : entry,
          ),
        );
      }
      const writeRes = await batchWriteConfig({ edits, reloadUserConfig: true });
      if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
      onClearConfigWarnings?.((w) => isMultiAgentDeprecationWarning(w.summary));
      if (writeRes?.status === "okOverridden") {
        const overrideDetail = writeRes.overriddenMetadata?.message
          ? ` (${writeRes.overriddenMetadata.message})`
          : "";
        setToggleError(
          `Updated runtime state, but config.toml update was overridden by a higher-precedence layer${overrideDetail}.`,
        );
      }
    } catch (err) {
      if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;
      setToggleError(errorMessage(err));
    } finally {
      if (sessionGen === sessionGenRef.current) {
        busyRef.current.delete(busyKey);
        if (mountedRef.current) {
          setBusyFeatures(new Set(busyRef.current));
        }
      }
    }
  };

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">Experimental features</h3>
            <p className="muted">
              Toggle engine feature flags and mirror changes into <code>features.*</code>. Most
              feature flags take effect on new threads or after an engine restart; only allowlisted
              MCP and timing flags hot-reload live.
            </p>
          </div>
          <div className="settings-actions">
            <button
              type="button"
              className="settings-btn settings-btn--secondary"
              disabled={!connected || loading || busyFeatures.size > 0}
              onClick={() => void refreshFeatures()}
            >
              <Icon name="refresh" size={13} />
              <span>{loading ? "Refreshing…" : "Refresh features"}</span>
            </button>
          </div>
        </div>

        {!connected ? (
          <p className="muted">Connect to the engine to inspect and toggle experimental features.</p>
        ) : (
          <>
            {loaded && (multiAgentFeature || multiAgentV2Feature || hasMultiAgentWarning) && (
              <div className="settings-multi-agent-callout" aria-label="Sub-agents (Multi-agent)">
                <div className="settings-multi-agent-callout__body">
                  <div className="settings-multi-agent-callout__title">
                    <span>Sub-agents (Multi-agent)</span>
                    <span
                      className={
                        v2Enabled
                          ? "settings-badge settings-badge--success"
                          : "settings-badge"
                      }
                    >
                      {v2Enabled ? "Multi-Agent V2 (Stable)" : "Sub-agents V1 (Default)"}
                    </span>
                  </div>
                  <p className="settings-multi-agent-callout__desc">
                    {v2Enabled
                      ? "Multi-Agent V2 is enabled by default in Codex Desktop without deprecated [features].multi_agent."
                      : "Multi-Agent V2 is turned off (falling back to V1). Re-enable it for the default V2 sub-agent runtime."}
                  </p>
                </div>
                <div className="settings-multi-agent-callout__actions">
                  {!v2Enabled && !v2Locked ? (
                    <button
                      type="button"
                      className="settings-btn settings-btn--primary"
                      disabled={loading || busyFeatures.size > 0}
                      onClick={() => void handleQuickMultiAgentAction(true)}
                    >
                      {busyFeatures.has("multi_agent_v2")
                        ? "Enabling…"
                        : "Enable Multi-Agent V2 & clean up legacy flag"}
                    </button>
                  ) : hasMultiAgentWarning ? (
                    <button
                      type="button"
                      className="settings-btn settings-btn--secondary"
                      disabled={loading || busyFeatures.size > 0}
                      onClick={() => void handleQuickMultiAgentAction(false)}
                    >
                      {busyFeatures.has("multi_agent")
                        ? "Removing…"
                        : "Remove legacy multi_agent flag"}
                    </button>
                  ) : null}
                </div>
              </div>
            )}

            <div className="settings-exp-toolbar">
              <label className="settings-search">
                <Icon name="search" size={14} />
                <input
                  type="search"
                  aria-label="Filter experimental features"
                  placeholder="Filter experimental features…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>

              <div className="settings-filter-pills" role="group" aria-label="Filter by feature stage">
                {STAGE_FILTERS.map((filter) => {
                  const selected = stageFilter === filter.id;
                  return (
                    <button
                      key={filter.id}
                      type="button"
                      className={
                        selected ? "settings-pill settings-pill--active" : "settings-pill"
                      }
                      aria-pressed={selected}
                      onClick={() => setStageFilter(filter.id)}
                    >
                      <span>{filter.label}</span>
                      <span className="settings-pill__count">{stageCounts[filter.id]}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {loadError && (
              <p role="alert" className="settings-error">
                {loadError}
              </p>
            )}

            {toggleError && (
              <p role="alert" className="settings-error">
                {toggleError}
              </p>
            )}

            {loading && !loaded ? (
              <p className="muted">Loading experimental features…</p>
            ) : features.length === 0 && !loadError ? (
              <div className="settings-empty">
                <Icon name="flask" size={20} />
                <p className="settings-empty__title">No experimental features available</p>
                <p className="muted">
                  The connected engine did not report any experimental feature flags.
                </p>
              </div>
            ) : filteredFeatures.length === 0 && !loadError ? (
              <div className="settings-empty">
                <p className="settings-empty__title">No matching features</p>
                <p className="muted">Try clearing your search or selecting another stage filter.</p>
                <button
                  type="button"
                  className="settings-btn settings-btn--secondary"
                  onClick={() => {
                    setQuery("");
                    setStageFilter("all");
                  }}
                >
                  Clear filters
                </button>
              </div>
            ) : (
              <ul className="settings-feature-list" aria-label="Experimental features">
                {filteredFeatures.map((feature) => {
                  const fallback = FEATURE_FALLBACK_COPY[feature.name];
                  const title = feature.displayName || fallback?.displayName || feature.name;
                  const description = feature.description || fallback?.description || null;
                  const lockedVal =
                    featureLocks && Object.hasOwn(featureLocks, feature.name)
                      ? featureLocks[feature.name]
                      : undefined;
                  const isLocked = typeof lockedVal === "boolean";
                  const isBusy = busyFeatures.has(feature.name);
                  const effectiveChecked = isLocked ? lockedVal : feature.enabled;

                  return (
                    <li key={feature.name} className="settings-feature-row">
                      <div className="settings-feature-row__main">
                        <div className="settings-feature-row__header">
                          <span className="settings-feature-row__title">{title}</span>
                          <code className="settings-feature-row__key">{feature.name}</code>
                        </div>

                        <div className="settings-badges">
                          <span className={stageToneClass(feature.stage)}>
                            {stageLabel(feature.stage)}
                          </span>
                          <span className="settings-badge">
                            {feature.defaultEnabled ? "Default: On" : "Default: Off"}
                          </span>
                          {isLocked && (
                            <span className="settings-badge settings-badge--warning">
                              Locked by policy ({lockedVal ? "On" : "Off"})
                            </span>
                          )}
                        </div>

                        {description && (
                          <p className="settings-feature-row__desc">{description}</p>
                        )}
                        {feature.announcement && (
                          <p className="settings-feature-row__announcement">
                            {feature.announcement}
                          </p>
                        )}
                      </div>

                      <div className="settings-feature-row__control">
                        <button
                          type="button"
                          role="switch"
                          className="settings-switch"
                          aria-checked={effectiveChecked}
                          aria-label={`Enable ${title}`}
                          disabled={!connected || loading || isBusy || isLocked}
                          onClick={() => void handleToggle(feature)}
                        >
                          <span className="settings-switch__thumb" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </section>
    </div>
  );
}
