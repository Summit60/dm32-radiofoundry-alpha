// SPDX-License-Identifier: MIT
"use strict";
const g=id=>document.getElementById(id);
let token="",current=null,next=null,busy=false;
async function call(path,opts={}){
    const response=await fetch(path,{...opts,signal:AbortSignal.timeout(15000),headers:{Authorization:"Bearer "+token,...(opts.headers||{})}});
    if(!response.ok){let msg;try{msg=(await response.json()).error}catch{}throw Error(msg||"Review request failed.")}
    return response;
}
async function json(path,opts){return (await call(path,opts)).json()}
function lock(){token="";current=null;next=null;g("review-token").value="";g("queue").hidden=true;g("login-panel").hidden=false;g("tickets").replaceChildren();g("ticket-detail").hidden=true;g("empty-ticket").hidden=false;g("payload").textContent="";g("ticket-fields").replaceChildren();g("diff-table").replaceChildren()}
g("sign-out").onclick=lock;
function download(data,name,type){
    const url=URL.createObjectURL(new Blob([data],{type})),a=document.createElement("a");
    a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
}
async function list(append=false){
    g("queue-status").textContent="Loading queue…";
    const q=new URLSearchParams({state:g("state-filter").value});if(append&&next)q.set("before",next);
    const data=await json("/api/review/tickets?"+q);
    if(!append)g("tickets").replaceChildren();
    for(const t of data.tickets){
        const b=document.createElement("button"),s=document.createElement("small");
        b.type="button";b.className="ticket-row";b.textContent=t.title;
        s.textContent=t.kind+" · "+t.created.slice(0,10)+" · "+t.state.replaceAll("_"," ");b.append(s);
        b.onclick=()=>openTicket(t.id);g("tickets").append(b);
    }
    next=data.next;g("more").hidden=!next;g("queue-status").textContent=data.tickets.length?"":"No submissions in this status.";
}
async function login(){
    token=g("review-token").value.trim();
    if(!token){g("login-status").textContent="Enter your reviewer token.";return}
    g("sign-in").disabled=true;g("login-status").textContent="Connecting…";
    try{await list();g("review-token").value="";g("login-panel").hidden=true;g("queue").hidden=false;g("login-status").textContent=""}
    catch(e){lock();g("login-status").textContent=e.message}
    finally{g("sign-in").disabled=false}
}
g("sign-in").onclick=login;
g("review-token").onkeydown=e=>{if(e.key==="Enter")login()};
g("state-filter").onchange=()=>list().catch(e=>g("queue-status").textContent=e.message);
g("refresh").onclick=()=>list().catch(e=>g("queue-status").textContent=e.message);
g("more").onclick=()=>list(true).catch(e=>g("queue-status").textContent=e.message);
function field(label,value){const dt=document.createElement("dt"),dd=document.createElement("dd");dt.textContent=label;dd.textContent=value||"—";g("ticket-fields").append(dt,dd)}
function diffTable(t){
    const changes=t.payload.changes||{},keys=Object.keys(changes);
    g("diff").hidden=!t.before;
    g("diff-table").replaceChildren();
    if(!t.before)return;
    if(!keys.length){g("diff-table").textContent="A report was submitted without field replacements.";return}
    const table=document.createElement("table"),head=document.createElement("tr");
    for(const label of ["Field","Before","Proposed"]){const th=document.createElement("th");th.textContent=label;head.append(th)}
    table.append(head);
    for(const key of keys){const row=document.createElement("tr");for(const val of [key,t.before[key],changes[key]]){const td=document.createElement("td");td.textContent=val??"—";row.append(td)}table.append(row)}
    g("diff-table").append(table);
}
async function openTicket(id){
    try{
        const t=await json("/api/review/tickets/"+id);current=t;
        g("empty-ticket").hidden=true;g("ticket-detail").hidden=false;
        g("ticket-title").textContent=t.title;g("ticket-meta").textContent=t.id+" · "+t.state.replaceAll("_"," ")+" · "+t.created;
        g("ticket-fields").replaceChildren();field("Reply email",t.email);field("Source",t.source);field("Permission",t.permission);field("Current listing version",t.listing_version);
        diffTable(t);g("payload").textContent=JSON.stringify(t.payload,null,2);
        g("attachment").hidden=!t.attachment;if(t.attachment)g("attachment-meta").textContent=t.attachment.filename+" · "+(t.attachment.bytes/1024).toFixed(2)+" KiB · SHA-256 "+t.attachment.sha256;
        g("decisions").hidden=t.state!=="pending";g("review-note").value="";g("review-status").textContent="";
        g("review-history").replaceChildren();for(const ev of t.events){const p=document.createElement("p");p.textContent=ev.created+" · "+ev.state.replaceAll("_"," ")+": "+ev.note;g("review-history").append(p)}
    }catch(e){g("queue-status").textContent=e.message}
}
g("download-csv").onclick=async()=>{
    if(!current?.attachment)return;
    try{const r=await call("/api/review/tickets/"+current.id+"/csv");download(await r.arrayBuffer(),current.attachment.filename,"text/csv")}
    catch(e){g("review-status").textContent=e.message}
};
g("download-json").onclick=()=>{if(current)download(JSON.stringify(current,null,2),"summit-ticket-"+current.id+".json","application/json")};
for(const btn of document.querySelectorAll("[data-decision]"))btn.onclick=async()=>{
    if(!current||busy)return;busy=true;const id=current.id,state=btn.dataset.decision,note=g("review-note").value.trim();
    if(state!=="accepted"&&!note){g("review-status").textContent="Enter a review note.";busy=false;return}
    for(const b of document.querySelectorAll("[data-decision]"))b.disabled=true;
    try{await json("/api/review/tickets/"+id+"/decision",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({state,note})});await openTicket(id);g("review-status").textContent="Decision recorded. Nothing was published.";await list()}
    catch(e){g("review-status").textContent=e.message}
    finally{busy=false;for(const b of document.querySelectorAll("[data-decision]"))b.disabled=false}
};
