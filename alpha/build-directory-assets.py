#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Summit Radio Designs
"""Create browser assets from a local Pass8 master and existing verified regional packs."""
import argparse,base64,csv,json,struct,zlib
from pathlib import Path
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('master',type=Path);p.add_argument('packs',type=Path);p.add_argument('output',type=Path)
scope=p.add_mutually_exclusive_group(required=True);scope.add_argument('--private-preview',action='store_true');scope.add_argument('--public-cc0',action='store_true')
a=p.parse_args()
if a.output.exists():p.error('Output already exists. Use a separate staging directory.')
rows=list(csv.DictReader(a.master.open(encoding='utf-8-sig')))
if a.public_cc0 and any(r['rights']!='CC0' or not all(x.startswith(('ARD:','Open Repeater:')) for x in r['source_ids'].split('|')) for r in rows):
    p.error('Independent CC0 master required.')
ints='rx_hz tx_hz lat_e4 lon_e4 mode tx_code rx_code cc slot tg bw access restricted'.split()
for r in rows:
    for k in ints:r[k]=int(r[k])
rows.sort(key=lambda r:(r['lat_e4']//5000,r['lon_e4']//5000,r['lat_e4'],r['lon_e4'],r['call'],r['rx_hz'],r['mode']))
n=len(rows)
if n>65535:p.error('Source index too large.')
def u24(n):return (n&0xffffff).to_bytes(3,'little')
def b64(x):return base64.b64encode(x).decode()
def hz(n):return u24((n-(400000000 if n>=400000000 else 136000000))//5)
us={'United States','Puerto Rico','Guam','United States Virgin Islands','Northern Mariana Islands','American Samoa'}
def country(r):
    if r['country']=='Canada':return 'C'
    if r['country'] in us or r.get('legacy_uscan_region')=='yes':return 'U'
    return 'X'
pool=bytearray();index={};data=bytearray();access=bytearray((n+3)//4)
def intern(s):
    if not s:return 0
    if s not in index:index[s]=n*27+len(pool);pool.extend(s.encode('ascii')+b'\0')
    return index[s]
for i,r in enumerate(rows):
    rx,tx=r['rx_hz'],r['tx_hz']
    flags=r['mode']|4*r['restricted']|16*(r['bw']==25)|32*(rx>=400000000)|64*(tx>=400000000)|128*(i==0)
    data+=u24(r['lat_e4'])+u24(r['lon_e4'])+hz(rx)+hz(tx)+u24(r['tg'])+struct.pack('<HHBB',r['tx_code'],r['rx_code'],flags,r['cc']|r['slot']<<5)+u24(intern(r['call']))+u24(intern(r['notes']))
    access[i//4]|=r['access']<<((i%4)*2)
body=data+pool+b'NRD120261225'
source=b'SRDB'+struct.pack('<HHII',3,n,len(body),zlib.crc32(body))+body
def pack(name):
    f=a.packs/name
    if not f.exists():return ''
    b=f.read_bytes()
    if b[:4]!=b'NDA2' or len(b)>516096 or struct.unpack_from('<H',b,6)[0]>19114:p.error('Invalid pack '+name)
    return b64(b)
full=pack('DM32-CC0-only.nda2') if a.public_cc0 else ''
pre={} if a.public_cc0 else {k:pack(v) for k,v in {'us':'DM32-USA-Operational.nda2','ca':'DM32-Canada-Operational.nda2','both':'DM32-US-Canada-Operational.nda2'}.items()}
with a.output.open('x',encoding='utf-8') as f:
    f.write('// Generated local data; '+('independent CC0 snapshot' if a.public_cc0 else 'PRIVATE RESEARCH - DO NOT PUBLISH')+'\n')
    for k,v in {'SOURCE64':b64(source),'ACCESS64':b64(access),'COMPACT64':full,'COUNTRY':''.join(map(country,rows)),'VOCAB':['STATUS?','DATE?','TONE?','ACCESS?','OFFSET?','IRLP','WIRES','AS ','EL ','BM','@1:','@2:'],'PREPACKED':pre}.items():f.write('const '+k+' = '+json.dumps(v)+';\n')
print(n,'source mode records;',sum(country(r)!='X' for r in rows),'US/Canada selection')
