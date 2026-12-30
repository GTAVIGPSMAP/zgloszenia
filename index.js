// Zgłoszenia kierowców (Cloudflare Worker + baza D1). Nie zapisuje tras; urządzenie i adres IP zna tylko jako skróty z losową solą, skrót IP przez godzinę (do limitu) i osobny przy każdym zgłoszeniu (jeden głos na sieć).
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
