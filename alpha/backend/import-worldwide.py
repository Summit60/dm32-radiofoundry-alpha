#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Import the separate all-band directory. Private data stays in SQLite only."""
import argparse,csv,hashlib,sqlite3
from pathlib import Path
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('input',type=Path,nargs='+');p.add_argument('output',type=Path)
scope=p.add_mutually_exclusive_group(required=True);scope.add_argument('--private-preview',action='store_true');scope.add_argument('--public-approved',action='store_true')
a=p.parse_args()
if a.output.suffix=='.sql' and (a.private_preview or a.output.exists()):p.error('Private SQL export or overwrite prohibited.')
if a.output.suffix!='.sql' and a.output.exists() and a.public_approved:p.error('Public import requires a fresh SQLite file; never mix with private research.')
valid={'FM','DMR','YSF','P25','NXDN','DSTAR','M17','DV','TETRA','ATV','DATV','DATA','AX25','HAMNET','CW','LINEAR','TV','MOBILE','MULTIMODE','UNKNOWN','OTHER'}
aliases={'NFM':'FM','FUSION':'YSF','AX.25':'AX25','RÉPÉTEUR MOBILE':'MOBILE','MULTIMODES':'MULTIMODE'}
def value(s):return float(s) if s else None
def mhz(s):
    if not s:return None
    n=round(float(s)*1e6)
    return n if 1000<=n<=300000000000 else None
def convert(r):
    raw=r['modes'].split('|');modes=list(dict.fromkeys(aliases.get(x,x) if aliases.get(x,x) in valid else 'OTHER' for x in raw))
    source=r.get('sources') or r['source'];ids=r.get('source_ids') or r['source']+':'+r['source_id']
    rights=r['rights'];austria=r['source']=='ÖVSV Austria 2026' and rights=='CC-BY-4.0'
    cc0=rights=='CC0' and all(x.startswith(('ARD:','Open Repeater:')) for x in ids.split('|'))
    if a.public_approved and not (cc0 or austria):p.error('Non-cleared record in public input: '+source)
    freq=mhz(r['output_mhz']);tx=mhz(r['input_mhz'])
    call=r['callsign'].upper();country={'United States':'US','Canada':'CA'}.get(r['country'],r['country'])
    access='; '.join(x for x in [r['access'],('TX tone/code '+r['tone_tx']) if r['tone_tx'] else '',('RX tone/code '+r['tone_rx']) if r['tone_rx'] else '',('Network '+r['network']) if r['network'] else ''] if x)
    notes='; '.join(x for x in [('Status: '+r['status']) if r['status'] else '',('Band: '+r['band']) if r['band'] else '',('Source mode: '+r['raw_mode']) if r['raw_mode'] else '',('Review: '+r['review_flags']) if r['review_flags'] else '',('Updated: '+r['last_updated']) if r['last_updated'] else '',('Source: '+source),('Unverified source output: '+r['output_mhz']+' MHz') if freq is None and r['output_mhz'] else '',('Unverified source input: '+r['input_mhz']+' MHz') if tx is None and r['input_mhz'] else '',('ÖVSV Austria, CC BY 4.0; https://srv04.oevsv.at/funkbetrieb/ukw-referat/maps/ ; https://creativecommons.org/licenses/by/4.0/ ; normalized/reformatted by Summit') if austria else ''] if x)
    id='world-'+hashlib.sha256(((r.get('directory_id') or ids)+'|'+r['output_mhz']+'|'+r['input_mhz']+'|'+r['modes']).encode()).hexdigest()[:32]
    version=hashlib.sha256(str(sorted(r.items())).encode()).hexdigest()[:16]
    return (id,version,call,call,r['city'].upper(),r['state'].upper(),country,r['state'],r['city'],freq,tx,'|'.join(modes),value(r['latitude']),value(r['longitude']),access[:300],notes[:5000],('PRIVATE PREVIEW — ' if a.private_preview else rights+' — ')+ids)
values=[convert(r) for f in a.input for r in csv.DictReader(f.open(encoding='utf-8-sig'))]
sql='INSERT OR IGNORE INTO worldwide_listings VALUES('+','.join('?'*17)+')'
if a.output.suffix=='.sql':
    with sqlite3.connect(':memory:') as db,a.output.open('x',encoding='utf-8') as f:
        for v in values:
            quoted=db.execute('SELECT '+','.join('quote(?)' for _ in v),v).fetchone()
            f.write('INSERT OR IGNORE INTO worldwide_listings VALUES('+','.join(quoted)+');\n')
else:
    with sqlite3.connect(a.output) as db:
        db.executescript(Path(__file__).with_name('schema.sql').read_text())
        db.executemany(sql,values)
        print('Worldwide records:',db.execute('SELECT count(*) FROM worldwide_listings').fetchone()[0])
print('Input:',len(values),'private preview' if a.private_preview else 'approved source subset')
