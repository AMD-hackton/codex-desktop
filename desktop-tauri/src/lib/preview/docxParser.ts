import { unzipSync } from "fflate";

export type DocxRun = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  fontFamily?: string;
  code?: boolean;
  href?: string;
};

export type DocxParagraphBlock = {
  kind: "paragraph";
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  isTitle?: boolean;
  isSubtitle?: boolean;
  listType?: "bullet" | "ordered";
  listLevel?: number;
  runs: DocxRun[];
};

export type DocxTableCell = {
  colSpan: number;
  paragraphs: DocxParagraphBlock[];
  images?: DocxImageBlock[];
};

export type DocxTableBlock = {
  kind: "table";
  rows: DocxTableCell[][];
};

export type DocxImageBlock = {
  kind: "image";
  url: string;
  mimeType: string;
  alt?: string;
};

export type DocxBlock = DocxParagraphBlock | DocxTableBlock | DocxImageBlock;

export type ParsedDocx = {
  blocks: DocxBlock[];
  warnings: string[];
  revokeUrls: () => void;
};

const MAX_ZIP_ENTRIES = 4000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const SAFE_URL = /^(https?:\/\/|mailto:)/i;

const STRICT_IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

const MONOSPACE_FONT_RE =
  /consolas|courier|menlo|monaco|sf mono|jetbrains mono|fira code|cascadia|inconsolata|source code|ubuntu mono|monospace/i;

type RelEntry = {
  target: string;
  type: string;
  external: boolean;
};

type RunStyleProps = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  fontFamily?: string;
};

type StyleDef = {
  id: string;
  name: string;
  basedOn?: string;
  outlineLevel?: number;
  numId?: string;
  numLevel?: number;
  runProps: RunStyleProps;
};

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

function parseBoolFlag(el: Element | null): boolean | undefined {
  if (!el) return undefined;
  const val = getAttr(el, "val");
  if (val === null) return true;
  const lower = val.trim().toLowerCase();
  return lower !== "0" && lower !== "false" && lower !== "off";
}

function parseRunStyleProps(rPr: Element | null): RunStyleProps {
  if (!rPr) return {};
  const bold = parseBoolFlag(firstChild(rPr, "b"));
  const italic = parseBoolFlag(firstChild(rPr, "i"));
  const uEl = firstChild(rPr, "u");
  let underline: boolean | undefined;
  if (uEl) {
    const uVal = getAttr(uEl, "val");
    underline = uVal === null ? true : uVal.trim().toLowerCase() !== "none";
  }
  const strikethrough =
    parseBoolFlag(firstChild(rPr, "strike")) ??
    parseBoolFlag(firstChild(rPr, "dstrike"));

  const rFonts = firstChild(rPr, "rFonts");
  const fontFamily = rFonts
    ? (getAttr(rFonts, "ascii") ??
      getAttr(rFonts, "hAnsi") ??
      getAttr(rFonts, "cs") ??
      getAttr(rFonts, "eastAsia") ??
      undefined)
    : undefined;

  return { bold, italic, underline, strikethrough, fontFamily };
}

function parseRelationships(
  files: Map<string, Uint8Array>,
  relsPath: string,
  baseDir: string,
): Map<string, RelEntry> {
  const map = new Map<string, RelEntry>();
  const bytes = files.get(relsPath);
  if (!bytes) return map;

  const doc = parseXml(bytes, relsPath);
  const rels = findDescendants(doc.documentElement, "Relationship");
  for (const rel of rels) {
    const id = getAttr(rel, "Id");
    const target = getAttr(rel, "Target");
    if (!id || !target) continue;
    const type = getAttr(rel, "Type") ?? "";
    const targetMode = (getAttr(rel, "TargetMode") ?? "").trim().toLowerCase();
    const external = targetMode === "external";
    map.set(id, {
      target: external ? target.trim() : resolveRelTarget(baseDir, target),
      type,
      external,
    });
  }
  return map;
}

function parseStyles(files: Map<string, Uint8Array>): Map<string, StyleDef> {
  const map = new Map<string, StyleDef>();
  const bytes = files.get("word/styles.xml");
  if (!bytes) return map;

  const doc = parseXml(bytes, "word/styles.xml");
  const styles = findDescendants(doc.documentElement, "style");
  for (const styleEl of styles) {
    const id = getAttr(styleEl, "styleId");
    if (!id) continue;
    const nameEl = firstChild(styleEl, "name");
    const basedOnEl = firstChild(styleEl, "basedOn");
    const pPr = firstChild(styleEl, "pPr");
    const outlineEl = pPr ? firstChild(pPr, "outlineLvl") : null;
    const outlineRaw = outlineEl ? getAttr(outlineEl, "val") : null;
    const outlineParsed = outlineRaw !== null ? Number.parseInt(outlineRaw, 10) : Number.NaN;
    const numPr = pPr ? firstChild(pPr, "numPr") : null;
    const numIdEl = numPr ? firstChild(numPr, "numId") : null;
    const ilvlEl = numPr ? firstChild(numPr, "ilvl") : null;
    const numId = numIdEl ? (getAttr(numIdEl, "val") ?? undefined) : undefined;
    const ilvlRaw = ilvlEl ? getAttr(ilvlEl, "val") : null;
    const numLevel =
      ilvlRaw !== null && Number.isFinite(Number.parseInt(ilvlRaw, 10))
        ? Math.max(0, Number.parseInt(ilvlRaw, 10))
        : undefined;

    map.set(id, {
      id,
      name: (nameEl ? getAttr(nameEl, "val") : null) ?? id,
      basedOn: basedOnEl ? (getAttr(basedOnEl, "val") ?? undefined) : undefined,
      outlineLevel:
        Number.isInteger(outlineParsed) && outlineParsed >= 0 && outlineParsed <= 8
          ? outlineParsed
          : undefined,
      numId,
      numLevel,
      runProps: parseRunStyleProps(firstChild(styleEl, "rPr")),
    });
  }
  return map;
}

function parseNumbering(
  files: Map<string, Uint8Array>,
): Map<string, Map<number, "bullet" | "ordered">> {
  const numFormats = new Map<string, Map<number, "bullet" | "ordered">>();
  const bytes = files.get("word/numbering.xml");
  if (!bytes) return numFormats;

  const doc = parseXml(bytes, "word/numbering.xml");
  const abstractLevels = new Map<string, Map<number, "bullet" | "ordered">>();

  for (const absEl of findDescendants(doc.documentElement, "abstractNum")) {
    const absId = getAttr(absEl, "abstractNumId");
    if (!absId) continue;
    const levels = new Map<number, "bullet" | "ordered">();
    for (const lvlEl of childElements(absEl, "lvl")) {
      const ilvlRaw = getAttr(lvlEl, "ilvl");
      const ilvl = ilvlRaw !== null ? Number.parseInt(ilvlRaw, 10) : 0;
      const numFmtEl = firstChild(lvlEl, "numFmt");
      const fmt = (numFmtEl ? getAttr(numFmtEl, "val") : null)?.trim().toLowerCase() ?? "";
      levels.set(Number.isFinite(ilvl) ? ilvl : 0, fmt === "bullet" ? "bullet" : "ordered");
    }
    abstractLevels.set(absId, levels);
  }

  for (const numEl of findDescendants(doc.documentElement, "num")) {
    const numId = getAttr(numEl, "numId");
    if (!numId) continue;
    const absRefEl = firstChild(numEl, "abstractNumId");
    const absId = absRefEl ? getAttr(absRefEl, "val") : null;
    const resolved = new Map<number, "bullet" | "ordered">();
    if (absId && abstractLevels.has(absId)) {
      for (const [k, v] of abstractLevels.get(absId)!) {
        resolved.set(k, v);
      }
    }
    for (const ovr of childElements(numEl, "lvlOverride")) {
      const ilvlRaw = getAttr(ovr, "ilvl");
      const ilvl = ilvlRaw !== null ? Number.parseInt(ilvlRaw, 10) : 0;
      const lvlEl = firstChild(ovr, "lvl");
      const numFmtEl = lvlEl ? firstChild(lvlEl, "numFmt") : null;
      const fmt = (numFmtEl ? getAttr(numFmtEl, "val") : null)?.trim().toLowerCase();
      if (fmt) {
        resolved.set(Number.isFinite(ilvl) ? ilvl : 0, fmt === "bullet" ? "bullet" : "ordered");
      }
    }
    numFormats.set(numId, resolved);
  }

  return numFormats;
}

function resolveStyleHeading(
  styleId: string | null,
  styles: Map<string, StyleDef>,
): {
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  isTitle?: boolean;
  isSubtitle?: boolean;
  numId?: string;
  numLevel?: number;
  runProps: RunStyleProps;
} {
  if (!styleId) return { runProps: {} };
  const chain: StyleDef[] = [];
  const seen = new Set<string>();
  let currentId: string | undefined = styleId;

  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const def = styles.get(currentId);
    if (!def) break;
    chain.push(def);
    currentId = def.basedOn;
  }

  let headingLevel: 1 | 2 | 3 | 4 | 5 | 6 | undefined;
  let isTitle = false;
  let isSubtitle = false;
  let numId: string | undefined;
  let numLevel: number | undefined;
  const runProps: RunStyleProps = {};

  for (const def of chain) {
    const candidates = [def.name.trim(), def.id.trim()];
    for (const label of candidates) {
      const headingMatch = /^heading\s*([1-6])$/i.exec(label);
      if (headingMatch && headingLevel === undefined) {
        headingLevel = Number.parseInt(headingMatch[1], 10) as 1 | 2 | 3 | 4 | 5 | 6;
      } else if (/^title$/i.test(label) && !isTitle) {
        isTitle = true;
        if (headingLevel === undefined) headingLevel = 1;
      } else if (/^subtitle$/i.test(label) && !isSubtitle) {
        isSubtitle = true;
        if (headingLevel === undefined) headingLevel = 2;
      }
    }
    if (headingLevel === undefined && def.outlineLevel !== undefined) {
      headingLevel = Math.min(6, def.outlineLevel + 1) as 1 | 2 | 3 | 4 | 5 | 6;
    }
    if (numId === undefined && def.numId !== undefined) {
      numId = def.numId;
      numLevel = def.numLevel;
    }
  }

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const props = chain[i].runProps;
    if (props.bold !== undefined) runProps.bold = props.bold;
    if (props.italic !== undefined) runProps.italic = props.italic;
    if (props.underline !== undefined) runProps.underline = props.underline;
    if (props.strikethrough !== undefined) runProps.strikethrough = props.strikethrough;
    if (props.fontFamily !== undefined) runProps.fontFamily = props.fontFamily;
  }

  return {
    headingLevel,
    isTitle: isTitle || undefined,
    isSubtitle: isSubtitle || undefined,
    numId,
    numLevel,
    runProps,
  };
}

function extractRunText(runEl: Element): string {
  let text = "";
  for (let i = 0; i < runEl.childNodes.length; i += 1) {
    const node = runEl.childNodes[i];
    if (node.nodeType !== 1) continue;
    const el = node as Element;
    switch (el.localName) {
      case "t":
      case "delText":
        if (el.localName === "t") {
          text += el.textContent ?? "";
        }
        break;
      case "tab":
        text += "\t";
        break;
      case "br":
      case "cr":
        text += "\n";
        break;
      case "noBreakHyphen":
        text += "-";
        break;
      case "softHyphen":
        break;
      default:
        break;
    }
  }
  return text;
}

function getStrictImageMime(zipPath: string): string | null {
  const dot = zipPath.lastIndexOf(".");
  if (dot < 0 || dot === zipPath.length - 1) return null;
  const ext = zipPath.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(STRICT_IMAGE_MIME_BY_EXT, ext)
    ? STRICT_IMAGE_MIME_BY_EXT[ext]
    : null;
}

/**
 * Parse a `.docx` OOXML archive into structured paragraphs, headings, lists,
 * tables, and embedded raster images. Call `revokeUrls()` when unmounting.
 */
export function parseDocx(bytes: Uint8Array): ParsedDocx {
  const files = unzipArchive(bytes);
  const docBytes = files.get("word/document.xml");
  if (!docBytes) {
    throw new Error("Invalid DOCX archive: missing word/document.xml");
  }

  const createdUrls: string[] = [];
  const urlCache = new Map<string, string>();
  const revokeUrls = (): void => {
    for (const url of createdUrls) {
      URL.revokeObjectURL(url);
    }
    createdUrls.length = 0;
    urlCache.clear();
  };

  try {
    const doc = parseXml(docBytes, "word/document.xml");
    const rels = parseRelationships(files, "word/_rels/document.xml.rels", "word");
    const styles = parseStyles(files);
    const numbering = parseNumbering(files);

    const warnings: string[] = [];
    const seenWarnings = new Set<string>();
    const addWarning = (message: string): void => {
      if (!seenWarnings.has(message)) {
        seenWarnings.add(message);
        warnings.push(message);
      }
    };

    const elementHasVisibleContent = (el: Element): boolean => {
      if (findDescendants(el, "t").some((t) => (t.textContent ?? "").trim().length > 0)) {
        return true;
      }
      return findDescendants(el, "drawing").length > 0 || findDescendants(el, "pict").length > 0;
    };

    const partHasContent = (partBytes: Uint8Array, label: string): boolean => {
      try {
        const partDoc = parseXml(partBytes, label);
        return elementHasVisibleContent(partDoc.documentElement);
      } catch {
        return false;
      }
    };

    const footnotesHaveContent = (partBytes: Uint8Array): boolean => {
      try {
        const fnDoc = parseXml(partBytes, "word/footnotes.xml");
        for (const fn of findDescendants(fnDoc.documentElement, "footnote")) {
          const fnType = (getAttr(fn, "type") ?? "").trim().toLowerCase();
          const fnId = (getAttr(fn, "id") ?? "").trim();
          if (
            fnType === "separator" ||
            fnType === "continuationseparator" ||
            fnId === "-1" ||
            fnId === "0"
          ) {
            continue;
          }
          if (elementHasVisibleContent(fn)) return true;
        }
        return false;
      } catch {
        return false;
      }
    };

    const resolveImage = (rId: string, alt?: string): DocxImageBlock | null => {
      const rel = rels.get(rId);
      if (!rel || rel.external) return null;
      const mimeType = getStrictImageMime(rel.target);
      if (!mimeType) {
        const dot = rel.target.lastIndexOf(".");
        const lastSlash = rel.target.lastIndexOf("/");
        const ext =
          dot > lastSlash && dot < rel.target.length - 1
            ? rel.target.slice(dot + 1).toLowerCase()
            : "";
        if (ext === "svg" || ext === "emf" || ext === "wmf" || ext === "tiff" || ext === "tif") {
          addWarning(`Skipped unsupported media (.${ext}): preview supports raster images only.`);
        } else if (ext) {
          addWarning(`Skipped unsupported media (.${ext}).`);
        } else {
          addWarning("Skipped unsupported embedded media.");
        }
        return null;
      }
      const mediaBytes = files.get(rel.target);
      if (!mediaBytes) return null;

      let url = urlCache.get(rel.target);
      if (!url) {
        url = URL.createObjectURL(new Blob([new Uint8Array(mediaBytes)], { type: mimeType }));
        urlCache.set(rel.target, url);
        createdUrls.push(url);
      }
      return {
        kind: "image",
        url,
        mimeType,
        ...(alt ? { alt } : {}),
      };
    };

    const parseParagraph = (
      pEl: Element,
      emitImages?: (img: DocxImageBlock) => void,
    ): DocxParagraphBlock => {
      const pPr = firstChild(pEl, "pPr");
      const pStyleEl = pPr ? firstChild(pPr, "pStyle") : null;
      const styleId = pStyleEl ? getAttr(pStyleEl, "val") : null;
      const styleInfo = resolveStyleHeading(styleId, styles);

      let headingLevel = styleInfo.headingLevel;
      const directOutlineEl = pPr ? firstChild(pPr, "outlineLvl") : null;
      const directOutlineRaw = directOutlineEl ? getAttr(directOutlineEl, "val") : null;
      if (directOutlineRaw !== null) {
        const lvl = Number.parseInt(directOutlineRaw, 10);
        if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 8) {
          headingLevel = Math.min(6, lvl + 1) as 1 | 2 | 3 | 4 | 5 | 6;
        }
      }

      const directNumPr = pPr ? firstChild(pPr, "numPr") : null;
      const directNumIdEl = directNumPr ? firstChild(directNumPr, "numId") : null;
      const directIlvlEl = directNumPr ? firstChild(directNumPr, "ilvl") : null;
      const numId =
        (directNumIdEl ? getAttr(directNumIdEl, "val") : null) ?? styleInfo.numId;
      const ilvlRaw = directIlvlEl ? getAttr(directIlvlEl, "val") : null;
      const ilvlParsed = ilvlRaw !== null ? Number.parseInt(ilvlRaw, 10) : Number.NaN;
      const listLevel = Number.isInteger(ilvlParsed) && ilvlParsed >= 0
        ? ilvlParsed
        : (styleInfo.numLevel ?? 0);

      let listType: "bullet" | "ordered" | undefined;
      if (numId && numId !== "0") {
        const levelMap = numbering.get(numId);
        listType = levelMap?.get(listLevel) ?? levelMap?.get(0) ?? "bullet";
      }

      const runs: DocxRun[] = [];

      const extractTextBox = (txbx: Element, activeHref?: string): void => {
        const innerParagraphs = childElements(txbx, "p");
        if (innerParagraphs.length > 0) {
          for (const innerP of innerParagraphs) {
            if (runs.length > 0 && !runs[runs.length - 1].text.endsWith("\n")) {
              runs.push({ text: "\n" });
            }
            walkInline(innerP, activeHref);
          }
        } else {
          walkInline(txbx, activeHref);
        }
      };

      const collectRun = (rEl: Element, href?: string): void => {
        const directProps = parseRunStyleProps(firstChild(rEl, "rPr"));
        const bold = directProps.bold ?? styleInfo.runProps.bold;
        const italic = directProps.italic ?? styleInfo.runProps.italic;
        const underline = directProps.underline ?? styleInfo.runProps.underline;
        const strikethrough =
          directProps.strikethrough ?? styleInfo.runProps.strikethrough;
        const fontFamily = directProps.fontFamily ?? styleInfo.runProps.fontFamily;
        const code = fontFamily ? MONOSPACE_FONT_RE.test(fontFamily) : undefined;

        const collectDrawingAndPict = (container: Element): void => {
          for (const child of childElements(container)) {
            if (child.localName === "AlternateContent") {
              const choice = firstChild(child, "Choice");
              const fallback = firstChild(child, "Fallback");
              if (choice) collectDrawingAndPict(choice);
              else if (fallback) collectDrawingAndPict(fallback);
              continue;
            }
            if (child.localName === "drawing") {
              if (emitImages) {
                const docPr = findDescendants(child, "docPr")[0];
                const alt =
                  (docPr
                    ? (getAttr(docPr, "descr") ?? getAttr(docPr, "title") ?? getAttr(docPr, "name"))
                    : null)
                    ?.trim() || undefined;
                let resolvedDrawingImage = false;
                for (const blip of findDescendants(child, "blip")) {
                  const rId = getRelAttr(blip, "embed") ?? getRelAttr(blip, "link");
                  if (!rId) continue;
                  const img = resolveImage(rId, alt);
                  if (img) {
                    resolvedDrawingImage = true;
                    emitImages(img);
                  }
                }
                if (!resolvedDrawingImage) {
                  for (const svgBlip of findDescendants(child, "svgBlip")) {
                    const rId = getRelAttr(svgBlip, "embed") ?? getRelAttr(svgBlip, "link");
                    if (rId) resolveImage(rId, alt);
                  }
                }
              }
              for (const txbx of findDescendants(child, "txbxContent")) {
                extractTextBox(txbx, href);
              }
            } else if (child.localName === "pict") {
              if (emitImages) {
                for (const imgData of findDescendants(child, "imagedata")) {
                  const rId = getRelAttr(imgData, "id");
                  if (!rId) continue;
                  const alt = getAttr(imgData, "title")?.trim() || undefined;
                  const img = resolveImage(rId, alt);
                  if (img) emitImages(img);
                }
              }
              for (const txbx of findDescendants(child, "txbxContent")) {
                extractTextBox(txbx, href);
              }
            }
          }
        };
        collectDrawingAndPict(rEl);

        const text = extractRunText(rEl);
        if (!text) return;

        const run: DocxRun = { text };
        if (bold) run.bold = true;
        if (italic) run.italic = true;
        if (underline) run.underline = true;
        if (strikethrough) run.strikethrough = true;
        if (fontFamily) run.fontFamily = fontFamily;
        if (code) run.code = true;
        if (href) run.href = href;
        runs.push(run);
      };

      const walkInline = (container: Element, activeHref?: string): void => {
        for (const child of childElements(container)) {
          switch (child.localName) {
            case "r":
              collectRun(child, activeHref);
              break;
            case "hyperlink": {
              const rId = getRelAttr(child, "id");
              let href: string | undefined;
              if (rId) {
                const rel = rels.get(rId);
                const candidate = rel?.target.trim() ?? "";
                if (candidate && SAFE_URL.test(candidate)) {
                  href = candidate;
                }
              }
              walkInline(child, href ?? activeHref);
              break;
            }
            case "ins":
            case "smartTag":
            case "sdt":
            case "sdtContent":
            case "fldSimple":
              walkInline(child, activeHref);
              break;
            case "AlternateContent": {
              const choice = firstChild(child, "Choice");
              const fallback = firstChild(child, "Fallback");
              if (choice) walkInline(choice, activeHref);
              else if (fallback) walkInline(fallback, activeHref);
              break;
            }
            case "txbxContent":
              extractTextBox(child, activeHref);
              break;
            default:
              break;
          }
        }
      };

      walkInline(pEl);

      const paragraph: DocxParagraphBlock = {
        kind: "paragraph",
        runs,
      };
      if (headingLevel !== undefined) paragraph.headingLevel = headingLevel;
      if (styleInfo.isTitle) paragraph.isTitle = true;
      if (styleInfo.isSubtitle) paragraph.isSubtitle = true;
      if (listType) {
        paragraph.listType = listType;
        paragraph.listLevel = listLevel;
      }
      return paragraph;
    };

    const parseTable = (tblEl: Element): DocxTableBlock => {
      const rows: DocxTableCell[][] = [];
      for (const tr of childElements(tblEl, "tr")) {
        const rowCells: DocxTableCell[] = [];
        for (const tc of childElements(tr, "tc")) {
          const tcPr = firstChild(tc, "tcPr");
          const gridSpanEl = tcPr ? firstChild(tcPr, "gridSpan") : null;
          const spanRaw = gridSpanEl ? getAttr(gridSpanEl, "val") : null;
          const spanParsed = spanRaw !== null ? Number.parseInt(spanRaw, 10) : 1;
          const colSpan = Number.isInteger(spanParsed) && spanParsed > 1 ? spanParsed : 1;

          const paragraphs: DocxParagraphBlock[] = [];
          const cellImages: DocxImageBlock[] = [];
          const collectCellParagraphs = (container: Element): void => {
            for (const child of childElements(container)) {
              if (child.localName === "p") {
                const pImages: DocxImageBlock[] = [];
                const para = parseParagraph(child, (img) => pImages.push(img));
                if (para.runs.length > 0 || pImages.length === 0) {
                  paragraphs.push(para);
                }
                cellImages.push(...pImages);
              } else if (child.localName === "tbl") {
                addWarning("Skipped nested table inside a table cell.");
              } else if (child.localName === "sdt" || child.localName === "sdtContent") {
                collectCellParagraphs(child);
              }
            }
          };
          collectCellParagraphs(tc);
          rowCells.push({
            colSpan,
            paragraphs,
            ...(cellImages.length > 0 ? { images: cellImages } : {}),
          });
        }
        if (rowCells.length > 0) {
          rows.push(rowCells);
        }
      }
      return { kind: "table", rows };
    };

    const body = firstChild(doc.documentElement, "body");
    if (!body) {
      throw new Error("Invalid DOCX archive: missing document body");
    }

    const blocks: DocxBlock[] = [];
    const walkBody = (container: Element): void => {
      for (const child of childElements(container)) {
        if (child.localName === "p") {
          const images: DocxImageBlock[] = [];
          const para = parseParagraph(child, (img) => images.push(img));
          if (para.runs.length > 0 || images.length === 0) {
            blocks.push(para);
          }
          for (const img of images) {
            blocks.push(img);
          }
        } else if (child.localName === "tbl") {
          blocks.push(parseTable(child));
        } else if (child.localName === "sdt" || child.localName === "sdtContent") {
          walkBody(child);
        }
      }
    };

    walkBody(body);

    let hasHeader = false;
    let hasFooter = false;
    for (const [path, partBytes] of files) {
      if (/^word\/header\d*\.xml$/.test(path) && !hasHeader) {
        if (partHasContent(partBytes, path)) hasHeader = true;
      } else if (/^word\/footer\d*\.xml$/.test(path) && !hasFooter) {
        if (partHasContent(partBytes, path)) hasFooter = true;
      }
    }
    if (hasHeader) {
      addWarning("Document headers are not shown in preview.");
    }
    if (hasFooter) {
      addWarning("Document footers are not shown in preview.");
    }
    const footnotesBytes = files.get("word/footnotes.xml");
    if (footnotesBytes && footnotesHaveContent(footnotesBytes)) {
      addWarning("Document footnotes are not shown in preview.");
    }

    return { blocks, warnings, revokeUrls };
  } catch (err) {
    revokeUrls();
    throw err;
  }
}
