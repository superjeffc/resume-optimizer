import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { clearVertexTokenCacheForTests } from "../src/vertex-ai";

const SAMPLE_RESUME_MD = `# Alex Rivera
Email: alex@example.com | GitHub: github.com/alexrivera | LinkedIn: linkedin.com/in/alexrivera

## Skills
Rust, TypeScript, Distributed Systems, Kubernetes, PostgreSQL

## Professional Experience
Senior Systems Engineer — CloudScale (2021 - Present)
- Architected edge proxy serving 120k RPS and cut p99 latency by 42%.
- Migrated telemetry pipeline to Rust, reducing memory usage by 60%.

## Education
B.S. Computer Science, Binghamton University (2018)`;

const VALID_REWRITTEN_HTML = `<div contenteditable="true" style="font-family: Arial, sans-serif; color: #000000; line-height: 1.35; padding: 0px 10px; box-sizing: border-box;">
  <div style="font-size: 1.8em; font-weight: bold;">Alex Rivera</div>
  <div><a href="mailto:alex@example.com" style="color: #004b93; text-decoration: none;">alex@example.com</a></div>
  <h2 style="font-size: 1.1em; color: #000000; margin-top: 0.7em;">Experience</h2>
  <ul style="list-style-type: disc; margin-left: 1.5em; padding-left: 0px; margin-top: 0.2em; margin-bottom: 0.2em;">
    <li>Architected edge proxy serving 120k RPS and cut p99 latency by 42%.</li>
  </ul>
  <h2 style="font-size: 1.1em; color: #000000; margin-top: 0.7em;">Education</h2>
  <div>B.S. Computer Science, Binghamton University (2018)</div>
</div>`;

function createMockEnv(overrides: Partial<Env> = {}): Env {
  return {
    AI: {
      toMarkdown: vi.fn(async () => [{ format: "markdown", data: SAMPLE_RESUME_MD }]),
    } as unknown as Ai,
    ASSETS: {
      fetch: vi.fn(async () => new Response("<html>index</html>", { status: 200 })),
    } as unknown as Fetcher,
    VERTEX_AI_MODEL: "gemini-3.8-flash",
    VERTEX_AI_LOCATION: "global",
    VERTEX_AI_API_KEY: "test-vertex-key",
    ...overrides,
  } as Env;
}

const mockCtx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;

describe("superjeffc-resume Worker", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearVertexTokenCacheForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("returns Vertex AI diagnostics on GET /api/health", async () => {
    const env = createMockEnv();
    const res = await worker.fetch(new Request("https://resume.superjeffc.com/api/health"), env, mockCtx);
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data).toMatchObject({
      status: "ok",
      service: "superjeffc-resume",
      provider: "vertex-ai",
      configured: true,
      authMode: "api_key",
      model: "gemini-3.8-flash",
      location: "global",
    });
  });

  it("delegates non-API GET requests to static ASSETS binding", async () => {
    const env = createMockEnv();
    const res = await worker.fetch(new Request("https://resume.superjeffc.com/"), env, mockCtx);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>index</html>");
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects POST /api/ with 503 when Vertex AI credentials are missing", async () => {
    const env = createMockEnv({ VERTEX_AI_API_KEY: undefined, VERTEX_AI_CREDENTIALS_JSON: undefined });
    const form = new FormData();
    form.append("resume", new File(["%PDF-1.4"], "resume.pdf", { type: "application/pdf" }));

    const res = await worker.fetch(
      new Request("https://resume.superjeffc.com/api/", { method: "POST", body: form }),
      env,
      mockCtx
    );
    expect(res.status).toBe(503);
  });

  it("streams NDJSON progress with parallel critics and validator self-correction loop", async () => {
    let validatorAttempts = 0;

    globalThis.fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const sys: string = body.systemInstruction?.parts?.[0]?.text ?? "";

      let reply = "";
      if (sys.includes("ATS (Applicant Tracking System)")) {
        reply = "- Strong Rust & Kubernetes keyword alignment.";
      } else if (sys.includes("grammar coach")) {
        reply = "- Strong quantified impact metrics (42%, 60%).";
      } else if (sys.includes("typography expert")) {
        reply = "- Compact single-page structure fits well.";
      } else if (sys.includes("Editor-in-Chief")) {
        reply = `# Executive Resume Critique & Synthesis Report\n\nGreat résumé.\n\n=== REWRITTEN RESUME ===\n${VALID_REWRITTEN_HTML}`;
      } else if (sys.includes("compliance auditor")) {
        validatorAttempts++;
        reply = validatorAttempts === 1 ? "1. Tighten margins slightly." : "PASS";
      } else {
        reply = "Unexpected prompt";
      }

      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const env = createMockEnv();
    const form = new FormData();
    form.append("resume", new File(["%PDF-1.4 mock"], "alex_resume.pdf", { type: "application/pdf" }));
    form.append("jobDescription", "Looking for Senior Systems Engineer skilled in Rust and Kubernetes.");

    const res = await worker.fetch(
      new Request("https://resume.superjeffc.com/api/", {
        method: "POST",
        headers: { Accept: "application/x-ndjson" },
        body: form,
      }),
      env,
      mockCtx
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");

    const rawText = await res.text();
    const events = rawText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const progressEvents = events.filter((e) => e.type === "progress");
    const completeEvent = events.find((e) => e.type === "complete");

    // Verify all 3 critics launched in parallel
    const parallelLaunch = progressEvents.find((e) => e.stage === "extraction_done");
    expect(parallelLaunch?.activeStages).toEqual(["ats", "grammar", "layout"]);

    // Verify progress percentages are strictly non-decreasing across revision passes
    const percents = progressEvents.map((e) => Number(e.percent));
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1]);
    }

    // Verify validator retried once then passed
    expect(validatorAttempts).toBe(2);
    expect(completeEvent).toBeDefined();
    expect(completeEvent?.model).toBe("gemini-3.8-flash");
    expect(completeEvent?.targetPageCount).toBe(1);
    expect(String(completeEvent?.critique)).toContain("=== REWRITTEN RESUME ===");
    expect(String(completeEvent?.critique)).toContain('contenteditable="true"');
  });

  it("falls back to Vertex AI Vision OCR when Workers AI toMarkdown returns blank scanned output", async () => {
    globalThis.fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const sys: string = body.systemInstruction?.parts?.[0]?.text ?? "";
      let reply = "";

      if (sys.includes("precision OCR document transcriber")) {
        reply = SAMPLE_RESUME_MD;
      } else if (sys.includes("Editor-in-Chief")) {
        reply = `# Executive Resume Critique & Synthesis Report\n\nOCR success.\n\n=== REWRITTEN RESUME ===\n${VALID_REWRITTEN_HTML}`;
      } else if (sys.includes("compliance auditor")) {
        reply = "PASS";
      } else {
        reply = "- Solid critique findings.";
      }

      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const env = createMockEnv({
      AI: {
        toMarkdown: vi.fn(async () => [{ format: "markdown", data: "" }]),
      } as unknown as Ai,
    });

    const form = new FormData();
    form.append("resume", new File(["fake-scanned-pdf-bytes"], "scan.pdf", { type: "application/pdf" }));

    const res = await worker.fetch(
      new Request("https://resume.superjeffc.com/api/", { method: "POST", body: form }),
      env,
      mockCtx
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.targetPageCount).toBe(1);
    expect(Number(json.extractedTextLength)).toBeGreaterThan(150);
    expect(String(json.critique)).toContain("Binghamton University");
  });
});
