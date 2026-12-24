// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import { empty } from "./site/static/js/codeplug/model.js";
import { planRnav, appendRnav } from "./site/static/js/codeplug/rnav.js";
const doc = JSON.stringify({format:"summit-rnav",version:1,records:[
  {fm:true,call:"TEST",rx:146.94,tx:146.34,tone:"100",decode:""},
  {dmr:true},{fm:true,rx:146.94,tx:146.34}
]});
test("append preserves existing records and rejects duplicates", () => {
  const m=empty(), p=planRnav(m,doc);
  assert.equal(p.channels.length,1);
  assert.equal(p.skipped,2);
  appendRnav(m,p);
  assert.equal(m.channels[0].txHz,146340000);
  assert.equal(m.zones[0].channels[0],m.channels[0]);
  assert.equal(planRnav(m,doc).channels.length,0);
});
test("reject unknown format",()=>assert.throws(()=>planRnav(empty(),'{}')));
test("DMR requires explicit settings and preserves contact through encoding",async()=>{
 const {encode,decode}=await import("./site/static/js/codeplug/model.js");
 const m=empty(), text=JSON.stringify({format:"summit-rnav",version:1,records:[
  {dmr:true,rx:444.75,tx:449.75,cc:"1",slots:"2",talkgroups:"93"},
  {dmr:true,rx:444.8,tx:449.8,cc:"1"}
 ]});
 const p=planRnav(m,text);assert.equal(p.channels.length,1);assert.equal(p.skipped,1);
 appendRnav(m,p);const back=decode(encode(m));
 assert.equal(back.channels[0].mode,"dmr");assert.equal(back.channels[0].contact.id,93);
 assert.equal(back.channels[0].timeslot,2);
});
