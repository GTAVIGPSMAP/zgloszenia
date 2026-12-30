// Zgłoszenia kierowców i przejazdy na żywo (Cloudflare Worker + baza D1). Nie zapisuje tras; urządzenie i adres IP zna tylko jako skróty z losową solą, skrót IP przez godzinę (do limitu) i osobny przy każdym zgłoszeniu (jeden głos na sieć).
// Powiązanie: DB (D1). Zmienna ORIGINS: adresy aplikacji po przecinku. Tabele i sól powstają same.
const H=36e5;
export const TTL={police:H,accident:1.5*H,jam:.75*H,hazard:H,shoulder:.5*H,works:72*H,pothole:336*H,closure:6*H};
// niepotwierdzone zgłoszenie żyje krócej; pełny czas dostaje po potwierdzeniu przez inną osobę
const FIRST={works:24*H,pothole:72*H,closure:2*H},firstTtl=t=>FIRST[t]||TTL[t];
const cell=(lon,lat)=>Math.floor(lon/.1)+'/'+Math.floor(lat/.1);
const hash=async(v,salt)=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(salt+v)))].slice(0,12).map(b=>b.toString(16).padStart(2,'0')).join('');
const TABLES=[
  'CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, type TEXT NOT NULL, lon REAL NOT NULL, lat REAL NOT NULL, heading INTEGER, cell TEXT NOT NULL, t INTEGER NOT NULL, until INTEGER NOT NULL, yes INTEGER NOT NULL DEFAULT 1, no INTEGER NOT NULL DEFAULT 0)',
  'CREATE INDEX IF NOT EXISTS reports_cell ON reports (cell, until)',
  'CREATE TABLE IF NOT EXISTS votes (id TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY (id, who))',
  'CREATE TABLE IF NOT EXISTS hits (who TEXT NOT NULL, t INTEGER NOT NULL)','CREATE INDEX IF NOT EXISTS hits_who ON hits (who, t)',
  'CREATE TABLE IF NOT EXISTS authors (id TEXT PRIMARY KEY, who TEXT NOT NULL, t INTEGER NOT NULL)','CREATE INDEX IF NOT EXISTS authors_who ON authors (who, t)',
  'CREATE TABLE IF NOT EXISTS trust (who TEXT PRIMARY KEY, good INTEGER NOT NULL DEFAULT 0, bad INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, t INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rides (id TEXT PRIMARY KEY, key TEXT NOT NULL, name TEXT, lon REAL, lat REAL, heading INTEGER, eta INTEGER, left_m INTEGER, t0 INTEGER NOT NULL, t INTEGER NOT NULL, state TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)'];
const ready=new WeakMap(); // sól dla danej bazy, przygotowana raz na uruchomienie
function setup(db){
  if(!ready.has(db))ready.set(db,(async()=>{await db.batch(TABLES.map(q=>db.prepare(q)));await db.prepare("INSERT OR IGNORE INTO meta (k,v) VALUES ('salt',?)").bind(crypto.randomUUID()+crypto.randomUUID()).run();return (await db.prepare("SELECT v FROM meta WHERE k='salt'").first()).v})().catch(e=>{ready.delete(db);throw e}));
  return ready.get(db);
}
/** Najwyżej 12 zapisów na 10 minut z jednego adresu. */
async function allowed(db,ip,salt,now){
  const who=await hash(ip,salt+'ip');const {n}=await db.prepare('SELECT count(*) AS n FROM hits WHERE who=? AND t>?').bind(who,now-6e5).first();if(n>=12)return false;
  await db.batch([db.prepare('INSERT INTO hits (who,t) VALUES (?,?)').bind(who,now),db.prepare('DELETE FROM hits WHERE t<?').bind(now-H)]);return true;
}
export function clean(b){
  const lon=+b?.lon,lat=+b?.lat,h=b?.heading;
  if(!TTL[b?.type]||!(lon>14&&lon<24.3&&lat>48.9&&lat<55)||!/^[\w-]{16,64}$/.test(b?.device||''))return null; // tylko Polska
  return {type:b.type,lon:+lon.toFixed(5),lat:+lat.toFixed(5),heading:h===null||h===undefined||!(h>=0&&h<=360)?null:Math.round(h),device:b.device};
}
/** Dlaczego nie przyjąć zgłoszenia od tego urządzenia: {status, error} albo null. */
async function refuse(db,who,r,now){
  const t=await db.prepare('SELECT good,bad,blocked FROM trust WHERE who=?').bind(who).first();if(t&&(t.blocked||t.bad>=3&&t.bad>t.good))return {status:403,error:'zgłoszenia z tego urządzenia są wstrzymane'};
  const {n}=await db.prepare('SELECT count(*) AS n FROM authors WHERE who=? AND t>?').bind(who,now-24*H).first();if(n>=30)return {status:429,error:'limit zgłoszeń na dziś'};
  // nikt nie zgłasza z dwóch odległych miejsc w kilka minut
  const l=await db.prepare('SELECT r.lon,r.lat,a.t FROM authors a JOIN reports r ON r.id=a.id WHERE a.who=? ORDER BY a.t DESC LIMIT 1').bind(who).first();
  if(l){const d=Math.hypot((l.lon-r.lon)*111320*Math.cos(r.lat*Math.PI/180),(l.lat-r.lat)*110574);if(d>3000&&d/Math.max(1,(now-l.t)/1000)>70)return {status:429,error:'za daleko od poprzedniego zgłoszenia'}}
  return null;
}
const remove=(db,id)=>db.batch(['reports','votes','authors'].map(t=>db.prepare(`DELETE FROM ${t} WHERE id=?`).bind(id)));
const mark=(db,who,col,now)=>db.prepare(`INSERT INTO trust (who,${col},t) VALUES (?,1,?) ON CONFLICT(who) DO UPDATE SET ${col}=${col}+1,t=excluded.t`).bind(who,now).run();

/* ---------- przejazd na żywo ---------- */
// Tylko ostatnie położenie. W bazie jest skrót tajnego identyfikatora z linku, więc sama baza nie wystarczy, żeby kogoś śledzić.
const RIDE_MAX=12*H,RIDE_QUIET=3*H,HEX=/^[0-9a-f]{32}$/;
async function rideGet(db,salt,id,now){
  const r=await db.prepare('SELECT name,lon,lat,heading,eta,left_m,t,t0,state FROM rides WHERE id=?').bind(await hash(id,salt+'jazda')).first();
  if(!r||now-r.t0>RIDE_MAX||now-r.t>RIDE_QUIET)return null;
  return r.state==='go'?{state:'go',name:r.name,ll:[r.lon,r.lat],heading:r.heading,eta:r.eta,left:r.left_m,t:r.t}:{state:r.state,t:r.t};
}
async function rideSet(db,salt,b,now,free){
  if(!HEX.test(b?.id||'')||!HEX.test(b?.key||''))return [400,{error:'złe dane'}];
  const id=await hash(b.id,salt+'jazda'),key=await hash(b.key,salt+'klucz'),r=await db.prepare('SELECT key,t,state FROM rides WHERE id=?').bind(id).first();
  if(r&&r.key!==key)return [403,{error:'zły klucz'}];
  if(b.action==='end'){if(r)await db.prepare("UPDATE rides SET state=?,name=NULL,lon=NULL,lat=NULL,heading=NULL,eta=NULL,left_m=NULL,t=? WHERE id=?").bind(b.arrived?'arrived':'ended',now,id).run();return [200,{ok:true}]}
  const lon=+b.lon,lat=+b.lat,num=(v,max)=>Number.isFinite(v)&&v>=0&&v<=max?Math.round(v):null;
  if(!(lon>=-180&&lon<=180&&lat>=-90&&lat<=90)||b.lon===null||b.lat===null)return [400,{error:'złe dane'}];
  if(b.action==='start'){
    if(r)return [200,{ok:true}];if(!await free())return [429,{error:'za dużo udostępnień naraz'}];
    await db.batch([db.prepare("INSERT INTO rides (id,key,name,lon,lat,heading,eta,left_m,t0,t,state) VALUES (?,?,?,?,?,?,?,?,?,?,'go')").bind(id,key,String(b.name||'').slice(0,60),lon,lat,num(b.heading,360),num(b.eta,1e14),num(b.left,5e6),now,now),db.prepare('DELETE FROM rides WHERE t<? OR t0<?').bind(now-RIDE_QUIET,now-RIDE_MAX)]);return [201,{ok:true}];
  }
  if(b.action!=='pos')return [400,{error:'złe dane'}];if(!r||r.state!=='go')return [404,{error:'przejazd zakończony'}];
  if(now-r.t>=5000)await db.prepare('UPDATE rides SET lon=?,lat=?,heading=?,eta=?,left_m=?,t=? WHERE id=?').bind(lon,lat,num(b.heading,360),num(b.eta,1e14),num(b.left,5e6),now,id).run();
  return [200,{ok:true}];
}

/* ---------- maksymalne ceny paliw ---------- */
// Źródło: komunikaty Ministerstwa Energii (gov.pl, tekst na licencji CC BY-SA 4.0). To górna granica, stacje mogą sprzedawać taniej.
const GOV='https://www.gov.pl',MONTHS=['stycznia','lutego','marca','kwietnia','maja','czerwca','lipca','sierpnia','września','października','listopada','grudnia'];
const plain=h=>h.replace(/<(script|style)[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;|&#160;/g,' ').replace(/&oacute;/g,'ó').replace(/&ndash;|&#8211;/g,'–').replace(/\s+/g,' ');
/** Linki do komunikatów o cenach, najnowsze pierwsze. */
export const fuelLinks=html=>[...new Set([...html.matchAll(/href="((?:https:\/\/www\.gov\.pl)?\/web\/energia\/[^"#?]*maksymaln[^"#?]*paliw[^"#?]*)"/g)].map(m=>m[1].replace(GOV,'')))].slice(0,5);
/** {pb95,pb98,on,since} albo null, gdy tekst wygląda inaczej, niż się spodziewamy. */
export function fuelFrom(html){
  const t=plain(html),n=x=>{const m=x.exec(t);const v=m?+m[1].replace(',','.'):0;return v>3&&v<15?v:0},d=/obowiązując\w*(?: w (?:dniach|okresie))?(?: od)?\s+(\d{1,2})(?:\s*(?:[-–]|do)\s*\d{1,2})?\s+([a-ząćęłńóśźż]+)(?:\s+(20\d\d))?/i.exec(t);
  const o={pb95:n(/benzyn\S*\s+(?:Pb\s*)?95\D{0,14}?(\d{1,2},\d{2})/i),pb98:n(/benzyn\S*\s+(?:Pb\s*)?98\D{0,14}?(\d{1,2},\d{2})/i),on:n(/ole\S+\s+napędow\S*\D{0,14}?(\d{1,2},\d{2})/i)},m=d?MONTHS.indexOf(d[2].toLowerCase()):-1;
  const y=d?.[3]||/20\d\d/.exec(d?t.slice(d.index,d.index+90):'')?.[0];if(!o.pb95||!o.on||m<0||!y)return null;return {...o,since:Date.UTC(+y,m,+d[1])-H};
}
async function fuel(db,now){
  const row=await db.prepare("SELECT v FROM meta WHERE k='paliwo'").first(),old=row?JSON.parse(row.v):null;if(old&&now-old.checked<(old.pb95?2*H:H/2))return old;
  let best=null;
  try{
    const get=async u=>{const r=await fetch(u,{headers:{Accept:'text/html','Accept-Language':'pl'},cf:{cacheTtl:900}});if(!r.ok)throw Error('gov.pl '+r.status);return r.text()};
    for(const l of fuelLinks(await get(GOV+'/web/energia/wiadomosci')).slice(0,4)){const p=fuelFrom(await get(GOV+l));if(p&&p.since<=now&&(!best||p.since>best.since))best={...p,url:GOV+l}}
  }catch(e){console.error(e.message)}
  const out={...(best||(old?.pb95?old:{})),checked:now};await db.prepare("INSERT INTO meta (k,v) VALUES ('paliwo',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(out)).run();return out;
}

/* ---------- zdjęcia z ulicy przy celu ---------- */
// Mapillary; sekret MAPILLARY to darmowy klucz aplikacji. Bez niego funkcja jest wyłączona.
export function photosFrom(j){
  return (j?.data||[]).filter(p=>p.thumb_256_url&&p.thumb_1024_url&&/^\d+$/.test(p.id)&&(p.computed_geometry||p.geometry)?.coordinates).map(p=>({ll:(p.computed_geometry||p.geometry).coordinates.map(v=>+v.toFixed(6)),t:p.captured_at,angle:p.computed_compass_angle??p.compass_angle??null,pano:!!p.is_pano,thumb:p.thumb_256_url,full:p.thumb_1024_url,author:String(p.creator?.username||'autor').slice(0,40),link:'https://www.mapillary.com/app/?pKey='+p.id}));
}
async function photos(env,lon,lat){
  const d=.0011,q=new URLSearchParams({access_token:env.MAPILLARY,fields:'id,thumb_256_url,thumb_1024_url,captured_at,compass_angle,computed_compass_angle,computed_geometry,geometry,is_pano,creator',bbox:[lon-d*1.5,lat-d,lon+d*1.5,lat+d].map(v=>v.toFixed(5)).join(),limit:'60'});
  const r=await fetch('https://graph.mapillary.com/images?'+q,{cf:{cacheTtl:3600,cacheEverything:true}});if(!r.ok)throw Error('mapillary '+r.status);return photosFrom(await r.json());
}

/* ---------- panel moderacji ---------- */
const PANEL=`<!doctype html><html lang="pl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Zgłoszenia</title>
<style>:root{color-scheme:light dark}body{font:16px/1.45 system-ui;margin:0 auto;max-width:640px;padding:20px 16px 60px}input,button{font:inherit;min-height:46px;border-radius:10px;border:1px solid #8a94a0;padding:0 14px}input{width:100%;box-sizing:border-box;margin:10px 0}button{cursor:pointer}article{border-top:1px solid #8a94a066;padding:14px 0}article div{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}a{color:inherit}small{opacity:.75;display:block}</style>
<h1>Zgłoszenia</h1><form><input type="password" placeholder="Hasło (ADMIN_KEY)" autocomplete="current-password" aria-label="Hasło"><button>Pokaż</button></form><p role="status"></p><main></main>
<script type="module">
const N={police:'Kontrola',accident:'Wypadek',jam:'Korek',hazard:'Zagrożenie',shoulder:'Auto na poboczu',works:'Roboty',pothole:'Dziura',closure:'Zamknięta droga'},q=s=>document.querySelector(s);
const el=(t,x)=>{const e=document.createElement(t);if(x!==undefined)e.textContent=x;return e};
async function call(body){const r=await fetch('/admin',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:q('input').value,...body})}),j=await r.json();if(!r.ok)throw Error(j.error);return j}
async function show(){try{const {reports}=await call({action:'list'});q('p').textContent=reports.length?'Aktywne: '+reports.length:'Brak aktywnych zgłoszeń.';q('main').textContent='';
for(const r of reports){const a=el('article'),m=el('a','mapa'),d=el('div');a.append(el('b',N[r.type]||r.type));a.append(el('small',new Date(r.t).toLocaleString('pl-PL')+', potwierdza '+r.yes+', odrzuca '+r.no));m.href='https://www.openstreetmap.org/?mlat='+r.lat+'&mlon='+r.lon+'#map=17/'+r.lat+'/'+r.lon;m.target='_blank';m.rel='noopener';a.append(m);
for(const [t,action,ask] of [['Usuń','delete',''],['Usuń i zablokuj autora','block','Usunąć wszystkie zgłoszenia tej osoby i zablokować kolejne?']]){const b=el('button',t);b.onclick=async()=>{if(ask&&!confirm(ask))return;b.disabled=true;try{await call({action,id:r.id});show()}catch(e){q('p').textContent=e.message;b.disabled=false}};d.append(b)}a.append(d);q('main').append(a)}}catch(e){q('p').textContent=e.message}}
q('form').onsubmit=e=>{e.preventDefault();show()};
</script></html>`;
async function admin(req,env,now){
  const send=(status,o)=>new Response(JSON.stringify(o),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}}),db=env.DB;
  if(req.method==='GET')return new Response(PANEL,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'"}});
  if(req.method!=='POST')return send(404,{error:'nie ma takiego adresu'});
  if(!db||!env.ADMIN_KEY||env.ADMIN_KEY.length<12)return send(503,{error:'Panel jest wyłączony. Dodaj w Cloudflare sekret ADMIN_KEY, co najmniej 12 znaków.'});
  const salt=await setup(db),ip='panel'+(req.headers.get('CF-Connecting-IP')||'?'),who=await hash(ip,salt+'ip');
  if((await db.prepare('SELECT count(*) AS n FROM hits WHERE who=? AND t>?').bind(who,now-6e5).first()).n>=8)return send(429,{error:'Za dużo prób. Spróbuj za 10 minut.'});
  let b;try{b=JSON.parse((await req.text()).slice(0,1000))}catch(e){return send(400,{error:'złe dane'})}
  if(await hash(String(b?.key),salt+'admin')!==await hash(env.ADMIN_KEY,salt+'admin')){await db.prepare('INSERT INTO hits (who,t) VALUES (?,?)').bind(who,now).run();return send(401,{error:'Złe hasło.'})}
  if(b.action==='list')return send(200,{reports:(await db.prepare('SELECT id,type,lon,lat,t,until,yes,no FROM reports WHERE until>? AND NOT (no>=2 AND no>yes) ORDER BY t DESC LIMIT 200').bind(now).all()).results});
  if(b.action!=='delete'&&b.action!=='block'||!/^[0-9a-f-]{36}$/.test(b.id||''))return send(400,{error:'złe dane'});
  if(b.action==='block'){
    const a=await db.prepare('SELECT who FROM authors WHERE id=?').bind(b.id).first();if(!a){await remove(db,b.id);return send(200,{blocked:false})}
    await db.prepare('INSERT INTO trust (who,blocked,t) VALUES (?,1,?) ON CONFLICT(who) DO UPDATE SET blocked=1,t=excluded.t').bind(a.who,now).run();
    for(const {id} of (await db.prepare('SELECT id FROM authors WHERE who=?').bind(a.who).all()).results)await remove(db,id);
  }
  await remove(db,b.id);return send(200,{ok:true});
}
export default {async fetch(req,env){
  if(new URL(req.url).pathname==='/admin')return admin(req,env,Date.now()).catch(e=>{console.error(e.message);return new Response('{"error":"błąd serwera"}',{status:500,headers:{'Content-Type':'application/json; charset=utf-8'}})});
  const origin=req.headers.get('Origin')||'',ok=(env.ORIGINS||'').split(',').map(s=>s.trim()).filter(Boolean).includes(origin),cors=ok?{'Access-Control-Allow-Origin':origin,'Vary':'Origin','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,POST'}:{};
  const send=(status,o,extra={})=>new Response(JSON.stringify(o),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...cors,...extra}});
  if(req.method==='GET'&&new URL(req.url).pathname==='/')return new Response(env.DB?'Serwer zgłoszeń działa. Skopiuj ten adres do aplikacji.':'Brakuje bazy: dodaj powiązanie D1 o nazwie DB.',{headers:{'Content-Type':'text/plain; charset=utf-8'}});
  if(!ok)return send(403,{error:'niedozwolone źródło'});if(req.method==='OPTIONS')return new Response(null,{status:204,headers:cors});
  if(!env.DB)return send(503,{error:'serwer nie jest skonfigurowany'});
  const path=new URL(req.url).pathname,now=Date.now();
  try{
    const salt=await setup(env.DB),m=path.match(/^\/r\/(-?\d{1,4})\/(-?\d{1,4})$/);
    if(req.method==='GET'&&m){ // ten kwadrat i osiem sąsiednich
      const keys=[];for(let i=-1;i<2;i++)for(let j=-1;j<2;j++)keys.push((+m[1]+i)+'/'+(+m[2]+j));
      const {results}=await env.DB.prepare(`SELECT id,type,lon,lat,heading,t,until,yes,no FROM reports WHERE cell IN (${keys.map(()=>'?').join(',')}) AND until>? AND NOT (no>=2 AND no>yes) ORDER BY t DESC LIMIT 400`).bind(...keys,now).all();
      return send(200,{reports:results.map(({lon,lat,...r})=>({...r,ll:[lon,lat]}))},{'Cache-Control':'public, max-age=20'});
    }
    if(req.method==='GET'&&path==='/paliwo'){const f=await fuel(env.DB,now);return f.pb95?send(200,f,{'Cache-Control':'public, max-age=1800'}):send(404,{error:'brak cen'})}
    const pic=req.method==='GET'&&/^\/zdjecia\/(\d{1,2}\.\d{4})\/(\d{1,2}\.\d{4})$/.exec(path);
    if(pic){if(!env.MAPILLARY)return send(503,{error:'zdjęcia wyłączone'});const lon=+pic[1],lat=+pic[2];if(!(lon>14&&lon<24.3&&lat>48.9&&lat<55))return send(200,{photos:[]});return send(200,{photos:await photos(env,lon,lat)},{'Cache-Control':'public, max-age=3600'})}
    const ride=path.match(/^\/j\/([0-9a-f]{32})$/);if(req.method==='GET'&&ride){const r=await rideGet(env.DB,salt,ride[1],now);return r?send(200,r):send(404,{error:'przejazd zakończony'})}
    if(req.method==='POST'&&path==='/j'){let b;try{b=JSON.parse((await req.text()).slice(0,1000))}catch(e){return send(400,{error:'złe dane'})}return send(...await rideSet(env.DB,salt,b,now,()=>allowed(env.DB,'jazda'+(req.headers.get('CF-Connecting-IP')||'?'),salt,now)))}
    if(req.method!=='POST')return send(404,{error:'nie ma takiego adresu'});
    if(!await allowed(env.DB,req.headers.get('CF-Connecting-IP')||'?',salt,now))return send(429,{error:'za dużo zgłoszeń, spróbuj za chwilę'});
    let b;try{b=JSON.parse((await req.text()).slice(0,1000))}catch(e){return send(400,{error:'złe dane'})}
    const ip=req.headers.get('CF-Connecting-IP'),net=ip&&(id=>hash(ip,salt+id)); // skrót inny dla każdego zgłoszenia, więc nie łączy ich ze sobą
    if(path==='/r'){
      const r=clean(b);if(!r)return send(400,{error:'złe dane'});
      const who=await hash(r.device,salt),k=cell(r.lon,r.lat),d=.0012;
      const no=await refuse(env.DB,who,r,now);if(no)return send(no.status,{error:no.error});
      const same=await env.DB.prepare('SELECT id FROM reports WHERE type=? AND until>? AND lon BETWEEN ? AND ? AND lat BETWEEN ? AND ? LIMIT 1').bind(r.type,now,r.lon-d*1.5,r.lon+d*1.5,r.lat-d,r.lat+d).first();
      if(same){await vote(env.DB,same.id,who,true,now,net);return send(200,{id:same.id,merged:true})}
      const id=crypto.randomUUID();
      await env.DB.batch([env.DB.prepare('INSERT INTO reports (id,type,lon,lat,heading,cell,t,until,yes,no) VALUES (?,?,?,?,?,?,?,?,1,0)').bind(id,r.type,r.lon,r.lat,r.heading,k,now,now+firstTtl(r.type)),env.DB.prepare('INSERT INTO votes (id,who) VALUES (?,?)').bind(id,who),...(net?[env.DB.prepare('INSERT INTO votes (id,who) VALUES (?,?)').bind(id,await net(id))]:[]),env.DB.prepare('INSERT INTO authors (id,who,t) VALUES (?,?,?)').bind(id,who,now),env.DB.prepare('DELETE FROM authors WHERE id IN (SELECT id FROM reports WHERE until<?)').bind(now-24*H),env.DB.prepare('DELETE FROM trust WHERE blocked=0 AND t<?').bind(now-90*24*H),env.DB.prepare('DELETE FROM votes WHERE id IN (SELECT id FROM reports WHERE until<?)').bind(now-24*H),env.DB.prepare('DELETE FROM reports WHERE until<?').bind(now-24*H)]);
      return send(201,{id});
    }
    if(path==='/v'){
      if(!/^[0-9a-f-]{36}$/.test(b?.id||'')||typeof b.still!=='boolean'||!/^[\w-]{16,64}$/.test(b?.device||''))return send(400,{error:'złe dane'});
      return send(200,{counted:await vote(env.DB,b.id,await hash(b.device,salt),b.still,now,net)});
    }
    return send(404,{error:'nie ma takiego adresu'});
  }catch(e){console.error(e.message);return send(500,{error:'błąd serwera'})}
}};
/** Jeden głos na urządzenie i na sieć: pilnuje tego klucz główny tabeli votes. Autor może tylko wycofać niepotwierdzone zgłoszenie. */
async function vote(db,id,who,still,now,net){
  const r=await db.prepare('SELECT type,until,yes,no FROM reports WHERE id=?').bind(id).first();if(!r)return false;
  const author=(await db.prepare('SELECT who FROM authors WHERE id=?').bind(id).first())?.who;
  if(author===who){if(!still&&r.yes<=1){await remove(db,id);return true}return false}
  const add=async w=>(await db.prepare('INSERT OR IGNORE INTO votes (id,who) VALUES (?,?)').bind(id,w).run()).meta?.changes;
  if(!await add(who)||net&&!await add(await net(id)))return false;
  await db.prepare(`UPDATE reports SET ${still?'yes=yes+1':'no=no+1'},until=? WHERE id=?`).bind(still?Math.max(r.until,now+(r.yes===1?TTL[r.type]:TTL[r.type]/2)):r.until-TTL[r.type]/4,id).run();
  if(author&&still&&r.yes===1)await mark(db,author,'good',now);
  if(author&&!still&&r.no+1>=2&&r.no+1>r.yes&&!(r.no>=2&&r.no>r.yes))await mark(db,author,'bad',now);
  return true;
}
