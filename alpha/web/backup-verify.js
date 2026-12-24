// SPDX-License-Identifier: MIT
// Compare a local saved backup to the exact data read from the radio.
"use strict";
const BackupVerification=(()=>{
    async function prepare(bytes){
        const expected={size:bytes.byteLength,sha:await rfModules.bytes.sha256(bytes)};
        return async function verify(file){
            if(!file || file.size!==expected.size)return false;
            return await rfModules.bytes.sha256(new Uint8Array(await file.arrayBuffer()))===expected.sha;
        };
    }
    // Use the upstream RadioFoundry C7000 backup schema so its Restore
    // reader can verify the same parts. Data flash is retained for recovery
    // and is not automatically written back by the normal Restore flow.
    async function makeFirmwareBackup(prog,data,info,jedec){
        if(prog.length!==0x100000 || data.length!==0x1000000)
            throw Error("Incomplete firmware or data memory backup.");
        const parts=[
            {file:"program-memory.bin",what:"c7000-progmem",addr:"0x03000000",data:prog},
            {file:"data-memory.bin",what:"c7000-data",addr:"0x00000000",data}
        ];
        const listed=await Promise.all(parts.map(async p=>({file:p.file,what:p.what,addr:p.addr,
            size:p.data.length,sha256:await rfModules.bytes.sha256(p.data),complete:true})));
        const meta={format:"rfoundry-backup/1",created:new Date().toISOString(),
            tool:{site:typeof FIRMWARE_CATALOG!=="undefined"?FIRMWARE_CATALOG.revision:"",url:"https://summitradiodesigns.com/"},
            radio:{board:"dm32",name:"Baofeng DM-32UV",model:"DM-32UV",chip:null,jedec},
            firmware_now:{kind:"rfoundry",git:info.git,codec:info.codec,features:info.features},
            contents:listed.map(p=>p.what).join("+"),parts:listed};
        const readme="Summit Radio Designs DM-32UV complete backup. Keep private: contains calibration, codeplug and the original firmware. The RadioFoundry Restore utility accepts the program-memory backup format; full data-memory recovery is separate. Confirm recovery on a bench radio before use.\n";
        return rfModules.zip.zip([{name:"backup.json",data:JSON.stringify(meta,null,2)},
            {name:"README.txt",data:readme},...parts.map(p=>({name:p.file,data:p.data}))]);
    }
    async function requireSaved(bytes, save, name){
        if(typeof save!=="function")throw Error("A verified local backup is required.");
        const file=await save(bytes,name);
        if(file===null||file===false||file===undefined)return false;
        const verify=await prepare(bytes);
        if(!await verify(file))throw Error("No matching saved backup. Firmware and channel writes are blocked.");
        return true;
    }
    return {prepare,makeFirmwareBackup,requireSaved};
})();
