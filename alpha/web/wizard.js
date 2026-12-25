// SPDX-License-Identifier: MIT
"use strict";
const form=document.querySelector("#wizard"),get=id=>document.getElementById(id);
const steps=[...form.querySelectorAll("fieldset")],next=get("next"),back=get("back");
const labels={p25:"P25",repeater:"Repeater Search",both:"P25 and Repeater Search"};
const action=()=>form.elements.action.value,mode=()=>form.elements.addons.value;
const channels=()=>form.elements.channels.value;
const area=()=>["keep","us","ca","both","custom"][get("area").selectedIndex];
const modes=()=>[...get("filters").querySelectorAll(".modes input:checked")].map(x=>x.value.toLowerCase());
const pack=createRepeaterPacker();
let position=0,selection=null,packTimer,planDoc=null,installing=false,completed=false,blocked=false,fileToken=0;
function route(){
    if(action()==="database")return ["action","repeaters","review"];
    if(action()==="channels")return ["action","p25","review"];
    return ["action","addons",...(mode()!=="p25"?["repeaters"]:[]),...(mode()!=="repeater"?["p25"]:[]),"review"];
}
function setError(message=""){get("wizard-error").textContent=message}
function show(){
    const names=route(),name=names[position];
    steps.forEach(s=>{s.hidden=s.dataset.step!==name;s.disabled=s.hidden});
    get("step-label").textContent="Step "+(position+1)+" of "+names.length;
    back.hidden=position===0;next.hidden=name==="review";
    setError();
    if(name==="repeaters"){
        get("area").options[0].disabled=action()==="database";
        if(action()==="database"&&area()==="keep")get("area").selectedIndex=3;
        syncArea(false);
    }
    if(name==="p25"){
        get("keep-channels").hidden=action()==="channels";
        if(action()==="channels")form.elements.channels.value="append";
        syncFile();
    }
    if(name==="review")summary();
}
function syncArea(reset){
    get("filters").hidden=area()==="keep";
    get("draw-controls").hidden=area()!=="custom";
    if(area()!=="keep"){
        regionBoundary.open();
        if(reset&&area()==="custom")regionBoundary.start();
        else if(reset)regionBoundary.reset();
    }else if(reset)regionBoundary.reset();
    refresh();
}
let listingRows=[],listingOffset=0,listingBrowse=false,listingTimer;
const listingPageSize=25;
function mapContributionContext(){
    const a=area(),points=regionBoundary.points;
    return (a==="keep"||(a==="custom"&&(!regionBoundary.finished||points.length>200)))?null:{area:a,modes:modes().map(m=>m.toUpperCase()),points:a==="custom"?points.map(p=>p.map(v=>Number(v.toFixed(4)))):[],snapshot:pack?.date||""};
}
function listingReportURL(r){
    const q=new URLSearchParams({kind:"fix",reference:`${r.callsign||"Unknown callsign"} / ${r.mode} / RX ${(r.rx/1e6).toFixed(6)} MHz / TX ${(r.tx/1e6).toFixed(6)} MHz / ${r.country.toUpperCase()} / ${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}`.slice(0,120)});
    const context=mapContributionContext();if(context)q.set("region",JSON.stringify(context));return "database.html#"+q;
}
function toneLabel(w){
    if(w===65535)return "Unknown";
    if(!w)return "None";
    if(w&0x8000)return `DCS ${(w&511).toString(8).padStart(3,"0")}${w&0x4000?"I":"N"}`;
    return `CTCSS ${(w/10).toFixed(1)} Hz`;
}
function showRepeaterDetails(row){
    const r=pack.details(row.i),dialog=get("repeater-detail-dialog"),fields=get("repeater-detail-fields"),val=n=>n==null?"Unknown":String(n),mhz=n=>(n/1e6).toFixed(6)+" MHz";
    get("repeater-detail-title").textContent=r.callsign||"Unknown callsign";
    get("repeater-detail-subtitle").textContent=r.mode+" · "+(r.country==="ca"?"Canada":"United States")+(pack.date?" · Database "+pack.date:"");
    fields.replaceChildren();const field=(k,v)=>{const dt=document.createElement("dt"),dd=document.createElement("dd");dt.textContent=k;dd.textContent=v;fields.append(dt,dd)};
    field("RX / output",mhz(r.rx));field("TX / input",mhz(r.tx));field("TX offset",(r.offset>=0?"+":"")+mhz(r.offset));field("Bandwidth",r.bandwidth+" kHz");field("Access",r.access);field("Latitude / longitude",`${r.lat.toFixed(4)}, ${r.lon.toFixed(4)}`);
    if(r.mode==="FM"){field("TX tone",toneLabel(r.txTone));field("RX tone",toneLabel(r.rxTone))}
    else if(r.mode==="DMR"){field("Color code",r.cc!==null&&r.cc<=15?String(r.cc):"Unknown");field("Timeslot",r.slot===1||r.slot===2?String(r.slot):"Unknown");field("Default talkgroup",r.tg?String(r.tg):r.groups.length?"Select from mappings":"Unknown")}
    else {
        const key=r.mode==="P25"?"NAC":r.mode==="NXDN"?"RAN":"DG-ID";
        const code=n=>n===65535?"Unknown":r.mode==="P25"?(n<=4095?"0x"+n.toString(16).toUpperCase().padStart(3,"0"):"Unknown"):r.mode==="NXDN"&&n>63||r.mode==="YSF"&&n>99?"Unknown":String(n);
        field("TX "+key,code(r.txTone));field("RX "+key,code(r.rxTone));
        if(r.mode!=="YSF")field("Talkgroup",val(r.tg));
        if(r.mode==="NXDN")field("NXDN rate",r.slot===1?"4800":r.slot===2?"9600":"Unknown");
    }
    get("repeater-detail-groups").hidden=!r.groups.length;const list=get("repeater-detail-group-list");list.replaceChildren();
    for(const g of r.groups){const p=document.createElement("p");p.textContent=g.raw??`TS ${g.slot} · TG ${g.talkgroup}${g.label?" · "+g.label:""}`;list.append(p)}
    get("repeater-detail-notes").textContent=r.notes||"No additional information stored.";
    get("repeater-detail-map").onclick=()=>{dialog.close();regionBoundary.focus(r)};
    get("repeater-detail-report").href=listingReportURL(r);dialog.showModal();
}
const listingDetailDialog=get("repeater-detail-dialog");
get("repeater-detail-close").onclick=()=>listingDetailDialog.close();
let detailPointerOutside=false;
function outsideDetail(e){const b=listingDetailDialog.getBoundingClientRect();return e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom}
listingDetailDialog.addEventListener("pointerdown",e=>{detailPointerOutside=e.target===listingDetailDialog&&outsideDetail(e)});
listingDetailDialog.addEventListener("click",e=>{if(detailPointerOutside&&e.target===listingDetailDialog&&outsideDetail(e))listingDetailDialog.close();detailPointerOutside=false});
function renderListings(){
    const results=get("listing-results"),status=get("listing-status"),q=get("listing-query").value.trim();
    results.replaceChildren();get("listing-pages").hidden=true;
    if(!pack||!listingRows.length){status.textContent="No listings in the current selection.";return}
    if(!q&&!listingBrowse){status.textContent="Enter a callsign or frequency, or browse the selected listings.";return}
    if(q.length===1&&!listingBrowse){status.textContent="Enter at least two characters to search.";return}
    const page=pack.lookup(listingRows,q,listingOffset,listingPageSize);
    if(!page.total){status.textContent="No matching repeaters in your selection. Try changing your area or modes.";return}
    status.textContent=`Showing ${listingOffset+1}–${listingOffset+page.results.length} of ${page.total.toLocaleString()} matching entries.`;
    for(const r of page.results){
        const b=document.createElement("button"),title=document.createElement("strong"),details=document.createElement("small");
        b.type="button";b.className="result-card listing-result";
        title.textContent=(r.callsign||"Unknown callsign")+" · "+r.mode;
        details.textContent=`RX ${(r.rx/1e6).toFixed(6)} MHz | TX ${(r.tx/1e6).toFixed(6)} MHz | ${r.country.toUpperCase()} · Show on map`;
        b.append(title,details);b.onclick=()=>regionBoundary.focus(r);
        const item=document.createElement("div"),view=document.createElement("button"),report=document.createElement("a");
        item.className="listing-result-row";view.type="button";view.className="secondary listing-action";view.textContent="See details";view.onclick=()=>showRepeaterDetails(r);
        report.className="cta secondary listing-action";report.href=listingReportURL(r);report.target="_blank";report.rel="noopener";report.textContent="Listing wrong?";
        item.append(b,view,report);results.append(item);
    }
    get("listing-pages").hidden=page.total<=listingPageSize;
    get("listing-prev").disabled=listingOffset===0;
    get("listing-next").disabled=listingOffset+page.results.length>=page.total;
}
function updateListingRows(rows){listingRows=rows;listingOffset=0;renderListings()}
get("listing-query").addEventListener("input",()=>{
    clearTimeout(listingTimer);listingBrowse=false;listingOffset=0;listingTimer=setTimeout(renderListings,120);
});
get("listing-query").addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();clearTimeout(listingTimer);listingOffset=0;renderListings()}});
get("listing-browse").onclick=()=>{clearTimeout(listingTimer);get("listing-query").value="";listingBrowse=true;listingOffset=0;renderListings()};
get("listing-prev").onclick=()=>{listingOffset=Math.max(0,listingOffset-listingPageSize);renderListings()};
get("listing-next").onclick=()=>{listingOffset+=listingPageSize;renderListings()};
function refresh(){
    clearTimeout(packTimer);selection=null;get("listing-search").hidden=area()==="keep";
    const count=get("repeater-count"),size=get("repeater-size"),space=get("repeater-space"),meter=get("repeater-capacity");
    count.textContent="";size.textContent="";space.textContent="";meter.value=0;get("repeater-modes").textContent="";get("repeater-error").textContent="";
    if(area()==="keep"){regionBoundary.showRepeaters([]);updateListingRows([]);return}
    if(!pack){updateListingRows([]);get("repeater-error").textContent="No approved dataset has been staged.";return}
    const region=area(),chosen=modes(),points=regionBoundary.points.map(p=>p.slice());
    if(!chosen.length){updateListingRows([]);count.textContent="0 entries";regionBoundary.showRepeaters([]);get("repeater-error").textContent="Choose at least one mode.";return}
    if(region==="custom"&&points.length<3){updateListingRows([]);count.textContent="Draw at least three points";regionBoundary.showRepeaters([]);return}
    // Count on every boundary or filter change. Pack only the finished boundary.
    const rows=pack.select(region,chosen,points);updateListingRows(rows);
    count.textContent=rows.length.toLocaleString()+" repeater entries";
    const byMode=Object.fromEntries(chosen.map(m=>[m,rows.filter(r=>r[m]).length]));
    get("repeater-modes").textContent=Object.entries(byMode).filter(([,n])=>n).map(([m,n])=>m.toUpperCase()+" "+n.toLocaleString()).join(" · ")+(pack.date?" · Data "+pack.date:"");
    regionBoundary.showRepeaters(rows);
    if(!rows.length){get("repeater-error").textContent="No repeaters in that selection.";return}
    if(region==="custom"&&!regionBoundary.finished){size.textContent="Finish boundary to check size";return}
    size.textContent="Calculating packed size…";
    packTimer=setTimeout(()=>{
        try{
            selection=pack(region,chosen,points);
            const bytes=selection.payload.length,cap=selection.capacity;
            size.textContent=(bytes/1024).toFixed(2)+" / "+(cap/1024).toFixed(2)+" KiB";
            meter.value=Math.min(1,bytes/cap);
            space.textContent=(100*bytes/cap).toFixed(1)+"% used · "+(Math.abs(cap-bytes)/1024).toFixed(2)+(bytes>cap?" KiB over capacity":" KiB free");
            if(bytes>cap)get("repeater-error").textContent="Reduce the area or modes to fit.";
        }catch(e){selection=null;size.textContent="";get("repeater-error").textContent=e.message}
    },100);
}
get("area").addEventListener("change",()=>syncArea(true));
get("start-draw").onclick=()=>{get("area").value="Custom region";syncArea(true)};
get("filters").addEventListener("change",refresh);
get("custom").addEventListener("boundarychange",refresh);
get("map-contribute").onclick=()=>{
    const a=area(),points=regionBoundary.points;
    const context=(a==="keep"||(a==="custom"&&(!regionBoundary.finished||points.length>200)))?null:{
        area:a,modes:modes().map(m=>m.toUpperCase()),points:a==="custom"?points.map(p=>p.map(v=>Number(v.toFixed(4)))):[],snapshot:pack?.date||""};
    get("map-contribute").href="database.html"+(context?"#region="+encodeURIComponent(JSON.stringify(context)):"");
};
function syncFile(){get("p25-file-area").hidden=channels()!=="append"}
for(const input of form.querySelectorAll("[name=channels]"))input.onchange=syncFile;
get("p25-file").onchange=async()=>{
    const token=++fileToken;planDoc=null;const file=get("p25-file").files[0];get("p25-status").textContent="";
    if(!file)return;
    try{
        if(file.size>1e6)throw Error("Plan file exceeds 1 MB.");
        const doc=JSON.parse(await file.text());
        const cp=CPModules["codeplug/model.js"],p25=CPModules["codeplug/summit_p25.js"];
        const plan=p25.planP25(cp.empty(),doc);
        if(token!==fileToken)return;
        planDoc=doc;get("p25-status").textContent=plan.channels.length+" receive-only channels · "+doc.sites.length+" site(s) · "+doc.zone;
    }catch(e){if(token===fileToken)get("p25-status").textContent="Invalid plan: "+e.message}
};
function selectedRegion(){return route().includes("repeaters")&&area()!=="keep"?selection:null}
function selectedDoc(){return route().includes("p25")&&channels()==="append"?planDoc:null}
function summary(){
    const rows=[];
    if(action()==="firmware"){
        rows.push("RadioFoundry Full + "+labels[mode()]);
        rows.push("Full radio backup and saved-file verification required");
        rows.push("Firmware: "+(typeof FIRMWARE_CATALOG!=="undefined"?FIRMWARE_CATALOG.revision.slice(0,8):"not staged"));
    }else rows.push(action()==="database"?"Repeater database update only — no firmware changes":"P25 channels only — no firmware changes");
    const region=selectedRegion(),doc=selectedDoc();
    if(region)rows.push(get("area").value+": "+region.count.toLocaleString()+" entries · "+(region.payload.length/1024).toFixed(2)+" KiB packed", "Modes: "+modes().map(x=>x.toUpperCase()).join(", "));
    else rows.push("Existing repeater database retained");
    if(doc)rows.push("Append "+doc.talkgroups.length+" RX-only talkgroups in "+doc.zone+"; retain existing channels");
    else rows.push("Existing channels retained");
    get("summary").replaceChildren(...rows.map(t=>{const li=document.createElement("li");li.textContent=t;return li}));
    get("run").textContent=action()==="firmware"?"Connect radio & install":action()==="database"?"Connect radio & update database":"Connect radio & append channels";
    get("install-status").textContent="";get("install-progress").hidden=true;
    completed=false;get("ready").disabled=false;get("ready").checked=false;get("run").disabled=true;
    get("backup-policy").hidden=action()!=="firmware";
    get("recovery-warning").hidden=true;
}
form.onsubmit=e=>{
    e.preventDefault();const name=route()[position];
    if(name==="review"||installing)return;
    if(name==="repeaters"&&area()!=="keep"&&(!selection?.payload||selection.payload.length>selection.capacity)){
        setError("Choose a nonempty region that fits the database, then wait for the size check.");return;
    }
    if(name==="p25"&&channels()==="append"&&!planDoc){setError("Upload a valid P25 plan first.");return}
    position++;show();get("setup").scrollIntoView({block:"start"});
};
back.onclick=()=>{if(!installing&&!blocked&&position>0){position--;show();get("setup").scrollIntoView({block:"start"})}};
function displayPage(){
    const active=location.hash==="#setup"||installing||blocked;
    get("landing").hidden=active;
    get("setup").hidden=!active;
    if(active&&route()[position]==="repeaters"&&area()!=="keep")regionBoundary.open();
    if(active) get("setup").scrollIntoView({block:"start"});
}
window.addEventListener("hashchange",displayPage);
get("exit-setup").onclick=e=>{if(installing||blocked)e.preventDefault()};

function progress(message,done,total){
    get("install-status").textContent=message;
    if(total!==undefined){const p=get("install-progress");p.hidden=false;p.max=Math.max(1,total);p.value=Math.min(done,p.max)}
}
function ask(title,message,backup=null,name=""){
    return new Promise(resolve=>{
        const panel=get("confirm-panel"),yes=get("confirm-yes"),no=get("confirm-no");
        const save=get("save-backup"),download=get("download-backup"),fileInput=get("verify-backup"),status=get("backup-status");
        const row=get("verify-file-row");let active=true,checking=false,verifiedFile=null;
        panel.hidden=false;get("confirm-title").textContent=title;get("confirm-text").textContent=message;
        get("backup-actions").hidden=!backup;row.hidden=true;fileInput.value="";status.textContent="";
        get("backup-size").textContent=backup?name+" · "+(backup.byteLength/1048576).toFixed(2)+" MiB":"";
        yes.disabled=!!backup;save.disabled=download.disabled=false;
        const verifyReady=backup?BackupVerification.prepare(backup):null;
        async function validate(file){
            if(!active)return;
            verifiedFile=null;yes.disabled=true;status.textContent="Verifying saved backup…";
            try{
                const verify=await verifyReady;
                const valid=await verify(file);
                if(!active)return;
                verifiedFile=valid?file:null;yes.disabled=!valid;
                status.textContent=valid?"Backup verified. You may continue.":"The selected file does not match this radio backup. Save it again and select the exact file.";
            }catch(e){if(active)status.textContent="Verification failed: "+e.message}
        }
        function manualDownload(){
            if(!active||!backup||checking)return;
            verifiedFile=null;yes.disabled=true;row.hidden=false;fileInput.value="";
            const a=document.createElement("a"),url=URL.createObjectURL(new Blob([backup]));
            a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
            status.textContent="After the download finishes, select that saved file. Flashing remains locked until the file is verified.";
        }
        download.onclick=manualDownload;
        save.onclick=async()=>{
            if(!active||!backup||checking)return;
            if(typeof window.showSaveFilePicker!=="function"){manualDownload();return}
            checking=true;verifiedFile=null;yes.disabled=true;save.disabled=download.disabled=true;
            try{
                const handle=await window.showSaveFilePicker({suggestedName:name});
                const writer=await handle.createWritable();
                try{await writer.write(new Blob([backup]));await writer.close()}catch(e){await writer.abort().catch(()=>{});throw e}
                await validate(await handle.getFile());
            }catch(e){if(active)status.textContent=e.name==="AbortError"?"Save cancelled. Firmware remains locked.":"Could not save directly. Use Download instead, then select the saved file to verify."}
            finally{checking=false;if(active)save.disabled=download.disabled=false}
        };
        fileInput.onchange=async()=>{
            if(!active||!backup||checking)return;
            checking=true;save.disabled=download.disabled=true;
            try{await validate(fileInput.files[0])}finally{checking=false;if(active)save.disabled=download.disabled=false}
        };
        const end=value=>{
            if(!active || (value&&backup&&!verifiedFile))return;
            active=false;panel.hidden=true;yes.onclick=no.onclick=save.onclick=download.onclick=fileInput.onchange=null;resolve(value&&backup?verifiedFile:value);
        };
        yes.onclick=()=>end(true);no.onclick=()=>end(false);
        panel.scrollIntoView({block:"nearest"});
    });
}
get("ready").onchange=()=>{get("run").disabled=installing||completed||blocked||!get("ready").checked};
async function runInstall(){
    if(installing||completed||blocked||!get("ready").checked)return;
    if(!isSecureContext||!navigator.serial){progress("Open this installer in desktop Chrome or Edge (Web Serial required).");return}
    installing=true;get("run").disabled=true;get("ready").disabled=true;back.disabled=true;setError();
    try{
        progress("Choose your radio programming cable");
        const port=await navigator.serial.requestPort();
        const result=await AlphaRadio.run(port,{action:action(),mode:mode(),region:selectedRegion(),doc:selectedDoc(),progress,
            authorize:({info,current,plan,action:op,mode:choice,region})=>ask("Confirm radio and changes",
                "Detected "+info.board+" · "+(info.git||"unknown revision")+"\n"+
                "Voice codec: "+(info.codec||"not reported")+"\n"+
                (op==="firmware"?"Install RadioFoundry Full + "+labels[choice]+". A full backup and hardware compatibility check will follow.\n":"Firmware will not be changed.\n")+
                (region?"Replace Nearby database: "+(current?current.count.toLocaleString()+" existing entries → ":"")+region.count.toLocaleString()+" entries, "+(region.payload.length/1024).toFixed(2)+" / "+((current?.capacity||region.capacity)/1024).toFixed(2)+" KiB.\n":"Keep existing repeater database.\n")+
                (plan?"Append "+plan.added+" receive-only channels to "+plan.before+" existing channels in new zone "+plan.zone+".":"Keep all existing channels.")),
            saveBackup:(bytes,name)=>ask("Required backup","The installer has read your radio. Save the backup and verify the saved file. No firmware or channel writes are permitted before verification. Nothing is uploaded.",bytes,name)});
        if(result){completed=true;progress(["Verified!",result.firmwareWritten?"Firmware installed.":"",result.databaseWritten?result.count.toLocaleString()+" repeater entries loaded.":"",result.channels?result.channels+" P25 channels appended.":"","Restart the radio and check operation."].filter(Boolean).join(" "),1,1)}
        else progress("Cancelled before changes.");
    }catch(e){
        progress("Stopped: "+e.message);
        if(e.message.includes("Firmware may be incomplete")){blocked=true;get("recovery-warning").hidden=false}
    }
    finally{installing=false;get("run").disabled=completed||blocked||!get("ready").checked;get("ready").disabled=blocked||completed;back.disabled=blocked}
}
// Keep the actual Web Serial request in a direct click handler: user activation is required.
const supportDialog=get("support-dialog"),supportCoffee=get("support-coffee");
let supportSeen=false;
try{
    const url=new URL(supportDialog.dataset.supportUrl);
    if(url.protocol==="https:"){
        supportCoffee.href=url.href;supportCoffee.hidden=false;
        const active=supportDialog.dataset.supportActive==="true";
        supportCoffee.textContent=active?"Buy me a coffee":"Visit my support page";
        get("support-pending").hidden=active;
        if(!active)get("support-pending").textContent="Contributions will open once payout setup is complete.";
    }
}catch{}
get("run").onclick=()=>{
    if(installing||completed||blocked||!get("ready").checked)return;
    if(action()==="firmware"&&!supportSeen&&typeof supportDialog.showModal==="function"){
        supportDialog.showModal();return;
    }
    runInstall();
};
get("support-close").onclick=()=>supportDialog.close();
get("support-continue").onclick=()=>{
    supportSeen=true;supportDialog.close();runInstall();
};
window.addEventListener("beforeunload",e=>{if(installing||blocked){e.preventDefault();e.returnValue=""}});
show();
displayPage();
