import { describe, expect, it } from "vitest";
import { batchCloudSpeech, readCloudVoice } from "../cloudVoice";

const storage = (entries = {}) => ({ getItem: (key) => entries[key] ?? null });

describe("Cloud Voice", () => {
  it("defaults to Hannah, retains the current choice and preserves Off from both older storage formats", () => {
    expect(readCloudVoice(storage())).toBe("hannah");
    expect(readCloudVoice(storage({ "varyn.voice.selection.v4": "adrian" }))).toBe("adrian");
    expect(readCloudVoice(storage({ "varyn.voice.mode.v3": "off" }))).toBe("off");
    expect(readCloudVoice(storage({ "varyn.voice.profile.v2": "" }))).toBe("off");
  });

  it("maps approved preview preferences and recognizable legacy alternatives", () => {
    expect(readCloudVoice(storage({ "varyn.voice.mode.v3": "cloud", "varyn.voice.cloud.v1": "adrian" }))).toBe("adrian");
    expect(readCloudVoice(storage({ "varyn.voice.mode.v3": "neural", "varyn.voice.profile.v2": "michael" }))).toBe("adrian");
    expect(readCloudVoice(storage({ "varyn.voice.mode.v3": "fast", "varyn.voice.native.v3": '["id","Microsoft David",true]' }))).toBe("adrian");
  });

  it("batches nearby sentences without crossing a paragraph or the input limit", () => {
    expect(batchCloudSpeech([
      { text: "One.", pauseAfterMs: 0 },
      { text: "Two.", pauseAfterMs: 240 },
      { text: "Three.", pauseAfterMs: 0 },
      { text: "x".repeat(359), pauseAfterMs: 0 },
    ])).toEqual([
      { text: "One. Two.", pauseAfterMs: 240 },
      { text: "Three.", pauseAfterMs: 0 },
      { text: "x".repeat(359), pauseAfterMs: 0 },
    ]);
  });
});

