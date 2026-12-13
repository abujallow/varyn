const phonemizerUrl = "https://cdn.jsdelivr.net/npm/phonemizer@1.2.1/dist/phonemizer.js";
const integrity = "sha256-GTSB9HT3weqB3zGV0YtF3473JU29zLPxk9YCFcSJe+w=";
let phonemizer;

async function loadPhonemizer() {
  const response = await fetch(phonemizerUrl, { integrity, referrerPolicy: "no-referrer", credentials: "omit" });
  if (!response.ok) throw new Error("Phonemizer unavailable");
  const url = URL.createObjectURL(await response.blob());
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function phonemize(...args) {
  phonemizer ??= loadPhonemizer().catch((error) => {
    phonemizer = undefined;
    throw error;
  });
  return (await phonemizer).phonemize(...args);
}
