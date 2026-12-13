import { KokoroTTS } from "kokoro-js";
import { env } from "@huggingface/transformers";
import { VOICE_PROFILES } from "./voiceProfiles.js";

env.allowLocalModels = false;
env.remotePathTemplate = `{model}/resolve/${MODEL_REVISION}/`;
env.backends.onnx.wasm.wasmPaths = new URL("./", self.location.href).href;
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.proxy = false;

let engine;
let queue = Promise.resolve();
let latestRun = 0;

function getEngine() {
  engine ??= KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", {
    dtype: "q8",
    device: "wasm",
  }).catch((error) => {
    engine = undefined;
    throw error;
  });
  return engine;
}

self.onmessage = ({ data: { id, run, text, profile, warm } }) => {
  if (warm) {
    getEngine().catch(() => {});
    return;
  }
  latestRun = run;
  if (!text) return;
  queue = queue.then(async () => {
    if (run !== latestRun) return;
    try {
      const voice = VOICE_PROFILES[profile];
      if (!voice) throw new Error("Unknown voice profile");
      const model = await getEngine();
      if (run !== latestRun) return;
      const { audio, sampling_rate: sampleRate } = await model.generate(text, {
        voice: voice.modelVoice,
        speed: voice.speed,
      });
      if (run === latestRun) self.postMessage({ id, audio, sampleRate }, [audio.buffer]);
    } catch {
      if (run === latestRun) self.postMessage({ id, error: true });
    }
  });
};
