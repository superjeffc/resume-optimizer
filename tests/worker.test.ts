import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { ResumeJobDO } from "../src/index";
import { JOB_RETENTION_TTL_MS, type ResumeJobStatus } from "../src/resume-job-do";
import { clearVertexTokenCacheForTests } from "../src/vertex-ai";
import {
  consumeVertexDailyQuota,
  readVertexDailyQuotaStatus,
  refundVertexDailyQuota,
  VERTEX_QUOTA_DO_NAME,
  type SqlStorageLike,
} from "../src/vertex-quota";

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

function createMockDurableObjectState() {
  let schemaVersion = 0;
  let jobRow: Record<string, unknown> | null = null;
  const quotaRows = new Map<string, { used: number; updated_at: number }>();
  let scheduledAlarm: number | null = null;
  let deleteAllCalls = 0;

  const sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const normalized = query.replace(/\s+/g, " ").trim();

      if (normalized.startsWith("CREATE TABLE IF NOT EXISTS _sql_schema_migrations")) {
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.includes("COALESCE(MAX(id), 0) as version")) {
        return {
          toArray: () => [{ version: schemaVersion }],
          one: () => ({ version: schemaVersion }),
        };
      }
      if (normalized.includes("CREATE TABLE IF NOT EXISTS job_state")) {
        schemaVersion = Math.max(schemaVersion, 1);
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.includes("CREATE TABLE IF NOT EXISTS vertex_daily_quota")) {
        schemaVersion = Math.max(schemaVersion, 2);
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("SELECT day_key FROM vertex_daily_quota LIMIT 1")) {
        const firstKey = quotaRows.keys().next().value;
        return {
          toArray: () => (firstKey ? [{ day_key: firstKey }] : []),
          one: () => (firstKey ? { day_key: firstKey } : undefined),
        };
      }
      if (normalized.startsWith("SELECT used FROM vertex_daily_quota WHERE day_key = ?")) {
        const hit = quotaRows.get(String(bindings[0]));
        return {
          toArray: () => (hit ? [{ used: hit.used }] : []),
          one: () => (hit ? { used: hit.used } : undefined),
        };
      }
      if (normalized.startsWith("INSERT INTO vertex_daily_quota")) {
        const dayKey = String(bindings[0]);
        const updatedAt = Number(bindings[1]);
        const existing = quotaRows.get(dayKey);
        quotaRows.set(dayKey, {
          used: (existing?.used ?? 0) + 1,
          updated_at: updatedAt,
        });
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("DELETE FROM vertex_daily_quota WHERE updated_at < ?")) {
        const cutoff = Number(bindings[0]);
        for (const [k, v] of quotaRows.entries()) {
          if (v.updated_at < cutoff) quotaRows.delete(k);
        }
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("UPDATE vertex_daily_quota")) {
        const updatedAt = Number(bindings[0]);
        const dayKey = String(bindings[1]);
        const existing = quotaRows.get(dayKey);
        if (existing) {
          quotaRows.set(dayKey, {
            used: Math.max(0, existing.used - 1),
            updated_at: updatedAt,
          });
        }
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("SELECT * FROM job_state")) {
        return {
          toArray: () => (jobRow ? [{ ...jobRow }] : []),
          one: () => (jobRow ? { ...jobRow } : undefined),
        };
      }
      if (normalized.startsWith("INSERT OR REPLACE INTO job_state")) {
        const [
          job_id,
          status,
          stage,
          completed_agents,
          total_agents,
          active_stages,
          completed_stages,
          percent,
          message,
          target_page_count,
          extracted_text_length,
          file_name,
          has_job_description,
          resume_markdown,
          job_description,
          created_at,
          updated_at,
        ] = bindings;
        jobRow = {
          id: 1,
          job_id,
          status,
          stage,
          completed_agents,
          total_agents,
          active_stages,
          completed_stages,
          percent,
          message,
          target_page_count,
          extracted_text_length,
          file_name,
          has_job_description,
          resume_markdown,
          job_description,
          result_json: null,
          error_text: null,
          created_at,
          updated_at,
          expires_at: null,
        };
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("UPDATE job_state SET status = 'processing', updated_at = ?")) {
        if (jobRow) {
          jobRow.status = "processing";
          jobRow.updated_at = bindings[0];
        }
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("UPDATE job_state SET status = 'processing', stage = ?")) {
        if (jobRow) {
          jobRow.status = "processing";
          jobRow.stage = bindings[0];
          jobRow.completed_agents = bindings[1];
          jobRow.total_agents = bindings[2];
          jobRow.active_stages = bindings[3];
          jobRow.completed_stages = bindings[4];
          jobRow.percent = Math.max(Number(jobRow.percent || 0), Number(bindings[5]));
          jobRow.message = bindings[6];
          jobRow.updated_at = bindings[7];
        }
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("UPDATE job_state SET status = 'complete'")) {
        if (jobRow) {
          jobRow.status = "complete";
          jobRow.stage = "validator_done";
          jobRow.completed_agents = jobRow.total_agents;
          jobRow.active_stages = "[]";
          jobRow.completed_stages = bindings[0];
          jobRow.percent = 100;
          jobRow.message = "Optimization complete!";
          jobRow.resume_markdown = "";
          jobRow.job_description = "";
          jobRow.result_json = bindings[1];
          jobRow.error_text = null;
          jobRow.updated_at = bindings[2];
          jobRow.expires_at = bindings[3];
        }
        return { toArray: () => [], one: () => ({}) };
      }
      if (normalized.startsWith("UPDATE job_state SET status = 'error'")) {
        if (jobRow) {
          jobRow.status = "error";
          jobRow.active_stages = "[]";
          jobRow.message = bindings[0];
          jobRow.resume_markdown = "";
          jobRow.job_description = "";
          jobRow.error_text = bindings[1];
          jobRow.updated_at = bindings[2];
          jobRow.expires_at = bindings[3];
        }
        return { toArray: () => [], one: () => ({}) };
      }
      throw new Error(`Unhandled SQL in mock: ${normalized}`);
    },
  };

  const state = {
    blockConcurrencyWhile: async (fn: () => Promise<void>) => {
      await fn();
    },
    storage: {
      sql,
      setAlarm: vi.fn(async (ts: number) => {
        scheduledAlarm = ts;
      }),
      getAlarm: vi.fn(async () => scheduledAlarm),
      deleteAlarm: vi.fn(async () => {
        scheduledAlarm = null;
      }),
      deleteAll: vi.fn(async () => {
        deleteAllCalls++;
        jobRow = null;
        schemaVersion = 0;
        scheduledAlarm = null;
      }),
    },
  } as unknown as DurableObjectState;

  return {
    state,
    getJobRow: () => jobRow,
    getScheduledAlarm: () => scheduledAlarm,
    getDeleteAllCalls: () => deleteAllCalls,
  };
}

function createMockEnv(
  overrides: Partial<Omit<Env, "VERTEX_DAILY_JOB_CAP">> & { VERTEX_DAILY_JOB_CAP?: string } = {}
): Env {
  const jobs = new Map<string, ResumeJobStatus>();
  const quotaDo = createMockDurableObjectState();
  const quotaSql = quotaDo.state.storage.sql as unknown as SqlStorageLike;

  const mockNamespace = {
    getByName: vi.fn((name: string) => ({
      startJob: vi.fn(async (input: {
        jobId: string;
        resumeMarkdown: string;
        jobDescription: string;
        targetPageCount: number;
        fileName: string;
      }) => {
        const hasJobDesc = Boolean(input.jobDescription.trim());
        const status: ResumeJobStatus = {
          jobId: name,
          status: "processing",
          stage: "extraction_done",
          completedAgents: 0,
          totalAgents: hasJobDesc ? 5 : 4,
          activeStages: hasJobDesc ? ["ats", "grammar", "layout"] : ["grammar", "layout"],
          completedStages: ["extraction"],
          percent: 20,
          message: "Queued for background evaluation",
          targetPageCount: input.targetPageCount,
          extractedTextLength: input.resumeMarkdown.length,
          fileName: input.fileName,
          hasJobDescription: hasJobDesc,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          expiresAt: null,
        };
        jobs.set(name, status);
        return status;
      }),
      getStatus: vi.fn(async () => jobs.get(name) ?? null),
      purge: vi.fn(async () => {
        jobs.delete(name);
        return { purged: true };
      }),
      consumeVertexJobQuota: vi.fn(async (limit: number, nowMs = Date.now()) =>
        consumeVertexDailyQuota(quotaSql, limit, nowMs)
      ),
      refundVertexJobQuota: vi.fn(async (dayKey: string, nowMs = Date.now()) =>
        refundVertexDailyQuota(quotaSql, dayKey, nowMs)
      ),
      getVertexJobQuotaStatus: vi.fn(async (limit: number, nowMs = Date.now()) =>
        readVertexDailyQuotaStatus(quotaSql, limit, nowMs)
      ),
    })),
  } as unknown as DurableObjectNamespace<ResumeJobDO>;

  return {
    AI: {
      toMarkdown: vi.fn(async () => [{ format: "markdown", data: SAMPLE_RESUME_MD }]),
    } as unknown as Ai,
    ASSETS: {
      fetch: vi.fn(async () => new Response("<html>index</html>", { status: 200 })),
    } as unknown as Fetcher,
    RESUME_JOBS: mockNamespace,
    VERTEX_AI_MODEL: "gemini-3.8-flash",
    VERTEX_AI_LOCATION: "global",
    VERTEX_DAILY_JOB_CAP: "25",
    VERTEX_AI_API_KEY: "test-vertex-key",
    ...overrides,
  } as Env;
}

const mockCtx = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
} as unknown as ExecutionContext;

function installVertexMock(opts: { failValidatorOnce?: boolean } = {}) {
  let validatorAttempts = 0;

  globalThis.fetch = vi.fn(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const sys: string = body.systemInstruction?.parts?.[0]?.text ?? "";

    let reply = "";
    if (sys.includes("precision OCR document transcriber")) {
      reply = SAMPLE_RESUME_MD;
    } else if (sys.includes("ATS (Applicant Tracking System)")) {
      reply = "- Strong Rust & Kubernetes keyword alignment.";
    } else if (sys.includes("grammar coach")) {
      reply = "- Strong quantified impact metrics (42%, 60%).";
    } else if (sys.includes("typography expert")) {
      reply = "- Compact single-page structure fits well.";
    } else if (sys.includes("Editor-in-Chief")) {
      reply = `# Executive Resume Critique & Synthesis Report\n\nGreat résumé.\n\n=== REWRITTEN RESUME ===\n${VALID_REWRITTEN_HTML}`;
    } else if (sys.includes("compliance auditor")) {
      validatorAttempts++;
      reply =
        opts.failValidatorOnce && validatorAttempts === 1
          ? "1. Tighten margins slightly."
          : "PASS";
    } else {
      reply = "Unexpected prompt";
    }

    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  return { getValidatorAttempts: () => validatorAttempts };
}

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
      backgroundJobs: true,
      dailyJobCap: 25,
      configured: true,
      authMode: "api_key",
      model: "gemini-3.8-flash",
      location: "global",
    });
    expect(data.vertexDailyQuota).toMatchObject({
      used: 0,
      limit: 25,
      remaining: 25,
    });
  });

  it("enforces daily Vertex AI job cap across modes and rejects quota DO purge attempts", async () => {
    const env = createMockEnv({ VERTEX_DAILY_JOB_CAP: "2" });

    const makePost = () => {
      const form = new FormData();
      form.append("resume", new File(["%PDF-1.4 mock"], "alex_resume.pdf", { type: "application/pdf" }));
      return new Request("https://resume.superjeffc.com/api/", { method: "POST", body: form });
    };

    const r1 = await worker.fetch(makePost(), env, mockCtx);
    expect(r1.status).toBe(202);
    expect(r1.headers.get("X-Vertex-Quota-Used")).toBe("1");
    expect(r1.headers.get("X-Vertex-Quota-Remaining")).toBe("1");

    const r2 = await worker.fetch(makePost(), env, mockCtx);
    expect(r2.status).toBe(202);
    expect(r2.headers.get("X-Vertex-Quota-Used")).toBe("2");
    expect(r2.headers.get("X-Vertex-Quota-Remaining")).toBe("0");

    // 3rd request hits 429 hard cap with Retry-After
    const r3 = await worker.fetch(makePost(), env, mockCtx);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(r3.headers.get("X-Vertex-Quota-Remaining")).toBe("0");
    const body3 = (await r3.json()) as Record<string, unknown>;
    expect(body3.dailyCap).toBe(2);
    expect(body3.used).toBe(2);

    // Attempting to DELETE the quota DO via /api/status/:jobId must be rejected with 400
    const attack = await worker.fetch(
      new Request(`https://resume.superjeffc.com/api/status/${encodeURIComponent(VERTEX_QUOTA_DO_NAME)}`, {
        method: "DELETE",
      }),
      env,
      mockCtx
    );
    expect(attack.status).toBe(400);
  });

  it("treats VERTEX_DAILY_JOB_CAP=0 as an instant kill switch", async () => {
    const env = createMockEnv({ VERTEX_DAILY_JOB_CAP: "0" });
    const form = new FormData();
    form.append("resume", new File(["%PDF-1.4 mock"], "alex_resume.pdf", { type: "application/pdf" }));

    const res = await worker.fetch(
      new Request("https://resume.superjeffc.com/api/?sync=true", { method: "POST", body: form }),
      env,
      mockCtx
    );
    expect(res.status).toBe(429);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.dailyCap).toBe(0);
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

  it("enqueues background Durable Object job by default, supports status polling and DELETE purge", async () => {
    const env = createMockEnv();
    const form = new FormData();
    form.append("resume", new File(["%PDF-1.4 mock"], "alex_resume.pdf", { type: "application/pdf" }));
    form.append("jobDescription", "Looking for Senior Systems Engineer skilled in Rust.");

    const submitRes = await worker.fetch(
      new Request("https://resume.superjeffc.com/api/", { method: "POST", body: form }),
      env,
      mockCtx
    );
    expect(submitRes.status).toBe(202);
    const queued = (await submitRes.json()) as Record<string, unknown>;
    const jobId = String(queued.job_id);
    expect(jobId.length).toBeGreaterThan(10);
    expect(queued.status).toBe("processing");
    expect(queued.activeStages).toEqual(["ats", "grammar", "layout"]);

    const pollRes = await worker.fetch(
      new Request(`https://resume.superjeffc.com/api/status/${jobId}`),
      env,
      mockCtx
    );
    expect(pollRes.status).toBe(200);
    const pollData = (await pollRes.json()) as Record<string, unknown>;
    expect(pollData.job_id).toBe(jobId);

    const delRes = await worker.fetch(
      new Request(`https://resume.superjeffc.com/api/status/${jobId}`, { method: "DELETE" }),
      env,
      mockCtx
    );
    expect(delRes.status).toBe(200);

    const afterDelRes = await worker.fetch(
      new Request(`https://resume.superjeffc.com/api/status/${jobId}`),
      env,
      mockCtx
    );
    expect(afterDelRes.status).toBe(404);
  });

  it("streams NDJSON progress with parallel critics and validator self-correction loop", async () => {
    const { getValidatorAttempts } = installVertexMock({ failValidatorOnce: true });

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

    const parallelLaunch = progressEvents.find((e) => e.stage === "extraction_done");
    expect(parallelLaunch?.activeStages).toEqual(["ats", "grammar", "layout"]);

    const percents = progressEvents.map((e) => Number(e.percent));
    for (let i = 1; i < percents.length; i++) {
      expect(percents[i]).toBeGreaterThanOrEqual(percents[i - 1]);
    }

    expect(getValidatorAttempts()).toBe(2);
    expect(completeEvent).toBeDefined();
    expect(completeEvent?.model).toBe("gemini-3.8-flash");
    expect(completeEvent?.targetPageCount).toBe(1);
    expect(String(completeEvent?.critique)).toContain("=== REWRITTEN RESUME ===");
    expect(String(completeEvent?.critique)).toContain('contenteditable="true"');
  });

  it("falls back to Vertex AI Vision OCR when Workers AI toMarkdown returns blank scanned output", async () => {
    installVertexMock();

    const env = createMockEnv({
      AI: {
        toMarkdown: vi.fn(async () => [{ format: "markdown", data: "" }]),
      } as unknown as Ai,
    });

    const form = new FormData();
    form.append("resume", new File(["fake-scanned-pdf-bytes"], "scan.pdf", { type: "application/pdf" }));

    const res = await worker.fetch(
      new Request("https://resume.superjeffc.com/api/?sync=true", { method: "POST", body: form }),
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

describe("ResumeJobDO background lifecycle", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearVertexTokenCacheForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("runs Vertex AI pipeline inside alarm(), scrubs raw inputs, and auto-wipes after TTL", async () => {
    installVertexMock();
    const { state, getJobRow, getScheduledAlarm, getDeleteAllCalls } =
      createMockDurableObjectState();
    const env = createMockEnv();
    const jobDo = new ResumeJobDO(state, env);

    const initial = await jobDo.startJob({
      jobId: "job-test-12345678",
      resumeMarkdown: SAMPLE_RESUME_MD,
      jobDescription: "Senior Rust Systems Engineer",
      targetPageCount: 1,
      fileName: "alex_resume.pdf",
    });

    expect(initial.status).toBe("processing");
    expect(getScheduledAlarm()).not.toBeNull();

    // Trigger alarm to run the background multi-agent pipeline
    await jobDo.alarm();

    const completed = await jobDo.getStatus();
    expect(completed?.status).toBe("complete");
    expect(completed?.percent).toBe(100);
    expect(completed?.result?.model).toBe("gemini-3.8-flash");
    expect(completed?.result?.critique).toContain("=== REWRITTEN RESUME ===");
    expect(completed?.expiresAt).not.toBeNull();

    // Verify raw input text was scrubbed immediately after completion
    expect(getJobRow()?.resume_markdown).toBe("");
    expect(getJobRow()?.job_description).toBe("");

    // Verify cleanup alarm was scheduled for ~15 minutes later
    const cleanupAlarm = getScheduledAlarm();
    expect(cleanupAlarm).not.toBeNull();
    expect(cleanupAlarm! - completed!.updatedAt).toBe(JOB_RETENTION_TTL_MS);

    // Advance clock past TTL and invoke cleanup alarm -> state completely wiped
    vi.spyOn(Date, "now").mockReturnValue((completed?.expiresAt ?? 0) + 1000);
    await jobDo.alarm();

    expect(getDeleteAllCalls()).toBe(1);
    expect(await jobDo.getStatus()).toBeNull();
  });

  it("tracks daily Vertex AI job quota in SQLite, resets on next UTC day, refunds, and resists purge()", async () => {
    const { state, getDeleteAllCalls } = createMockDurableObjectState();
    const env = createMockEnv();
    const quotaDo = new ResumeJobDO(state, env);

    const day1 = Date.parse("2026-12-26T12:00:00Z");
    const day2 = Date.parse("2026-12-27T00:05:00Z");

    const q1 = await quotaDo.consumeVertexJobQuota(1, day1);
    expect(q1.allowed).toBe(true);
    expect(q1.used).toBe(1);
    expect(q1.remaining).toBe(0);

    const q2 = await quotaDo.consumeVertexJobQuota(1, day1 + 1000);
    expect(q2.allowed).toBe(false);

    // purge() must refuse to wipe an instance storing vertex_daily_quota rows
    const purgeRes = await quotaDo.purge();
    expect(purgeRes.purged).toBe(false);
    expect(getDeleteAllCalls()).toBe(0);

    // Refund re-opens slot
    await quotaDo.refundVertexJobQuota(q1.dayKey, day1 + 2000);
    expect((await quotaDo.getVertexJobQuotaStatus(1, day1 + 3000)).used).toBe(0);
    expect((await quotaDo.consumeVertexJobQuota(1, day1 + 4000)).allowed).toBe(true);

    // Next UTC day resets cleanly
    const nextDay = await quotaDo.consumeVertexJobQuota(1, day2);
    expect(nextDay.allowed).toBe(true);
    expect(nextDay.dayKey).toBe("2026-12-27");
    expect(nextDay.used).toBe(1);
  });
});
