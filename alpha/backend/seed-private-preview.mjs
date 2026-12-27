// SPDX-License-Identifier: MIT
// Populate the loopback-only preview index from the user's existing private
// loader snapshot. Never use this script against Cloudflare or publish its data.
import fs from "node:fs";
import vm from "node:vm";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";

export async function seedPrivatePreview(db){
    const count=await db.prepare("SELECT count(*) AS n FROM approved_listings").first();
    if(count.n)return {count:count.n,seeded:false};
    const dir=new URL("../web/",import.meta.url),asset=new URL("repeater-data.local.js",dir);
    if(!fs.existsSync(asset))return {count:0,seeded:false};
    const ctx=vm.createContext({Uint8Array,DataView,TextDecoder,TextEncoder,atob,btoa});
    for(const file of ["repeater-data.local.js","repeater-packer.js"])vm.runInContext(fs.readFileSync(new URL(file,dir),"utf8"),ctx);
    const rows=vm.runInContext(`(()=>{
        const file=b64(SOURCE64),p=file.subarray(16),n=bv(file).getUint16(6,true),date=createRepeaterPacker().date;
        function read(o){return o?String.fromCharCode(...p.subarray(o,p.indexOf(0,o))):""}
        return Array.from({length:n},(_,i)=>{
            const r=p.subarray(i*27,(i+1)*27);
            return {callsign:read(u24(r,21)).trim().toUpperCase(),country:COUNTRY[i]==="C"?"CA":COUNTRY[i]==="X"?"Not recorded":"US",
                rx:((r[19]&32)?400000000:136000000)+5*u24(r,6),tx:((r[19]&64)?400000000:136000000)+5*u24(r,9),
                mode:Object.keys(MODES).find(k=>MODES[k]===(r[19]&11))?.toUpperCase(),
                lat:s24(r,0)/10000,lon:s24(r,3)/10000,notes:read(u24(r,24)).slice(0,500),date};
        });
    })()`,ctx);
    const sql="INSERT OR IGNORE INTO approved_listings(id,version,callsign,callsign_key,location_key,region_key,country,region,locality,rx_hz,tx_hz,mode,lat,lon,access,notes,source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    for(let start=0;start<rows.length;start+=500){
        const batch=rows.slice(start,start+500).filter(r=>r.callsign&&r.mode).map(r=>{
            const key=JSON.stringify([r.callsign,r.rx,r.tx,r.mode,r.lat,r.lon]),id="local-"+createHash("sha256").update(key).digest("hex").slice(0,32);
            return db.prepare(sql).bind(id,r.date||"private-preview",r.callsign,r.callsign,"NOT RECORDED","NOT RECORDED",r.country,"Not recorded","Not recorded",r.rx,r.tx,r.mode,r.lat,r.lon,"",r.notes,"PRIVATE LOCAL PREVIEW - do not publish");
        });
        if(batch.length)await db.batch(batch);
    }
    const result=await db.prepare("SELECT count(*) AS n FROM approved_listings").first();
    return {count:result.n,seeded:true};
}

