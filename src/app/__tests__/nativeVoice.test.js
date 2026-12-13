import { describe, expect, it, vi } from "vitest";
import { createNativeVoicePlayer, nativeVoiceKey, resolveNativeVoice } from "../nativeVoice";

const local = { name: "Microsoft Zira - English (United States)", voiceURI: "zira", lang: "en-US", localService: true };
const remote = { name: "American Online", voiceURI: "online", lang: "en-US", localService: false };
const french = { name: "French", voiceURI: "french", lang: "fr-FR", localService: true };

describe("Fast Voice", () => {
  it("defaults only to a known local American English voice", () => {
    expect(resolveNativeVoice([remote, french, local], "")).toBe(local);
    expect(resolveNativeVoice([remote, french], "")).toBeUndefined();
  });

  it("honors the exact selected voice and never falls back after it disappears", () => {
    expect(resolveNativeVoice([local, remote], nativeVoiceKey(remote))).toBe(remote);
    expect(resolveNativeVoice([local], nativeVoiceKey(remote))).toBeUndefined();
    expect(resolveNativeVoice([french, local], nativeVoiceKey(french))).toBeUndefined();
  });

  it("cancels the selected utterance without starting another one", async () => {
    const speak = vi.fn();
    const cancel = vi.fn();
    const player = createNativeVoicePlayer({
      speechSynthesis: { getVoices: () => [local, remote], speak, cancel },
      SpeechSynthesisUtterance: class {},
      setTimeout,
      clearTimeout,
    });
    const playback = player.play([{ text: "One." }, { text: "Two." }], nativeVoiceKey(remote), () => {});
    expect(speak.mock.calls[0][0].voice).toBe(remote);
    player.cancel();
    await expect(playback).rejects.toMatchObject({ name: "AbortError" });
    expect(speak).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
