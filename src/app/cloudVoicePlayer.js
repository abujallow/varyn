import { waitForAbortable } from "./voicePlayback";

export function createCloudVoicePlayer(browser = window) {
  let context;
  let active;

  function unlock() {
    if (!browser.AudioContext) return false;
    try {
      context ??= new browser.AudioContext();
      context.resume().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  function cancel() {
    active?.abort();
    active = undefined;
  }

  async function render(part, profile, signal) {
    const response = await browser.fetch("/api/varyn/voice", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: part.text, profile }),
      signal,
    });
    if (response.status === 429) throw new Error("Cloud Voice is busy. Fast Voice and text chat are available.");
    if (!response.ok || response.headers.get("content-type") !== "audio/mpeg") {
      throw new Error("Cloud Voice is unavailable. Fast Voice and text chat are available.");
    }
    const encoded = await response.arrayBuffer();
    signal.throwIfAborted();
    return context.decodeAudioData(encoded);
  }

  async function play(parts, profile, onState) {
    cancel();
    if (!context) throw new Error("Select Preview voice to enable playback.");
    const controller = new AbortController();
    const { signal } = controller;
    active = controller;
    const reader = parts.getReader?.();
    const iterator = reader ? undefined : parts[Symbol.iterator]();
    const next = async () => {
      const { value, done } = reader ? await reader.read() : iterator.next();
      if (done || signal.aborted) return null;
      return { part: value, audio: render(value, profile, signal).then((buffer) => ({ buffer }), (error) => ({ error })) };
    };
    const stopFeed = () => reader?.cancel().catch(() => {});
    signal.addEventListener("abort", stopFeed, { once: true });

    try {
      let pending = next();
      for (;;) {
        onState("preparing");
        const item = await pending;
        if (!item) break;
        const { buffer, error } = await item.audio;
        signal.throwIfAborted();
        if (error) throw error;
        if (context.state !== "running") throw new Error("Audio playback is blocked. Select Preview voice to enable it.");
        pending = next();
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
        if (item.part.pauseAfterMs) await waitForAbortable(signal, (resolve) => {
          const timer = setTimeout(resolve, item.part.pauseAfterMs);
          return () => clearTimeout(timer);
        });
      }
    } finally {
      if (active === controller) cancel();
      stopFeed();
    }
  }

  function dispose() {
    cancel();
    context?.close().catch(() => {});
    context = undefined;
  }

  return { unlock, play, cancel, dispose };
}

