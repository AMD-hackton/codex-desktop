import { unzipSync } from "fflate";

export type XlsxCell = {
  value: string;
  rawValue?: string | number | boolean | null;
  type: "string" | "number" | "boolean" | "date" | "error" | "empty";
  formula?: string;
  colSpan?: number;
  rowSpan?: number;
  mergedInto?: { row: number; col: number };
};

export type XlsxSheet = {
  name: string;
  rows: XlsxCell[][];
  rowCount: number;
  colCount: number;
  truncated: boolean;
};

export type ParsedWorkbook = {
  sheets: XlsxSheet[];
};

const MAX_ZIP_ENTRIES = 4000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ROWS = 500;
const MAX_COLS = 50;

const DATE_BUILTIN_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 47]);
const DURATION_BUILTIN_IDS = new Set([46]);
const PERCENT_BUILTIN_IDS = new Set([9, 10]);

type StyleKind = "date" | "duration-h" | "duration-m" | "duration-s" | "percent" | "number";

function normalizeZipPath(raw: string): string {
  let p = raw.replace(/\\/g, "/").trim();
  while (p.startsWith("./") || p.startsWith("/")) {
    p = p.startsWith("./") ? p.slice(2) : p.slice(1);
  }
  const parts: string[] = [];
  for (const segment of p.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/").toLowerCase();
}

function resolveRelTarget(baseDir: string, target: string): string {
  const clean = target.replace(/\\/g, "/").trim();
  if (clean.startsWith("/")) {
    return normalizeZipPath(clean);
  }
  return normalizeZipPath(baseDir ? `${baseDir}/${clean}` : clean);
}

function unzipArchive(bytes: Uint8Array): Map<string, Uint8Array> {
  let entryCount = 0;
  let cumulativeSize = 0;

  const unzipped = unzipSync(bytes, {
    filter: (file) => {
      entryCount += 1;
      if (entryCount > MAX_ZIP_ENTRIES) {
        throw new Error(`ZIP archive exceeds maximum entry limit (${MAX_ZIP_ENTRIES})`);
      }
      const size = file.originalSize;
      if (!Number.isFinite(size) || size < 0) {
        throw new Error("ZIP archive entry has invalid uncompressed size");
      }
      cumulativeSize += size;
      if (cumulativeSize > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error(
          `ZIP archive exceeds maximum uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes)`,
        );
      }
      return !file.name.endsWith("/") && !file.name.endsWith("\\");
    },
  });

  let actualTotalBytes = 0;
  const files = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(unzipped)) {
    actualTotalBytes += data.byteLength;
    if (actualTotalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error(
        `ZIP archive exceeds maximum uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes)`,
      );
    }
    const normalized = normalizeZipPath(name);
    if (normalized) {
      files.set(normalized, data);
    }
  }
  return files;
}

function parseXml(bytes: Uint8Array, label: string): Document {
  const text = new TextDecoder("utf-8").decode(bytes);
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (
    doc.documentElement?.localName === "parsererror" ||
    doc.getElementsByTagName("parsererror").length > 0 ||
    doc.getElementsByTagNameNS("*", "parsererror").length > 0
  ) {
    throw new Error(`Malformed XML in ${label}`);
  }
  return doc;
}

function childElements(parent: Element, localName?: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const node = parent.childNodes[i];
    if (node.nodeType === 1) {
      const el = node as Element;
      if (!localName || el.localName === localName) {
        out.push(el);
      }
    }
  }
  return out;
}

function firstChild(parent: Element, localName: string): Element | null {
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const node = parent.childNodes[i];
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.localName === localName) return el;
    }
  }
  return null;
}

function findDescendants(root: Element, localName: string): Element[] {
  const out: Element[] = [];
  const stack: Element[] = [...childElements(root)].reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.localName === localName) {
      out.push(current);
    }
    const children = childElements(current);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]);
    }
  }
  return out;
}

function getAttr(el: Element, localName: string): string | null {
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i];
    if (
      attr.localName === localName ||
      attr.name === localName ||
      attr.name.endsWith(`:${localName}`)
    ) {
      return attr.value;
    }
  }
  return null;
}

function getRelAttr(el: Element, localName: string): string | null {
  for (let i = 0; i < el.attributes.length; i += 1) {
    const attr = el.attributes[i];
    if (
      attr.name.includes(":") &&
      (attr.localName === localName || attr.name.endsWith(`:${localName}`))
    ) {
      return attr.value;
    }
  }
  return getAttr(el, localName);
}

function extractInlineOrSharedText(container: Element): string {
  const directT = firstChild(container, "t");
  if (directT) {
    return directT.textContent ?? "";
  }
  let text = "";
  for (const rEl of childElements(container, "r")) {
    for (const tEl of childElements(rEl, "t")) {
      text += tEl.textContent ?? "";
    }
  }
  return text;
}

function parseSharedStrings(files: Map<string, Uint8Array>): string[] {
  const bytes = files.get("xl/sharedstrings.xml");
  if (!bytes) return [];
  const doc = parseXml(bytes, "xl/sharedStrings.xml");
  const strings: string[] = [];
  for (const si of childElements(doc.documentElement, "si")) {
    strings.push(extractInlineOrSharedText(si));
  }
  return strings;
}

function classifyFormatCode(formatCode: string): StyleKind {
  // Strip quoted literals and escaped chars, plus locale/color brackets like [Red] or [$-409]
  let cleaned = "";
  let durationUnit: "h" | "m" | "s" | null = null;
  let inQuotes = false;
  for (let i = 0; i < formatCode.length; i += 1) {
    const ch = formatCode[i];
    if (ch === "\\" || ch === "_") {
      i += 1;
      continue;
    }
    if (ch === "\"") {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "[") {
      const close = formatCode.indexOf("]", i + 1);
      if (close !== -1) {
        const bracket = formatCode.slice(i + 1, close).toLowerCase();
        if (/^(h+|m+|s+)$/.test(bracket)) {
          cleaned += bracket;
          if (!durationUnit) {
            durationUnit = bracket[0] as "h" | "m" | "s";
          }
        }
        i = close;
        continue;
      }
    }
    if (ch === ";") break;
    cleaned += ch;
  }

  if (cleaned.includes("%")) {
    return "percent";
  }

  const lower = cleaned.toLowerCase();
  if (durationUnit && !/[yd]/.test(lower) && !/am\/pm|a\/p/.test(lower)) {
    return `duration-${durationUnit}`;
  }
  if (/[ydhs]/.test(lower) || /am\/pm|a\/p/.test(lower)) {
    return "date";
  }
  if (/m/.test(lower) && !/^[#0.,?\s]+$/.test(lower)) {
    return "date";
  }
  return "number";
}

function parseCellStyles(files: Map<string, Uint8Array>): StyleKind[] {
  const bytes = files.get("xl/styles.xml");
  if (!bytes) return [];
  const doc = parseXml(bytes, "xl/styles.xml");

  const customFormats = new Map<number, string>();
  const numFmtsEl = firstChild(doc.documentElement, "numFmts");
  if (numFmtsEl) {
    for (const numFmt of childElements(numFmtsEl, "numFmt")) {
      const idRaw = getAttr(numFmt, "numFmtId");
      const code = getAttr(numFmt, "formatCode");
      const id = idRaw !== null ? Number.parseInt(idRaw, 10) : Number.NaN;
      if (Number.isInteger(id) && code !== null) {
        customFormats.set(id, code);
      }
    }
  }

  const cellXfsEl = firstChild(doc.documentElement, "cellXfs");
  if (!cellXfsEl) return [];

  const kinds: StyleKind[] = [];
  for (const xf of childElements(cellXfsEl, "xf")) {
    const idRaw = getAttr(xf, "numFmtId");
    const numFmtId = idRaw !== null ? Number.parseInt(idRaw, 10) : 0;
    if (customFormats.has(numFmtId)) {
      kinds.push(classifyFormatCode(customFormats.get(numFmtId)!));
    } else if (DURATION_BUILTIN_IDS.has(numFmtId)) {
      kinds.push("duration-h");
    } else if (DATE_BUILTIN_IDS.has(numFmtId)) {
      kinds.push("date");
    } else if (PERCENT_BUILTIN_IDS.has(numFmtId)) {
      kinds.push("percent");
    } else {
      kinds.push("number");
    }
  }
  return kinds;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatExcelDuration(serial: number, unit: "h" | "m" | "s" = "h"): string {
  if (!Number.isFinite(serial)) {
    return String(serial);
  }
  const totalSeconds = Math.round(Math.abs(serial) * 86_400);
  const sign = serial < 0 && totalSeconds > 0 ? "-" : "";
  if (unit === "s") {
    return `${sign}${totalSeconds}`;
  }
  if (unit === "m") {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${sign}${pad2(minutes)}:${pad2(seconds)}`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${sign}${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

function formatExcelDate(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0) {
    return String(serial);
  }

  const wholeDays = Math.floor(serial);
  const fraction = serial - wholeDays;
  const totalSeconds = Math.round(fraction * 86_400);
  const extraDay = totalSeconds >= 86_400 ? 1 : 0;
  const daySeconds = totalSeconds % 86_400;

  const hours = Math.floor(daySeconds / 3600);
  const minutes = Math.floor((daySeconds % 3600) / 60);
  const seconds = daySeconds % 60;
  const timeStr =
    seconds === 0
      ? `${pad2(hours)}:${pad2(minutes)}`
      : `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;

  if (wholeDays === 0 && extraDay === 0) {
    return timeStr;
  }

  const adjustedDays = wholeDays + extraDay;
  let utcMs: number;
  if (date1904) {
    utcMs = Date.UTC(1904, 0, 1) + adjustedDays * 86_400_000;
  } else {
    // Excel 1900 epoch includes phantom 1900-02-29 at serial 60.
    const baseMs =
      adjustedDays >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);
    utcMs = baseMs + adjustedDays * 86_400_000;
  }

  const date = new Date(utcMs);
  const dateStr = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  return daySeconds > 0 ? `${dateStr} ${timeStr}` : dateStr;
}

function formatPercent(num: number): string {
  const pct = Number((num * 100).toPrecision(12));
  return `${pct}%`;
}

function columnLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.toUpperCase().charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    index = index * 26 + (code - 64);
  }
  return index - 1;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const match = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim());
  if (!match) return null;
  const col = columnLettersToIndex(match[1]);
  const row = Number.parseInt(match[2], 10) - 1;
  if (col < 0 || row < 0 || !Number.isInteger(row)) return null;
  return { row, col };
}

function emptyCell(): XlsxCell {
  return { value: "", type: "empty" };
}

function parseWorkbookRels(files: Map<string, Uint8Array>): Map<string, string> {
  const map = new Map<string, string>();
  const relsBytes = files.get("xl/_rels/workbook.xml.rels");
  if (!relsBytes) return map;
  const doc = parseXml(relsBytes, "xl/_rels/workbook.xml.rels");
  for (const rel of findDescendants(doc.documentElement, "Relationship")) {
    const id = getAttr(rel, "Id");
    const target = getAttr(rel, "Target");
    if (!id || !target) continue;
    map.set(id, resolveRelTarget("xl", target));
  }
  return map;
}

function resolveWorkbookSheets(
  files: Map<string, Uint8Array>,
): { date1904: boolean; sheets: Array<{ name: string; path: string }> } {
  let date1904 = false;
  const entries: Array<{ name: string; path: string }> = [];
  const workbookBytes = files.get("xl/workbook.xml");
  const rels = parseWorkbookRels(files);

  if (workbookBytes) {
    const doc = parseXml(workbookBytes, "xl/workbook.xml");
    const workbookPr = firstChild(doc.documentElement, "workbookPr");
    if (workbookPr) {
      const val = (getAttr(workbookPr, "date1904") ?? "").trim().toLowerCase();
      date1904 = val === "1" || val === "true";
    }
    const sheetsEl = firstChild(doc.documentElement, "sheets");
    if (sheetsEl) {
      let index = 1;
      for (const sheetEl of childElements(sheetsEl, "sheet")) {
        const name = getAttr(sheetEl, "name") || `Sheet${index}`;
        const rId = getRelAttr(sheetEl, "id");
        const resolved = rId ? rels.get(rId) : undefined;
        const candidatePath =
          resolved && files.has(resolved)
            ? resolved
            : `xl/worksheets/sheet${index}.xml`;
        if (files.has(candidatePath)) {
          entries.push({ name, path: candidatePath });
        }
        index += 1;
      }
    }
  }

  if (entries.length === 0) {
    const fallbackPaths = [...files.keys()]
      .filter((key) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(key))
      .sort((a, b) => {
        const numA = Number.parseInt(/sheet(\d+)\.xml$/i.exec(a)?.[1] ?? "0", 10);
        const numB = Number.parseInt(/sheet(\d+)\.xml$/i.exec(b)?.[1] ?? "0", 10);
        return numA - numB;
      });
    for (let i = 0; i < fallbackPaths.length; i += 1) {
      entries.push({ name: `Sheet${i + 1}`, path: fallbackPaths[i] });
    }
  }

  return { date1904, sheets: entries };
}

function parseWorksheet(
  sheetName: string,
  sheetBytes: Uint8Array,
  sharedStrings: string[],
  styles: StyleKind[],
  date1904: boolean,
): XlsxSheet {
  const doc = parseXml(sheetBytes, sheetName);
  const grid: XlsxCell[][] = [];
  let maxRowSeen = 0;
  let maxColSeen = 0;
  let truncated = false;

  const ensureCellSlot = (row: number, col: number): void => {
    while (grid.length <= row) {
      grid.push([]);
    }
    const targetRow = grid[row];
    while (targetRow.length <= col) {
      targetRow.push(emptyCell());
    }
  };

  const sheetData = firstChild(doc.documentElement, "sheetData");
  if (sheetData) {
    let sequentialRow = 0;
    for (const rowEl of childElements(sheetData, "row")) {
      const rAttr = getAttr(rowEl, "r");
      const parsedRow = rAttr !== null ? Number.parseInt(rAttr, 10) - 1 : sequentialRow;
      const rowIndex = Number.isInteger(parsedRow) && parsedRow >= 0 ? parsedRow : sequentialRow;
      sequentialRow = rowIndex + 1;
      if (rowIndex + 1 > maxRowSeen) maxRowSeen = rowIndex + 1;

      if (rowIndex >= MAX_ROWS) {
        truncated = true;
        continue;
      }

      let sequentialCol = 0;
      for (const cEl of childElements(rowEl, "c")) {
        const refAttr = getAttr(cEl, "r");
        const refPos = refAttr ? parseCellRef(refAttr) : null;
        const cellRow = refPos ? refPos.row : rowIndex;
        const cellCol = refPos ? refPos.col : sequentialCol;
        sequentialCol = cellCol + 1;

        if (cellRow + 1 > maxRowSeen) maxRowSeen = cellRow + 1;
        if (cellCol + 1 > maxColSeen) maxColSeen = cellCol + 1;

        if (cellRow >= MAX_ROWS || cellCol >= MAX_COLS) {
          truncated = true;
          continue;
        }

        const cellTypeAttr = (getAttr(cEl, "t") ?? "").trim();
        const styleAttr = getAttr(cEl, "s");
        const styleIndex = styleAttr !== null ? Number.parseInt(styleAttr, 10) : -1;
        const styleKind =
          Number.isInteger(styleIndex) && styleIndex >= 0 && styleIndex < styles.length
            ? styles[styleIndex]
            : "number";

        const fEl = firstChild(cEl, "f");
        const formula = fEl?.textContent ? fEl.textContent : undefined;
        const vEl = firstChild(cEl, "v");
        const vText = vEl?.textContent ?? "";
        const isEl = firstChild(cEl, "is");

        let cell: XlsxCell;
        if (cellTypeAttr === "s") {
          const idx = Number.parseInt(vText, 10);
          const text =
            Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length
              ? sharedStrings[idx]
              : "";
          cell = {
            value: text,
            rawValue: text,
            type: text.length > 0 || formula ? "string" : "empty",
          };
        } else if (cellTypeAttr === "inlineStr") {
          const text = isEl ? extractInlineOrSharedText(isEl) : vText;
          cell = {
            value: text,
            rawValue: text,
            type: text.length > 0 || formula ? "string" : "empty",
          };
        } else if (cellTypeAttr === "str") {
          cell = {
            value: vText,
            rawValue: vText,
            type: vText.length > 0 || formula ? "string" : "empty",
          };
        } else if (cellTypeAttr === "b") {
          const boolVal = vText.trim() === "1" || vText.trim().toLowerCase() === "true";
          cell = {
            value: boolVal ? "TRUE" : "FALSE",
            rawValue: boolVal,
            type: "boolean",
          };
        } else if (cellTypeAttr === "e") {
          cell = {
            value: vText,
            rawValue: vText,
            type: "error",
          };
        } else if (cellTypeAttr === "d") {
          cell = {
            value: vText,
            rawValue: vText,
            type: "date",
          };
        } else if (vText !== "") {
          const num = Number(vText);
          if (Number.isFinite(num)) {
            if (styleKind === "date") {
              cell = {
                value: formatExcelDate(num, date1904),
                rawValue: num,
                type: "date",
              };
            } else if (
              styleKind === "duration-h" ||
              styleKind === "duration-m" ||
              styleKind === "duration-s"
            ) {
              const unit = styleKind.slice("duration-".length) as "h" | "m" | "s";
              cell = {
                value: formatExcelDuration(num, unit),
                rawValue: num,
                type: "number",
              };
            } else if (styleKind === "percent") {
              cell = {
                value: formatPercent(num),
                rawValue: num,
                type: "number",
              };
            } else {
              cell = {
                value: vText,
                rawValue: num,
                type: "number",
              };
            }
          } else {
            cell = {
              value: vText,
              rawValue: vText,
              type: "string",
            };
          }
        } else {
          cell = emptyCell();
        }

        if (formula) {
          cell.formula = formula;
          if (cell.type === "empty") {
            cell.type = "string";
          }
        }

        ensureCellSlot(cellRow, cellCol);
        grid[cellRow][cellCol] = cell;
      }
    }
  }

  const mergeCellsEl = firstChild(doc.documentElement, "mergeCells");
  if (mergeCellsEl) {
    for (const mergeEl of childElements(mergeCellsEl, "mergeCell")) {
      const ref = getAttr(mergeEl, "ref");
      if (!ref) continue;
      const [startRaw, endRaw] = ref.split(":");
      if (!startRaw || !endRaw) continue;
      const start = parseCellRef(startRaw);
      const end = parseCellRef(endRaw);
      if (!start || !end) continue;

      const r1 = Math.min(start.row, end.row);
      const r2 = Math.max(start.row, end.row);
      const c1 = Math.min(start.col, end.col);
      const c2 = Math.max(start.col, end.col);

      if (r2 + 1 > maxRowSeen) maxRowSeen = r2 + 1;
      if (c2 + 1 > maxColSeen) maxColSeen = c2 + 1;
      if (r2 >= MAX_ROWS || c2 >= MAX_COLS) {
        truncated = true;
      }
      if (r1 >= MAX_ROWS || c1 >= MAX_COLS) continue;

      const boundedR2 = Math.min(r2, MAX_ROWS - 1);
      const boundedC2 = Math.min(c2, MAX_COLS - 1);
      ensureCellSlot(boundedR2, boundedC2);

      const anchor = grid[r1][c1];
      const colSpan = boundedC2 - c1 + 1;
      const rowSpan = boundedR2 - r1 + 1;
      if (colSpan > 1) anchor.colSpan = colSpan;
      if (rowSpan > 1) anchor.rowSpan = rowSpan;

      for (let r = r1; r <= boundedR2; r += 1) {
        for (let c = c1; c <= boundedC2; c += 1) {
          if (r === r1 && c === c1) continue;
          ensureCellSlot(r, c);
          grid[r][c] = {
            ...grid[r][c],
            mergedInto: { row: r1, col: c1 },
          };
        }
      }
    }
  }

  const boundedRowCount = Math.min(maxRowSeen, MAX_ROWS);
  const boundedColCount = Math.min(maxColSeen, MAX_COLS);
  while (grid.length < boundedRowCount) {
    grid.push([]);
  }
  for (let r = 0; r < grid.length; r += 1) {
    while (grid[r].length < boundedColCount) {
      grid[r].push(emptyCell());
    }
  }

  return {
    name: sheetName,
    rows: grid,
    rowCount: maxRowSeen,
    colCount: maxColSeen,
    truncated,
  };
}

/**
 * Parse an OOXML `.xlsx` workbook into bounded sheets (up to 500 rows × 50 columns per sheet).
 */
export function parseXlsx(bytes: Uint8Array): ParsedWorkbook {
  const files = unzipArchive(bytes);
  const { date1904, sheets: sheetRefs } = resolveWorkbookSheets(files);
  if (sheetRefs.length === 0) {
    throw new Error("Invalid XLSX archive: no worksheets found");
  }

  const sharedStrings = parseSharedStrings(files);
  const styles = parseCellStyles(files);

  const sheets: XlsxSheet[] = [];
  for (const ref of sheetRefs) {
    const sheetBytes = files.get(ref.path);
    if (!sheetBytes) continue;
    sheets.push(
      parseWorksheet(ref.name, sheetBytes, sharedStrings, styles, date1904),
    );
  }

  return { sheets };
}

/**
 * Parse CSV or TSV text using RFC 4180 quoting rules into a single-sheet bounded workbook.
 */
export function parseDelimitedText(
  text: string,
  delimiter: "," | "\t",
  sheetName = "Sheet1",
): ParsedWorkbook {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (source.length === 0) {
    return {
      sheets: [{ name: sheetName, rows: [], rowCount: 0, colCount: 0, truncated: false }],
    };
  }

  const rawRows: string[][] = [];
  let currentRow: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (i + 1 < source.length && source[i + 1] === "\"") {
          field += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === "\"" && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      currentRow.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && i + 1 < source.length && source[i + 1] === "\n") {
        i += 1;
      }
      currentRow.push(field);
      rawRows.push(currentRow);
      currentRow = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field);
    rawRows.push(currentRow);
  }

  const totalRowCount = rawRows.length;
  let totalColCount = 0;
  for (const row of rawRows) {
    if (row.length > totalColCount) totalColCount = row.length;
  }

  const truncated = totalRowCount > MAX_ROWS || totalColCount > MAX_COLS;
  const boundedRowCount = Math.min(totalRowCount, MAX_ROWS);
  const boundedColCount = Math.min(totalColCount, MAX_COLS);

  const rows: XlsxCell[][] = [];
  for (let r = 0; r < boundedRowCount; r += 1) {
    const srcRow = rawRows[r];
    const rowCells: XlsxCell[] = [];
    for (let c = 0; c < boundedColCount; c += 1) {
      const value = srcRow[c] ?? "";
      rowCells.push(
        value === ""
          ? emptyCell()
          : { value, rawValue: value, type: "string" },
      );
    }
    rows.push(rowCells);
  }

  return {
    sheets: [
      {
        name: sheetName,
        rows,
        rowCount: totalRowCount,
        colCount: totalColCount,
        truncated,
      },
    ],
  };
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, "\"\"")}"`;
  }
  return value;
}

/**
 * Serialize a parsed worksheet back to RFC 4180 CSV text.
 */
export function sheetToCsv(sheet: XlsxSheet): string {
  return sheet.rows
    .map((row) =>
      row
        .map((cell) => escapeCsvField(cell.mergedInto ? "" : cell.value))
        .join(","),
    )
    .join("\n");
}
