const IMAGE_TEXT_MODEL = 'google/nano-banana-2.1';
const IMAGE_EDIT_MODEL = 'google/nano-banana-2.1/edit';
const VIDEO_MODEL = 'minimax/h3-max/image-to-video';
const COMPOSE_MODEL = 'fal-ai/ffmpeg-api/compose';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-MELOVA-TOKEN',
  'Access-Control-Max-Age': '86400'
};
const json = (data, status=200) => new Response(JSON.stringify(data), {status, headers:{...cors,'Content-Type':'application/json; charset=utf-8'}});
const err = (message,status=400,extra={}) => json({ok:false,error:message,...extra},status);
const safeName = s => String(s||'media').replace(/[^a-zA-Z0-9._-]/g,'_').slice(0,100);

async function saveUpload(request, env, file, prefix='upload') {
  if (!file || typeof file.arrayBuffer !== 'function') return null;
  if (!env.MEDIA) throw new Error('Le bucket R2 MEDIA n’est pas configuré.');
  const key = `${prefix}/${crypto.randomUUID()}-${safeName(file.name)}`;
  await env.MEDIA.put(key, await file.arrayBuffer(), {httpMetadata:{contentType:file.type||'application/octet-stream', cacheControl:'public, max-age=86400'}});
  const origin = new URL(request.url).origin;
  return `${origin}/media/${key}`;
}

async function falSubmit(env, endpoint, input) {
  if (!env.FAL_KEY) throw new Error('Secret FAL_KEY absent dans le Worker Cloudflare.');
  if (!env.JOBS) throw new Error('Namespace KV JOBS non configuré : la tâche ne sera pas lancée sans suivi fiable.');
  const response = await fetch(`https://queue.fal.run/${endpoint}`, {
    method:'POST', headers:{'Authorization':`Key ${env.FAL_KEY}`,'Content-Type':'application/json'}, body:JSON.stringify(input)
  });
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(data.detail || data.error || `fal a refusé la demande (HTTP ${response.status}).`);
  const requestId = data.request_id;
  if (!requestId) throw new Error('fal n’a pas retourné request_id.');
  const job = {requestId,endpoint,statusUrl:data.status_url,responseUrl:data.response_url,createdAt:new Date().toISOString()};
  if (env.JOBS) await env.JOBS.put(`job:${requestId}`, JSON.stringify(job), {expirationTtl:86400});
  return {jobId:requestId,status:'queued',endpoint};
}

async function readJob(env, requestId) {
  if (!env.FAL_KEY || !env.JOBS) throw new Error('FAL_KEY et namespace KV JOBS doivent être configurés.');
  const raw = await env.JOBS.get(`job:${requestId}`);
  if (!raw) return {status:'unknown',error:'Tâche introuvable ou expirée.'};
  const job = JSON.parse(raw);
  const statusUrl = job.statusUrl || `https://queue.fal.run/${job.endpoint}/requests/${job.requestId}/status`;
  const sr = await fetch(statusUrl,{headers:{'Authorization':`Key ${env.FAL_KEY}`}});
  const state = await sr.json().catch(()=>({}));
  if (!sr.ok) throw new Error(state.detail || `Impossible de lire l’état de la tâche (HTTP ${sr.status}).`);
  if (state.status !== 'COMPLETED') return {status:state.status||'IN_PROGRESS',requestId,queuePosition:state.queue_position};
  const responseUrl = job.responseUrl || `https://queue.fal.run/${job.endpoint}/requests/${job.requestId}`;
  const rr = await fetch(responseUrl,{headers:{'Authorization':`Key ${env.FAL_KEY}`}});
  const result = await rr.json().catch(()=>({}));
  if (!rr.ok) throw new Error(result.detail || `Résultat fal indisponible (HTTP ${rr.status}).`);
  await env.JOBS.put(`job:${requestId}`, JSON.stringify({...job,completedAt:new Date().toISOString(),result}), {expirationTtl:86400});
  return {status:'completed',requestId,result,...extractMedia(result)};
}

function extractMedia(result={}) {
  const images = (result.images||[]).map(x=>({url:x.url||x.image?.url})).filter(x=>x.url);
  const videoUrl = result.video?.url || result.video_url || result.output?.video_url || null;
  const imageUrl = images[0]?.url || result.image?.url || result.image_url || null;
  return {images,imageUrl,videoUrl,filmUrl:videoUrl};
}

async function handleImage(request, env) {
  const fd = await request.formData();
  const prompt = String(fd.get('prompt')||'').trim();
  if (prompt.length < 3) return err('Le prompt de l’image est manquant ou trop court.');
  const reference = fd.get('referenceImage');
  const style = String(fd.get('style')||'cinématographique réaliste');
  let input = {prompt:`${style}. ${prompt}`,num_images:1,aspect_ratio:'16:9',resolution:'1K',output_format:'png'};
  let endpoint = env.IMAGE_EDIT_MODEL || IMAGE_EDIT_MODEL;
  if (reference && reference.size) {
    const url = await saveUpload(request,env,reference,'references');
    input.image_urls=[url];
  } else endpoint = env.IMAGE_TEXT_MODEL || IMAGE_TEXT_MODEL;
  return json(await falSubmit(env,endpoint,input),202);
}

async function handleVideo(request, env) {
  let body = {};
  const ct=request.headers.get('content-type')||'';
  if (ct.includes('multipart/form-data')) {
    const fd=await request.formData(); body=JSON.parse(String(fd.get('project')||'{}'));
    const img=fd.get('image'); if(img&&img.size) body.imageUrl=await saveUpload(request,env,img,'frames');
  } else body=await request.json();
  const imageUrl=body.imageUrl;
  if (!imageUrl || !/^https:\/\//i.test(imageUrl)) return err('Une image de départ accessible en HTTPS est nécessaire.');
  const prompt=[body.motion||'Mouvement de caméra doux et naturel',body.scene?.heading||'',body.scene?.body||'',(body.characters||[]).map(c=>`${c.name}: ${c.appearance}`).join('. '),body.style||'cinématographique réaliste'].filter(Boolean).join('. ');
  const input={prompt,image_url:imageUrl,duration:Math.max(2,Math.min(15,Number(body.durationSeconds)||5)),resolution:'768P',prompt_expansion_mode:'balanced'};
  return json(await falSubmit(env,env.VIDEO_MODEL||VIDEO_MODEL,input),202);
}

function composeTracks(videoItems,audioItems=[]) {
  const visual=videoItems.filter(x=>x.url).sort((a,b)=>(a.order||0)-(b.order||0));
  if(!visual.length) throw new Error('Aucune séquence vidéo disponible pour le montage.');
  let cursor=0;
  const videoKeyframes=visual.map(v=>{const duration=Math.max(1000,Number(v.durationMs)||5000);const k={timestamp:cursor,duration,url:v.url};cursor+=duration;return k;});
  const tracks=[{id:'melova-video-main',type:'video',keyframes:videoKeyframes}];
  audioItems.filter(x=>x.url).forEach((a,i)=>tracks.push({id:`melova-audio-${i+1}`,type:'audio',keyframes:[{timestamp:Math.max(0,Number(a.startMs)||0),duration:Math.max(1000,Number(a.durationMs)||cursor),url:a.url}]}));
  return tracks;
}

async function handleFilmAssemble(request,env) {
  const fd=await request.formData();
  const project=JSON.parse(String(fd.get('project')||'{}'));
  const videos=(project.scenes||[]).filter(s=>s.videoUrl).map((s,i)=>({url:s.videoUrl,order:Number(s.number)||i+1,durationMs:Number(s.durationSeconds||project.defaultSceneDuration||5)*1000}));
  const audio=[];
  const soundtrack=fd.get('soundtrack');
  if(soundtrack&&soundtrack.size) audio.push({url:await saveUpload(request,env,soundtrack,'soundtracks'),startMs:0,durationMs:videos.reduce((n,v)=>n+v.durationMs,0)});
  for(const t of (project.musicTracks||[])) {
    const field=fd.get(t.fileField);
    if(field&&field.size) {
      const url=await saveUpload(request,env,field,'music');
      const prior=videos.filter(v=>v.order<(Number(t.startScene)||1)).reduce((n,v)=>n+v.durationMs,0);
      audio.push({url,startMs:prior+Math.max(0,Number(t.offsetSeconds)||0)*1000,durationMs:videos.filter(v=>v.order>=t.startScene&&v.order<=t.endScene).reduce((n,v)=>n+v.durationMs,0)||undefined});
    }
  }
  const tracks=composeTracks(videos,audio);
  return json(await falSubmit(env,env.COMPOSE_MODEL||COMPOSE_MODEL,{tracks}),202);
}

async function handleMusicVideo(request,env,kind) {
  const fd=await request.formData();
  const audio=fd.get('audio');
  const project=JSON.parse(String(fd.get('project')||'{}'));
  const audioUrl=(audio&&audio.size)?await saveUpload(request,env,audio,'music-video-audio'):null;
  const shots=project.shots||[];
  if(!shots.length) return err('Aucun plan visuel reçu. Analyse d’abord la chanson.');
  if(kind==='illustrate') {
    const jobs=[];
    for(const shot of shots) jobs.push(await falSubmit(env,env.IMAGE_TEXT_MODEL||IMAGE_TEXT_MODEL,{prompt:shot.visualPrompt||shot.prompt||'Image cinématographique correspondant à la musique',num_images:1,aspect_ratio:'16:9',resolution:'1K',output_format:'png'}));
    return json({status:'queued',jobs},202);
  }
  if(kind==='animate') {
    const jobs=[];
    for(const shot of shots) {
      if(!shot.imageUrl) throw new Error(`Le plan ${shot.number||''} n’a pas d’image. Génère les images avant l’animation.`);
      jobs.push(await falSubmit(env,env.VIDEO_MODEL||VIDEO_MODEL,{prompt:shot.visualPrompt||shot.prompt||'Animation cinématographique naturelle',image_url:shot.imageUrl,duration:Math.max(2,Math.min(15,Number(shot.endSeconds)-Number(shot.startSeconds)||5)),resolution:'768P',prompt_expansion_mode:'balanced'}));
    }
    return json({status:'queued',jobs},202);
  }
  const videos=shots.filter(s=>s.videoUrl).map((s,i)=>({url:s.videoUrl,order:s.number||i+1,durationMs:Math.max(1000,(Number(s.endSeconds)-Number(s.startSeconds)||5)*1000)}));
  const audioItems=audioUrl?[{url:audioUrl,startMs:0,durationMs:videos.reduce((n,v)=>n+v.durationMs,0)}]:[];
  return json(await falSubmit(env,env.COMPOSE_MODEL||COMPOSE_MODEL,{tracks:composeTracks(videos,audioItems)}),202);
}

export default {
 async fetch(request,env) {
  if(request.method==='OPTIONS') return new Response(null,{status:204,headers:cors});
  const url=new URL(request.url);
  try {
   if(url.pathname==='/health') return json({ok:true,service:'MELOVA RÉA Film & Series Engine',version:'1.0.0',providers:{fal:!!env.FAL_KEY,media:!!env.MEDIA,jobs:!!env.JOBS},models:{image:env.IMAGE_TEXT_MODEL||IMAGE_TEXT_MODEL,video:env.VIDEO_MODEL||VIDEO_MODEL,compose:env.COMPOSE_MODEL||COMPOSE_MODEL}});
   if(url.pathname.startsWith('/media/')) {
    const key=url.pathname.slice('/media/'.length); if(!env.MEDIA) return err('Bucket R2 MEDIA non configuré.',503);
    const obj=await env.MEDIA.get(key); if(!obj) return err('Fichier introuvable.',404);
    return new Response(obj.body,{headers:{...cors,'Content-Type':obj.httpMetadata?.contentType||'application/octet-stream','Cache-Control':'public, max-age=86400','ETag':obj.httpEtag||''}});
   }
   if(url.pathname.startsWith('/api/rea/jobs/')&&request.method==='GET') {
    const id=decodeURIComponent(url.pathname.split('/').pop()); return json(await readJob(env,id));
   }
   if(request.method==='POST'&&url.pathname==='/api/rea/film/image') return await handleImage(request,env);
   if(request.method==='POST'&&url.pathname==='/api/rea/film/video') return await handleVideo(request,env);
   if(request.method==='POST'&&url.pathname==='/api/rea/film/assemble') return await handleFilmAssemble(request,env);
   if(request.method==='POST'&&url.pathname==='/api/rea/music-video/illustrate') return await handleMusicVideo(request,env,'illustrate');
   if(request.method==='POST'&&url.pathname==='/api/rea/music-video/animate') return await handleMusicVideo(request,env,'animate');
   if(request.method==='POST'&&url.pathname==='/api/rea/music-video/assemble') return await handleMusicVideo(request,env,'assemble');
   if(env.ASSETS_SITE) return env.ASSETS_SITE.fetch(request);
   return err('Route introuvable.',404);
  } catch(e) { return err(e?.message||'Erreur serveur MELOVA RÉA.',500); }
 }
};
