import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { batchCloudSpeech, readCloudVoice } from "../cloudVoice";
import { POST } from "../api/varyn/voice/route";

vi.mock("@/app/cloudVoice", async () => import("../cloudVoice"));
vi.mock("@/lib/varyn-agent", () => ({
  prepareAgentRequest: async () => ({ owner: true }),
}));

const origin = "http://127.0.0.1:13316";
const voiceRequest = (profile = "adrian", text = "Hello.", requestOrigin = origin) => new Request(origin + "/api/varyn/voice", {
  method: "POST",
  headers: { origin: requestOrigin, host: "127.0.0.1:13316", "content-type": "application/json" },
  body: JSON.stringify({ profile, text }),
});

describe("private cloud voice", () => {
  beforeEach(() => {
    vi.stubEnv("VARYN_CLOUD_VOICE_PREVIEW", "1");
    vi.stubEnv("VARYN_CLOUD_VOICE_PREVIEW_ORIGIN", origin);
    vi.stubEnv("VARYN_CLOUD_VOICE_OPENROUTER_KEY", "test-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("uses the same fixed voice for a single free fallback", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { headers: { "content-type": "audio/mpeg" } }));
    vi.stubGlobal("fetch", fetch);
    const result = await POST(voiceRequest());
    expect(result.status).toBe(200);
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
    const [primary, fallback] = fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(primary.model).toBe("fish-audio/s3-pro:free");
    expect(fallback.model).toBe("fish-audio/s2.1-pro-free:free");
    expect(primary.voice).toBe("bf322df2096a46f18c579d0baa36f41d");
    expect(fallback.voice).toBe(primary.voice);
    for (const request of [primary, fallback]) {
      expect(request.provider).toEqual({ only: ["fish-audio"], allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0 } });
    }
  });

  it("stops on a shared quota response", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
    vi.stubGlobal("fetch", fetch);
    expect((await POST(voiceRequest())).status).toBe(429);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("blocks disabled, foreign-origin, and unknown-voice calls before inference", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect((await POST(voiceRequest("adrian", "Hello.", "https://example.test"))).status).toBe(403);
    expect((await POST(voiceRequest("unlisted"))).status).toBe(400);
    vi.stubEnv("VARYN_CLOUD_VOICE_PREVIEW", "0");
    expect((await POST(voiceRequest())).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves stored voices and batches nearby sentences without crossing a paragraph or size limit", () => {
    expect(readCloudVoice("adrian")).toBe("adrian");
    expect(readCloudVoice(null)).toBe("hannah");
    expect(batchCloudSpeech([
      { text: "One.", pauseAfterMs: 0 },
      { text: "Two.", pauseAfterMs: 240 },
      { text: "Three.", pauseAfterMs: 0 },
      { text: "x".repeat(359), pauseAfterMs: 0 },
    ])).toEqual([
      { text: "One. Two.", pauseAfterMs: 240 },
      { text: "Three.", pauseAfterMs: 0 },
      { text: "x".repeat(359), pauseAfterMs: 0 },
    ]);
  });
});


