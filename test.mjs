import test from "node:test";
import assert from "node:assert/strict";
import * as mupdf from "./node_modules/mupdf/dist/mupdf.js";
import {
  formatBytes,
  formatPageSummary,
  groupItemsIntoRuns,
  mergePdfPlan,
  parsePageRange,
  renderThumbnailPng,
  serializePageRange,
} from "./merger.js";

function createTestPdf(label, pageCount, { baseRotate = 0, encryptPassword = "", withBookmarks = false, withLinksAndAnnot = false } = {}) {
  const doc = new mupdf.PDFDocument();
  const fontObj = doc.addSimpleFont(new mupdf.Font("Helvetica"), "Latin");
  const resources = doc.addObject({ Font: { F1: fontObj } });

  for (let i = 0; i < pageCount; i++) {
    const content = `BT /F1 18 Tf 72 700 Td (${label}-P${i + 1}) Tj ET`;
    const pageObj = doc.addPage([0, 0, 612, 792], baseRotate, resources, content);
    doc.insertPage(-1, pageObj);
  }

  if (withLinksAndAnnot && pageCount >= 2) {
    const p0 = doc.loadPage(0);
    p0.createLink([72, 680, 220, 720], "https://steren.fr");
    p0.createLink([72, 630, 220, 670], "#page=2");
    const annot = p0.createAnnotation("Square");
    annot.setRect([60, 620, 250, 730]);
    annot.setColor([0.8, 0, 0]);
    annot.update();
    p0.update();
    p0.destroy();
  }

  if (withBookmarks && pageCount >= 2) {
    const it = doc.outlineIterator();
    it.insert({ title: `${label} Intro`, uri: "#page=1", open: true });
    it.insert({ title: `${label} Details`, uri: "#page=2", open: false });
    it.destroy();
  }

  const saveOpts = encryptPassword
    ? `encrypt=aes-256,user-password=${encryptPassword},owner-password=${encryptPassword}`
    : "compress";
  const bytes = new Uint8Array(doc.saveToBuffer(saveOpts).asUint8Array());
  doc.destroy();
  return bytes;
}

function extractPageText(pdfDoc, pageIndex) {
  const page = pdfDoc.loadPage(pageIndex);
  try {
    const stext = page.toStructuredText();
    try {
      const parsed = JSON.parse(stext.asJSON());
      const chars = [];
      for (const block of parsed.blocks || []) {
        for (const line of block.lines || []) {
          chars.push(line.text || "");
        }
      }
      return chars.join("\n").trim();
    } finally {
      stext.destroy();
    }
  } finally {
    page.destroy();
  }
}

test("parsePageRange and serializePageRange handle forward, reverse, open, and invalid ranges", () => {
  assert.deepEqual(parsePageRange("", 4), { ok: true, pages: [0, 1, 2, 3] });
  assert.deepEqual(parsePageRange("all", 3), { ok: true, pages: [0, 1, 2] });
  assert.deepEqual(parsePageRange("1, 3-4", 5), { ok: true, pages: [0, 2, 3] });
  assert.deepEqual(parsePageRange("4-1", 4), { ok: true, pages: [3, 2, 1, 0] });
  assert.deepEqual(parsePageRange("3-", 5), { ok: true, pages: [2, 3, 4] });
  assert.deepEqual(parsePageRange("-2", 5), { ok: true, pages: [0, 1] });

  assert.equal(parsePageRange("0", 5).ok, false);
  assert.equal(parsePageRange("6", 5).ok, false);
  assert.equal(parsePageRange("abc", 5).ok, false);

  assert.equal(serializePageRange([0, 1, 2, 3], 4), "");
  assert.equal(serializePageRange([0, 1, 2, 4], 5), "1-3, 5");
  assert.equal(serializePageRange([3, 2, 1, 0], 4), "4-1");
  assert.equal(formatPageSummary([0, 1, 2], 3), "All 3 pages");
  assert.equal(formatPageSummary([0, 2], 4), "2 pages (1, 3 of 4)");
  assert.equal(formatBytes(1536), "1.5 KB");
});

test("groupItemsIntoRuns groups consecutive items by groupId and preserves locked placeholders", () => {
  const items = [
    { kind: "page", id: "1", groupId: "g1", sourceId: "s1", pageIndex: 0, rotation: 0 },
    { kind: "page", id: "2", groupId: "g1", sourceId: "s1", pageIndex: 1, rotation: 0 },
    { kind: "locked", id: "3", groupId: "g2", sourceId: "s2" },
    { kind: "page", id: "4", groupId: "g3", sourceId: "s1", pageIndex: 0, rotation: 0 },
  ];
  const runs = groupItemsIntoRuns(items);
  assert.equal(runs.length, 3);
  assert.equal(runs[0].kind, "group");
  assert.equal(runs[0].items.length, 2);
  assert.equal(runs[1].kind, "locked");
  assert.equal(runs[2].groupId, "g3");
});

test("renderThumbnailPng produces valid PNG bytes", () => {
  const bytes = createTestPdf("ThumbDoc", 1);
  const doc = new mupdf.PDFDocument(bytes);
  const png = renderThumbnailPng(mupdf, doc, 0, 180);
  doc.destroy();

  // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
  assert.deepEqual(Array.from(png.slice(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(png.byteLength > 100);
});

test("mergePdfPlan merges, interleaves, rotates, remaps links/annotations, and builds nested bookmarks", async () => {
  const docABytes = createTestPdf("Alpha", 2, { baseRotate: 90 });
  const docBBytes = createTestPdf("Beta", 2, { withBookmarks: true, withLinksAndAnnot: true });
  const docEncBytes = createTestPdf("Secret", 1, { encryptPassword: "pw42" });

  const docA = new mupdf.PDFDocument(docABytes);
  const docB = new mupdf.PDFDocument(docBBytes);
  const docEnc = new mupdf.PDFDocument(docEncBytes);
  assert.equal(docEnc.needsPassword(), true);
  assert.ok(docEnc.authenticatePassword("pw42") > 0);

  // Merge order:
  // dst 0: Alpha page 2 (with +90 rotation on top of base 90 -> 180)
  // dst 1: Beta page 1 (has external link, internal link to Beta page 2 -> dst 2, and Square annotation)
  // dst 2: Beta page 2
  // dst 3: Secret page 1
  const plan = [
    { sourceId: "sA", groupId: "gA", pdfDoc: docA, name: "Alpha.pdf", pageIndex: 1, rotation: 90 },
    { sourceId: "sB", groupId: "gB", pdfDoc: docB, name: "Beta.pdf", pageIndex: 0, rotation: 0 },
    { sourceId: "sB", groupId: "gB", pdfDoc: docB, name: "Beta.pdf", pageIndex: 1, rotation: 270 },
    { sourceId: "sE", groupId: "gE", pdfDoc: docEnc, name: "Secret.pdf", pageIndex: 0, rotation: 0 },
  ];

  const progressSteps = [];
  const mergedBytes = await mergePdfPlan(mupdf, plan, {
    addBookmarks: true,
    onProgress: (done, total) => {
      progressSteps.push(`${done}/${total}`);
    },
  });

  assert.deepEqual(progressSteps, ["1/4", "2/4", "3/4", "4/4"]);

  const mergedDoc = new mupdf.PDFDocument(mergedBytes);
  assert.equal(mergedDoc.needsPassword(), false);
  assert.equal(mergedDoc.countPages(), 4);

  // Verify page text order
  assert.equal(extractPageText(mergedDoc, 0), "Alpha-P2");
  assert.equal(extractPageText(mergedDoc, 1), "Beta-P1");
  assert.equal(extractPageText(mergedDoc, 2), "Beta-P2");
  assert.equal(extractPageText(mergedDoc, 3), "Secret-P1");

  // Verify rotations (Alpha base 90 + 90 = 180; Beta p2 base 0 + 270 = 270)
  assert.equal(mergedDoc.findPage(0).getInheritable("Rotate").asNumber(), 180);
  assert.equal(mergedDoc.findPage(2).getInheritable("Rotate").asNumber(), 270);

  // Verify preserved annotation and external + remapped internal links on dst page 1 (Beta-P1)
  const p1 = mergedDoc.loadPage(1);
  const annots = p1.getAnnotations().map((a) => a.getType());
  assert.deepEqual(annots, ["Square"]);

  const links = p1.getLinks();
  assert.equal(links.length, 2);
  const extLink = links.find((l) => l.isExternal());
  const intLink = links.find((l) => !l.isExternal());
  assert.equal(extLink.getURI(), "https://steren.fr");
  assert.equal(mergedDoc.resolveLink(intLink), 2); // Beta page 2 is now dst index 2 (#page=3)!
  p1.destroy();

  // Verify bookmarks (top-level Alpha, Beta with nested remapped children, Secret)
  const outline = mergedDoc.loadOutline();
  assert.equal(outline.length, 3);
  assert.equal(outline[0].title, "Alpha");
  assert.equal(outline[0].page, 0);
  assert.equal(outline[1].title, "Beta");
  assert.equal(outline[1].page, 1);
  assert.equal(outline[1].down.length, 2);
  assert.equal(outline[1].down[0].title, "Beta Intro");
  assert.equal(outline[1].down[0].page, 1);
  assert.equal(outline[1].down[1].title, "Beta Details");
  assert.equal(outline[1].down[1].page, 2);
  assert.equal(outline[2].title, "Secret");
  assert.equal(outline[2].page, 3);

  mergedDoc.destroy();
  docA.destroy();
  docB.destroy();
  docEnc.destroy();
});
