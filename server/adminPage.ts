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
pre.raw{white-space:pre-wrap;word-break:break-word;font:12px/1.45 ui-monospace,monospace;background:#0d0d14;border:1px solid var(--line);border-radius:6px;padding:8px;max-height:360px;overflow:auto;margin:4px 0 10px}
.err{color:var(--danger)}.tag.bad{color:var(--danger);border-color:#5a2630}.kv td{padding:3px 8px;font-size:12px}.kv td:first-child{color:var(--muted);width:30%}.tl td:first-child{width:7em;white-space:nowrap}.tl td:nth-child(2){white-space:nowrap}
h4{margin:12px 0 4px;font-size:13px}button.link{background:none;border:none;color:var(--accent);cursor:pointer;font:inherit;padding:0}
</style></head><body>
<header><b>htl admin</b><span class=muted>handlingtheloop.com</span><span class=who id=who></span></header>
<div class=tabs>
  <button data-t=health>Health</button>
  <button data-t=bugs>Bugs</button>
  <button class=on data-t=community>Community</button>
  <button data-t=takedowns>Takedowns</button>
  <button data-t=reports>Reports</button>
  <button data-t=users>Accounts</button>
  <button data-t=live>Rooms &amp; sets</button>
  <button data-t=identify>Identify</button>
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
  <section id=takedowns class=hide>
    <details id=newnotice style=margin-bottom:12px><summary><b>Record a rights notice</b></summary>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px">
        <input id=nclaimant placeholder="Claimant (rights holder or agent)"><input id=ncontact placeholder="Their contact (email / address)">
        <input id=nwork placeholder="Work identified (song / recording)" style=grid-column:1/3>
        <input id=nisrc placeholder="ISRC (removes every upload of the recording)"><input id=nurl placeholder="Reference (notice URL / ticket)">
        <input id=nvideos placeholder="Uploads named (YouTube URLs or ids, comma separated)" style=grid-column:1/3>
      </div>
      <div class=bar style=margin-top:8px><label><input type=checkbox id=naction checked> take down now</label><button class="act danger" id=nsave>Record notice</button></div>
    </details>
    <b>Notices</b>
    <table style=margin-bottom:16px><thead><tr><th>#</th><th>Received</th><th>Claimant</th><th>Work</th><th>Status</th><th></th></tr></thead><tbody id=nbody></tbody></table>
    <b>Repeat offenders</b> <span class=muted>(hosts whose sessions played recordings that are taken down)</span>
    <table style=margin-bottom:16px><thead><tr><th>Host</th><th class=num>Removed recordings</th><th class=num>Plays</th><th class=num>Heard</th><th>Last</th></tr></thead><tbody id=obody></tbody></table>
    <b>Takedown log</b>
    <table><thead><tr><th>When</th><th>Video id</th><th>Recording</th><th>Reason</th><th>By</th><th>Purged</th><th>Lifted</th></tr></thead><tbody id=ttbody></tbody></table>
  </section>
  <section id=reports class=hide><table><thead><tr><th>When</th><th>Kind</th><th>Room</th><th>Reported</th><th>Reporter</th><th></th></tr></thead><tbody id=rtbody></tbody></table></section>
  <section id=usage class=hide>
    <div class=bar>
      <select id=period></select>
      <a class=act id=csv href=#>Download CSV</a>
      <a class=act id=dsrf href=# title="DDEX DSRF, UGC profile 1.4 (record types from Part 8 v1.4), checked against DDEX's published definitions">Download DSRF</a>
      <button class=act id=uclose>Close month</button>
      <button class="act danger hide" id=ucompact title="Roll this closed month's raw ledger rows into monthly totals and delete them">Compact raw rows</button>
      <label class=muted><input type=checkbox id=ulive> live ledger</label>
    </div>
    <div id=uclosed class=muted style=margin-bottom:6px></div>
    <div id=udsrf class=muted style=margin-bottom:6px></div>
    <div id=utotals class=muted style=margin-bottom:10px></div>
    <details id=rights style=margin-bottom:8px><summary>Rights holders (one report per label)</summary>
      <div class=bar style=margin-top:8px><button class=act id=lenrich>Fill missing labels</button><span id=lcov class=muted></span></div>
      <table><thead><tr><th>Label</th><th class=num>Plays</th><th class=num>Heard</th><th class=num>Recordings</th><th></th></tr></thead><tbody id=lbody></tbody></table>
    </details>
    <details id=anom style=margin-bottom:12px><summary>Anomalies (what to look at before closing this month)</summary>
      <div id=anomdaily class=muted style="margin:8px 0;font-family:ui-monospace,monospace;font-size:12px;white-space:pre"></div>
      <div id=anombody></div>
    </details>
    <table><thead><tr><th>Recording</th><th>ISRC / source</th><th class=num>Plays</th><th class=num>Under 30 s</th><th class=num>Heard</th><th class=num>Listeners</th><th>Territories</th><th>Context</th></tr></thead><tbody id=ubody></tbody></table>
  </section>
  <section id=identify class=hide>
    <div class=bar>
      <select id=istate><option value="">All unidentified</option><option value=pending>Never checked</option><option value=review>Needs review</option><option value=none>No match</option></select>
      <button class=act id=ibatch>Identify next 8</button>
      <span id=iout class=muted></span>
    </div>
    <p class=muted style=margin:0 0 10px>Ranked by time heard this month, then plays. An ISRC is accepted automatically only when two sources agree (or the fingerprint does); everything else waits here.</p>
    <table><thead><tr><th>Upload</th><th class=num>Heard</th><th class=num>Plays</th><th>State</th><th>Candidates</th><th></th></tr></thead><tbody id=ibody></tbody></table>
  </section>
  <section id=audit class=hide>
    <div class=bar><input id=auditq placeholder="filter by action (e.g. takedown.isrc, user.status)" style=flex:1><button class=act id=auditmore>Older</button></div>
    <table><thead><tr><th>When</th><th>By</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody id=abody></tbody></table>
  </section>
  <section id=users class=hide>
    <div class=bar><input id=accq placeholder="search email / name / @handle / id" style=flex:1><button class=act id=accprev>Newer</button><button class=act id=accnext>Older</button></div>
    <div id=accdetail class=hide style="border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:12px"></div>
    <table><thead><tr><th>Email</th><th>Handle</th><th>Status</th><th>Services</th><th>Last login</th><th></th></tr></thead><tbody id=utbody></tbody></table>
  </section>
  <section id=health class=hide>
    <div id=hhead class=bar style=flex-wrap:wrap></div>
    <div id=hdays class=muted style="font-family:ui-monospace,monospace;font-size:12px;white-space:pre;margin-bottom:10px"></div>
  </section>
  <section id=bugs class=hide>
    <details id=bbuilds open style=margin-bottom:10px><summary><b>By build</b> <span class=muted>(last 14 days: a bad deploy is the build whose rate jumps)</span></summary>
      <div id=bdaily class=muted style="font-family:ui-monospace,monospace;font-size:12px;white-space:pre;margin:6px 0"></div>
      <table><thead><tr><th>Build</th><th>First seen</th><th class=num>Reports</th><th class=num>User</th><th class=num>Crash</th><th class=num>Join</th><th class=num>Open</th><th class=num>Per day</th><th></th></tr></thead><tbody id=bbbody></tbody></table>
    </details>
    <details id=bcrash open style=margin-bottom:10px><summary><b>Crash signatures</b> <span class=muted>(seen in the last 30 days; first seen is over all time)</span></summary>
      <table><thead><tr><th>Signature</th><th>Latest message</th><th class=num>Count</th><th class=num>Open</th><th>First / last seen</th><th>Builds</th><th></th></tr></thead><tbody id=bcbody></tbody></table>
    </details>
    <div class=bar style=flex-wrap:wrap>
      <select id=bstate><option value=open>Open</option><option value=resolved>Resolved</option><option value=all>All</option></select>
      <select id=bkind><option value="">All kinds</option><option value=user>User reports</option><option value=crash>Crashes</option><option value=join-health>Join health</option></select>
      <select id=bplat><option value="">Any platform</option><option value=mobile>Mobile</option><option value=desktop>Desktop</option></select>
      <select id=bacct><option value="">Any account</option><option value=with>Signed in</option><option value=without>Anonymous</option></select>
      <input id=bver placeholder="build SHA" style=width:120px>
      <input id=bsig placeholder="signature" style=width:150px>
      <button class=act id=bclear>Clear filters</button>
    </div>
    <div id=bdetail class=hide style="border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:12px"></div>
    <table><thead><tr><th>When</th><th>Kind</th><th>Build</th><th>Platform</th><th>Account</th><th>What</th><th>State</th><th></th></tr></thead><tbody id=bbody></tbody></table>
    <div class=bar style=margin-top:8px><button class=act id=bmore>Older</button></div>
  </section>
  <section id=live class=hide>
    <b>Rooms</b>
    <table style=margin-bottom:16px><thead><tr><th>Host</th><th>Title</th><th>State</th><th class=num>Listeners</th><th>Now playing</th><th>Last seen</th><th></th></tr></thead><tbody id=rmbody></tbody></table>
    <div class=bar><b>Recorded sets</b><select id=setstate><option value=published>Published</option><option value=draft>Drafts</option><option value="">All</option></select></div>
    <table><thead><tr><th>Set</th><th>Host</th><th>Status</th><th class=num>Length</th><th>Tracklist (recordings)</th><th></th></tr></thead><tbody id=stbody></tbody></table>
  </section>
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
    tag.textContent=t.isrc?(t.uploads>1?t.uploads+' uploads':'1 upload'):({nomatch:'no match',review:'needs review',original:'original upload',mix:'DJ mix',pending:'never checked'})[t.identified]||t.identified;tdr.appendChild(tag);tr.appendChild(tdr);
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
async function loadUsage(){const period=$('#period').value;if($('#anom').open)loadAnomalies();const lv=$('#ulive').checked?'&live=1':'';$('#csv').href='/api/usage/export?format=csv&period='+period+lv;$('#dsrf').href='/api/usage/export?format=dsrf&period='+period+lv;
  const {totals,recordings,closed,labels}=await api('/api/usage?period='+period+lv);const t=totals;
  const lb=$('#lbody');clear(lb);for(const l of (labels||[])){const tr=document.createElement('tr');tr.appendChild(cell(l.label));tr.appendChild(cell(l.plays,'num'));tr.appendChild(cell(hms(l.seconds),'num'));tr.appendChild(cell(l.recordings,'num'));
    const td=document.createElement('td');td.style.whiteSpace='nowrap';for(const [f,n] of [['csv','CSV'],['dsrf','DSRF']]){const a=document.createElement('a');a.className='act';a.textContent=n;a.href='/api/usage/export?format='+f+'&period='+period+lv+'&label='+encodeURIComponent(l.label);td.appendChild(a);td.appendChild(document.createTextNode(' '));}tr.appendChild(td);lb.appendChild(tr);}
  if(!(labels||[]).length)lb.appendChild(emptyRow('No usage this month.'));
  api('/api/labels/coverage').then(c=>{$('#lcov').textContent=c.labelled+' of '+c.isrcs+' identified recordings have a label';});
  const ended=period<new Date().toISOString().slice(0,7);
  api('/api/usage/dsrf-check?period='+period+lv).then(v=>{$('#udsrf').textContent='DSRF check: '+(v.errors&&v.errors.length?v.errors.length+' problem(s): '+v.errors.slice(0,3).join('; '):'valid against DDEX UGC profile 1.4')+(v.known&&v.known.length?' · still needed: '+v.known.join('; '):'');});
  $('#uclose').textContent=closed?'Reissue…':'Close month';$('#ucompact').classList.toggle('hide',!closed);$('#uclose').disabled=!ended&&!closed;
  $('#uclosed').textContent=closed?('Closed v'+closed.version+' on '+fmt(closed.closedAt)+' by '+closed.by+(closed.reason?' ('+closed.reason+')':'')+' · frozen: these numbers and downloads are the report of record · sha256 '+closed.sha256.json.slice(0,16)+'…'):(ended?'Open: computed live from the ledger. Close it to freeze the report of record.':'Current month: open until it ends.');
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
  for(const t of takedowns){const tr=document.createElement('tr');tr.appendChild(cell(fmt(t.ts)));tr.appendChild(cell(t.video_id,'id'));tr.appendChild(cell(t.isrc||'','rec'));tr.appendChild(cell((t.notice_id&&!/^notice #/.test(t.reason||'')?'notice #'+t.notice_id+': ':'')+(t.reason||'')));tr.appendChild(cell(t.by_email,'muted'));tr.appendChild(cell(t.purged?'yes':'no'));tr.appendChild(cell(t.lifted_at?fmt(t.lifted_at):'','muted'));tb.appendChild(tr);}
  loadNotices();loadOffenders();}
async function loadNotices(){const {notices}=await api('/api/notices');const tb=$('#nbody');clear(tb);if(!notices.length){tb.appendChild(emptyRow('No notices recorded.'));return;}
  for(const n of notices){const tr=document.createElement('tr');tr.appendChild(cell('#'+n.id));tr.appendChild(cell(fmt(n.received_at),'muted'));
    const tc=cell(n.claimant);if(n.contact){const s=document.createElement('span');s.className='sub';s.textContent=n.contact;tc.appendChild(s);}tr.appendChild(tc);
    const tw=cell(n.work);const s2=document.createElement('span');s2.className='sub';s2.textContent=[n.isrc,(JSON.parse(n.video_ids||'[]')).join(' ')].filter(Boolean).join(' · ');tw.appendChild(s2);tr.appendChild(tw);
    tr.appendChild(cell(n.status+(n.status==='countered'&&n.restore_after?' · restore after '+new Date(n.restore_after).toLocaleDateString():'')+(n.counter_contact?' · '+n.counter_contact:''),'muted'));
    const td=document.createElement('td');td.style.whiteSpace='nowrap';
    const act=(label,path,body,ask,cls)=>td.appendChild(btn(label,cls||'act',async()=>{const b=typeof body==='function'?body():body;if(b===null)return;if(ask&&!confirm(ask))return;const r=await post('/api/notices/'+n.id+'/'+path,b);if(r.ok){loadTakedowns();stats();}else alert('Failed: '+(r.error||''));}));
    if(n.status==='open'){act('Take down','action',{},'Take down everything notice #'+n.id+' names?','act danger');act('Reject','reject',()=>{const r=prompt('Why is notice #'+n.id+' rejected?','');return r===null?null:{reason:r};});}
    if(n.status==='actioned'){act('Counter-notice','counter',()=>{const c=prompt('Counter-notice from (contact):','');if(c===null)return null;const t=prompt('Their statement (summary):','');return {contact:c,text:t||''};});act('Restore','restore',{},'Lift the takedowns of notice #'+n.id+' now, without a counter-notice?');}
    if(n.status==='countered')act('Restore','restore',{},n.restore_after&&Date.now()<n.restore_after?'The restore window ends '+new Date(n.restore_after).toLocaleDateString()+'. Restore early anyway?':'Lift the takedowns of notice #'+n.id+'?');
    tr.appendChild(td);tb.appendChild(tr);}}
async function loadOffenders(){const {offenders}=await api('/api/offenders');const tb=$('#obody');clear(tb);if(!offenders.length){tb.appendChild(emptyRow('None.'));return;}
  for(const o of offenders){const tr=document.createElement('tr');tr.appendChild(cell('@'+o.host));tr.appendChild(cell(o.removedRecordings,'num'));tr.appendChild(cell(o.plays,'num'));tr.appendChild(cell(hms(o.seconds),'num'));tr.appendChild(cell(fmt(o.lastHeard),'muted'));tb.appendChild(tr);}}
$('#nsave').onclick=async()=>{const b={claimant:$('#nclaimant').value,contact:$('#ncontact').value,work:$('#nwork').value,isrc:$('#nisrc').value,url:$('#nurl').value,videos:$('#nvideos').value,action:$('#naction').checked};
  if(b.action&&!confirm('Record the notice and take down what it names now?'))return;const r=await post('/api/notices',b);
  if(r.ok){for(const k of ['nclaimant','ncontact','nwork','nisrc','nurl','nvideos'])$('#'+k).value='';alert('Notice #'+r.id+' recorded'+(r.removed?': removed '+r.removed.length+' upload(s)':''));loadTakedowns();stats();}else alert('Failed: '+(r.error||''));};
async function loadReports(){const {reports}=await api('/api/reports');const tb=$('#rtbody');clear(tb);
  if(!reports.length){tb.appendChild(emptyRow('No open reports.'));return;}
  for(const r of reports){const tr=document.createElement('tr');tr.appendChild(cell(fmt(r.ts)));tr.appendChild(cell(r.kind));tr.appendChild(cell(r.room||'','muted'));tr.appendChild(cell(r.target_text||r.target_dev||''));tr.appendChild(cell(r.reporter,'muted'));
    const tda=document.createElement('td');tda.appendChild(btn('Resolve','act',()=>resolveR(r.id)));tr.appendChild(tda);tb.appendChild(tr);}}
async function resolveR(id){const r=await api('/api/report/resolve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id})});if(r.ok)loadReports();else alert('Failed: '+(r.error||''));}
let accOffset=0;
async function loadUsers(){const q=$('#accq').value.trim();const {accounts}=await api('/api/accounts?offset='+accOffset+(q?'&q='+encodeURIComponent(q):''));const tb=$('#utbody');clear(tb);
  $('#accprev').disabled=accOffset===0;$('#accnext').disabled=accounts.length<100;
  if(!accounts.length){tb.appendChild(emptyRow('No accounts.'));return;}
  for(const u of accounts){const tr=document.createElement('tr');tr.appendChild(cell(u.email||'—'));tr.appendChild(cell(u.handle?'@'+u.handle:'','muted'));tr.appendChild(cell(u.status||'active',u.status&&u.status!=='active'?'':'muted'));tr.appendChild(cell(u.providers||'','muted'));tr.appendChild(cell(fmt(u.last_login),'muted'));
    const tda=document.createElement('td');tda.style.whiteSpace='nowrap';tda.appendChild(btn('Detail','act',()=>accountDetail(u.id)));tda.appendChild(document.createTextNode(' '));tda.appendChild(btn('Ban','act danger',()=>setStatus(u.id,'banned',u.email||u.id)));tda.appendChild(btn('Unban','act',()=>setStatus(u.id,'active',u.email||u.id)));tda.appendChild(btn('Delete','act danger',()=>delUser(u.id,u.email||u.id)));tr.appendChild(tda);tb.appendChild(tr);}}
async function accountDetail(id){const d=await api('/api/account?id='+encodeURIComponent(id));const box=$('#accdetail');clear(box);box.classList.remove('hide');
  const line=(label,val)=>{const p=document.createElement('div');const b=document.createElement('b');b.textContent=label+' ';p.appendChild(b);p.appendChild(document.createTextNode(val));box.appendChild(p);};
  const a=d.account||{};line('Account',(a.email||'—')+(a.handle?' · @'+a.handle:'')+' · '+(a.status||'active')+' · joined '+fmt(a.created_at)+' · last login '+fmt(a.last_login)+' · id '+id);
  line('This month','listened '+hms(d.listening.seconds)+' ('+d.listening.plays+' plays) · hosted '+hms(d.hosting.seconds)+' ('+d.hosting.plays+' plays, '+d.hosting.removedRecordings+' removed recordings)');
  line('Room',d.room?((d.room.live?'live':'dark')+' · '+(d.room.title||'untitled')+' · last seen '+fmt(d.room.last_seen)):'none');
  line('Sets',d.sets.length?d.sets.map(x=>(x.title||x.id)+' ('+x.status+')').join(', '):'none');
  line('Reports',d.reportsAgainst.length+' about their room ('+d.reportsAgainst.filter(r=>!r.resolved).length+' open) · '+d.reportsFiled+' filed by them');
  line('Admin history',d.adminActions.length?d.adminActions.map(x=>fmt(x.ts)+' '+x.action+' by '+x.by_email).join(' · '):'none');
  box.appendChild(btn('Close','act',()=>box.classList.add('hide')));}
$('#accq').onchange=()=>{accOffset=0;loadUsers();};$('#accprev').onclick=()=>{accOffset=Math.max(0,accOffset-100);loadUsers();};$('#accnext').onclick=()=>{accOffset+=100;loadUsers();};
async function loadHealth(){const h=await api('/api/health');const w=$('#hhead');clear(w);
  const mk=(label,val)=>{const sp=document.createElement('span');sp.className='stat';sp.appendChild(document.createTextNode(label+' '));const b=document.createElement('b');b.textContent=val;sp.appendChild(b);return sp;};
  const c=h.catalogue;w.appendChild(mk('Live rooms',h.liveRooms));w.appendChild(mk('Open reports',h.openReports));w.appendChild(mk('Open notices',h.openNotices));
  // Bugs are part of the morning look: open reports, crash signatures that are NEW today, joins that failed.
  const g=h.bugs||{};const bl=document.createElement('div');bl.className='bar';bl.style.width='100%';bl.style.margin='0';
  const link=(label,val,kind,hot)=>{const sp=mk(label,val);if(hot&&val>0)sp.querySelector('b').className='err';const b=document.createElement('button');b.className='link';b.appendChild(sp);b.addEventListener('click',()=>showBugs(kind));return b;};
  bl.appendChild(link('Open bugs',g.open||0,'',false));bl.appendChild(link('New crash signatures (24 h)',g.newCrashSignatures24h||0,'crash',true));bl.appendChild(link('Crashes (24 h)',g.crashes24h||0,'crash',false));
  bl.appendChild(link('Join failures (24 h)',g.joinHealth24h||0,'join-health',true));bl.appendChild(link('User reports (24 h)',g.users24h||0,'user',false));w.appendChild(bl);
  w.appendChild(mk('Identified',c.identified+' / '+c.tracks));w.appendChild(mk('Needs review',c.review));w.appendChild(mk('Labelled recordings',c.labelled));w.appendChild(mk('Ledger rows',h.ledger.rows+(h.ledger.oldestPeriod?' since '+h.ledger.oldestPeriod:'')));
  const bars='▁▂▃▄▅▆▇█';const spark=(f)=>{const m=Math.max(1,...h.days.map(f));return h.days.map(d=>bars[Math.min(7,Math.floor(f(d)/m*7.999))]).join('');};
  $('#hdays').textContent='Last 30 days\\nheard       '+spark(d=>d.seconds)+'\\nlisteners   '+spark(d=>d.listeners)+'\\nnew tracks  '+spark(d=>d.newTracks)+'\\nrejects     '+spark(d=>d.rejects)+'\\n\\n'+h.days.slice(-7).map(d=>d.day+'  '+hms(d.seconds)+' heard · '+d.plays+' plays · '+d.listeners+' listeners · '+d.newTracks+' new tracks · '+d.rejects+' rejects').join('\\n');}
async function loadLive(){const {rooms}=await api('/api/rooms');const rb=$('#rmbody');clear(rb);if(!rooms.length)rb.appendChild(emptyRow('No rooms.'));
  for(const r of rooms){const tr=document.createElement('tr');tr.appendChild(cell(r.handle?'@'+r.handle:r.host_id));tr.appendChild(cell(r.title||'—'));tr.appendChild(cell(r.live?'live':'dark',r.live?'':'muted'));tr.appendChild(cell(r.listeners,'num'));tr.appendChild(cell([r.np_artist,r.np_title].filter(Boolean).join(' – '),'muted'));tr.appendChild(cell(fmt(r.last_seen),'muted'));
    const td=document.createElement('td');if(r.live)td.appendChild(btn('Unlist','act danger',async()=>{if(!confirm('Take @'+(r.handle||r.host_id)+' off the public directory? (Banning the host ends the session itself.)'))return;const x=await post('/api/rooms/unlist',{hostId:r.host_id});if(x.ok)loadLive();else alert('Failed: '+(x.error||''));}));tr.appendChild(td);rb.appendChild(tr);}
  const st=$('#setstate').value;const {sets}=await api('/api/sets'+(st?'?status='+st:''));const sb=$('#stbody');clear(sb);if(!sets.length)sb.appendChild(emptyRow('No sets.'));
  for(const x of sets){const tr=document.createElement('tr');const tt=cell(x.title||x.id);const s2=document.createElement('span');s2.className='sub';s2.textContent=fmt(x.created_at);tt.appendChild(s2);tr.appendChild(tt);
    tr.appendChild(cell(x.handle?'@'+x.handle:x.host_id,'muted'));tr.appendChild(cell(x.status));tr.appendChild(cell(hms(x.duration/1000),'num'));
    const tl=document.createElement('td');tl.className='muted';const known=x.tracks.filter(t=>t.isrc).length;tl.textContent=known+' of '+x.tracks.length+' identified · '+x.tracks.slice(0,4).map(t=>(t.artist?t.artist+' – ':'')+(t.title||t.videoId)+(t.isrc?' ['+t.isrc+']':'')).join(' · ')+(x.tracks.length>4?' …':'');tr.appendChild(tl);
    const td=document.createElement('td');if(x.status==='published')td.appendChild(btn('Unpublish','act danger',async()=>{if(!confirm('Take "'+(x.title||x.id)+'" off public surfaces? It goes back to the host\\'s drafts.'))return;const r=await post('/api/sets/unpublish',{id:x.id});if(r.ok)loadLive();else alert('Failed: '+(r.error||''));}));tr.appendChild(td);sb.appendChild(tr);}}
$('#setstate').onchange=loadLive;
// ---- Bugs: user reports, crash logs and join-health reports (bug_reports) ----
function showTab(t){document.querySelector('.tabs button[data-t='+t+']').click();}
function showBugs(kind){$('#bstate').value='open';$('#bkind').value=kind||'';$('#bsig').value='';$('#bver').value='';showTab('bugs');}
function platLabel(mobile,ua){ua=ua||'';const os=ua.includes('iPhone')||ua.includes('iPad')?'iOS':ua.includes('Android')?'Android':ua.includes('Mac OS X')?'macOS':ua.includes('Windows')?'Windows':ua.includes('Linux')?'Linux':'';
  const br=ua.includes('Firefox/')?'Firefox':ua.includes('Edg/')?'Edge':ua.includes('Chrome/')||ua.includes('CriOS/')?'Chrome':ua.includes('Safari/')?'Safari':'';return (mobile?'mobile':'desktop')+(os||br?' · '+[os,br].filter(Boolean).join(' '):'');}
function stamp(ms){ms=Math.max(0,Math.round(ms||0));return String(Math.floor(ms/60000)).padStart(2,'0')+':'+String(Math.floor(ms%60000/1000)).padStart(2,'0')+'.'+String(ms%1000).padStart(3,'0');}
const HOT=['error','reject','crash','worklet','console.error','decode-crash','join'];
let bugCursor=null;
function bugQuery(){const p=new URLSearchParams();p.set('state',$('#bstate').value);
  for(const [k,id] of [['kind','#bkind'],['platform','#bplat'],['account','#bacct'],['version','#bver'],['signature','#bsig']]){const v=$(id).value.trim();if(v)p.set(k,v);}return p;}
async function loadBugs(more){if(!more){bugCursor=null;loadBugSide();}
  const p=bugQuery();if(more&&bugCursor)p.set('cursor',bugCursor);
  const {reports,next}=await api('/api/bugs?'+p.toString());bugCursor=next;$('#bmore').disabled=!next;
  const tb=$('#bbody');if(!more)clear(tb);if(!reports.length&&!more){tb.appendChild(emptyRow('Nothing matches.'));return;}
  for(const r of reports){const tr=document.createElement('tr');tr.appendChild(cell(fmt(r.created_at),'muted'));
    const k=cell(r.kind);if(r.kind!=='user')k.className='err';tr.appendChild(k);
    tr.appendChild(cell((r.version||'').slice(0,12),'id'));tr.appendChild(cell(platLabel(r.mobile,r.ua),'muted'));
    tr.appendChild(cell(r.account_id?(r.handle?'@'+r.handle:r.account_id.slice(0,8)+'…'):'—','muted'));
    const what=cell(r.description||'(no description)');if(r.signature){const s=document.createElement('span');s.className='sub';s.textContent=r.signature;what.appendChild(s);}tr.appendChild(what);
    tr.appendChild(cell(r.resolved?'resolved':'open',r.resolved?'muted':''));
    const td=document.createElement('td');td.appendChild(btn('Open','act',()=>bugDetail(r.id)));tr.appendChild(td);tb.appendChild(tr);}}
async function loadBugSide(){
  api('/api/bugs/builds').then(({builds,daily})=>{const days=[];for(let i=13;i>=0;i--)days.push(new Date(Date.now()-i*86400000).toISOString().slice(0,10));
    const bars='▁▂▃▄▅▆▇█';const row=k=>{const v=days.map(d=>daily.filter(x=>x.day===d&&(!k||x.kind===k)).reduce((s,x)=>s+x.n,0));const m=Math.max(1,...v);return v.map(n=>n?bars[Math.min(7,Math.floor(n/m*7.999))]:'·').join('')+'  '+v.reduce((a,b)=>a+b,0);};
    $('#bdaily').textContent='per day      '+days[0].slice(5)+' to '+days[13].slice(5)+'\\nall          '+row(null)+'\\nuser         '+row('user')+'\\ncrash        '+row('crash')+'\\njoin-health  '+row('join-health');
    // A spike: a build reporting at twice (or more) the median rate of the OTHER builds in view.
    const rate=b=>b.n/Math.max(1,Math.min(14,(Date.now()-b.first)/86400000));
    const medOthers=b=>{const o=builds.filter(x=>x!==b).map(rate).sort((x,y)=>x-y);return o.length?o[Math.floor(o.length/2)]:Infinity;};
    const tb=$('#bbbody');clear(tb);if(!builds.length){tb.appendChild(emptyRow('No reports in 14 days.'));return;}
    for(const b of builds){const tr=document.createElement('tr');const v=cell(b.version,'id');const r=rate(b);
      if(b.n>=3&&r>=2*medOthers(b)){const t=document.createElement('span');t.className='tag bad';t.textContent='spike';v.appendChild(t);}tr.appendChild(v);
      tr.appendChild(cell(fmt(b.first),'muted'));for(const x of [b.n,b.user,b.crash,b.join_health,b.open])tr.appendChild(cell(x,'num'));tr.appendChild(cell(r.toFixed(1),'num'));
      const td=document.createElement('td');td.appendChild(btn('Show','act',()=>{$('#bver').value=b.version;$('#bstate').value='all';loadBugs(false);}));tr.appendChild(td);tb.appendChild(tr);}});
  api('/api/bugs/crashes').then(({crashes})=>{const tb=$('#bcbody');clear(tb);if(!crashes.length){tb.appendChild(emptyRow('No crashes in 30 days.'));return;}
    for(const c of crashes){const tr=document.createElement('tr');const sg=cell(c.signature,'id');if(Date.now()-c.first<86400000){const t=document.createElement('span');t.className='tag bad';t.textContent='new';sg.appendChild(t);}tr.appendChild(sg);
      tr.appendChild(cell(c.sample||''));tr.appendChild(cell(c.n,'num'));tr.appendChild(cell(c.open,'num'));
      const fl=cell(fmt(c.first),'muted');const s=document.createElement('span');s.className='sub';s.textContent=fmt(c.last);fl.appendChild(s);tr.appendChild(fl);
      tr.appendChild(cell(c.builds+': '+(c.versions||'').split(',').map(x=>x.slice(0,8)).join(', '),'muted'));
      const td=document.createElement('td');td.style.whiteSpace='nowrap';
      td.appendChild(btn('List','act',()=>{$('#bkind').value='crash';$('#bsig').value=c.signature;$('#bstate').value='all';loadBugs(false);}));
      if(c.open){td.appendChild(document.createTextNode(' '));td.appendChild(btn('Resolve all','act',async()=>{const n=prompt('Resolve all '+c.open+' open report(s) of '+c.signature+'. Note (e.g. the fix build):','');if(n===null)return;const r=await post('/api/bugs/resolve-signature',{signature:c.signature,note:n});if(r.ok)loadBugs(false);else alert('Failed: '+(r.error||''));}));}
      tr.appendChild(td);tb.appendChild(tr);}});}
async function bugDetail(id){const res=await api('/api/bugs/one?id='+encodeURIComponent(id));const r=res.report;if(!r){alert('Not found');return;}
  const box=$('#bdetail');clear(box);box.classList.remove('hide');
  const line=(label,val,cls)=>{const p=document.createElement('div');const b=document.createElement('b');b.textContent=label+' ';p.appendChild(b);const sp=document.createElement('span');if(cls)sp.className=cls;sp.textContent=val==null?'':String(val);p.appendChild(sp);box.appendChild(p);return p;};
  const h=document.createElement('h4');h.style.marginTop='0';h.textContent=(r.kind==='user'?'User report':r.kind==='crash'?'Crash':'Join health')+' · '+fmt(r.created_at);box.appendChild(h);
  line('Build',r.version,'rec');line('Id',r.id,'id');
  if(r.signature){const p=line('Signature',r.signature,'rec');p.appendChild(document.createTextNode(' '));p.appendChild(btn('All with this signature','act',()=>{$('#bsig').value=r.signature;$('#bkind').value='';$('#bstate').value='all';loadBugs(false);}));}
  line(r.kind==='user'?'Their words':'Message',r.description||'—');
  let plat={};try{plat=JSON.parse(r.platform||'{}');}catch(e){}
  line('Platform',platLabel(plat.mobile,plat.ua)+' · '+Object.entries(plat).filter(([k])=>k!=='ua').map(([k,v])=>k+' '+v).join(' · '));
  if(plat.ua)line('User agent',plat.ua,'muted');
  line('Route',r.url||'—','rec');
  if(r.account_id){const p=line('Account',(r.email||'')+(r.handle?' @'+r.handle:'')+' · '+r.account_id);p.appendChild(document.createTextNode(' '));p.appendChild(btn('Account detail','act',()=>{showTab('users');accountDetail(r.account_id);}));}
  else line('Account','anonymous','muted');
  line('State',r.resolved?('resolved '+fmt(r.resolved_at)+' by '+(r.resolved_by||'?')):(r.resolved_by?'open (reopened by '+r.resolved_by+')':'open'));
  if(r.resolve_note)line('Note',r.resolve_note);
  const acts=document.createElement('div');acts.className='bar';acts.style.marginTop='8px';
  acts.appendChild(btn(r.resolved?'Reopen':'Resolve','act',async()=>{const n=prompt((r.resolved?'Reopen':'Resolve')+' this report. Note:','');if(n===null)return;const x=await post('/api/bugs/resolve',{id:r.id,resolved:!r.resolved,note:n});if(x.ok){bugDetail(r.id);loadBugs(false);}else alert('Failed: '+(x.error||''));}));
  acts.appendChild(btn('Close','act',()=>box.classList.add('hide')));box.appendChild(acts);
  // The Settings-debug sections (engine / session / device), as they read on the device.
  let secs=null;try{secs=JSON.parse(r.snapshot||'[]');}catch(e){}
  if(!Array.isArray(secs)){const h4=document.createElement('h4');h4.textContent='Snapshot (truncated, raw)';box.appendChild(h4);const pre=document.createElement('pre');pre.className='raw';pre.textContent=r.snapshot||'';box.appendChild(pre);}
  else for(const sec of secs){const d=document.createElement('details');d.open=secs.length<=4;const sm=document.createElement('summary');sm.textContent=(sec.title||'Section')+' ('+((sec.rows||[]).length)+')';d.appendChild(sm);
    const t=document.createElement('table');t.className='kv';const tb=document.createElement('tbody');for(const row of (sec.rows||[])){const tr=document.createElement('tr');tr.appendChild(cell(row[0]));tr.appendChild(cell(row[1],'rec'));tb.appendChild(tr);}t.appendChild(tb);d.appendChild(t);box.appendChild(d);}
  // The flight recorder: what the app did leading up to the report, oldest first.
  let ev=null;try{ev=JSON.parse(r.events||'[]');}catch(e){}
  const h5=document.createElement('h4');h5.textContent='Flight recorder'+(Array.isArray(ev)?' ('+ev.length+' events; the right column is time before the last one)':' (truncated, raw)');box.appendChild(h5);
  if(!Array.isArray(ev)){const pre=document.createElement('pre');pre.className='raw';pre.textContent=r.events||'';box.appendChild(pre);}
  else if(ev.length){const end=ev[ev.length-1].t||0;const wrap=document.createElement('div');wrap.style.maxHeight='420px';wrap.style.overflow='auto';const t=document.createElement('table');t.className='kv tl';const tb=document.createElement('tbody');
    for(const e of ev){const tr=document.createElement('tr');const ch=String(e.ch||'');const rest=Object.entries(e).filter(([k])=>k!=='t'&&k!=='ch').map(([k,v])=>k+'='+(typeof v==='string'?v:JSON.stringify(v))).join(' ');
      tr.appendChild(cell(stamp(e.t),'id'));const c=cell(ch,'rec');if(HOT.some(x=>ch.startsWith(x)))c.className='rec err';tr.appendChild(c);tr.appendChild(cell(rest,'muted'));tr.appendChild(cell('-'+((end-(e.t||0))/1000).toFixed(1)+' s','id'));tb.appendChild(tr);}
    t.appendChild(tb);wrap.appendChild(t);box.appendChild(wrap);}
  if(r.stem_trace){const h6=document.createElement('h4');h6.textContent='Stem trace';box.appendChild(h6);const pre=document.createElement('pre');pre.className='raw';pre.textContent=r.stem_trace;box.appendChild(pre);}
  box.scrollIntoView({block:'start'});}
for(const id of ['#bstate','#bkind','#bplat','#bacct','#bver','#bsig'])$(id).onchange=()=>loadBugs(false);
$('#bmore').onclick=()=>loadBugs(true);
$('#bclear').onclick=()=>{for(const id of ['#bkind','#bplat','#bacct','#bver','#bsig'])$(id).value='';$('#bstate').value='open';loadBugs(false);};
async function delUser(id,label){if(!confirm('Delete account '+label+'? Removes their sessions, connections and syncs. Cannot be undone.'))return;const r=await api('/api/user/delete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userId:id})});if(r.ok){alert('Deleted');loadUsers();}else alert('Failed: '+(r.error||''));}
async function setStatus(id,status,label){if(status==='banned'&&!confirm('Ban '+label+'? They are locked out everywhere and their sessions are dropped.'))return;const r=await api('/api/user/status',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userId:id,status})});if(r.ok){alert(status==='banned'?'Banned':'Reactivated');}else alert('Failed: '+(r.error||''));}
function parseId(s){s=(s||'').trim();if(/^[\\w-]{11}$/.test(s))return s;try{const u=new URL(s);if(u.hostname==='youtu.be')return u.pathname.slice(1,12);const v=u.searchParams.get('v');if(v)return v;const m=u.pathname.match(/\\/(?:shorts|embed|v|live)\\/([\\w-]{11})/);if(m)return m[1];}catch(e){}return null;}
const fmtMB=b=>(b/1048576).toFixed(1)+' MB';
async function loadStorage(){$('#storageout').textContent='Loading…';const s=await api('/api/storage');const tot=s.audio.bytes+s.meta.bytes+s.stems.bytes;
  const models=Object.entries(s.stemModels||{}).map(([k,v])=>k+' '+v.count+' ('+fmtMB(v.bytes)+')').join(', ');
  const out=$('#storageout');clear(out);out.appendChild(document.createTextNode('R2: '+fmtMB(tot)+' total · audio '+s.audio.count+' ('+fmtMB(s.audio.bytes)+') · stems '+s.stems.count+' ('+fmtMB(s.stems.bytes)+(models?': '+models:'')+') · meta '+s.meta.count+' '));
  for(const m of Object.keys(s.stemModels||{})){out.appendChild(btn('Purge '+m+' stems','act danger',async()=>{const c=prompt('Delete every cached stem made by "'+m+'"? Tracks re-separate on next use. Type the model name to confirm:','');if(c!==m)return;const r=await post('/api/storage/purge-stems',{model:m,confirm:c});if(r.ok){alert('Deleted '+r.deleted+' objects ('+fmtMB(r.bytes)+')');loadStorage();}else alert('Failed: '+(r.error||''));}));out.appendChild(document.createTextNode(' '));}}
document.querySelectorAll('.tabs button').forEach(b=>b.onclick=()=>{document.querySelectorAll('.tabs button').forEach(x=>x.classList.toggle('on',x===b));
  ['community','takedowns','reports','users','usage','audit','identify','health','live','bugs'].forEach(s=>$('#'+s).classList.toggle('hide',s!==b.dataset.t));
  if(b.dataset.t==='health')loadHealth();if(b.dataset.t==='bugs')loadBugs(false);if(b.dataset.t==='live')loadLive();
  if(b.dataset.t==='identify')loadIdent();
  if(b.dataset.t==='audit')loadAudit(false);
  if(b.dataset.t==='takedowns')loadTakedowns();if(b.dataset.t==='reports')loadReports();if(b.dataset.t==='users')loadUsers();if(b.dataset.t==='usage')loadPeriods();});
$('#period').onchange=loadUsage;
$('#ulive').onchange=loadUsage;
$('#ucompact').onclick=async()=>{const period=$('#period').value;if(!confirm('Compact '+period+'? Its raw per-play rows are rolled into monthly totals and deleted. The closed report stays the record; anomaly review and a fresh live recompute of this month are no longer possible.'))return;
  const r=await post('/api/usage/compact',{period});if(r.ok)alert('Rolled '+r.deleted+' rows into '+r.rolledUp+' totals');else alert('Failed: '+(r.error||''));loadUsage();};
$('#lenrich').onclick=async()=>{$('#lenrich').disabled=true;$('#lcov').textContent='Looking up labels…';const r=await post('/api/labels/enrich',{limit:15});$('#lenrich').disabled=false;$('#lcov').textContent='Checked '+r.checked+', found '+r.filled+' labels';loadUsage();};
async function loadAnomalies(){const period=$('#period').value;const a=await api('/api/usage/anomalies?period='+period);
  // A text sparkline of heard time per day: a spike is the first thing a fake stream looks like.
  const max=Math.max(1,...a.daily.map(d=>d.seconds));const bars='▁▂▃▄▅▆▇█';
  $('#anomdaily').textContent=a.daily.length?('Heard per day  '+a.daily.map(d=>bars[Math.min(7,Math.floor(d.seconds/max*7.999))]).join('')+'\\n'+a.daily.map(d=>d.day.slice(8)+' '+hms(d.seconds)+' · '+d.plays+' plays · '+d.listeners+' listeners').join('\\n')):'No usage this month.';
  const box=$('#anombody');clear(box);
  const section=(title,rows,cols,empty)=>{const h=document.createElement('b');h.textContent=title;box.appendChild(h);
    if(!rows.length){const p=document.createElement('div');p.className='muted';p.style.margin='4px 0 10px';p.textContent=empty;box.appendChild(p);return;}
    const t=document.createElement('table');t.style.marginBottom='12px';const tb=document.createElement('tbody');for(const r of rows){const tr=document.createElement('tr');for(const c of cols)tr.appendChild(cell(c(r)));tb.appendChild(tr);}t.appendChild(tb);box.appendChild(t);};
  section('Rejected deltas',a.rejects,[r=>r.day,r=>r.reason,r=>r.n],'None: every delta carried a valid token and stayed under the caps.');
  section('Listeners over 12 h in a day',a.heavyListeners,[r=>r.day,r=>r.listener,r=>hms(r.seconds),r=>r.tracks+' tracks'],'None.');
  section('Tracks heard mostly by one listener',a.concentrated,[r=>r.title||r.videoId,r=>r.isrc||'',r=>hms(r.seconds),r=>Math.round(r.topShare*100)+'% from '+r.topListener],'None.');}
$('#anom').addEventListener('toggle',()=>{if($('#anom').open)loadAnomalies();});
$('#uclose').onclick=async()=>{const period=$('#period').value;const reissue=$('#uclose').textContent!=='Close month';
  const reason=reissue?prompt('Reissue '+period+' as a new version. Why? (kept with the report)',''):'';if(reissue&&!reason)return;
  if(!reissue&&!confirm('Close '+period+'? Its report is frozen as the report of record (JSON, CSV and DSRF files with SHA-256s).'))return;
  const r=await post('/api/usage/close',{period,reason});if(r.ok){alert('Closed '+period+' v'+r.version);loadUsage();}else alert('Failed: '+(r.error||''));};
const post=(p,b)=>api(p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});
async function loadIdent(){const st=$('#istate').value;const {queue}=await api('/api/ident/queue'+(st?'?state='+st:''));
  const tb=$('#ibody');clear(tb);if(!queue.length){tb.appendChild(emptyRow('Nothing waiting: every catalogue track has a recording or a decision.'));return;}
  for(const q of queue){const tr=document.createElement('tr');
    const tdu=cell(q.title||'—');const s=document.createElement('span');s.className='sub';s.textContent=(q.artist||'')+' · '+q.videoId+(q.duration?' · '+hms(q.duration):'');tdu.appendChild(s);tr.appendChild(tdu);
    tr.appendChild(cell(q.heard?hms(q.heard):'','num'));tr.appendChild(cell(q.plays,'num'));
    tr.appendChild(cell(q.state==='review'?'review '+Math.round((q.confidence||0)*100)+'%':q.state==='none'?'no match':'never checked','muted'));
    const tdc=document.createElement('td');
    (q.candidates||[]).slice(0,4).forEach((c,i)=>{const d=document.createElement('div');d.style.marginBottom='4px';
      const t=document.createElement('span');t.className='rec';t.textContent=c.isrc+' ';d.appendChild(t);
      d.appendChild(document.createTextNode((c.artist||'?')+' – '+c.title+(c.duration?' ('+hms(c.duration)+')':'')+(c.label?' · '+c.label:'')+' · '+c.source+' '+Math.round((c.evidence||0)*100)+'% '));
      d.appendChild(btn('Accept','act',()=>identSet({videoId:q.videoId,candidate:i},'Accept '+c.isrc+' for '+q.videoId+'?')));tdc.appendChild(d);});
    tr.appendChild(tdc);
    const tda=document.createElement('td');tda.style.whiteSpace='nowrap';
    tda.appendChild(btn('Run','act',async()=>{const r=await post('/api/ident/run',{videoId:q.videoId});$('#iout').textContent=q.videoId+': '+(r.decision||r.error)+(r.isrc?' '+r.isrc:'');loadIdent();}));tda.appendChild(document.createTextNode(' '));
    tda.appendChild(btn('ISRC…','act',()=>{const v=prompt('ISRC for '+q.videoId+' ('+q.title+'):','');if(v)identSet({videoId:q.videoId,isrc:v,title:q.title,artist:q.artist});}));tda.appendChild(document.createTextNode(' '));
    tda.appendChild(btn('Original','act',()=>identSet({videoId:q.videoId,kind:'original'},'Mark '+q.videoId+' as an original upload with no catalogue recording?')));tda.appendChild(document.createTextNode(' '));
    tda.appendChild(btn('Mix','act',()=>identSet({videoId:q.videoId,kind:'mix'},'Mark '+q.videoId+' as a DJ mix (many recordings, not one)?')));
    tr.appendChild(tda);tb.appendChild(tr);}}
async function identSet(body,ask){if(ask&&!confirm(ask))return;const r=await post('/api/ident/set',body);if(r.ok){$('#iout').textContent='Saved '+(r.isrc||body.kind||'')+(r.purged?' (taken-down recording: upload purged)':'');loadIdent();stats();}else alert('Failed: '+(r.error||''));}
$('#istate').onchange=loadIdent;
$('#ibatch').onclick=async()=>{$('#ibatch').disabled=true;$('#iout').textContent='Identifying… (about 3 s a track)';const r=await post('/api/ident/batch',{limit:8});$('#ibatch').disabled=false;
  const n=(r.results||[]).length,ok=(r.results||[]).filter(x=>x.decision==='isrc').length,rv=(r.results||[]).filter(x=>x.decision==='review').length;$('#iout').textContent=n+' checked: '+ok+' identified, '+rv+' for review';loadIdent();stats();};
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
