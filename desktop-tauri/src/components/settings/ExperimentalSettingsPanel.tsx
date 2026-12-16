import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  listAllExperimentalFeatures,
  readConfigRequirements,
  setExperimentalFeatureEnablement,
  writeConfigValue,
} from "../../lib/api/config";
import type { ConfigRequirements } from "../../lib/protocol/v2/ConfigRequirements";
import type { ExperimentalFeature } from "../../lib/protocol/v2/ExperimentalFeature";
import type { ExperimentalFeatureStage } from "../../lib/protocol/v2/ExperimentalFeatureStage";
import { Icon } from "../icons";

export interface ExperimentalSettingsPanelProps {
  open: boolean;
  active: boolean;
  connected: boolean;
  threadId?: string | null;
}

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
        feature.displayName ?? "",
        feature.description ?? "",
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
        const writeRes = await writeConfigValue({
          keyPath: `features.${feature.name}`,
          value: effectiveEnabled,
          mergeStrategy: "upsert",
        });
        if (!mountedRef.current || sessionGen !== sessionGenRef.current) return;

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

  return (
    <div className="settings-stack">
      <section className="settings-section">
        <div className="settings-section-header">
          <div>
            <h3 className="settings-section-title">Experimental features</h3>
            <p className="muted">
              Toggle engine feature flags at runtime and mirror changes into <code>features.*</code>.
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
                  const title = feature.displayName || feature.name;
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

                        {feature.description && (
                          <p className="settings-feature-row__desc">{feature.description}</p>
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
