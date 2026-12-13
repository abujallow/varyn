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

function waitForAbortable(signal, start) {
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

export function createVoicePlayer() {
  let context;
  let worker;
  let active;
  let nextId = 0;

  function getWorker() {
    if (!worker) {
      const current = new Worker("/voice-engine/worker.js", { type: "module" });
      worker = current;
      current.addEventListener("error", () => {
        current.terminate();
        if (worker === current) worker = undefined;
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
        else resolve(data);
      };
      const onError = () => {
        currentWorker.terminate();
        worker = undefined;
        reject(new Error("The voice engine is unavailable in this browser."));
      };
      const timer = setTimeout(() => {
        currentWorker.terminate();
        worker = undefined;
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

    try {
      getWorker();
      let pending = render(parts[0], profile, run, signal);
      for (const [index, part] of parts.entries()) {
        onState("preparing");
        const { data, error } = await pending;
        signal.throwIfAborted();
        if (error) throw error;
        const { audio, sampleRate } = data;
        if (context.state !== "running") throw new Error("Audio playback is blocked. Select Preview voice to enable it.");
        if (parts[index + 1]) pending = render(parts[index + 1], profile, run, signal);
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
    }
  }

  function dispose() {
    cancel();
    worker?.terminate();
    worker = undefined;
    context?.close().catch(() => {});
    context = undefined;
  }

  function warm() {
    try {
      getWorker().postMessage({ warm: true });
    } catch {
      // Playback reports initialization failures when audio is requested.
    }
  }

  return { unlock, warm, play, cancel, dispose };
}

