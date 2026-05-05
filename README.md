# InvoiceAI — Powered by Groq (FREE)

## Why Groq?
- ✅ Completely FREE — no credit card, no billing
- ✅ Extremely fast (LLaMA runs at 300+ tokens/sec on Groq hardware)
- ✅ No CORS issues — key stays on your server, users never see it

---

## Setup in 3 steps

### 1. Install dependencies
```bash
npm install
```

### 2. Add your Groq API key to .env
```
GROQ_API_KEY=gsk_xxxxxxxxxxxxxxxxxxxx
```
Get a FREE key at: https://console.groq.com (no credit card needed)

### 3. Start
```bash
npm run dev        # development (auto-restarts)
npm start          # production
```

Open **http://localhost:3000** — users just upload and go.

---

## How each file type is processed

| File type | Method | Groq model |
|-----------|--------|-----------|
| PDF (text-based) | `pdf-parse` extracts text | `llama-3.3-70b-versatile` |
| PDF (scanned) | `sharp` renders as JPEG | `llama-4-scout-17b` (vision) |
| JPG / PNG / WebP | `sharp` compresses image | `llama-4-scout-17b` (vision) |

---

## File structure
```
invoice-saas/
├── .env                  ← YOUR GROQ KEY (never commit this)
├── .gitignore
├── package.json
├── README.md
├── server/
│   └── index.js          ← Express backend — key lives here
└── public/
    └── index.html        ← Complete frontend UI
```

---

## Groq Free Tier Limits
- 30 requests/minute
- 14,400 requests/day
- No cost — completely free

More than enough for a personal or small-team SaaS tool.

---

## Deploy to production

### Render.com (free)
1. Push to GitHub (`.gitignore` keeps `.env` out)
2. New Web Service → connect repo
3. Add `GROQ_API_KEY` in Environment Variables
4. Deploy

### Railway.app
1. Connect repo
2. Add `GROQ_API_KEY` in Variables tab
3. Deploy

### VPS
```bash
npm install
echo "GROQ_API_KEY=gsk_..." > .env
npm install -g pm2
pm2 start server/index.js --name invoiceai
```