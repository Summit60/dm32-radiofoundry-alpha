// SPDX-License-Identifier: MIT
"use strict";
const el=id=>document.getElementById(id);
const mi=1.609344;
let active=null,next=null,busy=false;
async function get(path,params){
    const res=await fetch(path+"?"+new URLSearchParams(params),{headers:{Accept:"application/json"},signal:AbortSignal.timeout(20000)});
    let result;try{result=await res.json()}catch{throw Error("Directory service unavailable. Please try again later.")}
    if(!res.ok)throw Error(result.error||"Search failed.");return result;
}
function element(tag,text,cls){const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n}
function center(lat,lon,label){el("lat").value=Number(lat).toFixed(5);el("lon").value=Number(lon).toFixed(5);el("geo-status").textContent=label}
el("gps").onclick=()=>{
    if(!navigator.geolocation){el("geo-status").textContent="Geolocation is unavailable. Enter coordinates instead.";return}
    el("gps").disabled=true;el("geo-status").textContent="Locating…";
    navigator.geolocation.getCurrentPosition(p=>{center(p.coords.latitude,p.coords.longitude,"Location set.");el("gps").disabled=false},()=>{el("geo-status").textContent="Location unavailable or permission declined. Enter coordinates instead.";el("gps").disabled=false},{timeout:12000,maximumAge:60000});
};
el("place-search").onclick=async()=>{
    const q=el("place").value.trim();el("centers").replaceChildren();
    if(q.length<3){el("centers").append(element("p","Enter at least three characters."));return}
    el("place-search").disabled=true;
    try{
        const {results}=await get("/api/repeaters/search",{by:el("place-type").value,q});
        const coords=results.filter(r=>Number.isFinite(r.lat)&&Number.isFinite(r.lon));
        if(!coords.length)el("centers").append(element("p","No known coordinates found. Enter latitude and longitude."));
        for(const r of coords){const b=element("button",[r.callsign,r.locality,r.region,r.country].filter(Boolean).join(" · "));b.type="button";b.onclick=()=>{center(r.lat,r.lon,"Approximate center: "+r.locality+" · "+r.callsign);el("centers").replaceChildren()};el("centers").append(b)}
    }catch(e){el("centers").append(element("p",e.message))}
    finally{el("place-search").disabled=false}
};
function display(r){
    const item=element("article","","dir-result"),distance=(r.distance_km/(active.unit==="mi"?mi:1)).toFixed(1)+" "+active.unit;
    item.append(element("h3",r.callsign+" · "+r.mode),element("p",[r.locality,r.region,r.country].filter(Boolean).join(", ")+" · "+distance),
        element("p","RX "+(r.rx_hz/1e6).toFixed(5)+" MHz  ·  TX "+(r.tx_hz/1e6).toFixed(5)+" MHz","dir-meta"),
        element("p",r.access||"Access settings not recorded"));
    if(r.notes)item.append(element("p",r.notes));
    const a=element("a","Report / update this repeater");a.href="database.html#"+new URLSearchParams({kind:"fix",listingId:r.id});item.append(a);return item;
}
async function search(offset){
    if(busy||!active)return;
    busy=true;el("search").disabled=true;el("more").disabled=true;el("status").textContent="Searching…";
    try{
        const {results,total,next:cursor}=await get("/api/repeaters/nearby",{...active.params,offset});
        if(offset===0)el("results").replaceChildren();
        for(const r of results)el("results").append(display(r));
        next=cursor;el("more").hidden=next===null;
        el("status").textContent=total?total.toLocaleString()+" matching mode listings · "+el("results").children.length+" shown, nearest first.":"No approved listings within this radius. Try expanding the radius or requesting coverage.";
    }catch(e){el("status").textContent=e.message}
    finally{busy=false;el("search").disabled=false;el("more").disabled=false}
}
el("nearby").onsubmit=e=>{
    e.preventDefault();if(busy)return;
    const unit=el("unit").value,km=Number(el("radius").value)*(unit==="mi"?mi:1);
    if(km<0.1||km>2000){el("status").textContent="Choose a radius from 0.1 to 2,000 km (about 1,243 miles).";return}
    active={unit,params:{lat:el("lat").value,lon:el("lon").value,km,mode:el("mode").value,q:el("query").value}};
    next=null;el("more").hidden=true;el("results").replaceChildren();search(0);
};
el("more").onclick=()=>{if(next!==null)search(next)};
