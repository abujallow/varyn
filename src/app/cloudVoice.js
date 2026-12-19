export const CLOUD_VOICE_ENABLED = process.env.NEXT_PUBLIC_VARYN_CLOUD_VOICE_PREVIEW === "1";
export const CLOUD_VOICE_KEY = "varyn.voice.cloud.v1";
export const MAX_CLOUD_SPEECH_LENGTH = 360;

export const CLOUD_VOICES = Object.freeze({
  hannah: { label: "Hannah · Feminine" },
  adrian: { label: "Adrian · Masculine" },
});

export function readCloudVoice(value) {
  return Object.hasOwn(CLOUD_VOICES, value) ? value : "hannah";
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

