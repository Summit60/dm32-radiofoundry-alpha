// SPDX-License-Identifier: MIT
"use strict";
const el=id=>document.getElementById(id),form=el("db-form");
const titles={add:"Add a repeater",fix:"Report or correct a listing",csv:"Upload a regional CSV",coverage:"Request coverage"};
const modes=["FM","DMR","YSF","P25","NXDN"];
const catalog=new URLSearchParams(location.hash.slice(1)).get("catalog")==="all"?"all":"dm32";
if(catalog==="all"){
    const select=el("mode");select.multiple=true;select.size=5;
    for(const m of ["DSTAR","M17","DV","TETRA","ATV","DATV","DATA","AX25","HAMNET","CW","LINEAR","TV","MOBILE","MULTIMODE","UNKNOWN","OTHER"]){const o=document.createElement("option");o.value=m;o.textContent=m;select.append(o)}
    el("multi-mode-hint").hidden=false;
}
const areaLabels={us:"United States",ca:"Canada",both:"United States and Canada",custom:"Custom drawn region"};
let kind=null,record=null,manual=false,context=null,apiReady=false,inviteRequired=false,busy=false,requestId=null,submitted=false;
function makeId(){return crypto.randomUUID()}
function show(id,yes){el(id).hidden=!yes}
function message(text){el("submit-status").textContent=text}
try{
    const raw=new URLSearchParams(location.hash.slice(1)).get("region"),parsed=raw?JSON.parse(raw):null;
    if(parsed&&areaLabels[parsed.area]&&Array.isArray(parsed.modes)&&parsed.modes.every(m=>modes.includes(m))&&Array.isArray(parsed.points)&&parsed.points.length<=200){
        context=parsed;show("region-context",true);
        el("region-description").textContent=areaLabels[context.area]+" · "+(context.modes.join(", ")||"All modes")+(context.area==="custom"?" · "+context.points.length+" boundary points":"")+(context.snapshot?" · Data "+context.snapshot:"");
    }
}catch{}
async function api(path,opts={}){
    const response=await fetch(path,{...opts,signal:AbortSignal.timeout(15000),headers:{...(opts.headers||{}),"Accept":"application/json"}});
    let data;try{data=await response.json()}catch{throw Error("The intake service is not available.")}
    if(!response.ok)throw Error(data.error||"Request failed.");
    return data;
}
async function connect(){
    if(location.protocol==="file:"){
        el("db-connection").replaceChildren(document.createTextNode("Local-file preview: live submission is not connected. "));
        const a=document.createElement("a");a.href="http://127.0.0.1:8788/database.html"+location.hash;a.textContent="Open local review-queue preview";a.target="_blank";a.rel="noopener";el("db-connection").append(a);
        return;
    }
    try{
        const config=await api("/api/config");
        inviteRequired=config.inviteRequired===true;apiReady=true;
        el("db-connection").textContent="Submissions are stored for Summit review.";
        show("invite-row",inviteRequired);
        el("search-button").disabled=false;
    }catch(e){el("db-connection").textContent="The review service is unavailable. You can save a draft locally and retry later."}
    el("send").disabled=!apiReady||submitted;
}
function clearRecord(){
    for(const id of ["callsign","region","locality","rx","tx","lat","lon","access","notes"])el(id).value="";
    for(const o of el("mode").options)o.selected=o.value==="FM";el("country").value=context?.area==="ca"?"CA":"US";
}
function sync(){
    show("db-intro",!kind);show("db-form",!!kind);if(!kind)return;
    el("form-title").textContent=titles[kind];
    show("search-panel",kind==="fix"&&!record&&!manual);
    show("selected-listing",kind==="fix"&&!!record);
    show("issue-panel",kind==="fix"&&(!!record||manual));
    show("manual-ref-row",kind==="fix"&&manual);
    show("record-fields",kind==="add"||(kind==="fix"&&!!record));
    show("csv-panel",kind==="csv");
    show("invite-row",inviteRequired);
    el("record-hint").textContent=kind==="fix"?"The current listing is prefilled. Change only the incorrect values.":"Enter the repeater output, input, mode and coordinates.";
    el("details-label").textContent=kind==="coverage"?"Which area, missing modes, or source should Summit review?":"Description / proposed change";
    el("send").disabled=busy||!apiReady||submitted;
    el("save-draft").disabled=busy;
    el("search-button").disabled=!apiReady;
}
function choose(nextKind){
    if(busy)return;
    kind=nextKind;record=null;manual=false;requestId=makeId();submitted=false;
    form.reset();el("include-region").checked=true;
    clearRecord();el("search-results").replaceChildren();el("search-status").textContent="";el("file-status").textContent="";message("");
    if(kind==="csv"&&context)el("upload-location").value=areaLabels[context.area];
    for(const button of document.querySelectorAll("[data-kind]"))button.setAttribute("aria-pressed",String(button.dataset.kind===kind));
    sync();
}
for(const button of document.querySelectorAll("[data-kind]"))button.onclick=()=>choose(button.dataset.kind);
function selectListing(r){
    record=r;manual=false;
    for(const key of ["callsign","country","region","locality","lat","lon","access","notes"])el(key).value=r[key]??"";
    for(const o of el("mode").options)o.selected=r.mode.split("|").includes(o.value);
    el("rx").value=r.rx_hz==null?"":r.rx_hz/1000000;el("tx").value=r.tx_hz==null?"":r.tx_hz/1000000;
    el("selected-title").textContent=r.callsign+" · "+r.mode;
    el("selected-details").textContent=r.locality+", "+r.region+" · "+(r.rx_hz==null?"Unknown":(r.rx_hz/1000000).toFixed(5))+" MHz · version "+r.version;
    sync();
}
el("manual-report").onclick=()=>{record=null;manual=true;sync()};
el("clear-listing").onclick=()=>{record=null;manual=false;clearRecord();sync()};
el("search-button").onclick=async()=>{
    const q=el("search-q").value.trim(),by=el("search-by").value,status=el("search-status");
    if(!q||(by!=="rx"&&q.length<3)){status.textContent="Enter a frequency or at least three characters.";return}
    el("search-button").disabled=true;status.textContent="Searching…";el("search-results").replaceChildren();
    try{
        const {results,more}=await api("/api/repeaters/search?"+new URLSearchParams({q,by,catalog}));
        status.textContent=results.length?(more?"Showing the first 20 matches. Narrow your search.":results.length+" matching listings."):"No matching listing. Use a manual report or request coverage.";
        for(const r of results){
            const button=document.createElement("button"),strong=document.createElement("strong"),small=document.createElement("small");
            button.type="button";button.className="result-card";strong.textContent=r.callsign+" · "+r.mode;
            small.textContent=(r.rx_hz==null?"Unknown":(r.rx_hz/1000000).toFixed(5))+" MHz · "+r.locality+", "+r.region+" · "+r.country;
            button.append(strong,small);button.onclick=()=>selectListing(r);el("search-results").append(button);
        }
    }catch(e){status.textContent=e.message+" You can still prepare a manual listing report."}
    finally{el("search-button").disabled=!apiReady}
};
el("search-q").onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();el("search-button").click()}};
el("csv-file").onchange=()=>{
    const file=el("csv-file").files[0];
    el("file-status").textContent=!file?"":file.size>131072?"File is too large. Split it into smaller CSVs.":file.name+" · "+(file.size/1024).toFixed(1)+" KiB";
};
const text=id=>el(id).value.trim();
function val(id,label,mul=1){const s=text(id),n=Number(s);if(!s||!Number.isFinite(n))throw Error("Enter "+label+".");return mul===1?n:Math.round(n*mul)}
function readRecord(){
    const callsign=text("callsign"),region=text("region"),locality=text("locality");
    if(catalog==="dm32"&&(!callsign||!region||!locality))throw Error("Enter callsign, state/province and locality.");
    const optional=(id,label,mul=1)=>catalog==="all"&&!text(id)?null:val(id,label,mul);
    const wanted=[...el("mode").selectedOptions].map(o=>o.value);
    const mode=record&&record.mode.split("|").length===wanted.length&&record.mode.split("|").every(m=>wanted.includes(m))?record.mode:wanted.join("|");
    if(!mode)throw Error("Select at least one mode.");
    return {callsign,region,locality,country:text("country"),mode,rx_hz:catalog==="all"&&kind==="fix"&&!text("rx")?null:val("rx","RX frequency",1e6),tx_hz:optional("tx","TX frequency",1e6),lat:optional("lat","latitude"),lon:optional("lon","longitude"),access:text("access"),notes:text("notes")};
}
async function collect(){
    if(!kind)throw Error("Select a submission type.");
    if(!el("consent").checked)throw Error("Confirm the review consent before sending or saving.");
    const body={kind,catalog,requestId,consent:true,email:text("email"),details:text("details"),source:text("source"),permission:text("permission"),website:text("website"),area:el("include-region").checked?context:null};
    if(!body.source||!body.permission)throw Error("Enter the source note and select source permission.");
    if(body.email&&!el("email").checkValidity())throw Error("Enter a valid reply email.");
    if(kind==="add"||(kind==="fix"&&record))body.record=readRecord();
    if(kind==="fix"){
        if(!record&&!manual)throw Error("Find a listing or select the manual report option.");
        body.issue=text("issue");
        if(record){body.listingId=record.id;body.listingVersion=record.version}
        else{body.reference=text("manual-reference");if(body.details.length<8)throw Error("Describe the listing and requested change.")}
    }
    if(kind==="coverage"&&!body.area&&body.details.length<8)throw Error("Describe the requested area or source.");
    if(kind==="csv"){
        if(!["firsthand","authorized","open"].includes(body.permission))throw Error("Use a coverage request if redistribution permission is unknown.");
        const file=el("csv-file").files[0];if(!file||!/\.csv$/i.test(file.name)||file.size>131072||!file.size)throw Error("Choose a CSV file of 128 KiB or less.");
        body.location=text("upload-location");if(!body.location)throw Error("Enter the regional coverage.");
        try{body.file={name:file.name,text:new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer())}}
        catch{throw Error("Save the file as UTF-8 CSV and try again.")}
    }
    return body;
}
form.onsubmit=async e=>{
    e.preventDefault();if(!apiReady||busy||submitted)return;
    busy=true;sync();message("Submitting for review…");
    try{
        const body=await collect();
        if(inviteRequired)body.invite=text("invite");
        const result=await api("/api/submissions",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
        submitted=true;message("Received for review. Reference: "+result.id+". Nothing has been published.");
    }catch(e){message(e.message)}finally{busy=false;sync()}
};
el("save-draft").onclick=async()=>{
    if(busy)return;busy=true;sync();
    try{
        const body=await collect();delete body.website;
        const url=URL.createObjectURL(new Blob([JSON.stringify(body,null,2)],{type:"application/json"})),a=document.createElement("a");
        a.href=url;a.download="summit-repeater-request-"+requestId+".json";a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
        message("Draft saved locally. It has not been submitted or published.");
    }catch(e){message(e.message)}finally{busy=false;sync()}
};
connect();
const initialParams=new URLSearchParams(location.hash.slice(1)),initialKind=initialParams.get("kind");
if(Object.hasOwn(titles,initialKind))choose(initialKind);else if(context)choose("coverage");else sync();
if(initialKind==="fix"&&initialParams.get("reference")){manual=true;el("manual-reference").value=initialParams.get("reference").slice(0,120);sync();el("details").focus();}


if(initialKind==="fix"&&initialParams.get("listingId")){
    const id=initialParams.get("listingId");
    api("/api/repeaters/listing?"+new URLSearchParams({id,catalog})).then(r=>{
        if(kind==="fix"&&!record&&!manual)selectListing(r);
    }).catch(()=>{if(kind==="fix"&&!record&&!manual){el("search-status").textContent="Listing unavailable. Search again or submit a manual report."}});
}
