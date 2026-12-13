import { sanitizeForSpeech, splitForSpeech } from "./speech";

const MODEL_TIMEOUT_MS = 120_000;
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

export function allowsVoicePreload(browser) {
  const { connection, deviceMemory, hardwareConcurrency } = browser.navigator;
  return supportsVoicePlayback(browser)
    && browser.document.visibilityState === "visible"
    && !browser.matchMedia?.("(prefers-reduced-data: reduce)").matches
    && !connection?.saveData
    && !/^(slow-2g|2g|3g)$/.test(connection?.effectiveType || "")
    && !(deviceMemory && deviceMemory <= 4)
    && !(hardwareConcurrency && hardwareConcurrency <= 4);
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

export function supportsVoicePlayback(browser) {
  return Boolean(browser?.AudioContext && browser.Worker && browser.WebAssembly);
}

export function createVoicePlayer(onReadiness) {
  let context;
  let worker;
  let active;
  let nextId = 0;
  let readyProfile;

  function getWorker() {
    if (!worker) {
      const current = new Worker("/voice-engine/worker.js", { type: "module" });
      worker = current;
      current.addEventListener("message", ({ data }) => {
        if (worker !== current || data.type !== "readiness") return;
        if (data.state === "Ready") readyProfile = data.profile;
        if (data.timing) {
          const offset = performance.timeOrigin;
          for (const [name, start, end] of data.timing) measureVoice(name, start - offset, end - offset);
        }
        onReadiness?.(data.profile, data.state);
      });
      current.addEventListener("error", () => {
        current.terminate();
        if (worker === current) worker = undefined;
        readyProfile = undefined;
        onReadiness?.(null, "Voice unavailable");
      }, { once: true });
    }
    return worker;
  }

  function unlock() {
    if (!supportsVoicePlayback(window)) return false;
    try {
      context ??= new AudioContext();
      context.resume().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  function cancel() {
    if (!active) return;
    active.abort();
    active = undefined;
    worker?.postMessage({ run: ++nextId });
  }

  function render(part, profile, run, signal) {
    const id = ++nextId;
    return waitForAbortable(signal, (resolve, reject) => {
      const currentWorker = worker;
      const onMessage = ({ data }) => {
        if (data.id !== id) return;
        if (data.error || !data.audio?.length) reject(new Error("The selected voice could not load or generate audio. Try Preview voice again."));
        else {
          if (data.synthesis) {
            const origin = performance.timeOrigin;
            measureVoice("synthesis", data.synthesis[0] - origin, data.synthesis[1] - origin);
          }
          resolve(data);
        }
      };
      const onError = () => {
        currentWorker.terminate();
        worker = undefined;
        reject(new Error("The voice engine is unavailable in this browser."));
      };
      const timer = setTimeout(() => {
        currentWorker.terminate();
        worker = undefined;
        readyProfile = undefined;
        reject(new Error("The voice engine timed out. Try Preview voice again."));
      }, MODEL_TIMEOUT_MS);
      currentWorker.addEventListener("message", onMessage);
      currentWorker.addEventListener("error", onError);
      currentWorker.postMessage({ id, run, text: part.text, profile });
      return () => {
        clearTimeout(timer);
        currentWorker.removeEventListener("message", onMessage);
        currentWorker.removeEventListener("error", onError);
      };
    }).then((data) => ({ data }), (error) => ({ error }));
  }

  async function play(parts, profile, onState) {
    cancel();
    if (!context) throw new Error("Audio unavailable. Select Preview voice to enable it.");
    const controller = new AbortController();
    active = controller;
    const signal = controller.signal;
    const run = ++nextId;

    const reader = parts.getReader?.();
    const iterator = reader ? undefined : parts[Symbol.iterator]();
    const next = async () => {
      const { value, done } = reader
        ? await waitForAbortable(signal, (resolve, reject) => {
          reader.read().then(resolve, reject);
        })
        : iterator.next();
      return done ? null : { part: value, rendered: render(value, profile, run, signal) };
    };

    try {
      getWorker();
      let pending = next();
      while (true) {
        onState("preparing");
        const item = await pending;
        if (!item) break;
        const { part, rendered } = item;
        const { data, error } = await rendered;
        signal.throwIfAborted();
        if (error) throw error;
        const { audio, sampleRate } = data;
        if (context.state !== "running") throw new Error("Audio playback is blocked. Select Preview voice to enable it.");
        // The next sentence can render while this one plays.
        pending = next().catch(() => null);
        const buffer = context.createBuffer(1, audio.length, sampleRate);
        buffer.copyToChannel(audio, 0);
        await waitForAbortable(signal, (resolve) => {
          const source = context.createBufferSource();
          source.buffer = buffer;
          source.connect(context.destination);
          source.onended = resolve;
          source.start();
          onState("speaking");
          return () => {
            source.onended = null;
            if (signal.aborted) source.stop();
            source.disconnect();
          };
        });
        if (part.pauseAfterMs) await waitForAbortable(signal, (resolve) => {
          const timer = setTimeout(resolve, part.pauseAfterMs);
          return () => clearTimeout(timer);
        });
      }
    } finally {
      if (active === controller) cancel();
      reader?.cancel().catch(() => {});
    }
  }

  function dispose() {
    cancel();
    worker?.terminate();
    worker = undefined;
    readyProfile = undefined;
    context?.close().catch(() => {});
    context = undefined;
  }

  function warm(profile, prime = false) {
    if (readyProfile === profile) return;
    try {
      getWorker().postMessage({ warm: true, profile, prime });
    } catch {
      // Playback reports initialization failures when audio is requested.
    }
  }

  return { unlock, warm, play, cancel, dispose };
}

