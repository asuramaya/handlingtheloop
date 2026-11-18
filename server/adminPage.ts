// The admin console's page: one self-contained HTML document (served by server/admin.ts under a
// per-request CSP nonce). Split out of admin.ts so the routes and the page can grow separately.

// Self-contained admin page (no build, no bundle). Vanilla JS over the JSON API.
// Served under a strict CSP: the inline <script> runs only via a per-request nonce
// and there are no inline event handlers, so script-src needs no 'unsafe-inline'.
export const adminHtml = (nonce: string): string => `<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1"><title>htl admin</title>
<style>
:root{--bg:#0b0b10;--panel:#15151f;--line:#26263a;--text:#e8e8f2;--muted:#9a9ab0;--accent:#6ee7a8;--danger:#ff6b6b}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--text)}
header{display:flex;align-items:center;gap:14px;padding:12px 18px;border-bottom:1px solid var(--line);background:var(--panel)}
header b{font-size:15px}.who{margin-left:auto;color:var(--muted);font-size:12px}
.tabs{display:flex;gap:2px;padding:0 12px;border-bottom:1px solid var(--line);background:var(--panel)}
.tabs button{background:none;border:none;color:var(--muted);padding:10px 14px;cursor:pointer;font:inherit;border-bottom:2px solid transparent}
.tabs button.on{color:var(--text);border-bottom-color:var(--accent)}
main{padding:16px 18px;max-width:1100px}
.bar{display:flex;gap:10px;align-items:center;margin-bottom:12px}
input,button.act{font:inherit}input{background:#0d0d14;border:1px solid var(--line);color:var(--text);padding:7px 10px;border-radius:7px}
.stat{display:inline-block;margin-right:18px;color:var(--muted)}.stat b{color:var(--text)}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);font-size:13px;vertical-align:middle}
th{color:var(--muted);font-weight:600}img{width:48px;height:28px;object-fit:cover;border-radius:3px}
.id{color:var(--muted);font-family:ui-monospace,monospace;font-size:11px}
button.act{border:1px solid var(--line);background:#1b1b27;color:var(--text);padding:5px 9px;border-radius:6px;cursor:pointer;font-size:12px}
button.danger{border-color:#5a2630;color:var(--danger)}button.act:hover{background:#23233200}
.hide{display:none}.muted{color:var(--muted)}
.rec{font-family:ui-monospace,monospace;font-size:12px}.tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:9px;border:1px solid var(--line);color:var(--muted);margin-left:4px}
.tag.ok{color:var(--accent);border-color:#2c5a44}select{background:#0d0d14;border:1px solid var(--line);color:var(--text);padding:7px 10px;border-radius:7px;font:inherit}
a.act{display:inline-block;text-decoration:none;border:1px solid var(--line);background:#1b1b27;color:var(--text);padding:5px 9px;border-radius:6px;font-size:12px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}.sub{display:block;color:var(--muted);font-size:11px}
</style></head><body>
<header><b>htl admin</b><span class=muted>handlingtheloop.com</span><span class=who id=who></span></header>
<div class=tabs>
  <button class=on data-t=community>Community</button>
  <button data-t=takedowns>Takedowns</button>
  <button data-t=reports>Reports</button>
  <button data-t=users>Accounts</button>
  <button data-t=usage>Usage</button>
  <button data-t=audit>Audit</button>
</div>
<main>
  <div id=stats class=bar></div>
  <section id=community>
    <div class=bar>
      <input id=dmca placeholder="DMCA: paste a YouTube URL, a video id, or an ISRC (takes down every upload of that recording)" style=flex:1>
      <button class="act danger" id=dmcabtn>Takedown + purge</button>
    </div>
    <div class=bar>
      <input id=q placeholder="search title / artist / video id / ISRC / MusicBrainz id" style=flex:1>
      <button class=act id=storagebtn>Storage usage</button>
      <button class=act id=reindex>Reindex from R2</button>
      <button class=act id=export>Export → HF</button>
    </div>
    <div id=storageout class=muted style=margin-bottom:10px></div>
    <table><thead><tr><th></th><th>Recording</th><th>Artist</th><th>ISRC</th><th>Source video</th><th class=num>Plays</th><th></th></tr></thead><tbody id=ctbody></tbody></table>
  </section>
  <section id=takedowns class=hide><table><thead><tr><th>When</th><th>Video id</th><th>Reason</th><th>By</th><th>Purged</th></tr></thead><tbody id=ttbody></tbody></table></section>
  <section id=reports class=hide><table><thead><tr><th>When</th><th>Kind</th><th>Room</th><th>Reported</th><th>Reporter</th><th></th></tr></thead><tbody id=rtbody></tbody></table></section>
  <section id=usage class=hide>
    <div class=bar>
      <select id=period></select>
      <a class=act id=csv href=#>Download CSV</a>
      <a class=act id=dsrf href=# title="DDEX DSRF-shaped flat file. Not validated against DDEX Part 8: check before sending to a licensor.">Download DSRF-shaped TSV</a>
    </div>
    <div id=utotals class=muted style=margin-bottom:10px></div>
    <table><thead><tr><th>Recording</th><th>ISRC / source</th><th class=num>Plays</th><th class=num>Under 30 s</th><th class=num>Heard</th><th class=num>Listeners</th><th>Territories</th><th>Context</th></tr></thead><tbody id=ubody></tbody></table>
  </section>
  <section id=audit class=hide>
    <div class=bar><input id=auditq placeholder="filter by action (e.g. takedown.isrc, user.status)" style=flex:1><button class=act id=auditmore>Older</button></div>
    <table><thead><tr><th>When</th><th>By</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody id=abody></tbody></table>
  </section>
  <section id=users class=hide><table><thead><tr><th>Email</th><th>Name</th><th>Services</th><th>Last login</th><th></th></tr></thead><tbody id=utbody></tbody></table></section>
</main>
<script nonce="${nonce}">
const $=s=>document.querySelector(s), api=(p,o)=>fetch(p,o).then(r=>r.json());
const fmt=t=>t?new Date(t).toLocaleString():'—';
// DOM builders — every value enters via textContent (never innerHTML) and actions
// bind via addEventListener (no inline onclick), so attacker-controlled catalog /
// account data can't inject markup or script into this privileged page.
function clear(n){while(n.firstChild)n.removeChild(n.firstChild);}
function cell(text,cls){const td=document.createElement('td');if(cls)td.className=cls;td.textContent=text==null?'':String(text);return td;}
function btn(label,cls,on){const b=document.createElement('button');b.className=cls;b.textContent=label;b.addEventListener('click',on);return b;}
function emptyRow(msg){const tr=document.createElement('tr');const td=cell(msg,'muted');td.colSpan=8;tr.appendChild(td);return tr;}
function safeUrl(u){try{const x=new URL(u);return(x.protocol==='http:'||x.protocol==='https:')?u:null;}catch(e){return null;}}
async function stats(){const s=await api('/api/stats');$('#who').textContent=s.admin;const w=$('#stats');clear(w);
  const mk=(label,val)=>{const sp=document.createElement('span');sp.className='stat';sp.appendChild(document.createTextNode(label+' '));const b=document.createElement('b');b.textContent=val;sp.appendChild(b);return sp;};
  w.appendChild(mk('Tracks',s.tracks));w.appendChild(mk('Identified (ISRC)',s.identified==null?'—':s.identified+(s.tracks?' ('+Math.round(s.identified/s.tracks*100)+'%)':'')));w.appendChild(mk('Analyzed',s.analyzed));w.appendChild(mk('Last takedown',fmt(s.lastTakedownTs)));}
async function takedown(v,purge){const reason=prompt((purge?'PURGE + ':'')+'Takedown reason for '+v+' (DMCA / note):','');if(reason===null)return;
  const r=await api('/api/takedown',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({videoId:v,reason,purge})});
  if(r.ok){alert('Removed'+(purge?(' + purged '+r.purgedObjects+' R2 objects'):''));loadCommunity();stats();}else alert('Failed: '+(r.error||''));}
async function loadCommunity(){const q=$('#q').value.trim();const {tracks}=await api('/api/community?limit=500'+(q?'&q='+encodeURIComponent(q):''));
  const tb=$('#ctbody');clear(tb);if(!tracks.length){tb.appendChild(emptyRow('No tracks.'));return;}
  for(const t of tracks){const tr=document.createElement('tr');
    const tdi=document.createElement('td');const src=safeUrl(t.thumbnail);if(src){const img=document.createElement('img');img.src=src;tdi.appendChild(img);}tr.appendChild(tdi);
    // The recording's canonical name when fingerprinted; the uploader's title underneath when it differs.
    const tdt=cell(t.canonicalTitle||t.title||'—');if(t.canonicalTitle&&t.title&&t.canonicalTitle!==t.title){const s=document.createElement('span');s.className='sub';s.textContent=t.title;tdt.appendChild(s);}tr.appendChild(tdt);
    tr.appendChild(cell(t.canonicalArtist||t.artist||''));
    const tdr=cell(t.isrc||'','rec');const tag=document.createElement('span');tag.className='tag'+(t.isrc?' ok':'');
    tag.textContent=t.isrc?(t.uploads>1?t.uploads+' uploads':'1 upload'):(t.identified==='nomatch'?'no match':'not fingerprinted');tdr.appendChild(tag);tr.appendChild(tdr);
    tr.appendChild(cell(t.videoId,'id'));tr.appendChild(cell(t.plays??'','num'));
    const tda=document.createElement('td');tda.style.whiteSpace='nowrap';
    tda.appendChild(btn('Remove','act',()=>takedown(t.videoId,false)));tda.appendChild(document.createTextNode(' '));
    tda.appendChild(btn('Remove + purge','act danger',()=>takedown(t.videoId,true)));
    if(t.isrc){tda.appendChild(document.createTextNode(' '));tda.appendChild(btn(t.uploads>1?'Recording ×'+t.uploads:'Recording','act danger',()=>takedownIsrc(t.isrc)));}
    tr.appendChild(tda);tb.appendChild(tr);}}
async function takedownIsrc(isrc){const reason=prompt('PURGE every upload of recording '+isrc+'. Reason (DMCA / note):','');if(reason===null)return;
  const r=await api('/api/takedown',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({isrc,reason,purge:true})});
  if(r.ok){alert('Removed '+r.videos.length+' upload(s) of '+r.isrc+' + purged '+r.purgedObjects+' R2 objects');loadCommunity();stats();}else alert('Failed: '+(r.error||''));}
const hms=s=>{s=Math.round(s||0);const h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;return(h?h+':'+String(m).padStart(2,'0'):m)+':'+String(x).padStart(2,'0');};
async function loadPeriods(){const {periods}=await api('/api/usage/periods');const sel=$('#period');clear(sel);
  const cur=new Date().toISOString().slice(0,7);const list=periods.includes(cur)?periods:[cur,...periods];
  for(const p of list){const o=document.createElement('option');o.value=p;o.textContent=p;sel.appendChild(o);}loadUsage();}
async function loadUsage(){const period=$('#period').value;$('#csv').href='/api/usage/export?format=csv&period='+period;$('#dsrf').href='/api/usage/export?format=dsrf&period='+period;
  const {totals,recordings}=await api('/api/usage?period='+period);const t=totals;
  $('#utotals').textContent=t.plays+' plays ('+t.shortPlays+' under 30 s) · '+hms(t.seconds)+' heard · '+t.listeners+' listeners · '+t.recordings+' recordings · '+t.countries+' territories · '+(t.seconds?Math.round(t.identifiedSeconds/t.seconds*100):0)+'% of heard time identified by ISRC';
  const tb=$('#ubody');clear(tb);if(!recordings.length){const tr=emptyRow('No usage in '+period+'.');tr.firstChild.colSpan=8;tb.appendChild(tr);return;}
  for(const r of recordings){const tr=document.createElement('tr');
    const tdn=cell(r.title||'—');const s=document.createElement('span');s.className='sub';s.textContent=r.artist||'';tdn.appendChild(s);tr.appendChild(tdn);
    const tdi=cell(r.isrc||('video '+r.videoIds[0]),'rec');if(r.videoIds.length>1){const g=document.createElement('span');g.className='tag';g.textContent=r.videoIds.length+' uploads';tdi.appendChild(g);}tr.appendChild(tdi);
    tr.appendChild(cell(r.plays,'num'));tr.appendChild(cell(r.shortPlays,'num'));tr.appendChild(cell(hms(r.seconds),'num'));tr.appendChild(cell(r.listeners,'num'));
    tr.appendChild(cell(Object.entries(r.countries).sort((a,b)=>b[1].seconds-a[1].seconds).map(([k,v])=>k+' '+v.plays).join(', '),'muted'));
    tr.appendChild(cell(Object.entries(r.roles).map(([k,v])=>k+' '+hms(v.seconds)).join(', ')+(r.stemsSeconds?' · stems '+hms(r.stemsSeconds):''),'muted'));tb.appendChild(tr);}}
async function loadTakedowns(){const {takedowns}=await api('/api/takedowns');const tb=$('#ttbody');clear(tb);
  if(!takedowns.length){tb.appendChild(emptyRow('None.'));return;}
  for(const t of takedowns){const tr=document.createElement('tr');tr.appendChild(cell(fmt(t.ts)));tr.appendChild(cell(t.video_id,'id'));tr.appendChild(cell(t.reason||''));tr.appendChild(cell(t.by_email,'muted'));tr.appendChild(cell(t.purged?'yes':'no'));tb.appendChild(tr);}}
async function loadReports(){const {reports}=await api('/api/reports');const tb=$('#rtbody');clear(tb);
  if(!reports.length){tb.appendChild(emptyRow('No open reports.'));return;}
  for(const r of reports){const tr=document.createElement('tr');tr.appendChild(cell(fmt(r.ts)));tr.appendChild(cell(r.kind));tr.appendChild(cell(r.room||'','muted'));tr.appendChild(cell(r.target_text||r.target_dev||''));tr.appendChild(cell(r.reporter,'muted'));
    const tda=document.createElement('td');tda.appendChild(btn('Resolve','act',()=>resolveR(r.id)));tr.appendChild(tda);tb.appendChild(tr);}}
async function resolveR(id){const r=await api('/api/report/resolve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id})});if(r.ok)loadReports();else alert('Failed: '+(r.error||''));}
async function loadUsers(){const {users}=await api('/api/users');const tb=$('#utbody');clear(tb);
  if(!users.length){tb.appendChild(emptyRow('No accounts.'));return;}
  for(const u of users){const tr=document.createElement('tr');tr.appendChild(cell(u.email||'—'));tr.appendChild(cell(u.name||''));tr.appendChild(cell(u.providers||'','muted'));tr.appendChild(cell(fmt(u.last_login),'muted'));
    const tda=document.createElement('td');tda.appendChild(btn('Ban','act danger',()=>setStatus(u.id,'banned',u.email||u.id)));tda.appendChild(btn('Unban','act',()=>setStatus(u.id,'active',u.email||u.id)));tda.appendChild(btn('Delete','act danger',()=>delUser(u.id,u.email||u.id)));tr.appendChild(tda);tb.appendChild(tr);}}
async function delUser(id,label){if(!confirm('Delete account '+label+'? Removes their sessions, connections and syncs. Cannot be undone.'))return;const r=await api('/api/user/delete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userId:id})});if(r.ok){alert('Deleted');loadUsers();}else alert('Failed: '+(r.error||''));}
async function setStatus(id,status,label){if(status==='banned'&&!confirm('Ban '+label+'? They are locked out everywhere and their sessions are dropped.'))return;const r=await api('/api/user/status',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userId:id,status})});if(r.ok){alert(status==='banned'?'Banned':'Reactivated');}else alert('Failed: '+(r.error||''));}
function parseId(s){s=(s||'').trim();if(/^[\\w-]{11}$/.test(s))return s;try{const u=new URL(s);if(u.hostname==='youtu.be')return u.pathname.slice(1,12);const v=u.searchParams.get('v');if(v)return v;const m=u.pathname.match(/\\/(?:shorts|embed|v|live)\\/([\\w-]{11})/);if(m)return m[1];}catch(e){}return null;}
const fmtMB=b=>(b/1048576).toFixed(1)+' MB';
async function loadStorage(){$('#storageout').textContent='Loading…';const s=await api('/api/storage');const tot=s.audio.bytes+s.meta.bytes+s.stems.bytes;
  const models=Object.entries(s.stemModels||{}).map(([k,v])=>k+' '+v.count+' ('+fmtMB(v.bytes)+')').join(', ');
  $('#storageout').textContent='R2: '+fmtMB(tot)+' total · audio '+s.audio.count+' ('+fmtMB(s.audio.bytes)+') · stems '+s.stems.count+' ('+fmtMB(s.stems.bytes)+(models?': '+models:'')+') · meta '+s.meta.count;}
document.querySelectorAll('.tabs button').forEach(b=>b.onclick=()=>{document.querySelectorAll('.tabs button').forEach(x=>x.classList.toggle('on',x===b));
  ['community','takedowns','reports','users','usage','audit'].forEach(s=>$('#'+s).classList.toggle('hide',s!==b.dataset.t));
  if(b.dataset.t==='audit')loadAudit(false);
  if(b.dataset.t==='takedowns')loadTakedowns();if(b.dataset.t==='reports')loadReports();if(b.dataset.t==='users')loadUsers();if(b.dataset.t==='usage')loadPeriods();});
$('#period').onchange=loadUsage;
let auditBefore=null;
async function loadAudit(more){const q=$('#auditq').value.trim();if(!more)auditBefore=null;
  const {actions}=await api('/api/audit?'+(q?'action='+encodeURIComponent(q)+'&':'')+(auditBefore?'before='+auditBefore:''));
  const tb=$('#abody');if(!more)clear(tb);if(!actions.length&&!more){tb.appendChild(emptyRow('No admin actions yet.'));return;}
  for(const a of actions){const tr=document.createElement('tr');tr.appendChild(cell(fmt(a.ts)));tr.appendChild(cell(a.by_email,'muted'));tr.appendChild(cell(a.action));tr.appendChild(cell(a.target||'','id'));tr.appendChild(cell(a.detail||'','muted'));tb.appendChild(tr);auditBefore=a.id;}}
$('#auditmore').onclick=()=>loadAudit(true);
$('#auditq').onchange=()=>loadAudit(false);
$('#q').oninput=()=>{clearTimeout(window._t);window._t=setTimeout(loadCommunity,250);};
$('#reindex').onclick=async()=>{$('#reindex').textContent='Reindexing…';const r=await api('/api/reindex',{method:'POST'});$('#reindex').textContent='Reindex from R2';alert('Indexed '+r.indexed+' tracks');loadCommunity();stats();};
$('#storagebtn').onclick=loadStorage;
$('#export').onclick=async()=>{$('#export').textContent='Exporting…';const r=await api('/api/export',{method:'POST'});$('#export').textContent='Export → HF';if(r.exported!=null)alert('Exported '+r.exported+' tracks → huggingface.co/datasets/'+r.repo+'\\n\\nProvenance blind spot: '+(r.unlabelledLookups==null?'count failed to run (NOT zero)':r.unlabelledLookups+' rows at version 1 look like the pre-0 third-party lookup lane'));else alert('Export failed: '+(r.error||''));};
$('#dmcabtn').onclick=()=>{const raw=$('#dmca').value.trim();const isrc=raw.replace(/[-\\s]/g,'').toUpperCase();
  if(/^[A-Z]{2}[A-Z0-9]{3}\\d{7}$/.test(isrc)){takedownIsrc(isrc);$('#dmca').value='';return;}
  const id=parseId(raw);if(!id){alert('Could not find an 11-char video id or an ISRC in that input.');return;}takedown(id,true);$('#dmca').value='';};
$('#dmca').addEventListener('keydown',e=>{if(e.key==='Enter')$('#dmcabtn').click();});
stats();loadCommunity();
</script></body></html>`;

// Per-request CSP nonce for the admin page's inline script. With no inline event
// handlers, script-src needs only the nonce — no 'unsafe-inline'.
export function adminCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}
