import "dotenv/config";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import ffmpegPath from "ffmpeg-static";
import { pipelineConfig } from "../../config/pipeline.config.js";
import { getCountryCodes, validateEpisode } from "../gemini/generator.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const mimeTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".jpg", "image/jpeg"],
  [".png", "image/png"],
  [".ttf", "font/ttf"],
  [".wav", "audio/wav"],
]);

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

async function wavDuration(filePath) {
  const buffer = await readFile(filePath);
  if (buffer.subarray(0, 4).toString() !== "RIFF" || buffer.subarray(8, 12).toString() !== "WAVE") {
    return null;
  }
  const bytesPerSecond = buffer.readUInt32LE(28);
  if (bytesPerSecond === 0) return null;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const chunk = buffer.subarray(offset, offset + 4).toString();
    const length = buffer.readUInt32LE(offset + 4);
    if (chunk === "data") return length / bytesPerSecond;
    offset += 8 + length + (length % 2);
  }
  return null;
}

function audioFilter(duration, targetDuration) {
  const filters = [];
  if (duration && duration > targetDuration) {
    let tempo = duration / targetDuration;
    while (tempo > 2) {
      filters.push("atempo=2");
      tempo /= 2;
    }
    while (tempo < 0.5) {
      filters.push("atempo=0.5");
      tempo /= 0.5;
    }
    if (Math.abs(tempo - 1) > 0.005) filters.push(`atempo=${tempo.toFixed(5)}`);
  }
  filters.push("apad");
  return filters.join(",");
}

async function writePreview(videoPath, previewPath, time) {
  await mkdir(path.dirname(previewPath), { recursive: true });
  const process = spawn(
    ffmpegPath,
    [
      "-hide_banner",
      "-loglevel", "error",
      "-y",
      "-ss", String(time),
      "-i", videoPath,
      "-frames:v", "1",
      "-q:v", "2",
      "-update", "1",
      previewPath,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let errors = "";
  process.stderr.setEncoding("utf8");
  process.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  await new Promise((resolve, reject) => {
    process.once("error", reject);
    process.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not create preview JPEG: ${errors.trim()}`));
    });
  });
}

function createAssetServer() {
  const server = createServer(async (request, response) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    } catch {
      response.writeHead(400).end("Bad request");
      return;
    }
    const filePath = path.resolve(root, `.${pathname}`);
    if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        response.writeHead(404).end("Not found");
        return;
      }
      response.writeHead(200, {
        "Content-Type": mimeTypes.get(path.extname(filePath)) ?? "application/octet-stream",
        "Content-Length": info.size,
        "Cache-Control": "no-store",
      });
      createReadStream(filePath).pipe(response);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });
  return server;
}

export async function renderVideo({ scenePath, outputPath, audioPath, previewPath }) {
  if (!scenePath || !outputPath) {
    throw new Error("Both --scene and --out are required.");
  }
  if (!ffmpegPath) {
    throw new Error("FFmpeg was not found in the installed ffmpeg-static package.");
  }
  const absoluteScenePath = path.resolve(scenePath);
  const absoluteOutputPath = path.resolve(outputPath);
  const absolutePreviewPath = previewPath ? path.resolve(previewPath) : null;
  const sceneRelativePath = path.relative(root, absoluteScenePath);
  if (sceneRelativePath.startsWith("..") || path.isAbsolute(sceneRelativePath)) {
    throw new Error("Scene JSON must be inside the workspace.");
  }
  const episode = validateEpisode(
    JSON.parse(await readFile(absoluteScenePath, "utf8")),
    await getCountryCodes(),
  );
  const audio = audioPath ? path.resolve(audioPath) : null;
  const narrationDuration = audio ? await wavDuration(audio) : null;
  if (audio) {
    const info = await stat(audio);
    if (!info.isFile()) throw new Error(`Audio input is not a file: ${audio}`);
  }

  const fps = episode.fps ?? pipelineConfig.fps;
  if (!Number.isInteger(fps) || fps < 12 || fps > 60) {
    throw new Error("Scene fps must be an integer from 12 to 60.");
  }
  const { renderWidth, renderHeight, width, height } = pipelineConfig.resolution;
  const frames = Math.ceil(episode.durationSeconds * fps);
  await mkdir(path.dirname(absoluteOutputPath), { recursive: true });

  const server = createAssetServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  let browser;
  let ffmpeg;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });
    const page = await browser.newPage({
      viewport: { width: renderWidth, height: renderHeight },
      deviceScaleFactor: 1,
    });
    page.on("pageerror", (error) => console.error(`Renderer page error: ${error.message}`));
    const url = `http://127.0.0.1:${port}/src/renderer/map_scene.html?scene=${encodeURIComponent(`/${sceneRelativePath.split(path.sep).join("/")}`)}`;
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(
      () => window.sceneReady === true || typeof window.sceneLoadError === "string",
      { timeout: 30000 },
    ).catch(async (error) => {
      const pageError = await page.evaluate(() => window.sceneLoadError).catch(() => undefined);
      throw new Error(pageError ?? `Map scene did not become ready: ${error.message}`);
    });

    ffmpeg = spawn(
      ffmpegPath,
      [
        "-hide_banner",
        "-loglevel", "error",
        "-y",
        "-framerate", String(fps),
        "-f", "image2pipe",
        "-vcodec", "png",
        "-i", "pipe:0",
        ...(audio ? ["-i", audio, "-map", "0:v:0", "-map", "1:a:0", "-af", audioFilter(narrationDuration, episode.durationSeconds), "-c:a", "aac", "-b:a", "192k"] : ["-an"]),
        "-vf", `scale=${width}:${height}:flags=${pipelineConfig.ffmpeg.scaleFilter},${pipelineConfig.ffmpeg.unsharpFilter}`,
        "-r", String(fps),
        "-t", String(episode.durationSeconds),
        "-c:v", pipelineConfig.ffmpeg.videoCodec,
        "-preset", pipelineConfig.ffmpeg.preset,
        "-crf", String(pipelineConfig.ffmpeg.crf),
        "-pix_fmt", pipelineConfig.ffmpeg.pixelFormat,
        "-movflags", "+faststart",
        "-metadata", `title=${episode.title}`,
        absoluteOutputPath,
      ],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    let ffmpegErrors = "";
    ffmpeg.stderr.setEncoding("utf8");
    ffmpeg.stderr.on("data", (chunk) => {
      ffmpegErrors += chunk;
    });
    const ffmpegClosed = new Promise((resolve, reject) => {
      ffmpeg.once("error", reject);
      ffmpeg.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg exited with code ${code}: ${ffmpegErrors.trim()}`));
      });
    });

    console.log(`Rendering ${frames} frames at ${renderWidth}x${renderHeight} (${fps} fps)`);
    const previewTime = Math.min(episode.durationSeconds / 3, episode.durationSeconds - 1 / fps);
    for (let frame = 0; frame < frames; frame++) {
      const time = Math.min(frame / fps, episode.durationSeconds);
      await page.evaluate((currentTime) => window.renderAtTime(currentTime), time);
      const png = await page.screenshot({ type: "png" });
      if (!ffmpeg.stdin.write(png)) await once(ffmpeg.stdin, "drain");
      if ((frame + 1) % fps === 0 || frame + 1 === frames) {
        process.stdout.write(`\rRendered ${frame + 1}/${frames} frames`);
      }
    }
    ffmpeg.stdin.end();
    await ffmpegClosed;
    const output = await stat(absoluteOutputPath);
    console.log(`\nSaved ${absoluteOutputPath} (${(output.size / (1024 * 1024)).toFixed(2)} MiB, ${width}x${height})`);
    if (absolutePreviewPath) {
      await writePreview(absoluteOutputPath, absolutePreviewPath, previewTime);
      console.log(`Saved ${absolutePreviewPath}`);
    }
  } finally {
    if (ffmpeg && ffmpeg.exitCode === null) {
      ffmpeg.stdin.destroy();
      ffmpeg.kill("SIGTERM");
    }
    if (browser) await browser.close();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function main() {
  const scenePath = argument("--scene");
  const outputPath = argument("--out");
  if (!scenePath || !outputPath) {
    throw new Error("Usage: node src/renderer/render_video.js --scene jobs/<id>/scene.json --out out/<id>.mp4 [--audio jobs/<id>/narration.wav]");
  }
  await renderVideo({
    scenePath,
    outputPath,
    audioPath: argument("--audio"),
    previewPath: argument("--preview"),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Video render failed: ${error.message}`);
    process.exitCode = 1;
  });
}
