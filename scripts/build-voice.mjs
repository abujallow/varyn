import { build } from "esbuild";
import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";

const revision = "1939ad2a8e416c0acfeecc08a694d14ef25f2231";
const output = "public/voice-engine";
const runtime = "node_modules/@huggingface/transformers/dist";

await build({
  entryPoints: ["src/app/voice.worker.js"],
  outfile: `${output}/worker.js`,
  bundle: true,
  platform: "browser",
  alias: { phonemizer: "./src/app/voicePhonemizer.js" },
  format: "esm",
  minify: true,
  define: { MODEL_REVISION: JSON.stringify(revision) },
  plugins: [{
    name: "pin-kokoro-voice-weights",
    setup(build) {
      build.onLoad({ filter: /kokoro-js[\\/]dist[\\/]kokoro\.js$/ }, async ({ path }) => {
        const contents = await readFile(path, "utf8");
        const original = "/resolve/main/voices/";
        if (!contents.includes(original)) throw new Error("Kokoro voice URL changed; verify its revision before updating.");
        return { contents: contents.replaceAll(original, `/resolve/${revision}/voices/`) };
      });
    },
  }],
});

for (const file of await readdir(runtime)) {
  if (/^ort-.*\.(mjs|wasm)$/.test(file)) await copyFile(`${runtime}/${file}`, `${output}/${file}`);
}

await mkdir(`${output}/licenses`, { recursive: true });
await Promise.all([
  copyFile("node_modules/kokoro-js/LICENSE", `${output}/licenses/kokoro.txt`),
  copyFile(`${runtime}/../LICENSE`, `${output}/licenses/transformers.txt`),
  copyFile("scripts/voice-licenses/onnxruntime.txt", `${output}/licenses/onnxruntime.txt`),
]);
