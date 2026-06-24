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
const PDF_SCALE = 3;

function q(p) {
  return `"${p}"`;
}

function runOcr(pngPath, ocrBase, psm) {
  execSync(
    `${q(TESSERACT_CMD)} ${q(pngPath)} ${q(ocrBase)} --psm ${psm}`,
    { stdio: "pipe" }
  );

  return readFileSync(ocrBase + ".txt", "utf8");
}

function fixInvoiceId(token) {
  return [...token].map(ch => {
    if (ch === "o") return "0";
    if (ch === "s") return "5";
    if (ch === "z") return "2";
    if (ch === "l") return "1";
    if (ch === "i") return "1";
    return ch.toUpperCase();
  })
    .join("");
}

function fixItemDescription(raw) {
  return raw
    .replace(/^\d+\s+/, "")
    .replace(/\|\s+/g, "|")
    .replace(/\s+\|/g, "|")
    .replace(/\s+/g, " ")
    .trim();
}

function extractItemDescription(layoutText) {
  const lines = layoutText
    .split(/\r?\n/)
    .map(x => x.trim())
    .filter(Boolean);

  const itemIndex = lines.findIndex(line =>
    /item\s+description/i.test(line)
  );

  if (itemIndex === -1) {
    return null;
  }

  const collected = [];

  for (let i = itemIndex + 1; i < lines.length; i++) {
    const line = lines[i];

    if (
      /^(HSN|Qty|Quantity|Taxable|CGST|SGST|IGST|Total|Amazon|VERIFIED|STVT|MBOX|MSTA|VLSD)$/i.test(
        line
      )
    ) {
      break;
    }

    // skip row number column
    if (line === "1") {
      continue;
    }

    // stop when OCR reaches next table/garbage section
    if (
      /STVT|MBOX|MSTA|VLSD|\[\w+/i.test(line)
    ) {
      break;
    }

    collected.push(line);

    // invoice description usually spans 2 lines
    if (collected.length >= 2) {
      break;
    }
  }

  if (!collected.length) {
    return null;
  }

  return fixItemDescription(
    collected.join(" ")
  );
}

const pdfPath = process.argv[2];
if (!pdfPath) {
  console.error("Usage: node extract-invoice.mjs file.pdf");
  process.exit(1);
}

const pdfData = new Uint8Array(readFileSync(pdfPath));

pdfjsLib.GlobalWorkerOptions.workerSrc =
  new URL("./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url).href;

const pdfDoc = await pdfjsLib.getDocument({
  data: pdfData,
  useWorkerFetch: false,
  isEvalSupported: false,
  useSystemFonts: true,
}).promise;

for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
  const page = await pdfDoc.getPage(pageNum);

  const textContent = await page.getTextContent();

  const text = textContent.items
    .map((x) => x.str)
    .join(" ")
    .replace(/\s+/g, " ");

  // ====================================================
  // SHIPPING LABEL PAGE
  // ====================================================

  const orderIdMatch = text.match(
    /Order\s*Id\s*:?\s*([A-Z0-9]+)/i
  );

  if (orderIdMatch) {
    const orderId = orderIdMatch[1];

    const skuMatch = text.match(
      /\b[A-Z0-9_]+\s+([A-Z0-9_-]+)\s+\d+\s+\d+\b/
    );

    const skuId = skuMatch?.[1] ?? "NOT FOUND";

    console.log(`\n========== PAGE ${pageNum} ==========`);

    console.log("Order Id :", orderId);
    console.log("SKU ID   :", skuId);

    continue;
  }

  // ====================================================
  // OCR FALLBACK FOR INVOICE PAGE
  // ====================================================

  const viewport = page.getViewport({ scale: PDF_SCALE });
  const canvas = createCanvas(viewport.width, viewport.height);
  const ctx = canvas.getContext("2d");

  await page.render({canvasContext: ctx,viewport}).promise;

  const tmpDir = mkdtempSync(join(tmpdir(), `invoice-${pageNum}-`));

  try {
    const pngPath = join(tmpDir, "page.png");

    writeFileSync(
      pngPath,
      canvas.toBuffer("image/png")
    );

    const sparseText = runOcr(
      pngPath,
      join(tmpDir, "ocr11"),
      11
    );

    const layoutText = runOcr(
      pngPath,
      join(tmpDir, "ocr3"),
      3
    );

    const invoiceMatch = sparseText.match(
      /INVOICE\s+ID\s*[:|]?\s*([A-Za-z0-9]+)/i
    );

    const invoiceId = invoiceMatch
      ? fixInvoiceId(invoiceMatch[1])
      : null;

    const itemDescription = extractItemDescription(layoutText);

    console.log(`\n========== PAGE ${pageNum} ==========`);

    console.log(
      "Invoice ID      :",
      invoiceId ?? "NOT FOUND"
    );

    console.log(
      "Item Description:",
      itemDescription ?? "NOT FOUND"
    );
  } finally {
    rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  }
}