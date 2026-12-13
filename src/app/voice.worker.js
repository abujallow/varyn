import { KokoroTTS } from "kokoro-js";
import { env } from "@huggingface/transformers";
import { VOICE_PROFILES } from "./voiceProfiles.js";

env.allowLocalModels = false;
env.remotePathTemplate = `{model}/resolve/${MODEL_REVISION}/`;
env.backends.onnx.wasm.wasmPaths = new URL(`runtime/${RUNTIME_VERSION}/`, self.location.href).href;
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.proxy = false;

let engine;
let queue = Promise.resolve();
let latestRun = 0;
let selectedProfile;
let loadingTiming = [];
const now = () => performance.timeOrigin + performance.now();

function getEngine() {
  if (engine) return engine;
  const start = now();
  let assetStart;
  let assetEnd;
  engine = KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-v1.0-ONNX", {
    dtype: "q8",
    device: "wasm",
    progress_callback: ({ file, status }) => {
      if (file?.endsWith("model_quantized.onnx")) {
        if (status === "initiate") assetStart = now();
        if (status === "done") assetEnd = now();
      }
    },
  }).then((model) => {
    const end = now();
    loadingTiming = [["model-load", start, end], ["initialization", assetEnd || start, end]];
    if (assetStart && assetEnd) loadingTiming.push(["model-asset-load", assetStart, assetEnd]);
    return model;
  }).catch((error) => {
    engine = undefined;
    throw error;
  });
  return engine;
}

function readiness(profile, state) {
  self.postMessage({ type: "readiness", profile, state, timing: loadingTiming });
  loadingTiming = [];
}

self.onmessage = ({ data: { id, run, text, profile, warm, prime } }) => {
  const voice = VOICE_PROFILES[profile];
  if (warm) {
    if (!voice || selectedProfile === profile) return;
    selectedProfile = profile;
    readiness(profile, "Initializing voice…");
    const queuedRun = latestRun;
    const loading = getEngine();
    const priming = prime ? queue.then(async () => {
      try {
        const model = await loading;
        if (queuedRun === latestRun && profile === selectedProfile) {
          const start = now();
          await model.generate("Ready.", { voice: voice.modelVoice, speed: voice.speed });
          loadingTiming.push(["inference-warmup", start, now()]);
        }
      } catch {
        return false;
      }
      return true;
    }) : null;
    if (priming) queue = priming;
    void loading.then(async () => {
      const ready = await priming;
      if (profile !== selectedProfile) return;
      if (ready === false) selectedProfile = undefined;
      readiness(profile, ready === false ? "Voice unavailable" : "Ready");
    }).catch(() => {
      if (profile === selectedProfile) {
        selectedProfile = undefined;
        readiness(profile, "Voice unavailable");
      }
    });
    return;
  }
  latestRun = run;
  if (!text) return;
  queue = queue.then(async () => {
    if (run !== latestRun) return;
    try {
      if (!voice) throw new Error("Unknown voice profile");
      const model = await getEngine();
      if (run !== latestRun) return;
      if (loadingTiming.length) readiness(profile, "Ready");
      const start = now();
      const { audio, sampling_rate: sampleRate } = await model.generate(text, {
        voice: voice.modelVoice,
        speed: voice.speed,
      });
      if (run === latestRun) self.postMessage({ id, audio, sampleRate, synthesis: [start, now()] }, [audio.buffer]);
    } catch {
      if (run === latestRun) self.postMessage({ id, error: true });
    }
  });
};
