import { describe, expect, it } from "vitest";
import { prepareVoiceParts } from "../voicePlayback";
import { readVoiceProfile, VOICE_PROFILES } from "../voiceProfiles";

describe("Voice 2.0", () => {
  it("keeps exact listed identities and treats unknown stored profiles as off", () => {
    expect(readVoiceProfile("michael")).toBe("michael");
    expect(readVoiceProfile("heart")).toBe("heart");
    expect(readVoiceProfile("French")).toBe("");
    expect(readVoiceProfile("__proto__")).toBe("");
    expect(VOICE_PROFILES.michael.modelVoice).toBe("am_michael");
    expect(VOICE_PROFILES.heart.modelVoice).toBe("af_heart");
  });

  it("expands company name, ticker, dates and precise financial values for speech", () => {
    const parts = prepareVoiceParts("Varyn tracked $AAPL on 2026-12-12. The S&P 500 fell -1.125% and revenue was $1.5B.");
    const text = parts.map((part) => part.text).join(" ");
    expect(text).toContain("Vair-in tracked A A P L");
    expect(text).toContain("December twelfth, twenty twenty six");
    expect(text).toContain("S and P 500 fell minus one point one two five percent");
    expect(text).toContain("one point five billion dollars");
  });

  it("preserves paragraph pauses and skips fenced code", () => {
    const parts = prepareVoiceParts("First response.\n\n\`\`\`\nignore. this. block.\n\`\`\`Second response.", 220);
    expect(parts).toEqual([
      { text: "First response.", pauseAfterMs: 220 },
      { text: "Second response.", pauseAfterMs: 0 },
    ]);
  });
});
