let appData={events:[],classes:[],weekTasks:[],hiddenExternalUids:[]};
const TIMEEDIT_COLOR='#a78bfa';
function toInputDate(d) {
  const dt = new Date(d);
  const y  = dt.getFullYear();
  const m  = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function toInputTime(d) {
  const dt = new Date(d);
  return dt.toTimeString().slice(0,5);
}

function icsUnescape(value = '') {
  return String(value)
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function icsDateToLocal(value) {
  if (!value) return null;
  const v = value.trim();
  if (/^\d{8}$/.test(v)) {
    return `${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}T00:00`;
  }
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/);
  if (!m) return null;
  if (m[7]) {
    const d = new Date(Date.UTC(+m[1], +m[2]-1, +m[3], +m[4], +m[5], +(m[6] || 0)));
    return `${toInputDate(d)}T${toInputTime(d)}`;
  }
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
}

function parseICS(text) {
  const unfolded = String(text || '').replace(/\r?\n[ \t]/g, '');
  const blocks = unfolded.split(/BEGIN:VEVENT\r?\n/i).slice(1);
  const events = [];

  blocks.forEach((block, idx) => {
    const body = block.split(/END:VEVENT/i)[0] || '';
    const lines = body.split(/\r?\n/);
    const props = {};
    lines.forEach(line => {
      // TimeEdit's CN="course: Vaknaam" bevat een dubbele punt in quotes.
      // Gebruik de eerste dubbele punt buiten de aanhalingstekens.
      let colon = -1;
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '"') inQuotes = !inQuotes;
        if (line[i] === ':' && !inQuotes) { colon = i; break; }
      }
      if (colon < 0) return;
      const left = line.slice(0, colon);
      const key = left.split(';')[0].toUpperCase();
      const value = line.slice(colon + 1);
      if (!props[key]) props[key] = [];
      props[key].push({ left, value });
    });

    const start = icsDateToLocal(props.DTSTART?.[0]?.value);
    if (!start) return;
    const end = icsDateToLocal(props.DTEND?.[0]?.value) || start;
    const uid = icsUnescape(props.UID?.[0]?.value || `timeedit-${idx}-${start}`);
    const title = icsUnescape(props.SUMMARY?.[0]?.value || 'VUB les');
    const location = icsUnescape(props.LOCATION?.[0]?.value || '');
    const description = icsUnescape(props.DESCRIPTION?.[0]?.value || '');
    const courseNames = [...new Set((props.ATTENDEE || [])
      .map(att => {
        const match = att.left.match(/CN="course:\s*([^"]+)"/i);
        return match ? icsUnescape(match[1]).replace(/\s*\(\d{4}\)\s*$/, '').trim() : '';
      })
      .filter(Boolean))];

    events.push({
      id: 'timeedit_' + btoa(unescape(encodeURIComponent(uid))).replace(/[^a-zA-Z0-9]/g,'').slice(0,32) + '_' + idx,
      uid,
      title,
      location,
      description,
      courseNames,
      start,
      end,
      type: 'VUB-les',
      status: 'Gepland',
      priority: 'Normaal',
      _external: true,
      source: 'VUB TimeEdit'
    });
  });

  return events.sort((a,b) => new Date(a.start) - new Date(b.start));
}

function normalizeStudyName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\(\s*\d{4}\s*\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function timeEditCourseMatchScore(courseName, className) {
  const course = normalizeStudyName(courseName);
  const cls = normalizeStudyName(className);
  if (!course || !cls) return 0;
  if (course === cls) return 1000;

  const families = [
    { hit: course.includes('bachelorproef'), cls: c => c.includes('bachelorproef') || c.includes('bachelerproef') },
    { hit: course.includes('business management'), cls: c => c.includes('business management') || c.includes('business managment') },
    { hit: course.includes('pneuma') || course.includes('hydraulica'), cls: c => c.includes('pneuma') || c.includes('hydraulica') || c.includes('hydrolica') },
    { hit: course.includes('energieconversie'), cls: c => c.includes('energieconversie') },
    { hit: course.includes('aerodynamica'), cls: c => c.includes('aerodynamica') },
    { hit: course.includes('sterkteleer'), cls: c => c.includes('sterkteleer') },
    { hit: course.includes('wiskunde') && course.includes('signalen'), cls: c => c.includes('wiskunde') && c.includes('signalen') },
    { hit: course.includes('systeemtheorie') || course.includes('controletheorie'), cls: c => c.includes('systeem') || c.includes('controle') || c.includes('regeltechniek') }
  ];
  for (const family of families) {
    if (family.hit && family.cls(cls)) return 900;
  }

  if (course.includes(cls) && cls.length >= 6) return 700 + Math.min(cls.length, 100);
  if (cls.includes(course) && course.length >= 6) return 700 + Math.min(course.length, 100);

  const courseWords = new Set(course.split(' ').filter(w => w.length >= 5));
  const clsWords = cls.split(' ').filter(w => w.length >= 5);
  const overlap = clsWords.filter(w => courseWords.has(w)).length;
  return overlap >= 2 ? 400 + overlap * 20 : 0;
}

function cleanTimeEditCourseName(name) {
  const raw = String(name || '').replace(/\s*\(\d{4}\)\s*$/, '').trim();
  const n = normalizeStudyName(raw);
  if (n.includes('systeemtheorie') || n.includes('controletheorie')) return 'Systeem- en controletheorie';
  if (n.includes('bachelorproef') && n.includes('elektromechanica')) return 'Bachelorproef';
  return raw || 'VUB-les';
}

function resolveTimeEditStudyBucket(ev) {
  // TimeEdit toont bij de werkcolleges soms alleen de groepscode in de titel.
  // 1018375BNR (ook _WP01/_WP02) hoort bij Pneumatiek en Hydraulica.
  const title = String(ev.title || '');
  const knownCourse = /\b1018375BNR(?:_WP\d+)?\b/i.test(title)
    ? 'Pneumatiek en Hydraulica'
    : null;
  const courses = [
    ...(knownCourse ? [knownCourse] : []),
    ...(Array.isArray(ev.courseNames) ? ev.courseNames : [])
  ];
  if (!courses.length) courses.push(title.replace(/^student group:\s*/i, ''));

  let best = null;
  courses.forEach(course => {
    appData.classes.forEach(cls => {
      const score = timeEditCourseMatchScore(course, cls.name);
      if (!best || score > best.score) best = { score, cls, course };
    });
  });

  if (best && best.score >= 400) {
    return { key: best.cls.id, name: best.cls.name, color: best.cls.color, classId: best.cls.id };
  }

  const fallbackCourse = courses[0] || 'VUB-les';
  const name = cleanTimeEditCourseName(fallbackCourse);
  return {
    key: '__timeedit__' + normalizeStudyName(name).replace(/\s+/g, '_'),
    name,
    color: TIMEEDIT_COLOR,
    classId: null
  };
}

function classById(id) { return appData.classes.find(c => c.id === id) || null; }

function isExcludedFromStudyStats(item) {
  if (!item) return false;
  const type = String(item.type || '').trim().toLowerCase();
  if (type === 'sport' || type === 'familie') return true;

  const cls = item.classId ? classById(item.classId) : null;
  const className = String(cls?.name || '').trim().toLowerCase();
  return className === 'sport' || className === 'familie';
}
const $=id=>document.getElementById(id);
let external=[], selected=new Set(), excluded=new Set(), items=[], days=[], frames=[], step=0,timer=null,rows=new Map(),lastTime=null,scale=5;
const ROW=48;
const reduced=window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const fmt=h=>{const m=Math.round(h*60);return Math.floor(m/60)+'u'+(m%60?' '+m%60+'min':'')};
const dayLabel=d=>new Date(d+'T12:00').toLocaleDateString('nl-BE',{weekday:'short',day:'numeric',month:'short',year:'numeric'});
const now=()=>new Date();
function privateClass(c){return ['sport','familie','persoonlijk','werk'].includes(normalizeStudyName(c?.name));}
function validate(data){if(!data||!Array.isArray(data.events)||!Array.isArray(data.classes))throw Error('Ongeldige agenda-backup');return {...data,weekTasks:Array.isArray(data.weekTasks)?data.weekTasks:[],hiddenExternalUids:Array.isArray(data.hiddenExternalUids)?data.hiddenExternalUids:[]};}
function loadLocal(){try{const raw=localStorage.getItem('studieAgenda_v2');if(!raw){$('source').textContent='Geen agenda op dit toestel. Open je JSON-backup.';return false;}appData=validate(JSON.parse(raw));$('source').textContent='Persoonlijke agenda op dit toestel geladen';return true;}catch(e){$('source').textContent='Agenda niet leesbaar: '+e.message;return false;}}
function build(){
 stop();const daily=new Map(),meta=new Map();const today=toInputDate(now()),limit=Date.now();
 function add(key,name,color,date,h,lesson=false){if(!date||date>today||!Number.isFinite(h)||h<=0)return;if(!meta.has(key))meta.set(key,{key,name,color:/^#[0-9a-f]{6}$/i.test(color||'')?color:'#a78bfa'});if(!daily.has(date))daily.set(date,new Map());const row=daily.get(date);const val=row.get(key)||[0,0];val[lesson?1:0]+=h;row.set(key,val);}
 function duration(key,name,color,start,end,lesson=false){let s=+new Date(start),e=+new Date(end);if(!Number.isFinite(s)||!Number.isFinite(e)||e>limit||e<=s)return;while(s<e){const d=new Date(s);d.setHours(24,0,0,0);const next=Math.min(+d,e);if(next<=s)break;add(key,name,color,toInputDate(new Date(s)),(next-s)/3600000,lesson);s=next;}}
 function clsFor(t){const c=classById(t.classId);if(isExcludedFromStudyStats(t)||privateClass(c))return null;return c||{id:'__none__',name:'Zonder klasse',color:'#94a3b8'};}
 appData.events.forEach(e=>{if(e.status!=='Afgewerkt'||!['Studieblok','Les','Taak','Evenement','Andere'].includes(e.type)||!e.end)return;const c=clsFor(e);if(c)duration(c.id,c.name,c.color,e.start,e.end);});
 appData.weekTasks.forEach(t=>{if(!t.done)return;const c=clsFor(t);if(!c)return;const d=new Date(t.scheduledStart||t.completedAt||(t.weekStart+'T12:00'));if(Number.isFinite(+d))add(c.id,c.name,c.color,toInputDate(d),Number(t.plannedHours||0));});
 const hidden=new Set(appData.hiddenExternalUids),seen=new Set();
 if($('lessons').checked)external.forEach(e=>{if(hidden.has(e.uid)||seen.has(e.uid))return;seen.add(e.uid);const b=resolveTimeEditStudyBucket(e);if(b?.key&&!privateClass(b)&&!isExcludedFromStudyStats(b))duration(b.key,b.name,b.color,e.start,e.end,true);});
 items=[...meta.values()];selected=new Set(items.filter(x=>!excluded.has(x.key)).map(x=>x.key));days=[];frames=[{}];const first=[...daily.keys()].sort()[0];if(first){const running={};for(let d=new Date(first+'T12:00');toInputDate(d)<=today;d.setDate(d.getDate()+1)){const day=toInputDate(d);days.push(day);(daily.get(day)||new Map()).forEach((v,k)=>{const a=running[k]||[0,0];running[k]=[a[0]+v[0],a[1]+v[1]];});frames.push({...running});}}
 items.sort((a,b)=>sum(frames.at(-1),b.key)-sum(frames.at(-1),a.key)||a.name.localeCompare(b.name));$('day').max=days.length;$('first').textContent=first?dayLabel(first):'—';renderFilters();renderRows();show(days.length);
}
function sum(f,k){const v=f?.[k]||[0,0];return v[0]+v[1]}
function renderFilters(){const root=$('filters');root.replaceChildren();items.forEach(item=>{const label=document.createElement('label'),check=document.createElement('input'),dot=document.createElement('span');check.type='checkbox';check.checked=selected.has(item.key);dot.className='dot';dot.style.background=item.color;label.append(check,dot,document.createTextNode(item.name));root.append(label);check.onchange=()=>{if(check.checked){selected.add(item.key);excluded.delete(item.key)}else{selected.delete(item.key);excluded.add(item.key)}renderRows();show(step);};});}
function renderRows(){
 rows=new Map();$('bars').replaceChildren();
 const visible=items.filter(x=>selected.has(x.key));
 visible.forEach((item,i)=>{
  const row=document.createElement('div'),name=document.createElement('span'),track=document.createElement('div'),fill=document.createElement('div'),value=document.createElement('span');
  row.className='bar';name.className='name';name.textContent=item.name;track.className='track';fill.className='fill';fill.style.background=item.color;value.className='value';
  track.append(fill);row.append(name,track,value);$('bars').append(row);
  rows.set(item.key,{row,fill,value,y:i*ROW});
 });
 $('bars').style.height=(visible.length*ROW)+'px';
 $('empty').hidden=rows.size>0;
}
function interpolate(k,n){
 const a=Math.floor(n),b=Math.min(days.length,a+1),t=n-a;
 const v=frames[a]?.[k]||[0,0],w=frames[b]?.[k]||[0,0];
 return [v[0]+(w[0]-v[0])*t,v[1]+(w[1]-v[1])*t];
}
function show(n,dt=0){
 step=Math.min(days.length,Math.max(0,Number(n)||0));
 const values=[...rows.keys()].map(k=>{const v=interpolate(k,step);return {k,v,h:v[0]+v[1]};});
 values.sort((a,b)=>b.h-a.h||rows.get(a.k).y-rows.get(b.k).y||a.k.localeCompare(b.k));
 let own=0,lesson=0,gain=0;
 const target=Math.max(2,(values[0]?.h||0)*1.12);
 const ease=dt>0&&!reduced?1-Math.exp(-dt/105):1;
 scale=Math.max(target,scale+(target-scale)*ease);
 // Interpolated values and positions are rendered every animation frame.
 values.forEach((item,i)=>{
  const r=rows.get(item.k);own+=item.v[0];lesson+=item.v[1];
  gain+=item.h-sum(frames[Math.max(0,Math.ceil(step)-1)],item.k);
  r.y+=(i*ROW-r.y)*ease;
  r.row.style.transform='translateY('+r.y+'px)';
  r.fill.style.width=(100*item.h/scale)+'%';
  r.value.textContent=fmt(item.h);
 });
 for(let i=0;i<=4;i++)$('tick'+i).textContent=(scale*i/4).toLocaleString('nl-BE',{maximumFractionDigits:scale<20?1:0})+'u';
 const d=Math.min(days.length-1,Math.max(0,Math.ceil(step)-1));
 $('date').textContent=days.length?(step?dayLabel(days[d]):'Begin · '+dayLabel(days[0])):'—';
 $('total').textContent=fmt(own+lesson);
 $('split').textContent=fmt(own)+' eigen uren · '+fmt(lesson)+' lessen';
 $('gain').textContent='+'+fmt(Math.max(0,gain))+' deze dag';
 $('day').value=step;$('progress').textContent=Math.ceil(step)+' / '+days.length+' dagen';
}
function stop(){if(timer!==null){cancelAnimationFrame(timer);timer=null;}lastTime=null;$('play').textContent='▶ Afspelen';}
function play(){
 if(!days.length)return;
 if(step>=days.length){scale=2;show(0);}
 stop();$('play').textContent='⏸ Pauze';
 function tick(ts){
  const dt=lastTime===null?0:Math.min(100,ts-lastTime);lastTime=ts;
  const next=Math.min(days.length,step+dt*Number($('speed').value)/650);
  show(next,dt);
  if(next>=days.length){show(days.length);stop();return;}
  timer=requestAnimationFrame(tick);
 }
 timer=requestAnimationFrame(tick);
}
$('play').onclick=()=>timer===null?play():stop();$('reset').onclick=()=>{stop();scale=2;show(0);play();};$('end').onclick=()=>{stop();show(days.length);};$('day').oninput=e=>{stop();show(e.target.value);};$('speed').onchange=()=>{lastTime=null;};$('lessons').onchange=build;
$('all').onclick=()=>{items.forEach(x=>{selected.add(x.key);excluded.delete(x.key)});renderFilters();renderRows();show(step);};$('none').onclick=()=>{items.forEach(x=>excluded.add(x.key));selected.clear();renderFilters();renderRows();show(step);};
$('import').onchange=async e=>{try{const f=e.target.files[0];if(!f)return;const json=JSON.parse(await f.text());appData=validate(json.data||json);$('source').textContent='Backup geladen: '+f.name+' (alleen in deze pagina)';excluded.clear();build();}catch(err){$('source').textContent='Backup openen mislukt: '+err.message;}};
$('refresh').onclick=()=>{loadLocal();build();};
window.addEventListener('storage',e=>{if(e.key==='studieAgenda_v2'){loadLocal();build();}});
(async()=>{loadLocal();build();try{const r=await fetch('./data/vub.ics',{cache:'no-store'});if(!r.ok)throw Error('HTTP '+r.status);const t=await r.text();if(!t.includes('BEGIN:VCALENDAR'))throw Error('Ongeldig rooster');external=parseICS(t);$('feed').textContent='TimeEdit-archief geladen · '+external.length+' roosteritems';build();}catch(e){$('feed').textContent='TimeEdit niet geladen: '+e.message+' — alleen eigen uren zichtbaar.';}})();
