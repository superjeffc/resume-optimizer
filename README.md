# Résumé Optimizer

> An edge-native, multi-agent AI system hosted at **[resume.superjeffc.com](https://resume.superjeffc.com)** on **Cloudflare Workers** (with Static Assets) and powered by **Google Cloud Vertex AI Gemini (`gemini-3.8-flash`)**. Processes PDF/image résumés strictly in-memory, delivers parallel hiring-manager critiques, and synthesizes print-ready, editable HTML résumés.

---

## Executive Overview

**Résumé Optimizer** is a privacy-first, systems-focused career tool designed to help software engineers, systems developers, and tech professionals optimize their résumés for Applicant Tracking Systems (ATS) and hiring managers.

Unlike traditional platforms that upload user files to persistent third-party storage buckets, **Résumé Optimizer** operates **ephemerally in-memory at the edge** via Cloudflare Workers. It executes a **Multi-Agent Vertex AI Pipeline**—running specialized critics in parallel over ATS keyword alignment, impact metrics, and vertical whitespace budget before synthesizing and compliance-auditing an editable, print-ready HTML rewrite.

---

## Key Technical & Architectural Features

- **Ephemeral Background Execution & Auto-Wipe:** Runs the multi-agent pipeline inside a per-job **Cloudflare Durable Object** alarm so mobile users can switch apps, lock their screen, or reopen the PWA and automatically resume their results. Raw résumé text is scrubbed immediately once processing finishes, and all temporary job state auto-wipes after 15 minutes (or immediately when clicking *Upload Another Résumé*).
- **Unified Cloudflare Worker (`resume.superjeffc.com`):** Serves both the installable PWA frontend (`./dist` Static Assets) and the `/api/*` backend from a single Cloudflare Worker bound to the `resume.superjeffc.com` custom domain.
- **Autonomous Multi-Agent Vertex AI Pipeline (`gemini-3.8-flash`):**
  - **Parallel Specialized Critics:** Evaluates résumé input concurrently across up to 3 specialized dimensions:
    1. **ATS & Keyword Matcher Agent:** Compares candidate experience against an optional target job description, identifying skill gaps and keyword alignment.
    2. **Grammar, Tone, & Impact Coach Agent:** Audits bullet points for active verbs, quantified engineering metrics, professional branding, and career progression.
    3. **Layout & Spacing Auditor Agent:** Evaluates layout density and recommends spacing adjustments for the calibrated page budget.
  - **Editor-in-Chief & Synthesis Agent:** Consolidates critic reports into an *Executive Resume Critique & Synthesis Report* and generates a self-contained, editable HTML rewrite.
  - **Compliance Auditor & Linter Agent (Self-Correction Loop):** Audits generated HTML against strict formatting and density rules (`<ul>`/`<li>` bullets, `#000000` body text with `#004b93` links, relative `em` scaling, zero fabrication). Automatically retries up to 3 passes with structured feedback if validation fails.
- **Resilient Scanned PDF & Image OCR Fallback:** Uses Cloudflare Workers AI `toMarkdown` for fast native extraction, automatically falling back to **Vertex AI Gemini Vision** multimodal transcription (and `/DCTDecode` JPEG stream extraction) for scanned PDFs and image uploads.
- **Interactive In-Browser Editor & Print-Ready PDF Export:** Outputs `contenteditable="true"` HTML with live link synchronization and dynamic binary-search print scaling.
- **Access Control:** Protected at the edge by Cloudflare Zero Trust Access (`email-personal` policy) with `workers.dev` and preview URLs disabled.

---

## System Architecture & Workflow

```mermaid
flowchart TD
    subgraph Client ["Client Layer (PWA Static Assets @ resume.superjeffc.com)"]
        UI["Tailwind CSS v4 Frontend + Service Worker"]
        PDF_EXPORT["Dynamic Print-to-PDF Engine"]
    end

    subgraph Edge ["Cloudflare Worker (superjeffc-resume)"]
        ROUTER["Worker Router & NDJSON Streamer"]
        INGESTION["In-Memory PDF & Image Parser (Workers AI toMarkdown)"]
        OCR_FALLBACK["Vertex AI Gemini Vision OCR Fallback"]
    end

    subgraph MultiAgent ["Multi-Agent Vertex AI Pipeline (gemini-3.8-flash)"]
        ATS_AGENT["ATS Keyword Matcher"]
        GRAMMAR_AGENT["Grammar & Impact Coach"]
        LAYOUT_AGENT["Layout & Spacing Auditor"]
        EDITOR_AGENT["Editor-in-Chief & HTML Synthesizer"]
        VALIDATOR["Compliance Auditor (Self-Correction Loop)"]
    end

    UI -->|"POST /api/ (Multipart Form, NDJSON)"| ROUTER
    ROUTER --> INGESTION
    INGESTION -->|"Scanned / Empty Text?"| OCR_FALLBACK
    INGESTION -->|"Raw Text + Job Description"| ATS_AGENT
    INGESTION -->|"Raw Text"| GRAMMAR_AGENT
    INGESTION -->|"Raw Text"| LAYOUT_AGENT
    OCR_FALLBACK --> ATS_AGENT
    OCR_FALLBACK --> GRAMMAR_AGENT
    OCR_FALLBACK --> LAYOUT_AGENT

    ATS_AGENT -->|"ATS Findings"| EDITOR_AGENT
    GRAMMAR_AGENT -->|"Impact Findings"| EDITOR_AGENT
    LAYOUT_AGENT -->|"Layout Findings"| EDITOR_AGENT

    EDITOR_AGENT -->|"Draft HTML + Critique"| VALIDATOR
    VALIDATOR -->|"PASS"| ROUTER
    VALIDATOR -->|"FAIL (Feedback Retry Loop)"| EDITOR_AGENT

    ROUTER -->|"NDJSON Stream / JSON Response"| UI
    UI -->|"Live Edit & Print"| PDF_EXPORT
```

---

## Technology Stack

| Layer | Technologies & Tools |
| :--- | :--- |
| **Runtime & Hosting** | Cloudflare Workers (V8 Isolates + Static Assets), TypeScript |
| **AI & LLM Services** | Google Cloud Vertex AI (`gemini-3.8-flash` via OAuth2/ADC/SA or API key), Cloudflare Workers AI (`toMarkdown`) |
| **Frontend UI & PWA** | HTML5, Tailwind CSS v4, `marked.js`, Web App Manifest & Service Worker (`/sw.js`) |
| **Security & Utilities** | Cloudflare Zero Trust Access, Web Crypto RS256 OAuth2 JWT signing |
| **Testing & CI/CD** | Vitest, TypeScript strict checking, GitHub Actions (`wrangler-action@v3`) |

---

## API Reference

### 1. Health Check

**`GET /api/health`** (or **`GET /health`**)

Returns Vertex AI configuration diagnostics (model, location, auth mode; never exposes credentials).

### 2. Evaluate Résumé

**`POST /api/`** (or **`POST /api/optimize`**)

Processes a PDF or image résumé and runs the multi-agent pipeline:
- **Default:** Extracts text immediately, starts an ephemeral background **Cloudflare Durable Object** job, and returns `202 Accepted` with `{ job_id, status: "processing", ... }`.
- **`GET /api/status/:jobId`:** Poll live subagent progress and retrieve the finished `{ critique, extractedTextLength, targetPageCount, model }`.
- **`DELETE /api/status/:jobId`:** Immediately purge ephemeral job state (also auto-wiped via alarm after 15 minutes).
- Pass `?stream=true` (or `Accept: application/x-ndjson`) for direct NDJSON streaming, or `?sync=true` for a direct synchronous JSON response.

#### Form-Data Parameters
| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `resume` (or `file`) | `File` (PDF/PNG/JPEG, max 5MB) | **Yes** | The binary résumé file to evaluate. |
| `jobDescription` | `string` | No | Optional job description text (max 10,000 chars) for ATS keyword matching. |

#### Example Request (cURL)
```bash
curl -X POST \
  -F "resume=@/path/to/resume.pdf" \
  -F "jobDescription=Looking for a Senior Systems Engineer proficient in Rust, C++, and Distributed Systems." \
  https://resume.superjeffc.com/api/
```

#### Example JSON Response
```json
{
  "critique": "# Executive Resume Critique & Synthesis Report\n\n### ATS Alignment & Keyword Match\n...\n\n=== REWRITTEN RESUME ===\n<div contenteditable=\"true\" style=\"...\">...</div>",
  "extractedTextLength": 2840,
  "targetPageCount": 1,
  "model": "gemini-3.8-flash"
}
```

---

## Local Development & Setup

### Prerequisites
- [Node.js](https://nodejs.org/) (v22 or higher)
- [npm](https://www.npmjs.com/)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/) (`npx wrangler`)

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/superjeffc/resume-optimizer.git
cd resume-optimizer
npm install
```

### 2. Configure Vertex AI Secrets

The Worker authenticates directly against Google Cloud Vertex AI (`aiplatform.googleapis.com`) using either:
- **`VERTEX_AI_CREDENTIALS_JSON`** *(recommended)*: GCP Service Account JSON or ADC `authorized_user` JSON.
- **`VERTEX_AI_API_KEY`**: Vertex AI Express API key.

Optional non-secret overrides in `wrangler.jsonc` (`vars`): `VERTEX_AI_MODEL` (default `gemini-3.8-flash`), `VERTEX_AI_LOCATION` (default `global`), `VERTEX_AI_PROJECT`.

Set the production secret via Wrangler:
```bash
npx wrangler secret put VERTEX_AI_CREDENTIALS_JSON < ~/.config/gcloud/application_default_credentials.json
```

### 3. Type-Check, Test, and Deploy
```bash
npm run cf-typegen
npm run type-check
npm test
npm run deploy
```

---

## Security & Privacy Commitments

- **Zero Data Retention:** No uploaded PDF or image file contents are written to disk, KV, database storage, or external logs.
- **Sandboxed Execution:** All document parsing and multi-agent orchestration occur ephemerally within Cloudflare Workers V8 isolates.
- **Strict Injection Protection:** Prompt templates isolate untrusted resume and job description inputs inside XML data tags.

---

## Copyright & License

**Copyright © 2026 Jeff Chan. All Rights Reserved.**

This repository and its source code are proprietary and protected under international copyright law. Unauthorized copying, distribution, modification, public display, or reuse of any portion of this codebase—in source or compiled form—without explicit written permission from the copyright holder is strictly prohibited.

---

<p align="center">
  Developed by <b>Jeff Chan</b> • <a href="https://github.com/superjeffc">@superjeffc</a>
</p>
