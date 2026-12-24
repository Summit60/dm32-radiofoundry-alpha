// SPDX-License-Identifier: MIT
// Loopback-only preview server with persistent private SQLite queue.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {randomBytes,webcrypto} from "node:crypto";
import {localD1} from "./d1-local.mjs";
import {handle} from "./api.mjs";
import {seedPrivatePreview} from "./seed-private-preview.mjs";
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,"../web");
const port=8788,origin="http://127.0.0.1:"+port;
const tokenPath=path.join(here,".local-review-token");
if(!fs.existsSync(tokenPath))fs.writeFileSync(tokenPath,randomBytes(24).toString("hex"),{flag:"wx"});
const token=fs.readFileSync(tokenPath,"utf8").trim();
const DB=localD1(path.join(here,".local-queue.sqlite"));
const env={DB,REVIEW_TOKEN:token,RATE_SECRET:randomBytes(24).toString("hex"),REQUIRE_INVITE:"false",ALLOWED_ORIGINS:origin+",http://localhost:"+port};
const contentTypes={".html":"text/html; charset=utf-8",".js":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8",".png":"image/png",".csv":"text/csv; charset=utf-8",".bin":"application/octet-stream",".txt":"text/plain; charset=utf-8"};
const server=http.createServer(async(req,res)=>{
    try{
        if(!["127.0.0.1:"+port,"localhost:"+port].includes(req.headers.host)){res.writeHead(403);res.end();return}
        const u=new URL(req.url,origin);
        if(u.pathname.startsWith("/api/")){
            const headers=new Headers();
            for(const [k,v] of Object.entries(req.headers))if(v!==undefined)headers.set(k,Array.isArray(v)?v.join(","):v);
            headers.set("CF-Connecting-IP","loopback");
            const chunks=[];let total=0;
            for await(const c of req){total+=c.length;if(total>410*1024){res.writeHead(413,{"content-type":"application/json"});res.end('{"error":"Request too large."}');return}chunks.push(c)}
            const request=new Request(u,{method:req.method,headers,body:["GET","HEAD","OPTIONS"].includes(req.method)?undefined:Buffer.concat(chunks)});
            const response=await handle(request,env);
            res.writeHead(response.status,Object.fromEntries(response.headers));
            res.end(Buffer.from(await response.arrayBuffer()));return;
        }
        if(!["GET","HEAD"].includes(req.method)){res.writeHead(405);res.end();return}
        const file=path.resolve(root,"."+decodeURIComponent(u.pathname==="/"?"/index.html":u.pathname));
        if(!file.startsWith(root+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end("Not found");return}
        const type=contentTypes[path.extname(file)];if(!type){res.writeHead(404);res.end();return}
        res.writeHead(200,{"content-type":type,"cache-control":"no-store","x-content-type-options":"nosniff"});if(req.method==="HEAD")res.end();else fs.createReadStream(file).pipe(res);
    }catch(e){console.error(e.message);if(!res.headersSent)res.writeHead(500);res.end("Local preview failed.")}
});
try{
    const result=await seedPrivatePreview(DB);
    console.log("Private preview index:",result.count,"entries (loopback only)");
    server.listen(port,"127.0.0.1",()=>console.log("Installer "+origin+"/   Contribution "+origin+"/database.html   Review "+origin+"/review.html   Reviewer token file: "+tokenPath));
    server.on("error",e=>{console.error(e.message);DB.close();process.exitCode=1});
    process.on("SIGINT",()=>{server.close();DB.close()});
}catch(e){console.error(e);DB.close();process.exitCode=1}
