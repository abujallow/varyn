import { describe, expect, it } from "vitest";
import { completedSpeechPrefix, createSpeechFeed, prepareVoiceParts, remainingSpeechText } from "../voicePlayback";

describe("Streaming voice text", () => {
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

});
