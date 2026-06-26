# pdf-invoice-data-extractor

Extracts Order IDs, SKU IDs, Invoice IDs, and item descriptions from Amazon PDF invoices and shipping labels using Node.js and Tesseract OCR.

## Prerequisites

- Node.js v18+
- [Tesseract OCR](https://github.com/UB-Mannheim/tesseract/wiki) installed and set in PATH of environment variables

## Installation

```bash
npm install
```

## Usage

```bash
node extract-data.mjs path/to/file.pdf
```

## Output

```
========== PAGE 1 ==========
Order Id : ABC123XYZ
SKU ID   : PROD-SKU-001

========== PAGE 2 ==========
Invoice ID      : INV20240501
Item Description: Widget Pro Max 2.0
```
