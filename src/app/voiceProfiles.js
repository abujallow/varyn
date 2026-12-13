export const DEFAULT_VOICE_PROFILE = "heart";
export const VOICE_PREFERENCE_KEY = "varyn.voice.profile.v2";

export const VOICE_PROFILES = Object.freeze({
  michael: { label: "Michael · Masculine", modelVoice: "am_michael", speed: 0.94 },
  heart: { label: "Heart · Feminine", modelVoice: "af_heart", speed: 0.94 },
});

export function readVoiceProfile(value) {
  if (value === null) return DEFAULT_VOICE_PROFILE;
  return Object.hasOwn(VOICE_PROFILES, value) ? value : "";
}

export const VOICE_PREVIEW = "Varyn is online. On 2026-12-12, the S&P 500 gained 1.25%. The ticker AAPL closed at $189.42, and the 10-year yield rose by 5 basis points.";
