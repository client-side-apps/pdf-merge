import {
  formatBytes,
  formatPageSummary,
  groupItemsIntoRuns,
  mergePdfPlan,
  parsePageRange,
  renderThumbnailPng,
  serializePageRange,
  stripPdfExtension,
} from "./merger.js";

// Begin loading MuPDF WASM immediately without blocking initial UI interaction
let mupdfModule = null;
let mupdfLoadError = null;
const mupdfPromise = import("./node_modules/mupdf/dist/mupdf.js")
  .then((mod) => {
    mupdfModule = mod;
    return mod;
  })
  .catch((err) => {
    mupdfLoadError = err;
    showAlert(`Failed to load PDF engine: ${err?.message || err}`, "error");
    throw err;
  });

/**
 * State model:
 * - sources: Map<sourceId, {
 *     id: string,
 *     name: string,
 *     size: number,
 *     bytes: ArrayBuffer,
 *     pdfDoc: any,
 *     pageCount: number,
 *     locked: boolean,
 *     thumbnails: Map<number, string> // pageIndex -> blob URL
 *   }>
 * - items: Array<
 *     | { kind: 'page', id: string, groupId: string, sourceId: string, pageIndex: number, rotation: number }
 *     | { kind: 'locked', id: string, groupId: string, sourceId: string }
 *   >
 */
const state = {
  sources: new Map(),
  items: [],
  viewMode: "files", // "files" | "pages"
  merging: false,
  customFilenameEdited: false,
  lastMergedUrl: null,
};

let idCounter = 0;
function nextId(prefix) {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

// DOM references
const dropbody = document.getElementById("dropbox");
const dropzoneEl = document.getElementById("dropzone");
const fileInput = document.getElementById("input");
const alertBanner = document.getElementById("alert-banner");
const alertText = document.getElementById("alert-text");
const alertClose = document.getElementById("alert-close");
const workspaceEl = document.getElementById("workspace");
const summaryEl = document.getElementById("summary-text");
const tabFilesBtn = document.getElementById("tab-files");
const tabPagesBtn = document.getElementById("tab-pages");
const fileListEl = document.getElementById("file-list");
const pageGridEl = document.getElementById("page-grid");
const filenameInput = document.getElementById("output-filename");
const bookmarksCheckbox = document.getElementById("add-bookmarks");
const mergeBtn = document.getElementById("merge-btn");
const clearBtn = document.getElementById("clear-btn");
const resultBar = document.getElementById("result-bar");
const resultSummary = document.getElementById("result-summary");
const downloadAgainLink = document.getElementById("download-again");
const previewLink = document.getElementById("preview-merged");

function yieldToMain() {
  if (globalThis.scheduler && typeof globalThis.scheduler.yield === "function") {
    return globalThis.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function showAlert(message, kind = "error") {
  alertBanner.className = `alert-banner ${kind === "info" ? "alert-info" : "alert-error"}`;
  alertText.textContent = message;
  alertBanner.hidden = false;
}

function hideAlert() {
  alertBanner.hidden = true;
}

alertClose.addEventListener("click", hideAlert);

function invalidateMergedOutput() {
  if (state.lastMergedUrl) {
    URL.revokeObjectURL(state.lastMergedUrl);
    state.lastMergedUrl = null;
  }
  resultBar.hidden = true;
}

function garbageCollectUnusedSources() {
  const activeSourceIds = new Set(state.items.map((item) => item.sourceId));
  for (const [sourceId, src] of state.sources.entries()) {
    if (!activeSourceIds.has(sourceId)) {
      for (const url of src.thumbnails.values()) {
        URL.revokeObjectURL(url);
      }
      src.thumbnails.clear();
      if (src.pdfDoc) {
        try {
          src.pdfDoc.destroy();
        } catch {
          // ignore
        }
      }
      state.sources.delete(sourceId);
    }
  }
}

function updateDefaultFilename() {
  if (state.customFilenameEdited) return;
  const firstItem = state.items[0];
  if (!firstItem) {
    filenameInput.value = "merged.pdf";
    return;
  }
  const firstSource = state.sources.get(firstItem.sourceId);
  const base = firstSource ? stripPdfExtension(firstSource.name) : "merged";
  filenameInput.value = `${base}-merged.pdf`;
}

filenameInput.addEventListener("input", () => {
  state.customFilenameEdited = filenameInput.value.trim().length > 0;
});

function isLikelyPdfFile(file) {
  if (!file) return false;
  if (file.type === "application/pdf") return true;
  return /\.pdf$/i.test(file.name || "");
}

async function ensureThumbnailUrl(source, pageIndex) {
  if (source.thumbnails.has(pageIndex)) {
    return source.thumbnails.get(pageIndex);
  }
  const mupdf = mupdfModule || (await mupdfPromise);
  const pngBytes = renderThumbnailPng(mupdf, source.pdfDoc, pageIndex, 240);
  const blob = new Blob([pngBytes], { type: "image/png" });
  const url = URL.createObjectURL(blob);
  source.thumbnails.set(pageIndex, url);
  return url;
}

// Lazy thumbnail loader for page grid & file cards
const thumbQueue = [];
let thumbWorkerRunning = false;

const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const img = entry.target;
      thumbObserver.unobserve(img);
      thumbQueue.push(img);
    }
    processThumbQueue();
  },
  { rootMargin: "200px" }
);

async function processThumbQueue() {
  if (thumbWorkerRunning) return;
  thumbWorkerRunning = true;
  try {
    while (thumbQueue.length > 0) {
      const img = thumbQueue.shift();
      if (!img || !img.isConnected) continue;
      const sourceId = img.dataset.sourceId;
      const pageIndex = Number.parseInt(img.dataset.pageIndex, 10);
      const source = state.sources.get(sourceId);
      if (!source || source.locked || Number.isNaN(pageIndex)) continue;
      try {
        const url = await ensureThumbnailUrl(source, pageIndex);
        if (img.isConnected) {
          img.src = url;
          img.hidden = false;
          const placeholder = img.parentElement?.querySelector(".thumb-placeholder");
          if (placeholder) placeholder.remove();
        }
      } catch (err) {
        console.warn("Thumbnail render failed:", err);
      }
      await yieldToMain();
    }
  } finally {
    thumbWorkerRunning = false;
  }
}

function observeThumbnailImg(img, sourceId, pageIndex) {
  const source = state.sources.get(sourceId);
  if (source && source.thumbnails.has(pageIndex)) {
    img.src = source.thumbnails.get(pageIndex);
    img.hidden = false;
    return true;
  }
  img.dataset.sourceId = sourceId;
  img.dataset.pageIndex = String(pageIndex);
  img.hidden = true;
  thumbObserver.observe(img);
  return false;
}

/**
 * Load one or more File objects into the workspace.
 * @param {FileList | File[]} fileList
 */
async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  hideAlert();

  if (!mupdfModule && !mupdfLoadError) {
    showAlert("Loading PDF engine…", "info");
  }

  let mupdf;
  try {
    mupdf = mupdfModule || (await mupdfPromise);
  } catch {
    return;
  }
  hideAlert();

  const skipped = [];
  for (const file of files) {
    if (!isLikelyPdfFile(file)) {
      skipped.push(`${file.name || "Unnamed file"} (not a PDF)`);
      continue;
    }

    try {
      const bytes = await file.arrayBuffer();
      const pdfDoc = new mupdf.PDFDocument(bytes);
      const sourceId = nextId("src");
      const groupId = nextId("grp");

      if (pdfDoc.needsPassword()) {
        state.sources.set(sourceId, {
          id: sourceId,
          name: file.name || "Document.pdf",
          size: file.size || bytes.byteLength,
          bytes,
          pdfDoc,
          pageCount: 0,
          locked: true,
          thumbnails: new Map(),
        });
        state.items.push({
          kind: "locked",
          id: nextId("lock"),
          groupId,
          sourceId,
        });
      } else {
        const pageCount = pdfDoc.countPages();
        if (pageCount < 1) {
          pdfDoc.destroy();
          skipped.push(`${file.name} (0 pages)`);
          continue;
        }
        state.sources.set(sourceId, {
          id: sourceId,
          name: file.name || "Document.pdf",
          size: file.size || bytes.byteLength,
          bytes,
          pdfDoc,
          pageCount,
          locked: false,
          thumbnails: new Map(),
        });
        for (let p = 0; p < pageCount; p++) {
          state.items.push({
            kind: "page",
            id: nextId("pg"),
            groupId,
            sourceId,
            pageIndex: p,
            rotation: 0,
          });
        }
      }
    } catch (err) {
      console.error("Failed to open PDF:", file.name, err);
      skipped.push(`${file.name} (invalid or corrupted PDF)`);
    }
  }

  if (skipped.length > 0) {
    showAlert(`Could not load: ${skipped.join(", ")}.`, "error");
  }

  invalidateMergedOutput();
  updateDefaultFilename();
  render();
}

function unlockSource(sourceId, groupId, password) {
  const source = state.sources.get(sourceId);
  if (!source || !source.locked) return false;

  const authResult = source.pdfDoc.authenticatePassword(password || "");
  if (!authResult) {
    return false;
  }

  const pageCount = source.pdfDoc.countPages();
  source.locked = false;
  source.pageCount = pageCount;

  const lockIdx = state.items.findIndex(
    (it) => it.kind === "locked" && it.groupId === groupId
  );
  if (lockIdx !== -1) {
    const newPages = [];
    for (let p = 0; p < pageCount; p++) {
      newPages.push({
        kind: "page",
        id: nextId("pg"),
        groupId,
        sourceId,
        pageIndex: p,
        rotation: 0,
      });
    }
    state.items.splice(lockIdx, 1, ...newPages);
  }

  invalidateMergedOutput();
  render();
  return true;
}

function moveRun(runs, fromRunIdx, toRunIdx) {
  if (
    fromRunIdx === toRunIdx ||
    fromRunIdx < 0 ||
    toRunIdx < 0 ||
    fromRunIdx >= runs.length ||
    toRunIdx >= runs.length
  ) {
    return;
  }
  const reorderedRuns = runs.slice();
  const [moved] = reorderedRuns.splice(fromRunIdx, 1);
  reorderedRuns.splice(toRunIdx, 0, moved);
  state.items = reorderedRuns.flatMap((r) => r.items);
  invalidateMergedOutput();
  updateDefaultFilename();
  render();
}

function removeRun(run) {
  state.items.splice(run.startIndex, run.endIndex - run.startIndex);
  garbageCollectUnusedSources();
  if (state.items.length === 0) {
    state.customFilenameEdited = false;
  }
  invalidateMergedOutput();
  updateDefaultFilename();
  render();
}

function rotateRun(run, delta = 90) {
  for (const item of run.items) {
    if (item.kind === "page") {
      item.rotation = (item.rotation + delta) % 360;
    }
  }
  invalidateMergedOutput();
  render();
}

function applyRunPageRange(run, rangeText) {
  const source = state.sources.get(run.sourceId);
  if (!source || source.locked) return { ok: false, error: "Document is locked." };
  const parsed = parsePageRange(rangeText, source.pageCount);
  if (!parsed.ok) return parsed;

  // Preserve existing rotation if the same pageIndex already had a rotation in this run
  const rotByPage = new Map();
  for (const item of run.items) {
    if (item.kind === "page" && !rotByPage.has(item.pageIndex)) {
      rotByPage.set(item.pageIndex, item.rotation);
    }
  }

  const replacement = parsed.pages.map((pageIndex) => ({
    kind: "page",
    id: nextId("pg"),
    groupId: run.groupId,
    sourceId: run.sourceId,
    pageIndex,
    rotation: rotByPage.get(pageIndex) || 0,
  }));

  state.items.splice(run.startIndex, run.endIndex - run.startIndex, ...replacement);
  invalidateMergedOutput();
  render();
  return { ok: true };
}

function moveSingleItem(fromIdx, toIdx) {
  if (
    fromIdx === toIdx ||
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= state.items.length ||
    toIdx >= state.items.length
  ) {
    return;
  }
  const [moved] = state.items.splice(fromIdx, 1);
  state.items.splice(toIdx, 0, moved);
  invalidateMergedOutput();
  updateDefaultFilename();
  render();
}

function removeSingleItem(idx) {
  state.items.splice(idx, 1);
  garbageCollectUnusedSources();
  if (state.items.length === 0) {
    state.customFilenameEdited = false;
  }
  invalidateMergedOutput();
  updateDefaultFilename();
  render();
}

function rotateSingleItem(idx, delta = 90) {
  const item = state.items[idx];
  if (!item || item.kind !== "page") return;
  item.rotation = (item.rotation + delta) % 360;
  invalidateMergedOutput();
  render();
}

function clearAll() {
  state.items = [];
  garbageCollectUnusedSources();
  state.customFilenameEdited = false;
  invalidateMergedOutput();
  hideAlert();
  updateDefaultFilename();
  render();
}

function setViewMode(mode) {
  state.viewMode = mode;
  document.documentElement.classList.toggle("wide-mode", mode === "pages" && state.items.length > 0);
  tabFilesBtn.setAttribute("aria-selected", String(mode === "files"));
  tabPagesBtn.setAttribute("aria-selected", String(mode === "pages"));
  render();
}

tabFilesBtn.addEventListener("click", () => setViewMode("files"));
tabPagesBtn.addEventListener("click", () => setViewMode("pages"));
clearBtn.addEventListener("click", clearAll);

// Drag state tracking
let dragRunIndex = null;
let dragPageIndex = null;

function renderFilesList(runs) {
  fileListEl.innerHTML = "";

  runs.forEach((run, runIdx) => {
    const source = state.sources.get(run.sourceId);
    if (!source) return;

    const li = document.createElement("li");
    li.className = "file-card";
    li.draggable = true;

    li.addEventListener("dragstart", (e) => {
      // Avoid hijacking text selection inside inputs
      if (e.target instanceof HTMLInputElement) {
        e.preventDefault();
        return;
      }
      dragRunIndex = runIdx;
      li.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(runIdx));
    });

    li.addEventListener("dragend", () => {
      dragRunIndex = null;
      li.classList.remove("dragging");
      for (const card of fileListEl.children) {
        card.classList.remove("drag-over-top", "drag-over-bottom");
      }
    });

    li.addEventListener("dragover", (e) => {
      if (dragRunIndex === null || dragRunIndex === runIdx) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      const rect = li.getBoundingClientRect();
      const isTop = e.clientY < rect.top + rect.height / 2;
      li.classList.toggle("drag-over-top", isTop);
      li.classList.toggle("drag-over-bottom", !isTop);
    });

    li.addEventListener("dragleave", () => {
      li.classList.remove("drag-over-top", "drag-over-bottom");
    });

    li.addEventListener("drop", (e) => {
      if (dragRunIndex === null) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = li.getBoundingClientRect();
      const insertAfter = e.clientY >= rect.top + rect.height / 2;
      let targetIdx = runIdx + (insertAfter ? 1 : 0);
      if (dragRunIndex < targetIdx) targetIdx -= 1;
      const from = dragRunIndex;
      dragRunIndex = null;
      moveRun(runs, from, targetIdx);
    });

    // 1. Drag handle
    const handle = document.createElement("span");
    handle.className = "drag-handle";
    handle.title = "Drag to reorder";
    handle.setAttribute("aria-hidden", "true");
    handle.textContent = "⋮⋮";
    li.appendChild(handle);

    // 2. Cover thumbnail
    const thumbBox = document.createElement("div");
    thumbBox.className = "thumb-box";
    if (run.kind === "locked") {
      const lockLabel = document.createElement("span");
      lockLabel.className = "thumb-placeholder";
      lockLabel.textContent = "🔒 Locked";
      thumbBox.appendChild(lockLabel);
    } else {
      const firstPageItem = run.items[0];
      const img = document.createElement("img");
      img.alt = `${source.name} page ${firstPageItem.pageIndex + 1} preview`;
      if (firstPageItem.rotation) {
        img.style.transform = `rotate(${firstPageItem.rotation}deg)`;
      }
      const cached = observeThumbnailImg(img, source.id, firstPageItem.pageIndex);
      thumbBox.appendChild(img);
      if (!cached) {
        const ph = document.createElement("span");
        ph.className = "thumb-placeholder";
        ph.textContent = "PDF";
        thumbBox.appendChild(ph);
      }
    }
    li.appendChild(thumbBox);

    // 3. Info & inline range / password controls
    const info = document.createElement("div");
    info.className = "file-info";

    const titleRow = document.createElement("div");
    titleRow.className = "file-title-row";

    const badge = document.createElement("span");
    badge.className = "file-index-badge";
    badge.textContent = String(runIdx + 1);
    titleRow.appendChild(badge);

    const nameEl = document.createElement("span");
    nameEl.className = "file-name";
    nameEl.title = source.name;
    nameEl.textContent = source.name;
    titleRow.appendChild(nameEl);
    info.appendChild(titleRow);

    const meta = document.createElement("div");
    meta.className = "file-meta";

    if (run.kind === "locked") {
      meta.textContent = `Password protected · ${formatBytes(source.size)}`;
      info.appendChild(meta);

      const unlockForm = document.createElement("form");
      unlockForm.className = "unlock-row";
      const pwInput = document.createElement("input");
      pwInput.type = "password";
      pwInput.className = "password-input";
      pwInput.placeholder = "Enter PDF password";
      pwInput.setAttribute("aria-label", `Password for ${source.name}`);

      const unlockBtn = document.createElement("button");
      unlockBtn.type = "submit";
      unlockBtn.className = "secondary-btn";
      unlockBtn.style.padding = "0.24em 0.65em";
      unlockBtn.style.fontSize = "0.8em";
      unlockBtn.textContent = "Unlock";

      const errSpan = document.createElement("span");
      errSpan.className = "range-error";
      errSpan.hidden = true;

      unlockForm.addEventListener("submit", (e) => {
        e.preventDefault();
        const ok = unlockSource(source.id, run.groupId, pwInput.value);
        if (!ok) {
          errSpan.textContent = "Incorrect password.";
          errSpan.hidden = false;
          pwInput.select();
        }
      });

      unlockForm.append(pwInput, unlockBtn, errSpan);
      info.appendChild(unlockForm);
    } else {
      const pageIndices = run.items.map((it) => it.pageIndex);
      meta.textContent = `${formatPageSummary(pageIndices, source.pageCount)} · ${formatBytes(source.size)}`;

      const uniformRot = run.items.every((it) => it.rotation === run.items[0].rotation)
        ? run.items[0].rotation
        : null;
      if (uniformRot) {
        const rotBadge = document.createElement("span");
        rotBadge.className = "badge-rot";
        rotBadge.textContent = `${uniformRot}°`;
        meta.appendChild(rotBadge);
      }
      info.appendChild(meta);

      if (source.pageCount > 1) {
        const rangeRow = document.createElement("div");
        rangeRow.className = "range-row";
        const rangeId = `range-${run.groupId}-${runIdx}`;
        const label = document.createElement("label");
        label.htmlFor = rangeId;
        label.textContent = "Pages:";

        const rangeInput = document.createElement("input");
        rangeInput.type = "text";
        rangeInput.id = rangeId;
        rangeInput.className = "range-input";
        rangeInput.placeholder = `All (1-${source.pageCount})`;
        rangeInput.value = serializePageRange(pageIndices, source.pageCount);

        const rangeErr = document.createElement("span");
        rangeErr.className = "range-error";
        rangeErr.hidden = true;

        const commitRange = () => {
          const res = applyRunPageRange(run, rangeInput.value);
          if (!res.ok) {
            rangeInput.classList.add("invalid");
            rangeErr.textContent = res.error;
            rangeErr.hidden = false;
          }
        };

        rangeInput.addEventListener("change", commitRange);
        rangeInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commitRange();
          }
        });

        rangeRow.append(label, rangeInput, rangeErr);
        info.appendChild(rangeRow);
      }
    }

    li.appendChild(info);

    // 4. Action buttons (Move Up, Move Down, Rotate, Remove)
    const actions = document.createElement("div");
    actions.className = "card-actions";

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "icon-btn";
    upBtn.title = "Move up";
    upBtn.setAttribute("aria-label", `Move ${source.name} up`);
    upBtn.disabled = runIdx === 0;
    upBtn.textContent = "↑";
    upBtn.addEventListener("click", () => moveRun(runs, runIdx, runIdx - 1));

    const downBtn = document.createElement("button");
    downBtn.type = "button";
    downBtn.className = "icon-btn";
    downBtn.title = "Move down";
    downBtn.setAttribute("aria-label", `Move ${source.name} down`);
    downBtn.disabled = runIdx === runs.length - 1;
    downBtn.textContent = "↓";
    downBtn.addEventListener("click", () => moveRun(runs, runIdx, runIdx + 1));

    actions.append(upBtn, downBtn);

    if (run.kind === "group") {
      const rotBtn = document.createElement("button");
      rotBtn.type = "button";
      rotBtn.className = "icon-btn";
      rotBtn.title = "Rotate 90° clockwise";
      rotBtn.setAttribute("aria-label", `Rotate ${source.name} 90 degrees`);
      rotBtn.textContent = "↻";
      rotBtn.addEventListener("click", () => rotateRun(run, 90));
      actions.appendChild(rotBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "icon-btn danger";
    delBtn.title = "Remove";
    delBtn.setAttribute("aria-label", `Remove ${source.name}`);
    delBtn.textContent = "✕";
    delBtn.addEventListener("click", () => removeRun(run));
    actions.appendChild(delBtn);

    li.appendChild(actions);
    fileListEl.appendChild(li);
  });
}

function renderPagesGrid() {
  pageGridEl.innerHTML = "";

  let outputPageNum = 0;
  state.items.forEach((item, idx) => {
    const source = state.sources.get(item.sourceId);
    if (!source) return;

    const li = document.createElement("li");
    li.className = "page-tile";
    li.draggable = true;

    li.addEventListener("dragstart", (e) => {
      dragPageIndex = idx;
      li.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(idx));
    });

    li.addEventListener("dragend", () => {
      dragPageIndex = null;
      li.classList.remove("dragging");
      for (const tile of pageGridEl.children) {
        tile.classList.remove("drag-over-left", "drag-over-right");
      }
    });

    li.addEventListener("dragover", (e) => {
      if (dragPageIndex === null || dragPageIndex === idx) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      const rect = li.getBoundingClientRect();
      const isLeft = e.clientX < rect.left + rect.width / 2;
      li.classList.toggle("drag-over-left", isLeft);
      li.classList.toggle("drag-over-right", !isLeft);
    });

    li.addEventListener("dragleave", () => {
      li.classList.remove("drag-over-left", "drag-over-right");
    });

    li.addEventListener("drop", (e) => {
      if (dragPageIndex === null) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = li.getBoundingClientRect();
      const insertAfter = e.clientX >= rect.left + rect.width / 2;
      let targetIdx = idx + (insertAfter ? 1 : 0);
      if (dragPageIndex < targetIdx) targetIdx -= 1;
      const from = dragPageIndex;
      dragPageIndex = null;
      moveSingleItem(from, targetIdx);
    });

    const thumbWrap = document.createElement("div");
    thumbWrap.className = "page-thumb-wrap";

    if (item.kind === "locked") {
      const ph = document.createElement("span");
      ph.className = "thumb-placeholder";
      ph.textContent = "🔒 Unlock in Files view";
      thumbWrap.appendChild(ph);
    } else {
      outputPageNum += 1;
      const pill = document.createElement("span");
      pill.className = "page-order-pill";
      pill.textContent = String(outputPageNum);

      const img = document.createElement("img");
      img.alt = `${source.name} page ${item.pageIndex + 1}`;
      if (item.rotation) {
        img.style.transform = `rotate(${item.rotation}deg)`;
      }
      const cached = observeThumbnailImg(img, source.id, item.pageIndex);
      thumbWrap.appendChild(img);
      if (!cached) {
        const ph = document.createElement("span");
        ph.className = "thumb-placeholder";
        ph.textContent = `p. ${item.pageIndex + 1}`;
        thumbWrap.appendChild(ph);
      }
      thumbWrap.appendChild(pill);
    }
    li.appendChild(thumbWrap);

    const caption = document.createElement("div");
    caption.className = "page-caption";
    const rotSuffix = item.kind === "page" && item.rotation ? ` (${item.rotation}°)` : "";
    caption.title =
      item.kind === "locked"
        ? `${source.name} (locked)`
        : `${source.name} — page ${item.pageIndex + 1}${rotSuffix}`;
    caption.textContent =
      item.kind === "locked"
        ? `🔒 ${source.name}`
        : `${stripPdfExtension(source.name)} · p.${item.pageIndex + 1}${rotSuffix}`;
    li.appendChild(caption);

    const actions = document.createElement("div");
    actions.className = "page-tile-actions";

    const leftBtn = document.createElement("button");
    leftBtn.type = "button";
    leftBtn.className = "icon-btn";
    leftBtn.title = "Move earlier";
    leftBtn.setAttribute("aria-label", "Move page earlier");
    leftBtn.disabled = idx === 0;
    leftBtn.textContent = "←";
    leftBtn.addEventListener("click", () => moveSingleItem(idx, idx - 1));

    const rightBtn = document.createElement("button");
    rightBtn.type = "button";
    rightBtn.className = "icon-btn";
    rightBtn.title = "Move later";
    rightBtn.setAttribute("aria-label", "Move page later");
    rightBtn.disabled = idx === state.items.length - 1;
    rightBtn.textContent = "→";
    rightBtn.addEventListener("click", () => moveSingleItem(idx, idx + 1));

    actions.append(leftBtn, rightBtn);

    if (item.kind === "page") {
      const rotBtn = document.createElement("button");
      rotBtn.type = "button";
      rotBtn.className = "icon-btn";
      rotBtn.title = "Rotate 90° clockwise";
      rotBtn.setAttribute("aria-label", "Rotate page 90 degrees");
      rotBtn.textContent = "↻";
      rotBtn.addEventListener("click", () => rotateSingleItem(idx, 90));
      actions.appendChild(rotBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "icon-btn danger";
    delBtn.title = "Remove page";
    delBtn.setAttribute("aria-label", "Remove page");
    delBtn.textContent = "✕";
    delBtn.addEventListener("click", () => removeSingleItem(idx));
    actions.appendChild(delBtn);

    li.appendChild(actions);
    pageGridEl.appendChild(li);
  });
}

function render() {
  const hasItems = state.items.length > 0;
  workspaceEl.hidden = !hasItems;
  dropzoneEl.classList.toggle("compact", hasItems);
  document.documentElement.classList.toggle(
    "wide-mode",
    hasItems && state.viewMode === "pages"
  );

  const dropCta = document.getElementById("dropzone-cta-text");
  const dropHint = document.getElementById("dropzone-hint-text");
  if (hasItems) {
    dropCta.textContent = "+ Add more PDFs";
    dropHint.textContent = "or drag and drop PDF files anywhere";
  } else {
    dropCta.textContent = "Choose PDF files";
    dropHint.textContent = "or drag and drop multiple PDFs anywhere on this page";
  }

  if (!hasItems) return;

  const runs = groupItemsIntoRuns(state.items);
  const unlockedPages = state.items.filter((it) => it.kind === "page");
  const lockedCount = state.items.filter((it) => it.kind === "locked").length;

  const fileLabel = runs.length === 1 ? "1 item" : `${runs.length} items`;
  const pageLabel =
    unlockedPages.length === 1 ? "1 page" : `${unlockedPages.length} pages`;
  const lockSuffix =
    lockedCount > 0
      ? ` · ${lockedCount} locked (${lockedCount === 1 ? "needs" : "need"} password)`
      : "";
  summaryEl.textContent = `${fileLabel} · ${pageLabel}${lockSuffix}`;

  tabPagesBtn.textContent = `Pages (${unlockedPages.length})`;

  if (state.viewMode === "files") {
    fileListEl.hidden = false;
    pageGridEl.hidden = true;
    renderFilesList(runs);
  } else {
    fileListEl.hidden = true;
    pageGridEl.hidden = false;
    renderPagesGrid();
  }

  const canMerge = !state.merging && unlockedPages.length > 0 && lockedCount === 0;
  mergeBtn.disabled = !canMerge;
  if (!state.merging) {
    if (lockedCount > 0) {
      mergeBtn.textContent = "Unlock or remove locked PDFs to merge";
    } else {
      mergeBtn.textContent = `Merge & Download PDF (${pageLabel})`;
    }
  }
}

async function performMerge() {
  if (state.merging) return;
  const pageItems = state.items.filter((it) => it.kind === "page");
  const lockedCount = state.items.filter((it) => it.kind === "locked").length;
  if (pageItems.length === 0 || lockedCount > 0) return;

  state.merging = true;
  hideAlert();
  invalidateMergedOutput();
  mergeBtn.disabled = true;
  mergeBtn.textContent = "Preparing merge…";

  try {
    const mupdf = mupdfModule || (await mupdfPromise);
    const plan = pageItems.map((item) => {
      const source = state.sources.get(item.sourceId);
      return {
        sourceId: item.sourceId,
        groupId: item.groupId,
        pdfDoc: source.pdfDoc,
        name: source.name,
        pageIndex: item.pageIndex,
        rotation: item.rotation,
      };
    });

    const outBytes = await mergePdfPlan(mupdf, plan, {
      addBookmarks: bookmarksCheckbox.checked,
      onProgress: async (done, total) => {
        if (done % 5 === 0 || done === total) {
          mergeBtn.textContent = `Merging page ${done} of ${total}…`;
          await yieldToMain();
        }
      },
    });

    let outName = filenameInput.value.trim() || "merged.pdf";
    if (!/\.pdf$/i.test(outName)) {
      outName += ".pdf";
    }

    const blob = new Blob([outBytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    state.lastMergedUrl = url;

    downloadAgainLink.href = url;
    downloadAgainLink.download = outName;
    previewLink.href = url;

    resultSummary.textContent = `Merged ${plan.length} ${
      plan.length === 1 ? "page" : "pages"
    } into ${outName} (${formatBytes(outBytes.byteLength)})`;
    resultBar.hidden = false;

    // Trigger automatic download
    const tempLink = document.createElement("a");
    tempLink.href = url;
    tempLink.download = outName;
    document.body.appendChild(tempLink);
    tempLink.click();
    tempLink.remove();
  } catch (err) {
    console.error("Merge failed:", err);
    showAlert(`Failed to merge PDFs: ${err?.message || err}`, "error");
  } finally {
    state.merging = false;
    render();
  }
}

mergeBtn.addEventListener("click", performMerge);

// File input handler
fileInput.addEventListener("change", (e) => {
  handleFiles(e.target.files);
  fileInput.value = "";
});

// Full-page drag & drop (ignoring internal card reorder drags)
function isExternalFileDrag(e) {
  return Boolean(
    e.dataTransfer &&
      Array.from(e.dataTransfer.types || []).includes("Files")
  );
}

let dragDepth = 0;
dropbody.addEventListener("dragenter", (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  dragDepth += 1;
  dropbody.classList.add("drag-active");
});

dropbody.addEventListener("dragover", (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});

dropbody.addEventListener("dragleave", (e) => {
  if (!isExternalFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    dropbody.classList.remove("drag-active");
  }
});

dropbody.addEventListener("drop", (e) => {
  if (!isExternalFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropbody.classList.remove("drag-active");
  handleFiles(e.dataTransfer.files);
});

// File Handling API (https://developer.chrome.com/docs/capabilities/web-apis/file-handling)
if ("launchQueue" in window && "LaunchParams" in window && "files" in LaunchParams.prototype) {
  window.launchQueue.setConsumer(async (launchParams) => {
    if (!launchParams.files || !launchParams.files.length) return;
    const files = await Promise.all(
      launchParams.files.map((fileHandle) => fileHandle.getFile())
    );
    handleFiles(files);
  });
}

// Service Worker & Web Share Target API integration
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data && Array.isArray(event.data.files)) {
      handleFiles(event.data.files);
    }
  });

  navigator.serviceWorker
    .register("sw.js")
    .then(() => navigator.serviceWorker.ready)
    .then((reg) => {
      reg.active?.postMessage({ type: "CLIENT_READY" });
    })
    .catch((err) => {
      console.warn("Service worker registration skipped:", err);
    });
}
