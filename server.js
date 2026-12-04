const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const JOBS_DIR = path.join(os.tmpdir(), 'clipforge-jobs');
const UPLOAD_DIR = path.join(os.tmpdir(), 'clipforge-uploads');
fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use('/files', express.static(JOBS_DIR));

const sessions = new Map();
const jobs = new Map();
const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype.startsWith('image/') || ['video/mp4','video/quicktime','video/webm'].includes(file.mimetype);
    cb(ok ? null : new Error('Баннер: PNG/JPG/WebP или MP4/MOV/WebM, максимум 50 МБ.'), ok);
  }
});

function getSession(req, create = false) {
  let sid = req.cookies?.cf_session;
  if (!sid) sid = (req.headers.cookie || '').split(';').map(x=>x.trim()).find(x=>x.startsWith('cf_session='))?.slice(11);
  if (sid) sid = decodeURIComponent(sid);
  let session = sid && sessions.get(sid);
  if (!session && create) {
    sid = crypto.randomBytes(24).toString('hex');
    session = {};
    sessions.set(sid, session);
    req.res.cookie('cf_session', sid, { httpOnly:true, secure:true, sameSite:'lax', maxAge: 30*24*60*60*1000, path:'/' });
  }
  return { sid, session };
}
// Tiny cookie helper without an additional dependency.
app.use((req,res,next)=>{ req.res = res; next(); });

function requiredEnv() {
  return ['TWITCH_CLIENT_ID','TWITCH_CLIENT_SECRET','TWITCH_REDIRECT_URI'].filter(k=>!process.env[k]);
}
function twitchAuthUrl(state) {
  const u = new URL('https://id.twitch.tv/oauth2/authorize');
  u.search = new URLSearchParams({
    client_id: process.env.TWITCH_CLIENT_ID,
    redirect_uri: process.env.TWITCH_REDIRECT_URI,
    response_type: 'code',
    scope: 'channel:manage:clips',
    state
  }).toString();
  return u.toString();
}
async function twitchRequest(url, token, method='GET') {
  const r = await fetch(url, { method, headers: { 'Client-Id':process.env.TWITCH_CLIENT_ID, Authorization:`Bearer ${token}` } });
  const body = await r.json().catch(()=>({}));
  if (!r.ok) throw new Error(body.message || body.error || `Twitch API вернул HTTP ${r.status}`);
  return body;
}
async function ensureToken(session) {
  if (!session?.accessToken) throw new Error('Сначала войди через Twitch.');
  if (Date.now() < (session.expiresAt || 0) - 60000) return session.accessToken;
  const form = new URLSearchParams({
    grant_type:'refresh_token', refresh_token:session.refreshToken,
    client_id:process.env.TWITCH_CLIENT_ID, client_secret:process.env.TWITCH_CLIENT_SECRET
  });
  const r = await fetch('https://id.twitch.tv/oauth2/token', { method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'}, body:form });
  const data = await r.json();
  if (!r.ok || !data.access_token) { session.accessToken=null; throw new Error('Сессия Twitch истекла. Нажми «Войти через Twitch» ещё раз.'); }
  session.accessToken=data.access_token; session.refreshToken=data.refresh_token || session.refreshToken;
  session.expiresAt=Date.now()+data.expires_in*1000;
  return session.accessToken;
}
function run(cmd,args) {
  return new Promise((resolve,reject)=>{
    const p=spawn(cmd,args); let err='';
    p.stderr.on('data',d=>err+=d.toString()); p.on('error',reject);
    p.on('close',code=>code===0?resolve():reject(new Error(err.slice(-1600)||`${cmd} завершился с кодом ${code}`)));
  });
}
function update(id,patch){ jobs.set(id,{...jobs.get(id),...patch,updatedAt:Date.now()}); }
function parseTwitchDuration(value) {
  if (Number.isFinite(Number(value))) return Number(value);
  const m=String(value||'').match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if(!m) return 0;
  return Number(m[1]||0)*3600+Number(m[2]||0)*60+Number(m[3]||0);
}
function extractVodId(raw) {
  let u; try { u=new URL(raw); } catch { throw new Error('Вставь корректную ссылку Twitch VOD вида https://www.twitch.tv/videos/123456789'); }
  if (!['www.twitch.tv','twitch.tv','m.twitch.tv'].includes(u.hostname.toLowerCase())) throw new Error('Нужна ссылка на Twitch VOD, а не на сторонний сайт.');
  const m=u.pathname.match(/^\/videos\/(\d+)/);
  if (!m) throw new Error('Пока поддерживаются ссылки на записи Twitch вида /videos/123456789. Ссылка только на страницу канала или активный эфир не содержит ID VOD.');
  return m[1];
}
async function getVodAndAuthorize(session, vodId) {
  const token=await ensureToken(session);
  const data=await twitchRequest(`https://api.twitch.tv/helix/videos?id=${encodeURIComponent(vodId)}`,token);
  const vod=data.data?.[0];
  if (!vod) throw new Error('Twitch не нашёл эту запись. Возможно, VOD удалён, приватный или недоступен.');
  return { token, vod };
}
async function createTwitchClip(token, userId, vod, offset, index) {
  const u=new URL('https://api.twitch.tv/helix/videos/clips');
  const params={ broadcaster_id:vod.user_id, editor_id:userId, vod_id:vod.id, vod_offset:String(offset), duration:'40', title:`CLIPFORGE highlight ${index+1}` };
  u.search=new URLSearchParams(params).toString();
  const r=await fetch(u,{method:'POST',headers:{'Client-Id':process.env.TWITCH_CLIENT_ID,Authorization:`Bearer ${token}`} });
  const data=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(data.message || `Twitch не создал клип (HTTP ${r.status}). Проверь права канала и разрешение channel:manage:clips.`);
  const id=data.data?.[0]?.id;
  if(!id) throw new Error('Twitch не вернул ID созданного клипа.');
  return id;
}
async function getClipDownload(token,userId,broadcasterId,clipId) {
  const u=new URL('https://api.twitch.tv/helix/clips/downloads');
  u.search=new URLSearchParams({editor_id:userId,broadcaster_id:broadcasterId,clip_id:clipId}).toString();
  const data=await twitchRequest(u,token);
  const item=data.data?.find(x=>x.clip_id===clipId);
  return item?.landscape_download_url || item?.portrait_download_url || null;
}
async function waitAndDownloadClip(token,userId,vod,clipId,dest) {
  for(let i=0;i<24;i++) {
    const url=await getClipDownload(token,userId,vod.user_id,clipId).catch(()=>null);
    if(url) {
      const r=await fetch(url);
      if(!r.ok || !r.body) throw new Error('Не удалось получить видеофайл клипа от Twitch.');
      await pipeline(Readable.fromWeb(r.body),fs.createWriteStream(dest));
      return;
    }
    await new Promise(r=>setTimeout(r,2500));
  }
  throw new Error('Twitch не подготовил файл клипа за 60 секунд. Попробуй ещё раз позже.');
}
async function addAd(input,output,bannerPath,bannerMime,bannerText) {
  const args=['-y','-i',input];
  if(bannerPath) {
    const isVideo=(bannerMime||'').startsWith('video/');
    if(isVideo) args.push('-stream_loop','-1','-i',bannerPath);
    else args.push('-loop','1','-framerate','25','-i',bannerPath);
    args.push('-filter_complex',"[1:v]trim=duration=5,setpts=PTS-STARTPTS,scale=720:180:force_original_aspect_ratio=decrease[ad];[0:v][ad]overlay=(W-w)/2:(H-h)/2:enable='between(t,17.5,22.5)'[v]");
    args.push('-map','[v]','-map','0:a?');
  } else {
    const safe=(bannerText||'ВАША РЕКЛАМА').replace(/[^\p{L}\p{N} .,!?_-]/gu,'').slice(0,35).replace(/:/g,'\\:').replace(/'/g,"\\'");
    args.push('-vf',`drawbox=x=0:y=ih*0.36:w=iw:h=ih*0.28:color=black@0.78:t=fill:enable='between(t,17.5,22.5)',drawtext=text='${safe}':fontcolor=white:fontsize=h/18:x=(w-text_w)/2:y=(h-text_h)/2:enable='between(t,17.5,22.5)'`);
  }
  args.push('-t','40','-c:v','libx264','-preset','veryfast','-crf','23','-c:a','aac','-b:a','128k','-movflags','+faststart',output);
  await run('ffmpeg',args);
}
async function processVodJob(id,session,rawUrl,bannerPath,bannerMime,bannerText) {
  const dir=path.join(JOBS_DIR,id); fs.mkdirSync(dir,{recursive:true});
  try {
    update(id,{status:'processing',progress:3,message:'Проверяем Twitch VOD и права доступа…'});
    const vodId=extractVodId(rawUrl);
    const {token,vod}=await getVodAndAuthorize(session,vodId);
    const duration=Math.floor(parseTwitchDuration(vod.duration));
    if(duration<200) throw new Error('Запись должна быть не короче 3 минут 20 секунд, чтобы подготовить пять отдельных клипов по 40 секунд.');
    const fractions=[0.2,0.4,0.6,0.8,1.0];
    const offsets=fractions.map(f=>Math.min(duration,Math.max(40,Math.floor(duration*f))));
    const clipIds=[];
    for(let i=0;i<5;i++) {
      update(id,{progress:5+i*7,message:`Twitch создаёт клип ${i+1} из 5…`});
      clipIds.push(await createTwitchClip(token,session.user.id,vod,offsets[i],i));
    }
    const clips=[];
    for(let i=0;i<5;i++) {
      update(id,{progress:42+i*10,message:`Получаем и оформляем клип ${i+1} из 5…`});
      const raw=path.join(dir,`raw-${i+1}.mp4`), out=path.join(dir,`clip-${i+1}.mp4`);
      await waitAndDownloadClip(token,session.user.id,vod,clipIds[i],raw);
      await addAd(raw,out,bannerPath,bannerMime,bannerText);
      await fs.promises.rm(raw,{force:true});
      clips.push({name:`Клип ${i+1}`,start:Math.max(0,offsets[i]-40),url:`/files/${id}/clip-${i+1}.mp4`});
    }
    update(id,{status:'done',progress:100,message:'Готово! Пять клипов обработаны.',clips});
  } catch(e) { update(id,{status:'error',progress:0,message:e.message||'Ошибка обработки Twitch VOD.'}); }
  finally { if(bannerPath) await fs.promises.rm(bannerPath,{force:true}).catch(()=>{}); }
}

app.get('/auth/twitch',(req,res)=>{
  const missing=requiredEnv(); if(missing.length) return res.status(503).send(`На сервере не настроены переменные: ${missing.join(', ')}. Добавь их в Render → Environment.`);
  const {session}=getSession(req,true); const state=crypto.randomBytes(24).toString('hex'); session.oauthState=state;
  res.redirect(twitchAuthUrl(state));
});
app.get('/auth/twitch/callback',async(req,res)=>{
  try {
    const {session}=getSession(req,false);
    if(!session || !req.query.state || req.query.state!==session.oauthState) throw new Error('Проверка безопасности OAuth не прошла. Нажми «Войти через Twitch» ещё раз.');
    delete session.oauthState;
    if(req.query.error) throw new Error('Ты отменил вход или не разрешил доступ Twitch.');
    const form=new URLSearchParams({client_id:process.env.TWITCH_CLIENT_ID,client_secret:process.env.TWITCH_CLIENT_SECRET,code:String(req.query.code||''),grant_type:'authorization_code',redirect_uri:process.env.TWITCH_REDIRECT_URI});
    const r=await fetch('https://id.twitch.tv/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:form});
    const token=await r.json(); if(!r.ok||!token.access_token) throw new Error(token.message||'Twitch не выдал токен доступа.');
    const me=await twitchRequest('https://api.twitch.tv/helix/users',token.access_token);
    if(!me.data?.[0]) throw new Error('Не удалось определить Twitch-аккаунт.');
    Object.assign(session,{accessToken:token.access_token,refreshToken:token.refresh_token,expiresAt:Date.now()+token.expires_in*1000,user:{id:me.data[0].id,login:me.data[0].login,display_name:me.data[0].display_name,profile_image_url:me.data[0].profile_image_url}});
    res.redirect('/?twitch=connected');
  } catch(e) { res.redirect('/?twitch_error='+encodeURIComponent(e.message)); }
});
app.post('/auth/logout',(req,res)=>{const {sid}=getSession(req,false);if(sid)sessions.delete(sid);res.clearCookie('cf_session',{path:'/'});res.json({ok:true});});
app.get('/api/me',(req,res)=>{const {session}=getSession(req,false);res.json({connected:!!session?.user,user:session?.user||null,configured:requiredEnv().length===0});});

app.post('/api/jobs',upload.single('banner'),async(req,res)=>{
  const url=String(req.body.url||'').trim();
  const bannerPath=req.file?.path||null;
  if(!url){if(bannerPath)fs.rmSync(bannerPath,{force:true});return res.status(400).json({error:'Вставь ссылку на Twitch VOD.'});}
  const {session}=getSession(req,false);
  if(!session?.user){if(bannerPath)fs.rmSync(bannerPath,{force:true});return res.status(401).json({error:'Сначала войди через Twitch.'});}
  let vodId;try{vodId=extractVodId(url);}catch(e){if(bannerPath)fs.rmSync(bannerPath,{force:true});return res.status(400).json({error:e.message});}
  const id=crypto.randomBytes(8).toString('hex');
  jobs.set(id,{id,status:'queued',progress:0,message:'Задача создана.',clips:[],createdAt:Date.now()});
  res.json({id});
  processVodJob(id,session,url,bannerPath,req.file?.mimetype,String(req.body.bannerText||'ВАША РЕКЛАМА').slice(0,35));
});
app.get('/api/jobs/:id',(req,res)=>{const j=jobs.get(req.params.id);if(!j)return res.status(404).json({error:'Задача не найдена или сервер перезапустился.'});res.json(j);});
app.get('/health',(_req,res)=>res.json({ok:true}));
app.use((err,_req,res,_next)=>res.status(400).json({error:err.message||'Ошибка загрузки.'}));
app.listen(PORT,()=>console.log(`CLIPFORGE AI listening on ${PORT}`));
