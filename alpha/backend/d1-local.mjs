// SPDX-License-Identifier: MIT
// Local/test adapter using Python stdlib SQLite; not part of Cloudflare runtime.
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
export function localD1(filename=":memory:"){
    const child=spawn(process.env.PYTHON||"python",[fileURLToPath(new URL("./sqlite_bridge.py",import.meta.url)),filename],{stdio:["pipe","pipe","inherit"],windowsHide:true});
    let id=0;const pending=new Map();
    createInterface({input:child.stdout}).on("line",line=>{
        const msg=JSON.parse(line),p=pending.get(msg.id);
        if(!p)return;
        pending.delete(msg.id);
        if(msg.error)p.reject(Error(msg.error));else p.resolve(msg.results);
    });
    child.on("exit",()=>{for(const p of pending.values())p.reject(Error("Local SQLite process exited."));pending.clear()});
    child.on("error",e=>{for(const p of pending.values())p.reject(e);pending.clear()});
    function send(statements){return new Promise((resolve,reject)=>{let seq=++id;pending.set(seq,{resolve,reject});child.stdin.write(JSON.stringify({id:seq,statements})+"\n")})}
    function prepare(sql,params=[]){
        const spec={sql,params};
        return {spec,bind:(...values)=>prepare(sql,values),all:async()=> (await send([spec]))[0],first:async()=> (await send([spec]))[0].results[0]??null,run:async()=> (await send([spec]))[0]};
    }
    return {prepare,batch:async statements=>send(statements.map(s=>s.spec)),close:()=>child.stdin.end()};
}
