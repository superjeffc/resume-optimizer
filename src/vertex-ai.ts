export const DEFAULT_VERTEX_AI_MODEL = "gemini-3.8-flash";
export const DEFAULT_VERTEX_AI_LOCATION = "global";

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

export interface VertexAiConfig {
  credentialsJson?: string;
  apiKey?: string;
  projectId?: string;
  location?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

export interface VertexAiEnvLike {
  VERTEX_AI_CREDENTIALS_JSON?: string;
  VERTEX_AI_API_KEY?: string;
  VERTEX_AI_PROJECT?: string;
  VERTEX_AI_LOCATION?: string;
  VERTEX_AI_MODEL?: string;
}

export type VertexAuthMode = "service_account" | "adc" | "api_key";

export interface VertexAiDiagnostics {
  configured: boolean;
  authMode: VertexAuthMode | null;
  projectId: string | null;
  location: string;
  model: string;
}

interface ServiceAccountCreds {
  type: "service_account";
  project_id?: string;
  private_key: string;
  client_email: string;
  token_uri?: string;
}

interface AuthorizedUserCreds {
  type: "authorized_user";
  client_id: string;
  client_secret: string;
  refresh_token: string;
  quota_project_id?: string;
}

type ParsedVertexCreds = ServiceAccountCreds | AuthorizedUserCreds;

interface CachedOAuthToken {
  accessToken: string;
  expiresAtMs: number;
}

interface VertexPart {
  text?: string;
  thought?: boolean;
  inlineData?: {
    mimeType?: string;
    data?: string;
  };
}

interface VertexGenerateResponse {
  candidates?: Array<{
    content?: {
      parts?: VertexPart[];
    };
    finishReason?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
}

// Plain string/number cache only (Workers-safe: never stores Promises or I/O handles across requests).
const oauthTokenCache = new Map<string, CachedOAuthToken>();

export function clearVertexTokenCacheForTests(): void {
  oauthTokenCache.clear();
}

export function getVertexAiConfig(env: VertexAiEnvLike): VertexAiConfig {
  return {
    credentialsJson: env.VERTEX_AI_CREDENTIALS_JSON?.trim() || undefined,
    apiKey: env.VERTEX_AI_API_KEY?.trim() || undefined,
    projectId: env.VERTEX_AI_PROJECT?.trim() || undefined,
    location: env.VERTEX_AI_LOCATION?.trim() || DEFAULT_VERTEX_AI_LOCATION,
    model: env.VERTEX_AI_MODEL?.trim() || DEFAULT_VERTEX_AI_MODEL,
  };
}

function parseCredentialsJson(raw?: string): ParsedVertexCreds | null {
  if (!raw?.trim()) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (
      obj.type === "service_account" &&
      typeof obj.private_key === "string" &&
      typeof obj.client_email === "string"
    ) {
      return {
        type: "service_account",
        project_id: typeof obj.project_id === "string" ? obj.project_id.trim() : undefined,
        private_key: obj.private_key,
        client_email: obj.client_email,
        token_uri: typeof obj.token_uri === "string" ? obj.token_uri : undefined,
      };
    }
    if (
      obj.type === "authorized_user" &&
      typeof obj.client_id === "string" &&
      typeof obj.client_secret === "string" &&
      typeof obj.refresh_token === "string"
    ) {
      return {
        type: "authorized_user",
        client_id: obj.client_id,
        client_secret: obj.client_secret,
        refresh_token: obj.refresh_token,
        quota_project_id:
          typeof obj.quota_project_id === "string" ? obj.quota_project_id.trim() : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function getVertexAiDiagnostics(config: VertexAiConfig): VertexAiDiagnostics {
  const location = config.location?.trim() || DEFAULT_VERTEX_AI_LOCATION;
  const model = (config.model?.trim() || DEFAULT_VERTEX_AI_MODEL).replace(/^models\//, "");
  const parsedCreds = parseCredentialsJson(config.credentialsJson);

  if (parsedCreds) {
    const projectId =
      config.projectId?.trim() ||
      (parsedCreds.type === "service_account"
        ? parsedCreds.project_id
        : parsedCreds.quota_project_id) ||
      null;
    const authMode: VertexAuthMode =
      parsedCreds.type === "service_account" ? "service_account" : "adc";
    return {
      configured: Boolean(projectId),
      authMode: projectId ? authMode : null,
      projectId,
      location,
      model,
    };
  }

  if (config.apiKey?.trim()) {
    return {
      configured: true,
      authMode: "api_key",
      projectId: config.projectId?.trim() || null,
      location,
      model,
    };
  }

  return {
    configured: false,
    authMode: null,
    projectId: config.projectId?.trim() || null,
    location,
    model,
  };
}

export function isVertexAiConfigured(config?: VertexAiConfig): boolean {
  if (!config) return false;
  return getVertexAiDiagnostics(config).configured;
}

export function arrayBufferToBase64(buffer: ArrayBufferLike): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    let chunk = "";
    for (let i = 0; i < slice.length; i++) {
      chunk += String.fromCharCode(slice[i]);
    }
    binary += chunk;
  }
  return btoa(binary);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeJsonBase64Url(obj: Record<string, unknown>): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const b64 = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function signServiceAccountJwt(creds: ServiceAccountCreds, nowSec: number): Promise<string> {
  const header = encodeJsonBase64Url({ alg: "RS256", typ: "JWT" });
  const claim = encodeJsonBase64Url({
    iss: creds.client_email,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: creds.token_uri || OAUTH_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600,
  });
  const unsigned = `${header}.${claim}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(creds.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned)
  );
  return `${unsigned}.${toBase64Url(new Uint8Array(sigBuf))}`;
}

function getOAuthCacheKey(creds: ParsedVertexCreds): string {
  return creds.type === "service_account"
    ? `sa:${creds.client_email}`
    : `adc:${creds.client_id}:${creds.refresh_token.slice(-12)}`;
}

async function fetchOAuthAccessToken(
  creds: ParsedVertexCreds,
  fetchFn: typeof fetch,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<string> {
  const cacheKey = getOAuthCacheKey(creds);
  const nowMs = Date.now();

  if (!forceRefresh) {
    const cached = oauthTokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs + 60_000) {
      return cached.accessToken;
    }
  } else {
    oauthTokenCache.delete(cacheKey);
  }

  let tokenUrl = OAUTH_TOKEN_URL;
  let formBody: URLSearchParams;

  if (creds.type === "service_account") {
    tokenUrl = creds.token_uri || OAUTH_TOKEN_URL;
    const assertion = await signServiceAccountJwt(creds, Math.floor(nowMs / 1000));
    formBody = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
  } else {
    formBody = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
    });
  }

  const res = await fetchFn(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formBody.toString(),
    signal,
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`Vertex AI OAuth token exchange failed (HTTP ${res.status}): ${detail}`);
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error("Vertex AI OAuth token exchange returned no access_token");
  }

  const ttlSec =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3000;
  oauthTokenCache.set(cacheKey, {
    accessToken: data.access_token,
    expiresAtMs: nowMs + Math.max(120, ttlSec) * 1000,
  });
  return data.access_token;
}

function buildVertexHost(location: string): string {
  return location === "global"
    ? "aiplatform.googleapis.com"
    : `${encodeURIComponent(location)}-aiplatform.googleapis.com`;
}

async function resolveVertexRequestTarget(
  config: VertexAiConfig,
  model: string,
  fetchFn: typeof fetch,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<{ endpoint: string; headers: Record<string, string>; usesOAuth: boolean }> {
  const location = config.location?.trim() || DEFAULT_VERTEX_AI_LOCATION;
  const parsedCreds = parseCredentialsJson(config.credentialsJson);

  if (parsedCreds) {
    const projectId =
      config.projectId?.trim() ||
      (parsedCreds.type === "service_account"
        ? parsedCreds.project_id
        : parsedCreds.quota_project_id);
    if (!projectId) {
      throw new Error(
        "Vertex AI credentials are missing a GCP project ID. Set VERTEX_AI_PROJECT or include project_id/quota_project_id in VERTEX_AI_CREDENTIALS_JSON."
      );
    }

    const accessToken = await fetchOAuthAccessToken(parsedCreds, fetchFn, forceRefresh, signal);
    const host = buildVertexHost(location);
    return {
      endpoint: `https://${host}/v1/projects/${encodeURIComponent(
        projectId
      )}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(
        model
      )}:generateContent`,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Goog-User-Project": projectId,
      },
      usesOAuth: true,
    };
  }

  if (config.apiKey?.trim()) {
    return {
      endpoint: `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(
        model
      )}:generateContent`,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": config.apiKey.trim(),
      },
      usesOAuth: false,
    };
  }

  throw new Error(
    "Vertex AI is not configured. Set VERTEX_AI_CREDENTIALS_JSON (GCP Service Account or ADC JSON) or VERTEX_AI_API_KEY."
  );
}

function createCombinedSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal | undefined {
  const timeoutSignal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;

  if (externalSignal && timeoutSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return externalSignal ?? timeoutSignal;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new Error("Request aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    function onAbort(): void {
      clearTimeout(timer);
      reject(new Error("Request aborted"));
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Call Google Cloud Vertex AI Gemini (`aiplatform.googleapis.com`) for text or multimodal generation.
 * Supports GCP Service Account JSON, ADC authorized_user JSON (OAuth2), or Vertex AI Express API key.
 * Compatible with Gemini 3.8 Flash rules: omits unsupported sampling/penalty params and uses
 * `thinkingConfig.thinkingLevel` (`LOW` | `MEDIUM` | `HIGH`), filtering out `thought` parts.
 */
export async function callVertexGeminiText(params: {
  config: VertexAiConfig;
  systemInstruction: string;
  userPrompt: string;
  inlineData?: { mimeType: string; data: string };
  maxOutputTokens?: number;
  thinkingLevel?: "LOW" | "MEDIUM" | "HIGH";
  timeoutMs?: number;
  signal?: AbortSignal;
  maxRetries?: number;
}): Promise<{ text: string; model: string }> {
  const { config } = params;
  const fetchFn = config.fetchImpl ?? fetch;
  const model = (config.model?.trim() || DEFAULT_VERTEX_AI_MODEL).replace(/^models\//, "");
  const maxRetries = Math.max(1, params.maxRetries ?? 3);
  const timeoutMs = params.timeoutMs ?? 90_000;

  const userParts: VertexPart[] = [{ text: params.userPrompt }];
  if (params.inlineData) {
    userParts.push({
      inlineData: {
        mimeType: params.inlineData.mimeType,
        data: params.inlineData.data,
      },
    });
  }

  const body = JSON.stringify({
    systemInstruction: {
      parts: [{ text: params.systemInstruction }],
    },
    contents: [
      {
        role: "user",
        parts: userParts,
      },
    ],
    generationConfig: {
      maxOutputTokens: params.maxOutputTokens ?? 4096,
      thinkingConfig: {
        thinkingLevel: params.thinkingLevel ?? "LOW",
      },
    },
  });

  let forceRefresh = false;
  let lastError: Error = new Error("Vertex AI request failed");

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (params.signal?.aborted) {
      throw new Error("Request aborted by client");
    }

    try {
      const requestSignal = createCombinedSignal(timeoutMs, params.signal);
      const target = await resolveVertexRequestTarget(
        config,
        model,
        fetchFn,
        forceRefresh,
        requestSignal
      );
      forceRefresh = false;

      const res = await fetchFn(target.endpoint, {
        method: "POST",
        headers: target.headers,
        body,
        signal: requestSignal,
      });

      if (res.status === 401 && target.usesOAuth && attempt < maxRetries) {
        console.warn(`Vertex AI returned 401 on attempt ${attempt}; refreshing OAuth token and retrying...`);
        forceRefresh = true;
        continue;
      }

      if (!res.ok) {
        const errDetail = (await res.text().catch(() => "")).slice(0, 500);
        lastError = new Error(`Vertex AI returned HTTP ${res.status}: ${errDetail}`);
        if (RETRYABLE_STATUS_CODES.has(res.status) && attempt < maxRetries) {
          const delayMs = attempt * 1500;
          console.warn(
            `Vertex AI HTTP ${res.status} on attempt ${attempt}/${maxRetries}; retrying in ${delayMs}ms...`
          );
          await sleepWithAbort(delayMs, params.signal);
          continue;
        }
        throw lastError;
      }

      const data = (await res.json()) as VertexGenerateResponse;
      const candidate = data.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      const text = parts
        .filter((part) => !part.thought && typeof part.text === "string")
        .map((part) => part.text ?? "")
        .join("")
        .trim();

      if (!text) {
        const reason =
          data.promptFeedback?.blockReason || candidate?.finishReason || "EMPTY_RESPONSE";
        lastError = new Error(`Vertex AI returned empty text response (${reason}).`);
        if (attempt < maxRetries && reason === "EMPTY_RESPONSE") {
          await sleepWithAbort(attempt * 1000, params.signal);
          continue;
        }
        throw lastError;
      }

      return { text, model };
    } catch (err: unknown) {
      if (params.signal?.aborted) {
        throw new Error("Request aborted by client");
      }
      const errorObj = err instanceof Error ? err : new Error(String(err));
      lastError = errorObj;

      // Retry transient network or timeout errors, but not permanent configuration/4xx errors
      const isPermanent =
        errorObj.message.includes("not configured") ||
        errorObj.message.includes("missing a GCP project ID") ||
        /HTTP 4(?!29\b)\d\d/.test(errorObj.message);

      if (!isPermanent && attempt < maxRetries) {
        const delayMs = attempt * 1500;
        console.warn(
          `Vertex AI attempt ${attempt}/${maxRetries} failed (${errorObj.message}); retrying in ${delayMs}ms...`
        );
        await sleepWithAbort(delayMs, params.signal);
        continue;
      }
      throw errorObj;
    }
  }

  throw lastError;
}

/**
 * Multimodal fallback: transcribe a scanned PDF or resume image into clean Markdown using
 * Vertex AI Gemini Vision when native PDF text extraction fails or returns blank content.
 */
export async function extractResumeMarkdownWithVertexAi(params: {
  config: VertexAiConfig;
  fileBuffer: ArrayBufferLike;
  mimeType: string;
  signal?: AbortSignal;
}): Promise<string> {
  const base64Data = arrayBufferToBase64(params.fileBuffer);
  const result = await callVertexGeminiText({
    config: params.config,
    systemInstruction: [
      "You are a precision OCR document transcriber.",
      "Transcribe EVERY readable word, heading, date, contact detail, URL, metric, and bullet point from the uploaded resume into clean Markdown.",
      "If the document has multiple pages, separate each page with a line reading exactly: --- PAGE N --- (starting with --- PAGE 1 ---).",
      "STRICT RULES: Preserve exact names, schools, companies, dates, numbers, and links verbatim. Do NOT summarize, omit, critique, or invent any text. Output ONLY the transcribed Markdown.",
    ].join("\n"),
    userPrompt: "Transcribe this resume document verbatim into structured Markdown.",
    inlineData: {
      mimeType: params.mimeType,
      data: base64Data,
    },
    maxOutputTokens: 8192,
    thinkingLevel: "LOW",
    timeoutMs: 60_000,
    signal: params.signal,
  });

  return result.text;
}
