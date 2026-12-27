from pathlib import Path
import argparse, re, json, shutil, hashlib, base64
parser=argparse.ArgumentParser(description="Stage the public Repeater Search-only release")
parser.add_argument("--approved-data",action="store_true",required=True,help="Confirm the local repeater snapshot is authorized for public redistribution")
parser.add_argument("--directory-enabled", action="store_true", help="Only enable directory navigation after the approved API is deployed and verified")
args=parser.parse_args()
root=Path(__file__).resolve().parent.parent; web=root/'alpha/web'; out=root/'build/repeater-release'; out.mkdir(exist_ok=True)
files=['index.html','directory.html','dm32-directory.html','directory.js','directory.css','database.html','build-log.html','guide.html','style.css','leaflet-local.css','leaflet-local.js','leaflet-LICENSE.txt','region-geography.js','region-map.js','repeater-packer.js','wizard.js','database.js','repeater-template.csv','radio-transport.js','radio-loader.js','backup-verify.js','installer.js','repeater-data.local.js']
for f in files: shutil.copyfile(web/f,out/f)
for f in ['radiofoundry-channels.png','radiofoundry-home-gps.png']:
 (out/'media').mkdir(exist_ok=True);shutil.copyfile(web/'media'/f,out/'media'/f)
package=root/'build/alpha-package'; manifest=json.loads((package/'manifest.json').read_text()); meta=manifest['images']['repeater-full']; image=(package/'dm32-repeater-full.bin').read_bytes(); assert len(image)==meta['length'] and hashlib.sha256(image).hexdigest()==meta['sha256'] and len(image)<=0xdc000
fw=out/'firmware';fw.mkdir(exist_ok=True); (fw/'dm32-repeater-full.js').write_text('window.SUMMIT_IMAGE = '+json.dumps(base64.b64encode(image).decode())+';\n');(fw/'catalog.js').write_text('const FIRMWARE_CATALOG = '+json.dumps({'revision':manifest['revision'],'images':{'repeater':meta},'previousFull':[]})+';\n')
for name in ['LICENSE','AUTHORS','CONTRIBUTORS']:shutil.copyfile(package/name,out/(name+'.txt'))
shutil.copytree(package/'LICENSES',out/'LICENSES',dirs_exist_ok=True)
def edit(name,fn):
 p=out/name;s=p.read_text(encoding='utf-8');p.write_text(fn(s),encoding='utf-8')
def html(s):
 s=s.replace('PRIVATE ALPHA','REPEATER SEARCH ALPHA').replace('private alpha','experimental alpha').replace('Install Summit P25 and Repeater Search features, update your regional repeater database, or add your own P25 system directly from your browser.','Install full RadioFoundry with Summit Nearby Repeater Search, or update your regional repeater database directly from your browser.').replace('<a class="cta" id="start-setup"','<p class="muted">Summit P25 enhancements — coming soon.</p><a class="cta" id="start-setup"')
 s=s.replace('Install or change firmware','Install Repeater Search firmware').replace('Full RadioFoundry with your chosen Summit features.','Full RadioFoundry + offline GPS-based Nearby Repeaters.').replace('<script src="codeplug-bundle.js" defer></script>','')
 s=re.sub(r'<label class="choice"><input type="radio" name="action" value="channels".*?</label>', '',s,flags=re.S)
 for step in ['addons','p25']:s=re.sub(r'<fieldset data-step="'+step+r'".*?</fieldset>', '',s,flags=re.S)
 s=s.replace('An incompatible radio is refused before writing.','Physical radio smoke tests remain pending; only install on a radio you can recover. An incompatible radio is refused before writing.')
 s=s.replace('wizard.js?v=15','wizard.js?v=repeater3').replace('installer.js?v=8','installer.js?v=repeater3').replace('firmware/catalog.js','firmware/catalog.js?v=repeater3').replace('repeater-data.local.js','repeater-data.local.js?v=repeater1')
 s=s.replace('a experimental alpha','an experimental alpha')
 s=s.replace('radio-loader.js"','radio-loader.js?v=repeater3"').replace('style.css?v=13','style.css?v=repeater3')
 s=s.replace('<h1>RadioFoundry.<br>Built for the field.</h1>','<h1>DM32 Firmware Modes</h1>')
 s=re.sub(r'<p class="muted">Summit P25 enhancements.*?</p><a class="cta" id="start-setup" href="#setup">.*?</a>', '<div class="firmware-modes" aria-label="DM32 firmware modes"><article class="firmware-mode available"><h2>Repeater Search</h2><p>Full RadioFoundry with offline GPS-based repeater search.</p><a class="cta" id="start-setup" href="#setup">Start setup</a></article><article class="firmware-mode unavailable" aria-disabled="true"><h2>P25 only</h2><button type="button" disabled>Coming soon</button></article><article class="firmware-mode unavailable" aria-disabled="true"><h2>P25 + Repeater Search</h2><button type="button" disabled>Coming soon</button></article></div>',s,count=1,flags=re.S)
 return s
edit('index.html',html)
def wizard(s):
 s=re.sub(r'const labels=.*?const channels=.*?;\n','const labels={repeater:"Repeater Search"};\nconst action=()=>form.elements.action.value,mode=()=>"repeater";\n',s,flags=re.S)
 s=re.sub(r'function route\(\)\{.*?\n\}', 'function route(){return ["action","repeaters","review"]}',s,count=1,flags=re.S)
 s=re.sub(r'    if\(name==="p25"\)\{.*?\n    \}\n','',s,count=1,flags=re.S)
 s=re.sub(r'function syncFile\(\).*?(?=function selectedRegion)', '',s,flags=re.S)
 s=re.sub(r'function selectedDoc\(\).*?\n','',s)
 s=s.replace('const region=selectedRegion(),doc=selectedDoc();','const region=selectedRegion();').replace('action()==="database"?"Repeater database update only - no firmware changes":"P25 channels only - no firmware changes"','"Repeater database update only - no firmware changes"')
 s=re.sub(r'    if\(doc\)rows.push\(.*?\n    else rows.push\("Existing channels retained"\);','    rows.push("Existing channels retained");',s)
 s=s.replace('action()==="database"?"Repeater database update only - no firmware changes":"P25 channels only - no firmware changes"','"Repeater database update only - no firmware changes"')
 s=s.replace('action()==="database"?"Connect radio & update database":"Connect radio & append channels"','"Connect radio & update database"')
 s=re.sub(r'    if\(name==="p25".*?\n','',s)
 s=s.replace(',doc:selectedDoc()', '').replace('info,current,plan,action:op','info,current,action:op')
 s=re.sub(r'\(plan\?"Append ".*?:"Keep all existing channels\."\)\),','"Keep all existing channels."),',s)
 s=s.replace('result.channels?result.channels+" P25 channels appended.":"",','').replace(',planDoc=null','').replace(',fileToken=0','')
 assert 'selectedDoc' not in s and 'CPModules' not in s and 'planP25' not in s
 return s
edit('wizard.js',wizard)
def installer(s):
 s=s.replace('normal firmware programming, CPS and Nearby database operations only.','normal firmware programming and Nearby database operations only.')
 s=re.sub(r'    const cp=CPModules.*?(?=    const uid=)', '',s,flags=re.S)
 s=re.sub(r'    async function readPlan.*?(?=    async function run)', '',s,flags=re.S)
 s=s.replace('action,mode,region,doc,progress','action,mode,region,progress').replace('        let stream,stub,firmwareWritten=false,databaseWritten=false,channelsStarted=false;','        assert(["firmware","database"].includes(action)&&mode==="repeater","Only Repeater Search is available in this release.");\n        let stream,stub,firmwareWritten=false,databaseWritten=false;').replace('let current=null,plan=null;','let current=null;')
 s=re.sub(r'            if\(action==="channels"\).*?\n','',s);s=re.sub(r'            if\(doc\)plan=.*?\n','',s)
 s=s.replace('plan:plan&&{before:plan.before,added:plan.added,zone:plan.zone},','')
 s=re.sub(r'                if\(doc\)\{.*?\n                \}\n            \}else if\(doc\)\{.*?\n            \}', '            }',s,flags=re.S)
 s=re.sub(r'            if\(doc\)\{.*?\n            \}', '',s,flags=re.S)
 s=s.replace('channels:plan?.added||0,','').replace('(channelsStarted?"Channel write started; read the radio before retrying. ":"")+e.message','e.message')
 s=s.replace('features(info).has("P25_TRUNK")===(mode!=="repeater")','!features(info).has("P25_TRUNK")').replace('!!info.nearby_search===(mode!=="p25")','!!info.nearby_search').replace('if(mode!=="p25")current=await inventory(link);','current=await inventory(link);')
 assert 'CPModules' not in s and 'readPlan' not in s and 'plan.transport' not in s
 return s
edit('installer.js',installer)
def guide(s):
 s=s.replace('<script defer src="guide.js"></script>','').replace('Choose a task and the Summit features.','Choose to install Repeater Search or update its database only.').replace('<li>For P25, keep current programming or upload your own receive-only plan. The installer checks its capacity and validates the append against the existing radio.</li>','<li>Summit P25 enhancements are coming soon. Existing channels are retained.</li>')
 return re.sub(r'<article id="p25-guide">.*?</article>','',s,flags=re.S)
edit('guide.html',guide)
edit('guide.html',lambda s:s.replace('automatically checks the existing firmware when the radio connects','identifies and checks the radio hardware when it connects').replace('or an unknown build,','').replace('or the installed build is not recognized','or the radio cannot be identified'))
def blog(s):
 s=s.replace('Private alpha: three firmware choices','Public alpha: Repeater Search').replace('One RadioFoundry foundation, with optional Summit features.','RadioFoundry + Nearby Repeater Search. Summit P25 enhancements are coming soon.').replace('<li>Built P25 only, Repeater Search only, and combined Full images.</li><li>Reserved stack space in the standalone P25 trunking build.</li>','<li>Released the Repeater Search Full image only.</li>').replace('All six Full and v7 images passed build, stack, and checksum checks. The installer offers the three Full images.','The Repeater Search Full image passed build, stack, and checksum checks.').replace('Private dataset mode entries','Database mode entries').replace('Private staging only; public redistribution requires approval.','Listings may be out of date; report corrections.').replace('Append your own verified receive-only P25 plan while preserving existing channels.','Existing channels are preserved.').replace('Offline package, database protocol, and channel-append tests passed.','Offline package and database protocol tests passed.').replace('cloud deployment and public data permissions are pending.','cloud submission service is pending.')
 return s
edit('build-log.html',blog)
if not args.directory_enabled:
 edit('database.html',lambda s:s.replace('<div class="db-layout">','<div class="info-panel"><strong>Contribution intake coming soon</strong><p>Save your draft, or send requests using the <a href="https://summitradiodesigns.com/index.html#suggestions">existing Summit feedback form</a>.</p></div><div class="db-layout">',1))
 for page in ['index.html','database.html']:
  edit(page,lambda s:s.replace('<a href="directory.html">Find repeaters</a>',''))
 for name in ['directory.html','dm32-directory.html','directory.js','directory.css']:
  (out/name).unlink(missing_ok=True)
print('Ready:',out,'files',sum(p.is_file() for p in out.rglob('*')),'bytes',sum(p.stat().st_size for p in out.rglob('*') if p.is_file()))

# Shared navigation and responsive release mode cards.
for page in ['index.html','guide.html','build-log.html','database.html']:
 edit(page,lambda s:s.replace('>Installer</a>','>DM32 Firmware Modes</a>'))
with (out/'style.css').open('a',encoding='utf-8') as f:
 f.write("\n.firmware-modes{display:grid;grid-template-columns:1fr 1fr;gap:.7rem;margin-top:1.4rem}.firmware-mode{border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:1rem}.firmware-mode.available{grid-column:1/-1;border-color:var(--accent)}.firmware-mode h2{font-size:1.1rem;margin:0 0 .4rem}.firmware-mode p{font-size:.88rem;margin:0 0 .75rem}.firmware-mode.unavailable{opacity:.60}.firmware-mode.unavailable button{width:100%;background:var(--field);border:1px solid var(--line);color:var(--muted);cursor:not-allowed}@media(max-width:480px){.firmware-modes{grid-template-columns:1fr}}\n")

