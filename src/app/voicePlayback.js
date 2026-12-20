import { sanitizeForSpeech, splitForSpeech } from "./speech";

const MAX_CHUNK_LENGTH = 240;

export function prepareVoiceParts(text, paragraphPause) {
  const pronounce = (ticker) => [...ticker].join(" ");
  const normalized = String(text ?? "")
    .replace(/\bVaryn\b/gi, "Vair-in")
    .replace(/\bS&P\b/g, "S and P")
    .replace(/\bP\/E\b/g, "P E")
    .replace(/\b(?:ETF|GDP|CPI|FOMC|SEC|EPS|CFPB|USD|IPO|ROI)\b/g, pronounce)
    .replace(/(?:\$|\b(?:ticker\s+|NASDAQ:\s*|NYSE:\s*))([A-Z]{1,6}(?:\.[A-Z])?)\b/g, (match, ticker) => (
      match.replace(ticker, pronounce(ticker.replace(".", " "))).replace(/^\$/, "")
    ));
  return splitForSpeech(normalized.replace(/```[\s\S]*?```/g, " "), paragraphPause).flatMap(({ sentences, pauseAfterMs }) => {
    const chunks = sentences.flatMap((sentence) => {
      const content = sanitizeForSpeech(sentence);
      if (!content) return [];
      const ending = sentence.trim().match(/[.!?]$/)?.[0] || ".";
      const parts = content.match(new RegExp(`.{1,${MAX_CHUNK_LENGTH}}(?:\\s|$)|\\S+`, "g")) || [];
      return parts.map((part, index) => part.trim() + (index === parts.length - 1 ? ending : ","));
    });
    return chunks.map((chunk, index) => ({
      text: chunk.trim(),
      pauseAfterMs: index === chunks.length - 1 ? pauseAfterMs : 0,
    }));
  });
}

const sentenceSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("en-US", { granularity: "sentence" })
  : null;

export function completedSpeechPrefix(text) {
  if (!sentenceSegmenter) return "";
  // Defer markdown blocks and links until the final text can be sanitized as a whole.
  const boundary = text.search(/`|\[/);
  const safe = boundary < 0 ? text : text.slice(0, boundary);
  const segments = [...sentenceSegmenter.segment(safe)];
  const abbreviation = /\b(?:[A-Z]|Mr|Mrs|Ms|Dr|St|Sr|Jr|Co|Inc|Ltd|vs|etc)\.[”"')]*\s*$/u;
  let end = 0;
  for (const { segment, index } of segments) {
    const terminal = /[.!?][”"')]*\s+$/u.test(segment);
    if (terminal && !abbreviation.test(segment)) end = index + segment.length;
  }
  return safe.slice(0, end);
}

export function remainingSpeechText(text, committed, final) {
  const prefix = final ? committed.trimEnd() : committed;
  const remaining = text.slice(prefix.length);
  if (final && (!text.startsWith(prefix) || (prefix && /^\S/.test(remaining)))) return null;
  return remaining;
}

export function createSpeechFeed() {
  let controller;
  const parts = new ReadableStream({
    start(stream) { controller = stream; },
    cancel() { controller = undefined; },
  });
  return {
    parts,
    push(chunks) {
      if (controller) chunks.forEach((chunk) => controller.enqueue(chunk));
    },
    close() {
      controller?.close();
      controller = undefined;
    },
  };
}

export function measureVoice(name, start, end = performance.now()) {
  performance.measure(`varyn:voice:${name}`, { start, end });
}

export function waitForAbortable(signal, start) {
  return new Promise((resolve, reject) => {
    let cleanup;
    const finish = (callback, value) => {
      signal.removeEventListener("abort", abort);
      cleanup?.();
      callback(value);
    };
    const abort = () => finish(reject, signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      cleanup = start((value) => finish(resolve, value), (error) => finish(reject, error));
    } catch (error) {
      finish(reject, error);
    }
  });
}
