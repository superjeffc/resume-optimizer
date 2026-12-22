import {
  ClientInputError,
  executeOptimization,
  extractAndCalibrateResume,
} from "./pipeline";
import { ResumeJobDO } from "./resume-job-do";
import {
  getVertexAiConfig,
  getVertexAiDiagnostics,
  isVertexAiConfigured,
} from "./vertex-ai";

export { ResumeJobDO };
export {
  extractJpegsFromPdf,
  getNonEmptyPageCount,
  isLegibleResumeText,
  executeOptimization,
  runMultiAgentPipeline,
  type ProgressUpdate,
  type OptimizationResult,
} from "./pipeline";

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
const JOB_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function extractJobIdFromUrl(url: URL): string {
  const prefixes = ["/api/status/", "/status/", "/api/job/", "/job/"];
  let jobId = "";
  for (const prefix of prefixes) {
    if (url.pathname.startsWith(prefix)) {
      jobId = url.pathname.slice(prefix.length);
      break;
    }
  }
  if (!jobId) {
    jobId =
      url.searchParams.get("job_id") ||
      url.searchParams.get("jobId") ||
      url.searchParams.get("id") ||
      "";
  }
  try {
    return decodeURIComponent(jobId).trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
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
          backgroundJobs: Boolean(env.RESUME_JOBS),
          ...diagnostics,
        },
        diagnostics.configured ? 200 : 503,
        { "Cache-Control": "no-store" }
      );
    }

    // 3. Job status polling & manual purge endpoints (GET/DELETE /api/status/:jobId)
    const jobId = extractJobIdFromUrl(url);
    if (jobId && (request.method === "GET" || request.method === "DELETE")) {
      if (!JOB_ID_REGEX.test(jobId)) {
        return jsonResponse({ error: "Invalid job ID format." }, 400);
      }
      if (!env.RESUME_JOBS) {
        return jsonResponse({ error: "Background job runner is not configured." }, 503);
      }

      const stub = env.RESUME_JOBS.getByName(jobId);

      if (request.method === "DELETE") {
        await stub.purge();
        return jsonResponse({ purged: true, job_id: jobId }, 200, { "Cache-Control": "no-store" });
      }

      const jobStatus = await stub.getStatus();
      if (!jobStatus) {
        return jsonResponse(
          { error: "Job not found or expired." },
          404,
          { "Cache-Control": "no-store" }
        );
      }

      return jsonResponse(
        {
          job_id: jobStatus.jobId,
          ...jobStatus,
        },
        200,
        { "Cache-Control": "no-store" }
      );
    }

    // 4. Resume optimization endpoint: POST /api, /api/, /api/optimize, or /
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
        return jsonResponse({ error: "Invalid multipart/form-data request body." }, 400);
      }

      const jobDescriptionField = formData.get("jobDescription");
      const jobDescription =
        typeof jobDescriptionField === "string" ? jobDescriptionField.trim() : "";

      if (jobDescription.length > MAX_JOB_DESC_LENGTH) {
        return jsonResponse(
          {
            error: `Job description exceeds the maximum limit of ${MAX_JOB_DESC_LENGTH.toLocaleString()} characters.`,
          },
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
        (url.searchParams.get("stream") === "true" ||
          acceptHeader.includes("application/x-ndjson"));

      // Optional Mode A: Direct NDJSON Streaming (?stream=true or Accept: application/x-ndjson)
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
                ai: env.AI,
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

      // Optional Mode B: Synchronous JSON (?sync=true or fallback when DO binding unavailable)
      if (wantsSync || !env.RESUME_JOBS) {
        try {
          const result = await executeOptimization({
            ai: env.AI,
            vertexConfig,
            fileEntry,
            isPdf,
            jobDescription,
          });
          return jsonResponse(result, 200, { "Cache-Control": "no-store" });
        } catch (err: unknown) {
          if (err instanceof ClientInputError) {
            return jsonResponse({ error: err.message }, err.statusCode);
          }
          const message = err instanceof Error ? err.message : String(err);
          console.error("Optimization error:", message);
          return jsonResponse({ error: message }, 500);
        }
      }

      // Default Mode: Background Durable Object job (survives mobile tab switch / screen lock)
      try {
        const totalAgents = jobDescription ? 5 : 4;
        const { resumeMarkdown, targetPageCount } = await extractAndCalibrateResume({
          ai: env.AI,
          vertexConfig,
          fileEntry,
          isPdf,
          totalAgents,
        });

        const newJobId = crypto.randomUUID();
        const stub = env.RESUME_JOBS.getByName(newJobId);
        const initialStatus = await stub.startJob({
          jobId: newJobId,
          resumeMarkdown,
          jobDescription,
          targetPageCount,
          fileName: fileEntry.name || (isPdf ? "resume.pdf" : "resume.jpg"),
        });

        return jsonResponse(
          {
            job_id: newJobId,
            ...initialStatus,
          },
          202,
          { "Cache-Control": "no-store" }
        );
      } catch (err: unknown) {
        if (err instanceof ClientInputError) {
          return jsonResponse({ error: err.message }, err.statusCode);
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error("Failed to enqueue background optimization job:", message);
        return jsonResponse({ error: message }, 500);
      }
    }

    // 5. Serve static frontend assets for non-API GET/HEAD requests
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
          "POST /api/ (default: 202 background Durable Object job; ?stream=true for NDJSON; ?sync=true for direct JSON)",
          "GET /api/status/:jobId (poll background job status and retrieve finished result)",
          "DELETE /api/status/:jobId (immediately wipe ephemeral job state)",
          "GET /api/health (or /health)",
        ],
      },
      404
    );
  },
};
