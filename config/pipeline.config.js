export const pipelineConfig = {
  resolution: {
    width: 1080,
    height: 1920,
    renderWidth: 540,
    renderHeight: 960,
  },
  fps: 24,
  ffmpeg: {
    preset: "fast",
    crf: 18,
    videoCodec: "libx264",
    pixelFormat: "yuv420p",
    scaleFilter: "lanczos",
    unsharpFilter: "unsharp=5:5:0.35:3:3:0.0",
  },
  voice: {
    model: "gemini-2.5-flash-preview-tts",
    name: "Kore",
    style: "Warm, curious documentary narrator; brisk but clear.",
  },
  style: {
    title: "LIVING EARTH",
    accent: "#ffc46b",
    subtitleFont: "Plus Jakarta Sans",
  },
  generation: {
    model: "gemini-3.1-flash-lite",
    maxDurationSeconds: 60,
  },
};
