export const CLOUD_VOICE_KEY = "varyn.voice.selection.v4";
export const MAX_CLOUD_SPEECH_LENGTH = 360;

export const CLOUD_VOICES = Object.freeze({
  hannah: { label: "Hannah · Feminine" },
  adrian: { label: "Adrian · Masculine" },
});

export function readCloudVoice(storage) {
  const current = storage.getItem(CLOUD_VOICE_KEY);
  if (current === "off" || Object.hasOwn(CLOUD_VOICES, current)) return current;
  const mode = storage.getItem("varyn.voice.mode.v3");
  const oldProfile = storage.getItem("varyn.voice.profile.v2");
  if (mode === "off" || (!mode && oldProfile === "")) return "off";
  if (mode === "cloud" && storage.getItem("varyn.voice.cloud.v1") === "adrian") return "adrian";
  if (mode === "neural" && oldProfile === "michael") return "adrian";
  if (mode === "fast") {
    try {
      const [, name] = JSON.parse(storage.getItem("varyn.voice.native.v3")) || [];
      if (/\b(?:David|Mark|Alex)\b/i.test(name || "")) return "adrian";
    } catch {
      // A malformed legacy identifier falls back to Hannah.
    }
  }
  return "hannah";
}

export function batchCloudSpeech(parts) {
  const batches = [];
  for (const part of parts) {
    const last = batches.at(-1);
    if (last && !last.pauseAfterMs && last.text.length + part.text.length + 1 <= MAX_CLOUD_SPEECH_LENGTH) {
      last.text += " " + part.text;
      last.pauseAfterMs = part.pauseAfterMs;
    } else {
      batches.push({ ...part });
    }
  }
  return batches;
}

