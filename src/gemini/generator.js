import "dotenv/config";
import { GoogleGenAI } from "@google/genai";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipelineConfig } from "../../config/pipeline.config.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const countryDataPath = path.join(root, "assets/geojson/countries.geojson");

export async function getCountryCodes() {
  const data = JSON.parse(await readFile(countryDataPath, "utf8"));
  return new Set(
    data.features
      .map((feature) => feature.properties?.ISO_A3)
      .filter((code) => typeof code === "string" && code.length === 3),
  );
}

export function validateEpisode(episode, countryCodes) {
  const fail = (message) => {
    throw new Error(`Invalid scene JSON: ${message}`);
  };
  if (!episode || typeof episode !== "object" || Array.isArray(episode)) {
    fail("expected a JSON object");
  }
  if (typeof episode.title !== "string" || !episode.title.trim()) {
    fail("title must be a non-empty string");
  }
  if (
    !Number.isFinite(episode.durationSeconds) ||
    episode.durationSeconds <= 0 ||
    episode.durationSeconds > pipelineConfig.generation.maxDurationSeconds
  ) {
    fail(`durationSeconds must be between 0 and ${pipelineConfig.generation.maxDurationSeconds}`);
  }
  if (typeof episode.narration !== "string" || !episode.narration.trim()) {
    fail("narration must be a non-empty string");
  }
  if (!Array.isArray(episode.scenes) || episode.scenes.length === 0) {
    fail("scenes must contain at least one camera keyframe");
  }
  if (Math.abs(episode.scenes[0].start) > 0.05) {
    fail("the first camera keyframe must start at time zero");
  }
  let previousStart = -1;
  let previousEnd = 0;
  for (const [index, scene] of episode.scenes.entries()) {
    if (
      !Number.isFinite(scene.start) ||
      !Number.isFinite(scene.end) ||
      scene.start < 0 ||
      scene.end <= scene.start ||
      scene.end > episode.durationSeconds ||
      scene.start < previousStart
    ) {
      fail(`scenes[${index}] has invalid or out-of-order timing`);
    }
    if (index > 0 && Math.abs(scene.start - previousEnd) > 0.05) {
      fail(`scenes[${index}] must start when the previous camera scene ends`);
    }
    if (
      !Array.isArray(scene.center) ||
      scene.center.length !== 2 ||
      !Number.isFinite(scene.center[0]) ||
      !Number.isFinite(scene.center[1]) ||
      Math.abs(scene.center[0]) > 180 ||
      Math.abs(scene.center[1]) > 85
    ) {
      fail(`scenes[${index}].center must be [longitude, latitude] within map bounds`);
    }
    if (!Number.isFinite(scene.zoom) || scene.zoom < 0.5 || scene.zoom > 24) {
      fail(`scenes[${index}].zoom must be between 0.5 and 24`);
    }
    previousStart = scene.start;
    previousEnd = scene.end;
  }
  if (Math.abs(previousEnd - episode.durationSeconds) > 0.05) {
    fail("the final camera scene must end with the episode");
  }
  if (
    episode.fps !== undefined &&
    (!Number.isInteger(episode.fps) || episode.fps < 12 || episode.fps > 60)
  ) {
    fail("fps must be an integer from 12 to 60");
  }
  if (!Array.isArray(episode.highlightIso3)) {
    fail("highlightIso3 must be an array of ISO 3166-1 alpha-3 country codes");
  }
  for (const code of episode.highlightIso3) {
    if (typeof code !== "string" || !countryCodes.has(code)) {
      fail(`highlightIso3 contains a country code not present in the bundled GeoJSON: ${code}`);
    }
  }
  if (!Array.isArray(episode.subtitles) || episode.subtitles.length === 0) {
    fail("subtitles must contain word-level timings");
  }
  let previousWordStart = -1;
  for (const [index, word] of episode.subtitles.entries()) {
    if (
      typeof word.text !== "string" ||
      !word.text.trim() ||
      /\s/.test(word.text.trim()) ||
      !Number.isFinite(word.start) ||
      !Number.isFinite(word.end) ||
      word.start < 0 ||
      word.end <= word.start ||
      word.end > episode.durationSeconds ||
      word.start < previousWordStart
    ) {
      fail(`subtitles[${index}] has invalid or out-of-order word timing`);
    }
    previousWordStart = word.start;
  }
  if (!Array.isArray(episode.callouts)) {
    fail("callouts must be an array");
  }
  for (const [index, callout] of episode.callouts.entries()) {
    if (
      !Number.isFinite(callout.at) ||
      callout.at < 0 ||
      callout.at > episode.durationSeconds ||
      !Array.isArray(callout.coordinate) ||
      callout.coordinate.length !== 2 ||
      !Number.isFinite(callout.coordinate[0]) ||
      !Number.isFinite(callout.coordinate[1]) ||
      Math.abs(callout.coordinate[0]) > 180 ||
      Math.abs(callout.coordinate[1]) > 85 ||
      typeof callout.label !== "string" ||
      !callout.label.trim()
    ) {
      fail(`callouts[${index}] must include a valid time, coordinate, and label`);
    }
  }
  return episode;
}

export function createWordTimings(narration, durationSeconds) {
  const words = [...narration.matchAll(/\d+(?:[,.]\d+)*|[\p{L}]+(?:['’][\p{L}]+)*/gu)];
  if (words.length === 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error("Cannot create word timings without narration and a positive duration.");
  }
  const entries = words.map((match, index) => {
    const nextStart = words[index + 1]?.index ?? narration.length;
    const gap = narration.slice(match.index + match[0].length, nextStart);
    const punctuation = gap.match(/^[,.;:!?]+/)?.[0] ?? "";
    const pause = /[.!?]/.test(punctuation) ? 0.28 : /[,;:]/.test(punctuation) ? 0.14 : 0;
    const syllables = Math.max(1, (match[0].match(/[aeiouy]+/gi) ?? []).length);
    return {
      text: `${match[0]}${punctuation}`,
      weight: syllables + (match[0].length > 8 ? 0.5 : 0),
      pause,
    };
  });
  const pauseTotal = entries.reduce((total, entry) => total + entry.pause, 0);
  const speakingDuration = Math.max(durationSeconds * 0.65, durationSeconds - pauseTotal);
  const totalWeight = entries.reduce((total, entry) => total + entry.weight, 0);
  let time = 0;
  return entries.map((entry) => {
    const start = time;
    time += (speakingDuration * entry.weight) / totalWeight + entry.pause;
    return {
      text: entry.text,
      start: Number(start.toFixed(3)),
      end: Number(Math.min(time, durationSeconds).toFixed(3)),
    };
  });
}

export async function generateEpisode(script, options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing. Add it to .env to generate scenes from scripts.");
  }
  const countryCodes = options.countryCodes ?? (await getCountryCodes());
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });
  const prompt = `Turn this short-form geography story into an accurate, visually paced map-video plan.
Return only JSON with this shape:
{
  "title": "short title",
  "durationSeconds": number,
  "narration": "spoken narration",
  "scenes": [{"start": number, "end": number, "center": [longitude, latitude], "zoom": number}],
  "highlightIso3": ["ISO alpha-3 codes"],
  "callouts": [{"at": number, "coordinate": [longitude, latitude], "label": "short label", "detail": "optional detail"}],
  "subtitles": [{"text": "one spoken word", "start": number, "end": number}]
}
Use 3-7 camera scenes, continuous non-overlapping scene timing, zoom values from 0.5 to 24, and word-level subtitle timings synchronized to the narration. Keep the narration under 60 seconds. Use only these country codes for highlightIso3: ${[...countryCodes].sort().join(", ")}. Choose geographic coordinates and country codes carefully; country highlighting is rendered from the bundled country polygons and must not be approximated. Preserve the supplied narration script verbatim; do not summarize, paraphrase, omit, or add spoken words.${options.targetDurationSeconds ? ` Set durationSeconds to exactly ${options.targetDurationSeconds} and time the scenes to fill the full duration.` : ""}
${options.requiredHighlights?.length ? `The following country highlights are mandatory and must all appear in highlightIso3: ${options.requiredHighlights.join(", ")}.` : ""}
Story/script:
${script}`;
  const response = await ai.models.generateContent({
    model: options.model ?? pipelineConfig.generation.model,
    contents: prompt,
    config: { responseMimeType: "application/json" },
  });
  const text = response.text;
  if (!text) {
    throw new Error("Gemini returned an empty scene response.");
  }
  let episode;
  try {
    episode = JSON.parse(text);
  } catch (error) {
    throw new Error("Gemini returned malformed scene JSON.", { cause: error });
  }
  if (options.targetDurationSeconds) {
    if (!Number.isFinite(episode.durationSeconds) || episode.durationSeconds <= 0) {
      throw new Error("Gemini returned an invalid duration; cannot retime the scene plan.");
    }
    const scale = options.targetDurationSeconds / episode.durationSeconds;
    episode.scenes = episode.scenes.map((scene) => ({
      ...scene,
      start: Number((scene.start * scale).toFixed(3)),
      end: Number((scene.end * scale).toFixed(3)),
    }));
    episode.callouts = episode.callouts.map((callout) => ({
      ...callout,
      at: Number((callout.at * scale).toFixed(3)),
    }));
    episode.durationSeconds = options.targetDurationSeconds;
  }
  if (options.preserveScript) {
    episode.narration = script.trim();
    episode.subtitles = createWordTimings(
      episode.narration,
      options.targetDurationSeconds ?? episode.durationSeconds,
    );
  }
  validateEpisode(episode, countryCodes);
  for (const code of options.requiredHighlights ?? []) {
    if (!episode.highlightIso3.includes(code)) {
      throw new Error(`Gemini scene plan omitted required country highlight ${code}.`);
    }
  }
  return episode;
}

function pcmToWav(pcm, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function generateNarrationAudio(narration, options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing. Add it to .env to generate narration audio.");
  }
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } });
  const response = await ai.models.generateContent({
    model: options.model ?? pipelineConfig.voice.model,
    contents: [{
      parts: [{
        text: `${pipelineConfig.voice.style}\nRead the following narration exactly as written. Do not summarize, omit, or add words. Deliver it at a brisk, clear short-form documentary pace.\n\n${narration}`,
      }],
    }],
    config: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: options.voice ?? pipelineConfig.voice.name },
        },
      },
    },
  });
  const audioPart = response.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data);
  if (!audioPart) {
    throw new Error("Gemini returned no narration audio.");
  }
  const rawAudio = Buffer.from(audioPart.inlineData.data, "base64");
  const wav =
    rawAudio.subarray(0, 4).toString() === "RIFF"
      ? rawAudio
      : pcmToWav(rawAudio);
  if (wav.length <= 44) {
    throw new Error("Gemini returned an empty or incomplete narration audio stream.");
  }
  return wav;
}

function getArgument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

async function main() {
  const inputPath = getArgument("--input");
  const outputPath = getArgument("--out");
  const audioPath = getArgument("--audio");
  if (!inputPath || !outputPath) {
    throw new Error("Usage: node src/gemini/generator.js --input script.txt --out scene.json [--audio narration.wav]");
  }
  const source = await readFile(inputPath, "utf8");
  const episode = await generateEpisode(source);
  await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(episode, null, 2)}\n`);
  if (audioPath) {
    const audio = await generateNarrationAudio(episode.narration);
    await mkdir(path.dirname(path.resolve(audioPath)), { recursive: true });
    await writeFile(audioPath, audio);
  }
  console.log(`Scene plan saved: ${path.resolve(outputPath)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Scene generation failed: ${error.message}`);
    process.exitCode = 1;
  });
}
