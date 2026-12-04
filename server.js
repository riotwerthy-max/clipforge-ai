const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const JOBS_DIR = path.join(os.tmpdir(), 'clipforge-jobs');
const UPLOAD_DIR = path.join(os.tmpdir(), 'clipforge-uploads');
fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use(express.static(path.join(ROOT, 'public')));
app.use('/files', express.static(JOBS_DIR));
const jobs = new Map();
const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype.startsWith('image/') || ['video/mp4','video/quicktime','video/webm'].includes(file.mimetype);
    cb(ok ? null : new Error('Баннер: PNG/JPG/WebP или MP4/MOV/WebM, максимум 50 МБ.'), ok);
  }
});
function run(cmd, args, timeoutMs = 30 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d.toString());
    p.stderr.on('data', d => { err += d.toString(); if (err.length > 12000) err = err.slice(-12000); });
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('Превышено время обработки. Попробуй более короткий VOD.')); }, timeoutMs);
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', code => { clearTimeout(timer); code === 0 ? resolve({ stdout: out, stderr: err }) : reject(new Error((err || `${cmd} завершился с кодом ${code}`).slice(-2200))); });
  });
}
function update(id, patch) { jobs.set(id, { ...jobs.get(id), ...patch, updatedAt: Date.now() }); }
function validateTwitchUrl(raw) {
  let u; try { u = new URL(raw); } catch { throw new Error('Вставь корректную ссылку Twitch.'); }
  if (!['twitch.tv','www.twitch.tv','m.twitch.tv'].includes(u.hostname.toLowerCase())) throw new Error('Пока принимаются ссылки только с twitch.tv.');
  if (!/^\/videos\/\d+\/?$/.test(u.pathname)) throw new Error('Нужна ссылка на сохранённую запись VOD вида https://www.twitch.tv/videos/123456789. Ссылки на канал и текущий эфир пока не поддерживаются.');
  return u.toString();
}
function safeText(value) { return String(value || 'ВАША РЕКЛАМА').replace(/[^\p{L}\p{N} .,!?_-]/gu, '').slice(0, 35).replace(/:/g, '\\:').replace(/'/g, "\\'"); }
async function addAd(input, output, bannerPath, bannerMime, bannerText) {
  const args = ['-y', '-i', input];
  if (bannerPath) {
    const isVideo = (bannerMime || '').startsWith('video/');
    if (isVideo) args.push('-stream_loop', '-1', '-i', bannerPath);
    else args.push('-loop', '1', '-framerate', '25', '-i', bannerPath);
    args.push('-filter_complex', "[1:v]trim=duration=5,setpts=PTS-STARTPTS,scale=720:180:force_original_aspect_ratio=decrease[ad];[0:v][ad]overlay=(W-w)/2:(H-h)/2:enable='between(t,17.5,22.5)'[v]");
    args.push('-map', '[v]', '-map', '0:a?');
  } else {
    const text = safeText(bannerText);
    args.push('-vf', `drawbox=x=0:y=ih*0.36:w=iw:h=ih*0.28:color=black@0.78:t=fill:enable='between(t,17.5,22.5)',drawtext=text='${text}':fontcolor=white:fontsize=h/18:x=(w-text_w)/2:y=(h-text_h)/2:enable='between(t,17.5,22.5)'`);
  }
  args.push('-t', '40', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', output);
  await run('ffmpeg', args, 10 * 60 * 1000);
}
async function processJob(id, rawUrl, bannerPath, bannerMime, bannerText) {
  const dir = path.join(JOBS_DIR, id); fs.mkdirSync(dir, { recursive: true });
  try {
    update(id, { status: 'processing', progress: 3, message: 'Проверяем публичную запись Twitch…' });
    const url = validateTwitchUrl(rawUrl);
    const meta = await run('yt-dlp', ['--no-warnings', '--no-playlist', '--dump-single-json', '--skip-download', url], 3 * 60 * 1000);
    let info; try { info = JSON.parse(meta.stdout); } catch { throw new Error('Twitch не вернул данные о записи. Возможно, VOD недоступен без входа или удалён.'); }
    const duration = Number(info.duration || 0);
    if (!duration || duration < 200) throw new Error('VOD должен быть доступен публично и длиться минимум 3 минуты 20 секунд.');
    // Не скачиваем весь VOD: это и вызывало зависание интерфейса на 12%.
    // Запрашиваем только пять 40-секундных фрагментов через yt-dlp/FFmpeg.
    const starts = Array.from({ length: 5 }, (_, i) => Math.floor((duration - 40) * i / 4));
    const clips = [];
    for (let i = 0; i < 5; i++) {
      const start = starts[i];
      const end = start + 40;
      update(id, { progress: 12 + i * 3, message: `Загружаем фрагмент ${i + 1} из 5 (40 секунд)…` });
      const template = path.join(dir, `raw-${i + 1}.%(ext)s`);
      await run('yt-dlp', [
        '--no-warnings', '--no-playlist', '--no-part', '--force-overwrites',
        '--download-sections', `*${start}-${end}`, '--force-keyframes-at-cuts',
        '-f', 'bv*+ba/b', '--merge-output-format', 'mp4',
        '-o', template, url
      ], 8 * 60 * 1000);
      const rawName = fs.readdirSync(dir).find(f => f.startsWith(`raw-${i + 1}.`) && !f.endsWith('.part') && !f.endsWith('.ytdl'));
      if (!rawName) throw new Error(`Twitch не отдал фрагмент ${i + 1}. Возможно, эта запись недоступна для скачивания.`);
      const raw = path.join(dir, rawName);
      const out = path.join(dir, `clip-${i + 1}.mp4`);
      update(id, { progress: 28 + i * 13, message: `Добавляем рекламу в клип ${i + 1} из 5…` });
      await addAd(raw, out, bannerPath, bannerMime, bannerText);
      await fs.promises.rm(raw, { force: true });
      clips.push({ name: `Клип ${i + 1}`, start, url: `/files/${id}/clip-${i + 1}.mp4` });
    }
    update(id, { status: 'done', progress: 100, message: 'Готово! Пять MP4-клипов созданы.', clips });
    await fs.promises.rm(input, { force: true });
  } catch (e) {
    let message = e.message || 'Ошибка обработки Twitch.';
    if (/Sign in|login required|private|subscriber|403|Forbidden/i.test(message)) message = 'Twitch не разрешил получить эту запись без входа. Попробуй публичный VOD, доступный всем зрителям.';
    update(id, { status: 'error', progress: 0, message });
  } finally { if (bannerPath) await fs.promises.rm(bannerPath, { force: true }).catch(() => {}); }
}
app.post('/api/jobs', upload.single('banner'), (req, res) => {
  const url = String(req.body.url || '').trim();
  const bannerPath = req.file?.path || null;
  if (!url) { if (bannerPath) fs.rmSync(bannerPath, { force: true }); return res.status(400).json({ error: 'Вставь ссылку на Twitch VOD.' }); }
  try { validateTwitchUrl(url); } catch (e) { if (bannerPath) fs.rmSync(bannerPath, { force: true }); return res.status(400).json({ error: e.message }); }
  const id = crypto.randomBytes(8).toString('hex');
  jobs.set(id, { id, status: 'queued', progress: 0, message: 'Задача создана.', clips: [], createdAt: Date.now() });
  res.json({ id });
  processJob(id, url, bannerPath, req.file?.mimetype, String(req.body.bannerText || 'ВАША РЕКЛАМА').slice(0, 35));
});
app.get('/api/jobs/:id', (req, res) => { const j = jobs.get(req.params.id); if (!j) return res.status(404).json({ error: 'Задача не найдена или сервер перезапустился.' }); res.json(j); });
app.get('/health', (_req, res) => res.json({ ok: true, downloader: 'yt-dlp' }));
app.use((err, _req, res, _next) => res.status(400).json({ error: err.message || 'Ошибка загрузки.' }));
app.listen(PORT, () => console.log(`CLIPFORGE AI listening on ${PORT}`));
