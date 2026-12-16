import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { Icon } from "../icons";

type HighlightFn = typeof import("../../lib/preview/syntaxHighlight").highlightCodeLines;

let cachedHighlight: HighlightFn | null = null;
let highlightPromise: Promise<HighlightFn> | null = null;

const COPY_FEEDBACK_MS = 1_800;
const INITIAL_CHAT_CODE_LINES = 400;

function formatFenceLabel(language?: string | null): string {
  const trimmed = typeof language === "string" ? language.trim().toLowerCase() : "";
  return trimmed || "text";
}

function loadHighlight(): Promise<HighlightFn> {
  if (cachedHighlight) return Promise.resolve(cachedHighlight);
  if (!highlightPromise) {
    highlightPromise = import("../../lib/preview/syntaxHighlight")
      .then((mod) => {
        cachedHighlight = mod.highlightCodeLines;
        return cachedHighlight;
      })
      .catch((err) => {
        highlightPromise = null;
        throw err;
      });
  }
  return highlightPromise;
}

export type ChatCodeBlockProps = {
  code: string;
  language?: string | null;
};

export function ChatCodeBlock({ code, language }: ChatCodeBlockProps): ReactElement {
  const source = typeof code === "string" ? code : "";
  const rawLang = typeof language === "string" ? language.trim() : "";
  const displayLanguage = formatFenceLabel(language);

  const [highlighterReady, setHighlighterReady] = useState(() => cachedHighlight !== null);
  const [copied, setCopied] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (cachedHighlight) {
      setHighlighterReady(true);
      return;
    }
    let cancelled = false;
    void loadHighlight()
      .then(() => {
        if (!cancelled) {
          setHighlighterReady(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const lines = useMemo(
    () =>
      highlighterReady && cachedHighlight
        ? cachedHighlight(source, rawLang || undefined)
        : source.split(/\r?\n/),
    [highlighterReady, source, rawLang],
  );

  const totalLines = lines.length;
  const prevLangRef = useRef(rawLang);
  const prevLineCountRef = useRef(totalLines);

  useEffect(() => {
    const langChanged = prevLangRef.current !== rawLang;
    const shrankSignificantly =
      totalLines <= INITIAL_CHAT_CODE_LINES ||
      prevLineCountRef.current - totalLines > 50;
    prevLangRef.current = rawLang;
    prevLineCountRef.current = totalLines;
    if (showAll && (langChanged || shrankSignificantly)) {
      setShowAll(false);
    }
  }, [rawLang, totalLines, showAll]);

  const truncated = !showAll && totalLines > INITIAL_CHAT_CODE_LINES;
  const visibleLines = useMemo(
    () => (truncated ? lines.slice(0, INITIAL_CHAT_CODE_LINES) : lines),
    [lines, truncated],
  );

  function handleCopy(): void {
    try {
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") return;

      void clipboard.writeText(source).then(
        () => {
          if (!mountedRef.current) return;
          setCopied(true);
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = null;
            if (mountedRef.current) {
              setCopied(false);
            }
          }, COPY_FEEDBACK_MS);
        },
        () => {
          // Clipboard permission can be denied; stay silent.
        },
      );
    } catch {
      // Accessing the clipboard can throw in restricted contexts; never surface it.
    }
  }

  return (
    <div className="md-codeblock" data-language={displayLanguage}>
      <div className="md-codeblock__header">
        <span className="md-codeblock__lang">{displayLanguage}</span>
        <button
          type="button"
          className="md-codeblock__copy"
          aria-label={`Copy ${displayLanguage} code`}
          title={`Copy ${displayLanguage} code`}
          data-copied={copied ? "true" : "false"}
          onClick={handleCopy}
        >
          <Icon name={copied ? "check" : "copy"} size={12} />
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="md-codeblock__pre">
        <code>
          {visibleLines.map((lineNode, idx) => (
            <Fragment key={idx}>
              {idx > 0 ? "\n" : null}
              {lineNode}
            </Fragment>
          ))}
        </code>
      </pre>
      {truncated ? (
        <button
          type="button"
          className="md-codeblock__expand"
          onClick={() => setShowAll(true)}
        >
          Show all {totalLines} lines
        </button>
      ) : null}
    </div>
  );
}
