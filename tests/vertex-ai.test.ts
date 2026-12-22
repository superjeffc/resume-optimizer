import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  arrayBufferToBase64,
  callVertexGeminiText,
  clearVertexTokenCacheForTests,
  DEFAULT_VERTEX_AI_LOCATION,
  DEFAULT_VERTEX_AI_MODEL,
  extractResumeMarkdownWithVertexAi,
  getVertexAiConfig,
  getVertexAiDiagnostics,
  isVertexAiConfigured,
} from "../src/vertex-ai";

describe("Vertex AI Gemini client", () => {
  beforeEach(() => {
    clearVertexTokenCacheForTests();
  });

  it("reports diagnostics without exposing credentials", () => {
    const adcJson = JSON.stringify({
      type: "authorized_user",
      client_id: "cid-1",
      client_secret: "super-secret",
      refresh_token: "rtok-secret-1234567890",
      quota_project_id: "project-test-123",
    });

    const cfg = getVertexAiConfig({
      VERTEX_AI_CREDENTIALS_JSON: adcJson,
      VERTEX_AI_MODEL: "gemini-3.8-flash",
      VERTEX_AI_LOCATION: "global",
    });

    expect(isVertexAiConfigured(cfg)).toBe(true);
    const diag = getVertexAiDiagnostics(cfg);
    expect(diag).toEqual({
      configured: true,
      authMode: "adc",
      projectId: "project-test-123",
      location: DEFAULT_VERTEX_AI_LOCATION,
      model: DEFAULT_VERTEX_AI_MODEL,
    });
    expect(JSON.stringify(diag)).not.toContain("super-secret");
    expect(JSON.stringify(diag)).not.toContain("rtok-secret");
  });

  it("sends Gemini 3.8 Flash compliant payload via API key and filters thought parts", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal scratchpad reasoning", thought: true },
                  { text: "PASS" },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const result = await callVertexGeminiText({
      config: { apiKey: "vx-key-123", fetchImpl: mockFetch },
      systemInstruction: "Audit HTML.",
      userPrompt: "<div>resume</div>",
      maxOutputTokens: 1024,
      thinkingLevel: "LOW",
    });

    expect(result).toEqual({ text: "PASS", model: DEFAULT_VERTEX_AI_MODEL });
    expect(capturedUrl).toBe(
      `https://aiplatform.googleapis.com/v1/publishers/google/models/${DEFAULT_VERTEX_AI_MODEL}:generateContent`
    );
    expect((capturedInit?.headers as Record<string, string>)["x-goog-api-key"]).toBe("vx-key-123");

    const body = JSON.parse(String(capturedInit?.body));
    expect(body.systemInstruction.parts[0].text).toBe("Audit HTML.");
    expect(body.generationConfig.maxOutputTokens).toBe(1024);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
    expect(body.generationConfig.temperature).toBeUndefined();
    expect(body.generationConfig.topP).toBeUndefined();
    expect(body.generationConfig.topK).toBeUndefined();
    expect(body.generationConfig.frequencyPenalty).toBeUndefined();
    expect(body.generationConfig.presencePenalty).toBeUndefined();
  });

  it("uses ADC authorized_user OAuth2 token exchange, caches token, and refreshes on 401", async () => {
    const calls: Array<{ url: string; auth?: string; project?: string }> = [];
    let tokenCount = 0;
    let vertexCount = 0;

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers as Record<string, string>) ?? {};
      calls.push({ url, auth: headers.Authorization, project: headers["X-Goog-User-Project"] });

      if (url === "https://oauth2.googleapis.com/token") {
        tokenCount++;
        return new Response(
          JSON.stringify({ access_token: `ya29.token-${tokenCount}`, expires_in: 3600 }),
          { status: 200 }
        );
      }

      vertexCount++;
      if (vertexCount === 2) {
        return new Response("expired token", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: `reply-${vertexCount}` }] } }],
        }),
        { status: 200 }
      );
    });

    const adcJson = JSON.stringify({
      type: "authorized_user",
      client_id: "cid-adc",
      client_secret: "csec-adc",
      refresh_token: "rtok-adc-987654321098",
      quota_project_id: "project-ba2318d6-6f7b-4f75-ae7",
    });

    const first = await callVertexGeminiText({
      config: { credentialsJson: adcJson, fetchImpl: mockFetch },
      systemInstruction: "Sys",
      userPrompt: "User 1",
    });
    expect(first.text).toBe("reply-1");

    // Second call hits 401 with cached token, refreshes token, and succeeds on retry
    const second = await callVertexGeminiText({
      config: { credentialsJson: adcJson, fetchImpl: mockFetch },
      systemInstruction: "Sys",
      userPrompt: "User 2",
    });
    expect(second.text).toBe("reply-3");
    expect(tokenCount).toBe(2);
    expect(calls[1].url).toBe(
      `https://aiplatform.googleapis.com/v1/projects/project-ba2318d6-6f7b-4f75-ae7/locations/global/publishers/google/models/${DEFAULT_VERTEX_AI_MODEL}:generateContent`
    );
    expect(calls[1].project).toBe("project-ba2318d6-6f7b-4f75-ae7");
  });

  it("uses regional hostname when location is not global", async () => {
    let capturedUrl = "";
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29.reg", expires_in: 3600 }), {
          status: 200,
        });
      }
      capturedUrl = url;
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
        { status: 200 }
      );
    });

    const adcJson = JSON.stringify({
      type: "authorized_user",
      client_id: "cid-reg",
      client_secret: "csec-reg",
      refresh_token: "rtok-reg-111122223333",
      quota_project_id: "proj-reg",
    });

    await callVertexGeminiText({
      config: { credentialsJson: adcJson, location: "us-central1", fetchImpl: mockFetch },
      systemInstruction: "Sys",
      userPrompt: "Hi",
    });

    expect(capturedUrl).toBe(
      `https://us-central1-aiplatform.googleapis.com/v1/projects/proj-reg/locations/us-central1/publishers/google/models/${DEFAULT_VERTEX_AI_MODEL}:generateContent`
    );
  });

  it("supports multimodal OCR extraction via inlineData", async () => {
    let capturedBody = "";
    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "--- PAGE 1 ---\n# Jane Doe\nExperience\nSoftware Engineer" }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    });

    const bytes = new TextEncoder().encode("%PDF-1.4 mock-bytes").buffer;
    const text = await extractResumeMarkdownWithVertexAi({
      config: { apiKey: "vx-key", fetchImpl: mockFetch },
      fileBuffer: bytes,
      mimeType: "application/pdf",
    });

    expect(text).toContain("Jane Doe");
    const parsed = JSON.parse(capturedBody);
    expect(parsed.contents[0].parts[1].inlineData).toEqual({
      mimeType: "application/pdf",
      data: arrayBufferToBase64(bytes),
    });
  });
});
