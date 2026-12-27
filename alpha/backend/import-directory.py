#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Summit Radio Designs
"""Build a new LOCAL SQLite directory from a Pass8 master; never modifies a live DB."""
import argparse,csv,hashlib,sqlite3
from pathlib import Path
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('master',type=Path);p.add_argument('output',type=Path)
scope=p.add_mutually_exclusive_group(required=True);scope.add_argument('--private-preview',action='store_true');scope.add_argument('--public-cc0',action='store_true')
p.add_argument('--snapshot',default='2026-12-25')
a=p.parse_args()
if a.output.exists():p.error('Refusing to overwrite an existing database or SQL file.')
rows=list(csv.DictReader(a.master.open(encoding='utf-8-sig')))
if a.public_cc0 and any(r['rights']!='CC0' or not all(x.startswith(('ARD:','Open Repeater:')) for x in r['source_ids'].split('|')) for r in rows):
    p.error('Use the independent original CC0 master only; mixed rights are not approved.')
if a.private_preview and a.output.suffix.lower()=='.sql':p.error('Private research may only be seeded into local SQLite, never a deployment SQL file.')
modes={'1':'FM','2':'DMR','8':'P25','9':'NXDN','10':'YSF'}
def tone(code):
    n=int(code)
    if n==65535:return 'unknown'
    if n==0:return 'none'
    if n&0x8000:return f'DCS {n&0x1ff:03o}'+('I' if n&0x4000 else 'N')
    if 600<=n<=2600:return f'{n/10:g} Hz'
    return f'encoded {n} (verify)'
def convert(r):
    mode=modes[r['mode']];call=r['call'].upper();country={'United States':'US','Canada':'CA'}.get(r['country'],r['country'])
    region=r['state'] or 'Not recorded';city=r['city'] or 'Not recorded'
    access=['Unknown','Open','Restricted','Check listing'][int(r['access'])]
    if r['restricted']=='1':access+='; verify restrictions'
    if mode=='FM':access+=f"; TX tone {tone(r['tx_code'])}; RX tone {tone(r['rx_code'])}"
    elif mode=='DMR':
        if r['cc']!='31':access+='; CC '+r['cc']
        if r['slot']!='0':access+='; TS '+r['slot']
        if r['tg']!='0':access+='; TG '+r['tg']
    else: 
        if r['tx_code'] not in ('0','65535'):access+='; TX code '+r['tx_code']
        if r['rx_code'] not in ('0','65535'):access+='; RX code '+r['rx_code']
    access+='; BW '+('25' if r['bw']=='25' else '12.5')+' kHz'
    notes=r['notes'];legacy=r.get('legacy_full_notes','')
    if legacy and legacy not in notes:notes+='\nOriginal notes: '+legacy
    id='rp-'+hashlib.sha256((r['id']+'|'+r['mode']).encode()).hexdigest()[:32]
    version=hashlib.sha256(str(sorted(r.items())).encode()).hexdigest()[:16]
    source=('PRIVATE PREVIEW — ' if a.private_preview else 'CC0 — ')+r['source_ids']
    return (id,version,call,call,city.upper(),region.upper(),country,region,city,int(r['rx_hz']),int(r['tx_hz']),mode,int(r['lat_e4'])/10000,int(r['lon_e4'])/10000,access,notes[:5000],source)
values=[convert(r) for r in rows]
query='INSERT OR IGNORE INTO approved_listings VALUES('+','.join('?'*17)+')'
if a.output.suffix.lower()=='.sql':
    # SQLite quote() produces safe literal SQL, including apostrophes.
    with sqlite3.connect(':memory:') as db, a.output.open('x',encoding='utf-8') as f:
        for v in values:
            quoted=db.execute('SELECT '+','.join('quote(?)' for _ in v),v).fetchone()
            f.write('INSERT OR IGNORE INTO approved_listings VALUES('+','.join(quoted)+');\n')
else:
    with sqlite3.connect(a.output) as db:
        db.executescript(Path(__file__).with_name('schema.sql').read_text())
        db.executemany(query,values)
        print('Imported',db.execute('SELECT count(*) FROM approved_listings').fetchone()[0],'mode listings')
print('Input rows:',len(rows),'scope:', 'private loopback only' if a.private_preview else 'independent CC0')
