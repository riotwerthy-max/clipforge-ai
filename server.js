const express = require("express");
const path = require("path");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const KEY = process.env.SHOTSTACK_API_KEY;
const ENV = process.env.SHOTSTACK_ENV === "production" ? "v1" : "stage";
const API = `https://api.shotstack.io/edit/${ENV}`;
const jobs = new Map();

function validHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch { return false; }
}
function isYouTube(value) {
  try {
    const h = new URL(value).hostname.replace(/^www\./, "");
    return ["youtube.com", "m.youtube.com", "youtu.be", "youtube-nocookie.com"].includes(h);
  } catch { return false; }
}
async function shotstack(url, body) {
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { "x-api-key": KEY, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || `Shotstack вернул HTTP ${response.status}`);
  return data.response || data;
}
async function probe(src) {
  const data = await shotstack(`${API}/probe/${encodeURIComponent(src)}`);
  const meta = data.metadata || data;
  const stream = (meta.streams || []).find(s => s.codec_type === "video");
  const duration = Number(stream?.duration || meta.duration);
  const rate = stream?.avg_frame_rate || "30/1";
  const [a,b] = rate.split("/").map(Number);
  const fps = a && b ? a / b : 30;
  if (!Number.isFinite(duration) || duration < 40) throw new Error("Видео должно быть не короче 40 секунд и доступно по прямой ссылке на MP4.");
  return { duration, fps };
}
function buildEdit(src, banner, trim, fps, captionStyle) {
  const play = 17.5, hold = 5, tail = 17.5, total = 40;
  const video = {
    type: "video", src, trim, volume: 1,
    speed: [
      { from: 1, to: 1, start: 0, length: play },
      { from: 0, to: 0, start: play, length: hold },
      { from: 1, to: 1, start: play + hold, length: tail }
    ]
  };
  const tracks = [];
  if (banner) {
    const videoBanner = /\.(mp4|mov|webm)(\?|$)/i.test(banner);
    tracks.push({ clips: [{
      asset: videoBanner
        ? { type: "video", src: banner, volume: 0, fit: "contain" }
        : { type: "image", src: banner, fit: "contain" },
      start: play, length: hold, position: "center", scale: 0.9
    }]});
  }
  tracks.push({ clips: [{
    asset: {
      type: "rich-caption",
      src: "alias://clipforge-source",
      font: { family: "Montserrat", size: 52, color: "#FFFFFF", weight: 800 },
      background: { color: "#101018", opacity: 0.78 },
      stroke: { color: "#000000", width: 2 },
      highlight: { color: "#FFE45E" },
      position: "bottom"
    },
    start: 0, length: total
  }]});
  tracks.push({ clips: [{
    asset: video, start: 0, length: total, alias: "clipforge-source",
    fit: "crop", position: "center"
  }]});
  return {
    timeline: { background: "#000000", tracks },
    output: { format: "mp4", size: { width: 1080, height: 1920 }, fps: Math.max(24, Math.min(30, Math.round(fps))) }
  };
}

app.post("/api/create", async (req, res) => {
  try {
    if (!KEY) return res.status(503).json({ error: "Не задан SHOTSTACK_API_KEY в Render → Environment." });
    const { youtubeUrl = "", sourceUrl = "", bannerUrl = "" } = req.body || {};
    if (youtubeUrl && !validHttpUrl(youtubeUrl)) return res.status(400).json({ error: "Проверь ссылку YouTube." });
    if (youtubeUrl && isYouTube(sourceUrl)) return res.status(400).json({ error: "YouTube-ссылка не является прямой ссылкой на видеофайл. Для монтажа нужен разрешённый прямой MP4-источник. Защиту и ограничения YouTube этот сервис не обходит." });
    if (!validHttpUrl(sourceUrl)) return res.status(400).json({ error: "Добавь прямую HTTPS-ссылку на MP4-видеофайл, доступный для обработки. Одной ссылки на страницу YouTube недостаточно." });
    if (bannerUrl && !validHttpUrl(bannerUrl)) return res.status(400).json({ error: "Ссылка на рекламный баннер должна начинаться с http:// или https://." });

    const { duration, fps } = await probe(sourceUrl);
    const segment = 35;
    const maxStart = Math.max(0, duration - segment);
    const starts = Array.from({length:5}, (_,i) => Math.round((maxStart * i / 4) * 100) / 100);
    const id = `cf_${Date.now()}`;
    const record = { id, status: "rendering", clips: [], createdAt: new Date().toISOString() };
    jobs.set(id, record);

    for (let i = 0; i < starts.length; i++) {
      const edit = buildEdit(sourceUrl, bannerUrl, starts[i], fps);
      const queued = await shotstack(`${API}/render`, edit);
      record.clips.push({ number: i + 1, renderId: queued.id, status: "queued", trim: starts[i] });
    }
    res.json({ jobId: id, message: "Пять клипов отправлены на рендеринг." });
  } catch (e) {
    res.status(400).json({ error: e.message || "Не удалось создать видео." });
  }
});

app.get("/api/status/:id", async (req, res) => {
  try {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Задача не найдена. Если сервер перезапускался, отправь её повторно." });
    for (const clip of job.clips) {
      if (clip.status === "done" || clip.status === "failed") continue;
      const data = await shotstack(`${API}/render/${clip.renderId}`);
      clip.status = data.status || "queued";
      if (clip.status === "done") clip.downloadUrl = data.url;
      if (clip.status === "failed") clip.error = data.error || "Ошибка рендеринга";
    }
    job.status = job.clips.every(c => c.status === "done" || c.status === "failed") ? "done" : "rendering";
    res.json(job);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.get("/health", (_, res) => res.json({ ok: true, service: "CLIPFORGE AI" }));
app.listen(PORT, () => console.log(`CLIPFORGE AI listening on ${PORT}`));
