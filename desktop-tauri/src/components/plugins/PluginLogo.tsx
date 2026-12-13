import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { loadPluginAsset } from "../../lib/api/plugins";
import { pluginTitle, safeBrandColor } from "../../lib/plugins";
import type { PluginSummary } from "../../lib/protocol/v2/PluginSummary";

export interface PluginLogoProps {
  summary: PluginSummary;
  size?: number;
}

/**
 * Plugin logo. Local logo files are read lazily (once visible) through
 * `fs/readFile`; when there is none, or it fails to load, a letter avatar
 * tinted with the plugin's brand colour is shown. Nothing remote is fetched.
 */
export function PluginLogo({ summary, size = 40 }: PluginLogoProps): ReactElement {
  const path = summary.interface?.logo ?? summary.interface?.composerIcon ?? null;
  const [src, setSrc] = useState<string | null>(null);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setSrc(null);
    if (!path) return undefined;
    let cancelled = false;
    const load = () => {
      void loadPluginAsset(path).then((url) => {
        if (!cancelled) setSrc(url);
      });
    };
    const node = ref.current;
    if (node && typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          load();
        }
      });
      observer.observe(node);
      return () => {
        cancelled = true;
        observer.disconnect();
      };
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [path]);

  const brand = safeBrandColor(summary.interface?.brandColor);
  const style = {
    width: size,
    height: size,
    ...(brand ? { "--plugin-brand": brand } : null),
  } as CSSProperties;
  const letter = pluginTitle(summary).trim().charAt(0).toUpperCase() || "?";

  return (
    <span
      ref={ref}
      className={`plugin-logo${brand ? " plugin-logo--brand" : ""}`}
      style={style}
      aria-hidden="true"
      data-has-image={src ? "true" : "false"}
    >
      {src ? (
        <img className="plugin-logo__img" src={src} alt="" draggable={false} />
      ) : (
        <span className="plugin-logo__letter" style={{ fontSize: Math.round(size * 0.42) }}>
          {letter}
        </span>
      )}
    </span>
  );
}
