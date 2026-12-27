import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactElement } from "react";

import type { FileClassification } from "../../lib/preview/fileTypes";
import {
  parseDelimitedText,
  parseXlsx,
  sheetToCsv,
  type ParsedWorkbook,
} from "../../lib/preview/xlsxParser";
import { Icon } from "../icons";
import "./preview.css";

export type XlsxPreviewProps = {
  bytes: Uint8Array;
  classification: FileClassification;
  fileName?: string;
};

type ParseState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; workbook: ParsedWorkbook };

const COPY_FEEDBACK_MS = 1_800;
const MAX_RENDERED_COLS = 50;

function columnHeaderLabel(index: number): string {
  let n = index + 1;
  let label = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

function resolveDelimiter(
  classification: FileClassification,
  fileName?: string,
): "," | "\t" | null {
  if (classification.delimiter === "," || classification.delimiter === "\t") {
    return classification.delimiter;
  }
  if (classification.isDelimitedTable) {
    return classification.badge.toUpperCase() === "TSV" ||
      fileName?.toLowerCase().endsWith(".tsv")
      ? "\t"
      : ",";
  }
  const lowerName = fileName?.toLowerCase() ?? "";
  if (lowerName.endsWith(".tsv")) return "\t";
  if (lowerName.endsWith(".csv")) return ",";
  return null;
}

export function XlsxPreview({
  bytes,
  classification,
  fileName,
}: XlsxPreviewProps): ReactElement {
  const [state, setState] = useState<ParseState>({ status: "loading" });
  const [sheetIndex, setSheetIndex] = useState(0);
  const [filterQuery, setFilterQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const delimiter = useMemo(
    () => resolveDelimiter(classification, fileName),
    [classification, fileName],
  );

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setSheetIndex(0);
    setFilterQuery("");

    Promise.resolve()
      .then(() => {
        if (delimiter !== null) {
          const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
          return parseDelimitedText(text, delimiter, fileName || "Sheet1");
        }
        return parseXlsx(bytes);
      })
      .then((workbook) => {
        if (cancelled) return;
        setState({ status: "ready", workbook });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [bytes, delimiter, fileName]);

  const sheets = state.status === "ready" ? state.workbook.sheets : [];
  const activeIdx = sheets.length > 0 ? Math.max(0, Math.min(sheets.length - 1, sheetIndex)) : 0;
  const activeSheet = sheets[activeIdx] ?? null;
  const rows = activeSheet?.rows ?? [];

  const columnCount = useMemo(() => {
    let maxCols = 0;
    for (const row of rows) {
      if (row.length > maxCols) maxCols = row.length;
    }
    return activeSheet
      ? Math.min(maxCols, activeSheet.colCount, MAX_RENDERED_COLS)
      : Math.min(maxCols, MAX_RENDERED_COLS);
  }, [rows, activeSheet]);

  const trimmedFilter = filterQuery.trim().toLowerCase();
  const visibleRows = useMemo(() => {
    const indexed = rows.map((cells, idx) => ({ rowNumber: idx + 1, cells }));
    if (!trimmedFilter) return indexed;
    return indexed.filter((row) =>
      row.cells.some(
        (cell) =>
          cell.value.toLowerCase().includes(trimmedFilter) ||
          (cell.formula?.toLowerCase().includes(trimmedFilter) ?? false),
      ),
    );
  }, [rows, trimmedFilter]);

  const handleCopyCsv = () => {
    if (!activeSheet) return;
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) return;
    let csv = "";
    try {
      csv = sheetToCsv(activeSheet);
    } catch {
      return;
    }
    void clipboard
      .writeText(csv)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, COPY_FEEDBACK_MS);
      })
      .catch(() => undefined);
  };

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (sheets.length === 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target;
    const targetIdx =
      target instanceof HTMLButtonElement
        ? tabRefs.current.slice(0, sheets.length).indexOf(target)
        : -1;
    const currentIdx = targetIdx >= 0 ? targetIdx : activeIdx;

    let next: number | null = null;
    if (event.key === "ArrowRight") {
      next = (currentIdx + 1) % sheets.length;
    } else if (event.key === "ArrowLeft") {
      next = (currentIdx - 1 + sheets.length) % sheets.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = sheets.length - 1;
    }

    if (next === null) return;
    event.preventDefault();
    setSheetIndex(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <section
      className="preview-surface"
      aria-label="XLSX preview"
      data-file-name={fileName || undefined}
    >
      <div className="preview-toolbar">
        <div
          className="preview-xlsx__sheets"
          role="tablist"
          aria-label="Workbook sheets"
          onKeyDown={handleTabListKeyDown}
        >
          {sheets.map((sheet, idx) => {
            const selected = idx === activeIdx;
            return (
              <button
                key={`${sheet.name}-${idx}`}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                className="preview-xlsx__tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => setSheetIndex(idx)}
              >
                {sheet.name || `Sheet ${idx + 1}`}
              </button>
            );
          })}
        </div>

        <div className="preview-toolbar__group">
          <input
            type="search"
            className="preview-xlsx__filter"
            aria-label="Filter rows"
            placeholder="Filter rows..."
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            disabled={state.status !== "ready" || rows.length === 0}
          />
          <button
            type="button"
            className="preview-toolbar__btn"
            aria-label="Copy CSV"
            title="Copy CSV"
            disabled={state.status !== "ready" || !activeSheet}
            onClick={handleCopyCsv}
          >
            <Icon name={copied ? "check" : "copy"} size={13} />
            <span>{copied ? "Copied" : "Copy CSV"}</span>
          </button>
        </div>
      </div>

      {state.status === "loading" ? (
        <div className="preview-state" role="status">
          <p className="preview-state__meta">Parsing spreadsheet…</p>
        </div>
      ) : state.status === "error" ? (
        <div className="preview-state">
          <div className="preview-state__card" role="alert">
            <span className="preview-state__icon">
              <Icon name="alert" size={18} />
            </span>
            <h3 className="preview-state__title">Could not preview spreadsheet</h3>
            <p className="preview-state__meta">{state.message}</p>
          </div>
        </div>
      ) : (
        <>
          {activeSheet?.truncated ? (
            <div className="preview-banner preview-banner--warning" role="status">
              <Icon name="alert" size={15} />
              <span>
                Showing first {rows.length} of {activeSheet.rowCount} rows, {columnCount} of{" "}
                {activeSheet.colCount} columns (capped at 500 rows × 50 columns).
              </span>
            </div>
          ) : null}

          {rows.length === 0 ? (
            <div className="preview-state">
              <p className="preview-state__meta">This sheet is empty.</p>
            </div>
          ) : visibleRows.length === 0 ? (
            <div className="preview-state">
              <p className="preview-state__meta">No rows match “{filterQuery.trim()}”.</p>
            </div>
          ) : (
            <div className="preview-xlsx__table-wrap">
              <table className="preview-xlsx__table">
                <thead>
                  <tr>
                    <th className="preview-xlsx__corner" scope="col" aria-label="Row" />
                    {Array.from({ length: columnCount }, (_, colIdx) => (
                      <th key={colIdx} className="preview-xlsx__col-header" scope="col">
                        {columnHeaderLabel(colIdx)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((row) => (
                    <tr key={row.rowNumber}>
                      <th className="preview-xlsx__row-header" scope="row">
                        {row.rowNumber}
                      </th>
                      {row.cells.slice(0, columnCount).map((cell, cellIdx) => {
                        if (cell.mergedInto !== undefined) {
                          if (!trimmedFilter) return null;
                          return <td key={cellIdx} className="preview-xlsx__cell" />;
                        }
                        const colSpan =
                          !trimmedFilter &&
                          typeof cell.colSpan === "number" &&
                          cell.colSpan > 1
                            ? cell.colSpan
                            : undefined;
                        const rowSpan =
                          !trimmedFilter &&
                          typeof cell.rowSpan === "number" &&
                          cell.rowSpan > 1
                            ? cell.rowSpan
                            : undefined;
                        const formulaTitle = cell.formula
                          ? cell.formula.startsWith("=")
                            ? cell.formula
                            : `=${cell.formula}`
                          : undefined;
                        const cellStyle: CSSProperties | undefined =
                          cell.type === "number"
                            ? { textAlign: "right", fontVariantNumeric: "tabular-nums" }
                            : cell.type === "date"
                              ? {
                                  textAlign: "right",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }
                              : cell.type === "error"
                                ? {
                                    color: "var(--banner-error-text)",
                                    background: "var(--banner-error-bg)",
                                    fontFamily: "var(--font-mono)",
                                    fontWeight: 600,
                                  }
                                : undefined;
                        return (
                          <td
                            key={cellIdx}
                            className="preview-xlsx__cell"
                            style={cellStyle}
                            colSpan={colSpan}
                            rowSpan={rowSpan}
                            title={formulaTitle}
                            data-cell-type={cell.type !== "empty" ? cell.type : undefined}
                            data-formula={cell.formula ? "true" : undefined}
                          >
                            {cell.value}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
