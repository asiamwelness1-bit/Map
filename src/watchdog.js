import "dotenv/config";
import chokidar from "chokidar";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateEpisode, generateNarrationAudio, getCountryCodes, validateEpisode } from "./gemini/generator.js";
import { renderVideo } from "./renderer/render_video.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inbox = path.join(root, "inbox");
const jobs = path.join(root, "jobs");
const out = path.join(root, "out");
const activeFiles = new Set();

function jobSlug(filename) {
  const stem = path.basename(filename, path.extname(filename));
  return stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "story";
}

function targetDuration(filename) {
  const match = filename.match(/(?:^|[_-])(\d{1,2})s(?=\.|$|[_-])/i);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return seconds > 0 && seconds <= 60 ? seconds : undefined;
}

function scriptOptions(filename, script) {
  const durationSeconds = targetDuration(filename);
  return {
    requiredHighlights: requiredCountryHighlights(script),
    preserveScript: true,
    ...(durationSeconds ? { targetDurationSeconds: durationSeconds } : {}),
  };
}

async function buildFromInbox(filePath, { stableJobId = false } = {}) {
  const filename = path.basename(filePath);
  const extension = path.extname(filename).toLowerCase();
  if (![".txt", ".json"].includes(extension)) return;
  const slug = jobSlug(filename);
  const jobId = stableJobId ? slug.replaceAll("-", "_") : `${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${slug}`;
  const jobPath = path.join(jobs, jobId);
  await mkdir(jobPath, { recursive: true });
  const sourcePath = path.join(jobPath, `source${extension}`);
  const scenePath = path.join(jobPath, "scene.json");
  const audioPath = path.join(jobPath, "narration.wav");
  await copyFile(filePath, sourcePath);

  const source = await readFile(filePath, "utf8");
  let episode;
  if (extension === ".json") {
    let parsed;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw new Error(`${filename} is not valid JSON: ${error.message}`);
    }
    if (parsed && Array.isArray(parsed.scenes)) {
      episode = validateEpisode(parsed, await getCountryCodes());
    } else {
      const script = parsed?.script ?? parsed?.topic;
      if (typeof script !== "string" || !script.trim()) {
        throw new Error(`${filename} must be a scene plan or contain a non-empty "script" or "topic" field.`);
      }
      episode = await generateEpisode(script, scriptOptions(filename, script));
    }
  } else {
    episode = await generateEpisode(source, scriptOptions(filename, source));
  }

  await writeFile(scenePath, `${JSON.stringify(episode, null, 2)}\n`);
  const audio = process.env.GEMINI_API_KEY
    ? await generateNarrationAudio(episode.narration)
    : null;
  if (audio) await writeFile(audioPath, audio);

  const outputPath = path.join(out, `${jobId}.mp4`);
  const previewPath = path.join(out, `${jobId}_preview.jpg`);
  await renderVideo({
    scenePath,
    outputPath,
    ...(audio ? { audioPath } : {}),
    previewPath,
  });
  console.log(`Completed inbox item ${filename}: ${outputPath} and ${previewPath}`);
}

function requiredCountryHighlights(script) {
  const required = [];
  if (/\bSouth Africa\b/i.test(script)) required.push("ZAF");
  if (/\bLesotho\b/i.test(script)) required.push("LSO");
  return required;
}

await mkdir(inbox, { recursive: true });
await mkdir(jobs, { recursive: true });
await mkdir(out, { recursive: true });

if (process.argv.includes("--once")) {
  const entries = await readdir(inbox, { withFileTypes: true });
  const inputs = entries
    .filter((entry) => entry.isFile() && [".txt", ".json"].includes(path.extname(entry.name).toLowerCase()))
    .map((entry) => path.join(inbox, entry.name))
    .sort();
  if (inputs.length === 0) {
    throw new Error(`No .txt or .json inputs found in ${inbox}.`);
  }
  for (const input of inputs) {
    await buildFromInbox(input, { stableJobId: true });
  }
  process.exit(0);
}

const watcher = chokidar.watch(inbox, {
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 800, pollInterval: 100 },
  ignored: (filePath) => path.basename(filePath).startsWith("."),
});
watcher.on("add", (filePath) => {
  if (activeFiles.has(filePath)) return;
  activeFiles.add(filePath);
  buildFromInbox(filePath)
    .catch((error) => console.error(`Inbox build failed for ${filePath}: ${error.message}`))
    .finally(() => activeFiles.delete(filePath));
});
watcher.on("error", (error) => console.error(`Inbox watcher error: ${error.message}`));
watcher.on("ready", () => console.log(`Watching ${inbox} for .txt and .json story files`));
