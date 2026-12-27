import { unzipSync } from "fflate";

export type PptxTextLine = {
  text: string;
  role: "title" | "subtitle" | "body";
  level: number;
};

export type PptxTable = {
  rows: string[][];
};

export type PptxImage = {
  url: string;
  mimeType: string;
  alt?: string;
};

export type PptxSlide = {
  index: number;
  title: string;
  lines: PptxTextLine[];
  tables: PptxTable[];
  images: PptxImage[];
  notes: string;
};

export type ParsedPptx = {
  aspectRatio: number;
  slides: PptxSlide[];
  warnings: string[];
  revokeUrls: () => void;
};

const MAX_ZIP_ENTRIES = 4000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_ASPECT_RATIO = 16 / 9;

const STRICT_IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

type RelEntry = {
  target: string;
  type: string;
  external: boolean;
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

function relsPathForPart(partPath: string): { baseDir: string; relsPath: string } {
  const slash = partPath.lastIndexOf("/");
  if (slash === -1) {
    return { baseDir: "", relsPath: `_rels/${partPath}.rels` };
  }
  const baseDir = partPath.slice(0, slash);
  const fileName = partPath.slice(slash + 1);
  return { baseDir, relsPath: `${baseDir}/_rels/${fileName}.rels` };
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

function parseRelationships(
  files: Map<string, Uint8Array>,
  relsPath: string,
  baseDir: string,
): Map<string, RelEntry> {
  const map = new Map<string, RelEntry>();
  const bytes = files.get(relsPath);
  if (!bytes) return map;

  const doc = parseXml(bytes, relsPath);
  for (const rel of findDescendants(doc.documentElement, "Relationship")) {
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

function getStrictImageMime(zipPath: string): string | null {
  const dot = zipPath.lastIndexOf(".");
  if (dot < 0 || dot === zipPath.length - 1) return null;
  const ext = zipPath.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(STRICT_IMAGE_MIME_BY_EXT, ext)
    ? STRICT_IMAGE_MIME_BY_EXT[ext]
    : null;
}

function extractDrawingParagraphText(pEl: Element): string {
  let text = "";
  for (const child of childElements(pEl)) {
    switch (child.localName) {
      case "r":
      case "fld": {
        const tEl = firstChild(child, "t");
        if (tEl) text += tEl.textContent ?? "";
        break;
      }
      case "br":
        text += "\n";
        break;
      default:
        break;
    }
  }
  return text;
}

function extractParagraphLines(
  txBody: Element,
  role: "title" | "subtitle" | "body",
): PptxTextLine[] {
  const lines: PptxTextLine[] = [];
  for (const pEl of childElements(txBody, "p")) {
    const pPr = firstChild(pEl, "pPr");
    const lvlRaw = pPr ? getAttr(pPr, "lvl") : null;
    const lvlParsed = lvlRaw !== null ? Number.parseInt(lvlRaw, 10) : 0;
    const level = Number.isInteger(lvlParsed) && lvlParsed >= 0 ? lvlParsed : 0;
    const text = extractDrawingParagraphText(pEl);
    if (text.trim().length === 0) continue;
    lines.push({ text, role, level });
  }
  return lines;
}

function shapePlaceholderType(spEl: Element): string {
  const nvSpPr = firstChild(spEl, "nvSpPr");
  const nvPr = nvSpPr ? firstChild(nvSpPr, "nvPr") : null;
  const ph = nvPr ? firstChild(nvPr, "ph") : null;
  return (ph ? getAttr(ph, "type") : null)?.trim().toLowerCase() ?? "";
}

function parseNotesSlide(
  files: Map<string, Uint8Array>,
  notesPath: string,
): string {
  const bytes = files.get(notesPath);
  if (!bytes) return "";
  const doc = parseXml(bytes, notesPath);
  const cSld = firstChild(doc.documentElement, "cSld");
  const spTree = cSld ? firstChild(cSld, "spTree") : null;
  if (!spTree) return "";

  const bodyLines: string[] = [];
  const fallbackLines: string[] = [];

  const collectShapes = (container: Element): void => {
    for (const child of childElements(container)) {
      if (child.localName === "grpSp") {
        collectShapes(child);
        continue;
      }
      if (child.localName !== "sp") continue;

      const phType = shapePlaceholderType(child);
      if (phType === "sldimg" || phType === "sldnum" || phType === "hdr" || phType === "ftr") {
        continue;
      }

      const txBody = firstChild(child, "txBody");
      if (!txBody) continue;
      for (const line of extractParagraphLines(txBody, "body")) {
        if (phType === "body") {
          bodyLines.push(line.text);
        } else {
          fallbackLines.push(line.text);
        }
      }
    }
  };

  collectShapes(spTree);
  const chosen = bodyLines.length > 0 ? bodyLines : fallbackLines;
  return chosen.join("\n").trim();
}

/**
 * Parse an OOXML `.pptx` presentation into ordered slides with aspect ratio,
 * text roles, tables, embedded raster images, and speaker notes.
 * Call `revokeUrls()` when unmounting.
 */
export function parsePptx(bytes: Uint8Array): ParsedPptx {
  const files = unzipArchive(bytes);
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
    let aspectRatio = DEFAULT_ASPECT_RATIO;
    const slidePaths: string[] = [];
    const presBytes = files.get("ppt/presentation.xml");
    const presRels = parseRelationships(
      files,
      "ppt/_rels/presentation.xml.rels",
      "ppt",
    );

    if (presBytes) {
      const presDoc = parseXml(presBytes, "ppt/presentation.xml");
      const sldSz = firstChild(presDoc.documentElement, "sldSz");
      if (sldSz) {
        const cxRaw = getAttr(sldSz, "cx");
        const cyRaw = getAttr(sldSz, "cy");
        const cx = cxRaw !== null ? Number(cxRaw) : Number.NaN;
        const cy = cyRaw !== null ? Number(cyRaw) : Number.NaN;
        if (Number.isFinite(cx) && Number.isFinite(cy) && cx > 0 && cy > 0) {
          aspectRatio = cx / cy;
        }
      }

      const sldIdLst = firstChild(presDoc.documentElement, "sldIdLst");
      if (sldIdLst) {
        for (const sldId of childElements(sldIdLst, "sldId")) {
          const rId = getRelAttr(sldId, "id");
          if (!rId) continue;
          const rel = presRels.get(rId);
          if (rel && !rel.external && files.has(rel.target)) {
            slidePaths.push(rel.target);
          }
        }
      }
    }

    if (slidePaths.length === 0) {
      const fallback = [...files.keys()]
        .filter((key) => /^ppt\/slides\/slide\d+\.xml$/i.test(key))
        .sort((a, b) => {
          const numA = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? "0", 10);
          const numB = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? "0", 10);
          return numA - numB;
        });
      slidePaths.push(...fallback);
    }

    if (slidePaths.length === 0) {
      throw new Error("Invalid PPTX archive: no slides found");
    }

    const warnings: string[] = [];
    const seenWarnings = new Set<string>();
    const addWarning = (message: string): void => {
      if (!seenWarnings.has(message)) {
        seenWarnings.add(message);
        warnings.push(message);
      }
    };

    const resolveSlideImage = (
      slideRels: Map<string, RelEntry>,
      rId: string,
      alt?: string,
    ): PptxImage | null => {
      const rel = slideRels.get(rId);
      if (!rel || rel.external) return null;
      const mimeType = getStrictImageMime(rel.target);
      if (!mimeType) {
        const dot = rel.target.lastIndexOf(".");
        const lastSlash = rel.target.lastIndexOf("/");
        const ext =
          dot > lastSlash && dot < rel.target.length - 1
            ? rel.target.slice(dot + 1).toLowerCase()
            : "";
        if (ext) {
          addWarning(`Skipped non-raster media (.${ext}).`);
        } else {
          addWarning("Skipped non-raster media.");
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
        url,
        mimeType,
        ...(alt ? { alt } : {}),
      };
    };

    const slides: PptxSlide[] = [];

    for (let slideIdx = 0; slideIdx < slidePaths.length; slideIdx += 1) {
      const slidePath = slidePaths[slideIdx];
      const slideBytes = files.get(slidePath);
      if (!slideBytes) continue;

      const slideDoc = parseXml(slideBytes, slidePath);
      const { baseDir, relsPath } = relsPathForPart(slidePath);
      const slideRels = parseRelationships(files, relsPath, baseDir);

      const lines: PptxTextLine[] = [];
      const tables: PptxTable[] = [];
      const images: PptxImage[] = [];
      const seenBlips = new Set<Element>();

      const cSld = firstChild(slideDoc.documentElement, "cSld");
      const spTree = cSld ? firstChild(cSld, "spTree") : null;

      const collectTable = (tblEl: Element): void => {
        const rows: string[][] = [];
        for (const tr of childElements(tblEl, "tr")) {
          const rowCells: string[] = [];
          for (const tc of childElements(tr, "tc")) {
            const txBody = firstChild(tc, "txBody");
            if (!txBody) {
              rowCells.push("");
              continue;
            }
            const cellParagraphs: string[] = [];
            for (const pEl of childElements(txBody, "p")) {
              cellParagraphs.push(extractDrawingParagraphText(pEl));
            }
            rowCells.push(cellParagraphs.join("\n").trim());
          }
          if (rowCells.length > 0) {
            rows.push(rowCells);
          }
        }
        if (rows.length > 0) {
          tables.push({ rows });
        }
      };

      const walkTree = (container: Element): void => {
        for (const child of childElements(container)) {
          switch (child.localName) {
            case "grpSp":
              walkTree(child);
              break;
            case "sp": {
              const phType = shapePlaceholderType(child);
              const role: PptxTextLine["role"] =
                phType === "title" || phType === "ctrtitle"
                  ? "title"
                  : phType === "subtitle"
                    ? "subtitle"
                    : "body";
              const txBody = firstChild(child, "txBody");
              if (txBody) {
                lines.push(...extractParagraphLines(txBody, role));
              }
              break;
            }
            case "pic": {
              const nvPicPr = firstChild(child, "nvPicPr");
              const cNvPr = nvPicPr ? firstChild(nvPicPr, "cNvPr") : null;
              const alt =
                (cNvPr
                  ? (getAttr(cNvPr, "descr") ?? getAttr(cNvPr, "title") ?? getAttr(cNvPr, "name"))
                  : null)
                  ?.trim() || undefined;
              let resolvedPicImage = false;
              for (const blip of findDescendants(child, "blip")) {
                seenBlips.add(blip);
                const rId = getRelAttr(blip, "embed") ?? getRelAttr(blip, "link");
                if (!rId) continue;
                const img = resolveSlideImage(slideRels, rId, alt);
                if (img) {
                  resolvedPicImage = true;
                  images.push(img);
                }
              }
              if (!resolvedPicImage) {
                for (const svgBlip of findDescendants(child, "svgBlip")) {
                  const rId = getRelAttr(svgBlip, "embed") ?? getRelAttr(svgBlip, "link");
                  if (rId) resolveSlideImage(slideRels, rId, alt);
                }
              }
              break;
            }
            case "graphicFrame": {
              for (const tbl of findDescendants(child, "tbl")) {
                collectTable(tbl);
              }
              if (
                findDescendants(child, "chart").some(
                  (el) =>
                    !el.namespaceURI ||
                    el.namespaceURI.toLowerCase().includes("chart") ||
                    el.tagName.startsWith("c:"),
                )
              ) {
                addWarning("Embedded charts are not supported in preview and were skipped.");
              }
              if (
                findDescendants(child, "relIds").some(
                  (el) =>
                    !el.namespaceURI ||
                    el.namespaceURI.toLowerCase().includes("diagram") ||
                    el.tagName.startsWith("dgm:"),
                )
              ) {
                addWarning("SmartArt diagrams are not supported in preview and were skipped.");
              }
              break;
            }
            default:
              break;
          }
        }
      };

      if (spTree) {
        walkTree(spTree);
        for (const blip of findDescendants(spTree, "blip")) {
          if (seenBlips.has(blip)) continue;
          const rId = getRelAttr(blip, "embed") ?? getRelAttr(blip, "link");
          if (!rId) continue;
          const img = resolveSlideImage(slideRels, rId);
          if (img) images.push(img);
        }
      }

      let notes = "";
      for (const rel of slideRels.values()) {
        if (rel.external) continue;
        if (
          rel.type.toLowerCase().endsWith("/notesslide") ||
          /notesslides\/notesslide\d+\.xml$/i.test(rel.target)
        ) {
          notes = parseNotesSlide(files, rel.target);
          if (notes) break;
        }
      }

      const title = lines
        .filter((line) => line.role === "title")
        .map((line) => line.text.trim())
        .filter(Boolean)
        .join(" ");

      slides.push({
        index: slideIdx,
        title,
        lines,
        tables,
        images,
        notes,
      });
    }

    return { aspectRatio, slides, warnings, revokeUrls };
  } catch (err) {
    revokeUrls();
    throw err;
  }
}
