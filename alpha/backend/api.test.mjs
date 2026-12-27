import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,webcrypto} from 'node:crypto';
import {localD1} from './d1-local.mjs';
import {handle} from './api.mjs';
if(!globalThis.crypto)globalThis.crypto=webcrypto;

test('approval-only repeater contribution lifecycle',async()=>{
 const DB=localD1(),token='test-review-secret',invite='test-invite';
 const env={DB,REVIEW_TOKEN:token,RATE_SECRET:'test-rate-secret-123456789',REQUIRE_INVITE:'true',INTAKE_TOKEN:invite,ALLOWED_ORIGINS:'http://127.0.0.1:8788'};
 const entry={callsign:'TEST123',country:'US',region:'New York',locality:'Watertown',rx_hz:443100000,tx_hz:448100000,mode:'FM',lat:44,lon:-76,access:'100 Hz',notes:''};
 const base={invite,consent:true,source:'Synthetic test only',permission:'firsthand',email:'',details:'Test contribution'};
 const packet=(kind,extra={})=>({...base,requestId:randomUUID(),kind,...extra});
 const request=(path,body,auth=false,ip='192.0.2.1',origin='http://127.0.0.1:8788')=>handle(new Request('http://127.0.0.1:8788'+path,{method:body?'POST':'GET',headers:{origin,'CF-Connecting-IP':ip,...(body?{'content-type':'application/json'}:{}),...(auth?{authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})}),env);
 const json=async(path,body,auth=false,status=200,ip)=>{const r=await request(path,body,auth,ip);const data=await r.json();assert.equal(r.status,status,JSON.stringify(data));return data};
 try{
 await DB.prepare('INSERT INTO approved_listings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind('listing-1','v1',entry.callsign,entry.callsign,'WATERTOWN','NEW YORK',entry.country,entry.region,entry.locality,entry.rx_hz,entry.tx_hz,entry.mode,entry.lat,entry.lon,entry.access,entry.notes,'Test').run();
 assert.equal((await json('/api/repeaters/search?by=callsign&q=TES')).results[0].id,'listing-1');
 assert.equal((await json('/api/repeaters/search?by=region&q=New%20York')).results.length,1);
 assert.equal((await json('/api/repeaters/search?by=rx&q=443.1')).results.length,1);
 await json('/api/repeaters/search?q=T',undefined,false,400);
 await json('/api/submissions',packet('add',{invite:'bad',record:entry}),false,401);
 assert.equal((await request('/api/config',null,false,'192.0.2.1','https://bad.example')).status,403);
 const addition=packet('add',{record:{...entry,callsign:'TEST456'}});
 const added=await json('/api/submissions',addition,false,201);
 assert.equal((await json('/api/submissions',addition,false,201)).id,added.id);
 const fix=packet('fix',{issue:'incorrect',listingId:'listing-1',listingVersion:'v1',record:{...entry,access:'123 Hz'}});
 const fixed=await json('/api/submissions',fix,false,201);
 await json('/api/submissions',packet('fix',{...fix,requestId:randomUUID(),listingVersion:'old'}),false,409);
 const csv='callsign,notes\r\nTEST123,"hello, world"\r\n';
 const upload=await json('/api/submissions',packet('csv',{location:'Test region',file:{name:'test.csv',text:csv}}),false,201);
 await json('/api/submissions',packet('csv',{permission:'unknown',location:'Test',file:{name:'test.csv',text:csv}}),false,400);
 await json('/api/submissions',packet('csv',{location:'Test',file:{name:'test.csv',text:'a,b\nc'}}),false,400);
 const coverage=await json('/api/submissions',packet('coverage',{area:{area:'custom',modes:['FM'],points:[[44,-76],[45,-76],[45,-75]],snapshot:'2026-12-24'}}),false,201);
 await json('/api/review/tickets',undefined,false,401);
 assert.equal((await json('/api/review/tickets',undefined,true)).tickets.length,4);
 const get=id=>'/api/review/tickets/'+id;
 const f=await json(get(fixed.id),undefined,true);assert.deepEqual(f.payload.changes,{access:'123 Hz'});assert.equal(f.before.access,'100 Hz');
 const c=await json(get(coverage.id),undefined,true);assert.equal(c.payload.area.points.length,3);
 assert.equal((await request(get(upload.id)+'/csv')).status,401);
 assert.equal(await (await request(get(upload.id)+'/csv',undefined,true)).text(),csv);
 assert.equal((await json(get(fixed.id)+'/decision',{state:'accepted',note:'Ready for conversion'},true)).published,false);
 assert.equal((await json('/api/repeaters/search?q=TEST123')).results[0].access,'100 Hz');
 await json(get(fixed.id)+'/decision',{state:'rejected',note:'duplicate'},true,409);
 assert.equal((await json(get(coverage.id)+'/decision',{state:'changes_requested',note:'More detail please'},true)).state,'changes_requested');
 assert.equal((await json(get(fixed.id),undefined,true)).events.length,1);
 for(let i=0;i<4;i++)await json('/api/submissions',packet('coverage'),false,201);
 await json('/api/submissions',packet('coverage'),false,429);
 }finally{DB.close()}
});


test('international radius, exact listing and correction link are approved-only',async()=>{
 const DB=localD1(),env={DB,REVIEW_TOKEN:'test-review-secret',RATE_SECRET:'test-rate-secret-123456789',REQUIRE_INVITE:'false'};
 const request=async(path,body,status=200)=>{
    const r=await handle(new Request('http://localhost'+path,{method:body?'POST':'GET',headers:{'CF-Connecting-IP':'192.0.2.10',...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}),env);
    assert.equal(r.status,status);return r.json()
 };
 const add=async(id,lat,lon,mode,country='Japan')=>DB.prepare('INSERT INTO approved_listings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,'v1','TEST'+id,'TEST'+id,'TOKYO','TOKYO',country,'Tokyo','Tokyo',433000000,438000000,mode,lat,lon,'CC 1','Test','Synthetic').run();
 try{
  await add('a',35,139,'FM');await add('b',35.2,139,'DMR');await add('c',38,139,'FM');
  await add('d',0,179.9,'FM');await add('e',0,-179.9,'FM');
  await add('p',89.9,-170,'FM');await add('q',89.9,170,'FM');
  let r=await request('/api/repeaters/nearby?lat=35&lon=139&km=30');
  assert.deepEqual(r.results.map(x=>x.id),['a','b']);assert.equal(r.results[0].distance_km,0);assert.equal(r.total,2);
  assert.deepEqual((await request('/api/repeaters/nearby?lat=35&lon=139&km=30&mode=DMR')).results.map(x=>x.id),['b']);
  assert.equal((await request('/api/repeaters/nearby?lat=35&lon=139&km=30&q=JAPAN')).total,2);
  assert.equal((await request('/api/repeaters/nearby?lat=0&lon=179.99&km=30')).total,2);
  assert.equal((await request('/api/repeaters/nearby?lat=89.9&lon=180&km=30')).total,2);
  await request('/api/repeaters/nearby?lat=90&lon=23&km=3000',null,400);
  await request('/api/repeaters/nearby?lat=&lon=23&km=10',null,400);
  await request('/api/repeaters/listing?id=missing',null,404);
  const listing=await request('/api/repeaters/listing?id=a');
  assert.equal(listing.country,'Japan');assert.equal(listing.version,'v1');assert.equal(listing.source,undefined);
  const {id,version,...record}=listing;
  const result=await request('/api/submissions',{kind:'fix',requestId:randomUUID(),consent:true,source:'Synthetic',permission:'firsthand',issue:'incorrect',listingId:id,listingVersion:version,record:{...record,notes:'corrected'}},201);
  assert.ok(result.id);assert.equal((await request('/api/repeaters/listing?id=a')).notes,'Test');
  for(let i=0;i<55;i++)await add('page'+i,35.1,139,'FM');
  r=await request('/api/repeaters/nearby?lat=35&lon=139&km=30');assert.equal(r.results.length,50);assert.equal(r.next,50);
  const page2=await request('/api/repeaters/nearby?lat=35&lon=139&km=30&offset=50');assert.equal(page2.total,57);assert.equal(page2.results.length,7);assert.equal(page2.next,null);
 }finally{DB.close()}
});

test('two independent catalogs with OR-mode filters, unknown coordinates, and global correction review',async()=>{
 const DB=localD1(),env={DB,REVIEW_TOKEN:'test-review-secret',RATE_SECRET:'test-rate-secret-123456789',REQUIRE_INVITE:'false'};
 const request=async(path,body,status=200,auth=false)=>{
     const r=await handle(new Request('http://localhost'+path,{method:body?'POST':'GET',headers:{'CF-Connecting-IP':'192.0.2.20',...(auth?{authorization:'Bearer '+env.REVIEW_TOKEN}:{}),...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}),env);
     assert.equal(r.status,status);return r.json();
 };
 const add=(table,id,mode,lat,lon,rx=1296000000)=>DB.prepare('INSERT INTO '+table+' VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(id,'v1','TEST'+id,'TEST'+id,'CITY','REGION','US','Region','City',rx,null,mode,lat,lon,'','Synthetic','Test').run();
 try{
  await DB.prepare('INSERT INTO approved_listings VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').bind('dm','v1','DM32','DM32','CITY','REGION','US','Region','City',443000000,448000000,'FM',44,-76,'','','Test').run();
  await add('worldwide_listings','w1','DSTAR|FM',44,-76);await add('worldwide_listings','w2','M17',44.1,-76);await add('worldwide_listings','w3','ATV',null,null);
  const base='/api/repeaters/nearby?lat=44&lon=-76&km=50';
  assert.deepEqual((await request(base+'&catalog=all&modes=DSTAR,M17')).results.map(x=>x.id),['w1','w2']);
  assert.equal((await request(base+'&catalog=all&modes=FM,DSTAR')).total,1);
  assert.equal((await request(base+'&catalog=dm32&modes=FM,DMR')).total,1);
  await request(base+'&catalog=dm32&modes=DSTAR',null,400);
  assert.equal((await request('/api/repeaters/browse?catalog=all&modes=ATV')).results[0].id,'w3');
  assert.equal((await request('/api/repeaters/browse?catalog=all')).total,3);
  assert.equal((await request('/api/repeaters/search?catalog=all&by=rx&q=1296')).results.length,3);
  const row=await request('/api/repeaters/listing?catalog=all&id=w3');
  const {id,version,...record}=row;
  const result=await request('/api/submissions',{kind:'fix',catalog:'all',requestId:randomUUID(),consent:true,source:'Synthetic',permission:'firsthand',issue:'incorrect',listingId:id,listingVersion:version,record:{...record,notes:'corrected'}},201);
  await request('/api/review/tickets/'+result.id+'/decision',{state:'accepted',note:'Review test'},200,true);
  assert.equal((await request('/api/repeaters/listing?catalog=all&id=w3')).notes,'Synthetic');
  await request('/api/repeaters/listing?id=w3',null,404);
 }finally{DB.close()}
});
