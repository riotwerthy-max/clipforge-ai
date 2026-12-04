const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawn } = require("child_process");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const JOBS = path.join(os.tmpdir(), "clipforge-jobs");
fs.mkdirSync(JOBS, { recursive: true });

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(ROOT, "public")));
app.use("/files", express.static(JOBS));

const upload = multer({
  dest: path.join(os.tmpdir(), "clipforge-uploads"),
  limits: { fileSize: 100 * 1024 * 1024, files: 2 },
  fileFilter: (_req, file, cb) => {
    const allowed = file.mimetype.startsWith("image/") ||
      ["video/mp4", "video/quicktime", "video/webm", "video/x-matroska"].includes(file.mimetype);
    if (allowed) cb(null, true);
    else cb(new Error("Поддерживаются изображения PNG/JPG и видео MP4/MOV/WebM до 50 МБ."));
  }
});

const jobs = new Map();

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { ...opts });
    let stdout = "", stderr = "";
    p.stdout?.on("data", d => stdout += d.toString());
    p.stderr?.on("data", d => stderr += d.toString());
    p.on("error", reject);
    p.on("close", code => code === 0 ? resolve({ stdout, stderr }) :
      reject(new Error(stderr.slice(-1800) || `${cmd} завершился с кодом ${code}`)));
  });
}
function safeName(s) { return s.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60); }
function update(id, patch) { jobs.set(id, { ...jobs.get(id), ...patch, updatedAt: Date.now() }); }

async function probe(file) {
  const { stdout } = await run("ffprobe", ["-v","error","-show_entries","format=duration","-of","default=noprint_wrappers=1:nokey=1",file]);
  return Number(stdout.trim());
}

// Audio-energy sampling: a practical MVP heuristic, not semantic AI understanding.
async function findHighlights(file, duration) {
  const { stderr } = await run("ffmpeg", [
    "-hide_banner","-i",file,"-vn","-af",
    "aresample=8000,asetnsamples=n=8000:p=1,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level",
    "-f","null","-"
  ]);
  const vals = [];
  for (const line of stderr.split(/\r?\n/)) {
    const m = line.match(/lavfi\.astats\.Overall\.RMS_level=(-?[\d.]+)/);
    if (m) vals.push(Number(m[1]));
  }
  // One sample per second; smooth with a 5-second window.
  const usable = Math.max(0, Math.floor(duration) - 40);
  if (usable <= 0) throw new Error("Видео должно быть длиннее 40 секунд.");
  const scores = [];
  for (let s = 0; s <= usable; s++) {
    const chunk = vals.slice(s, s + 5).filter(Number.isFinite);
    const avg = chunk.length ? chunk.reduce((a,b) => a+b, 0) / chunk.length : -60;
    scores.push({ start: Math.max(0, Math.min(usable, s - 17)), score: avg });
  }
  scores.sort((a,b) => b.score - a.score);
  const chosen = [];
  for (const c of scores) {
    if (chosen.every(x => Math.abs(x.start - c.start) >= 38)) chosen.push(c);
    if (chosen.length === 5) break;
  }
  while (chosen.length < 5) {
    const start = Math.round((usable * chosen.length) / 5);
    if (chosen.every(x => Math.abs(x.start - start) >= 15)) chosen.push({start, score:-99});
    else chosen.push({start: Math.max(0, usable - chosen.length * 42), score:-99});
  }
  return chosen.slice(0,5).sort((a,b)=>a.start-b.start);
}

async function makeClip(input, output, start, bannerPath, bannerText, bannerMime) {
  const args = ["-y", "-ss", String(start), "-i", input];

  if (bannerPath) {
    const isVideo = (bannerMime || "").startsWith("video/");
    if (isVideo) {
      // Loop the uploaded advert if it is shorter than five seconds.
      args.push("-stream_loop", "-1", "-i", bannerPath);
    } else {
      args.push("-loop", "1", "-framerate", "25", "-i", bannerPath);
    }

    args.push(
      "-filter_complex",
      "[1:v]setpts=PTS-STARTPTS,trim=duration=5,scale=720:180:force_original_aspect_ratio=decrease[ad];" +
      "[0:v][ad]overlay=(main_w-overlay_w)/2:(main_h-overlay_h)/2:enable='between(t,17.5,22.5)'[v]"
    );
    args.push("-map", "[v]", "-map", "0:a?");
  } else {
    const txt = (bannerText || "ВАША РЕКЛАМА").replace(/[^а-яА-Яa-zA-Z0-9 .,!?_-]/g, "").slice(0,35);
    const escaped = txt.replace(/'/g, "\\'").replace(/:/g, "\\:");
    args.push("-vf", `drawbox=x=0:y=ih*0.36:w=iw:h=ih*0.28:color=black@0.78:t=fill:enable='between(t,17.5,22.5)',drawtext=text='${escaped}':fontcolor=white:fontsize=h/18:x=(w-text_w)/2:y=(h-text_h)/2:enable='between(t,17.5,22.5)'`);
  }

  args.push("-t","40","-c:v","libx264","-preset","veryfast","-crf","23","-c:a","aac","-b:a","128k","-movflags","+faststart",output);
  await run("ffmpeg", args);
}

async function processJob(id, url, sourceVideoPath, bannerPath, bannerText, bannerMime) {
  const dir = path.join(JOBS, id);
  fs.mkdirSync(dir, { recursive: true });
  const input = path.join(dir, "source.mp4");
  try {
    if (sourceVideoPath) {
      update(id, { status:"processing", progress:8, message:"Подготавливаем загруженное видео…" });
      await fs.promises.copyFile(sourceVideoPath, input);
    } else {
      throw new Error("Для обработки без входа через Twitch загрузи исходный видеофайл. Прямая загрузка видео по ссылке Twitch пока не поддерживается.");
    }
    const duration = await probe(input);
    if (!Number.isFinite(duration) || duration < 40) throw new Error("Видео короче 40 секунд или его длительность не удалось определить.");
    update(id, { progress:32, message:"Ищем энергичные моменты…" });
    const moments = await findHighlights(input, duration);
    const clips = [];
    for (let i=0;i<moments.length;i++) {
      update(id, { progress: 38 + i*11, message:`Создаём клип ${i+1} из 5…` });
      const name = `clip-${i+1}.mp4`;
      await makeClip(input, path.join(dir,name), moments[i].start, bannerPath, bannerText, bannerMime);
      clips.push({ name:`Эпичный момент ${i+1}`, start: moments[i].start, url:`/files/${id}/${name}` });
    }
    update(id, { status:"done", progress:100, message:"Готово! Пять клипов готовы к скачиванию.", clips });
  } catch (e) {
    update(id, { status:"error", progress:0, message:e.message || "Не удалось обработать видео." });
  } finally {
    if (bannerPath) fs.rm(bannerPath, {force:true}, ()=>{});
    if (sourceVideoPath) fs.rm(sourceVideoPath, {force:true}, ()=>{});
  }
}

app.post("/api/jobs", upload.fields([{ name:"banner", maxCount:1 }, { name:"sourceVideo", maxCount:1 }]), async (req,res) => {
  const url = (req.body.url || "").trim();
  const sourceFile = req.files?.sourceVideo?.[0] || null;
  const bannerFile = req.files?.banner?.[0] || null;
  if (!sourceFile && url) {
    const isTwitch = /^https?:\\/\\/(www\\.)?(twitch\\.tv|clips\\.twitch\\.tv)\\//i.test(url);
    if (!isTwitch) return res.status(400).json({error:"Укажи корректную публичную ссылку Twitch."});
    return res.status(501).json({error:"Ссылка Twitch принята, но автоматическое получение MP4 из стрима/VOD ещё не подключено. Для этого нужен разрешённый доступ к исходному видео через владельца канала или официальный авторизованный источник. Пока можно загрузить видеофайл ниже."});
  }
  if (!sourceFile) return res.status(400).json({error:"Вставь ссылку Twitch или загрузи исходный видеофайл."});
  if (sourceFile && !sourceFile.mimetype.startsWith("video/")) return res.status(400).json({error:"Исходный файл должен быть видео."});
  const id = crypto.randomBytes(8).toString("hex");
  const bannerPath = bannerFile?.path || null;
  const sourceVideoPath = sourceFile?.path || null;
  const bannerText = (req.body.bannerText || "ВАША РЕКЛАМА").slice(0,35);
  jobs.set(id, { id, status:"queued", progress:0, message:"Задача создана.", clips:[], createdAt:Date.now() });
  res.json({ id });
  processJob(id,url,sourceVideoPath,bannerPath,bannerText,bannerFile?.mimetype);
});
app.get("/api/jobs/:id", (req,res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({error:"Задача не найдена или сервер перезапустился."});
  res.json(job);
});
app.get("/health", (_req,res)=>res.json({ok:true}));
app.use((err,_req,res,_next)=>res.status(400).json({error:err.message || "Ошибка загрузки файла."}));
app.listen(PORT, ()=>console.log(`ClipForge AI listening on ${PORT}`));
