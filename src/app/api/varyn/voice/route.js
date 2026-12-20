import { MAX_CLOUD_SPEECH_LENGTH } from "@/app/cloudVoice";
import { agentUrl, prepareAgentRequest } from "@/lib/varyn-agent";

function problem(status) {
  return Response.json({ error: status === 429 ? "Cloud Voice is busy." : "Cloud Voice is unavailable." }, {
    status, headers: { "Cache-Control": "no-store" },
  });
}

async function readPayload(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let json = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(json + decoder.decode());
      size += value.byteLength;
      if (size > 2048) {
        await reader.cancel();
        return null;
      }
      json += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

export async function POST(request) {
  try {
    const origin = new URL(request.headers.get("origin") || "");
    if (origin.host !== request.headers.get("host") ||
        !/^application\/json(?:;|$)/i.test(request.headers.get("content-type") || "")) return problem(403);
    const mediaType = request.headers.get("sec-fetch-site");
    if (mediaType && mediaType !== "same-origin") return problem(403);
  } catch {
    return problem(403);
  }
  const length = Number(request.headers.get("content-length"));
  if (length > 2048) return problem(400);
  const body = await readPayload(request);
  if (!body || typeof body.sessionId !== "string" || !body.sessionId || body.sessionId.length > 120 ||
      typeof body.turn !== "string" || !/^[\w-]{32}$/.test(body.turn) ||
      typeof body.text !== "string" || !body.text.trim() || body.text.length > MAX_CLOUD_SPEECH_LENGTH) {
    return problem(400);
  }

  try {
    const access = await prepareAgentRequest(request, { sessionId: body.sessionId });
    if (access.response) return access.response;
    const upstream = await fetch(agentUrl() + "/voice", {
      method: "POST",
      headers: access.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ turn: body.turn, text: body.text, session_id: access.sessionId }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]),
      redirect: "error",
      cache: "no-store",
    });
    if (!upstream.ok || !upstream.body || upstream.headers.get("content-type") !== "audio/mpeg") {
      await upstream.body?.cancel().catch(() => {});
      return problem([403, 429].includes(upstream.status) ? upstream.status : 503);
    }
    return new Response(upstream.body, { headers: {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "private, no-store, no-transform",
    } });
  } catch {
    return problem(503);
  }
}

