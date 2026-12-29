/**
 * Pure client-side PDF merge & helper routines powered by MuPDF.js.
 * No DOM dependencies so this module runs identically in Browser and Node tests.
 */

/**
 * Parse a human 1-based page range string (e.g. "", "1-3, 5", "4-1", "3-", "-2")
 * against a document with `maxPages` pages. Returns 0-based page indices.
 *
 * @param {string} rawInput
 * @param {number} maxPages
 * @returns {{ ok: true, pages: number[] } | { ok: false, error: string }}
 */
export function parsePageRange(rawInput, maxPages) {
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    return { ok: false, error: "Document has no pages." };
  }

  const trimmed = (rawInput ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "all" || trimmed === "*") {
    const pages = [];
    for (let i = 0; i < maxPages; i++) pages.push(i);
    return { ok: true, pages };
  }

  const parts = trimmed.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, error: "Enter at least one page number." };
  }

  const pages = [];
  for (const part of parts) {
    const rangeMatch = /^(\d+)?\s*-\s*(\d+)?$/.exec(part);
    if (rangeMatch) {
      const [, startStr, endStr] = rangeMatch;
      if (!startStr && !endStr) {
        return { ok: false, error: `Invalid range "${part}".` };
      }
      const start = startStr ? Number.parseInt(startStr, 10) : 1;
      const end = endStr ? Number.parseInt(endStr, 10) : maxPages;
      if (start < 1 || end < 1) {
        return { ok: false, error: "Page numbers start at 1." };
      }
      if (start > maxPages || end > maxPages) {
        return {
          ok: false,
          error: `Page ${Math.max(start, end)} exceeds document length (${maxPages}).`,
        };
      }
      const step = start <= end ? 1 : -1;
      for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
        pages.push(p - 1);
      }
      continue;
    }

    if (/^\d+$/.test(part)) {
      const p = Number.parseInt(part, 10);
      if (p < 1) {
        return { ok: false, error: "Page numbers start at 1." };
      }
      if (p > maxPages) {
        return {
          ok: false,
          error: `Page ${p} exceeds document length (${maxPages}).`,
        };
      }
      pages.push(p - 1);
      continue;
    }

    return { ok: false, error: `Unrecognized page token "${part}".` };
  }

  return { ok: true, pages };
}

/**
 * Compress an array of 0-based page indices back into a clean 1-based range string
 * (e.g. [0, 1, 2, 4] -> "1-3, 5"). Returns "" if it matches all pages in order.
 *
 * @param {number[]} pageIndices
 * @param {number} totalPages
 * @returns {string}
 */
export function serializePageRange(pageIndices, totalPages) {
  if (
    pageIndices.length === totalPages &&
    pageIndices.every((idx, i) => idx === i)
  ) {
    return "";
  }
  if (pageIndices.length === 0) return "";

  const segments = [];
  let i = 0;
  while (i < pageIndices.length) {
    const start = pageIndices[i];
    let j = i;
    if (i + 1 < pageIndices.length && Math.abs(pageIndices[i + 1] - start) === 1) {
      const step = pageIndices[i + 1] - start;
      while (j + 1 < pageIndices.length && pageIndices[j + 1] - pageIndices[j] === step) {
        j++;
      }
    }
    const end = pageIndices[j];
    if (j === i) {
      segments.push(`${start + 1}`);
    } else if (Math.abs(end - start) === 1) {
      segments.push(`${start + 1}, ${end + 1}`);
    } else {
      segments.push(`${start + 1}-${end + 1}`);
    }
    i = j + 1;
  }
  return segments.join(", ");
}

/**
 * Human-readable summary of selected pages for a document card.
 *
 * @param {number[]} pageIndices
 * @param {number} totalPages
 * @returns {string}
 */
export function formatPageSummary(pageIndices, totalPages) {
  if (
    pageIndices.length === totalPages &&
    pageIndices.every((idx, i) => idx === i)
  ) {
    return totalPages === 1 ? "1 page" : `All ${totalPages} pages`;
  }
  const rangeText = serializePageRange(pageIndices, totalPages);
  const countLabel = pageIndices.length === 1 ? "1 page" : `${pageIndices.length} pages`;
  return `${countLabel} (${rangeText} of ${totalPages})`;
}

/**
 * Format byte count into KB / MB string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Group ordered items (`{ kind: 'page' | 'locked', groupId, sourceId, ... }`)
 * into consecutive document runs for the Files view.
 */
export function groupItemsIntoRuns(items) {
  const runs = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (item.kind === "locked") {
      runs.push({
        kind: "locked",
        groupId: item.groupId,
        sourceId: item.sourceId,
        startIndex: idx,
        endIndex: idx + 1,
        items: [item],
      });
      continue;
    }

    const prev = runs[runs.length - 1];
    if (prev && prev.kind === "group" && prev.groupId === item.groupId) {
      prev.endIndex = idx + 1;
      prev.items.push(item);
    } else {
      runs.push({
        kind: "group",
        groupId: item.groupId,
        sourceId: item.sourceId,
        startIndex: idx,
        endIndex: idx + 1,
        items: [item],
      });
    }
  }
  return runs;
}

/**
 * Render a PDF page thumbnail to PNG bytes using MuPDF.
 *
 * @param {any} mupdf
 * @param {any} pdfDoc
 * @param {number} pageIndex
 * @param {number} [targetWidth=220]
 * @returns {Uint8Array}
 */
export function renderThumbnailPng(mupdf, pdfDoc, pageIndex, targetWidth = 220) {
  const page = pdfDoc.loadPage(pageIndex);
  try {
    const bounds = page.getBounds();
    const width = Math.max(bounds[2] - bounds[0], 1);
    const height = Math.max(bounds[3] - bounds[1], 1);
    const maxDim = Math.max(width, height);
    const scale = targetWidth / maxDim;
    const pixmap = page.toPixmap(
      mupdf.Matrix.scale(scale, scale),
      mupdf.ColorSpace.DeviceRGB,
      false,
      true
    );
    try {
      // Copy out of WASM memory before destroying pixmap
      return new Uint8Array(pixmap.asPNG());
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}

/**
 * Strip a trailing `.pdf` extension for clean bookmark titles or default filenames.
 * @param {string} filename
 * @returns {string}
 */
export function stripPdfExtension(filename) {
  return (filename || "Document").replace(/\.pdf$/i, "").trim() || "Document";
}

/**
 * Recursively insert source outline nodes that map to included pages in the merged PDF.
 */
function insertMappedOutlines(iterator, nodes, pageMap) {
  let insertedCount = 0;
  for (const node of nodes) {
    const mappedPage =
      typeof node.page === "number" && pageMap.has(node.page)
        ? pageMap.get(node.page)
        : undefined;

    const matchingChildren = Array.isArray(node.down) ? node.down : [];
    if (mappedPage === undefined && matchingChildren.length === 0) {
      continue;
    }

    // Fall back to first child's mapped page if a parent heading had no direct page or skipped page
    let targetPage = mappedPage;
    if (targetPage === undefined) {
      targetPage = findFirstMappedPage(matchingChildren, pageMap);
    }
    if (targetPage === undefined) {
      continue;
    }

    iterator.insert({
      title: node.title || "Section",
      uri: `#page=${targetPage + 1}`,
      open: Boolean(node.open),
    });
    insertedCount++;

    if (matchingChildren.length > 0) {
      iterator.prev();
      iterator.down();
      insertMappedOutlines(iterator, matchingChildren, pageMap);
      iterator.up();
      iterator.next();
    }
  }
  return insertedCount;
}

function findFirstMappedPage(nodes, pageMap) {
  for (const node of nodes) {
    if (typeof node.page === "number" && pageMap.has(node.page)) {
      return pageMap.get(node.page);
    }
    if (Array.isArray(node.down)) {
      const childHit = findFirstMappedPage(node.down, pageMap);
      if (childHit !== undefined) return childHit;
    }
  }
  return undefined;
}

/**
 * Merge an ordered array of page descriptors into a single compressed PDF byte array.
 *
 * Uses a per-source `PDFGraftMap` (following Artifex's `mutool merge` / `pdf-merge.js` design)
 * so shared fonts, images, and color profiles within each source PDF are grafted only once,
 * while also preserving annotations, external links, remapped intra-document links,
 * lossless page rotations, and optional per-file bookmarks.
 *
 * @param {any} mupdf
 * @param {Array<{ sourceId: string, groupId: string, pdfDoc: any, name: string, pageIndex: number, rotation?: number }>} plan
 * @param {{
 *   addBookmarks?: boolean,
 *   onProgress?: (completed: number, total: number) => Promise<void> | void
 * }} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function mergePdfPlan(mupdf, plan, options = {}) {
  if (!Array.isArray(plan) || plan.length === 0) {
    throw new Error("Add at least one PDF page to merge.");
  }

  const { addBookmarks = true, onProgress } = options;
  const dstDoc = new mupdf.PDFDocument();
  const graftMaps = new Map();

  // Precompute (sourceId -> Map<srcPageIndex, firstDstPageIndex>) and per-group maps
  // so intra-document links and outlines resolve to the right merged destination page.
  const groupPageMaps = new Map();
  const sourcePageMaps = new Map();
  for (let dstIdx = 0; dstIdx < plan.length; dstIdx++) {
    const step = plan[dstIdx];
    if (!groupPageMaps.has(step.groupId)) {
      groupPageMaps.set(step.groupId, new Map());
    }
    const gMap = groupPageMaps.get(step.groupId);
    if (!gMap.has(step.pageIndex)) gMap.set(step.pageIndex, dstIdx);

    if (!sourcePageMaps.has(step.sourceId)) {
      sourcePageMaps.set(step.sourceId, new Map());
    }
    const sMap = sourcePageMaps.get(step.sourceId);
    if (!sMap.has(step.pageIndex)) sMap.set(step.pageIndex, dstIdx);
  }

  try {
    // Pass 1: Graft all pages and non-Link visual annotations so the full page tree exists
    for (let dstIdx = 0; dstIdx < plan.length; dstIdx++) {
      const step = plan[dstIdx];
      const { sourceId, pdfDoc: srcDoc, pageIndex } = step;

      let graftMap = graftMaps.get(sourceId);
      if (!graftMap) {
        graftMap = dstDoc.newGraftMap();
        graftMaps.set(sourceId, graftMap);
      }

      // 1. Graft page contents, boxes, resources, and inherited properties
      graftMap.graftPage(-1, srcDoc, pageIndex);

      const srcPageObj = srcDoc.findPage(pageIndex);
      const dstPageObj = dstDoc.findPage(dstIdx);

      // 2. Preserve non-Link visual annotations (highlights, ink, stamps, widgets, notes)
      const annotsObj = srcPageObj.get("Annots");
      if (!annotsObj.isNull() && annotsObj.isArray()) {
        const newAnnots = dstDoc.newArray();
        const annotCount = annotsObj.length;
        for (let i = 0; i < annotCount; i++) {
          const annot = annotsObj.get(i).resolve();
          if (!annot.isDictionary()) continue;
          const subtype = annot.get("Subtype");
          if (!subtype.isNull() && subtype.isName() && subtype.asName() === "Link") {
            continue;
          }
          const cloned = dstDoc.newDictionary();
          annot.forEach((val, key) => {
            if (key === "P" || key === "Popup" || key === "Parent") return;
            cloned.put(key, graftMap.graftObject(val));
          });
          cloned.put("P", dstPageObj);
          newAnnots.push(dstDoc.addObject(cloned));
        }
        if (newAnnots.length > 0) {
          dstPageObj.put("Annots", newAnnots);
        }
      }

      if (onProgress) {
        await onProgress(dstIdx + 1, plan.length);
      }
    }

    // Pass 2: Remap links (now that all target pages exist in dstDoc) and apply rotations
    for (let dstIdx = 0; dstIdx < plan.length; dstIdx++) {
      const step = plan[dstIdx];
      const { sourceId, groupId, pdfDoc: srcDoc, pageIndex, rotation = 0 } = step;
      const dstPageObj = dstDoc.findPage(dstIdx);

      const srcLoadedPage = srcDoc.loadPage(pageIndex);
      const dstLoadedPage = dstDoc.loadPage(dstIdx);
      try {
        const links = srcLoadedPage.getLinks();
        let addedLinks = false;
        const gMap = groupPageMaps.get(groupId);
        const sMap = sourcePageMaps.get(sourceId);
        for (const link of links) {
          const bounds = link.getBounds();
          if (link.isExternal()) {
            const uri = link.getURI();
            if (uri) {
              dstLoadedPage.createLink(bounds, uri);
              addedLinks = true;
            }
          } else {
            let targetSrcPage = -1;
            try {
              targetSrcPage = srcDoc.resolveLink(link);
            } catch {
              targetSrcPage = -1;
            }
            if (targetSrcPage >= 0) {
              const mappedDst = gMap?.has(targetSrcPage)
                ? gMap.get(targetSrcPage)
                : sMap?.get(targetSrcPage);
              if (mappedDst !== undefined) {
                dstLoadedPage.createLink(bounds, `#page=${mappedDst + 1}`);
                addedLinks = true;
              }
            }
          }
        }
        if (addedLinks) {
          dstLoadedPage.update();
        }
      } finally {
        srcLoadedPage.destroy();
        dstLoadedPage.destroy();
      }

      // Apply lossless user rotation delta (0 / 90 / 180 / 270)
      const normDelta = ((rotation % 360) + 360) % 360;
      if (normDelta !== 0) {
        const existingRot = dstPageObj.getInheritable("Rotate");
        const baseDeg =
          !existingRot.isNull() && existingRot.isNumber()
            ? existingRot.asNumber()
            : 0;
        const nextDeg = (((baseDeg + normDelta) % 360) + 360) % 360;
        dstPageObj.put("Rotate", nextDeg);
      }
    }

    // 5. Build PDF bookmarks (Outlines) for merged runs if requested
    if (addBookmarks) {
      const runs = [];
      for (let dstIdx = 0; dstIdx < plan.length; dstIdx++) {
        const step = plan[dstIdx];
        const prev = runs[runs.length - 1];
        if (prev && prev.groupId === step.groupId) {
          prev.pageMap.set(step.pageIndex, dstIdx);
        } else {
          const pageMap = new Map([[step.pageIndex, dstIdx]]);
          runs.push({
            groupId: step.groupId,
            name: step.name,
            pdfDoc: step.pdfDoc,
            firstDstPage: dstIdx,
            pageMap,
          });
        }
      }

      const outlineIt = dstDoc.outlineIterator();
      try {
        for (const run of runs) {
          const title = stripPdfExtension(run.name);
          outlineIt.insert({
            title,
            uri: `#page=${run.firstDstPage + 1}`,
            open: runs.length <= 5,
          });

          let srcOutline = null;
          try {
            srcOutline = run.pdfDoc.loadOutline();
          } catch {
            srcOutline = null;
          }
          if (Array.isArray(srcOutline) && srcOutline.length > 0) {
            outlineIt.prev();
            outlineIt.down();
            insertMappedOutlines(outlineIt, srcOutline, run.pageMap);
            outlineIt.up();
            outlineIt.next();
          }
        }
      } finally {
        outlineIt.destroy();
      }
    }

    const buffer = dstDoc.saveToBuffer("garbage=compact,compress");
    try {
      return new Uint8Array(buffer.asUint8Array());
    } finally {
      buffer.destroy();
    }
  } finally {
    for (const map of graftMaps.values()) {
      map.destroy();
    }
    dstDoc.destroy();
  }
}
