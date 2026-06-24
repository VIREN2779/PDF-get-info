import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";
import { execSync } from "child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// ─── Config ───────────────────────────────────────────────────────────────────

// If tesseract.exe is not in PATH, put the full path here:
// e.g.  "C:\\Program Files\\Tesseract-OCR\\tesseract.exe"
const TESSERACT_CMD = "tesseract";

// PDF render scale — higher = better OCR accuracy, slower
const PDF_SCALE = 2.5;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function q(p) { return `"${p}"`; }

// ─── OCR character correction ─────────────────────────────────────────────────
//
// Shipping label fonts make these pairs visually identical to Tesseract:
//   0 ↔ o/O    5 ↔ s    2 ↔ z    1 ↔ l/i/I
//
// fixInvoiceId : Invoice IDs are all-uppercase alphanumeric.
//   Lowercase from OCR = definitely a misread.
//   o→0, s→5, z→2, l/i→1. Uppercase letters stay (Tesseract was confident).
//
// fixSkuCode   : Product SKUs never use letters O or I (too ambiguous).
//   Replace O→0 and I→1 unconditionally in the SKU segment only.

function fixInvoiceId(token) {
  return [...token].map(ch => {
    if (ch === "o") return "0";
    if (ch === "s") return "5";
    if (ch === "z") return "2";
    if (ch === "l") return "1";
    if (ch === "i") return "1";
    return ch.toUpperCase();
  }).join("");
}

function fixSkuCode(sku) {
  return [...sku].map(ch => {
    if (ch === "O" || ch === "o") return "0";
    if (ch === "I" || ch === "i") return "1";
    if (ch === "l") return "1";
    return ch.toUpperCase();
  }).join("");
}

function fixItemDescription(raw) {
  const cleaned = raw
    .trim()
    .replace(/^\d+\s+/, "")          // remove leading row index "1 "
    .replace(/\|(\d+)\|/g, " $1 ")   // |1| quantity → " 1 "
    .replace(/\|/g, " ")
    .replace(/_/g, " ")
    .replace(/\r?\n+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  // Apply SKU correction only to the first token (product code before first space)
  const spaceIdx = cleaned.search(/\s/);
  if (spaceIdx === -1) return fixSkuCode(cleaned);
  const sku = fixSkuCode(cleaned.slice(0, spaceIdx));
  const rest = cleaned.slice(spaceIdx).trim();
  return `${sku} ${rest}`;
}

// ─── Step 1: Validate input ───────────────────────────────────────────────────

const pdfPath = process.argv[2];
if (!pdfPath) {
  console.error("Usage: node extract-invoice.mjs <path-to-pdf>");
  process.exit(1);
}

// logSection("Amazon Shipping Label — Invoice Extractor");
// log("Input PDF", pdfPath);

// ─── Step 2: Render PDF → PNG via pdfjs-dist (no Poppler required) ───────────

// log("Step", `Rendering PDF page to PNG (scale ${PDF_SCALE}x)...`);

const pdfData = new Uint8Array(readFileSync(pdfPath));

pdfjsLib.GlobalWorkerOptions.workerSrc =
  new URL("./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url).href;

const pdfDoc = await pdfjsLib.getDocument({
  data: pdfData,
  useWorkerFetch: false,
  isEvalSupported: false,
  useSystemFonts: true,
}).promise;

const page = await pdfDoc.getPage(1);
const viewport = page.getViewport({ scale: PDF_SCALE });
const canvas = createCanvas(viewport.width, viewport.height);
const ctx = canvas.getContext("2d");

await page.render({ canvasContext: ctx, viewport }).promise;

const tmpDir = mkdtempSync(join(tmpdir(), "invoice-"));
const pngPath = join(tmpDir, "page.png");
writeFileSync(pngPath, canvas.toBuffer("image/png"));

// log("PNG created", pngPath);

// ─── Step 3: Dual OCR pass ────────────────────────────────────────────────────
//
// We run Tesseract twice with different page segmentation modes:
//
//   --psm 11 (sparse text):  best for Invoice ID — ignores layout, finds text
//                             anywhere, gives better accuracy on the ID token.
//
//   --psm 3  (auto layout):  best for Item Description — preserves row order
//                             in the item table so lines come out in sequence.

// log("Step", "Running Tesseract OCR (two passes)...");

function runOcr(pngPath, ocrBase, psm) {
  try {
    execSync(`${q(TESSERACT_CMD)} ${q(pngPath)} ${q(ocrBase)} --psm ${psm}`, {
      stdio: "pipe",
    });
    return readFileSync(ocrBase + ".txt", "utf-8");
  } catch (err) {
    console.error(`\nError: Tesseract (psm ${psm}) failed. Is tesseract in PATH?`);
    console.error("Download: https://github.com/UB-Mannheim/tesseract/wiki\n");
    console.error(err.stderr?.toString() || err.message);
    process.exit(1);
  }
}

// Pass A: psm 11 — for Invoice ID
const textSparse = runOcr(pngPath, join(tmpDir, "ocr_p11"), 11);

// Pass B: psm 3 — for Item Description (preserves table row order)
const textLayout = runOcr(pngPath, join(tmpDir, "ocr_p3"), 3);

// log("Step", "OCR complete — parsing & correcting output...");

// ─── Step 4: Extract & fix Invoice ID (from psm 11 output) ───────────────────

const invoiceIdMatch = textSparse.match(/INVOICE\s+ID\s*[:\|]\s*([A-Za-z0-9]+)/i);
const invoiceId = invoiceIdMatch
  ? fixInvoiceId(invoiceIdMatch[1].trim())
  : null;

// ─── Step 5: Extract & fix Item Description (from psm 3 output) ──────────────

const itemMatch = textLayout.match(
  /Item\s+description\s*\r?\n+([\s\S]+?)(?:\r?\n\r?\n|\namazon|\nSTVT|VERIFIED|$)/i
);
const itemDescription = itemMatch
  ? fixItemDescription(itemMatch[1])
  : null;

// ─── Step 6: Log results ──────────────────────────────────────────────────────

// logSection("Extracted Data");
console.log("Invoice ID      ", invoiceId ?? "NOT FOUND — see Raw OCR below");
console.log("Item Description", itemDescription ?? "NOT FOUND — see Raw OCR below");

// logSection("Raw OCR — psm 11 (used for Invoice ID)");
// console.log(textSparse);

// logSection("Raw OCR — psm 3 (used for Item Description)");
// console.log(textLayout);

// ─── Cleanup ──────────────────────────────────────────────────────────────────

rmSync(tmpDir, { recursive: true, force: true });