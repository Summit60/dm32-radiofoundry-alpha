// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The RadioFoundry Authors
// LZ4 blocks (the open LZ4 block format): the decoder for the sectors the C7000 stub sends compressed, a port of
// lz4_block() in stub/stubtool.py, and a small greedy encoder (stubtool's lz4_encode) for the simulated radio and the
// fast codeplug protocol. Both take an optional dictionary: bytes as if just before the block, which matches may reach
// into (a patch block, docs/spec/cps-fast.md 3.7).

class Lz4Error extends Error {}

// Decode one block to exactly `size` bytes
function decodeBlock(src, size, dict = null) {
	const dn = dict ? dict.length : 0;
	const out = new Uint8Array(dn + size);
	if (dn) out.set(dict);
	size += dn;
	let i = 0, o = dn;
	const n = src.length;
	const ext = (v) => {
		for (;;) {
			if (i >= n) throw new Lz4Error("truncated LZ4 block");
			const b = src[i++];
			v += b;
			if (b !== 255) return v;
		}
	};
	while (i < n) {
		const tok = src[i++];
		let lit = tok >> 4;
		if (lit === 15) lit = ext(lit);
		if (i + lit > n || o + lit > size) throw new Lz4Error("corrupt LZ4 block");
		out.set(src.subarray(i, i + lit), o);
		i += lit;
		o += lit;
		if (i >= n) break;
		if (i + 2 > n) throw new Lz4Error("truncated LZ4 block");
		const off = src[i] | (src[i + 1] << 8);
		i += 2;
		let ml = tok & 15;
		if (ml === 15) ml = ext(ml);
		ml += 4;
		if (off === 0 || off > o || o + ml > size) throw new Lz4Error("corrupt LZ4 block");
		for (let k = 0; k < ml; k++, o++) out[o] = out[o - off];
	}
	if (o !== size) throw new Lz4Error(`LZ4 block decodes to ${o - dn} bytes, wanted ${size - dn}`);
	return dn ? out.subarray(dn) : out;
}

// Encode src. With a dictionary each 4-byte key keeps its last few places and the longest match wins; without, the
// last place only (as the radio's encoder)
function encodeBlock(src, dict = null) {
	const dn = dict ? dict.length : 0;
	let buf = src;
	if (dn) {
		buf = new Uint8Array(dn + src.length);
		buf.set(dict);
		buf.set(src, dn);
	}
	const ways = 8;
	const out = [];
	const seen = new Map();
	let ip = 0, anchor = 0;
	const n = src.length;
	const ext = (v) => {
		while (v >= 255) {
			out.push(255);
			v -= 255;
		}
		out.push(v);
	};
	const keyAt = (a) => (buf[a] | (buf[a + 1] << 8) | (buf[a + 2] << 16) | (buf[a + 3] << 24)) >>> 0;
	const remember = (key, at) => {
		const l = seen.get(key);
		if (!l) seen.set(key, [at]);
		else {
			l.push(at);
			if (l.length > ways) l.shift();
		}
	};
	const literals = (from, to) => { for (let k = from; k < to; k++) out.push(src[k]); };
	for (let a = 0; a + 3 < dn; a++) remember(keyAt(a), a);
	while (n >= 13 && ip <= n - 12) {
		const at = dn + ip, key = keyAt(at);
		let best = 0, bref = 0;
		const l = seen.get(key) || [];
		for (let j = l.length - 1; j >= 0; j--) {
			const ref = l[j];
			if (at - ref >= 65536) continue;
			let ml = 4;
			while (ip + ml < n - 5 && buf[ref + ml] === buf[at + ml]) ml++;
			if (ml > best) {
				best = ml;
				bref = ref;
			}
		}
		remember(key, at);
		if (best) {
			const lit = ip - anchor;
			out.push((Math.min(lit, 15) << 4) | Math.min(best - 4, 15));
			if (lit >= 15) ext(lit - 15);
			literals(anchor, ip);
			out.push((at - bref) & 0xFF, (at - bref) >> 8);
			if (best - 4 >= 15) ext(best - 19);
			for (let k = 1; k < best; k++) if (ip + k <= n - 12) remember(keyAt(at + k), at + k);
			ip += best;
			anchor = ip;
			continue;
		}
		ip++;
	}
	const lit = n - anchor;
	out.push(Math.min(lit, 15) << 4);
	if (lit >= 15) ext(lit - 15);
	literals(anchor, n);
	return Uint8Array.from(out);
}

// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Summit Radio Designs
const MODES={fm:1,dmr:2,p25:8,nxdn:9,ysf:10}, CAPACITY=516096;
const bv=b=>new DataView(b.buffer,b.byteOffset,b.byteLength);
const u24=(b,o)=>b[o]+b[o+1]*256+b[o+2]*65536;
const s24=(b,o)=>(u24(b,o)<<8)>>8;
const put24=(b,o,n)=>{b[o]=n;b[o+1]=n>>>8;b[o+2]=n>>>16;};
const b64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const cat=parts=>{const a=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let o=0;for(const p of parts){a.set(p,o);o+=p.length;}return a;};
const bytes=(width,values)=>{const a=new Uint8Array(values.length*width),v=bv(a);values.forEach((n,i)=>width===4?v.setUint32(i*width,n,true):width===2?v.setUint16(i*width,n,true):put24(a,i*width,n));return a;};
function crc32(a){let c=0xffffffff;for(const b of a){c=(c>>>8)^crcLookup[(c^b)&255];}return(c^0xffffffff)>>>0;}
const crcLookup=Uint32Array.from({length:256},(_,i)=>{for(let j=0;j<8;j++)i=(i>>>1)^((i&1)?0xedb88320:0);return i;});
const textDecoder=new TextDecoder('ascii'), textEncoder=new TextEncoder();
function makeSubset(source,indices,access){
 const p=source.subarray(16),records=new Uint8Array(indices.length*27),parts=[],cache=new Map();let end=records.length;
 function copy(offset){if(!offset)return 0;if(cache.has(offset))return cache.get(offset);const stop=p.indexOf(0,offset);if(stop<offset)throw Error('Invalid source text');const part=p.slice(offset,stop+1),next=end;parts.push(part);end+=part.length;cache.set(offset,next);return next;}
 const outAccess=new Uint8Array(Math.ceil(indices.length/4));let notes=0,groups=0;const counts=Object.fromEntries(Object.keys(MODES).map(k=>[k,0]));
 indices.forEach((i,j)=>{const r=p.slice(i*27,i*27+27);if(r.length!==27)throw Error('Invalid record');r[19]=(r[19]&127)|(j===0?128:0);const name=u24(r,21),note=u24(r,24);put24(r,21,copy(name));put24(r,24,copy(note));records.set(r,j*27);outAccess[j>>2]|=((access[i>>2]>>((i&3)*2))&3)<<((j&3)*2);counts[Object.keys(MODES).find(k=>MODES[k]===(r[19]&11))]++;if(note){notes++;if(p[note]===64){const stop=p.indexOf(124,note);if(stop>note)groups+=1+p.subarray(note,stop).filter(x=>x===59).length;}}});
 const trailer=source.slice(-12); // NRD1 + date
 const body=cat([records,...parts,trailer]);const header=cat([textEncoder.encode('SRDB'),bytes(2,[3,indices.length]),bytes(4,[body.length,crc32(body)])]);return {file:cat([header,body]),access:outAccess,count:indices.length,notes,groups,counts,bytes:body.length};
}
function encodeCompact(source,access,vocab,blockSize=8192){
 const p=source.subarray(16),v=bv(source),n=v.getUint16(6,true),rows=Array.from({length:n},(_,i)=>p.subarray(i*27,i*27+27)), tail=p.subarray(n*27);
 const rx=r=>((r[19]&32)?400000000:136000000)+5*u24(r,6),tx=r=>((r[19]&64)?400000000:136000000)+5*u24(r,9);
 const freqs=[...new Set(rows.map(r=>u24(r,6)))].sort((a,b)=>a-b),freqMap=new Map(freqs.map((x,i)=>[x,i])),tones=[...new Set(rows.flatMap(r=>[bv(r).getUint16(15,true),bv(r).getUint16(17,true)]))].sort((a,b)=>a-b),toneMap=new Map(tones.map((x,i)=>[x,i]));
 if(tones.length>255)throw Error('Tone dictionary overflow');const hist=new Map();for(const r of rows){const off=tx(r)-rx(r);hist.set(off,(hist.get(off)||0)+1);}
 const offsets=[...hist].sort((a,b)=>b[1]-a[1]).slice(0,31).map(x=>x[0]),offMap=new Map(offsets.map((x,i)=>[x,i])),desc=[],coords=[],recs=new Uint8Array(n*12),rv=bv(recs),te=[],ge=[];
 const bits=x=>x?Math.floor(Math.log2(x))+1:0;
 for(let first=0;first<n;first+=512){const part=rows.slice(first,first+512),lat=part.map(r=>s24(r,0)),lon=part.map(r=>s24(r,3)),la=Math.min(...lat),lo=Math.min(...lon),lb=bits(Math.max(...lat)-la),ob=bits(Math.max(...lon)-lo),width=Math.ceil((lb+ob+5)/8);desc.push(cat([bytes(3,[la,lo]),Uint8Array.of(lb,ob),bytes(3,[coords.length]),Uint8Array.of(width)]));
 part.forEach((r,j)=>{const i=first+j,token=offMap.get(tx(r)-rx(r))??31;let z=BigInt(lat[j]-la)|(BigInt(lon[j]-lo)<<BigInt(lb))|(BigInt(token)<<BigInt(lb+ob));for(let k=0;k<width;k++){coords.push(Number(z&255n));z>>=8n;}if(token===31)te.push(cat([bytes(2,[i]),r.slice(9,12)]));if(u24(r,12))ge.push(cat([bytes(2,[i]),r.slice(12,15)]));rv.setUint16(i*12,freqMap.get(u24(r,6)),true);recs[i*12+2]=toneMap.get(bv(r).getUint16(15,true));recs[i*12+3]=toneMap.get(bv(r).getUint16(17,true));recs.set(r.subarray(19,27),i*12+4);});}
 const descriptions=cat(desc),structure=cat([bytes(3,freqs),bytes(4,offsets),bytes(2,tones),descriptions,Uint8Array.from(coords),access,recs,...te,...ge]);
 const pattern=new RegExp([...vocab].sort((a,b)=>b.length-a.length).map(x=>x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|'),'g'),code=new Map(vocab.map((x,i)=>[x,String.fromCharCode(...(i<127?[128+i]:i<382?[255,i-127]:i<637?[255,255,i-382]:[255,255,255,i-637]))]));
 const sb=[],tb=[],lens=[];for(let i=0;i<structure.length;i+=blockSize)sb.push(encodeBlock(structure.subarray(i,i+blockSize)));
 for(let i=0;i<tail.length;i+=blockSize){const b=tail.subarray(i,i+blockSize),str=String.fromCharCode(...b).replace(pattern,m=>code.get(m)),token=Uint8Array.from(str,c=>c.charCodeAt(0));lens.push(token.length);tb.push(encodeBlock(token));}
 const offsetsTable=blocks=>{let n=0;return bytes(4,[0,...blocks.map(x=>n+=x.length)]);};
 const dictionary=cat(vocab.map(x=>cat([Uint8Array.of(x.length),textEncoder.encode(x)])));
 return cat([textEncoder.encode('NDA2'),bytes(2,[1,n]),bytes(4,[p.length,crc32(p),freqs.length,offsets.length,te.length,ge.length,recs.length,tail.length,tones.length,512,descriptions.length,coords.length,access.length,blockSize,sb.length,tb.length,vocab.length]),offsetsTable(sb),offsetsTable(tb),bytes(2,lens),dictionary,...sb,...tb]);
}
// Compatibility option: preserve every core record and numeric DMR mapping.
// Optional labels and notes are allocated from the remaining legacy capacity.
function legacyReduced(source,capacity=CAPACITY){
 const payload=source.subarray(16),n=bv(source).getUint16(6,true),records=payload.slice(0,n*27),names=[],notes=[],maps=[],fullMaps=[],text=[],ref=new Map();
 const read=o=>o?String.fromCharCode(...payload.subarray(o,payload.indexOf(0,o))):'';
 let used=records.length+12;
 const add=s=>{if(!s)return;if(!ref.has(s))used+=s.length+1;ref.set(s,(ref.get(s)||0)+1);};
 const drop=s=>{if(!s)return;const k=ref.get(s);if(k===1){ref.delete(s);used-=s.length+1;}else ref.set(s,k-1);};
 for(let i=0;i<n;i++){const r=records.subarray(i*27,i*27+27),name=read(u24(r,21)),note=read(u24(r,24)),m=note.startsWith('@')&&note.includes('|')?note.slice(0,note.indexOf('|')+1):'',body=m?note.slice(m.length):note,min=m?'@'+m.slice(1,-1).split(';').map(x=>x.split('=')[0]).join(';')+'|':'';names.push(name);fullMaps.push(m);maps.push(min);notes.push(body);text.push(min);add(name);add(min);}
 if(used>capacity)throw Error('All records and numeric talkgroup mappings cannot fit legacy firmware.');
 const baseline=used,change=(i,s,limit)=>{const old=text[i];if(s===old)return true;drop(old);add(s);if(used>limit){drop(s);add(old);return false;}text[i]=s;return true;};
 // Reserve half of remaining room for operational notes, and keep complete map labels whenever they fit.
 const labelLimit=baseline+Math.floor((capacity-baseline)/2);
 const labelOrder=Array.from({length:n},(_,i)=>i).filter(i=>fullMaps[i]!==maps[i]).sort((a,b)=>fullMaps[a].length-fullMaps[b].length);
 for(const i of labelOrder)if(change(i,fullMaps[i],labelLimit))maps[i]=fullMaps[i];
 const operational=/\b(?:must|disable|enable|permission|private|restricted|DTMF|PTT|ARS|link|disconnect|tone|TG|talkgroup|slot|NAC|RAN|DG.ID|timeout|only|echo|autopatch)\b/i;
 const order=Array.from({length:n},(_,i)=>i).filter(i=>notes[i]).sort((a,b)=>Number(operational.test(notes[b]))-Number(operational.test(notes[a]))||notes[a].length-notes[b].length);
 let fullNotes=0;for(const i of order)if(change(i,maps[i]+notes[i],capacity))fullNotes++;
 // Any residual room can restore further complete group labels.
 for(const i of labelOrder)if(maps[i]!==fullMaps[i]){const suffix=text[i].slice(maps[i].length);if(change(i,fullMaps[i]+suffix,capacity))maps[i]=fullMaps[i];}
 const pool=new Map(),parts=[];let end=records.length;const intern=s=>{if(!s)return 0;if(pool.has(s))return pool.get(s);const o=end,b=cat([textEncoder.encode(s),Uint8Array.of(0)]);pool.set(s,o);parts.push(b);end+=b.length;return o;};
 for(let i=0;i<n;i++){put24(records,i*27+21,intern(names[i]));put24(records,i*27+24,intern(text[i]));}
 const body=cat([records,...parts,source.slice(-12)]);if(body.length>capacity||body.length!==used)throw Error('Legacy allocation mismatch');
 return {file:cat([textEncoder.encode('SRDB'),bytes(2,[3,n]),bytes(4,[body.length,crc32(body)]),body]),count:n,bytes:body.length,fullNotes,totalNotes:order.length,fullLabels:maps.filter((m,i)=>m&&m===fullMaps[i]).length,totalMaps:maps.filter(Boolean).length};
}

function createRepeaterPacker() {
    if (typeof SOURCE64 === 'undefined') return null;
const SOURCE=b64(SOURCE64),ACCESS=b64(ACCESS64),FULL_COMPACT=b64(COMPACT64);
const DATA=Array.from({length:bv(SOURCE).getUint16(6,true)},(_,i)=>{const r=SOURCE.subarray(16+i*27,16+(i+1)*27),kind=Object.keys(MODES).find(k=>MODES[k]===(r[19]&11));return {i,lat:s24(r,0)/10000,lon:s24(r,3)/10000,country:COUNTRY[i]==='C'?'ca':COUNTRY[i]==='U'?'us':COUNTRY[i]==='X'?'other':'us',[kind]:true};});

    function contains(row, points) {
        let inside = false;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
            const [aLat, aLon] = points[i], [bLat, bLon] = points[j];
            if ((aLat > row.lat) !== (bLat > row.lat) &&
                row.lon < (bLon - aLon) * (row.lat - aLat) / (bLat - aLat) + aLon) {
                inside = !inside;
            }
        }
        return inside;
    }
    const select = (area, modes, points) => DATA.filter(row => modes.some(mode => row[mode]) &&
            ((area === 'both' && (row.country === 'us' || row.country === 'ca')) || row.country === area || (area === 'custom' && contains(row, points))));
    function prepare(area, modes, points) {
        const rows = select(area, modes, points);
        if (!rows.length) return { count: 0, capacity: CAPACITY };
        if(rows.length>19114)throw Error("The radio supports up to 19,114 mode records. Select a smaller area or fewer modes.");
        const subset = makeSubset(SOURCE, rows.map(row => row.i), ACCESS);
        const candidates=typeof PREPACKED!=="undefined"&&PREPACKED[area]?[b64(PREPACKED[area])]:[];
        if(rows.length===DATA.length&&FULL_COMPACT.length)candidates.push(FULL_COMPACT);
        const valid=candidates.find(b=>b.length>=76&&bv(b).getUint16(6,true)===rows.length&&bv(b).getUint32(12,true)===bv(subset.file).getUint32(12,true));
        const payload = valid || encodeCompact(subset.file, subset.access, VOCAB);
        return { count: rows.length, capacity: CAPACITY, payload, counts: subset.counts, rows };
    }
    // Search the already-loaded snapshot. Decode compact text lazily on first use.
    let lookupIndex;
    function lookup(rows,query="",offset=0,limit=25){
        if(!lookupIndex){
            const payload=SOURCE.subarray(16);
            const readText=pos=>{const end=pos?payload.indexOf(0,pos):-1;return end>=pos?textDecoder.decode(payload.subarray(pos,end)):""};
            lookupIndex=DATA.map(row=>{
                const r=payload.subarray(row.i*27,(row.i+1)*27);
                const rx=((r[19]&32)?400000000:136000000)+5*u24(r,6),tx=((r[19]&64)?400000000:136000000)+5*u24(r,9);
                return {i:row.i,callsign:readText(u24(r,21)),mode:Object.keys(MODES).find(k=>row[k]).toUpperCase(),rx,tx,lat:row.lat,lon:row.lon,country:row.country};
            });
        }
        const q=String(query).trim().toUpperCase();
        const frequency=/^\d{3}(?:\.\d{0,6})?$/.test(q);
        const matches=[];
        for(const row of rows){
            const item=lookupIndex[row.i];
            if(!item)continue;
            if(!q||(frequency?[(item.rx/1e6).toFixed(6),(item.tx/1e6).toFixed(6)].some(s=>s.startsWith(q)):item.callsign.toUpperCase().includes(q)))matches.push(item);
        }
        const pageSize=Math.max(1,Math.min(50,Number(limit)||25)),start=Math.max(0,Math.floor(Number(offset)||0));
        return {total:matches.length,results:matches.slice(start,start+pageSize)};
    }
    // Decode the complete fields stored in the existing 27-byte radio record.
    function details(i){
        const row=DATA[i];if(!row)throw Error("Repeater entry not found.");
        const p=SOURCE.subarray(16),r=p.subarray(i*27,(i+1)*27),v=bv(r);
        const readText=o=>{const end=o?p.indexOf(0,o):-1;return end>=o?textDecoder.decode(p.subarray(o,end)):""};
        const mode=Object.keys(MODES).find(k=>row[k]).toUpperCase(),txTone=v.getUint16(15,true),rxTone=v.getUint16(17,true),cc=r[20]&31,slot=(r[20]>>5)&3,tg=u24(r,12);
        const rx=((r[19]&32)?400000000:136000000)+5*u24(r,6),tx=((r[19]&64)?400000000:136000000)+5*u24(r,9);
        const flag=(ACCESS[i>>2]>>((i&3)*2))&3,restricted=!!(r[19]&4);
        const access=flag===2?"Restricted":flag===1?(restricted?"Open; verify access":"Open"):flag===0?(restricted?"Unknown; verify access":"Unknown"):restricted?"Restricted":"Check listing";
        let notes=readText(u24(r,24)),groups=[];
        if(mode==="DMR"&&notes.startsWith("@")&&notes.includes("|")){
            const separator=notes.indexOf("|");groups=notes.slice(1,separator).split(";").filter(Boolean).map(g=>{
                const m=g.match(/^([12]):(\d+)(?:=(.*))?$/);return m?{slot:Number(m[1]),talkgroup:Number(m[2]),label:m[3]||""}:{raw:g};
            });notes=notes.slice(separator+1);
        }
        return {i,callsign:readText(u24(r,21)),mode,rx,tx,offset:tx-rx,lat:row.lat,lon:row.lon,country:row.country,bandwidth:r[19]&16?25:12.5,access,txTone,rxTone,cc:cc===31?null:cc,slot,tg:tg||null,groups,notes};
    }
    prepare.details=details;
    prepare.lookup=lookup;
    prepare.select = select;
    const stamp = textDecoder.decode(SOURCE.slice(-12));
    prepare.date = /^NRD1[0-9]{8}$/.test(stamp) ? stamp.slice(4,8)+'-'+stamp.slice(8,10)+'-'+stamp.slice(10,12) : null;
    return prepare;
}

