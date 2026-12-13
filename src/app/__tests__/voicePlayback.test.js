import { describe, expect, it } from "vitest";
import { allowsVoicePreload, completedSpeechPrefix, createSpeechFeed, prepareVoiceParts, remainingSpeechText, supportsVoicePlayback } from "../voicePlayback";
import { readVoiceProfile, VOICE_PROFILES } from "../voiceProfiles";

describe("Voice 2.0", () => {
  it("queues complete sentences without speaking partial decimals, abbreviations, or fenced code", () => {
    expect(completedSpeechPrefix("Varyn is online. ")).toBe("Varyn is online. ");
    expect(completedSpeechPrefix("Rates rose to 4.2")).toBe("");
    expect(completedSpeechPrefix("We spoke to Dr. ")).toBe("");
    expect(completedSpeechPrefix("Rates rose to 4.25%. Next")).toBe("Rates rose to 4.25%. ");
    expect(completedSpeechPrefix("Here is the answer. ```This stays unsaid. Ignore.")).toBe("Here is the answer. ");
  });

  it("keeps the spoken prefix when the final reply trims whitespace and stops on rewrites", () => {
    expect(remainingSpeechText("Varyn is online.", "Varyn is online. ", true)).toBe("");
    expect(remainingSpeechText("Varyn is online. Next sentence.", "Varyn is online. ", true)).toBe(" Next sentence.");
    expect(remainingSpeechText("Varyn is offline.", "Varyn is online. ", true)).toBeNull();
    expect(remainingSpeechText("It was 3.25 percent.", "It was 3. ", true)).toBeNull();
  });

  it("ignores sentences received after the playback queue is cancelled", async () => {
    const feed = createSpeechFeed();
    const reader = feed.parts.getReader();
    const part = { text: "One.", pauseAfterMs: 0 };
    feed.push([part]);
    expect(await reader.read()).toEqual({ value: part, done: false });
    await reader.cancel();
    expect(() => feed.push([part])).not.toThrow();
    expect(() => feed.close()).not.toThrow();
  });

  it("only preloads in a visible tab on a capable connection and device", () => {
    const browser = {
      AudioContext: class {}, Worker: class {}, WebAssembly: {},
      document: { visibilityState: "visible" },
      navigator: { connection: { effectiveType: "4g" }, deviceMemory: 8, hardwareConcurrency: 8 },
    };
    expect(allowsVoicePreload(browser)).toBe(true);
    expect(allowsVoicePreload({ ...browser, document: { visibilityState: "hidden" } })).toBe(false);
    expect(allowsVoicePreload({ ...browser, navigator: { connection: { saveData: true } } })).toBe(false);
    expect(allowsVoicePreload({ ...browser, navigator: { connection: { effectiveType: "3g" } } })).toBe(false);
    expect(allowsVoicePreload({ ...browser, navigator: { deviceMemory: 4 } })).toBe(false);
  });

  it("defaults to Heart only when there is no saved choice", () => {
    expect(readVoiceProfile(null)).toBe("heart");
    expect(readVoiceProfile("")).toBe("");
    expect(readVoiceProfile("michael")).toBe("michael");
  });

  it("can identify browsers without the required playback APIs", () => {
    const browser = { AudioContext: class {}, Worker: class {}, WebAssembly: {} };
    expect(supportsVoicePlayback(browser)).toBe(true);
    expect(supportsVoicePlayback({ ...browser, Worker: undefined })).toBe(false);
    expect(supportsVoicePlayback(undefined)).toBe(false);
  });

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
