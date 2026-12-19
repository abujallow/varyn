import { MAX_CLOUD_SPEECH_LENGTH } from "@/app/cloudVoice";
import { prepareAgentRequest } from "@/lib/varyn-agent";

export const runtime = "nodejs";

const MODELS = ["fish-audio/s3-pro:free", "fish-audio/s2.1-pro-free:free"];
const REFERENCES = Object.freeze({
  hannah: "9a9cf47702da476aa4629e2506d4a857",
  adrian: "bf322df2096a46f18c579d0baa36f41d",
});
const MODEL_FAILURES = new Set([404, 502, 503, 504]);
const ATTEMPTS_PER_MINUTE = 8;
const ATTEMPTS_PER_DAY = 48;
const recentAttempts = [];

function reserveAttempt(now) {
  const today = Math.floor(now / 86_400_000) * 86_400_000;
  while (recentAttempts.length && recentAttempts[0] < Math.min(today, now - 60_000)) recentAttempts.shift();
  if (recentAttempts.filter((time) => now - time < 60_000).length >= ATTEMPTS_PER_MINUTE ||
      recentAttempts.filter((time) => time >= today).length >= ATTEMPTS_PER_DAY) return false;
  recentAttempts.push(now);
  return true;
}

function problem(status, error) {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

async function readPayload(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let json = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 2048) {
      await reader.cancel();
      return null;
    }
    json += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(json + decoder.decode());
  } catch {
    return null;
  }
}

async function speechRequest(body, model, key, signal) {
  const headersDeadline = new AbortController();
  const timer = setTimeout(() => headersDeadline.abort(), 2400);
  try {
    return await fetch("https://openrouter.ai/api/v1/audio/speech", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        voice: REFERENCES[body.profile],
        input: body.text,
        response_format: "mp3",
        provider: {
          only: ["fish-audio"],
          allow_fallbacks: false,
          max_price: { prompt: 0, completion: 0, request: 0 },
        },
      }),
      signal: AbortSignal.any([signal, headersDeadline.signal]),
      redirect: "error",
      cache: "no-store",
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(request) {
  const key = process.env.VARYN_CLOUD_VOICE_OPENROUTER_KEY;
  if (process.env.VARYN_CLOUD_VOICE_PREVIEW !== "1" || !key) {
    return problem(404, "Cloud Voice is unavailable.");
  }
  const origin = process.env.VARYN_CLOUD_VOICE_PREVIEW_ORIGIN;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin || "") || request.headers.get("origin") !== origin ||
      request.headers.get("host") !== new URL(origin).host ||
      !/^application\/json(?:;|$)/i.test(request.headers.get("content-type") || "")) {
    return problem(403, "Cloud Voice requires the private preview.");
  }
  const access = await prepareAgentRequest(request, { ownerOnly: true });
  if (access.response) return access.response;

  const body = await readPayload(request);
  if (!body || typeof body.profile !== "string" || !Object.hasOwn(REFERENCES, body.profile) ||
      typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_CLOUD_SPEECH_LENGTH) {
    return problem(400, "Select an approved voice and valid speech text.");
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  for (const model of MODELS) {
    if (signal.aborted) break;
    if (!reserveAttempt(Date.now())) return problem(429, "Cloud Voice preview quota reached. Select Fast Voice or continue in text.");
    let response;
    try {
      response = await speechRequest(body, model, key, signal);
    } catch {
      // A timeout can represent an in-flight synthesis. Do not duplicate it.
      break;
    }
    if (response.ok && response.body && /^audio\/mpeg(?:;|$)/i.test(response.headers.get("content-type") || "")) {
      return new Response(response.body, { headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "private, no-store, no-transform",
      } });
    }
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) return problem(429, "Cloud Voice is busy. Select Fast Voice or continue in text.");
    if (!MODEL_FAILURES.has(response.status)) break;
  }
  return problem(503, "Cloud Voice is unavailable. Select Fast Voice or continue in text.");
}

