// SPDX-License-Identifier: MIT
// Summit Radio Designs. Review-only intake; no endpoint publishes a radio database.
const MAX_CSV=128*1024,MAX_BODY=400*1024,MAX_ROWS=3000,MODES=["FM","DMR","YSF","P25","NXDN"];
const WORLD_MODES=[...MODES,"DSTAR","M17","DV","TETRA","ATV","DATV","DATA","AX25","HAMNET","CW","LINEAR","TV","MOBILE","MULTIMODE","UNKNOWN","OTHER"];
const catalogOf=v=>enumValue(v||"dm32",["dm32","all"],"directory");
const tableOf=c=>c==="all"?"worldwide_listings":"approved_listings";
const enc=new TextEncoder(),dec=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
const hex=b=>Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,"0")).join("");
const sha=async s=>hex(await crypto.subtle.digest("SHA-256",enc.encode(s)));
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const obj=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
class Fault extends Error{constructor(status,message){super(message);this.status=status}}
function need(ok,msg,status=400){if(!ok)throw new Fault(status,msg)}
function str(v,max,label,required=true){
    need(typeof v==="string"||(!required&&v==null),label+" must be text.");
    v=(v??"").trim();need((!required||v.length>0)&&v.length<=max,label+" has an invalid length.");
    need(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v),label+" contains invalid characters.");return v;
}
function enumValue(v,values,label){need(values.includes(v),"Invalid "+label+".");return v}
function num(v,min,max,label){need(typeof v==="number"&&Number.isFinite(v)&&v>=min&&v<=max,"Invalid "+label+".");return v}
function frequency(v,label){num(v,144000000,450000000,label);need(Number.isInteger(v)&&(v<=148000000||v>=420000000),label+" must be integer Hz in the 2 m or 70 cm band.");return v}
function location(v){return {country:str(v.country,80,"Country"),region:str(v.region,80,"State/province"),locality:str(v.locality,100,"Locality")}}
function wideFrequency(v,label){num(v,1000,300000000000,label);need(Number.isInteger(v),label+" must be integer Hz.");return v}
function record(v,catalog="dm32"){
    if(catalog==="all"){
        need(obj(v),"Supply repeater information.");
        const mode=str(v.mode,240,"Modes").split("|");
        need(mode.every(m=>WORLD_MODES.includes(m))&&mode.length===new Set(mode).size,"Invalid modes.");
        const callsign=str(v.callsign,40,"Callsign",false).toUpperCase();
        const country=str(v.country,80,"Country"),region=str(v.region,100,"Region",false),locality=str(v.locality,150,"Locality",false);
        need((v.lat==null)===(v.lon==null),"Supply both coordinates or leave both blank.");
        return {callsign,country,region,locality,rx_hz:v.rx_hz==null?null:wideFrequency(v.rx_hz,"RX frequency"),tx_hz:v.tx_hz==null?null:wideFrequency(v.tx_hz,"TX frequency"),
            mode:mode.join("|"),lat:v.lat==null?null:num(v.lat,-90,90,"latitude"),lon:v.lon==null?null:num(v.lon,-180,180,"longitude"),
            access:str(v.access,300,"Access settings",false),notes:str(v.notes,5000,"Notes",false)};
    }
    need(obj(v),"Supply repeater information.");
    const l=location(v),callsign=str(v.callsign,20,"Callsign").toUpperCase();
    need(/^[A-Z0-9][A-Z0-9/ -]{1,19}$/.test(callsign),"Invalid callsign.");
    return {callsign,...l,rx_hz:frequency(v.rx_hz,"RX frequency"),tx_hz:frequency(v.tx_hz,"TX frequency"),
        mode:enumValue(v.mode,MODES,"mode"),lat:num(v.lat,-90,90,"latitude"),lon:num(v.lon,-180,180,"longitude"),
        access:str(v.access,300,"Access settings",false),notes:str(v.notes,5000,"Notes",false)};
}
function context(v){
    if(v==null)return null;need(obj(v),"Invalid map area.");
    const area=enumValue(v.area,["us","ca","both","custom"],"map area");
    need(Array.isArray(v.modes)&&v.modes.length<=5&&v.modes.every(m=>MODES.includes(m)),"Invalid map filters.");
    const points=v.points??[];need(Array.isArray(points)&&points.length<=200&&(area!=="custom"||points.length>=3),"Invalid custom boundary.");
    return {area,modes:[...new Set(v.modes)],points:area==="custom"?points.map(p=>{
        need(Array.isArray(p)&&p.length===2,"Invalid map point.");return [num(p[0],-90,90,"latitude"),num(p[1],-180,180,"longitude")];
    }):[],snapshot:str(v.snapshot,30,"Snapshot date",false)};
}
function csvShape(csv){
    // Bounded, quote-aware structural validation only. Keep the original bytes.
    need(typeof csv==="string"&&csv.length>0&&csv.length<=MAX_CSV,"CSV exceeds the 128 KiB limit.");
    need(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(csv),"CSV must be UTF-8 text, not a binary file.");
    let quoted=false,afterQuote=false,fieldStart=true,cols=1,header=0,rows=0,nonblank=false;
    function finishRow(){
        if(!nonblank&&cols===1){cols=1;fieldStart=true;afterQuote=false;return}
        if(!header){header=cols;need(header>=2&&header<=64,"CSV header needs 2 to 64 columns.")}
        else{need(cols===header,"CSV rows must match the header column count.");rows++;need(rows<=MAX_ROWS,"CSV exceeds the 3,000-row limit.")}
        cols=1;fieldStart=true;afterQuote=false;nonblank=false;
    }
    for(let i=0;i<csv.length;i++){
        const c=csv[i];if(i===0&&c==="\uFEFF")continue;
        if(quoted){if(c==='"'){if(csv[i+1]==='"'){i++;nonblank=true}else{quoted=false;afterQuote=true}}else nonblank=true;continue}
        if(c==="\r"||c==="\n"){if(c==="\r"&&csv[i+1]==="\n")i++;finishRow();continue}
        if(c===","){cols++;need(cols<=64,"CSV has too many columns.");fieldStart=true;afterQuote=false;nonblank=true;continue}
        need(!afterQuote,"Unexpected text after a quoted CSV field.");
        if(c==='"'){need(fieldStart,"Unexpected quote in CSV field.");quoted=true;fieldStart=false;nonblank=true;continue}
        fieldStart=false;if(c!==" "&&c!=="\t")nonblank=true;
    }
    need(!quoted,"Unclosed quoted CSV field.");if(nonblank||cols>1)finishRow();
    need(header>=2&&rows>=1,"CSV must include a header and at least one data row.");
    return rows;
}
async function readJSON(req){
    const len=Number(req.headers.get("content-length")||0);need(!len||len<=MAX_BODY,"Submission is too large.",413);
    need((req.headers.get("content-type")||"").toLowerCase().startsWith("application/json"),"Use JSON.",415);
    const reader=req.body?.getReader();need(reader,"Missing request body.");
    const chunks=[];let total=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>MAX_BODY){await reader.cancel();throw new Fault(413,"Submission is too large.")}chunks.push(value)}}
    finally{reader.releaseLock()}
    const bytes=new Uint8Array(total);let i=0;for(const c of chunks){bytes.set(c,i);i+=c.length}
    let json;try{json=JSON.parse(dec.decode(bytes))}catch{throw new Fault(400,"Invalid JSON.")}
    need(obj(json),"Invalid submission.");return json;
}
const PUBLIC_COLUMNS="id,version,callsign,country,region,locality,rx_hz,tx_hz,mode,lat,lon,access,notes";
async function normalize(db,body){
    const kind=enumValue(body.kind,["add","fix","csv","coverage"],"submission type");
    need(uuid.test(body.requestId??""),"Invalid request ID.");
    need(!body.website,"Invalid submission.");
    need(body.consent===true,"Review consent is required.");
    const email=str(body.email,254,"Email",false);
    need(!email||/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),"Invalid reply email.");
    const source=str(body.source,1000,"Source or verification note");
    const permission=enumValue(body.permission,["firsthand","authorized","open","unknown"],"source permission");
    const details=str(body.details,1800,"Description",false);
    const catalog=catalogOf(body.catalog),table=tableOf(catalog);
    let title,payload={details,area:context(body.area),catalog},listing=null,attachment=null;
    if(kind==="add"){const entry=record(body.record,catalog);need(entry.rx_hz!=null,"Enter the repeater output frequency.");title="Add "+entry.callsign+" "+entry.mode;payload.record=entry;const matches=await db.prepare("SELECT id,version,callsign,rx_hz,mode FROM "+table+" WHERE callsign_key=? LIMIT 20").bind(entry.callsign).all();payload.possibleDuplicates=matches.results.filter(r=>r.rx_hz===entry.rx_hz&&r.mode===entry.mode)}
    if(kind==="fix"){
        const issue=enumValue(body.issue,["incorrect","closed","duplicate","missing_access","other"],"listing issue");
        payload.issue=issue;
        if(body.listingId){
            const id=str(body.listingId,80,"Listing ID");
            listing=await db.prepare("SELECT "+PUBLIC_COLUMNS+" FROM "+table+" WHERE id=?").bind(id).first();
            need(listing,"Listing no longer exists. Submit a coverage or manual listing report.",409);
            need(listing.version===body.listingVersion,"The listing changed. Search again to review the newest values.",409);
            const want=record(body.record,catalog);const changes={};
            for(const k of Object.keys(want))if(want[k]!==listing[k])changes[k]=want[k];
            need(Object.keys(changes).length||details.length,"Describe the issue or propose a change.");
            payload.changes=changes;title="Report "+listing.callsign+" "+listing.mode;
        }else{
            need(details.length>=8,"Describe the exact listing, including callsign, location and frequency.");
            title="Manual listing report";payload.reference=str(body.reference,120,"Listing reference",false);
        }
    }
    if(kind==="coverage"){
        need(details.length>=8||payload.area,"Describe the region or missing coverage.");
        title="Coverage or source request";
    }
    if(kind==="csv"){
        need(["firsthand","authorized","open"].includes(permission),"Only upload data you own or are permitted to redistribute. Submit a coverage request for other sources.");
        need(obj(body.file),"Select a CSV file.");
        const filename=str(body.file.name,120,"CSV filename");
        need(/^[^\\/:*?"<>|]+\.csv$/i.test(filename),"Only .csv files are accepted.");
        const csv=body.file.text;const rows=csvShape(csv);
        const length=enc.encode(csv).length;need(length<=MAX_CSV,"CSV exceeds the 128 KiB limit.",413);
        attachment={filename,csv,length,sha256:await sha(csv)};
        title="Regional CSV ("+rows+" rows)";payload.rows=rows;
        payload.location=str(body.location,200,"Region / location");
    }
    if(kind==="add"&&permission==="unknown")need(details.length>=8,"Explain the verification or permission concern.");
    return {kind,email,source,permission,title,payload,listing,attachment};
}
function allowed(req,env){
    const origin=req.headers.get("origin");
    if(!origin)return null;
    const origins=String(env.ALLOWED_ORIGINS||"").split(",").map(s=>s.trim()).filter(Boolean);
    need(origins.includes(origin), "This site is not an approved submission origin.",403);
    return origin;
}
function send(status,payload,origin,headers={}){
    return new Response(JSON.stringify(payload),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff",...(origin?{"access-control-allow-origin":origin,vary:"Origin"}:{}),...headers}});
}
async function secretMatch(value,secret){
    if(typeof secret!=="string"||!secret||typeof value!=="string"||value.length>256)return false;
    const a=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(value))),b=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(secret)));
    let diff=0;for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0;
}
async function reviewer(req,env){
    need(await secretMatch((req.headers.get("authorization")||"").replace(/^Bearer /,""),env.REVIEW_TOKEN),"Reviewer access required.",401);
}
async function admit(env,req,kind){
    need(typeof env.RATE_SECRET==="string"&&env.RATE_SECRET.length>=16,"Intake is not configured.",503);
    const day=new Date().toISOString().slice(0,10);
    const ip=req.headers.get("CF-Connecting-IP")||"unavailable";
    const key=await crypto.subtle.importKey("raw",enc.encode(env.RATE_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    const hash=hex(await crypto.subtle.sign("HMAC",key,enc.encode(day+":"+ip)));
    async function consume(bucket,max){
        const row=await env.DB.prepare("INSERT INTO limits(bucket,day,count) VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET count=count+1 WHERE count<? RETURNING count").bind(bucket,day,max).first();
        need(row,"Submission limit reached. Try again tomorrow.",429);return row.count;
    }
    await consume(day+":"+hash,8);
    if(kind==="csv")await consume(day+":csv:"+hash,3);
    if(await consume(day+":all",100)===1)await env.DB.prepare("DELETE FROM limits WHERE day<?").bind(day).run();
}
async function submit(req,env,ctx){
    const body=await readJSON(req);
    if(env.REQUIRE_INVITE==="true")need(await secretMatch(body.invite,env.INTAKE_TOKEN),"An invited tester code is required.",401);
    need(uuid.test(body.requestId??""),"Invalid request ID.");
    const previous=await env.DB.prepare("SELECT id FROM tickets WHERE request_id=?").bind(body.requestId).first();
    if(previous)return {id:previous.id,state:"received",duplicate:true};
    const n=await normalize(env.DB,body);
    await admit(env,req,n.kind);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const ticket=env.DB.prepare("INSERT INTO tickets(id,request_id,kind,created,updated,email,title,source,permission,payload,listing_id,listing_version,before_json,attachment_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(id,body.requestId,n.kind,now,now,n.email,n.title,n.source,n.permission,JSON.stringify(n.payload),n.listing?.id??null,n.listing?.version??null,n.listing?JSON.stringify(n.listing):null,n.attachment?.length??0);
    const statements=[ticket];
    if(n.attachment)statements.push(env.DB.prepare("INSERT INTO attachments(ticket_id,filename,bytes,sha256,csv) VALUES(?,?,?,?,?)").bind(id,n.attachment.filename,n.attachment.length,n.attachment.sha256,n.attachment.csv));
    try{await env.DB.batch(statements)}catch(e){
        const dup=await env.DB.prepare("SELECT id FROM tickets WHERE request_id=?").bind(body.requestId).first();
        if(dup)return {id:dup.id,state:"received",duplicate:true};
        if(String(e.message).includes("ceiling"))throw new Fault(503,"The review queue is at capacity. Please contact Summit directly.");
        throw e;
    }
    if(env.notify)ctx.waitUntil(Promise.resolve().then(()=>env.notify({id,title:n.title,kind:n.kind})).catch(()=>{}));
    return {id,state:"pending"};
}
async function search(u,env){
    const catalog=catalogOf(u.searchParams.get("catalog")),table=tableOf(catalog);
    const by=enumValue(u.searchParams.get("by")||"callsign",["callsign","location","region","country","rx"],"search type");
    const q=str(u.searchParams.get("q"),40,"Search");
    let stmt;
    if(by==="rx"){
        need(/^\d{1,6}(\.\d{1,6})?$/.test(q),"Enter an RX frequency in MHz.");
        const hz=(catalog==="all"?wideFrequency:frequency)(Math.round(Number(q)*1000000),"RX frequency");
        stmt=env.DB.prepare("SELECT "+PUBLIC_COLUMNS+" FROM "+table+" WHERE rx_hz=? ORDER BY id LIMIT 21").bind(hz);
    }else{
        const term=q.toUpperCase();need(term.length>=3&&/^[\p{L}\p{N} . /'-]+$/u.test(term),"Enter at least three letters or numbers.");
        const col=by==="callsign"?"callsign_key":by==="region"?"region_key":by==="country"?"upper(country)":"location_key";
        stmt=env.DB.prepare("SELECT "+PUBLIC_COLUMNS+" FROM "+table+" WHERE "+col+">=? AND "+col+"<? ORDER BY "+col+",id LIMIT 21").bind(term,term+"\uffff");
    }
    const {results}=await stmt.all();
    return {results:results.slice(0,20),more:results.length>20};
}
function filters(p,catalog){
    const valid=catalog==="all"?WORLD_MODES:MODES;
    const modes=[...new Set([...p.getAll("mode"),...p.getAll("modes").flatMap(x=>x.split(","))].filter(Boolean))];
    need(modes.length<=valid.length&&modes.every(x=>valid.includes(x)),"Invalid mode filter.");
    const q=(p.get("q")||"").trim().toUpperCase();need(q.length<=80,"Search is too long.");
    const parts=[],args=[];
    if(modes.length){
        if(catalog==="dm32"){parts.push("mode IN ("+modes.map(()=>"?").join(",")+")");args.push(...modes)}
        else{parts.push("("+modes.map(()=>"instr('|'||mode||'|',?)>0").join(" OR ")+")");args.push(...modes.map(m=>"|"+m+"|"))}
    }
    if(q){parts.push("instr(upper(callsign||' '||locality||' '||region||' '||country),?)>0");args.push(q)}
    return {parts,args};
}
async function browse(u,env){
    const p=u.searchParams,catalog=catalogOf(p.get("catalog")),table=tableOf(catalog),f=filters(p,catalog);
    const offset=Number(p.get("offset")||0);need(Number.isInteger(offset)&&offset>=0&&offset<=100000,"Invalid offset.");
    const where=f.parts.length?" WHERE "+f.parts.join(" AND "):"";
    const total=await env.DB.prepare("SELECT count(*) AS n FROM "+table+where).bind(...f.args).first();
    const {results}=await env.DB.prepare("SELECT "+PUBLIC_COLUMNS+" FROM "+table+where+" ORDER BY callsign_key,id LIMIT 50 OFFSET ?").bind(...f.args,offset).all();
    return {results,total:total.n,next:offset+50<total.n?offset+50:null};
}
// Search only approved, geographically bounded listings. Hydrate only the selected page.
async function nearby(u,env){
    const p=u.searchParams,catalog=catalogOf(p.get("catalog")),table=tableOf(catalog),f=filters(p,catalog);
    function value(k,min,max){const raw=p.get(k);need(raw!==null&&raw.trim()!=="","Missing "+k+".");return num(Number(raw),min,max,k)}
    const lat=value("lat",-90,90),lon=value("lon",-180,180),radius=value("km",0.1,2000);
    const offset=p.has("offset")?value("offset",0,30000):0;
    need(Number.isInteger(offset),"Invalid offset.");
    const rad=Math.PI/180,angular=radius/6371.0088;
    const lo=Math.max(-90,lat-angular/rad),hi=Math.min(90,lat+angular/rad);
    let where="lat BETWEEN ? AND ? AND lon BETWEEN -180 AND 180",args=[lo,hi];
    if(lo>-90&&hi<90){
        const delta=Math.asin(Math.min(1,Math.sin(angular)/Math.cos(lat*rad)))/rad;
        let a=lon-delta,b=lon+delta;
        if(a<-180){where+=" AND (lon>=? OR lon<=?)";args.push(a+360,b)}
        else if(b>180){where+=" AND (lon>=? OR lon<=?)";args.push(a,b-360)}
        else{where+=" AND lon BETWEEN ? AND ?";args.push(a,b)}
    }
    if(f.parts.length){where+=" AND "+f.parts.join(" AND ");args.push(...f.args)}
    const {results}=await env.DB.prepare("SELECT id,lat,lon FROM "+table+" WHERE "+where+" LIMIT 30001").bind(...args).all();
    need(results.length<=30000,"Too many candidates. Reduce the radius or choose a mode.",422);
    const hits=[];
    for(const r of results){
        const a=Math.sin((r.lat-lat)*rad/2)**2+Math.cos(lat*rad)*Math.cos(r.lat*rad)*Math.sin((r.lon-lon)*rad/2)**2;
        const distance=2*6371.0088*Math.asin(Math.sqrt(Math.min(1,Math.max(0,a))));
        if(distance<=radius)hits.push({id:r.id,distance});
    }
    hits.sort((a,b)=>a.distance-b.distance||a.id.localeCompare(b.id));
    const page=hits.slice(offset,offset+50);
    let rows=[];
    if(page.length){
        const {results}=await env.DB.prepare("SELECT "+PUBLIC_COLUMNS+" FROM "+table+" WHERE id IN ("+page.map(()=>"?").join(",")+")").bind(...page.map(r=>r.id)).all();
        const byId=new Map(results.map(r=>[r.id,r]));
        rows=page.filter(r=>byId.has(r.id)).map(r=>({...byId.get(r.id),distance_km:r.distance}));
    }
    return {results:rows,total:hits.length,next:offset+50<hits.length?offset+50:null};
}
async function listing(u,env){
    const id=str(u.searchParams.get("id"),80,"Listing ID"),table=tableOf(catalogOf(u.searchParams.get("catalog")));
    const row=await env.DB.prepare("SELECT "+PUBLIC_COLUMNS+" FROM "+table+" WHERE id=?").bind(id).first();
    need(row,"Listing not found.",404);return row;
}
async function detail(id,env){
    need(uuid.test(id),"Invalid ticket ID.");
    const t=await env.DB.prepare("SELECT * FROM tickets WHERE id=?").bind(id).first();need(t,"Ticket not found.",404);
    const attachment=await env.DB.prepare("SELECT filename,bytes,sha256 FROM attachments WHERE ticket_id=?").bind(id).first();
    const events=(await env.DB.prepare("SELECT state,note,created FROM review_events WHERE ticket_id=? ORDER BY id LIMIT 50").bind(id).all()).results;
    return {...t,payload:JSON.parse(t.payload),before:JSON.parse(t.before_json??"null"),attachment,events};
}
async function decide(req,id,env){
    const body=await readJSON(req),state=enumValue(body.state,["accepted","rejected","changes_requested"],"review decision");
    const note=str(body.note,1800,"Review note",state!=="accepted"),t=await detail(id,env);
    need(t.state==="pending","This ticket has already been reviewed.",409);
    if(state==="accepted"&&t.listing_id){
        const row=await env.DB.prepare("SELECT version FROM "+tableOf(catalogOf(t.payload.catalog))+" WHERE id=?").bind(t.listing_id).first();
        need(row?.version===t.listing_version,"Listing changed after submission. Request updated information.",409);
    }
    const now=new Date().toISOString();
    const batch=await env.DB.batch([
        env.DB.prepare("UPDATE tickets SET state=?,reviewer_note=?,updated=? WHERE id=? AND state='pending' RETURNING id").bind(state,note,now,id),
        env.DB.prepare("INSERT INTO review_events(ticket_id,state,note,created) SELECT id,state,reviewer_note,updated FROM tickets WHERE id=? AND state=? AND updated=?").bind(id,state,now)
    ]);
    need(batch[0].results?.length===1,"Ticket was already reviewed.",409);
    return {id,state,published:false};
}
export async function handle(req,env,ctx={waitUntil(){}}){
    let origin=null;
    try{
        origin=allowed(req,env);
        if(req.method==="OPTIONS")return new Response(null,{status:204,headers:{...(origin?{"access-control-allow-origin":origin,vary:"Origin"}:{}),"access-control-allow-methods":"GET,POST,OPTIONS","access-control-allow-headers":"Content-Type, Authorization","access-control-max-age":"600"}});
        const u=new URL(req.url),path=u.pathname;
        if(path==="/api/config"&&req.method==="GET")return send(200,{inviteRequired:env.REQUIRE_INVITE==="true",maxCSV:MAX_CSV,maxRows:MAX_ROWS},origin);
        need(env.DB,"Review database is not configured.",503);
        if(path==="/api/repeaters/search"&&req.method==="GET")return send(200,await search(u,env),origin);
        if(path==="/api/repeaters/browse"&&req.method==="GET")return send(200,await browse(u,env),origin);
        if(path==="/api/repeaters/nearby"&&req.method==="GET")return send(200,await nearby(u,env),origin);
        if(path==="/api/repeaters/listing"&&req.method==="GET")return send(200,await listing(u,env),origin);
        if(path==="/api/submissions"&&req.method==="POST")return send(201,await submit(req,env,ctx),origin);
        if(path.startsWith("/api/review/")){
            await reviewer(req,env);
            if(path==="/api/review/tickets"&&req.method==="GET"){
                const state=enumValue(u.searchParams.get("state")||"pending",["pending","accepted","rejected","changes_requested"],"state");
                const before=u.searchParams.get("before")||"9999";
                need(before.length<=30,"Invalid cursor.");
                const {results}=await env.DB.prepare("SELECT id,kind,title,state,created,updated,attachment_bytes FROM tickets WHERE state=? AND created<? ORDER BY created DESC,id LIMIT 51").bind(state,before).all();
                return send(200,{tickets:results.slice(0,50),next:results.length>50?results[49].created:null},origin);
            }
            const match=path.match(/^\/api\/review\/tickets\/([0-9a-f-]+)(?:\/(decision|csv))?$/i);
            if(match){
                const [_,id,sub]=match;need(uuid.test(id),"Invalid ticket ID.");
                if(!sub&&req.method==="GET")return send(200,await detail(id,env),origin);
                if(sub==="decision"&&req.method==="POST")return send(200,await decide(req,id,env),origin);
                if(sub==="csv"&&req.method==="GET"){
                    const row=await env.DB.prepare("SELECT filename,sha256,csv FROM attachments WHERE ticket_id=?").bind(id).first();need(row,"No attached CSV.",404);
                    need(await sha(row.csv)===row.sha256,"Attachment checksum mismatch.",500);
                    return new Response(row.csv,{headers:{"content-type":"text/csv; charset=utf-8","content-disposition":"attachment; filename=\""+row.filename.replace(/[^A-Za-z0-9._-]/g,"_")+"\"","cache-control":"no-store","x-content-type-options":"nosniff",...(origin?{"access-control-allow-origin":origin,vary:"Origin"}:{})}});
                }
            }
        }
        throw new Fault(404,"Not found.");
    }catch(e){
        if(!(e instanceof Fault))console.error("Intake API",String(e?.message||e));
        return send(e instanceof Fault?e.status:500,{error:e instanceof Fault?e.message:"The review queue could not process this request. Try again later."},origin);
    }
}
export { csvShape, normalize, record, context };

