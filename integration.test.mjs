// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import {openFile} from "./site/static/js/editor/files.js";
import {extensions} from "./site/static/js/editor/extensions.js";
import {empty,encode,decode} from "./site/static/js/codeplug/model.js";
import "./site/static/js/editor/rnavpart.js";
test("open, confirm, append and encode Navigator file",async()=>{
 const text=JSON.stringify({format:"summit-rnav",version:1,records:[
  {fm:true,rx:146.94,tx:146.34,call:"TEST",tone:"100"},
  {dmr:true,rx:444.75,tx:449.75,cc:1,slots:2,talkgroups:93}
 ]});
 const f=await openFile("test.RNAV",new TextEncoder().encode(text));
 assert.equal(f.kind,"rnav");
 const model=empty();let confirm;
 const api={model,confirmDialog:(_,__,ok)=>{confirm=ok},change:(_,fn)=>fn(),say:()=>{}};
 assert(await extensions.openText(f,"test.RNAV",api));
 assert.equal(model.channels.length,0);
 confirm();
 assert.equal(model.channels.length,2);
 const roundtrip=decode(encode(model));
 assert.equal(roundtrip.channels[0].txTone,"100.0");
 assert.equal(roundtrip.channels[1].contact.id,93);
 assert.equal(roundtrip.channels[1].timeslot,2);
});
