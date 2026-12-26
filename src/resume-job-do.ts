import { DurableObject } from "cloudflare:workers";
import {
  runMultiAgentPipeline,
  type OptimizationResult,
  type ProgressUpdate,
} from "./pipeline";
import { getVertexAiConfig } from "./vertex-ai";
import {
  consumeVertexDailyQuota,
  readVertexDailyQuotaStatus,
  refundVertexDailyQuota,
  type VertexDailyQuotaResult,
  type VertexDailyQuotaStatus,
} from "./vertex-quota";

export const JOB_RETENTION_TTL_MS = 15 * 60 * 1000; // Auto-wipe 15 minutes after completion/error
const STALE_PROCESSING_MS = 5 * 60 * 1000; // Safety threshold if DO was unexpectedly evicted mid-run

export interface ResumeJobInput {
  jobId: string;
  resumeMarkdown: string;
  jobDescription: string;
  targetPageCount: number;
  fileName: string;
}

export interface ResumeJobStatus {
  jobId: string;
  status: "queued" | "processing" | "complete" | "error";
  stage: string;
  completedAgents: number;
  totalAgents: number;
  activeStages: string[];
  completedStages: string[];
  percent: number;
  message: string;
  targetPageCount: number;
  extractedTextLength: number;
  fileName: string;
  hasJobDescription: boolean;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  result?: OptimizationResult;
  error?: string;
}

interface JobRow {
  [key: string]: SqlStorageValue;
  id: number;
  job_id: string;
  status: string;
  stage: string;
  completed_agents: number;
  total_agents: number;
  active_stages: string;
  completed_stages: string;
  percent: number;
  message: string;
  target_page_count: number;
  extracted_text_length: number;
  file_name: string;
  has_job_description: number;
  resume_markdown: string;
  job_description: string;
  result_json: string | null;
  error_text: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function rowToStatus(row: JobRow): ResumeJobStatus {
  let result: OptimizationResult | undefined;
  if (row.result_json) {
    try {
      result = JSON.parse(row.result_json) as OptimizationResult;
    } catch {
      result = undefined;
    }
  }

  return {
    jobId: row.job_id,
    status: row.status as ResumeJobStatus["status"],
    stage: row.stage,
    completedAgents: row.completed_agents,
    totalAgents: row.total_agents,
    activeStages: parseStringArray(row.active_stages),
    completedStages: parseStringArray(row.completed_stages),
    percent: row.percent,
    message: row.message,
    targetPageCount: row.target_page_count,
    extractedTextLength: row.extracted_text_length,
    fileName: row.file_name,
    hasJobDescription: Boolean(row.has_job_description),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    ...(result ? { result } : {}),
    ...(row.error_text ? { error: row.error_text } : {}),
  };
}

/**
 * Ephemeral per-job Durable Object that runs the multi-agent Vertex AI pipeline
 * asynchronously inside an alarm so mobile users can leave the page or lock their
 * screen and resume later. Raw inputs are scrubbed immediately after processing and
 * all SQLite state auto-wipes after JOB_RETENTION_TTL_MS (15 minutes).
 */
export class ResumeJobDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS _sql_schema_migrations (
        id INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);

    const currentVersion =
      this.ctx.storage.sql
        .exec<{ version: number }>(
          "SELECT COALESCE(MAX(id), 0) as version FROM _sql_schema_migrations"
        )
        .one()?.version ?? 0;

    if (currentVersion < 1) {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS job_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          job_id TEXT NOT NULL,
          status TEXT NOT NULL,
          stage TEXT NOT NULL,
          completed_agents INTEGER NOT NULL,
          total_agents INTEGER NOT NULL,
          active_stages TEXT NOT NULL,
          completed_stages TEXT NOT NULL,
          percent INTEGER NOT NULL,
          message TEXT NOT NULL,
          target_page_count INTEGER NOT NULL,
          extracted_text_length INTEGER NOT NULL,
          file_name TEXT NOT NULL,
          has_job_description INTEGER NOT NULL,
          resume_markdown TEXT NOT NULL,
          job_description TEXT NOT NULL,
          result_json TEXT,
          error_text TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER
        );
        INSERT INTO _sql_schema_migrations (id) VALUES (1);
      `);
    }

    if (currentVersion < 2) {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS vertex_daily_quota (
          day_key TEXT PRIMARY KEY,
          used INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO _sql_schema_migrations (id) VALUES (2);
      `);
    }
  }

  private loadJobRow(): JobRow | null {
    const rows = this.ctx.storage.sql
      .exec<JobRow>("SELECT * FROM job_state WHERE id = 1")
      .toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  async startJob(input: ResumeJobInput): Promise<ResumeJobStatus> {
    this.ensureSchema();

    const now = Date.now();
    const hasJobDesc = Boolean(input.jobDescription.trim());
    const totalAgents = hasJobDesc ? 5 : 4;
    const initialActive = hasJobDesc ? ["ats", "grammar", "layout"] : ["grammar", "layout"];
    const initialCompleted = ["extraction"];
    const pageLabel =
      input.targetPageCount === 1 ? "SINGLE PAGE" : `${input.targetPageCount} PAGES`;
    const initialMessage = `Calibrated (${pageLabel} target). Starting ${initialActive.length} Vertex AI critic agents...`;

    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO job_state (
        id, job_id, status, stage, completed_agents, total_agents,
        active_stages, completed_stages, percent, message,
        target_page_count, extracted_text_length, file_name, has_job_description,
        resume_markdown, job_description, result_json, error_text,
        created_at, updated_at, expires_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
      input.jobId,
      "queued",
      "extraction_done",
      0,
      totalAgents,
      JSON.stringify(initialActive),
      JSON.stringify(initialCompleted),
      20,
      initialMessage,
      input.targetPageCount,
      input.resumeMarkdown.length,
      input.fileName,
      hasJobDesc ? 1 : 0,
      input.resumeMarkdown,
      input.jobDescription,
      now,
      now
    );

    // Kick off background pipeline immediately via DO alarm (decoupled from HTTP connection)
    await this.ctx.storage.setAlarm(now);

    console.log(
      JSON.stringify({
        event: "resume_job_queued",
        jobId: input.jobId,
        totalAgents,
        targetPageCount: input.targetPageCount,
        extractedTextLength: input.resumeMarkdown.length,
      })
    );

    return {
      jobId: input.jobId,
      status: "processing",
      stage: "extraction_done",
      completedAgents: 0,
      totalAgents,
      activeStages: initialActive,
      completedStages: initialCompleted,
      percent: 20,
      message: initialMessage,
      targetPageCount: input.targetPageCount,
      extractedTextLength: input.resumeMarkdown.length,
      fileName: input.fileName,
      hasJobDescription: hasJobDesc,
      createdAt: now,
      updatedAt: now,
      expiresAt: null,
    };
  }

  async getStatus(): Promise<ResumeJobStatus | null> {
    this.ensureSchema();
    const row = this.loadJobRow();
    if (!row) return null;

    if (row.expires_at !== null && Date.now() >= row.expires_at) {
      await this.purge();
      return null;
    }

    const status = rowToStatus(row);
    // Present queued as processing to polling clients so UI shows active progress seamlessly
    if (status.status === "queued") {
      status.status = "processing";
    }
    return status;
  }

  async purge(): Promise<{ purged: boolean }> {
    this.ensureSchema();
    // Defense in depth: never wipe the dedicated daily quota counter instance via purge()
    const quotaRows = this.ctx.storage.sql
      .exec<{ day_key: string }>("SELECT day_key FROM vertex_daily_quota LIMIT 1")
      .toArray();
    if (quotaRows.length > 0) {
      return { purged: false };
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return { purged: true };
  }

  async consumeVertexJobQuota(
    limit: number,
    nowMs = Date.now()
  ): Promise<VertexDailyQuotaResult> {
    this.ensureSchema();
    return consumeVertexDailyQuota(this.ctx.storage.sql, limit, nowMs);
  }

  async refundVertexJobQuota(dayKey: string, nowMs = Date.now()): Promise<void> {
    this.ensureSchema();
    refundVertexDailyQuota(this.ctx.storage.sql, dayKey, nowMs);
  }

  async getVertexJobQuotaStatus(
    limit: number,
    nowMs = Date.now()
  ): Promise<VertexDailyQuotaStatus> {
    this.ensureSchema();
    return readVertexDailyQuotaStatus(this.ctx.storage.sql, limit, nowMs);
  }

  private persistProgress(jobId: string, update: ProgressUpdate): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE job_state
         SET status = 'processing',
             stage = ?,
             completed_agents = ?,
             total_agents = ?,
             active_stages = ?,
             completed_stages = ?,
             percent = MAX(percent, ?),
             message = ?,
             updated_at = ?
       WHERE id = 1`,
      update.stage,
      update.completedAgents,
      update.totalAgents,
      JSON.stringify(update.activeStages ?? []),
      JSON.stringify(update.completedStages ?? ["extraction"]),
      update.percent,
      update.message,
      now
    );

    console.log(
      JSON.stringify({
        event: "resume_job_stage",
        jobId,
        stage: update.stage,
        completedAgents: update.completedAgents,
        totalAgents: update.totalAgents,
        percent: update.percent,
      })
    );
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    const row = this.loadJobRow();
    if (!row) return;

    const now = Date.now();

    // Cleanup phase: wipe ephemeral job state after TTL expires
    if (row.status === "complete" || row.status === "error") {
      if (row.expires_at === null || now >= row.expires_at) {
        console.log(JSON.stringify({ event: "resume_job_expired_purged", jobId: row.job_id }));
        await this.ctx.storage.deleteAll();
      } else {
        await this.ctx.storage.setAlarm(row.expires_at);
      }
      return;
    }

    // Guard against duplicate execution if alarm fires while already running or after eviction
    if (row.status === "processing") {
      if (now - row.updated_at >= STALE_PROCESSING_MS) {
        const expiresAt = now + JOB_RETENTION_TTL_MS;
        this.ctx.storage.sql.exec(
          `UPDATE job_state
             SET status = 'error',
                 error_text = 'Optimization timed out in background. Please try submitting again.',
                 message = 'Optimization timed out in background.',
                 resume_markdown = '',
                 job_description = '',
                 updated_at = ?,
                 expires_at = ?
           WHERE id = 1`,
          now,
          expiresAt
        );
        await this.ctx.storage.setAlarm(expiresAt);
      } else {
        await this.ctx.storage.setAlarm(now + 30_000);
      }
      return;
    }

    // Transition queued -> processing before launching Vertex AI calls
    this.ctx.storage.sql.exec(
      "UPDATE job_state SET status = 'processing', updated_at = ? WHERE id = 1",
      now
    );

    const vertexConfig = getVertexAiConfig(this.env);
    try {
      const result = await runMultiAgentPipeline({
        vertexConfig,
        resumeMarkdown: row.resume_markdown,
        jobDescription: row.job_description,
        targetPageCount: row.target_page_count,
        onProgress: async (update) => {
          this.persistProgress(row.job_id, update);
        },
      });

      const doneAt = Date.now();
      const expiresAt = doneAt + JOB_RETENTION_TTL_MS;
      const allStages = row.has_job_description
        ? ["extraction", "ats", "grammar", "layout", "editor", "validator"]
        : ["extraction", "grammar", "layout", "editor", "validator"];

      // Persist finished result and immediately scrub raw input text
      this.ctx.storage.sql.exec(
        `UPDATE job_state
           SET status = 'complete',
               stage = 'validator_done',
               completed_agents = total_agents,
               active_stages = '[]',
               completed_stages = ?,
               percent = 100,
               message = 'Optimization complete!',
               resume_markdown = '',
               job_description = '',
               result_json = ?,
               error_text = NULL,
               updated_at = ?,
               expires_at = ?
         WHERE id = 1`,
        JSON.stringify(allStages),
        JSON.stringify(result),
        doneAt,
        expiresAt
      );

      await this.ctx.storage.setAlarm(expiresAt);

      console.log(
        JSON.stringify({
          event: "resume_job_complete",
          jobId: row.job_id,
          model: result.model,
          durationMs: doneAt - row.created_at,
          targetPageCount: result.targetPageCount,
        })
      );
    } catch (err: unknown) {
      const failedAt = Date.now();
      const expiresAt = failedAt + JOB_RETENTION_TTL_MS;
      const errorMsg = err instanceof Error ? err.message : String(err);

      console.error(
        JSON.stringify({
          event: "resume_job_error",
          jobId: row.job_id,
          durationMs: failedAt - row.created_at,
          error: errorMsg.slice(0, 300),
        })
      );

      // Persist error cleanly and do NOT rethrow (prevents infinite DO alarm retries burning LLM quota)
      this.ctx.storage.sql.exec(
        `UPDATE job_state
           SET status = 'error',
               active_stages = '[]',
               message = ?,
               resume_markdown = '',
               job_description = '',
               error_text = ?,
               updated_at = ?,
               expires_at = ?
         WHERE id = 1`,
        `Optimization failed: ${errorMsg}`,
        errorMsg,
        failedAt,
        expiresAt
      );

      await this.ctx.storage.setAlarm(expiresAt);
    }
  }
}
