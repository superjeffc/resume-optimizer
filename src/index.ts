import {
  getAtsSystemPrompt,
  getAtsUserPrompt,
  getGrammarSystemPrompt,
  getGrammarUserPrompt,
  getLayoutSystemPrompt,
  getLayoutUserPrompt,
  getEditorSystemPrompt,
  getEditorUserPrompt,
  getValidatorSystemPrompt,
  getValidatorUserPrompt,
} from "./prompts";
import {
  callVertexGeminiText,
  extractResumeMarkdownWithVertexAi,
  getVertexAiConfig,
  getVertexAiDiagnostics,
  isVertexAiConfigured,
  type VertexAiConfig,
} from "./vertex-ai";

interface SecretEnv {
  VERTEX_AI_CREDENTIALS_JSON?: string;
  VERTEX_AI_API_KEY?: string;
  VERTEX_AI_PROJECT?: string;
}

declare global {
  namespace Cloudflare {
    interface Env extends SecretEnv {}
  }
  interface Env extends SecretEnv {}
}

const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_JOB_DESC_LENGTH = 10_000;
const STREAM_KEEPALIVE_INTERVAL_MS = 12_000;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Access-Control-Max-Age": "86400",
};

const RESUME_KEYWORDS = [
  "experience",
  "work",
  "employment",
  "history",
  "professional",
  "education",
  "university",
  "college",
  "school",
  "academic",
  "skills",
  "technologies",
  "tools",
  "languages",
  "contact",
  "email",
  "phone",
  "address",
  "linkedin",
  "github",
  "projects",
  "summary",
];

const DELIMITER_REGEX = /(?:#|\*|_)*\s*={3,}\s*REWRITTEN RESUME\s*={3,}\s*(?:#|\*|_)*/i;

class ClientInputError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 422) {
    super(message);
    this.name = "ClientInputError";
    this.statusCode = statusCode;
  }
}

export interface ProgressUpdate {
  stage: string;
  completedAgents: number;
  totalAgents: number;
  activeStages?: string[];
  completedStages?: string[];
  agentName?: string;
  message: string;
  percent: number;
}

export interface OptimizationResult {
  critique: string;
  extractedTextLength: number;
  targetPageCount: number;
  model: string;
}

// Helper to find index of a byte array inside another byte array
function indexOfBytes(arr: Uint8Array, subarr: Uint8Array, start = 0): number {
  const limit = arr.length - subarr.length;
  for (let i = start; i <= limit; i++) {
    let match = true;
    for (let j = 0; j < subarr.length; j++) {
      if (arr[i + j] !== subarr[j]) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  return -1;
}

// Extract raw JPEG bytes from PDF /DCTDecode streams for scanned PDF OCR fallback
export function extractJpegsFromPdf(pdfBuffer: ArrayBuffer): Uint8Array<ArrayBuffer>[] {
  const view = new Uint8Array(pdfBuffer);
  const jpegs: Uint8Array<ArrayBuffer>[] = [];

  const searchBytes = new TextEncoder().encode("/DCTDecode");
  const streamBytes = new TextEncoder().encode("stream");
  const endstreamBytes = new TextEncoder().encode("endstream");

  let pos = 0;
  while (true) {
    const dctIndex = indexOfBytes(view, searchBytes, pos);
    if (dctIndex === -1) break;

    const streamIndex = indexOfBytes(view, streamBytes, dctIndex);
    if (streamIndex === -1 || streamIndex - dctIndex > 1000) {
      pos = dctIndex + searchBytes.length;
      continue;
    }

    let streamStart = streamIndex + 6;
    if (view[streamStart] === 13) streamStart++; // \r
    if (view[streamStart] === 10) streamStart++; // \n

    const endstreamIndex = indexOfBytes(view, endstreamBytes, streamStart);
    if (endstreamIndex === -1) break;

    const jpegBytes = view.slice(streamStart, endstreamIndex);

    if (jpegBytes[0] === 0xff && jpegBytes[1] === 0xd8) {
      jpegs.push(jpegBytes);
    }

    pos = endstreamIndex + 9;
  }

  return jpegs;
}

// Inspect document markdown structure and count pages that actually contain non-empty text content
export function getNonEmptyPageCount(resumeMarkdown: string): number {
  const pages = resumeMarkdown.split(/(?:###\s*Page\s+\d+|---\s*PAGE\s+\d+\s*---)/i);
  if (pages.length <= 1) {
    return resumeMarkdown.trim().length > 100 ? 1 : 0;
  }
  let nonEmptyCount = 0;
  for (let i = 1; i < pages.length; i++) {
    const pageText = pages[i].trim();
    const cleaned = pageText.replace(/[#\-\*\s\n\r]/g, "");
    const minChars = i === 1 ? 50 : 150;
    if (cleaned.length > minChars) {
      nonEmptyCount++;
    }
  }
  return nonEmptyCount > 0 ? nonEmptyCount : 1;
}

export function isLegibleResumeText(text: string): {
  valid: boolean;
  isParserWarning: boolean;
  hasResumeKeywords: boolean;
} {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const isParserWarning =
    lower.includes("empty of text content") ||
    lower.includes("no text found") ||
    lower.includes("keyword gap");
  const hasResumeKeywords = RESUME_KEYWORDS.some((keyword) => lower.includes(keyword));
  const valid = trimmed.length >= 150 && !isParserWarning && hasResumeKeywords;
  return { valid, isParserWarning, hasResumeKeywords };
}

function cleanHtmlBlock(rawHtml: string): string {
  return rawHtml
    .trim()
    .replace(/^```(?:html)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function inferImageMimeType(fileEntry: File): string {
  if (fileEntry.type && fileEntry.type.startsWith("image/")) {
    return fileEntry.type;
  }
  const lower = (fileEntry.name || "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}

function parsePdfPageCountMetadata(pdfBuffer: ArrayBuffer): number {
  try {
    const decoder = new TextDecoder("ascii");
    const text = decoder.decode(new Uint8Array(pdfBuffer));
    const pagesMatches = [...text.matchAll(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/g)];
    if (pagesMatches.length > 0) {
      let pagesVal = 1;
      for (const match of pagesMatches) {
        const count = parseInt(match[1], 10);
        if (count > 0 && count < 20) {
          pagesVal = count;
        }
      }
      return pagesVal;
    }
    const pageMatches = text.match(/\/Type\s*\/Page\b/g);
    if (pageMatches && pageMatches.length > 0 && pageMatches.length < 20) {
      return pageMatches.length;
    }
  } catch (pdfErr) {
    console.warn("Failed to parse PDF binary page count:", pdfErr);
  }
  return 1;
}

function extractConversionMarkdown(result: ConversionResponse | undefined): string {
  if (!result) return "";
  if (result.format === "markdown") {
    return result.data || "";
  }
  if (result.format === "error") {
    console.warn("Workers AI toMarkdown returned error:", result.error);
  }
  return "";
}

async function extractAndCalibrateResume(params: {
  env: Env;
  vertexConfig: VertexAiConfig;
  fileEntry: File;
  isPdf: boolean;
  totalAgents: number;
  onProgress?: (update: ProgressUpdate) => Promise<void>;
  signal?: AbortSignal;
}): Promise<{ resumeMarkdown: string; targetPageCount: number }> {
  const { env, vertexConfig, fileEntry, isPdf, totalAgents, onProgress, signal } = params;

  if (onProgress) {
    await onProgress({
      stage: "extraction",
      completedAgents: 0,
      totalAgents,
      activeStages: ["extraction"],
      completedStages: [],
      message: "Extracting text and document structure...",
      percent: 10,
    });
  }

  const fileBuffer = await fileEntry.arrayBuffer();
  const mimeType = isPdf ? "application/pdf" : inferImageMimeType(fileEntry);
  const fileBlob = new Blob([fileBuffer], { type: mimeType });
  let metadataPageCount = isPdf ? parsePdfPageCountMetadata(fileBuffer) : 1;

  // 1. Primary fast native conversion via Workers AI toMarkdown
  let resumeMarkdown = "";
  if (env.AI && typeof env.AI.toMarkdown === "function") {
    try {
      const conversionResult = await env.AI.toMarkdown([
        {
          name: fileEntry.name || (isPdf ? "resume.pdf" : "resume.jpg"),
          blob: fileBlob,
        },
      ]);
      resumeMarkdown = extractConversionMarkdown(conversionResult?.[0]);
    } catch (convErr) {
      console.warn("Workers AI toMarkdown failed; will try Gemini Vision fallback:", convErr);
    }
  }

  let check = isLegibleResumeText(resumeMarkdown);

  // 2. Multimodal OCR fallback via Vertex AI Gemini Vision (handles scanned PDFs & images cleanly)
  if (!check.valid) {
    if (onProgress) {
      await onProgress({
        stage: "ocr",
        completedAgents: 0,
        totalAgents,
        activeStages: ["extraction"],
        completedStages: [],
        message: "Scanned document or image detected. Running Gemini Vision OCR...",
        percent: 15,
      });
    }

    try {
      const visionMarkdown = await extractResumeMarkdownWithVertexAi({
        config: vertexConfig,
        fileBuffer,
        mimeType,
        signal,
      });
      const visionCheck = isLegibleResumeText(visionMarkdown);
      if (visionCheck.valid) {
        resumeMarkdown = visionMarkdown;
        check = visionCheck;
      }
    } catch (visionErr) {
      console.warn("Vertex AI Vision OCR fallback failed:", visionErr);
    }
  }

  // 3. Secondary scanned-PDF JPEG stream fallback via Workers AI toMarkdown
  if (!check.valid && isPdf && env.AI && typeof env.AI.toMarkdown === "function") {
    try {
      const jpegs = extractJpegsFromPdf(fileBuffer);
      if (jpegs.length > 0) {
        let concatenatedOcr = "";
        const pagesToOcr = Math.min(jpegs.length, 3);
        for (let p = 0; p < pagesToOcr; p++) {
          const imgBlob = new Blob([jpegs[p]], { type: "image/jpeg" });
          const ocrResult = await env.AI.toMarkdown([
            {
              name: `scanned_page_${p + 1}.jpg`,
              blob: imgBlob,
            },
          ]);
          const pageText = extractConversionMarkdown(ocrResult?.[0]);
          if (pageText.trim().length > 50) {
            concatenatedOcr += `\n\n--- PAGE ${p + 1} ---\n\n` + pageText;
          }
        }
        const ocrCheck = isLegibleResumeText(concatenatedOcr);
        if (ocrCheck.valid) {
          resumeMarkdown = concatenatedOcr;
          check = ocrCheck;
        }
      }
    } catch (ocrErr) {
      console.warn("Scanned PDF JPEG OCR fallback failed:", ocrErr);
    }
  }

  if (!check.valid) {
    const errorMsg =
      isPdf || check.isParserWarning || !check.hasResumeKeywords
        ? "Could not extract legible résumé text from the uploaded file. Please upload a clear PDF or high-resolution PNG/JPEG image of your résumé."
        : "Failed to extract legible text from the uploaded file.";
    throw new ClientInputError(errorMsg, 422);
  }

  // Page budget calibration
  const activePages = getNonEmptyPageCount(resumeMarkdown);
  let targetPageCount = activePages || metadataPageCount || 1;
  const charCount = resumeMarkdown.length;
  if (targetPageCount === 1) {
    if (charCount > 5800) targetPageCount = 2;
    if (charCount > 11000) targetPageCount = 3;
  }

  return { resumeMarkdown, targetPageCount };
}

export async function executeOptimization(params: {
  env: Env;
  vertexConfig: VertexAiConfig;
  fileEntry: File;
  isPdf: boolean;
  jobDescription: string;
  onProgress?: (update: ProgressUpdate) => Promise<void>;
  signal?: AbortSignal;
}): Promise<OptimizationResult> {
  const { env, vertexConfig, fileEntry, isPdf, jobDescription, onProgress, signal } = params;
  const hasJobDesc = Boolean(jobDescription.trim());
  const totalAgents = hasJobDesc ? 5 : 4;

  let maxPercent = 0;
  const emitProgress = async (update: ProgressUpdate): Promise<void> => {
    maxPercent = Math.max(maxPercent, update.percent);
    if (onProgress) {
      await onProgress({
        ...update,
        percent: maxPercent,
      });
    }
  };

  const { resumeMarkdown, targetPageCount } = await extractAndCalibrateResume({
    env,
    vertexConfig,
    fileEntry,
    isPdf,
    totalAgents,
    onProgress: emitProgress,
    signal,
  });

  const pageLabel = targetPageCount === 1 ? "SINGLE PAGE" : `${targetPageCount} PAGES`;
  const completedStages = new Set<string>(["extraction"]);
  const activeStages = new Set<string>(
    hasJobDesc ? ["ats", "grammar", "layout"] : ["grammar", "layout"]
  );
  let completedAgents = 0;

  await emitProgress({
    stage: "extraction_done",
    completedAgents: 0,
    totalAgents,
    activeStages: Array.from(activeStages),
    completedStages: Array.from(completedStages),
    message: `Calibrated (${pageLabel} target). Launching ${activeStages.size} specialized Vertex AI critic agents in parallel...`,
    percent: 20,
  });

  // 1. Run independent specialized critic agents IN PARALLEL via Vertex AI Gemini
  let atsFeedback = "";
  let grammarFeedback = "";
  let layoutFeedback = "";
  let activeModel = vertexConfig.model || "gemini-3.8-flash";

  const totalCritics = activeStages.size;
  const markCriticDone = async (id: string, agentName: string): Promise<void> => {
    activeStages.delete(id);
    completedStages.add(id);
    completedAgents = Array.from(completedStages).filter((s) => s !== "extraction").length;
    const criticProgress = 20 + Math.round((completedAgents / totalCritics) * 48);
    await emitProgress({
      stage: `${id}_done`,
      completedAgents,
      totalAgents,
      activeStages: Array.from(activeStages),
      completedStages: Array.from(completedStages),
      agentName,
      message: `${agentName} finished (${completedAgents}/${totalAgents} subagents complete).`,
      percent: Math.min(68, criticProgress),
    });
  };

  const criticTasks: Array<Promise<void>> = [];

  if (hasJobDesc) {
    criticTasks.push(
      (async () => {
        const res = await callVertexGeminiText({
          config: vertexConfig,
          systemInstruction: getAtsSystemPrompt(),
          userPrompt: getAtsUserPrompt(resumeMarkdown, jobDescription),
          maxOutputTokens: 2048,
          thinkingLevel: "LOW",
          signal,
        });
        atsFeedback = res.text;
        activeModel = res.model;
        await markCriticDone("ats", "ATS & Keyword Matcher");
      })()
    );
  }

  criticTasks.push(
    (async () => {
      const res = await callVertexGeminiText({
        config: vertexConfig,
        systemInstruction: getGrammarSystemPrompt(),
        userPrompt: getGrammarUserPrompt(resumeMarkdown),
        maxOutputTokens: 2048,
        thinkingLevel: "LOW",
        signal,
      });
      grammarFeedback = res.text;
      activeModel = res.model;
      await markCriticDone("grammar", "Grammar, Tone & Impact Coach");
    })()
  );

  criticTasks.push(
    (async () => {
      const res = await callVertexGeminiText({
        config: vertexConfig,
        systemInstruction: getLayoutSystemPrompt(pageLabel),
        userPrompt: getLayoutUserPrompt(resumeMarkdown),
        maxOutputTokens: 2048,
        thinkingLevel: "LOW",
        signal,
      });
      layoutFeedback = res.text;
      activeModel = res.model;
      await markCriticDone("layout", "Layout & Spacing Auditor");
    })()
  );

  await Promise.all(criticTasks);

  // Combine specialized critiques
  let compositeCritiques = `### Grammar, Tone, and Impact Feedback\n${grammarFeedback}\n\n### Formatting and Layout Feedback\n${layoutFeedback}`;
  if (atsFeedback) {
    compositeCritiques = `### ATS Alignment and Keyword Feedback\n${atsFeedback}\n\n` + compositeCritiques;
  }

  // 2. Self-Correction Loop (Editor-in-Chief + Compliance Auditor Validator)
  let validationFeedback = "";
  let attempts = 0;
  const maxAttempts = 3;
  let finalHtml = "";
  let finalCritique = "";

  while (attempts < maxAttempts) {
    attempts++;

    if (attempts > 1) {
      completedStages.delete("editor");
      completedStages.delete("validator");
      completedAgents = Array.from(completedStages).filter((s) => s !== "extraction").length;
    }

    await emitProgress({
      stage: "editor",
      completedAgents,
      totalAgents,
      activeStages: ["editor"],
      completedStages: Array.from(completedStages),
      agentName: "Editor-in-Chief & Synthesis Agent",
      message:
        attempts === 1
          ? "Editor-in-Chief: Synthesizing critiques and drafting rewritten résumé..."
          : `Editor-in-Chief: Refining draft based on validation audit (Pass ${attempts})...`,
      percent: Math.min(92, 74 + (attempts - 1) * 6),
    });

    const editorRes = await callVertexGeminiText({
      config: vertexConfig,
      systemInstruction: getEditorSystemPrompt(pageLabel),
      userPrompt: getEditorUserPrompt(
        resumeMarkdown,
        jobDescription,
        compositeCritiques,
        validationFeedback
      ),
      maxOutputTokens: 8192,
      thinkingLevel: "MEDIUM",
      signal,
    });
    activeModel = editorRes.model;

    const parts = editorRes.text.split(DELIMITER_REGEX);
    const critiquePart = parts[0]?.trim() || "";
    const htmlPart = parts[1] ? cleanHtmlBlock(parts[1]) : "";

    finalCritique = critiquePart;
    finalHtml = htmlPart;

    completedStages.add("editor");
    completedAgents = Array.from(completedStages).filter((s) => s !== "extraction").length;

    await emitProgress({
      stage: "editor_done",
      completedAgents,
      totalAgents,
      activeStages: [],
      completedStages: Array.from(completedStages),
      agentName: "Editor-in-Chief & Synthesis Agent",
      message:
        attempts === 1
          ? `Editor-in-Chief finished initial draft (${completedAgents}/${totalAgents} subagents complete).`
          : `Editor-in-Chief finished revision pass ${attempts} (${completedAgents}/${totalAgents} subagents complete).`,
      percent: Math.min(94, 84 + (attempts - 1) * 4),
    });

    if (!finalHtml) {
      validationFeedback =
        "Validation Error: Could not find '=== REWRITTEN RESUME ===' delimiter or the HTML block is empty.";
      continue;
    }

    await emitProgress({
      stage: "validator",
      completedAgents,
      totalAgents,
      activeStages: ["validator"],
      completedStages: Array.from(completedStages),
      agentName: "Compliance Auditor & Validator",
      message: `Compliance Auditor: Auditing HTML draft against ATS & layout rules (Pass ${attempts})...`,
      percent: Math.min(98, 88 + (attempts - 1) * 4),
    });

    const auditRes = await callVertexGeminiText({
      config: vertexConfig,
      systemInstruction: getValidatorSystemPrompt(pageLabel),
      userPrompt: getValidatorUserPrompt(finalHtml),
      maxOutputTokens: 1024,
      thinkingLevel: "LOW",
      signal,
    });
    const auditResult = auditRes.text.trim();

    if (/^PASS\b/i.test(auditResult) && auditResult.length <= 16) {
      completedStages.add("validator");
      completedAgents = Array.from(completedStages).filter((s) => s !== "extraction").length;
      await emitProgress({
        stage: "validator_done",
        completedAgents,
        totalAgents,
        activeStages: [],
        completedStages: Array.from(completedStages),
        agentName: "Compliance Auditor & Validator",
        message: `Compliance audit passed! (${completedAgents}/${totalAgents} subagents complete). Finalizing...`,
        percent: 100,
      });
      break;
    } else {
      console.warn(`Validation failed on attempt ${attempts}: ${auditResult.slice(0, 200)}`);
      validationFeedback = auditResult;
    }
  }

  const critique = `${finalCritique}\n\n=== REWRITTEN RESUME ===\n${finalHtml}`;
  if (!critique.trim()) {
    throw new Error("Empty critique returned from evaluation loop.");
  }

  return {
    critique,
    extractedTextLength: resumeMarkdown.length,
    targetPageCount,
    model: activeModel,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const cleanPath = url.pathname.replace(/\/+$/, "") || "/";

    // 1. Handle CORS Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 2. Health check endpoint
    if (request.method === "GET" && (cleanPath === "/health" || cleanPath === "/api/health")) {
      const diagnostics = getVertexAiDiagnostics(getVertexAiConfig(env));
      return jsonResponse(
        {
          status: diagnostics.configured ? "ok" : "misconfigured",
          service: "superjeffc-resume",
          provider: "vertex-ai",
          ...diagnostics,
        },
        diagnostics.configured ? 200 : 503
      );
    }

    // 3. Resume optimization endpoint: POST /api, /api/, /api/optimize, or /
    const optimizePaths = new Set(["/", "/api", "/api/optimize"]);
    if (request.method === "POST" && optimizePaths.has(cleanPath)) {
      const vertexConfig = getVertexAiConfig(env);
      if (!isVertexAiConfigured(vertexConfig)) {
        return jsonResponse(
          {
            error:
              "Vertex AI is not configured on this Worker. Set VERTEX_AI_CREDENTIALS_JSON or VERTEX_AI_API_KEY.",
          },
          503
        );
      }

      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return jsonResponse(
          { error: "Invalid multipart/form-data request body." },
          400
        );
      }

      const jobDescriptionField = formData.get("jobDescription");
      const jobDescription =
        typeof jobDescriptionField === "string" ? jobDescriptionField.trim() : "";

      if (jobDescription.length > MAX_JOB_DESC_LENGTH) {
        return jsonResponse(
          { error: `Job description exceeds the maximum limit of ${MAX_JOB_DESC_LENGTH.toLocaleString()} characters.` },
          400
        );
      }

      let fileEntry: File | null = null;
      for (const [, value] of formData.entries()) {
        if (value instanceof File) {
          fileEntry = value;
          break;
        }
      }

      if (!fileEntry) {
        return jsonResponse(
          { error: "No résumé file found in the multipart/form-data payload." },
          400
        );
      }

      if (fileEntry.size > MAX_FILE_SIZE_BYTES) {
        return jsonResponse(
          { error: "File size exceeds the 5MB limit. Please upload a smaller file." },
          413
        );
      }

      const fileType = fileEntry.type || "";
      const fileName = (fileEntry.name || "").toLowerCase();
      const isPdf = fileType === "application/pdf" || fileName.endsWith(".pdf");
      const isImage =
        fileType.startsWith("image/") ||
        fileName.endsWith(".png") ||
        fileName.endsWith(".jpg") ||
        fileName.endsWith(".jpeg") ||
        fileName.endsWith(".webp");

      if (!isPdf && !isImage) {
        return jsonResponse(
          { error: "Unsupported file format. Please upload a PDF or a PNG/JPEG image." },
          400
        );
      }

      const acceptHeader = request.headers.get("accept") || "";
      const wantsSync = url.searchParams.get("sync") === "true";
      const wantsStream =
        !wantsSync &&
        (acceptHeader.includes("application/x-ndjson") ||
          url.searchParams.get("stream") === "true");

      if (wantsStream) {
        const encoder = new TextEncoder();
        const abortController = new AbortController();

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let closed = false;
            const sendEvent = (payload: Record<string, unknown>): void => {
              if (closed || abortController.signal.aborted) return;
              try {
                controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
              } catch {
                closed = true;
              }
            };

            const keepaliveTimer = setInterval(() => {
              sendEvent({ type: "ping", ts: Date.now() });
            }, STREAM_KEEPALIVE_INTERVAL_MS);

            try {
              const result = await executeOptimization({
                env,
                vertexConfig,
                fileEntry,
                isPdf,
                jobDescription,
                signal: abortController.signal,
                onProgress: async (update) => {
                  sendEvent({ type: "progress", ...update });
                },
              });

              sendEvent({ type: "complete", ...result });
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              console.error("Streaming optimization error:", message);
              sendEvent({ type: "error", error: message });
            } finally {
              clearInterval(keepaliveTimer);
              if (!closed) {
                closed = true;
                try {
                  controller.close();
                } catch {
                  // Stream already closed by client disconnect
                }
              }
            }
          },
          cancel() {
            abortController.abort();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
          },
        });
      }

      // Direct JSON response mode (for curl / API clients / ?sync=true)
      try {
        const result = await executeOptimization({
          env,
          vertexConfig,
          fileEntry,
          isPdf,
          jobDescription,
        });
        return jsonResponse(result, 200);
      } catch (err: unknown) {
        if (err instanceof ClientInputError) {
          return jsonResponse({ error: err.message }, err.statusCode);
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error("Optimization error:", message);
        return jsonResponse({ error: message }, 500);
      }
    }

    // 4. Serve static frontend assets for non-API GET/HEAD requests
    const isApiRoute =
      cleanPath === "/api" ||
      cleanPath.startsWith("/api/") ||
      cleanPath === "/health" ||
      cleanPath.startsWith("/status/") ||
      cleanPath.startsWith("/job/");

    if (!isApiRoute && (request.method === "GET" || request.method === "HEAD") && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    if (optimizePaths.has(cleanPath) && request.method !== "POST") {
      return jsonResponse(
        { error: `Method Not Allowed. Expected POST, received ${request.method}.` },
        405
      );
    }

    return jsonResponse(
      {
        error: "Not Found",
        method: request.method,
        path: url.pathname,
        supportedRoutes: [
          "POST /api/ (multipart/form-data; Accept: application/x-ndjson for live progress stream, or JSON)",
          "GET /api/health (or /health)",
        ],
      },
      404
    );
  },
};
