import { measureVoice, waitForAbortable } from "./voicePlayback";

export const VOICE_MODE_KEY = "varyn.voice.mode.v3";
export const NATIVE_VOICE_KEY = "varyn.voice.native.v3";

const defaultLocalNames = [
  "Microsoft Zira - English (United States)",
  "Samantha",
  "Microsoft David - English (United States)",
  "Microsoft Mark - English (United States)",
  "Alex",
];

export function nativeVoiceKey(voice) {
  return JSON.stringify([voice.voiceURI, voice.name, voice.localService]);
}

export function americanVoices(voices) {
  return [...new Map(voices.filter((voice) => voice.lang.toLowerCase() === "en-us")
    .map((voice) => [nativeVoiceKey(voice), voice])).values()];
}

export function resolveNativeVoice(voices, saved) {
  const english = americanVoices(voices);
  if (saved) return english.find((voice) => nativeVoiceKey(voice) === saved);
  return defaultLocalNames.map((name) => english.find((voice) => (
    voice.localService === true && voice.name === name
  ))).find(Boolean);
}

export function createNativeVoicePlayer(browser) {
  const synthesis = browser.speechSynthesis;
  let active;

  function cancel() {
    active?.abort();
  }

  async function play(parts, key, onState) {
    cancel();
    const controller = new AbortController();
    active = controller;
    const signal = controller.signal;
    const reader = parts.getReader?.();
    const iterator = reader ? undefined : parts[Symbol.iterator]();

    try {
      while (!signal.aborted) {
        const { done, value: part } = reader
          ? await waitForAbortable(signal, (resolve, reject) => { reader.read().then(resolve, reject); })
          : iterator.next();
        if (done) break;
        const voice = resolveNativeVoice(synthesis.getVoices(), key);
        if (!voice) throw new Error("The selected Fast voice is unavailable. Choose another voice.");
        onState("preparing");
        await waitForAbortable(signal, (resolve, reject) => {
          const utterance = new browser.SpeechSynthesisUtterance(part.text);
          utterance.voice = voice;
          utterance.lang = voice.lang;
          const requested = performance.now();
          let started;
          const timer = browser.setTimeout(() => {
            controller.abort(new Error("Fast voice did not respond. Try Preview voice or choose another voice."));
          }, Math.max(10000, part.text.length * 150));
          utterance.onstart = () => {
            started = performance.now();
            measureVoice("native-start", requested, started);
            onState("speaking");
          };
          utterance.onend = () => {
            if (started !== undefined) measureVoice("native-playback", started);
            resolve();
          };
          utterance.onerror = ({ error }) => reject(new Error(
            error === "not-allowed"
              ? "Fast voice needs a click. Try Preview voice."
              : `Fast voice failed (${error || "unavailable"}). Choose another voice or try again.`,
          ));
          const cleanup = () => {
            browser.clearTimeout(timer);
            utterance.onstart = utterance.onend = utterance.onerror = null;
            if (signal.aborted) synthesis.cancel();
          };
          try {
            synthesis.speak(utterance);
          } catch (error) {
            cleanup();
            reject(error);
          }
          return cleanup;
        });
        if (part.pauseAfterMs) {
          await waitForAbortable(signal, (resolve) => {
            const timer = browser.setTimeout(resolve, part.pauseAfterMs);
            return () => browser.clearTimeout(timer);
          });
        }
      }
    } finally {
      if (active === controller) active = undefined;
      reader?.cancel().catch(() => {});
    }
  }

  return { play, cancel };
}
