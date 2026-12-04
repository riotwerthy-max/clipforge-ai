const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use("/output", express.static(path.join(__dirname, "output")));

const UPLOAD = path.join(__dirname, "uploads");
const OUTPUT = path.join(__dirname, "output");
fs.mkdirSync(UPLOAD, { recursive: true });
fs.mkdirSync(OUTPUT, { recursive: true });
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD),
  filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(5).toString("hex")}${path.extname(file.originalname).toLowerCase()}`)
});
const upload = multer({ storage, limits: { fileSize: 30 * 1024 * 1024 }, fileFilter: (_req, file, cb) => {
  const ok = /^(image\/(png|jpeg|webp)|video\/(mp4|quicktime|webm))$/.test(file.mimetype);
  cb(ok ? null : new Error("Баннер должен быть PNG/JPG/WEBP или MP4/MOV/WEBM"), ok);
}});
const jobs = new Map();
const tokens = new Map(); // In-memory session for this single-user MVP.
const CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;
const REDIRECT = process.env.TWITCH_REDIRECT_URI;
const SCOPE = "user:read:email editor:manage:clips channel:manage:clips";

function parseTwitchVod(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error("Вставь корректную ссылку Twitch VOD вида https://www.twitch.tv/videos/123456789"); }
  if (!["twitch.tv", "www.twitch.tv", "m.twitch.tv"].includes(u.hostname)) throw new Error("Пока поддерживаются ссылки на записи Twitch VOD, не ссылки на произвольные сайты.");
  const m = u.pathname.match(/^\/videos\/(\d+)/);
  if (!m) throw new Error("Нужна ссылка на запись трансляции Twitch: twitch.tv/videos/ID. Для прямого эфира сначала нужна запись VOD.");
  return m[1];
}
async function twitch(pathname, accessToken, method = "GET", body) {
  const r = await fetch(`https://api.twitch.tv/helix/${pathname}`, {
    method,
    headers: { "Client-Id": CLIENT_ID, "Authorization": `Bearer ${accessToken}`, ...(body ? {"Content-Type":"application/json"} : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || `Twitch API error ${r.status}`);
  return data;
}
async function getAppToken() {
  const u = new URL("https://id.twitch.tv/oauth2/token");
  u.search = new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "client_credentials" });
  const r = await fetch(u, { method: "POST" });
  const d = await r.json();
  if (!r.ok) throw new Error(d.message || "Не удалось получить Twitch app token");
  return d.access_token;
}
function sessionToken(req) {
  const id = req.headers["x-clipforge-session"];
  return id && tokens.get(id);
}
app.get("/auth/twitch", (_req, res) => {
  if (!CLIENT_ID || !REDIRECT) return res.status(503).send("Настрой TWITCH_CLIENT_ID и TWITCH_REDIRECT_URI в Render.");
  const state = crypto.randomBytes(20).toString("hex");
  tokens.set(`state:${state}`, { created: Date.now() });
  const u = new URL("https://id.twitch.tv/oauth2/authorize");
  u.search = new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: SCOPE, state });
  res.redirect(u.toString());
});
app.get("/auth/twitch/callback", async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!tokens.has(`state:${state}`)) throw new Error("OAuth state не совпал. Попробуй подключить Twitch ещё раз.");
    tokens.delete(`state:${state}`);
    const u = new URL("https://id.twitch.tv/oauth2/token");
    u.search = new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code, grant_type: "authorization_code", redirect_uri: REDIRECT });
    const r = await fetch(u, { method: "POST" });
    const d = await r.json();
    if (!r.ok) throw new Error(d.message || "Twitch OAuth error");
    const me = await fetch("https://api.twitch.tv/helix/users", { headers: { "Client-Id": CLIENT_ID, "Authorization": `Bearer ${d.access_token}` } }).then(x => x.json());
    const user = me.data?.[0];
    if (!user) throw new Error("Не удалось определить Twitch-аккаунт.");
    const sid = crypto.randomBytes(24).toString("hex");
    tokens.set(sid, { accessToken: d.access_token, refreshToken: d.refresh_token, userId: user.id, login: user.login, expiresAt: Date.now() + d.expires_in * 1000 });
    res.cookie?.("clipforge", sid);
    res.redirect(`/?session=${sid}`);
  } catch (e) { res.status(400).send(`Ошибка подключения Twitch: ${e.message}`); }
});
app.get("/api/me", (req, res) => {
  const sid = req.query.session || req.headers["x-clipforge-session"];
  const s = tokens.get(sid);
  res.json(s ? { connected: true, login: s.login, userId: s.userId, session: sid } : { connected: false });
});
async function createTwitchClip(vodId, session, offset, title) {
  const appToken = await getAppToken();
  const vod = await twitch(`videos?id=${vodId}`, appToken);
  const item = vod.data?.[0];
  if (!item) throw new Error("Twitch VOD не найден или недоступен.");
  const broadcasterId = item.user_id;
  const durationSeconds = parseDuration(item.duration);
  if (durationSeconds < 40) throw new Error("Запись должна быть длиннее 40 секунд.");
  const end = Math.min(durationSeconds, offset + 40);
  if (end - offset < 40) offset = Math.max(0, durationSeconds - 40);
  const vodOffset = Math.floor(offset + 40);
  const created = await twitch(`videos/clips?editor_id=${session.userId}&broadcaster_id=${broadcasterId}&vod_id=${vodId}&vod_offset=${vodOffset}&duration=40&title=${encodeURIComponent(title)}`, session.accessToken, "POST");
  const clip = created.data?.[0];
  if (!clip?.id) throw new Error("Twitch не создал клип. У аккаунта должны быть права владельца или редактора канала.");
  return { clipId: clip.id, broadcasterId, offset };
}
function parseDuration(v) {
  const m = String(v).match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
  return m ? Number(m[1]||0)*3600 + Number(m[2]||0)*60 + Number(m[3]||0) : 0;
}
async function waitClipDownload(clip, session) {
  const appToken = await getAppToken();
  for (let i=0;i<18;i++) {
    await new Promise(r=>setTimeout(r,5000));
    const data = await twitch(`clips/downloads?editor_id=${session.userId}&broadcaster_id=${clip.broadcasterId}&clip_id=${clip.clipId}`, session.accessToken || appToken);
    const found = data.data?.[0];
    const url = found?.portrait_download_url || found?.landscape_download_url;
    if (url) return url;
  }
  throw new Error("Twitch пока не подготовил файл клипа. Попробуй повторить позже.");
}
async function downloadFile(url, dest) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Не удалось скачать клип (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(dest, buf);
}
async function transcribeAndAss(src) {
  if (!process.env.OPENAI_API_KEY) return null;
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(src)]), "clip.mp4");
  form.append("model", "whisper-1");
  form.append("response_format", "verbose_json");
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method:"POST", headers:{Authorization:`Bearer ${process.env.OPENAI_API_KEY}`}, body:form });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || "Ошибка распознавания субтитров");
  const ass = ["[Script Info]","ScriptType: v4.00+","PlayResX: 1080","PlayResY: 1920","[V4+ Styles]","Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding","Style: Default,DejaVu Sans,58,&H00FFFFFF,&H0000FFFF,&H00101010,&H90000000,1,0,1,4,2,2,70,70,270,1","[Events]","Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text"];
  const ts = n => { const cs=Math.round((n%1)*100); const s=Math.floor(n)%60; const m=Math.floor(n/60)%60; const h=Math.floor(n/3600); return `${h}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}.${String(cs).padStart(2,"0")}`; };
  for (const seg of (d.segments||[])) {
    const text = String(seg.text||"").replace(/[{}]/g,"").replace(/\n/g," ");
    if (text.trim()) ass.push(`Dialogue: 0,${ts(seg.start)},${ts(seg.end)},Default,,0,0,0,,${text}`);
  }
  const dest = src.replace(/\.mp4$/,".ass");
  fs.writeFileSync(dest, ass.join("\n"));
  return dest;
}
async function renderClip(input, output, banner, ass) {
  const filter = [
    "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30,split=3[firstsrc][freezesrc][tailsrc]",
    "[firstsrc]trim=duration=17.5,setpts=PTS-STARTPTS[first]",
    "[freezesrc]select='eq(n,525)',loop=loop=149:size=1:start=0,setpts=N/(30*TB)[freeze]",
    "[tailsrc]trim=start=17.5:duration=17.5,setpts=PTS-STARTPTS[tail]",
    "[first][freeze][tail]concat=n=3:v=1:a=0[v]"
  ];
  let graph = filter.join(";");
  const bannerIsVideo = banner && /\.(mp4|mov|webm)$/i.test(banner);
  if (banner) {
    graph += `;[1:v]scale=900:1500:force_original_aspect_ratio=decrease,pad=900:1500:(ow-iw)/2:(oh-ih)/2:color=black@0[ad];[v][ad]overlay=(W-w)/2:(H-h)/2:enable='between(t,17.5,22.5)'[withad]`;
  }
  const vout = banner ? "[withad]" : "[v]";
  if (ass) graph += `;${vout}ass=${ass.replace(/\\/g,"/").replace(/:/g,"\\:")}[finalv]`;
  const mapv = ass ? "[finalv]" : vout;
  const args = ["-y","-i",input];
  if (bannerIsVideo) args.push("-stream_loop","-1","-i",banner);
  else if (banner) args.push("-loop","1","-i",banner);
  args.push("-filter_complex",graph,"-map",mapv,"-map","0:a?","-t","40","-c:v","libx264","-preset","veryfast","-crf","23","-c:a","aac","-shortest",output);
  await execFileAsync("ffmpeg",args,{timeout:600000,maxBuffer:1024*1024*10});
}
app.post("/api/banner", upload.single("banner"), (req,res) => {
  if (!req.file) return res.status(400).json({error:"Выбери файл баннера."});
  res.json({ bannerPath: req.file.path, name: req.file.originalname });
});
app.post("/api/create", async (req,res) => {
  try {
    const sid=req.body.session;
    const session=tokens.get(sid);
    if (!session) return res.status(401).json({error:"Сначала подключи Twitch через кнопку «Подключить Twitch»."});
    if (!CLIENT_ID || !CLIENT_SECRET) return res.status(503).json({error:"Не настроены Twitch API credentials в Render."});
    const vodId=parseTwitchVod(req.body.url);
    const vod=await twitch(`videos?id=${vodId}`,session.accessToken);
    const v=vod.data?.[0];
    if (!v) throw new Error("VOD не найден или твой Twitch-аккаунт не имеет к нему доступа.");
    const duration=parseDuration(v.duration);
    if (duration<40) throw new Error("Запись короче 40 секунд.");
    const maxStart=Math.max(0,duration-40);
    const jobId=crypto.randomBytes(10).toString("hex");
    const job={id:jobId,status:"processing",clips:[],error:null};
    jobs.set(jobId,job);
    res.json({jobId});
    (async()=>{
      try {
        for(let i=0;i<5;i++){
          const offset=Math.floor(maxStart*i/4);
          const clip=await createTwitchClip(vodId,session,offset,`CLIPFORGE ${i+1}`);
          const fileUrl=await waitClipDownload(clip,session);
          const raw=path.join(OUTPUT,`${jobId}-${i+1}-raw.mp4`);
          await downloadFile(fileUrl,raw);
          let ass=null;
          try { ass=await transcribeAndAss(raw); } catch(e) { console.error("Subtitle error:",e.message); }
          const out=path.join(OUTPUT,`${jobId}-${i+1}.mp4`);
          const banner=req.body.bannerPath && fs.existsSync(req.body.bannerPath) ? req.body.bannerPath : null;
          await renderClip(raw,out,banner,ass);
          job.clips.push({number:i+1,url:`/output/${path.basename(out)}`,status:"done"});
          fs.unlinkSync(raw); if(ass) fs.unlinkSync(ass);
        }
        job.status="done";
      } catch(e){ job.status="error"; job.error=e.message; console.error(e); }
    })();
  } catch(e){res.status(400).json({error:e.message});}
});
app.get("/api/status/:id",(req,res)=>{const j=jobs.get(req.params.id); if(!j)return res.status(404).json({error:"Задача не найдена"});res.json(j);});
app.get("/health",(_req,res)=>res.json({ok:true,service:"CLIPFORGE Twitch"}));
app.listen(process.env.PORT||3000,()=>console.log("CLIPFORGE Twitch ready"));
