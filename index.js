// Zgłoszenia kierowców (Cloudflare Worker + baza D1). Nie zapisuje tras; urządzenie i adres IP zna tylko jako skróty z losową solą, skrót IP przez godzinę.
// Powiązanie: DB (D1). Zmienna ORIGINS: adresy aplikacji po przecinku. Tabele i sól powstają same.
const H=36e5;
export const TTL={police:H,accident:1.5*H,jam:.75*H,hazard:H,shoulder:.5*H,works:72*H,pothole:336*H,closure:6*H};
const cell=(lon,lat)=>Math.floor(lon/.1)+'/'+Math.floor(lat/.1);
const hash=async(v,salt)=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(salt+v)))].slice(0,12).map(b=>b.toString(16).padStart(2,'0')).join('');
const TABLES=[
  'CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, type TEXT NOT NULL, lon REAL NOT NULL, lat REAL NOT NULL, heading INTEGER, cell TEXT NOT NULL, t INTEGER NOT NULL, until INTEGER NOT NULL, yes INTEGER NOT NULL DEFAULT 1, no INTEGER NOT NULL DEFAULT 0)',
  'CREATE INDEX IF NOT EXISTS reports_cell ON reports (cell, until)',
  'CREATE TABLE IF NOT EXISTS votes (id TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY (id, who))',
  'CREATE TABLE IF NOT EXISTS hits (who TEXT NOT NULL, t INTEGER NOT NULL)','CREATE INDEX IF NOT EXISTS hits_who ON hits (who, t)',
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
export default {async fetch(req,env){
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
    if(path==='/r'){
      const r=clean(b);if(!r)return send(400,{error:'złe dane'});
      const who=await hash(r.device,salt),k=cell(r.lon,r.lat),d=.0012;
      const same=await env.DB.prepare('SELECT id FROM reports WHERE type=? AND until>? AND lon BETWEEN ? AND ? AND lat BETWEEN ? AND ? LIMIT 1').bind(r.type,now,r.lon-d*1.5,r.lon+d*1.5,r.lat-d,r.lat+d).first();
      if(same){await vote(env.DB,same.id,who,true,now);return send(200,{id:same.id,merged:true})}
      const id=crypto.randomUUID();
      await env.DB.batch([env.DB.prepare('INSERT INTO reports (id,type,lon,lat,heading,cell,t,until,yes,no) VALUES (?,?,?,?,?,?,?,?,1,0)').bind(id,r.type,r.lon,r.lat,r.heading,k,now,now+TTL[r.type]),env.DB.prepare('INSERT INTO votes (id,who) VALUES (?,?)').bind(id,who),env.DB.prepare('DELETE FROM votes WHERE id IN (SELECT id FROM reports WHERE until<?)').bind(now-24*H),env.DB.prepare('DELETE FROM reports WHERE until<?').bind(now-24*H)]);
      return send(201,{id});
    }
    if(path==='/v'){
      if(!/^[0-9a-f-]{36}$/.test(b?.id||'')||typeof b.still!=='boolean'||!/^[\w-]{16,64}$/.test(b?.device||''))return send(400,{error:'złe dane'});
      return send(200,{counted:await vote(env.DB,b.id,await hash(b.device,salt),b.still,now)});
    }
    return send(404,{error:'nie ma takiego adresu'});
  }catch(e){console.error(e.message);return send(500,{error:'błąd serwera'})}
}};
/** Jeden głos na urządzenie: pilnuje tego klucz główny tabeli votes. */
async function vote(db,id,who,still,now){
  const v=await db.prepare('INSERT OR IGNORE INTO votes (id,who) VALUES (?,?)').bind(id,who).run();if(!v.meta?.changes)return false;
  const r=await db.prepare('SELECT type,until FROM reports WHERE id=?').bind(id).first();if(!r)return false;
  await db.prepare(`UPDATE reports SET ${still?'yes=yes+1':'no=no+1'},until=? WHERE id=?`).bind(still?Math.max(r.until,now+TTL[r.type]/2):r.until-TTL[r.type]/4,id).run();return true;
}
