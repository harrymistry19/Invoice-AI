/**
 * Invoice AI Assistant — Node.js / Express Backend
 * Powered by Groq (FREE)
 *
 * PDF RENDERING: Pure Node.js — pdfjs-dist + @napi-rs/canvas
 * No system tools needed (no pdftoppm, no ghostscript, no imagemagick).
 * Works on Windows, Mac, Linux without any extra installation.
 *
 * PDF Strategy:
 *   1. Render each PDF page to JPEG using pdfjs-dist + @napi-rs/canvas (always)
 *   2. Also extract text using pdf-parse (for text-based PDFs)
 *   3. If good text found → use text model (cheaper, faster)
 *   4. If scanned/garbled → use vision model with rendered page images
 *   5. If text model returns empty data → retry with vision model
 *
 * DB Template Strategy:
 *   - After first extraction, company + fields are saved to SQLite
 *   - On subsequent uploads from same company → re-extract with ONLY known fields
 *   - This makes extraction faster, more accurate, less hallucination risk
 */

require("dotenv").config();
const { updateDatabaseTemplate, getTemplateFields } = require('./utils/dbTemplate');
const fs   = require("fs");
const path = require("path");

// ── Auto-create canvas shim on every startup ──────────────────────────────────
// pdfjs-dist internally does require('canvas'), but we ship @napi-rs/canvas.
// This shim is created automatically — no manual step needed ever.
(function createCanvasShim() {
  try {
    const shimDir = path.join(__dirname, "../node_modules/canvas");
    const shimJs  = path.join(shimDir, "index.js");
    if (!fs.existsSync(shimJs)) {
      fs.mkdirSync(shimDir, { recursive: true });
      fs.writeFileSync(shimJs,  "module.exports = require('@napi-rs/canvas');\n");
      fs.writeFileSync(path.join(shimDir, "package.json"),
        JSON.stringify({ name: "canvas", version: "2.11.2", main: "index.js" }));
      console.log("  ✅ Canvas shim created");
    }
  } catch (e) {
    console.warn("  ⚠ Could not create canvas shim:", e.message);
  }
})();

const express   = require("express");
const multer    = require("multer");
const Groq      = require("groq-sdk");
const sharp     = require("sharp");
const { updateExcelTemplate } = require('./utils/excelTemplate');
const app  = express();
const PORT = process.env.PORT || 3000;

// ── Startup check ─────────────────────────────────────────────────────────────
if (!process.env.GROQ_API_KEY || process.env.GROQ_API_KEY.includes("YOUR_KEY")) {
  console.error("\n❌  GROQ_API_KEY not set in .env");
  console.error("    Get a free key at console.groq.com\n");
  process.exit(1);
}

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const TEXT_MODEL   = "llama-3.3-70b-versatile";
const VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";

// ── Rate limiter ──────────────────────────────────────────────────────────────
const RATE_LIMIT = parseInt(process.env.RATE_LIMIT_PER_HOUR || "30", 10);
const ipCounts   = {};

function rateLimiter(req, res, next) {
  const ip  = req.ip || req.connection.remoteAddress || "unknown";
  const now = Date.now();
  if (!ipCounts[ip] || now > ipCounts[ip].resetAt) {
    ipCounts[ip] = { count: 0, resetAt: now + 3_600_000 };
  }
  if (++ipCounts[ip].count > RATE_LIMIT) {
    return res.status(429).json({
      error:   "rate_limit",
      message: `Limit of ${RATE_LIMIT} invoices/hour reached. Please try again later.`
    });
  }
  next();
}

// ── Multer ─────────────────────────────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 30 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase().slice(1);
    const ok  = ["pdf","jpg","jpeg","png","webp"].includes(ext) ||
                ["application/pdf","image/jpeg","image/png","image/webp"].includes(file.mimetype);
    ok ? cb(null, true) : cb(new Error("Unsupported file type. Use PDF, JPG, or PNG."));
  }
});

app.use(express.static(path.join(__dirname, "../public")));
app.use(express.json());

// ── System Prompt ─────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are an expert Indian GST invoice data extraction AI. You ONLY process invoice documents. Return STRICT JSON only. No explanation, no markdown, no text outside the JSON. Do NOT hallucinate any value.

═══ CORE RULES ═══
1. If document is NOT an invoice → return exactly: {"_not_invoice":true}
2. Never guess or infer — if a value is not clearly visible → null
3. Preserve EXACT original number formatting ("1,250.00" not 1250, "178880.00" not 178880)
4. Preserve EXACT original date format ("24/02/2026" not "2026-02-24")
5. Extract ALL line items without skipping any row — even if 20+ rows
6. GSTIN: extract only valid 15-char alphanumeric codes
7. Multi-page invoices: combine all pages into one JSON

═══ FIELD MAPPING GUIDE — many invoices use different labels for the same concept ═══

COMPANY (seller/supplier at top of invoice):
- "name" → Company name, firm name, supplier name
- "address" → Full address including plot/block/survey no, area, city, pincode
- "state" → State name
- "state_code" → Numeric state code (e.g. "24" for Gujarat)
- "gstin" → GST No, GSTIN, GST/UIN (must be 15 chars)
- "pan" → PAN No, PAN Number
- "cin" → CIN, Company Identification Number
- "tan" → TAN No
- "udyam_number" → UDYAM No, UDYAM Registration Number
- "contact" → Phone, Mobile, Mo.No, Tel No, Contact
- "email" → Email, Email ID
- "website" → Website, Web

INVOICE DETAILS:
- "invoice_number" → Invoice No, Bill No, Invoice Number, Tax Invoice No
- "invoice_date" → Invoice Date, Bill Date, Date
- "due_date" → Due Date, Payment Date, Payment within X days (compute if given)
- "invoice_type" → Tax Invoice, Job Bill, Proforma Invoice, Credit Note, etc.
- "supply_type" → Original For Recipient, Duplicate For Transporter, etc.
- "reverse_charge" → Reverse Charge (Yes/No)
- "place_of_supply" → Place of Supply, POS, State of Supply
- "challan_number" → Challan No, Challan Number, Delivery Note
- "e_way_bill_number" → E-Way Bill No, eWay Bill No, E-WAY BILL NO & DT (extract only number)
- "e_way_bill_date" → eWay Bill Date, E-Way Bill Date, Valid Upto
- "ack_number" → Ack No, Acknowledgement Number
- "ack_date" → Ack Date, Acknowledgement Date
- "irn" → IRN, IRN No (long alphanumeric hash)
- "purchase_order_number" → Purchase Order No, PO No, Buyer's Order No
- "sale_order_number" → Sale Order No, SO No
- "payment_ref_number" → Payment Ref No, Reference No
- "dispatch_doc_number" → Dispatch Doc No, Delivery Note
- "payment_mode" → Payment Mode, Bill Type (Cash/Credit/e-Transfer)

TRANSPORTATION DETAILS (extract if present):
- "transporter_name" → Transport, Transporter, Transport Name, Dispatched through
- "vehicle_number" → Vehicle No, Vehicle Number, Motor Vehicle No
- "lr_number" → LR No, LR Number, Bill of Lading/LR-RR No, L R No
- "lr_date" → LR Date
- "lr_weight" → LR Weight
- "lr_freight" → LR Freight, Freight amount
- "destination" → Destination, To City
- "mode_of_transport" → Mode of Transport, Transportation Mode

CUSTOMER DETAILS (buyer/billed to/consignee):
- "name" → Buyer, Billed To, Customer Name, Consignee, Receiver
- "billing_address" → Billing Address, Billed To address
- "shipping_address" → Ship To, Delivery Address, Consignee Address, Shipped To
- "state" → State
- "state_code" → State Code
- "gstin" → GSTIN, GST No, GST/UID
- "pan" → PAN, PAN No
- "contact" → Phone, Mobile, Contact
- "agent" → Agent, Broker Name, Salesman, Party Contact Person

ITEMS (line items table — adapt to whatever columns exist):
- "sr_no" → S.No, Sr., Sr.No, SN, #, Sl No, Item number
- "description" → Description, Description of Goods, Product Description, Item & Description, Name of Product, Quality
- "hsn_sac" → HSN Code, HSN/SAC, HSN/SAC Code
- "batch_lot" → Batch No, Lot No, Bale No
- "size" → Size (for textile invoices)
- "quantity" → Qty, Quantity, Pcs, Nos, Pcs/Than, No. of Pkg
- "unit" → UOM, Unit, Per, per
- "rate" → Rate, Item Rate, Basic Rate/Kgs, Value Per Unit(Kg), MRP
- "rate_incl_tax" → Rate (Incl. of Tax)
- "discount" → Discount, Disc%, Disc.%
- "taxable_amount" → Taxable Amount, Taxable Value, Basic Amount, Net Amount, Total Value of Goods/Service
- "tax_rate" → Tax%, GST%, Tax Rate, CGST%+SGST%
- "tax_amount" → Tax Amount, GST Amount
- "cgst_amount" → CGST Amount (per line)
- "sgst_amount" → SGST Amount (per line)
- "igst_amount" → IGST Amount (per line)
- "total_amount" → Amount, Total, Amount(INR), Total Amt., Final amount per line

TAX DETAILS (summary tax section):
- "cgst" → CGST amount, Central Goods and Service Tax amount
- "cgst_rate" → CGST rate/percentage
- "sgst" → SGST/UTGST amount, State Goods and Service Tax amount
- "sgst_rate" → SGST rate/percentage
- "igst" → IGST amount
- "igst_rate" → IGST rate/percentage
- "cess" → CESS amount
- "tds" → TDS amount, TDS Chargeable
- "tcs" → TCS amount, Add: TCS @ X%
- "total_gst" → Total Tax, Total GST, Total Tax Amount
- "other_charges" → Other charges in tax section

TOTALS:
- "subtotal" → Sub Total, Total, Gross Amount (before tax)
- "total_discount" → Total Discount, Less: Discount
- "total_taxable" → Total Taxable Value, Taxable Amount, Total Amount Before Tax
- "total_tax" → Total Tax, Total GST
- "freight_charges" → Freight, Add: Freight, Freight Charges, LR Freight
- "packing_charges" → Packing Charges
- "other_charges" → Other Add/Less
- "round_off" → Round Off, Rounding off, (+/-) Rounding off
- "grand_total" → Grand Total, Total Invoice Amount, Total Bill Amount, Net Amount, Total Amount After Tax, Bill Total, Net Payable
- "amount_in_words" → Amount in Words, Total Invoice Value In Words, INR: Invoice Amount, Rs.(In Words)
- "currency" → Currency (default "INR" if Indian invoice)

PAYMENT/BANK DETAILS:
- "bank_name" → Bank Name, Name of Bank, Bank
- "branch" → Branch, Branch Name
- "account_number" → Account No, A/C No, Bank Account No
- "ifsc_code" → IFSC Code, IFSC/NEFT/RTGS Code, IFS Code
- "account_type" → Account Type, A/C Type
- "upi_id" → UPI, UPI ID, Scan For Payment (extract UPI ID if visible)
- "payment_terms" → Payment Terms, Payment within X Days, Terms
- "payment_mode" → Payment Mode, Bill Type

Return this exact JSON structure — null for any missing field:
{
  "company_details":{
    "name":null,"address":null,"state":null,"state_code":null,
    "gstin":null,"pan":null,"cin":null,"tan":null,"udyam_number":null,
    "contact":null,"email":null,"website":null
  },
  "invoice_details":{
    "invoice_number":null,"invoice_date":null,"due_date":null,"invoice_type":null,
    "supply_type":null,"reverse_charge":null,"place_of_supply":null,
    "ack_number":null,"ack_date":null,"irn":null,
    "e_way_bill_number":null,"e_way_bill_date":null,
    "challan_number":null,"purchase_order_number":null,
    "sale_order_number":null,"payment_ref_number":null,
    "dispatch_doc_number":null,"payment_mode":null
  },
  "transportation_details":{
    "transporter_name":null,"vehicle_number":null,
    "lr_number":null,"lr_date":null,"lr_weight":null,"lr_freight":null,
    "destination":null,"mode_of_transport":null
  },
  "customer_details":{
    "name":null,"billing_address":null,"shipping_address":null,
    "state":null,"state_code":null,"gstin":null,"pan":null,
    "contact":null,"agent":null
  },
  "items":[{
    "sr_no":null,"description":null,"hsn_sac":null,"batch_lot":null,"size":null,
    "quantity":null,"unit":null,"rate":null,"rate_incl_tax":null,
    "discount":null,"taxable_amount":null,
    "tax_rate":null,"cgst_amount":null,"sgst_amount":null,"igst_amount":null,
    "tax_amount":null,"total_amount":null
  }],
  "tax_details":{
    "cgst":null,"cgst_rate":null,"sgst":null,"sgst_rate":null,
    "igst":null,"igst_rate":null,"cess":null,
    "tds":null,"tcs":null,"total_gst":null,"other_charges":null
  },
  "totals":{
    "subtotal":null,"total_discount":null,"total_taxable":null,"total_tax":null,
    "freight_charges":null,"packing_charges":null,"other_charges":null,
    "round_off":null,"grand_total":null,"amount_in_words":null,"currency":null
  },
  "payment_details":{
    "bank_name":null,"branch":null,"account_number":null,"ifsc_code":null,
    "account_type":null,"upi_id":null,"payment_terms":null,"payment_mode":null
  }
}`;

// ── PDF Renderer — pure Node.js, no system tools needed ──────────────────────
let _pdfjsLib = null;

function getPdfjs() {
  if (!_pdfjsLib) {
    _pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
    _pdfjsLib.GlobalWorkerOptions.workerSrc = "";
  }
  return _pdfjsLib;
}

async function renderPdfPages(pdfBuffer, maxPages = 3, scale = 2.0) {
  const { createCanvas } = require("@napi-rs/canvas");
  const pdfjsLib         = getPdfjs();

  const pdf = await pdfjsLib.getDocument({
    data:            new Uint8Array(pdfBuffer),
    useWorkerFetch:  false,
    isEvalSupported: false,
    useSystemFonts:  true,
  }).promise;

  const pagesToRender = Math.min(pdf.numPages, maxPages);
  const images        = [];

  const canvasFactory = {
    create(width, height) {
      const canvas = createCanvas(width, height);
      return { canvas, context: canvas.getContext("2d") };
    },
    reset(canvasAndContext, width, height) {
      canvasAndContext.canvas.width  = width;
      canvasAndContext.canvas.height = height;
    },
    destroy() {}
  };

  for (let pageNum = 1; pageNum <= pagesToRender; pageNum++) {
    const page     = await pdf.getPage(pageNum);
    const viewport = page.getViewport({ scale });
    const canvas   = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
    const ctx      = canvas.getContext("2d");

    await page.render({
      canvasContext: ctx,
      viewport,
      canvasFactory,
    }).promise;

    const jpeg = canvas.toBuffer("image/jpeg", { quality: 88 });
    images.push({ buffer: jpeg, mime: "image/jpeg" });

    console.log(`    Page ${pageNum}: ${Math.round(viewport.width)}×${Math.round(viewport.height)}px → ${Math.round(jpeg.length / 1024)}KB`);
  }

  return images;
}

async function extractPdfText(buffer) {
  try {
    const pdfParse = require("pdf-parse");
    const data     = await pdfParse(buffer, { max: 10 });
    const text     = (data.text || "").trim();

    if (text.replace(/\s/g, "").length < 150) return null;

    const alphaNum = (text.match(/[a-zA-Z0-9₹.,\-\/]/g) || []).length;
    const total    = text.replace(/\s/g, "").length;
    if (alphaNum / total < 0.45) {
      console.log("    ⚠ pdf-parse: text quality too low (garbled encoding), using vision");
      return null;
    }

    const lines  = text.split("\n").filter(l => l.trim().length > 0);
    const avgLen = lines.reduce((a, l) => a + l.length, 0) / (lines.length || 1);
    if (avgLen < 6) {
      console.log("    ⚠ pdf-parse: text too fragmented (avg line <6 chars), using vision");
      return null;
    }

    return text;
  } catch (e) {
    console.warn("    pdf-parse error:", e.message);
    return null;
  }
}

async function compressImage(buffer, originalMime) {
  try {
    const compressed = await sharp(buffer)
      .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 88, progressive: true })
      .toBuffer();
    return { buffer: compressed, mime: "image/jpeg" };
  } catch (e) {
    console.warn("    sharp compress failed:", e.message);
    const mime = originalMime === "image/jpg" ? "image/jpeg" : (originalMime || "image/jpeg");
    return { buffer, mime };
  }
}

// ── Targeted system prompt builder ────────────────────────────────────────────
function buildTargetedSystemPrompt(fields) {
  return SYSTEM_PROMPT + `\n\n═══ TARGETED EXTRACTION MODE ═══\nThis is a known supplier. Extract ONLY these fields (set ALL other fields to null):\n${fields.join(', ')}\n\nFor any field NOT in the above list, always return null.`;
}

// ── Groq API callers ──────────────────────────────────────────────────────────

async function callGroqText(invoiceText, systemPrompt = SYSTEM_PROMPT) {
  const completion = await groq.chat.completions.create({
    model:       TEXT_MODEL,
    temperature: 0,
    max_tokens:  4096,
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: `Extract all invoice data from the text below. Use double quotes for all JSON keys and values.\n\nINVOICE TEXT:\n---\n${invoiceText}\n---`
      }
    ]
  });
  return completion.choices[0]?.message?.content || "";
}

async function callGroqVision(images) {
  return callGroqVisionWithPrompt(images, SYSTEM_PROMPT);
}

async function callGroqVisionWithPrompt(images, systemPrompt) {
  const content = [];

  for (let i = 0; i < images.length; i++) {
    const { buffer, mime } = images[i];
    const b64     = buffer.toString("base64");
    const dataUrl = `data:${mime};base64,${b64}`;

    if (images.length > 1) {
      content.push({ type: "text", text: `Page ${i + 1} of the invoice:` });
    }
    content.push({ type: "image_url", image_url: { url: dataUrl } });
  }

  content.push({
    type: "text",
    text: images.length > 1
      ? "Extract all invoice data from ALL pages shown. Combine into one JSON. Return ONLY the JSON object."
      : "Extract all invoice data from this invoice image. Return ONLY the JSON object."
  });

  const completion = await groq.chat.completions.create({
    model:       VISION_MODEL,
    temperature: 0,
    max_tokens:  4096,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user",   content }
    ]
  });
  return completion.choices[0]?.message?.content || "";
}

// ── JSON repair + parse ───────────────────────────────────────────────────────

function repairJSON(text) {
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s !== -1 && e > s) text = text.slice(s, e + 1);
  text = text.replace(/:\s*'((?:[^'\\]|\\.)*)'/g, (_, v) => ': "' + v.replace(/"/g, '\\"') + '"');
  text = text.replace(/'((?:[^'\\]|\\.)*)'\s*:/g, (_, k) => '"' + k.replace(/"/g, '\\"') + '":');
  text = text.replace(/,\s*([}\]])/g, "$1");
  return text;
}

function parseJSON(raw) {
  if (!raw) throw new Error("Empty response from AI");
  try { return JSON.parse(repairJSON(raw)); } catch (_) {}
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "").trim();
  const s = stripped.indexOf("{"), e = stripped.lastIndexOf("}");
  if (s !== -1 && e > s) {
    try { return JSON.parse(stripped.slice(s, e + 1)); } catch (_) {}
  }
  console.error("JSON parse failed. Raw (first 500):", raw.slice(0, 500));
  throw new Error("AI returned malformed JSON. Please try again.");
}

// ── Validation ────────────────────────────────────────────────────────────────

function validateInvoice(d) {
  const w = [];
  if (!d.invoice_details?.invoice_number) w.push("MISSING_INVOICE_NUMBER · Invoice number not found");
  if (!d.invoice_details?.invoice_date)   w.push("MISSING_INVOICE_DATE · Invoice date not found");
  if (!d.company_details?.name)           w.push("MISSING_SELLER · Seller name not found");
  if (!d.totals?.grand_total)             w.push("MISSING_TOTAL · Grand total not found");
  if (!d.items?.length)                   w.push("NO_LINE_ITEMS · No line items extracted");

  const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
  const cg = d.company_details?.gstin;
  if (cg && !GSTIN_RE.test(String(cg).toUpperCase().trim()))
    w.push(`INVALID_GSTIN_SELLER · "${cg}" does not match GSTIN format`);
  const bg = d.customer_details?.gstin;
  if (bg && !GSTIN_RE.test(String(bg).toUpperCase().trim()))
    w.push(`INVALID_GSTIN_BUYER · "${bg}" does not match GSTIN format`);

  const t = d.tax_details || {};
  if ((t.cgst != null || t.sgst != null) && t.igst != null)
    w.push("TAX_INCONSISTENCY · Both IGST and CGST/SGST present — typically mutually exclusive");

  function safeNum(v) {
    if (v == null) return null;
    const n = parseFloat(String(v).replace(/[,₹$€£¥\s]/g, ""));
    return isNaN(n) ? null : n;
  }
  const items = d.items || [];
  const isum  = items.reduce((a, it) => a + (safeNum(it.total_amount) || safeNum(it.taxable_amount) || safeNum(it.amount) || 0), 0);
  const grand = safeNum(d.totals?.grand_total);
  if (isum > 0 && grand != null) {
    const tax  = (safeNum(t.cgst) || 0) + (safeNum(t.sgst) || 0) + (safeNum(t.igst) || 0);
    const calc = isum + tax;
    if (Math.abs(calc - grand) > 10)
      w.push(`TOTAL_MISMATCH · Calculated ≈ ${calc.toFixed(2)} vs declared ${grand}`);
  }
  return w;
}

function computeConfidence(d) {
  function ss(obj, keys) {
    if (!obj) return 0;
    return Math.round(keys.filter(k => obj[k] != null && String(obj[k]).trim() !== "").length / keys.length * 100) / 100;
  }
  return {
    "Company Details":       ss(d.company_details,             ["name","address","gstin"]),
    "Invoice Details":       ss(d.invoice_details,             ["invoice_number","invoice_date"]),
    "Transportation Details":ss(d.transportation_details || {}, ["transporter_name","vehicle_number","lr_number"]),
    "Customer Details":      ss(d.customer_details,            ["name","billing_address","gstin"]),
    "Line Items":            (d.items?.length > 0) ? 1.0 : 0.0,
    "Tax Details":           ss(d.tax_details,                 ["cgst","sgst","igst","total_gst"]),
    "Totals":                ss(d.totals,                      ["grand_total","amount_in_words"]),
    "Payment Details":       ss(d.payment_details,             ["bank_name","account_number","ifsc_code"]),
  };
}

// ── Filter result to only include fields present in DB template ───────────────
function filterToTemplateFields(result, fields) {
  const fieldSet = new Set(fields);

  function filterObject(obj, prefix) {
    if (!obj || typeof obj !== "object") return null;
    const out = {};
    for (const key of Object.keys(obj)) {
      const flatKey = prefix ? `${prefix}_${key}` : key;
      const val = obj[key];

      if (Array.isArray(val)) {
        const hasAnyItemField = fields.some(f => f.startsWith(`${flatKey}_`));
        if (hasAnyItemField) {
          out[key] = val.map(item => filterObject(item, flatKey));
        }
      } else if (val && typeof val === "object") {
        const nested = filterObject(val, flatKey);
        if (nested && Object.keys(nested).length > 0) out[key] = nested;
      } else {
        if (fieldSet.has(flatKey)) {
          out[key] = val;
        }
      }
    }
    return out;
  }

  return filterObject(result, "");
}

// ── POST /api/extract ─────────────────────────────────────────────────────────
app.post("/api/extract", rateLimiter, upload.single("invoice"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "no_file", message: "No file uploaded." });
  }

  const file  = req.file;
  const ext   = path.extname(file.originalname).toLowerCase().slice(1);
  const isPDF = file.mimetype === "application/pdf" || ext === "pdf";

  let rawAIResponse = "";
  let modelUsed     = "";
  let inputType     = "";

  let renderedPageImages = [];
  let extractedPdfText   = null;

  try {

    if (isPDF) {
      console.log(`\n📄 PDF: ${file.originalname}`);

      try {
        renderedPageImages = await renderPdfPages(file.buffer, 3);
        console.log(`  ✅ Rendered ${renderedPageImages.length} page(s) to JPEG`);
      } catch (renderErr) {
        console.warn("  ⚠ Page render failed:", renderErr.message);
      }

      extractedPdfText = await extractPdfText(file.buffer);

      if (extractedPdfText) {
        console.log(`  ✅ Text extracted (${extractedPdfText.length} chars) → ${TEXT_MODEL}`);
        modelUsed     = TEXT_MODEL;
        inputType     = "pdf-text";
        rawAIResponse = await callGroqText(extractedPdfText);

        const quickCheck = (() => { try { return JSON.parse(rawAIResponse); } catch(_) { return null; } })();
        const hasData    = quickCheck && (quickCheck.company_details?.name || quickCheck.invoice_details?.invoice_number);
        if (!hasData && renderedPageImages.length > 0) {
          console.log("  ⚠ Text model got no data, retrying with vision...");
          modelUsed     = VISION_MODEL;
          inputType     = "pdf-text+vision-retry";
          rawAIResponse = await callGroqVision(renderedPageImages);
        }
      } else if (renderedPageImages.length > 0) {
        console.log(`  🖼  Scanned PDF → ${VISION_MODEL} (${renderedPageImages.length} page(s))`);
        modelUsed     = VISION_MODEL;
        inputType     = "pdf-scanned";
        rawAIResponse = await callGroqVision(renderedPageImages);
      } else {
        throw new Error("Could not read this PDF. Please ensure it is a valid invoice PDF and try again.");
      }

    } else {
      console.log(`\n🖼  Image (${ext}): ${file.originalname}`);
      modelUsed = VISION_MODEL;
      inputType = "image";

      const origMime            = file.mimetype === "image/jpg" ? "image/jpeg" : file.mimetype;
      const { buffer, mime }    = await compressImage(file.buffer, origMime);
      renderedPageImages        = [{ buffer, mime }];
      rawAIResponse             = await callGroqVision(renderedPageImages);
    }

    const tempResult  = parseJSON(rawAIResponse);
    const companyName = tempResult?.company_details?.name?.toLowerCase()?.trim();

    let finalResult = tempResult;

    if (companyName) {
      const templateFields = await getTemplateFields(companyName);

      if (templateFields) {
        console.log(`  📋 Known supplier "${companyName}" — filtering to ${templateFields.length} known fields`);

        const filtered = filterToTemplateFields(tempResult, templateFields);

        if (filtered && Object.keys(filtered).length > 0) {
          finalResult = filtered;
          console.log(`  ✅ Filtered to template fields only`);
        } else {
          console.warn("  ⚠ Filtering returned empty result, falling back to full extraction");
        }

      } else {
        console.log(`  🆕 New supplier "${companyName}" — saving template to DB`);
      }
    }

    await updateDatabaseTemplate(finalResult);

    try {
      await updateExcelTemplate(finalResult);
    } catch (e) {
      console.warn("Template update failed:", e.message);
    }

    if (finalResult._not_invoice) {
      return res.status(422).json({
        error:   "not_invoice",
        message: "This document does not appear to be an invoice. Please upload an invoice PDF or image."
      });
    }

    const warnings   = validateInvoice(finalResult);
    const confidence = computeConfidence(finalResult);
    const overall    = Math.round(
      Object.values(confidence).reduce((a, b) => a + b, 0) / Object.values(confidence).length * 100
    );

    console.log(`  ✅ Done — #${finalResult.invoice_details?.invoice_number || "?"} — ${overall}% confidence`);

    return res.json({
      success:    true,
      data:       finalResult,
      warnings,
      confidence,
      overall,
      model:      modelUsed,
      input_type: inputType,
      filename:   file.originalname
    });

  } catch (err) {
    console.error("  ❌ Error:", err.message);

    let status  = 500;
    let message = "AI processing failed. Please try again.";

    if (err.message?.includes("credit") || err.message?.includes("billing"))
      message = "Groq API quota reached. Check your Groq dashboard.";
    else if (err.message?.includes("invalid image data"))
      message = "Could not read this PDF as an image. Please try a different PDF or convert it to JPG first.";
    else if (err.status === 429 || err.message?.includes("rate"))
      { status = 429; message = "Groq rate limit — please wait a moment and try again."; }
    else if (err.status === 400 || err.message?.includes("400"))
      { status = 400; message = "Could not process this file. Try a clearer image or different format."; }
    else if (err.message)
      message = err.message;

    return res.status(status).json({ error: "ai_error", message });
  }
});

// ── GET /api/health ───────────────────────────────────────────────────────────
app.get("/api/health", (req, res) => {
  res.json({ ok: true, version: "2.0.0", provider: "groq", pdfRenderer: "pdfjs+napi-canvas" });
});

// ── POST /api/export/erpnext ──────────────────────────────────────────────────
app.post("/api/export/erpnext", (req, res) => {
  const { data, doctype } = req.body;
  if (!data) return res.status(400).json({ error: "no_data", message: "No invoice data provided." });

  const v = val => (val == null || String(val).toLowerCase() === "null") ? null : val;

  // ── Map items (shared across all 3 doctypes) ────────────────────────────────
  const items = (data.items || []).map(it => ({
    item_code:           v(it.description),
    item_name:           v(it.description),
    gst_hsn_code:        v(it.hsn_sac),
    qty:                 v(it.quantity),
    uom:                 v(it.unit),
    rate:                v(it.rate),
    discount_percentage: v(it.discount),
    taxable_value:       v(it.taxable_amount),
    amount:              v(it.total_amount),
    batch_no:            v(it.batch_lot),
    pcs:                 v(it.size),           // their custom field
    tax_rate:            v(it.tax_rate),
    cgst_amount:         v(it.cgst_amount),
    sgst_amount:         v(it.sgst_amount),
    igst_amount:         v(it.igst_amount),
    tax_amount:          v(it.tax_amount),
  }));

  // Sum of pcs across all items (maps to custom_total_pcs on parent doc)
  const totalPcs = (data.items || []).reduce((acc, it) => acc + (parseFloat(it.size) || 0), 0) || null;

  let mapped = {};

  if (doctype === "Purchase Invoice") {
    mapped = {
      doctype:                 "Purchase Invoice",
      supplier:                v(data.company_details?.name),
      supplier_gstin:          v(data.company_details?.gstin),
      bill_no:                 v(data.invoice_details?.invoice_number),
      bill_date:               v(data.invoice_details?.invoice_date),
      due_date:                v(data.invoice_details?.due_date),
      posting_date:            v(data.invoice_details?.invoice_date),
      mode_of_payment:         v(data.invoice_details?.payment_mode),
      is_reverse_charge:       v(data.invoice_details?.reverse_charge),
      place_of_supply:         v(data.invoice_details?.place_of_supply),
      irn:                     v(data.invoice_details?.irn),
      ack_no:                  v(data.invoice_details?.ack_number),
      ack_date:                v(data.invoice_details?.ack_date),
      ewaybill:                v(data.invoice_details?.e_way_bill_number),
      currency:                v(data.totals?.currency) || "INR",
      base_grand_total:        v(data.totals?.grand_total),
      total_taxes_and_charges: v(data.tax_details?.total_gst),
      cgst:                    v(data.tax_details?.cgst),
      sgst:                    v(data.tax_details?.sgst),
      igst:                    v(data.tax_details?.igst),
      tds:                     v(data.tax_details?.tds),
      tcs:                     v(data.tax_details?.tcs),
      transporter:             v(data.transportation_details?.transporter_name),
      vehicle_no:              v(data.transportation_details?.vehicle_number),
      lr_no:                   v(data.transportation_details?.lr_number),
      lr_date:                 v(data.transportation_details?.lr_date),
      mode_of_transport:       v(data.transportation_details?.mode_of_transport),
      customer_name:           v(data.customer_details?.name),
      customer_gstin:          v(data.customer_details?.gstin),
      shipping_address:        v(data.customer_details?.shipping_address),
      billing_address:         v(data.customer_details?.billing_address),
      custom_total_pcs:        totalPcs,
      items,
    };

  } else if (doctype === "Purchase Order") {
    mapped = {
      doctype:          "Purchase Order",
      supplier:         v(data.company_details?.name),
      supplier_gstin:   v(data.company_details?.gstin),
      transaction_date: v(data.invoice_details?.invoice_date),
      schedule_date:    v(data.invoice_details?.due_date),
      currency:         v(data.totals?.currency) || "INR",
      base_grand_total: v(data.totals?.grand_total),
      purchase_order_no:v(data.invoice_details?.purchase_order_number),
      custom_total_pcs: totalPcs,
      items,
    };

  } else if (doctype === "Purchase Receipt") {
    mapped = {
      doctype:           "Purchase Receipt",
      supplier:          v(data.company_details?.name),
      supplier_gstin:    v(data.company_details?.gstin),
      posting_date:      v(data.invoice_details?.invoice_date),
      bill_no:           v(data.invoice_details?.invoice_number),
      bill_date:         v(data.invoice_details?.invoice_date),
      currency:          v(data.totals?.currency) || "INR",
      base_grand_total:  v(data.totals?.grand_total),
      transporter_name:  v(data.transportation_details?.transporter_name),
      vehicle_no:        v(data.transportation_details?.vehicle_number),
      lr_no:             v(data.transportation_details?.lr_number),
      lr_date:           v(data.transportation_details?.lr_date),
      mode_of_transport: v(data.transportation_details?.mode_of_transport),
      custom_total_pcs:  totalPcs,
      items,
    };

  } else {
    return res.status(400).json({
      error:   "invalid_doctype",
      message: "doctype must be: Purchase Invoice, Purchase Order, or Purchase Receipt"
    });
  }

  // Remove null top-level keys to keep JSON clean
  Object.keys(mapped).forEach(k => { if (mapped[k] === null) delete mapped[k]; });
  // Also clean null values inside items
  mapped.items = (mapped.items || []).map(item => {
    const clean = {};
    Object.keys(item).forEach(k => { if (item[k] !== null) clean[k] = item[k]; });
    return clean;
  });

  console.log(`  📤 ERPNext export: ${doctype} — ${mapped.bill_no || mapped.purchase_order_no || "?"}`);

  return res.json({ success: true, doctype, data: mapped });
});

// ── Catch-all → serve frontend ────────────────────────────────────────────────
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

app.listen(PORT, () => {
  console.log(`\n✅  Invoice AI running at http://localhost:${PORT}`);
  console.log(`    Text model   : ${TEXT_MODEL}`);
  console.log(`    Vision model : ${VISION_MODEL}`);
  console.log(`    PDF renderer : pdfjs-dist + @napi-rs/canvas (pure Node.js)`);
  console.log(`    API key      : ${process.env.GROQ_API_KEY.slice(0, 14)}... (hidden from users)\n`);
});