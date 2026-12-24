// SPDX-License-Identifier: MIT
// Summit Radio Designs: normal firmware programming, CPS and Nearby database operations only.
"use strict";
const AlphaRadio = (() => {
    const { Stub, univForBoard } = rfModules.stub;
    const { Link, SerialStream } = rfModules.link;
    const { sha256, crc32, sleep } = rfModules.bytes;
    const START=0xc000, END=0xe8000, CAP=516096, CMD=0x2a;
    const assert=(ok,msg)=>{if(!ok)throw Error(msg)};
    const view=b=>new DataView(b.buffer,b.byteOffset,b.byteLength);
    const decode64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
    const board=info=>["dm32","dm-32","dm-32uv"].includes(String(info.board).toLowerCase());
    const features=info=>new Set(String(info.features||"").split(","));
    const codecReady=info=>!!info.codec&&!["absent","none","unknown","missing"].includes(String(info.codec).toLowerCase());
    const norm=s=>String(s??"").split(",").filter(Boolean).sort().join(",");
    const scanMatches=info=>{
        const s=RADIO_LOADER.fullScan;
        return !info.nearby_search && info.git===s.source_id && info.preset===s.preset &&
            String(info.start||"").toLowerCase()===s.start_language &&
            typeof info.off==="string" && norm(info.off)===norm(s.reported_off) &&
            norm(info.features)===norm(s.reported_features);
    };
    async function inventory(link){
        const b=await link.request(CMD,Uint8Array.of(0));
        assert(b.length===13 && b[0]===4,"This radio does not support the compact Nearby database protocol.");
        const v=view(b);
        return {protocol:b[0],capacity:v.getUint32(1,true),count:v.getUint32(5,true),generation:v.getUint32(9,true)};
    }
    function regionCheck(region,cap=CAP){
        assert(region?.payload instanceof Uint8Array && region.payload.length>=76 &&
            region.count>0 && region.count<=19114 && region.payload.length<=cap &&
            String.fromCharCode(...region.payload.slice(0,4))==="NDA2","Invalid or oversized repeater database.");
        const v=view(region.payload);
        assert(v.getUint16(4,true)===1 && v.getUint16(6,true)===region.count &&
            [4096,8192].includes(v.getUint32(60,true)) && v.getUint32(8,true)>region.count*27,
            "Invalid compact database header.");
    }
    async function upload(link,region,progress){
        const old=await inventory(link);regionCheck(region,old.capacity);
        const begin=new Uint8Array(11),v=view(begin);
        begin[0]=5;v.setUint16(1,region.count,true);v.setUint32(3,region.payload.length,true);v.setUint32(7,crc32(region.payload),true);
        let begun=true;
        try{
            link.timeout=90000;progress("Preparing reserved database storage",0,1);
            await link.request(CMD,begin);link.timeout=5000;
            for(let offset=0;offset<region.payload.length;){
                const n=Math.min(59,4096-offset%4096,region.payload.length-offset),b=new Uint8Array(n+5);
                b[0]=2;view(b).setUint32(1,offset,true);b.set(region.payload.subarray(offset,offset+n),5);
                await link.request(CMD,b);offset+=n;
                if(offset%4096===0||offset===region.payload.length)progress("Uploading repeater database",offset,region.payload.length);
            }
            link.timeout=15000;await link.request(CMD,Uint8Array.of(3));begun=false;
            const after=await inventory(link);
            assert(after.count===region.count&&after.generation===((old.generation+1)>>>0),"Database commit verification failed. Reconnect and check inventory before attempting another update.");
            return after;
        }catch(e){
            if(begun){try{link.timeout=2000;await link.request(CMD,Uint8Array.of(4));}catch{}}
            throw e;
        }finally{link.timeout=2500;}
    }
    // Same bank ownership checks as the previous installer; never write unrecognized reserved data.
    function safeBanks(data){
        const area=data.subarray(0xf00000,0xffe000);
        if(area.length!==0xfe000)return false;
        return [0,0x7f000].every(off=>{
            const bank=area.subarray(off,off+0x7f000);
            if(bank.every(x=>x===255))return true;
            const h=view(bank),magic=h.getUint32(0,true),count=h.getUint32(8,true),bytes=h.getUint32(12,true);
            const stride=magic===0x334e5253?27:magic===0x324e5253?36:magic===0x344e5253?1:0;
            return !!stride && count>0 && count<=19114 && bytes<=CAP &&
                (stride===1?bytes>=76:count*stride<=bytes) &&
                crc32(bank.subarray(0,20))===h.getUint32(20,true) &&
                crc32(bank.subarray(4096,4096+bytes))===h.getUint32(16,true) &&
                h.getUint32(24,true)===0x524e564f;
        });
    }
    async function imageFor(mode){
        assert(typeof FIRMWARE_CATALOG!=="undefined","Firmware package has not been staged by the maintainer.");
        const entry=FIRMWARE_CATALOG.images[mode];
        assert(entry,"No release for the selected features.");
        const script=document.createElement("script");
        script.src="firmware/dm32-"+mode+"-full.js";
        try{
            window.SUMMIT_IMAGE=null;
            await new Promise((resolve,reject)=>{script.onload=resolve;script.onerror=()=>reject(Error("Firmware asset unavailable."));document.head.append(script)});
            assert(typeof window.SUMMIT_IMAGE==="string","Invalid firmware asset.");
            const bytes=decode64(window.SUMMIT_IMAGE);
            assert(bytes.length===entry.length && bytes.length>0 && START+Math.ceil(bytes.length/4096)*4096<=END &&
                await sha256(bytes)===entry.sha256,"Firmware integrity check failed.");
            return bytes;
        }finally{delete window.SUMMIT_IMAGE;script.remove()}
    }
    async function knownFull(prog,info){
        const known=[...RADIO_LOADER.knownFull,...(FIRMWARE_CATALOG.previousFull||[]),...Object.values(FIRMWARE_CATALOG.images).map(v=>({length:v.length,sha:v.sha256}))];
        for(const old of known)if(await sha256(prog.slice(START,START+old.length))===old.sha)return true;
        return scanMatches(info);
    }
    const cp=CPModules["codeplug/model.js"], p25=CPModules["codeplug/summit_p25.js"];
    const { CpsSerial, writeRanges, VFOS }=CPModules["codeplug/transport.js"];
    const radios=[{codeplug:{names:["dm32","DM-32","DM-32UV"],base:0x700000,end:0xf00000}}];
    const uid=async link=>(await link.chip().catch(()=>null))?.uid||null;
    async function readPlan(stream,doc,progress){
        const transport=new CpsSerial(stream,{cable:true});
        await transport.identify(radios);
        const st=await transport.storage();
        assert(st?.region==="ours"&&!st.pending,"Codeplug storage is not confirmed as RadioFoundry's. Use the supported editor first.");
        const have=await transport.read({iddb:false,progress:(a,b)=>progress("Reading existing channels",a,b)});
        const model=cp.decode(have),before=model.channels.length;
        const plan=p25.planP25(model,doc);
        p25.appendP25(model,plan);
        // Serialization must also fit the settings area, not just record-count limits.
        const want=cp.encode(model),decoded=cp.decode(want);
        const added=decoded.channels.filter(c=>c.kind===3&&c.system?.name===doc.name);
        assert(added.length===doc.talkgroups.length&&added.every(c=>c.rxOnly&&!c.tagTx)&&
            decoded.systems.some(s=>s.name===doc.name&&!s.tx&&s.fields.noReg&&s.fields.skipEnc),
            "P25 receive-only plan verification failed.");
        return {transport,have,want,before,added:added.length,zone:doc.zone};
    }
    async function run(port,{action,mode,region,doc,progress,authorize,saveBackup}){
        let stream,stub,firmwareWritten=false,databaseWritten=false,channelsStarted=false;
        const image=action==="firmware"?await imageFor(mode):null;
        if(region)regionCheck(region);
        try{
            progress("Connecting to radio");
            stream=await SerialStream.open(port,115200);
            let link=new Link(stream,{timeout:2500}),info=await link.version();
            assert(board(info),"Connect a DM-32UV already running RadioFoundry.");
            if(action==="firmware")assert(codecReady(info),"The radio does not report a usable voice codec. Use the official RadioFoundry installer to repair the codec before installing the alpha.");
            const initialUID=await uid(link);
            let current=null,plan=null;
            if(info.nearby_search) {
                try{current=await inventory(link)}catch(e){if(action!=="firmware")throw e}
            }
            if(action==="database")assert(current,"Install Repeater Search before updating its database.");
            if(action==="channels")assert(features(info).has("P25_TRUNK"),"Install P25 trunked receive first.");
            if(region&&current)regionCheck(region,current.capacity);
            if(doc)plan=await readPlan(stream,doc,progress);
            if(!await authorize({info,current,plan:plan&&{before:plan.before,added:plan.added,zone:plan.zone},action,mode,region}))return null;
            if(action==="firmware"){
                const loader=decode64(RADIO_LOADER.stub),profile=RADIO_LOADER.profile;
                assert(await sha256(loader)===RADIO_LOADER.stubSha,"Loader integrity check failed.");
                stub=new Stub(stream,{log:m=>progress(m)});
                await stub.enterFromRFoundry(univForBoard(loader,profile.led,profile),(a,b)=>progress("Preparing radio",a,b));
                await stub.configure(profile,profile.led);
                assert(stub.configured&&stub.v6?.board===profile.id,"Radio loader profile not confirmed.");
                const id=await stub.checkId("q128");
                assert(id.endsWith("4018")||id==="852018","Unexpected radio flash chip.");
                const prog=await stub.dump("progmem",0,0x100000,{progress:(a,b)=>progress("Reading installed firmware",a,b)});
                assert(prog.length===0x100000 && await knownFull(prog,info),"Installed Full profile not recognized. No firmware written. Ask the maintainer for the matching build.");
                const data=await stub.dump("q128",0,0x1000000,{progress:(a,b)=>progress("Backing up radio data",a,b)});
                assert(data.length===0x1000000,"Incomplete radio backup.");
                if(region)assert(safeBanks(data),"Unrecognized data in reserved repeater banks. Nothing written.");
                const backup=await BackupVerification.makeFirmwareBackup(prog,data,info,id);
                if(!await BackupVerification.requireSaved(backup,saveBackup,"DM32-before-alpha-"+new Date().toISOString().replace(/[:.]/g,"-")+".zip")){await stub.restartFirmware(START);stub=null;return null}
                const padded=new Uint8Array(Math.ceil(image.length/4096)*4096).fill(255);padded.set(image);
                let done=0;
                await stub.writeProgram(padded,START,{appStart:START,appEnd:END,onSector:(a,state)=>{
                    if(["same","written","kept"].includes(state))done+=4096;
                    progress("Writing and verifying firmware",Math.min(done,padded.length),padded.length);
                }});
                if((await stub.verify("progmem",padded,START)).length||
                    (await stub.verify("progmem",prog.slice(0,START),0)).length||
                    (await stub.verify("progmem",prog.slice(END),END)).length){
                    stub.touched=true;throw Error("Firmware or protected memory verification failed.");
                }
                firmwareWritten=true;
                await stub.restartFirmware(START);stub=null;await stream.close();stream=null;
                progress("Waiting for radio to restart");await sleep(2200);
                let last;
                for(let i=0;i<15;i++){
                    try{
                        stream=await SerialStream.open(port,115200);link=new Link(stream,{timeout:2500});info=await link.version();
                        assert(board(info)&&(!initialUID||await uid(link)===initialUID),"Radio changed during reconnect.");
                        assert(codecReady(info),"Voice codec not confirmed after restart. Stop and check the radio before programming any data.");
                        assert(features(info).has("P25_TRUNK")===(mode!=="repeater")&&
                            !!info.nearby_search===(mode!=="p25")&&!features(info).has("DIAG"),
                            "Unexpected alpha feature set after restart.");
                        if(mode!=="p25")current=await inventory(link);
                        last=null;break;
                    }catch(e){last=e;if(stream)await stream.close().catch(()=>{});stream=null;await sleep(700)}
                }
                if(last)throw Error("Firmware verified, but post-restart check failed. Restart and verify the radio before loading any data. "+last.message);
                if(doc){
                    const fresh=await readPlan(stream,doc,progress);
                    assert(writeRanges().every(([a,b])=>{
                        const old=plan.have.bytes,newBytes=fresh.have.bytes;
                        for(let i=a;i<b;i++)if((i<VFOS[0]||i>=VFOS[1])&&old[i]!==newBytes[i])return false;
                        return true;
                    }),"Programming changed since preflight. No channel changes written; use Add a P25 system separately.");
                    plan=fresh;
                }
            }else if(doc){
                if(!await BackupVerification.requireSaved(plan.have.bytes,saveBackup,"DM32-codeplug-before-append.bin"))return null;
            }
            if(region){
                assert(!initialUID||await uid(link)===initialUID,"Radio changed before database write.");
                current=await upload(link,region,progress);databaseWritten=true;
            }
            if(doc){
                assert(!initialUID||await uid(link)===initialUID,"Radio changed before channel write.");
                channelsStarted=true;
                const result=await plan.transport.write(plan.want,plan.have,{iddb:false,progress:(a,b)=>progress("Appending P25 channels",a,b)});
                await plan.transport.verify(plan.want,result.plan,{progress:(a,b)=>progress("Verifying channel programming",a,b)});
            }
            return {firmwareWritten,databaseWritten,channels:plan?.added||0,count:current?.count};
        }catch(e){
            if(stub){
                if(stub.mayBeIncomplete()||stub.touched)throw Error(e.message+" Firmware may be incomplete. Keep the radio powered and do not restart.");
                if(!stub.resetSent)try{await stub.restartFirmware(START)}catch{}
            }
            throw Error((firmwareWritten?"Firmware verified. ":"")+(databaseWritten?"Database verified. ":"")+
                (channelsStarted?"Channel write started; read the radio before retrying. ":"")+e.message);
        }finally{if(stream)await stream.close().catch(()=>{})}
    }
    return {run,inventory,upload,regionCheck,safeBanks,scanMatches,codecReady};
})();
