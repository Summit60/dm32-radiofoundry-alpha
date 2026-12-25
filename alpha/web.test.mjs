// SPDX-License-Identifier: MIT
// Offline installer regression checks. No serial access.
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { webcrypto, createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
const dir=path.join(path.dirname(fileURLToPath(import.meta.url)),"web");
const ctx=vm.createContext({console,TextEncoder,TextDecoder,Uint8Array,DataView,ArrayBuffer,atob,btoa,crypto:webcrypto,setTimeout,clearTimeout});
for(const f of ["radio-transport.js","backup-verify.js","radio-loader.js","codeplug-bundle.js","firmware/catalog.js","installer.js","repeater-data.local.js","repeater-packer.js"]){
    if(!fs.existsSync(path.join(dir,f)))continue;
    vm.runInContext(fs.readFileSync(path.join(dir,f),"utf8"),ctx,{filename:f});
}
const run=s=>vm.runInContext(s,ctx);
test("private firmware staging has three verified images and no research image",()=>{
    if(!fs.existsSync(path.join(dir,"firmware/catalog.js")))return;
    const catalog=run("FIRMWARE_CATALOG");
    assert.equal(Object.keys(catalog.images).sort().join(","),"both,p25,repeater");
    for(const [mode,meta] of Object.entries(catalog.images)){
        const data=fs.readFileSync(path.join(dir,"firmware","dm32-"+mode+"-full.bin"));
        assert.equal(meta.length,data.length);
        assert.equal(meta.sha256,createHash("sha256").update(data).digest("hex"));
        assert.equal(Buffer.from(fs.readFileSync(path.join(dir,"firmware","dm32-"+mode+"-full.js"),"utf8").split('"')[1],"base64").compare(data),0);
    }
    assert.ok(!fs.readFileSync(path.join(dir,"radio-transport.js"),"utf8").includes("const nearbyAsset="));
});
test("regional filters, live preview and real compact size",t=>{
    if(!fs.existsSync(path.join(dir,"repeater-data.local.js")))return t.skip("Private dataset not staged");
    const values=run(`(()=>{
        const pack=createRepeaterPacker(),all=pack("both",["fm","dmr","ysf","p25","nxdn"],[]);
        const us=pack("us",["dmr"],[]),polygon=[[43,-77],[45,-77],[45,-74],[43,-74]];
        const custom=pack("custom",["fm","dmr"],polygon);
        AlphaRadio.regionCheck(all);AlphaRadio.regionCheck(us);AlphaRadio.regionCheck(custom);
        return [all.count,all.payload.length,us.count,us.payload.length,custom.count,pack.select("custom",["fm","dmr"],polygon).length];
    })()`);
    assert.equal(values[0],15637);assert.equal(values[1],485042);
    assert.equal(values[2],2333);assert.equal(values[3],114422);
    assert.equal(values[4],values[5]);assert.ok(values[4]>0);
});
test("Nearby writes only validated chunks and verifies generation and count",async t=>{
    if(!fs.existsSync(path.join(dir,"repeater-data.local.js")))return t.skip("Private dataset not staged");
    const result=await run(`(async()=>{
        const region=createRepeaterPacker()("custom",["dmr"],[[43,-77],[45,-77],[45,-74],[43,-74]]);
        let count=12,generation=7,offset=0,started=false,aborted=false;
        const link={timeout:2500,request:async(cmd,b)=>{
            if(cmd!==0x2a)throw Error("wrong command");
            const v=new DataView(b.buffer,b.byteOffset,b.byteLength);
            if(b[0]===0){const reply=new Uint8Array(13),r=new DataView(reply.buffer);reply[0]=4;r.setUint32(1,516096,true);r.setUint32(5,count,true);r.setUint32(9,generation,true);return reply}
            if(b[0]===5){if(v.getUint16(1,true)!==region.count||v.getUint32(3,true)!==region.payload.length)throw Error("bad begin");started=true}
            if(b[0]===2){if(!started||v.getUint32(1,true)!==offset||b.length>64||b.length-5>4096-offset%4096)throw Error("bad chunk");offset+=b.length-5}
            if(b[0]===3){if(offset!==region.payload.length)throw Error("incomplete");count=region.count;generation++}
            if(b[0]===4)aborted=true;
            return new Uint8Array(0);
        }};
        const after=await AlphaRadio.upload(link,region,()=>{});
        return [after.count,region.count,after.generation,aborted,link.timeout];
    })()`);
    assert.equal(result[0],result[1]);assert.equal(result[2],8);assert.equal(result[3],false);assert.equal(result[4],2500);
});
test("bundled channel importer round trips RX-only additions and retains existing channels",()=>{
    const result=run(`(()=>{
        const cp=CPModules["codeplug/model.js"],p25=CPModules["codeplug/summit_p25.js"];
        const m=cp.empty();m.channels.push(cp.newChannel({name:"Existing",rxHz:146520000,txHz:146520000,mode:"fm"}));
        const doc={format:"summit-p25",version:1,name:"Example",zone:"Example RX",wacn:null,sysid:null,nac:null,sites:[{rfss:1,site:2,controlHz:[453100000,453200000]}],talkgroups:[{id:101,name:"Example Dispatch"}]};
        const plan=p25.planP25(m,doc);p25.appendP25(m,plan);
        const d=cp.decode(cp.encode(m)),c=d.channels.find(x=>x.name==="Example Dispatch");
        return [d.channels.some(x=>x.name==="Existing"),c.rxOnly,c.tagTx,c.system.name,d.systems[0].fields.noReg,d.systems[0].fields.skipEnc];
    })()`);
    assert.equal(JSON.stringify(result),JSON.stringify([true,true,false,"Example",true,true]));
});

test("mandatory backup verification rejects wrong, incomplete and absent files",async()=>{
    const result=await run(`(async()=>{
        const bytes=Uint8Array.of(1,2,3,4);
        const verify=await BackupVerification.prepare(bytes);
        const file=a=>({size:a.length,arrayBuffer:async()=>a.buffer});
        return [await verify(null),await verify(file(Uint8Array.of(1,2))),
            await verify(file(Uint8Array.of(1,2,3,5))),await verify(file(bytes))];
    })()`);
    assert.equal(JSON.stringify(result),JSON.stringify([false,false,false,true]));
});
import { openBundle } from "../site/static/js/flasher/backup.js";
test("complete firmware backup opens through upstream RadioFoundry backup reader",async()=>{
    const bytes=await run(`BackupVerification.makeFirmwareBackup(new Uint8Array(0x100000).fill(0x5a),new Uint8Array(0x1000000).fill(0xa5),{git:"example",codec:"dm32-049",features:"CPS_FAST"},"ef4018")`);
    const {meta,parts}=await openBundle(bytes);
    assert.equal(meta.format,"rfoundry-backup/1");
    assert.equal(meta.radio.board,"dm32");
    assert.equal(parts.get("c7000-progmem").addr,0x03000000);
    assert.equal(parts.get("c7000-progmem").data.length,0x100000);
    assert.equal(parts.get("c7000-data").data.length,0x1000000);
    assert.equal(parts.get("c7000-progmem").data[0],0x5a);
    assert.equal(parts.get("c7000-data").data[0],0xa5);
});
test("write gate refuses a confirmation flag, a corrupt file or missing verification",async()=>{
    const result=await run(`(async()=>{
        const bytes=Uint8Array.of(1,2,3,4),file=a=>({size:a.length,arrayBuffer:async()=>a.buffer});
        const gate=BackupVerification.requireSaved;
        const reject=async f=>{try{await gate(bytes,f,"test.zip");return false}catch{return true}};
        return [await reject(undefined),await reject(async()=>true),await reject(async()=>file(Uint8Array.of(1,2,3,5))),
            await gate(bytes,async()=>null,"test.zip"),await gate(bytes,async()=>file(bytes),"test.zip")];
    })()`);
    assert.equal(JSON.stringify(result),JSON.stringify([true,true,true,false,true]));
});
test("firmware update requires an existing reported voice codec",()=>{
    const result=run(`[AlphaRadio.codecReady({codec:"absent"}),AlphaRadio.codecReady({codec:"none"}),AlphaRadio.codecReady({}),AlphaRadio.codecReady({codec:"hrc7000-049"})]`);
    assert.equal(JSON.stringify(result),JSON.stringify([false,false,false,true]));
});

test("all listed repeaters can be browsed and searched locally in bounded pages",()=>{
    if(!fs.existsSync(path.join(dir,"repeater-data.local.js")))return;
    const outcome=run(`(()=>{
        const p=createRepeaterPacker(),rows=p.select('both',Object.keys(MODES),[]);
        const first=p.lookup(rows,'',0,25),next=p.lookup(rows,'',25,25);
        const entry=first.results[0],byCall=p.lookup(rows,entry.callsign,0,50),byFreq=p.lookup(rows,(entry.rx/1e6).toFixed(6),0,50);
        const us=p.select('us',['fm'],[]),usResults=p.lookup(us,'',0,25);
        return {count:rows.length,total:first.total,first:first.results.length,next:next.results.length,distinct:next.results[0].i!==entry.i,call:byCall.results.some(r=>r.i===entry.i),freq:byFreq.total>0,filtered:usResults.results.every(r=>r.country==='us'&&r.mode==='FM')};
    })()`);
    assert.equal(outcome.total,outcome.count);assert.equal(outcome.first,25);assert.equal(outcome.next,25);
    assert.ok(outcome.distinct&&outcome.call&&outcome.freq&&outcome.filtered);
});

test("repeater detail decoder preserves stored frequencies, mode, access fields and DMR mappings",()=>{
    if(!fs.existsSync(path.join(dir,"repeater-data.local.js")))return;
    const result=run(`(()=>{
        const p=createRepeaterPacker(),rows=p.select('both',Object.keys(MODES),[]),source=b64(SOURCE64),access=b64(ACCESS64),payload=source.subarray(16);
        let checked=0,groupEntries=0,groupRows=0;
        for(const row of rows){
            const d=p.details(row.i),raw=payload.subarray(row.i*27,(row.i+1)*27),v=bv(raw);
            if(d.lat!==row.lat||d.lon!==row.lon||d.txTone!==v.getUint16(15,true)||d.rxTone!==v.getUint16(17,true)||d.offset!==d.tx-d.rx||!d.access||!row[d.mode.toLowerCase()])return {failed:row.i};
            if(d.rx!==((raw[19]&32)?400000000:136000000)+5*u24(raw,6)||d.tx!==((raw[19]&64)?400000000:136000000)+5*u24(raw,9))return {failed:row.i};
            if(d.groups.length){groupRows++;groupEntries+=d.groups.length;if(d.mode!=='DMR'||d.groups.some(g=>g.raw||g.slot<1||g.slot>2||g.talkgroup<1))return {failed:row.i};}
            checked++;
        }
        return {checked,groupRows,groupEntries};
    })()`);
    assert.ok(!('failed' in result),JSON.stringify(result));assert.ok(result.checked>15000);assert.ok(result.groupRows>0&&result.groupEntries>0);
});


test("firmware migration uses hardware and backup guards, not old-image allowlists",()=>{
 const src=fs.readFileSync(path.join(dir,"installer.js"),"utf8");
 assert.doesNotMatch(src,/knownFull|scanMatches|Installed Full profile not recognized/);
 for(const required of ["assert(board(info)","stub.configured&&stub.v6?.board===profile.id","Unexpected radio flash chip","prog.length===0x100000","data.length===0x1000000","BackupVerification.requireSaved","stub.verify(\"progmem\",prog.slice(0,START)","stub.verify(\"progmem\",prog.slice(END)"])assert.ok(src.includes(required),required);
});
