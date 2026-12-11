/* ============================================================
   STUDIE- EN TAKENAGENDA  |  script.js
   ============================================================ */

// ── STATE ────────────────────────────────────────────────────
let appData = { classes: [], events: [], availability: [], weekTasks: [], confidence: {}, confidenceSubjects: [], hiddenExternalUids: [] };
let currentView  = 'month';
let currentDate  = new Date();
let currentEventId = null;
let currentAvailId = null;
let currentWeekTaskId = null;
let weekPlanDate = new Date();
let availDrawMode  = false;   // tekenmodus voor beschikbaarheid
let dragAvail      = null;    // actieve sleep-operatie
let replaceAvailId = null;    // avail-id om te vervangen bij opslaan event
let availPickerDate = new Date(); // huidige week in de inline picker
let pickerDrag      = null;    // sleep-operatie in de picker
let externalEvents   = [];      // read-only items uit externe agenda's
let currentExternalEventId = null;
let externalCalendarState = { loading: false, loaded: false, error: '', source: '', updatedAt: null };
const TIMEEDIT_URL = "https://cloud.timeedit.net/be_vub/web/public/ri626Q99Y29Z2XQ526868926y9Z293022X299X6Q229225426X9X2261623Z2X2672w12QQ22X6690X9u5n663Zu.ics";
const TIMEEDIT_COLOR = '#7C3AED';

// ── CLOUD SYNC / SUPABASE ────────────────────────────────────
const SUPABASE_URL = 'https://wjjtbnvushxjlqdkqbls.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_3KhrPLXEBo2WdbzpRmQ80w_-XxO6cfZ';
let cloudClient = null;
let cloudUser = null;
let cloudStatus = 'signed-out';
let cloudLastSyncAt = null;
let cloudSaveTimer = null;
let cloudApplyingRemote = false;
let cloudInitialSyncDone = false;
let cloudRealtimeChannel = null;


// ── INIT ─────────────────────────────────────────────────────
async function init() {
  loadData();
  normalizeAppDataShape();
  renderAll();
  await initCloudSync();
  await loadExternalCalendars();
  renderAll();
  renderCloudSyncUi();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function normalizeAppDataShape() {
  if (!appData || typeof appData !== 'object' || Array.isArray(appData)) {
    appData = {};
  }
  if (!Array.isArray(appData.classes) || appData.classes.length === 0) initDefaultClasses();
  if (!Array.isArray(appData.events))       appData.events = [];
  if (!Array.isArray(appData.availability)) appData.availability = [];
  if (!Array.isArray(appData.weekTasks))    appData.weekTasks = [];
  if (!appData.confidence || typeof appData.confidence !== 'object' || Array.isArray(appData.confidence)) appData.confidence = {};
  if (!Array.isArray(appData.confidenceSubjects)) {
    appData.confidenceSubjects = appData.classes.map(c => ({
      id: c.id,
      classId: c.id,
      name: c.name,
      color: c.color,
      collapsed: false
    }));
    saveData();
  }
  if (!Array.isArray(appData.hiddenExternalUids)) appData.hiddenExternalUids = [];
}

function initDefaultClasses() {
  const defaults = [
    { name: 'Wiskunde',     color: '#3B82F6' },
    { name: 'Fysica',       color: '#8B5CF6' },
    { name: 'Programmeren', color: '#10B981' },
    { name: 'Familie',      color: '#F97316' },
    { name: 'Persoonlijk',  color: '#EC4899' },
    { name: 'Werk',         color: '#64748B' },
  ];
  defaults.forEach(d => appData.classes.push({ id: genId('class'), name: d.name, color: d.color }));
  saveData();
}

// ── DATA ─────────────────────────────────────────────────────
function loadData() {
  try {
    const raw = localStorage.getItem('studieAgenda_v2');
    if (raw) appData = JSON.parse(raw);
  } catch(e) { console.error(e); }
}

function saveData() {
  try {
    localStorage.setItem('studieAgenda_v2', JSON.stringify(appData));
    if (!cloudApplyingRemote) {
      localStorage.setItem('studieAgenda_local_changed_at', new Date().toISOString());
    }
  } catch(e) {
    console.error(e);
  }

  if (!cloudApplyingRemote && cloudUser && cloudInitialSyncDone) {
    scheduleCloudSave();
  }
}

// ── CLOUD SYNC ────────────────────────────────────────────────
function canonicalizeCalendarValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeCalendarValue);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = canonicalizeCalendarValue(value[key]);
      return out;
    }, {});
  }
  return value;
}

function calendarFingerprint(data) {
  try { return JSON.stringify(canonicalizeCalendarValue(data || {})); }
  catch (_) { return ''; }
}

function calendarDataIsMeaningful(data) {
  if (!data || typeof data !== 'object') return false;

  if ((data.events || []).length) return true;
  if ((data.availability || []).length) return true;
  if ((data.weekTasks || []).length) return true;
  if ((data.hiddenExternalUids || []).length) return true;

  const confidence = data.confidence || {};
  if (Object.keys(confidence).some(key => {
    const item = confidence[key];
    return item && ((item.parts || []).length || String(item.note || '').trim());
  })) return true;

  const defaultNames = new Set(['Wiskunde','Fysica','Programmeren','Familie','Persoonlijk','Werk']);
  const classes = Array.isArray(data.classes) ? data.classes : [];
  if (classes.length !== 6) return classes.length > 0;
  return classes.some(c => !defaultNames.has(c.name));
}

function cloudStatusLabel() {
  if (!cloudUser) return 'Niet ingelogd';
  if (cloudStatus === 'syncing') return 'Synchroniseren…';
  if (cloudStatus === 'waiting-source') return 'Cloud nog leeg';
  if (cloudStatus === 'error') return 'Syncfout';
  return 'Gesynchroniseerd';
}

function renderCloudSyncUi() {
  const topBtn = document.getElementById('cloud-sync-btn');
  const statusCard = document.getElementById('cloud-sync-status-card');
  const content = document.getElementById('cloud-sync-content');

  if (topBtn) {
    if (!cloudUser) topBtn.textContent = '☁ Cloud sync';
    else if (cloudStatus === 'syncing') topBtn.textContent = '☁ Synchroniseren…';
    else if (cloudStatus === 'waiting-source') topBtn.textContent = '☁ Cloud leeg';
    else if (cloudStatus === 'error') topBtn.textContent = '⚠ Cloud sync';
    else topBtn.textContent = '☁ Gesynchroniseerd';
    topBtn.classList.toggle('cloud-ok', Boolean(cloudUser && cloudStatus === 'synced'));
    topBtn.classList.toggle('cloud-error', cloudStatus === 'error');
  }

  if (!statusCard || !content) return;

  if (!cloudUser) {
    statusCard.className = 'cloud-sync-status-card signed-out';
    statusCard.innerHTML = '<strong>Niet ingelogd</strong><span>Je agenda staat nu alleen op dit toestel.</span>';
    content.innerHTML = `
      <div class="cloud-sync-explain">
        <p>Log in met dezelfde Google-account op je ASUS, nieuwe pc en gsm. Daarna gebruiken alle toestellen dezelfde cloudagenda.</p>
        <p><strong>Eerste keer:</strong> log eerst in op het toestel waar je huidige agenda al volledig staat. Die agenda wordt dan automatisch de eerste cloudkopie.</p>
      </div>
      <button class="btn-primary cloud-google-btn" onclick="signInCloudWithGoogle()">G&nbsp; Inloggen met Google</button>
      <div class="cloud-sync-backup">
        <div class="cloud-sync-backup-title">Oude ASUS-agenda overzetten</div>
        <p>Download een kopie van de agenda die je nu op dit toestel ziet. Je kunt die daarna op een andere pc importeren.</p>
        <div class="cloud-sync-actions">
          <button class="btn-outline" onclick="downloadCalendarBackup()">↓ Back-up downloaden</button>
          <button class="btn-outline" onclick="chooseCalendarBackup()">↑ Back-up importeren</button>
        </div>
      </div>
    `;
    return;
  }

  const last = cloudLastSyncAt
    ? new Date(cloudLastSyncAt).toLocaleString('nl-BE', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' })
    : 'nog niet';

  const waiting = cloudStatus === 'waiting-source';
  statusCard.className = 'cloud-sync-status-card ' + (cloudStatus === 'error' ? 'error' : waiting ? 'waiting' : 'signed-in');
  statusCard.innerHTML = `
    <strong>${escapeHtml(cloudStatusLabel())}</strong>
    <span>${escapeHtml(cloudUser.email || 'Google-account')} · laatste sync: ${escapeHtml(last)}</span>
  `;

  content.innerHTML = waiting
    ? `<div class="cloud-sync-explain cloud-warning">
        <p><strong>Er staat nog geen agenda in de cloud.</strong></p>
        <p>Open deze site op je ASUS TUF (waar je huidige agenda staat), log daar met dezelfde Google-account in en laat die één keer synchroniseren. Herlaad daarna deze pc.</p>
        <p>Als je juist op dit toestel een echte agenda hebt staan, kun je ze hieronder handmatig als cloudkopie opslaan.</p>
       </div>
       <div class="cloud-sync-actions">
         <button class="btn-primary" onclick="syncCloudNow(true)">Deze agenda naar cloud sturen</button>
         <button class="btn-outline" onclick="signOutCloud()">Uitloggen</button>
       </div>`
    : `<div class="cloud-sync-explain">
        <p>Wijzigingen aan taken, weekchecklists, confidence, klassen en verborgen TimeEdit-lessen worden automatisch opgeslagen.</p>
        <p>Andere ingelogde toestellen krijgen dezelfde agenda via realtime sync.</p>
       </div>
       <div class="cloud-sync-actions">
         <button class="btn-primary" onclick="syncCloudNow()">Nu synchroniseren</button>
         <button class="btn-outline" onclick="signOutCloud()">Uitloggen</button>
       </div>`;

  content.innerHTML += `
    <div class="cloud-sync-backup">
      <div class="cloud-sync-backup-title">Oude agenda overzetten</div>
      <p>Download eerst een veilige back-up van je ASUS-agenda. Importeer hem daarna hier als je oude gegevens in een andere browser stonden.</p>
      <div class="cloud-sync-actions">
        <button class="btn-outline" onclick="downloadCalendarBackup()">↓ Back-up downloaden</button>
        <button class="btn-outline" onclick="chooseCalendarBackup()">↑ Back-up importeren</button>
      </div>
    </div>`;
}

// Exporteer de volledige lokale agenda inclusief checklists, scores en verborgen TimeEdit-lessen.
// Deze back-up bevat geen Google-login, wachtwoorden of Supabase-tokens.
function downloadCalendarBackup() {
  const data = JSON.stringify({
    format: 'studie-agenda-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    data: appData
  }, null, 2);

  const file = new Blob([data], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'mijn-agenda-backup-' + toInputDate(new Date()) + '.json';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function chooseCalendarBackup() {
  document.getElementById('cloud-backup-file')?.click();
}

async function importCalendarBackup(input) {
  const file = input?.files?.[0];
  if (!file) return;
  input.value = '';
  if (file.size > 10 * 1024 * 1024) {
    alert('Dit back-upbestand is te groot.');
    return;
  }

  let restored;
  try {
    const parsed = JSON.parse(await file.text());
    if (parsed?.format === 'studie-agenda-backup') {
      restored = parsed.data;
    } else {
      // Compatibel met een oude, rechtstreeks opgeslagen studieAgenda_v2-export.
      restored = parsed;
    }
  } catch (err) {
    alert('Dit is geen geldig JSON-back-upbestand.');
    return;
  }

  if (!restored || typeof restored !== 'object' || Array.isArray(restored)
      || !Array.isArray(restored.classes)
      || !Array.isArray(restored.events)
      || !Array.isArray(restored.availability)
      || !Array.isArray(restored.weekTasks)
      || !Array.isArray(restored.hiddenExternalUids)
      || !restored.confidence || typeof restored.confidence !== 'object') {
    alert('Dit bestand bevat geen geldige volledige Studieagenda-back-up.');
    return;
  }

  const count = restored.events.length + restored.weekTasks.length;
  const warning = cloudUser
    ? 'Dit vervangt zowel de huidige agenda op dit toestel ALS de agenda op je ingelogde Google-account. Maak eerst een back-up van eventuele bestaande cloudgegevens.'
    : 'Dit vervangt de huidige lokale agenda van deze browser. Log nadien met je Google-account in om de gegevens in de cloud op te slaan.';

  if (!confirm('Back-up importeren? (' + count + ' taken/items)\\n\\n' + warning + '\\n\\nDoorgaan?')) return;

  clearTimeout(cloudSaveTimer);
  cloudApplyingRemote = true;
  try {
    appData = JSON.parse(JSON.stringify(restored));
    normalizeAppDataShape();
    // Behoud de originele data ook als cloud-sync mislukt.
    localStorage.setItem('studieAgenda_v2', JSON.stringify(appData));
    localStorage.setItem('studieAgenda_local_changed_at', new Date().toISOString());
  } finally {
    cloudApplyingRemote = false;
  }

  renderAll();

  if (cloudUser) {
    cloudInitialSyncDone = true;
    const saved = await pushCloudData(true);
    alert(saved
      ? 'Je oude agenda is naar je Google-account overgezet. Open de kalender op je andere toestel met dezelfde Google-account.'
      : 'De oude agenda staat lokaal op dit toestel, maar opslaan naar Google is mislukt. Probeer Cloud sync opnieuw en bewaar het back-upbestand.');
  } else {
    alert('De oude agenda is op dit toestel hersteld. Log nu bij Cloud sync met je Google-account in.');
  }
  renderCloudSyncUi();
}

function openCloudSyncModal() {
  renderCloudSyncUi();
  document.getElementById('cloud-sync-modal').style.display = 'flex';
}

function closeCloudSyncModal() {
  document.getElementById('cloud-sync-modal').style.display = 'none';
}

async function signInCloudWithGoogle() {
  if (!cloudClient) return;
  cloudStatus = 'syncing';
  renderCloudSyncUi();

  const redirectTo = window.location.origin + window.location.pathname;
  const { error } = await cloudClient.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo }
  });

  if (error) {
    console.error(error);
    cloudStatus = 'error';
    renderCloudSyncUi();
    alert('Google-login kon niet gestart worden: ' + error.message);
  }
}

async function signOutCloud() {
  if (!cloudClient) return;
  await cloudClient.auth.signOut();
  cleanupCloudRealtime();
  cloudUser = null;
  cloudStatus = 'signed-out';
  cloudInitialSyncDone = false;
  renderCloudSyncUi();
}

function cleanupCloudRealtime() {
  if (cloudClient && cloudRealtimeChannel) {
    cloudClient.removeChannel(cloudRealtimeChannel);
  }
  cloudRealtimeChannel = null;
}

function scheduleCloudSave() {
  if (!cloudUser || !cloudInitialSyncDone || cloudApplyingRemote) return;
  clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(() => pushCloudData(), 700);
}

async function fetchCloudRow() {
  if (!cloudClient || !cloudUser) return { row:null, error:null };
  const { data, error } = await cloudClient
    .from('calendar_sync')
    .select('data,updated_at')
    .eq('user_id', cloudUser.id)
    .maybeSingle();
  return { row:data || null, error };
}

async function pushCloudData(force = false) {
  if (!cloudClient || !cloudUser) return false;
  if (!force && (!cloudInitialSyncDone || cloudApplyingRemote)) return false;

  cloudStatus = 'syncing';
  renderCloudSyncUi();

  const stamp = new Date().toISOString();
  const payload = {
    user_id: cloudUser.id,
    data: appData,
    updated_at: stamp
  };

  const { data, error } = await cloudClient
    .from('calendar_sync')
    .upsert(payload, { onConflict:'user_id' })
    .select('updated_at')
    .single();

  if (error) {
    console.error('Cloud save failed', error);
    cloudStatus = 'error';
    renderCloudSyncUi();
    return false;
  }

  cloudLastSyncAt = data?.updated_at || stamp;
  cloudStatus = 'synced';
  cloudInitialSyncDone = true;
  localStorage.setItem('studieAgenda_cloud_user_id', cloudUser.id);
  localStorage.setItem('studieAgenda_cloud_synced_at', cloudLastSyncAt);
  renderCloudSyncUi();
  return true;
}

function applyCloudData(data, updatedAt) {
  if (!data || typeof data !== 'object') return;

  cloudApplyingRemote = true;
  try {
    appData = JSON.parse(JSON.stringify(data));
    normalizeAppDataShape();
    localStorage.setItem('studieAgenda_v2', JSON.stringify(appData));
    cloudLastSyncAt = updatedAt || new Date().toISOString();
    localStorage.setItem('studieAgenda_cloud_synced_at', cloudLastSyncAt);
    localStorage.setItem('studieAgenda_cloud_user_id', cloudUser?.id || '');
  } finally {
    cloudApplyingRemote = false;
  }

  cloudStatus = 'synced';
  cloudInitialSyncDone = true;
  renderAll();
  renderCloudSyncUi();
}

function subscribeCloudRealtime() {
  cleanupCloudRealtime();
  if (!cloudClient || !cloudUser) return;

  cloudRealtimeChannel = cloudClient
    .channel('calendar-sync-' + cloudUser.id)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'calendar_sync',
        filter: 'user_id=eq.' + cloudUser.id
      },
      payload => {
        const row = payload?.new;
        if (!row?.data) return;

        if (calendarFingerprint(row.data) === calendarFingerprint(appData)) {
          cloudLastSyncAt = row.updated_at || cloudLastSyncAt;
          cloudStatus = 'synced';
          renderCloudSyncUi();
          return;
        }

        applyCloudData(row.data, row.updated_at);
      }
    )
    .subscribe();
}

async function initializeCloudForSession(session) {
  if (!session?.user) {
    cloudUser = null;
    cloudStatus = 'signed-out';
    cloudInitialSyncDone = false;
    cleanupCloudRealtime();
    renderCloudSyncUi();
    return;
  }

  if (cloudUser?.id === session.user.id && cloudInitialSyncDone) {
    cloudUser = session.user;
    renderCloudSyncUi();
    return;
  }

  cloudUser = session.user;
  cloudStatus = 'syncing';
  cloudInitialSyncDone = false;
  renderCloudSyncUi();

  const { row, error } = await fetchCloudRow();
  if (error) {
    console.error('Cloud load failed', error);
    cloudStatus = 'error';
    renderCloudSyncUi();
    return;
  }

  const localMeaningful = calendarDataIsMeaningful(appData);

  if (!row) {
    if (localMeaningful) {
      cloudInitialSyncDone = true;
      await pushCloudData(true);
    } else {
      cloudInitialSyncDone = true;
      cloudStatus = 'waiting-source';
      localStorage.setItem('studieAgenda_cloud_user_id', cloudUser.id);
      renderCloudSyncUi();
    }
    subscribeCloudRealtime();
    return;
  }

  const cloudMeaningful = calendarDataIsMeaningful(row.data);
  const knownUserId = localStorage.getItem('studieAgenda_cloud_user_id');

  if (!cloudMeaningful && localMeaningful) {
    cloudInitialSyncDone = true;
    await pushCloudData(true);
  } else if (!localMeaningful || knownUserId === cloudUser.id) {
    applyCloudData(row.data, row.updated_at);
  } else if (calendarFingerprint(row.data) === calendarFingerprint(appData)) {
    cloudLastSyncAt = row.updated_at;
    cloudStatus = 'synced';
    cloudInitialSyncDone = true;
    localStorage.setItem('studieAgenda_cloud_user_id', cloudUser.id);
    renderCloudSyncUi();
  } else {
    const useCloud = confirm(
      'Deze browser bevat lokale agendadata en er staat ook al een cloudagenda.\n\n' +
      'OK = de cloudagenda op dit toestel laden.\n' +
      'Annuleren = de lokale agenda van dit toestel naar de cloud sturen.'
    );

    cloudInitialSyncDone = true;
    if (useCloud) applyCloudData(row.data, row.updated_at);
    else await pushCloudData(true);
  }

  subscribeCloudRealtime();
}

async function syncCloudNow(forceLocal = false) {
  if (!cloudClient || !cloudUser) {
    openCloudSyncModal();
    return;
  }

  if (forceLocal) {
    if (!calendarDataIsMeaningful(appData)) {
      alert('Deze browser bevat nog geen echte agendadata om te uploaden.');
      return;
    }
    cloudInitialSyncDone = true;
    await pushCloudData(true);
    return;
  }

  const { row, error } = await fetchCloudRow();
  if (error) {
    cloudStatus = 'error';
    renderCloudSyncUi();
    return;
  }

  if (row) {
    applyCloudData(row.data, row.updated_at);
  } else if (calendarDataIsMeaningful(appData)) {
    cloudInitialSyncDone = true;
    await pushCloudData(true);
  } else {
    cloudStatus = 'waiting-source';
    cloudInitialSyncDone = true;
    renderCloudSyncUi();
  }
}

async function initCloudSync() {
  if (!window.supabase?.createClient) {
    cloudStatus = 'error';
    renderCloudSyncUi();
    console.error('Supabase client library kon niet geladen worden.');
    return;
  }

  cloudClient = window.supabase.createClient(
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY,
    {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    }
  );

  const { data, error } = await cloudClient.auth.getSession();
  if (error) console.error('Session load failed', error);
  await initializeCloudForSession(data?.session || null);

  cloudClient.auth.onAuthStateChange((event, session) => {
    if (event === 'TOKEN_REFRESHED') {
      cloudUser = session?.user || cloudUser;
      return;
    }
    setTimeout(() => initializeCloudForSession(session), 0);
  });
}

// ── UTILS ────────────────────────────────────────────────────
function genId(prefix) {
  return prefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2,7);
}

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

function fmtDate(dateStr) {
  return new Date(dateStr).toLocaleDateString('nl-BE', { weekday:'short', month:'short', day:'numeric' });
}

function fmtTime(dateStr) {
  return new Date(dateStr).toLocaleTimeString('nl-BE', { hour:'2-digit', minute:'2-digit' });
}

function fmtLong(dateStr) {
  const d = new Date(dateStr);
  const str = d.toLocaleDateString('nl-BE', { weekday:'long', year:'numeric', month:'long', day:'numeric' });
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function fmtDuration(start, end) {
  const ms   = new Date(end) - new Date(start);
  const mins = Math.round(ms / 60000);
  if (mins < 0) return '—';
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} uur` : `${h}u${String(m).padStart(2,'0')}`;
}

function fmtHours(h) {
  if (h <= 0) return '0u';
  const hours = Math.floor(h);
  const mins  = Math.round((h - hours) * 60);
  if (hours === 0) return `${mins}min`;
  if (mins  === 0) return `${hours}u`;
  return `${hours}u ${mins}min`;
}

function classById(id) { return appData.classes.find(c => c.id === id) || null; }

function eventColor(ev) {
  if (ev && ev._external) return TIMEEDIT_COLOR;
  const cls = classById(ev.classId);
  if (cls) return cls.color;
  const map = { Taak:'#6366F1', Deadline:'#EF4444', Evenement:'#F59E0B',
                Studieblok:'#3B82F6', Les:'#8B5CF6', Familie:'#F97316', Sport:'#0EA5E9', Weektaak:'#0F766E', Andere:'#6B7280' };
  return map[ev.type] || '#6366F1';
}

function getClassPalette(index) {
  const p = ['#EF4444','#F97316','#EAB308','#22C55E','#14B8A6','#3B82F6',
             '#6366F1','#8B5CF6','#EC4899','#06B6D4','#84CC16','#A855F7'];
  return p[index % p.length];
}

// Items (events + availability) overlapping a calendar date
function itemsForDay(dateStr) {
  const d    = new Date(dateStr);
  const dStart = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dEnd   = new Date(dStart.getTime() + 864e5);
  const out  = [];

  appData.events.forEach(e => {
    const s = new Date(e.start);
    const n = e.end ? new Date(e.end) : new Date(s.getTime() + 3600e3);
    if (s < dEnd && n > dStart) out.push({ ...e, _avail: false });
  });

  appData.availability.forEach(a => {
    const s = new Date(a.start), n = new Date(a.end);
    if (s < dEnd && n > dStart) out.push({ ...a, _avail: true, type: 'Beschikbaar' });
  });

  appData.weekTasks.forEach(t => {
    if (!t.scheduledStart) return;
    const s = new Date(t.scheduledStart);
    const n = t.scheduledEnd ? new Date(t.scheduledEnd) : new Date(s.getTime() + Number(t.plannedHours || 1) * 3600e3);
    if (s < dEnd && n > dStart) {
      out.push({
        ...t,
        title: (t.done ? '✓ ' : '☐ ') + t.title,
        start: t.scheduledStart,
        end: t.scheduledEnd || localDateTimeAfterHours(t.scheduledStart, Number(t.plannedHours || 1)),
        type: 'Weektaak',
        status: t.done ? 'Afgewerkt' : 'Nog te doen',
        _weekTask: true
      });
    }
  });

  if (isTimeEditEnabled()) {
    externalEvents.forEach(e => {
      if (appData.hiddenExternalUids.includes(e.uid)) return;
      const s = new Date(e.start);
      const n = e.end ? new Date(e.end) : new Date(s.getTime() + 3600e3);
      if (s < dEnd && n > dStart) out.push({ ...e, _external: true, type: 'VUB-les' });
    });
  }

  return out.sort((a,b) => new Date(a.start) - new Date(b.start));
}

// ── NAVIGATION ───────────────────────────────────────────────
function showTab(name) {
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('tab-' + name).classList.add('active');
  document.querySelector(`.nav-btn[data-tab="${name}"]`).classList.add('active');
  if (name === 'taken')           renderEventsList();
  if (name === 'weekplan')        renderWeekPlan();
  if (name === 'confidence')      renderConfidence();
  if (name === 'beschikbaarheid') renderAvailabilityList();
  if (name === 'kalenders')         renderExternalCalendars();
  if (name === 'klasses')         renderClassesList();
  if (name === 'statistieken')    renderStats();
}

// ── EXTERNE KALENDERS / TIMEEDIT ───────────────────────────────
function isTimeEditEnabled() {
  return localStorage.getItem('timeedit_enabled') !== '0';
}

function toggleTimeEditCalendar(enabled) {
  localStorage.setItem('timeedit_enabled', enabled ? '1' : '0');
  renderExternalCalendars();
  renderAll();
}

function itemOpenAction(item) {
  if (item._weekTask) return 'openWeekTaskDetail';
  if (item._avail) return 'openAvailDetail';
  if (item._external) return 'openExternalEventDetail';
  return 'openEventDetail';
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

async function loadExternalCalendars(force = false) {
  externalCalendarState = { loading: true, loaded: false, error: '', source: '', updatedAt: null };
  renderExternalCalendars();

  const localUrl = './data/vub.ics' + (force ? ('?t=' + Date.now()) : '');
  const attempts = [
    { url: localUrl, source: 'GitHub-sync' },
    { url: TIMEEDIT_URL, source: 'TimeEdit live' }
  ];

  let lastError = '';
  for (const attempt of attempts) {
    try {
      const res = await fetch(attempt.url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (!text.includes('BEGIN:VCALENDAR')) throw new Error('Geen geldige ICS-feed');
      externalEvents = parseICS(text);
      externalCalendarState = {
        loading: false,
        loaded: true,
        error: '',
        source: attempt.source,
        updatedAt: new Date()
      };
      renderExternalCalendars();
      return;
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }

  externalEvents = [];
  externalCalendarState = {
    loading: false,
    loaded: false,
    error: lastError || 'Rooster kon niet worden geladen',
    source: '',
    updatedAt: null
  };
  renderExternalCalendars();
}

async function refreshExternalCalendars() {
  await loadExternalCalendars(true);
  renderAll();
}

function renderExternalCalendars() {
  const status = document.getElementById('timeedit-status');
  const toggle = document.getElementById('timeedit-enabled');
  const restoreBtn = document.getElementById('timeedit-restore-hidden');
  if (toggle) toggle.checked = isTimeEditEnabled();

  const hiddenCount = appData.hiddenExternalUids.length;
  if (restoreBtn) {
    restoreBtn.style.display = hiddenCount ? '' : 'none';
    restoreBtn.textContent = hiddenCount === 1
      ? '↩ 1 verborgen les herstellen'
      : `↩ ${hiddenCount} verborgen lessen herstellen`;
  }

  if (!status) return;

  if (externalCalendarState.loading) {
    status.className = 'external-cal-status loading';
    status.textContent = 'Rooster laden…';
    return;
  }

  if (externalCalendarState.loaded) {
    const when = externalCalendarState.updatedAt
      ? externalCalendarState.updatedAt.toLocaleTimeString('nl-BE', {hour:'2-digit', minute:'2-digit'})
      : '';
    const visibleCount = externalEvents.filter(e => !appData.hiddenExternalUids.includes(e.uid)).length;
    const hiddenText = hiddenCount ? ` · ${hiddenCount} verborgen` : '';
    status.className = 'external-cal-status ok';
    status.textContent = `${visibleCount} zichtbaar · ${externalCalendarState.source}${hiddenText}${when ? ' · ' + when : ''}`;
    return;
  }

  status.className = 'external-cal-status error';
  status.textContent = 'Nog geen TimeEdit-data. De GitHub-update vult dit automatisch aan.';
}

function restoreHiddenTimeEditEvents() {
  if (!appData.hiddenExternalUids.length) return;
  if (!confirm(`${appData.hiddenExternalUids.length} verborgen TimeEdit-les${appData.hiddenExternalUids.length === 1 ? '' : 'sen'} opnieuw tonen?`)) return;
  appData.hiddenExternalUids = [];
  saveData();
  renderAll();
  renderExternalCalendars();
}

function openExternalEventDetail(id) {
  const ev = externalEvents.find(e => e.id === id);
  if (!ev) return;
  currentEventId = null;
  currentExternalEventId = id;

  document.getElementById('detail-event-title').innerHTML =
    `<span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:${TIMEEDIT_COLOR};margin-right:8px;vertical-align:middle"></span>${escapeHtml(ev.title)}`;

  document.getElementById('event-detail-body').innerHTML = `
    <div class="detail-row"><span class="detail-label">Bron</span><span class="detail-value">🎓 VUB TimeEdit</span></div>
    <div class="detail-row"><span class="detail-label">Start</span><span class="detail-value">${fmtDate(ev.start)} &middot; ${fmtTime(ev.start)}</span></div>
    <div class="detail-row"><span class="detail-label">Einde</span><span class="detail-value">${fmtDate(ev.end)} &middot; ${fmtTime(ev.end)}</span></div>
    <div class="detail-row"><span class="detail-label">Duur</span><span class="detail-value">${fmtDuration(ev.start, ev.end)}</span></div>
    ${ev.courseNames?.length ? `<div class="detail-row"><span class="detail-label">Vak</span><span class="detail-value">${ev.courseNames.map(escapeHtml).join(' · ')}</span></div>` : ''}
    ${ev.location ? `<div class="detail-row"><span class="detail-label">Lokaal</span><span class="detail-value">${escapeHtml(ev.location)}</span></div>` : ''}
    ${ev.description ? `<div class="detail-desc">${escapeHtml(ev.description).replace(/\n/g,'<br>')}</div>` : ''}
    <div class="readonly-note">💡 Verwijderen verbergt alleen deze les in jouw agenda. De les blijft gewoon in TimeEdit bestaan.</div>
  `;

  document.getElementById('btn-mark-done').style.display = 'none';
  document.getElementById('btn-edit-event').style.display = 'none';
  document.getElementById('btn-delete-event').style.display = 'none';
  document.getElementById('btn-hide-external-event').style.display = '';
  document.getElementById('event-detail-modal').style.display = 'flex';
}

function hideCurrentExternalEvent() {
  const ev = externalEvents.find(e => e.id === currentExternalEventId);
  if (!ev) return;
  if (!confirm(`"${ev.title}" uit jouw kalender verwijderen?\n\nJe kunt verborgen lessen later herstellen via Externe agenda's.`)) return;

  if (!appData.hiddenExternalUids.includes(ev.uid)) {
    appData.hiddenExternalUids.push(ev.uid);
  }

  saveData();
  closeEventDetailModal();
  renderAll();
  renderExternalCalendars();
}

// ── CALENDAR ─────────────────────────────────────────────────
function enterAvailDrawMode() {
  availDrawMode = true;
  showTab('kalender');
  if (currentView !== 'week') {
    currentView = 'week';
    document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
    const wb = document.querySelector('.view-btn[data-view="week"]');
    if (wb) wb.classList.add('active');
  }
  renderCalendar();
}

function exitAvailDrawMode() {
  availDrawMode = false;
  renderCalendar();
}

// ── AVAIL DRAG ────────────────────────────────────────────────
function yToMins(y) {
  const rawH = y / HOUR_H + WEEK_START_H;
  return Math.round(rawH * 60 / 15) * 15;
}

function minsToTimeStr(mins) {
  const h = Math.min(Math.floor(mins / 60), 23);
  const m = mins % 60;
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
}

function startAvailDrag(e, ds) {
  if (!availDrawMode) return;
  if (e.target.closest('.week-event')) return; // klik op bestaand event = niet slepen
  e.preventDefault();
  e.stopPropagation();

  const col      = e.currentTarget;
  if (e.pointerId !== undefined && col.setPointerCapture) {
    try { col.setPointerCapture(e.pointerId); } catch (_) {}
  }
  const weekBody = document.querySelector('.week-body');
  const bodyRect = weekBody ? weekBody.getBoundingClientRect() : { top: 0 };
  const scrollTop = weekBody ? weekBody.scrollTop : 0;
  const relY = (e.clientY - bodyRect.top) + scrollTop;

  const overlay = document.createElement('div');
  overlay.id = 'avail-drag-overlay';
  overlay.style.cssText = [
    'position:absolute', 'left:2px', 'right:2px', 'border-radius:6px',
    'background:rgba(5,150,105,0.22)', 'border:2px solid #059669',
    'z-index:10', 'pointer-events:none',
    'display:flex', 'align-items:center', 'justify-content:center',
    'font-size:10px', 'font-weight:700', 'color:#065F46', 'overflow:hidden'
  ].join(';');
  col.appendChild(overlay);

  dragAvail = { ds, col, startY: relY, currentY: relY, overlay };
  updateAvailDragOverlay();
}

function onAvailDragMove(e) {
  if (!dragAvail) return;
  const weekBody = document.querySelector('.week-body');
  const bodyRect = weekBody ? weekBody.getBoundingClientRect() : { top: 0 };
  dragAvail.currentY = (e.clientY - bodyRect.top) + (weekBody ? weekBody.scrollTop : 0);
  updateAvailDragOverlay();
}

function updateAvailDragOverlay() {
  if (!dragAvail || !dragAvail.overlay) return;
  const top    = Math.min(dragAvail.startY, dragAvail.currentY);
  const height = Math.max(12, Math.abs(dragAvail.currentY - dragAvail.startY));
  dragAvail.overlay.style.top    = top + 'px';
  dragAvail.overlay.style.height = height + 'px';
  if (height > 22) {
    const startM = yToMins(Math.min(dragAvail.startY, dragAvail.currentY));
    const endM   = yToMins(Math.max(dragAvail.startY, dragAvail.currentY));
    dragAvail.overlay.textContent = `${minsToTimeStr(startM)} – ${minsToTimeStr(Math.max(startM + 15, endM))}`;
  } else {
    dragAvail.overlay.textContent = '';
  }
}

function endAvailDrag(e) {
  if (!dragAvail) return;
  const weekBody = document.querySelector('.week-body');
  const bodyRect = weekBody ? weekBody.getBoundingClientRect() : { top: 0 };
  dragAvail.currentY = (e.clientY - bodyRect.top) + (weekBody ? weekBody.scrollTop : 0);

  if (dragAvail.overlay) dragAvail.overlay.remove();

  const startY = Math.min(dragAvail.startY, dragAvail.currentY);
  const endY   = Math.max(dragAvail.startY, dragAvail.currentY);
  const dsLocal = dragAvail.ds;
  dragAvail = null;

  if (endY - startY >= 12) {
    const startMins = yToMins(startY);
    const endMins   = Math.max(startMins + 15, yToMins(endY));
    const start = `${dsLocal}T${minsToTimeStr(startMins)}`;
    const end   = `${dsLocal}T${minsToTimeStr(Math.min(endMins, 23 * 60))}`;
    appData.availability.push({ id: genId('avail'), title: 'Beschikbaar leermoment', start, end, note: '' });
    saveData();
    renderAll();
  }
}
function setView(v) {
  currentView = v;
  document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
  document.querySelector(`.view-btn[data-view="${v}"]`).classList.add('active');
  renderCalendar();
}

function prevPeriod() {
  if (currentView === 'month') currentDate = new Date(currentDate.getFullYear(), currentDate.getMonth()-1, 1);
  else if (currentView === 'week') currentDate = new Date(currentDate.getTime() - 7*864e5);
  else currentDate = new Date(currentDate.getTime() - 864e5);
  renderCalendar();
}

function nextPeriod() {
  if (currentView === 'month') currentDate = new Date(currentDate.getFullYear(), currentDate.getMonth()+1, 1);
  else if (currentView === 'week') currentDate = new Date(currentDate.getTime() + 7*864e5);
  else currentDate = new Date(currentDate.getTime() + 864e5);
  renderCalendar();
}

function goToToday() { currentDate = new Date(); renderCalendar(); }

function renderCalendar() {
  if (currentView === 'month') renderMonthView();
  else if (currentView === 'week') renderWeekView();
  else renderDayView();
}

// ── MONTH VIEW ───────────────────────────────────────────────
function renderMonthView() {
  const y = currentDate.getFullYear(), m = currentDate.getMonth();
  const MON = ['Januari','Februari','Maart','April','Mei','Juni','Juli','Augustus','September','Oktober','November','December'];
  document.getElementById('calendar-title').textContent = `${MON[m]} ${y}`;

  const firstDay = new Date(y, m, 1);
  let startDow = firstDay.getDay(); // 0=Sun
  startDow = startDow === 0 ? 6 : startDow - 1; // Mon=0

  const daysInMonth   = new Date(y, m+1, 0).getDate();
  const daysInPrevMon = new Date(y, m, 0).getDate();
  const todayStr = toInputDate(new Date());

  let html = `<div class="month-day-names">${['Ma','Di','Wo','Do','Vr','Za','Zo']
    .map(n=>`<div class="month-day-name">${n}</div>`).join('')}</div><div class="month-grid">`;

  // Prev month fill
  for (let i = startDow-1; i >= 0; i--)
    html += `<div class="month-cell other-month"><div class="cell-day-num">${daysInPrevMon-i}</div></div>`;

  // Current month
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${y}-${String(m+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const isTod = ds === todayStr;
    const items = itemsForDay(ds);
    const show  = items.slice(0, 3);
    const more  = items.length - 3;

    html += `<div class="month-cell${isTod ? ' is-today':''}" onclick="handleDayClick('${ds}')">`;
    html += `<div class="cell-day-num${isTod?' today-circle':''}">${d}</div>`;

    show.forEach(item => {
      const col = item._avail ? '#059669' : eventColor(item);
      const t   = fmtTime(item.start);
      html += `<div class="cal-chip" style="background:${col}"
        onclick="event.stopPropagation();${itemOpenAction(item)}('${item.id}')"
        title="${item.title}">${t} ${item.title}</div>`;
    });
    if (more > 0) html += `<div class="cal-more">+${more} meer</div>`;
    html += `</div>`;
  }

  // Next month fill
  const total = Math.ceil((startDow + daysInMonth) / 7) * 7;
  for (let d = 1; d <= total - startDow - daysInMonth; d++)
    html += `<div class="month-cell other-month"><div class="cell-day-num">${d}</div></div>`;

  html += `</div>`;
  document.getElementById('calendar-container').innerHTML = html;
}

function handleDayClick(ds) {
  openEventModal();
  document.getElementById('event-start-date').value = ds;
  document.getElementById('event-end-date').value   = ds;
}

// ── WEEK VIEW ─────────────────────────────────────────────────
const WEEK_START_H = 6;  // show from 06:00
const WEEK_END_H   = 23; // show to 23:00
const HOUR_H       = 48; // px per hour

function getMonday(d) {
  const dt  = new Date(d);
  const dow = dt.getDay();
  const diff = (dow === 0) ? -6 : 1 - dow;
  dt.setDate(dt.getDate() + diff);
  dt.setHours(0,0,0,0);
  return dt;
}

function layoutOverlappingTimedItems(items) {
  const entries = items.map((item, index) => {
    const start = new Date(item.start);
    const rawEnd = item.end ? new Date(item.end) : new Date(start.getTime() + 3600e3);
    const end = rawEnd > start ? rawEnd : new Date(start.getTime() + 3600e3);
    return {
      item,
      index,
      startMs: start.getTime(),
      endMs: end.getTime(),
      lane: 0,
      lanes: 1
    };
  }).filter(e => Number.isFinite(e.startMs) && Number.isFinite(e.endMs));

  entries.sort((a,b) => a.startMs - b.startMs || a.endMs - b.endMs || a.index - b.index);

  const layout = new Map();
  let group = [];
  let groupEnd = -Infinity;

  function flushGroup() {
    if (!group.length) return;

    const laneEnds = [];
    group.forEach(entry => {
      let lane = laneEnds.findIndex(endMs => endMs <= entry.startMs);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(entry.endMs);
      } else {
        laneEnds[lane] = entry.endMs;
      }
      entry.lane = lane;
    });

    const lanes = Math.max(1, laneEnds.length);
    group.forEach(entry => {
      entry.lanes = lanes;
      layout.set(entry.item, { lane: entry.lane, lanes });
    });

    group = [];
    groupEnd = -Infinity;
  }

  entries.forEach(entry => {
    // start === groupEnd means the next event starts exactly when the previous one ends,
    // so those do not need to share horizontal space.
    if (group.length && entry.startMs >= groupEnd) flushGroup();
    group.push(entry);
    groupEnd = Math.max(groupEnd, entry.endMs);
  });
  flushGroup();

  return layout;
}

function timedItemHorizontalStyle(layout, item, edgePx = 2) {
  const pos = layout.get(item) || { lane: 0, lanes: 1 };
  const widthPct = 100 / pos.lanes;
  const leftPct = widthPct * pos.lane;
  return `left:calc(${leftPct}% + ${edgePx}px);width:calc(${widthPct}% - ${edgePx * 2}px);right:auto;`;
}

function renderWeekView() {
  const monday = getMonday(currentDate);
  const days   = Array.from({length:7}, (_,i) => { const d=new Date(monday); d.setDate(d.getDate()+i); return d; });
  const todayStr = toInputDate(new Date());
  const dayNames = ['Ma','Di','Wo','Do','Vr','Za','Zo'];
  const hours    = Array.from({length: WEEK_END_H - WEEK_START_H}, (_,i) => i + WEEK_START_H);

  const startStr = days[0].toLocaleDateString('nl-BE', {month:'long', day:'numeric'});
  const endStr   = days[6].toLocaleDateString('nl-BE', {month:'long', day:'numeric', year:'numeric'});
  document.getElementById('calendar-title').textContent = `${startStr} – ${endStr}`;

  let html = '';

  if (availDrawMode) {
    html += `<div class="avail-draw-banner">
      <span>🟢 Sleep op een dag om een beschikbaar moment te tekenen — klik op bestaande blokken om ze te bekijken</span>
      <button class="avail-draw-exit" onclick="exitAvailDrawMode()">✕ Tekenmodus afsluiten</button>
    </div>`;
  }

  html += '<div class="week-outer">';

  // Header row
  html += '<div class="week-header-row"><div class="week-time-stub"></div>';
  days.forEach((d,i) => {
    const isTod = toInputDate(d) === todayStr;
    html += `<div class="week-day-header-cell${isTod?' today':''}">
      <div class="wk-day-name">${dayNames[i]}</div>
      <div class="wk-day-num${isTod?' today-circle':''}">${d.getDate()}</div>
    </div>`;
  });
  html += '</div>';

  // Scrollable body
  html += '<div class="week-body"><div class="week-time-col">';
  hours.forEach(h => html += `<div class="week-time-label">${String(h).padStart(2,'0')}:00</div>`);
  html += '</div><div class="week-days-row">';

  days.forEach(d => {
    const ds    = toInputDate(d);
    const items = itemsForDay(ds);
    const overlapLayout = layoutOverlappingTimedItems(items);
    const totalH = (WEEK_END_H - WEEK_START_H) * HOUR_H;
    const drawAttr = availDrawMode ? `onpointerdown="startAvailDrag(event,'${ds}')"` : '';
    html += `<div class="week-day-col${availDrawMode ? ' avail-draw-mode' : ''}" style="min-height:${totalH}px" ${drawAttr}>`;
    hours.forEach(h => {
      const slotClick = availDrawMode ? '' : `onclick="handleWeekSlotClick('${ds}',${h})"`;
      html += `<div class="week-bg-hour" ${slotClick}></div>`;
    });
    items.forEach(item => {
      const s   = new Date(item.start);
      const e   = item.end ? new Date(item.end) : new Date(s.getTime() + 3600e3);
      const sh  = s.getHours() + s.getMinutes()/60;
      const eh  = e.getHours() + e.getMinutes()/60;
      if (eh <= WEEK_START_H || sh >= WEEK_END_H) return;
      const top = Math.max(0, (sh - WEEK_START_H)) * HOUR_H;
      const bot = Math.min(eh, WEEK_END_H);
      const hgt = Math.max(18, (bot - Math.max(sh, WEEK_START_H)) * HOUR_H);
      const col = item._avail ? '#059669' : eventColor(item);
      const opa = item.status === 'Afgewerkt' ? 0.5 : 1;
      const horizontal = timedItemHorizontalStyle(overlapLayout, item, 2);
      html += `<div class="week-event" style="top:${top}px;height:${hgt}px;${horizontal}background:${col};opacity:${opa}"
        onclick="event.stopPropagation();${itemOpenAction(item)}('${item.id}')"
        title="${item.title}">
        <div class="we-time">${fmtTime(item.start)}</div>
        <div class="we-title">${item.title}</div>
      </div>`;
    });
    html += '</div>';
  });

  html += '</div></div></div>';
  document.getElementById('calendar-container').innerHTML = html;
  setTimeout(() => {
    const body = document.querySelector('.week-body');
    if (body) body.scrollTop = (new Date().getHours() - WEEK_START_H - 1) * HOUR_H;
    renderTimeLine('week');
  }, 30);
}

function renderTimeLine(mode) {
  const now   = new Date();
  const todayStr = toInputDate(now);
  const mins  = now.getHours() * 60 + now.getMinutes();
  const top   = ((mins / 60) - WEEK_START_H) * HOUR_H;
  if (top < 0 || top > (WEEK_END_H - WEEK_START_H) * HOUR_H) return;

  if (mode === 'week') {
    // Place line in the correct day column
    const cols = document.querySelectorAll('.week-day-col');
    const days = document.querySelectorAll('.week-day-header-cell');
    if (!cols.length) return;
    // Find today's column index by matching header date
    const monday = getMonday(currentDate);
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(d.getDate() + i);
      if (toInputDate(d) === todayStr && cols[i]) {
        const line = document.createElement('div');
        line.className = 'now-line';
        line.style.top = top + 'px';
        const dot = document.createElement('div');
        dot.className = 'now-dot';
        dot.style.top = (top - 4) + 'px';
        cols[i].appendChild(line);
        cols[i].appendChild(dot);
        break;
      }
    }
  } else if (mode === 'day') {
    const col = document.querySelector('.day-events-col');
    if (!col) return;
    const ds = toInputDate(currentDate);
    if (ds !== todayStr) return;
    const line = document.createElement('div');
    line.className = 'now-line';
    line.style.top = top + 'px';
    const dot = document.createElement('div');
    dot.className = 'now-dot';
    dot.style.top = (top - 4) + 'px';
    col.appendChild(line);
    col.appendChild(dot);
  }
}

// Auto-refresh time line every minute
setInterval(() => {
  if (currentView === 'week' || currentView === 'dag') {
    document.querySelectorAll('.now-line, .now-dot').forEach(el => el.remove());
    renderTimeLine(currentView === 'week' ? 'week' : 'day');
  }
}, 60000);

function handleWeekSlotClick(ds, hour) {
  openEventModal();
  document.getElementById('event-start-date').value = ds;
  document.getElementById('event-start-time').value = `${String(hour).padStart(2,'0')}:00`;
  document.getElementById('event-end-date').value   = ds;
  const endH = Math.min(hour+1, 23);
  document.getElementById('event-end-time').value   = `${String(endH).padStart(2,'0')}:00`;
}

// ── DAY VIEW ──────────────────────────────────────────────────
function renderDayView() {
  const ds      = toInputDate(currentDate);
  const isTod   = ds === toInputDate(new Date());
  const title   = fmtLong(currentDate);
  document.getElementById('calendar-title').textContent = title;

  const items   = itemsForDay(ds);
  const overlapLayout = layoutOverlappingTimedItems(items);
  const hours   = Array.from({length: WEEK_END_H - WEEK_START_H}, (_,i) => i + WEEK_START_H);
  const totalH  = hours.length * HOUR_H;

  let html = `<div class="day-outer"><div class="day-header-bar${isTod?'':' '}" style="${isTod?'':'background:#F9F8F5;color:var(--text-2);'}">`;
  html += isTod ? '⭐ Vandaag — ' + title : title;
  html += '</div><div class="day-body">';

  // Time column
  html += '<div class="day-time-col">';
  hours.forEach(h => html += `<div class="week-time-label">${String(h).padStart(2,'0')}:00</div>`);
  html += '</div>';

  // Events column
  html += `<div class="day-events-col" style="min-height:${totalH}px">`;
  hours.forEach(h => html += `<div class="day-bg-hour" onclick="handleWeekSlotClick('${ds}',${h})"></div>`);

  items.forEach(item => {
    const s  = new Date(item.start);
    const e  = item.end ? new Date(item.end) : new Date(s.getTime() + 3600e3);
    const sh = s.getHours() + s.getMinutes()/60;
    const eh = e.getHours() + e.getMinutes()/60;
    if (eh <= WEEK_START_H || sh >= WEEK_END_H) return;
    const top = Math.max(0, (sh - WEEK_START_H)) * HOUR_H;
    const hgt = Math.max(24, (Math.min(eh,WEEK_END_H) - Math.max(sh,WEEK_START_H)) * HOUR_H);
    const col = item._avail ? '#059669' : eventColor(item);
    const cls = classById(item.classId);
    const horizontal = timedItemHorizontalStyle(overlapLayout, item, 8);
    html += `<div class="day-event" style="top:${top}px;height:${hgt}px;${horizontal}background:${col}"
      onclick="event.stopPropagation();${itemOpenAction(item)}('${item.id}')">
      <div class="de-time">${fmtTime(item.start)} – ${fmtTime(e)}</div>
      <div class="de-title">${item.title}</div>
      ${cls ? `<div class="de-class">${cls.name}</div>` : ''}
    </div>`;
  });

  html += '</div></div></div>';
  document.getElementById('calendar-container').innerHTML = html;
  setTimeout(() => {
    const body = document.querySelector('.day-body');
    if (body) body.scrollTop = (new Date().getHours() - WEEK_START_H - 1) * HOUR_H;
    renderTimeLine('day');
  }, 30);
}

// ── EVENT MODAL ───────────────────────────────────────────────
function openEventModal(id = null) {
  populateClassSelect('event-class');
  const title = document.getElementById('event-modal-title');
  const today = toInputDate(new Date());

  if (id) {
    const ev = appData.events.find(e => e.id === id);
    if (!ev) return;
    title.textContent = 'Item aanpassen';
    document.getElementById('event-id').value           = ev.id;
    document.getElementById('event-title').value        = ev.title;
    document.getElementById('event-type').value         = ev.type;
    document.getElementById('event-class').value        = ev.classId || '';
    document.getElementById('event-start-date').value   = toInputDate(ev.start);
    document.getElementById('event-start-time').value   = toInputTime(ev.start);
    document.getElementById('event-end-date').value     = ev.end ? toInputDate(ev.end) : toInputDate(ev.start);
    document.getElementById('event-end-time').value     = ev.end ? toInputTime(ev.end) : '';
    document.getElementById('event-priority').value     = ev.priority;
    document.getElementById('event-status').value       = ev.status;
    document.getElementById('event-description').value  = ev.description || '';
  } else {
    title.textContent = 'Nieuw item';
    document.getElementById('event-id').value           = '';
    document.getElementById('event-title').value        = '';
    document.getElementById('event-type').value         = 'Taak';
    document.getElementById('event-class').value        = '';
    document.getElementById('event-start-date').value   = today;
    document.getElementById('event-start-time').value   = '';
    document.getElementById('event-end-date').value     = today;
    document.getElementById('event-end-time').value     = '';
    document.getElementById('event-priority').value     = 'Normaal';
    document.getElementById('event-status').value       = 'Nog te doen';
    document.getElementById('event-description').value  = '';
  }

  document.getElementById('avail-hint-panel').style.display = 'none';
  document.getElementById('event-modal').style.display = 'flex';
}

function closeEventModal() {
  document.getElementById('event-modal').style.display = 'none';
}

function saveEvent() {
  const title = document.getElementById('event-title').value.trim();
  if (!title) { alert('Geef een titel in.'); return; }
  const startDate = document.getElementById('event-start-date').value;
  if (!startDate) { alert('Geef een startdatum in.'); return; }

  const startTime = document.getElementById('event-start-time').value || '00:00';
  const endDate   = document.getElementById('event-end-date').value   || startDate;
  const endTime   = document.getElementById('event-end-time').value   || startTime;

  const start     = `${startDate}T${startTime}`;
  const end       = `${endDate}T${endTime}`;
  const existId   = document.getElementById('event-id').value;

  const ev = {
    id:          existId || genId('event'),
    title,
    description: document.getElementById('event-description').value.trim(),
    type:        document.getElementById('event-type').value,
    classId:     document.getElementById('event-class').value || null,
    start, end,
    priority:    document.getElementById('event-priority').value,
    status:      document.getElementById('event-status').value,
    createdAt:   existId
      ? (appData.events.find(e=>e.id===existId)?.createdAt || new Date().toISOString())
      : new Date().toISOString()
  };

  if (existId) {
    const idx = appData.events.findIndex(e => e.id === existId);
    if (idx !== -1) appData.events[idx] = ev; else appData.events.push(ev);
  } else {
    appData.events.push(ev);
  }

  saveData();
  closeEventModal();
  // Als dit een vervanging van een beschikbaar moment is, verwijder het
  if (replaceAvailId) {
    appData.availability = appData.availability.filter(a => a.id !== replaceAvailId);
    replaceAvailId = null;
    saveData();
  }
  renderAll();
}

// ── EVENT DETAIL ─────────────────────────────────────────────
function openEventDetail(id) {
  const ev = appData.events.find(e => e.id === id);
  if (!ev) return;
  currentEventId = id;

  const col  = eventColor(ev);
  const cls  = classById(ev.classId);
  const isDone = ev.status === 'Afgewerkt';

  document.getElementById('detail-event-title').innerHTML =
    `<span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:${col};margin-right:8px;vertical-align:middle"></span>${ev.title}`;

  const prioCol = { Dringend:'#B91C1C', Hoog:'#B45309', Normaal:'#1D4ED8', Laag:'#6B7280' };
  const statCol = { Afgewerkt:'#065F46', Bezig:'#92400E', 'Nog te doen':'#374151', Geannuleerd:'#9CA3AF' };

  document.getElementById('event-detail-body').innerHTML = `
    <div class="detail-row"><span class="detail-label">Type</span><span class="detail-value">${ev.type}</span></div>
    ${cls ? `<div class="detail-row"><span class="detail-label">Klasse</span>
      <span class="detail-value"><span class="class-dot" style="background:${cls.color}"></span> ${cls.name}</span></div>` : ''}
    <div class="detail-row"><span class="detail-label">Start</span><span class="detail-value">${fmtDate(ev.start)} &middot; ${fmtTime(ev.start)}</span></div>
    <div class="detail-row"><span class="detail-label">Einde</span><span class="detail-value">${fmtDate(ev.end)} &middot; ${fmtTime(ev.end)}</span></div>
    <div class="detail-row"><span class="detail-label">Duur</span><span class="detail-value">${fmtDuration(ev.start, ev.end)}</span></div>
    <div class="detail-row"><span class="detail-label">Prioriteit</span><span class="detail-value" style="color:${prioCol[ev.priority]||'#374151'}">${ev.priority}</span></div>
    <div class="detail-row"><span class="detail-label">Status</span><span class="detail-value" style="color:${statCol[ev.status]||'#374151'}">${ev.status}</span></div>
    ${ev.description ? `<div class="detail-desc">${ev.description}</div>` : ''}
  `;

  document.getElementById('btn-mark-done').style.display = isDone ? 'none' : '';
  document.getElementById('btn-edit-event').style.display = '';
  document.getElementById('btn-delete-event').style.display = '';
  document.getElementById('btn-hide-external-event').style.display = 'none';
  document.getElementById('event-detail-modal').style.display = 'flex';
}

function closeEventDetailModal() {
  document.getElementById('event-detail-modal').style.display = 'none';
  currentEventId = null;
  currentExternalEventId = null;
}

function editCurrentEvent() {
  const id = currentEventId;
  closeEventDetailModal();
  openEventModal(id);
}

function deleteCurrentEvent() {
  if (!currentEventId) return;
  if (!confirm('Weet je zeker dat je dit item wil verwijderen?')) return;
  appData.events = appData.events.filter(e => e.id !== currentEventId);
  saveData();
  closeEventDetailModal();
  renderAll();
}

function markEventDone() {
  if (!currentEventId) return;
  const idx = appData.events.findIndex(e => e.id === currentEventId);
  if (idx !== -1) {
    appData.events[idx].status = 'Afgewerkt';
    saveData();
    closeEventDetailModal();
    renderAll();
  }
}

// ── AVAILABILITY MODAL ────────────────────────────────────────
function openAvailabilityModal(id = null) {
  const titleEl = document.getElementById('avail-modal-title');
  const today   = toInputDate(new Date());

  if (id) {
    const av = appData.availability.find(a => a.id === id);
    if (!av) return;
    titleEl.textContent = 'Moment aanpassen';
    document.getElementById('avail-id').value         = av.id;
    document.getElementById('avail-start-date').value = toInputDate(av.start);
    document.getElementById('avail-start-time').value = toInputTime(av.start);
    document.getElementById('avail-end-date').value   = toInputDate(av.end);
    document.getElementById('avail-end-time').value   = toInputTime(av.end);
    document.getElementById('avail-note').value       = av.note || '';
  } else {
    titleEl.textContent = 'Beschikbaar leermoment';
    document.getElementById('avail-id').value         = '';
    document.getElementById('avail-start-date').value = today;
    document.getElementById('avail-start-time').value = '';
    document.getElementById('avail-end-date').value   = today;
    document.getElementById('avail-end-time').value   = '';
    document.getElementById('avail-note').value       = '';
  }
  document.getElementById('availability-modal').style.display = 'flex';
}

function closeAvailabilityModal() {
  document.getElementById('availability-modal').style.display = 'none';
}

function saveAvailability() {
  const sd = document.getElementById('avail-start-date').value;
  const st = document.getElementById('avail-start-time').value;
  const ed = document.getElementById('avail-end-date').value;
  const et = document.getElementById('avail-end-time').value;
  if (!sd || !st || !ed || !et) { alert('Vul alle datum- en tijdvelden in.'); return; }
  const start = `${sd}T${st}`, end = `${ed}T${et}`;
  if (new Date(end) <= new Date(start)) { alert('Eindtijd moet na de starttijd liggen.'); return; }

  const existId = document.getElementById('avail-id').value;
  const rec = { id: existId || genId('avail'), title: 'Beschikbaar leermoment', start, end,
    note: document.getElementById('avail-note').value.trim() };

  if (existId) {
    const idx = appData.availability.findIndex(a => a.id === existId);
    if (idx !== -1) appData.availability[idx] = rec; else appData.availability.push(rec);
  } else {
    appData.availability.push(rec);
  }
  saveData();
  closeAvailabilityModal();
  renderAll();
}

// ── AVAILABILITY DETAIL ───────────────────────────────────────
function openAvailDetail(id) {
  const av = appData.availability.find(a => a.id === id);
  if (!av) return;
  currentAvailId = id;
  document.getElementById('avail-detail-body').innerHTML = `
    <div class="detail-row"><span class="detail-label">Start</span><span class="detail-value">${fmtDate(av.start)} &middot; ${fmtTime(av.start)}</span></div>
    <div class="detail-row"><span class="detail-label">Einde</span><span class="detail-value">${fmtDate(av.end)} &middot; ${fmtTime(av.end)}</span></div>
    <div class="detail-row"><span class="detail-label">Duur</span><span class="detail-value">${fmtDuration(av.start, av.end)}</span></div>
    ${av.note ? `<div class="detail-desc">${av.note}</div>` : ''}
  `;
  document.getElementById('avail-detail-modal').style.display = 'flex';
}

function closeAvailDetailModal() {
  document.getElementById('avail-detail-modal').style.display = 'none';
  currentAvailId = null;
}

function editCurrentAvail() {
  const id = currentAvailId;
  closeAvailDetailModal();
  openAvailabilityModal(id);
}

function planAvailAsEvent() {
  const av = appData.availability.find(a => a.id === currentAvailId);
  if (!av) return;
  replaceAvailId = null;
  closeAvailDetailModal();
  openEventModal();
  document.getElementById('event-start-date').value = toInputDate(av.start);
  document.getElementById('event-start-time').value = toInputTime(av.start);
  document.getElementById('event-end-date').value   = toInputDate(av.end);
  document.getElementById('event-end-time').value   = toInputTime(av.end);
}

function planAndReplaceAvail() {
  const av = appData.availability.find(a => a.id === currentAvailId);
  if (!av) return;
  replaceAvailId = currentAvailId;
  closeAvailDetailModal();
  openEventModal();
  document.getElementById('event-start-date').value = toInputDate(av.start);
  document.getElementById('event-start-time').value = toInputTime(av.start);
  document.getElementById('event-end-date').value   = toInputDate(av.end);
  document.getElementById('event-end-time').value   = toInputTime(av.end);
}

function deleteCurrentAvail() {
  if (!currentAvailId) return;
  if (!confirm('Weet je zeker dat je dit moment wil verwijderen?')) return;
  appData.availability = appData.availability.filter(a => a.id !== currentAvailId);
  saveData();
  closeAvailDetailModal();
  renderAll();
}

// ── AVAILABILITY HINT (in event modal) ───────────────────────
function toggleAvailHint() {
  const panel = document.getElementById('avail-hint-panel');
  const open  = panel.style.display === 'none';
  panel.style.display = open ? 'block' : 'none';
  if (open) updateAvailHint();
}

function updateAvailHint() {
  const minMins = parseInt(document.getElementById('hint-min-dur').value) || 0;
  const now     = new Date();

  const slots = appData.availability
    .filter(a => {
      const s = new Date(a.start);
      const e = new Date(a.end);
      return s >= now && (e - s) / 60000 >= minMins;
    })
    .sort((a,b) => new Date(a.start) - new Date(b.start));

  if (slots.length === 0) {
    document.getElementById('avail-hint-list').innerHTML =
      '<div style="font-size:12px;color:var(--text-3);font-style:italic;padding:6px 0">Geen momenten gevonden.</div>';
    return;
  }

  document.getElementById('avail-hint-list').innerHTML = slots.map(sl => {
    const s = new Date(sl.start);
    const e = new Date(sl.end);
    const dateStr = s.toLocaleDateString('nl-BE', { weekday:'long', month:'long', day:'numeric' });
    const cap = dateStr.charAt(0).toUpperCase() + dateStr.slice(1);
    return `<div class="hint-slot">
      <div class="hint-slot-info">
        <div class="date-str">${cap}</div>
        <div class="time-str">${fmtTime(sl.start)} – ${fmtTime(sl.end)}</div>
      </div>
      <div class="hint-slot-dur">${fmtDuration(sl.start, sl.end)}</div>
    </div>`;
  }).join('');
}

// ── EVENTS LIST ───────────────────────────────────────────────
function renderEventsList() {
  // Update class filter options
  const sel = document.getElementById('filter-klasse');
  if (sel) {
    const cur = sel.value;
    sel.innerHTML = '<option value="">Alle klasses</option>' +
      appData.classes.map(c => `<option value="${c.id}"${c.id===cur?' selected':''}>${c.name}</option>`).join('');
  }

  const q     = (document.getElementById('search-input')?.value || '').toLowerCase();
  const fKls  = document.getElementById('filter-klasse')?.value || '';
  const fTyp  = document.getElementById('filter-type')?.value  || '';
  const fStat = document.getElementById('filter-status')?.value || '';
  const fPrio = document.getElementById('filter-prioriteit')?.value || '';

  let evs = [...appData.events];
  if (q)     evs = evs.filter(e => {
    const c = classById(e.classId);
    return e.title.toLowerCase().includes(q) ||
           (e.description||'').toLowerCase().includes(q) ||
           e.type.toLowerCase().includes(q) ||
           (c?.name||'').toLowerCase().includes(q);
  });
  if (fKls)  evs = evs.filter(e => e.classId === fKls);
  if (fTyp)  evs = evs.filter(e => e.type === fTyp);
  if (fStat) evs = evs.filter(e => e.status === fStat);
  if (fPrio) evs = evs.filter(e => e.priority === fPrio);
  evs.sort((a,b) => new Date(a.start) - new Date(b.start));

  const cont = document.getElementById('events-list');
  if (!cont) return;

  if (evs.length === 0) {
    cont.innerHTML = `<div class="empty-state">
      <div class="empty-state-icon">📭</div>
      <div class="empty-state-title">Geen items gevonden</div>
      <div class="empty-state-sub">Voeg een nieuw item toe of pas de filters aan</div>
    </div>`; return;
  }

  cont.innerHTML = `<div class="events-grid">${evs.map(ev => {
    const col  = eventColor(ev);
    const cls  = classById(ev.classId);
    const done = ev.status === 'Afgewerkt';
    const stat = ev.status.replace(/ /g,'');
    return `<div class="event-card${done?' done':''}" style="border-left-color:${col}" onclick="openEventDetail('${ev.id}')">
      <div class="ec-title${done?' striked':''}">${ev.title}</div>
      <div class="ec-badges">
        <span class="badge badge-type">${ev.type}</span>
        <span class="badge badge-${ev.priority}">${ev.priority}</span>
        <span class="badge badge-${stat}">${ev.status}</span>
      </div>
      ${cls ? `<div class="ec-class"><span class="class-dot" style="background:${cls.color}"></span>${cls.name}</div>` : ''}
      <div class="ec-meta">📅 ${fmtDate(ev.start)} &middot; ${fmtTime(ev.start)}${ev.end?' – '+fmtTime(ev.end):''}</div>
    </div>`;
  }).join('')}</div>`;
}

// ── AVAILABILITY LIST ─────────────────────────────────────────
function renderAvailabilityList() {
  const cont = document.getElementById('availability-list');
  if (!cont) return;
  const items = [...appData.availability].sort((a,b) => new Date(a.start) - new Date(b.start));
  if (items.length === 0) {
    cont.innerHTML = `<div class="empty-state">
      <div class="empty-state-icon">🟢</div>
      <div class="empty-state-title">Geen beschikbare momenten</div>
      <div class="empty-state-sub">Voeg je vrije studiemomenten toe</div>
    </div>`; return;
  }
  const now = new Date();
  cont.innerHTML = `<div class="avail-grid">${items.map(a => {
    const s    = new Date(a.start);
    const e    = new Date(a.end);
    const past = e < now;
    return `<div class="avail-card${past?' past':''}" onclick="openAvailDetail('${a.id}')">
      <div class="ac-label">📗 Beschikbaar leermoment</div>
      <div class="ac-date">${s.toLocaleDateString('nl-BE',{weekday:'long', month:'long', day:'numeric'})}</div>
      <div class="ac-time">${fmtTime(a.start)} – ${fmtTime(a.end)}</div>
      <div class="ac-dur">⏱ ${fmtDuration(a.start, a.end)}</div>
      ${a.note ? `<div class="ac-note">${a.note}</div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

// ── AVAIL WEEK PICKER ─────────────────────────────────────────
function openAvailWeekPicker() {
  availPickerDate = new Date();
  document.getElementById('avail-list-view').style.display = 'none';
  document.getElementById('tab-beschikbaarheid').classList.add('picker-active');
  document.getElementById('avail-week-picker').classList.add('active');
  renderAvailWeekPicker();
}

function closeAvailWeekPicker() {
  document.getElementById('tab-beschikbaarheid').classList.remove('picker-active');
  document.getElementById('avail-week-picker').classList.remove('active');
  document.getElementById('avail-list-view').style.display = '';
  renderAvailabilityList();
}

function availPickerPrev()  { availPickerDate = new Date(availPickerDate.getTime() - 7*864e5); renderAvailWeekPicker(); }
function availPickerNext()  { availPickerDate = new Date(availPickerDate.getTime() + 7*864e5); renderAvailWeekPicker(); }
function availPickerToday() { availPickerDate = new Date(); renderAvailWeekPicker(); }

function renderAvailWeekPicker() {
  const monday   = getMonday(availPickerDate);
  const days     = Array.from({length:7}, (_,i) => { const d=new Date(monday); d.setDate(d.getDate()+i); return d; });
  const todayStr = toInputDate(new Date());
  const dayNames = ['Ma','Di','Wo','Do','Vr','Za','Zo'];
  const hours    = Array.from({length: WEEK_END_H - WEEK_START_H}, (_,i) => i + WEEK_START_H);
  const startStr = days[0].toLocaleDateString('nl-BE', {month:'long', day:'numeric'});
  const endStr   = days[6].toLocaleDateString('nl-BE', {month:'long', day:'numeric', year:'numeric'});

  let html = `
    <div class="avail-picker-toolbar">
      <div class="cal-nav">
        <button class="btn-nav" onclick="availPickerPrev()">&#8249; Vorige</button>
        <button class="btn-today" onclick="availPickerToday()">Vandaag</button>
        <button class="btn-nav" onclick="availPickerNext()">Volgende &#8250;</button>
      </div>
      <span class="avail-picker-period">${startStr} – ${endStr}</span>
      <button class="avail-picker-close" onclick="closeAvailWeekPicker()">✓ Klaar</button>
    </div>
    <div class="avail-picker-hint">
      💡 <strong>Klik</strong> op een leeg tijdvak = 1 uur toevoegen &nbsp;·&nbsp;
         <strong>Klik</strong> op groen blok = verwijderen &nbsp;·&nbsp;
         <strong>Sleep</strong> = meerdere uren tekenen
    </div>
    <div class="week-outer">`;

  // Header
  html += '<div class="week-header-row"><div class="week-time-stub"></div>';
  days.forEach((d,i) => {
    const isTod = toInputDate(d) === todayStr;
    html += `<div class="week-day-header-cell${isTod?' today':''}">
      <div class="wk-day-name">${dayNames[i]}</div>
      <div class="wk-day-num${isTod?' today-circle':''}"">${d.getDate()}</div>
    </div>`;
  });
  html += '</div>';

  // Body
  html += '<div class="week-body" id="avail-picker-body"><div class="week-time-col">';
  hours.forEach(h => html += `<div class="week-time-label">${String(h).padStart(2,'0')}:00</div>`);
  html += '</div><div class="week-days-row">';
  days.forEach(d => {
    const ds    = toInputDate(d);
    const items = itemsForDay(ds);
    const totalH = (WEEK_END_H - WEEK_START_H) * HOUR_H;

    html += `<div class="week-day-col avail-picker-col" style="min-height:${totalH}px" onpointerdown="startPickerDrag(event,'${ds}')">`;
    hours.forEach(() => html += `<div class="week-bg-hour"></div>`);

    items.forEach(item => {
      const s  = new Date(item.start);
      const e  = item.end ? new Date(item.end) : new Date(s.getTime() + 3600e3);
      const sh = s.getHours() + s.getMinutes()/60;
      const eh = e.getHours() + e.getMinutes()/60;
      if (eh <= WEEK_START_H || sh >= WEEK_END_H) return;
      const top = Math.max(0, (sh - WEEK_START_H)) * HOUR_H;
      const hgt = Math.max(18, (Math.min(eh, WEEK_END_H) - Math.max(sh, WEEK_START_H)) * HOUR_H);

      if (item._avail) {
        html += `<div class="week-event picker-avail-block"
          style="top:${top}px;height:${hgt}px;background:#059669"
          onclick="event.stopPropagation();togglePickerAvail('${item.id}')"
          title="Klik om te verwijderen">
          <div class="we-time">${fmtTime(item.start)} – ${fmtTime(e)}</div>
          <div class="we-title">✕ verwijderen</div>
        </div>`;
      } else {
        html += `<div class="week-event" style="top:${top}px;height:${hgt}px;background:${eventColor(item)};opacity:0.22;pointer-events:none">
          <div class="we-title">${item.title}</div>
        </div>`;
      }
    });

    html += '</div>';
  });

  html += '</div></div></div>'; // week-days-row / week-body / week-outer

  document.getElementById('avail-week-picker').innerHTML = html;

  setTimeout(() => {
    const body = document.getElementById('avail-picker-body');
    if (body) body.scrollTop = (8 - WEEK_START_H) * HOUR_H;
  }, 30);
}

function togglePickerAvail(id) {
  appData.availability = appData.availability.filter(a => a.id !== id);
  saveData();
  renderAvailWeekPicker();
}

// ── PICKER DRAG ───────────────────────────────────────────────
function startPickerDrag(e, ds) {
  if (e.target.closest('.week-event')) return; // klik op bestaand blok = toggle
  e.preventDefault();

  const col      = e.currentTarget;
  if (e.pointerId !== undefined && col.setPointerCapture) {
    try { col.setPointerCapture(e.pointerId); } catch (_) {}
  }
  const body     = document.getElementById('avail-picker-body');
  const bodyRect = body ? body.getBoundingClientRect() : { top: 0 };
  const relY     = (e.clientY - bodyRect.top) + (body ? body.scrollTop : 0);

  const overlay  = document.createElement('div');
  overlay.style.cssText = [
    'position:absolute','left:2px','right:2px','border-radius:6px',
    'background:rgba(5,150,105,0.28)','border:2px solid #059669',
    'z-index:10','pointer-events:none',
    'display:flex','align-items:center','justify-content:center',
    'font-size:10px','font-weight:700','color:#065F46','overflow:hidden'
  ].join(';');
  col.appendChild(overlay);

  pickerDrag = { ds, col, startY: relY, currentY: relY, overlay };
  updatePickerDragOverlay();
}

function onPickerDragMove(e) {
  if (!pickerDrag) return;
  const body     = document.getElementById('avail-picker-body');
  const bodyRect = body ? body.getBoundingClientRect() : { top: 0 };
  pickerDrag.currentY = (e.clientY - bodyRect.top) + (body ? body.scrollTop : 0);
  updatePickerDragOverlay();
}

function updatePickerDragOverlay() {
  if (!pickerDrag || !pickerDrag.overlay) return;
  const top    = Math.min(pickerDrag.startY, pickerDrag.currentY);
  const height = Math.max(12, Math.abs(pickerDrag.currentY - pickerDrag.startY));
  pickerDrag.overlay.style.top    = top + 'px';
  pickerDrag.overlay.style.height = height + 'px';
  if (height > 22) {
    const s = yToMins(Math.min(pickerDrag.startY, pickerDrag.currentY));
    const e = Math.max(s + 15, yToMins(Math.max(pickerDrag.startY, pickerDrag.currentY)));
    pickerDrag.overlay.textContent = `${minsToTimeStr(s)} – ${minsToTimeStr(e)}`;
  } else {
    pickerDrag.overlay.textContent = '';
  }
}

function endPickerDrag(e) {
  if (!pickerDrag) return;
  const body     = document.getElementById('avail-picker-body');
  const bodyRect = body ? body.getBoundingClientRect() : { top: 0 };
  pickerDrag.currentY = (e.clientY - bodyRect.top) + (body ? body.scrollTop : 0);

  if (pickerDrag.overlay) pickerDrag.overlay.remove();

  const startY  = Math.min(pickerDrag.startY, pickerDrag.currentY);
  const endY    = Math.max(pickerDrag.startY, pickerDrag.currentY);
  const dsLocal = pickerDrag.ds;
  pickerDrag    = null;

  let startMins, endMins;
  if (endY - startY < 8) {
    // Klik: snap naar het exacte uur-slot
    const slotIndex = Math.floor(startY / HOUR_H);
    startMins = (slotIndex + WEEK_START_H) * 60;
    endMins   = startMins + 60;
  } else {
    // Sleep: snap naar kwartieren
    startMins = yToMins(startY);
    endMins   = Math.max(startMins + 15, yToMins(endY));
  }

  const start = `${dsLocal}T${minsToTimeStr(startMins)}`;
  const end   = `${dsLocal}T${minsToTimeStr(Math.min(endMins, 23 * 60))}`;

  appData.availability.push({ id: genId('avail'), title: 'Beschikbaar leermoment', start, end, note: '' });
  saveData();
  renderAvailWeekPicker();
}

// ── WEEKCHECKLIST ─────────────────────────────────────────────
function weekStartStr(date = weekPlanDate) {
  return toInputDate(getMonday(date));
}

function weekEndDateFromStart(weekStart) {
  const d = new Date(weekStart + 'T12:00');
  d.setDate(d.getDate() + 6);
  return d;
}

function localDateTimeAfterHours(startStr, hours) {
  const d = new Date(startStr);
  d.setMinutes(d.getMinutes() + Math.round(Number(hours || 0) * 60));
  return `${toInputDate(d)}T${toInputTime(d)}`;
}

function formatWeekRange(weekStart) {
  const s = new Date(weekStart + 'T12:00');
  const e = weekEndDateFromStart(weekStart);
  const a = s.toLocaleDateString('nl-BE', { day:'numeric', month:'long' });
  const b = e.toLocaleDateString('nl-BE', { day:'numeric', month:'long', year:'numeric' });
  return `${a} – ${b}`;
}

function weekPlanPrev() {
  weekPlanDate = new Date(getMonday(weekPlanDate).getTime() - 7 * 864e5);
  renderWeekPlan();
}

function weekPlanNext() {
  weekPlanDate = new Date(getMonday(weekPlanDate).getTime() + 7 * 864e5);
  renderWeekPlan();
}

function weekPlanToday() {
  weekPlanDate = new Date();
  renderWeekPlan();
}

function populateWeekTaskClassSelect(selected = '') {
  const sel = document.getElementById('week-task-class');
  if (!sel) return;
  sel.innerHTML = '<option value="">— Geen vak —</option>' +
    appData.classes.map(c => `<option value="${c.id}"${c.id === selected ? ' selected' : ''}>${escapeHtml(c.name)}</option>`).join('');
}

function toggleWeekTaskScheduleFields() {
  const checked = document.getElementById('week-task-schedule-toggle')?.checked;
  const fields = document.getElementById('week-task-schedule-fields');
  if (fields) fields.style.display = checked ? 'block' : 'none';
}

function openWeekTaskModal(id = null) {
  const titleEl = document.getElementById('week-task-modal-title');
  const weekStartInput = document.getElementById('week-task-week-start');
  let task = null;

  if (id) task = appData.weekTasks.find(t => t.id === id) || null;
  const ws = task?.weekStart || weekStartStr();

  titleEl.textContent = task ? 'Weektaak aanpassen' : 'Nieuwe weektaak';
  document.getElementById('week-task-id').value = task?.id || '';
  weekStartInput.value = ws;
  document.getElementById('week-task-title').value = task?.title || '';
  document.getElementById('week-task-hours').value = task?.plannedHours ?? 1;
  document.getElementById('week-task-note').value = task?.note || '';
  populateWeekTaskClassSelect(task?.classId || '');

  const hasSchedule = Boolean(task?.scheduledStart);
  document.getElementById('week-task-schedule-toggle').checked = hasSchedule;
  document.getElementById('week-task-date').value = hasSchedule ? toInputDate(task.scheduledStart) : '';
  document.getElementById('week-task-time').value = hasSchedule ? toInputTime(task.scheduledStart) : '18:00';

  const weekEnd = weekEndDateFromStart(ws);
  const dateInput = document.getElementById('week-task-date');
  dateInput.min = ws;
  dateInput.max = toInputDate(weekEnd);

  toggleWeekTaskScheduleFields();
  document.getElementById('week-task-modal').style.display = 'flex';
  setTimeout(() => document.getElementById('week-task-title')?.focus(), 30);
}

function closeWeekTaskModal() {
  document.getElementById('week-task-modal').style.display = 'none';
}

function saveWeekTask() {
  const id = document.getElementById('week-task-id').value;
  const title = document.getElementById('week-task-title').value.trim();
  const classId = document.getElementById('week-task-class').value || null;
  const plannedHours = Number(document.getElementById('week-task-hours').value);
  const weekStart = document.getElementById('week-task-week-start').value || weekStartStr();
  const note = document.getElementById('week-task-note').value.trim();
  const schedule = document.getElementById('week-task-schedule-toggle').checked;

  if (!title) { alert('Geef de weektaak een titel.'); return; }
  if (!Number.isFinite(plannedHours) || plannedHours <= 0) { alert('Geef een geldige geplande tijd in.'); return; }

  let scheduledStart = null;
  let scheduledEnd = null;

  if (schedule) {
    const date = document.getElementById('week-task-date').value;
    const time = document.getElementById('week-task-time').value;
    if (!date || !time) { alert('Kies een dag en starttijd voor de kalender.'); return; }

    const endWeek = toInputDate(weekEndDateFromStart(weekStart));
    if (date < weekStart || date > endWeek) {
      alert('Kies een datum binnen de gekozen week.');
      return;
    }

    scheduledStart = `${date}T${time}`;
    scheduledEnd = localDateTimeAfterHours(scheduledStart, plannedHours);
  }

  if (id) {
    const task = appData.weekTasks.find(t => t.id === id);
    if (!task) return;
    Object.assign(task, { title, classId, plannedHours, weekStart, note, scheduledStart, scheduledEnd });
  } else {
    appData.weekTasks.push({
      id: genId('week'),
      title,
      classId,
      plannedHours,
      weekStart,
      note,
      scheduledStart,
      scheduledEnd,
      done: false,
      completedAt: null,
      createdAt: new Date().toISOString()
    });
  }

  saveData();
  closeWeekTaskModal();
  renderAll();
}

function toggleWeekTaskDone(id) {
  const task = appData.weekTasks.find(t => t.id === id);
  if (!task) return;
  task.done = !task.done;
  task.completedAt = task.done ? new Date().toISOString() : null;
  saveData();
  renderAll();

  if (document.getElementById('week-task-detail-modal')?.style.display === 'flex' && currentWeekTaskId === id) {
    openWeekTaskDetail(id);
  }
}

function deleteWeekTask(id) {
  const task = appData.weekTasks.find(t => t.id === id);
  if (!task) return;
  if (!confirm(`Weektaak "${task.title}" verwijderen?`)) return;
  appData.weekTasks = appData.weekTasks.filter(t => t.id !== id);
  saveData();
  renderAll();
}

function openWeekTaskDetail(id) {
  const task = appData.weekTasks.find(t => t.id === id);
  if (!task) return;
  currentWeekTaskId = id;
  const cls = classById(task.classId);
  const col = cls?.color || '#0F766E';

  document.getElementById('week-task-detail-title').innerHTML =
    `<span style="display:inline-block;width:11px;height:11px;border-radius:3px;background:${col};margin-right:8px"></span>${escapeHtml(task.title)}`;

  document.getElementById('week-task-detail-body').innerHTML = `
    <div class="detail-row"><span class="detail-label">Status</span><span class="detail-value">${task.done ? '✅ Afgewerkt' : '⬜ Nog te doen'}</span></div>
    <div class="detail-row"><span class="detail-label">Week</span><span class="detail-value">${formatWeekRange(task.weekStart)}</span></div>
    <div class="detail-row"><span class="detail-label">Vak</span><span class="detail-value">${cls ? escapeHtml(cls.name) : 'Geen vak'}</span></div>
    <div class="detail-row"><span class="detail-label">Gepland</span><span class="detail-value">${fmtHours(Number(task.plannedHours || 0))}</span></div>
    ${task.scheduledStart ? `<div class="detail-row"><span class="detail-label">Kalender</span><span class="detail-value">${fmtDate(task.scheduledStart)} · ${fmtTime(task.scheduledStart)} – ${fmtTime(task.scheduledEnd)}</span></div>` : '<div class="detail-row"><span class="detail-label">Kalender</span><span class="detail-value">Nog niet ingepland</span></div>'}
    ${task.note ? `<div class="detail-desc">${escapeHtml(task.note)}</div>` : ''}
  `;

  const toggle = document.getElementById('week-task-detail-toggle');
  toggle.textContent = task.done ? '↩ Terug openzetten' : '✓ Afvinken';
  toggle.className = task.done ? 'btn-outline' : 'btn-primary';
  document.getElementById('week-task-detail-modal').style.display = 'flex';
}

function closeWeekTaskDetail() {
  document.getElementById('week-task-detail-modal').style.display = 'none';
  currentWeekTaskId = null;
}

function toggleCurrentWeekTaskDone() {
  if (!currentWeekTaskId) return;
  const id = currentWeekTaskId;
  toggleWeekTaskDone(id);
}

function editCurrentWeekTask() {
  if (!currentWeekTaskId) return;
  const id = currentWeekTaskId;
  closeWeekTaskDetail();
  openWeekTaskModal(id);
}

function deleteCurrentWeekTask() {
  if (!currentWeekTaskId) return;
  const id = currentWeekTaskId;
  closeWeekTaskDetail();
  deleteWeekTask(id);
}

function renderWeekPlan() {
  const period = document.getElementById('weekplan-period');
  const summary = document.getElementById('weekplan-summary');
  const list = document.getElementById('weekplan-list');
  if (!period || !summary || !list) return;

  const ws = weekStartStr();
  period.textContent = formatWeekRange(ws);

  const tasks = appData.weekTasks
    .filter(t => t.weekStart === ws)
    .sort((a,b) => {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (a.scheduledStart && b.scheduledStart) return new Date(a.scheduledStart) - new Date(b.scheduledStart);
      if (a.scheduledStart) return -1;
      if (b.scheduledStart) return 1;
      return String(a.title).localeCompare(String(b.title), 'nl');
    });

  const planned = tasks.reduce((s,t) => s + Number(t.plannedHours || 0), 0);
  const doneHours = tasks.filter(t => t.done).reduce((s,t) => s + Number(t.plannedHours || 0), 0);
  const doneCount = tasks.filter(t => t.done).length;
  const pct = planned > 0 ? Math.round(doneHours / planned * 100) : 0;

  const currentWs = weekStartStr(new Date());
  const overdue = ws === currentWs
    ? appData.weekTasks.filter(t => !t.done && t.weekStart < currentWs)
    : [];

  summary.innerHTML = `
    ${overdue.length ? `<div class="weekplan-overdue">⚠️ <strong>${overdue.length} open weekta${overdue.length === 1 ? 'ak' : 'ken'} uit vorige weken.</strong> Kijk terug naar eerdere weken om ze af te werken of te verplaatsen.</div>` : ''}
    <div class="weekplan-summary-grid">
      <div class="weekplan-stat"><span>${tasks.length}</span><small>taken deze week</small></div>
      <div class="weekplan-stat"><span>${doneCount}/${tasks.length}</span><small>afgevinkt</small></div>
      <div class="weekplan-stat"><span>${fmtHours(planned)}</span><small>gepland</small></div>
      <div class="weekplan-stat"><span>${fmtHours(doneHours)}</span><small>afgerond</small></div>
    </div>
    <div class="weekplan-progress"><div class="weekplan-progress-fill" style="width:${pct}%"></div></div>
    <div class="weekplan-progress-label">${pct}% van je geplande uren afgevinkt</div>
  `;

  if (!tasks.length) {
    list.innerHTML = `<div class="empty-state">
      <div class="empty-state-icon">☑️</div>
      <div class="empty-state-title">Nog geen weektaken</div>
      <div class="empty-state-sub">Voeg toe wat je tegen het einde van deze week gedaan wilt hebben.</div>
      <button class="btn-primary weekplan-empty-btn" onclick="openWeekTaskModal()">+ Eerste weektaak</button>
    </div>`;
    return;
  }

  list.innerHTML = '<div class="weektask-list">' + tasks.map(task => {
    const cls = classById(task.classId);
    const col = cls?.color || '#0F766E';
    const when = task.scheduledStart
      ? `📅 ${fmtDate(task.scheduledStart)} · ${fmtTime(task.scheduledStart)}–${fmtTime(task.scheduledEnd)}`
      : '📅 Nog niet in kalender geplaatst';
    return `<div class="weektask-card${task.done ? ' done' : ''}" style="border-left-color:${col}">
      <button class="weektask-check" onclick="toggleWeekTaskDone('${task.id}')" aria-label="Taak afvinken">${task.done ? '✓' : ''}</button>
      <div class="weektask-main" onclick="openWeekTaskDetail('${task.id}')">
        <div class="weektask-title">${escapeHtml(task.title)}</div>
        <div class="weektask-meta">
          <span class="weektask-hours">⏱ ${fmtHours(Number(task.plannedHours || 0))}</span>
          ${cls ? `<span><i style="background:${col}"></i>${escapeHtml(cls.name)}</span>` : ''}
          <span>${when}</span>
        </div>
        ${task.note ? `<div class="weektask-note">${escapeHtml(task.note)}</div>` : ''}
      </div>
      <div class="weektask-actions">
        <button class="btn-icon" onclick="openWeekTaskModal('${task.id}')" title="Aanpassen">✎</button>
        <button class="btn-icon del" onclick="deleteWeekTask('${task.id}')" title="Verwijderen">🗑</button>
      </div>
    </div>`;
  }).join('') + '</div>';
}

// ── VAK-CONFIDENCE ────────────────────────────────────────────
function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function confidenceBand(score) {
  const n = Number(score);
  if (n < 25) return { key:'critical', label:'Grote achterstand', icon:'🔴', color:'#DC2626' };
  if (n < 50) return { key:'low', label:'Achterstand', icon:'🟠', color:'#EA580C' };
  if (n < 70) return { key:'medium', label:'Redelijk mee', icon:'🟡', color:'#CA8A04' };
  if (n < 85) return { key:'good', label:'Goed mee', icon:'🟢', color:'#16A34A' };
  return { key:'strong', label:'Zeer zeker', icon:'🔵', color:'#2563EB' };
}

function ensureConfidenceSubjects() {
  if (!Array.isArray(appData.confidenceSubjects)) {
    appData.confidenceSubjects = appData.classes.map(c => ({
      id: c.id,
      classId: c.id,
      name: c.name,
      color: c.color,
      collapsed: false
    }));
  }

  appData.confidenceSubjects = appData.confidenceSubjects
    .filter(s => s && s.id)
    .map((s, index) => ({
      id: s.id,
      classId: s.classId || null,
      name: String(s.name || 'Vak'),
      color: s.color || getClassPalette(index),
      collapsed: Boolean(s.collapsed)
    }));

  return appData.confidenceSubjects;
}

function confidenceSubjectView(subject) {
  const cls = subject.classId ? classById(subject.classId) : null;
  return {
    id: subject.id,
    classId: subject.classId || null,
    name: cls?.name || subject.name || 'Vak',
    color: cls?.color || subject.color || '#6366F1',
    collapsed: Boolean(subject.collapsed)
  };
}

function confidenceSubjectById(subjectId) {
  ensureConfidenceSubjects();
  return appData.confidenceSubjects.find(s => s.id === subjectId) || null;
}

function ensureConfidenceSubjectData(subjectId) {
  let data = appData.confidence[subjectId];

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    data = { parts: [], note: '' };
    appData.confidence[subjectId] = data;
  }

  // Migratie van het oudere systeem met één algemene score.
  if (!Array.isArray(data.parts)) {
    const oldScore = data.score;
    data.parts = [];
    if (oldScore !== undefined && oldScore !== null && oldScore !== '' && Number.isFinite(Number(oldScore))) {
      data.parts.push({
        id: genId('confpart'),
        name: 'Algemeen',
        score: Math.max(0, Math.min(100, Math.round(Number(oldScore)))),
        weight: 100
      });
    }
    delete data.score;
  }

  data.parts = data.parts.map(p => ({
    id: p.id || genId('confpart'),
    name: String(p.name || 'Nieuw deel'),
    score: Math.max(0, Math.min(100, Number.isFinite(Number(p.score)) ? Math.round(Number(p.score)) : 50)),
    weight: Math.max(0, Math.min(100, Number.isFinite(Number(p.weight)) ? Number(p.weight) : 0))
  }));

  if (typeof data.note !== 'string') data.note = '';
  return data;
}

function confidenceMetrics(subjectId) {
  const data = ensureConfidenceSubjectData(subjectId);
  const parts = data.parts;
  const totalWeight = parts.reduce((sum,p) => sum + Number(p.weight || 0), 0);
  const roundedWeight = Math.round(totalWeight * 100) / 100;
  const validWeight = Math.abs(roundedWeight - 100) < 0.001 && parts.length > 0;
  const weightedPoints = parts.reduce((sum,p) => sum + (Number(p.score || 0) * Number(p.weight || 0) / 100), 0);
  const overall = validWeight ? Math.round(weightedPoints * 10) / 10 : null;
  return { data, parts, totalWeight: roundedWeight, validWeight, weightedPoints, overall };
}

function openConfidenceSubjectModal() {
  ensureConfidenceSubjects();
  const select = document.getElementById('confidence-subject-class');
  const usedClassIds = new Set(appData.confidenceSubjects.map(s => s.classId).filter(Boolean));
  const available = appData.classes.filter(c => !usedClassIds.has(c.id));

  select.innerHTML = '<option value="">— Eigen vak —</option>' +
    available.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');

  document.getElementById('confidence-subject-name').value = '';
  document.getElementById('confidence-subject-color').value = getClassPalette(appData.confidenceSubjects.length);
  document.getElementById('confidence-subject-modal').style.display = 'flex';
  setTimeout(() => document.getElementById('confidence-subject-name')?.focus(), 30);
}

function closeConfidenceSubjectModal() {
  document.getElementById('confidence-subject-modal').style.display = 'none';
}

function confidenceSubjectClassChanged() {
  const classId = document.getElementById('confidence-subject-class').value;
  const cls = classById(classId);
  if (!cls) return;
  document.getElementById('confidence-subject-name').value = cls.name;
  document.getElementById('confidence-subject-color').value = cls.color;
}

function saveConfidenceSubject() {
  ensureConfidenceSubjects();

  const classId = document.getElementById('confidence-subject-class').value || null;
  const cls = classId ? classById(classId) : null;
  const name = document.getElementById('confidence-subject-name').value.trim();
  const color = document.getElementById('confidence-subject-color').value || '#6366F1';

  if (!name) {
    alert('Geef het vak een naam.');
    return;
  }

  if (classId && appData.confidenceSubjects.some(s => s.classId === classId)) {
    alert('Dit vak staat al in Vak-confidence.');
    return;
  }

  const id = classId || genId('confsubject');
  appData.confidenceSubjects.push({
    id,
    classId,
    name: cls?.name || name,
    color: cls?.color || color,
    collapsed: false
  });

  // Als een klasse eerder uit Confidence verwijderd werd, blijft de oude confidence-data
  // onder hetzelfde class-id bestaan en verschijnt ze nu automatisch terug.
  ensureConfidenceSubjectData(id);

  saveData();
  closeConfidenceSubjectModal();
  renderConfidence();
  renderConfidenceWarning();
}

function removeConfidenceSubject(subjectId) {
  const subject = confidenceSubjectById(subjectId);
  if (!subject) return;
  const view = confidenceSubjectView(subject);

  if (!confirm(`"${view.name}" uit Vak-confidence verwijderen?\n\nDit verwijdert het vak niet uit je kalender of uit Klasses beheren.`)) return;

  appData.confidenceSubjects = appData.confidenceSubjects.filter(s => s.id !== subjectId);

  // Voor een volledig apart confidence-vak verwijderen we ook de bijbehorende data.
  // Voor een gekoppelde klasse bewaren we de data zodat opnieuw toevoegen niets verliest.
  if (!subject.classId) delete appData.confidence[subjectId];

  saveData();
  renderConfidence();
  renderConfidenceWarning();
}

function toggleConfidenceSubject(subjectId) {
  const subject = confidenceSubjectById(subjectId);
  if (!subject) return;
  subject.collapsed = !subject.collapsed;
  saveData();
  renderConfidence();
}

function addConfidencePart(subjectId) {
  const { data, totalWeight } = confidenceMetrics(subjectId);
  const remaining = Math.max(0, Math.round((100 - totalWeight) * 100) / 100);
  data.parts.push({
    id: genId('confpart'),
    name: data.parts.length ? `Deel ${data.parts.length + 1}` : 'Hoofdstuk 1',
    score: 50,
    weight: remaining
  });
  data.updatedAt = new Date().toISOString();
  saveData();
  renderConfidence();
  renderConfidenceWarning();
}

function deleteConfidencePart(subjectId, partId) {
  const data = ensureConfidenceSubjectData(subjectId);
  const part = data.parts.find(p => p.id === partId);
  if (!part) return;
  if (!confirm(`Confidence-deel "${part.name}" verwijderen?`)) return;
  data.parts = data.parts.filter(p => p.id !== partId);
  data.updatedAt = new Date().toISOString();
  saveData();
  renderConfidence();
  renderConfidenceWarning();
}

function updateConfidencePart(subjectId, partId, field, value) {
  const data = ensureConfidenceSubjectData(subjectId);
  const part = data.parts.find(p => p.id === partId);
  if (!part) return;

  if (field === 'name') {
    part.name = String(value || '').trim() || 'Naamloos deel';
  } else if (field === 'score') {
    part.score = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
  } else if (field === 'weight') {
    part.weight = Math.max(0, Math.min(100, Number(value) || 0));
  }

  data.updatedAt = new Date().toISOString();
  saveData();
  renderConfidence();
  renderConfidenceWarning();
}

function saveConfidenceNote(subjectId, value) {
  const data = ensureConfidenceSubjectData(subjectId);
  data.note = String(value || '').trim();
  data.updatedAt = new Date().toISOString();
  saveData();
}

function getConfidenceItems() {
  ensureConfidenceSubjects();

  return appData.confidenceSubjects.map(subject => {
    const view = confidenceSubjectView(subject);
    const metrics = confidenceMetrics(subject.id);
    return {
      subject,
      view,
      data: metrics.data,
      parts: metrics.parts,
      totalWeight: metrics.totalWeight,
      validWeight: metrics.validWeight,
      score: metrics.overall
    };
  });
}

function renderConfidenceAlert(items) {
  const alert = document.getElementById('confidence-alert');
  if (!alert) return;

  const incomplete = items.filter(x => !x.validWeight);
  const low = items.filter(x => x.validWeight && x.score !== null && x.score < 50);

  if (!items.length) {
    alert.innerHTML = `<div class="confidence-alert unset">
      <div class="confidence-alert-icon">➕</div>
      <div><strong>Nog geen confidence-vakken</strong>
      <div>Voeg alleen de echte schoolvakken toe waarvoor je je voortgang wilt volgen.</div></div>
    </div>`;
  } else if (low.length) {
    const worst = low.slice(0,3).map(x => `${escapeHtml(x.view.name)} ${x.score}%`).join(' · ');
    alert.innerHTML = `<div class="confidence-alert critical">
      <div class="confidence-alert-icon">🚨</div>
      <div><strong>${low.length} vak${low.length === 1 ? '' : 'ken'} onder 50% gewogen confidence</strong>
      <div>${worst}</div></div>
    </div>`;
  } else if (incomplete.length) {
    alert.innerHTML = `<div class="confidence-alert unset">
      <div class="confidence-alert-icon">⚖️</div>
      <div><strong>${incomplete.length} vak${incomplete.length === 1 ? '' : 'ken'} nog niet volledig gewogen</strong>
      <div>De examengewichten moeten per vak samen exact 100% zijn voordat de eind-confidence geldig is.</div></div>
    </div>`;
  } else {
    alert.innerHTML = `<div class="confidence-alert good">
      <div class="confidence-alert-icon">✅</div>
      <div><strong>Geen confidence-alarm</strong><div>Alle confidence-vakken zijn volledig gewogen en staan momenteel op minstens 50%.</div></div>
    </div>`;
  }
}

function renderConfidence() {
  const cont = document.getElementById('confidence-list');
  if (!cont) return;

  const items = getConfidenceItems().sort((a,b) => {
    if (a.validWeight && b.validWeight) return a.score - b.score;
    if (a.validWeight) return -1;
    if (b.validWeight) return 1;
    return a.view.name.localeCompare(b.view.name, 'nl');
  });

  renderConfidenceAlert(items);

  if (!items.length) {
    cont.innerHTML = `<div class="empty-state">
      <div class="empty-state-icon">🎓</div>
      <div class="empty-state-title">Geen vakken in Confidence</div>
      <div class="empty-state-sub">Voeg alleen schoolvakken toe. Dingen zoals Familie hoeven hier dus niet te staan.</div>
      <button class="btn-primary confidence-empty-add" onclick="openConfidenceSubjectModal()">+ Vak toevoegen</button>
    </div>`;
    return;
  }

  cont.innerHTML = '<div class="confidence-subject-list">' + items.map(item => {
    const { subject, view, data, parts, totalWeight, validWeight, score } = item;
    const band = validWeight ? confidenceBand(score) : null;
    const remaining = Math.round((100 - totalWeight) * 100) / 100;
    const isCollapsed = Boolean(subject.collapsed);

    const weightMessage = validWeight
      ? '<span class="confidence-weight-ok">✓ Examengewicht = 100%</span>'
      : totalWeight < 100
        ? `<span class="confidence-weight-warn">Nog ${Math.abs(remaining)}% te verdelen</span>`
        : `<span class="confidence-weight-error">${Math.abs(remaining)}% te veel verdeeld</span>`;

    const partRows = parts.length
      ? parts.map(part => {
          const contribution = Math.round((part.score * part.weight / 100) * 10) / 10;
          const pBand = confidenceBand(part.score);
          return `<div class="confidence-part-row">
            <div class="confidence-part-name-wrap">
              <input class="confidence-part-name" type="text" value="${escapeHtml(part.name)}"
                onchange="updateConfidencePart('${subject.id}','${part.id}','name',this.value)"
                aria-label="Naam onderdeel">
            </div>
            <div class="confidence-part-score">
              <div class="confidence-part-label">Confidence</div>
              <div class="confidence-part-score-line">
                <input type="range" min="0" max="100" step="1" value="${part.score}"
                  oninput="this.nextElementSibling.value=this.value"
                  onchange="updateConfidencePart('${subject.id}','${part.id}','score',this.value)">
                <input type="number" min="0" max="100" step="1" value="${part.score}"
                  onchange="updateConfidencePart('${subject.id}','${part.id}','score',this.value)">
                <span>%</span>
              </div>
              <div class="confidence-part-band ${pBand.key}">${pBand.icon} ${pBand.label}</div>
            </div>
            <div class="confidence-part-weight">
              <div class="confidence-part-label">Op examen</div>
              <div class="confidence-weight-input">
                <input type="number" min="0" max="100" step="1" value="${part.weight}"
                  onchange="updateConfidencePart('${subject.id}','${part.id}','weight',this.value)">
                <span>%</span>
              </div>
              <div class="confidence-contribution">→ ${contribution} punt${contribution === 1 ? '' : 'en'} confidence</div>
            </div>
            <button class="confidence-part-delete" onclick="deleteConfidencePart('${subject.id}','${part.id}')" title="Deel verwijderen">×</button>
          </div>`;
        }).join('')
      : '<div class="confidence-no-parts">Nog geen delen. Voeg bijvoorbeeld “Theorie”, “Hoofdstuk 1” of “Oefeningen” toe.</div>';

    return `<section class="confidence-subject-card${isCollapsed ? ' collapsed' : ''}" data-subject-id="${subject.id}">
      <div class="confidence-subject-head confidence-subject-toggle" onclick="toggleConfidenceSubject('${subject.id}')">
        <div class="confidence-subject-heading-main">
          <button class="confidence-chevron" aria-label="${isCollapsed ? 'Openklappen' : 'Dichtklappen'}" title="${isCollapsed ? 'Openklappen' : 'Dichtklappen'}">${isCollapsed ? '›' : '⌄'}</button>
          <div>
            <div class="confidence-subject-title"><span style="background:${view.color}"></span>${escapeHtml(view.name)}</div>
            <div class="confidence-subject-weight">${weightMessage} · totaal ${totalWeight}%</div>
          </div>
        </div>

        <div class="confidence-head-actions">
          <div class="confidence-overall ${validWeight ? band.key : 'unset'}">
            <span class="confidence-overall-label">Gewogen score</span>
            <strong>${validWeight ? score + '%' : '—'}</strong>
            <small>${validWeight ? band.icon + ' ' + band.label : 'Eerst gewichten naar 100%'}</small>
          </div>
          <button class="confidence-remove-subject" onclick="event.stopPropagation();removeConfidenceSubject('${subject.id}')" title="Vak uit Confidence verwijderen">🗑</button>
        </div>
      </div>

      <div class="confidence-subject-body"${isCollapsed ? ' style="display:none"' : ''}>
        <div class="confidence-parts">
          ${partRows}
        </div>

        <div class="confidence-subject-actions">
          <button class="btn-outline confidence-add-part" onclick="addConfidencePart('${subject.id}')">+ Deel toevoegen</button>
        </div>

        <label class="confidence-note-label">Algemene notitie voor dit vak</label>
        <textarea class="confidence-note" rows="2" placeholder="Bijv. hoofdstuk 5 eerst herhalen"
          onchange="saveConfidenceNote('${subject.id}',this.value)">${escapeHtml(data.note || '')}</textarea>
      </div>
    </section>`;
  }).join('') + '</div>';

  saveData();
}

function renderConfidenceWarning() {
  const cont = document.getElementById('confidence-warning');
  if (!cont) return;

  const items = getConfidenceItems();

  const low = items
    .filter(x => x.validWeight && x.score < 50)
    .sort((a,b) => a.score - b.score);

  const incomplete = items.filter(x => !x.validWeight);

  if (!items.length) {
    cont.innerHTML = '<div class="widget-empty">Geen confidence-vakken ingesteld</div>';
  } else if (low.length) {
    cont.innerHTML = low.slice(0,3).map(x => `<div class="widget-item" onclick="showTab('confidence')">
      <div class="widget-item-title"><span class="confidence-mini-dot"></span>${escapeHtml(x.view.name)}</div>
      <div class="widget-item-meta">${x.score}% · ${confidenceBand(x.score).label}</div>
    </div>`).join('') + (low.length > 3 ? `<div class="widget-empty">+${low.length-3} meer</div>` : '');
  } else if (incomplete.length) {
    cont.innerHTML = `<div class="widget-item" onclick="showTab('confidence')"><div class="widget-item-title">⚖️ Gewichten aanvullen</div><div class="widget-item-meta">${incomplete.length} vak${incomplete.length === 1 ? '' : 'ken'} niet op 100%</div></div>`;
  } else {
    cont.innerHTML = '<div class="widget-empty">Geen alarm — alles volledig gewogen en ≥ 50%</div>';
  }
}

// ── CLASSES ───────────────────────────────────────────────────
function populateClassSelect(selectId) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  sel.innerHTML = '<option value="">— Geen klasse —</option>' +
    appData.classes.map(c => `<option value="${c.id}">${c.name}</option>`).join('');
}

function openClassModal(id = null) {
  const titleEl = document.getElementById('class-modal-title');
  if (id) {
    const cls = appData.classes.find(c => c.id === id);
    if (!cls) return;
    titleEl.textContent = 'Klasse aanpassen';
    document.getElementById('class-id').value    = cls.id;
    document.getElementById('class-name').value  = cls.name;
    document.getElementById('class-color').value = cls.color;
  } else {
    titleEl.textContent = 'Nieuwe klasse';
    document.getElementById('class-id').value    = '';
    document.getElementById('class-name').value  = '';
    document.getElementById('class-color').value = getClassPalette(appData.classes.length);
  }
  document.getElementById('class-modal').style.display = 'flex';
}

function closeClassModal() {
  document.getElementById('class-modal').style.display = 'none';
}

function saveClass() {
  const name = document.getElementById('class-name').value.trim();
  if (!name) { alert('Geef een naam in voor de klasse.'); return; }
  const color   = document.getElementById('class-color').value;
  const existId = document.getElementById('class-id').value;
  if (existId) {
    const idx = appData.classes.findIndex(c => c.id === existId);
    if (idx !== -1) { appData.classes[idx].name = name; appData.classes[idx].color = color; }
  } else {
    appData.classes.push({ id: genId('class'), name, color });
  }
  saveData();
  closeClassModal();
  renderClassesList();
  renderCalendar();
}

function deleteClass(id) {
  if (!confirm('Klasse verwijderen? Items behouden hun data maar verliezen de klasse-koppeling.')) return;

  const cls = appData.classes.find(c => c.id === id);
  ensureConfidenceSubjects();

  // Als dit vak ook in Confidence staat, maak het daar zelfstandig in plaats van het mee te verwijderen.
  appData.confidenceSubjects.forEach(s => {
    if (s.classId === id) {
      s.classId = null;
      s.name = cls?.name || s.name;
      s.color = cls?.color || s.color;
    }
  });

  appData.classes = appData.classes.filter(c => c.id !== id);
  appData.events.forEach(e => { if (e.classId === id) e.classId = null; });
  appData.weekTasks.forEach(t => { if (t.classId === id) t.classId = null; });

  saveData();
  renderClassesList();
  renderCalendar();
  renderConfidenceWarning();
}

function renderClassesList() {
  const cont = document.getElementById('classes-list');
  if (!cont) return;
  if (appData.classes.length === 0) {
    cont.innerHTML = `<div class="empty-state">
      <div class="empty-state-icon">🎨</div>
      <div class="empty-state-title">Geen klasses</div>
      <div class="empty-state-sub">Maak je eerste klasse aan</div>
    </div>`; return;
  }
  cont.innerHTML = `<div class="classes-grid">${appData.classes.map(cls => `
    <div class="class-card">
      <div class="class-color-swatch" style="background:${cls.color}"></div>
      <div class="class-name">${cls.name}</div>
      <div class="class-actions">
        <button class="btn-icon" onclick="openClassModal('${cls.id}')" title="Aanpassen">✎</button>
        <button class="btn-icon del" onclick="deleteClass('${cls.id}')" title="Verwijderen">🗑</button>
      </div>
    </div>`).join('')}</div>`;
}

// ── SIDEBAR WIDGETS ───────────────────────────────────────────
function renderTodayOverview() {
  const cont = document.getElementById('today-overview');
  if (!cont) return;
  const items = itemsForDay(toInputDate(new Date()));
  if (items.length === 0) {
    cont.innerHTML = '<div class="widget-empty">Niets gepland vandaag</div>'; return;
  }
  cont.innerHTML = items.slice(0,5).map(item => {
    const col = item._avail ? '#059669' : eventColor(item);
    return `<div class="widget-item" onclick="${itemOpenAction(item)}('${item.id}')">
      <div class="widget-item-title">
        <span style="display:inline-block;width:7px;height:7px;border-radius:2px;background:${col};flex-shrink:0"></span>
        ${item.title}
      </div>
      <div class="widget-item-meta">${fmtTime(item.start)}</div>
    </div>`;
  }).join('') + (items.length > 5 ? `<div class="widget-empty" style="margin-top:4px">+${items.length-5} meer</div>` : '');
}

function renderTomorrowOverview() {
  const cont = document.getElementById('tomorrow-overview');
  if (!cont) return;
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const items = itemsForDay(toInputDate(tomorrow));
  if (items.length === 0) {
    cont.innerHTML = '<div class="widget-empty">Niets gepland morgen</div>'; return;
  }
  cont.innerHTML = items.slice(0,5).map(item => {
    const col = item._avail ? '#059669' : eventColor(item);
    return `<div class="widget-item" onclick="${itemOpenAction(item)}('${item.id}')">
      <div class="widget-item-title">
        <span style="display:inline-block;width:7px;height:7px;border-radius:2px;background:${col};flex-shrink:0"></span>
        ${item.title}
      </div>
      <div class="widget-item-meta">${fmtTime(item.start)}</div>
    </div>`;
  }).join('') + (items.length > 5 ? `<div class="widget-empty" style="margin-top:4px">+${items.length-5} meer</div>` : '');
}

function renderUpcomingDeadlines() {
  const cont = document.getElementById('upcoming-deadlines');
  if (!cont) return;
  const now = new Date();
  const dl  = appData.events
    .filter(e => e.type === 'Deadline' && !['Afgewerkt','Geannuleerd'].includes(e.status) && new Date(e.start) >= now)
    .sort((a,b) => new Date(a.start) - new Date(b.start))
    .slice(0,5);
  if (dl.length === 0) {
    cont.innerHTML = '<div class="widget-empty">Geen komende deadlines</div>'; return;
  }
  cont.innerHTML = dl.map(d => {
    const dt   = new Date(d.start);
    const days = Math.ceil((dt - now) / 864e5);
    const col  = days <= 1 ? '#EF4444' : days <= 3 ? '#F97316' : days <= 7 ? '#EAB308' : 'rgba(255,255,255,0.38)';
    const when = days === 0 ? 'Vandaag!' : days === 1 ? 'Morgen' : `${days} dagen`;
    return `<div class="widget-item" onclick="openEventDetail('${d.id}')">
      <div class="widget-item-title">${d.title}</div>
      <div class="widget-item-meta" style="color:${col}">${fmtDate(d.start)} &middot; ${when}</div>
    </div>`;
  }).join('');
}

function renderStudyHours() {
  const cont = document.getElementById('study-hours');
  if (!cont) return;
  cont.innerHTML = _buildStudyHoursWidget(0, 'study-hours');
}

function renderStudyHoursNext() {
  const cont = document.getElementById('study-hours-next');
  if (!cont) return;
  cont.innerHTML = _buildStudyHoursWidget(1, 'study-hours-next');
}

function _buildStudyHoursWidget(weekOffset, _id) {
  const now = new Date();
  const wkS = getMonday(now);
  wkS.setDate(wkS.getDate() + weekOffset * 7);
  const wkE = new Date(wkS);
  wkE.setDate(wkE.getDate() + 7);

  const map = {};
  const timeEditBuckets = {};

  // Eigen studieblokken, taken en zelf toegevoegde lessen.
  appData.events.forEach(e => {
    if (!e.classId || isExcludedFromStudyStats(e)) return;
    if (!['Studieblok','Les','Taak'].includes(e.type)) return;
    const s = new Date(e.start);
    if (s < wkS || s >= wkE) return;

    const h = e.end
      ? Math.max(0, (new Date(e.end) - s) / 3600e3)
      : Math.max(0, Number(e.plannedHours || 0));

    if (!Number.isFinite(h) || h <= 0) return;
    map[e.classId] = (map[e.classId] || 0) + h;
  });

  // Weekchecklist-taken, ook als ze niet op een exact uur ingepland zijn.
  const weekKey = toInputDate(wkS);
  appData.weekTasks.forEach(t => {
    if (!t.classId || isExcludedFromStudyStats(t)) return;

    const scheduledInWeek = Boolean(
      t.scheduledStart &&
      new Date(t.scheduledStart) >= wkS &&
      new Date(t.scheduledStart) < wkE
    );
    if (t.weekStart !== weekKey && !scheduledInWeek) return;

    const h = Math.max(0, Number(t.plannedHours || 0));
    if (!Number.isFinite(h) || h <= 0) return;
    map[t.classId] = (map[t.classId] || 0) + h;
  });

  // Voeg zichtbare TimeEdit-lessen toe. Het course-veld bepaalt het vak.
  // Een TimeEdit-event telt maar één keer, ook bij meerdere course-namen.
  if (isTimeEditEnabled()) {
    const hiddenUids = new Set(appData.hiddenExternalUids || []);
    const countedUids = new Set();

    externalEvents.forEach(ev => {
      if (!ev?.start || !ev?.end || hiddenUids.has(ev.uid)) return;
      const uid = ev.uid || ev.id;
      if (countedUids.has(uid)) return;

      const s = new Date(ev.start).getTime();
      const e = new Date(ev.end).getTime();
      if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return;

      // Ook een les die over de weekgrens loopt, telt in de juiste week mee.
      const durationH = (Math.min(e, wkE.getTime()) - Math.max(s, wkS.getTime())) / 3600e3;
      if (durationH <= 0) return;

      const bucket = resolveTimeEditStudyBucket(ev);
      if (!bucket?.key || isExcludedFromStudyStats(bucket)) return;
      // Onbekende events zonder course-info worden niet als studievak gegokt.
      if (!bucket.classId && !(ev.courseNames || []).length) return;

      countedUids.add(uid);
      timeEditBuckets[bucket.key] = { name: bucket.name, color: bucket.color };
      map[bucket.key] = (map[bucket.key] || 0) + durationH;
    });
  }

  const entries = Object.entries(map)
    .filter(([key, h]) => h > 0 && (classById(key) || timeEditBuckets[key]))
    .sort((a,b) => b[1] - a[1]);

  if (entries.length === 0) return `<div class="widget-empty">Geen studieuren gepland</div>`;
  const maxH = Math.max(...entries.map(e => e[1]));

  return entries.map(([key, h]) => {
    const cls = classById(key) || timeEditBuckets[key];
    const pct = (h / maxH) * 100;
    const lbl = h % 1 === 0 ? `${h}u` : `${h.toFixed(1)}u`;
    return `<div class="study-bar">
      <div class="study-bar-labels"><span>${escapeHtml(cls.name)}</span><span>${lbl}</span></div>
      <div class="study-bar-track"><div class="study-bar-fill" style="width:${pct}%;background:${cls.color}"></div></div>
    </div>`;
  }).join('');
}

// ── SEARCH & FILTER ───────────────────────────────────────────
function searchAndFilter() {
  const active = document.querySelector('.tab-content.active');
  if (!active) return;
  if (active.id === 'tab-taken') renderEventsList();
}

// ── STATISTIEKEN ──────────────────────────────────────────────
function statsIncludeTimeEditLessons() {
  return localStorage.getItem('stats_include_timeedit_lessons') !== '0';
}

function setStatsIncludeTimeEditLessons(include) {
  localStorage.setItem('stats_include_timeedit_lessons', include ? '1' : '0');
  renderStats();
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
    { hit: course.includes('bachelorproef'), cls: c => c.includes('bachelorproef') },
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

function isExcludedFromStudyStats(item) {
  if (!item) return false;
  const type = String(item.type || '').trim().toLowerCase();
  if (type === 'sport' || type === 'familie') return true;

  const cls = item.classId ? classById(item.classId) : null;
  const className = String(cls?.name || '').trim().toLowerCase();
  return className === 'sport' || className === 'familie';
}

function renderStats() {
  const cont = document.getElementById('stats-content');
  if (!cont) return;

  const now = new Date();

  // ── 1. Alle afgewerkte items met tijdsduur ──────────────────
  const TIMED_TYPES = ['Studieblok','Les','Taak','Evenement','Andere'];
  const completedEvents = appData.events.filter(e =>
    e.status === 'Afgewerkt' && e.end && !isExcludedFromStudyStats(e)
  );

  // Afgevinkte weektaken tellen mee als gewone voltooide taken.
  // Hun geplande uren worden gebruikt voor "Totaal gestudeerd" en "Voltooide uren per vak".
  const completedWeekTasks = appData.weekTasks
    .filter(t => t.done && !isExcludedFromStudyStats(t))
    .map(t => ({
      id: t.id,
      title: t.title,
      type: 'Taak',
      classId: t.classId || null,
      status: 'Afgewerkt',
      _weekTask: true,
      _statsHours: Math.max(0, Number(t.plannedHours || 0)),
      start: t.scheduledStart || (t.completedAt ? t.completedAt.slice(0,16) : `${t.weekStart || toInputDate(new Date())}T12:00`),
      end: t.scheduledEnd || null
    }));

  const completed = [...completedEvents, ...completedWeekTasks];

  // Trofeekast per type
  const typeLabels = {
    Studieblok: '📘 Studieblokken',
    Les:        '🏫 Lessen',
    Taak:       '✅ Taken',
    Deadline:   '⏰ Deadlines',
    Evenement:  '🎉 Evenementen',
    Andere:     '📎 Andere',
  };

  // Uren per klasse (alleen items met een tijdsduur)
  const byClass   = {};
  let grandTotal  = 0;
  const byType    = {};
  let totalCount  = 0;

  completed.forEach(ev => {
    totalCount++;
    // Count per type
    byType[ev.type] = (byType[ev.type] || 0) + 1;
    // Hours per class (only if has real duration)
    const h = ev._weekTask
      ? Math.max(0, Number(ev._statsHours || 0))
      : Math.max(0, (new Date(ev.end) - new Date(ev.start)) / 3600e3);
    if (h > 0 && TIMED_TYPES.includes(ev.type)) {
      const key = ev.classId || '__none__';
      byClass[key] = (byClass[key] || 0) + h;
      grandTotal   += h;
    }
  });

  // TimeEdit-laag: alleen lessen die al afgelopen zijn en niet verborgen werden.
  const includeTimeEditLessons = statsIncludeTimeEditLessons();
  const timeEditByClass = {};
  const timeEditMeta = {};
  let timeEditTotal = 0;

  externalEvents.forEach(ev => {
    if (!ev?.start || !ev?.end) return;
    if (appData.hiddenExternalUids.includes(ev.uid)) return;
    if (new Date(ev.end) > now) return;

    const h = Math.max(0, (new Date(ev.end) - new Date(ev.start)) / 3600e3);
    if (h <= 0) return;

    const bucket = resolveTimeEditStudyBucket(ev);
    if (!bucket?.key) return;

    timeEditByClass[bucket.key] = (timeEditByClass[bucket.key] || 0) + h;
    timeEditMeta[bucket.key] = bucket;
    timeEditTotal += h;
  });

  const displayByClass = { ...byClass };
  if (includeTimeEditLessons) {
    Object.entries(timeEditByClass).forEach(([key, h]) => {
      displayByClass[key] = (displayByClass[key] || 0) + h;
    });
  }

  const barsGrandTotal = grandTotal + (includeTimeEditLessons ? timeEditTotal : 0);
  const classEntries = Object.entries(displayByClass).sort((a,b) => b[1]-a[1]);
  const maxH = classEntries.length ? Math.max(...classEntries.map(e=>e[1])) : 1;

  // ── 2. Morgen ───────────────────────────────────────────────
  const tomorrow    = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = toInputDate(tomorrow);

  const tomorrowEventBlocks = appData.events
    .filter(e => !['Afgewerkt','Geannuleerd'].includes(e.status)
               && !isExcludedFromStudyStats(e)
               && toInputDate(new Date(e.start)) === tomorrowStr);

  const tomorrowWeekTasks = appData.weekTasks
    .filter(t => !t.done && t.scheduledStart
      && !isExcludedFromStudyStats(t)
      && toInputDate(new Date(t.scheduledStart)) === tomorrowStr)
    .map(t => ({
      ...t,
      type: 'Weektaak',
      status: 'Nog te doen',
      start: t.scheduledStart,
      end: t.scheduledEnd || localDateTimeAfterHours(t.scheduledStart, Number(t.plannedHours || 1)),
      _weekTask: true
    }));

  const tomorrowBlocks = [...tomorrowEventBlocks, ...tomorrowWeekTasks]
    .sort((a,b) => new Date(a.start) - new Date(b.start));

  const tomorrowH = tomorrowBlocks.reduce((s,e) =>
    s + (e.end ? Math.max(0,(new Date(e.end)-new Date(e.start))/3600e3) : Number(e.plannedHours || 0)), 0);

  // ── 3. Komende 7 dagen ──────────────────────────────────────
  const weekEnd = new Date(now.getTime() + 7*864e5);

  const weekEventBlocks = appData.events
    .filter(e => {
      const s = new Date(e.start);
      return !['Afgewerkt','Geannuleerd'].includes(e.status)
          && !isExcludedFromStudyStats(e)
          && s >= now && s < weekEnd;
    });

  const weekTaskBlocks = appData.weekTasks
    .filter(t => {
      if (t.done || !t.scheduledStart || isExcludedFromStudyStats(t)) return false;
      const s = new Date(t.scheduledStart);
      return s >= now && s < weekEnd;
    })
    .map(t => ({
      ...t,
      type: 'Weektaak',
      status: 'Nog te doen',
      start: t.scheduledStart,
      end: t.scheduledEnd || localDateTimeAfterHours(t.scheduledStart, Number(t.plannedHours || 1)),
      _weekTask: true
    }));

  const weekBlocks = [...weekEventBlocks, ...weekTaskBlocks]
    .sort((a,b) => new Date(a.start) - new Date(b.start));

  const weekH = weekBlocks.reduce((s,e) =>
    s + (e.end ? Math.max(0,(new Date(e.end)-new Date(e.start))/3600e3) : Number(e.plannedHours || 0)), 0);

  // ── Motivatie ───────────────────────────────────────────────
  let motivation, motivationClass;
  if      (totalCount === 0) { motivation = '📚 Nog niets afgewerkt — begin vandaag!';             motivationClass = ''; }
  else if (totalCount < 5)   { motivation = '🌱 Goed bezig! Je bent mooi aan het starten.';        motivationClass = 'green'; }
  else if (totalCount < 20)  { motivation = '📈 Je bouwt een sterke studie-routine op!';            motivationClass = 'green'; }
  else if (totalCount < 50)  { motivation = '🔥 Geweldig bezig — je bent een studie-machine!';     motivationClass = 'orange'; }
  else                       { motivation = '🏆 Ongelooflijk! Je bent een echte studeerkampioen!'; motivationClass = 'gold'; }

  // ── HTML ────────────────────────────────────────────────────
  let html = `<div class="stats-motivation stats-motivation-${motivationClass}">${motivation}</div>`;

  // Samenvatting-kaarten
  html += `<div class="stats-summary-row">
    <div class="stat-card stat-card-primary">
      <div class="stat-card-icon">⏱</div>
      <div class="stat-card-num">${fmtHours(grandTotal)}</div>
      <div class="stat-card-label">Totaal gestudeerd</div>
    </div>
    <div class="stat-card">
      <div class="stat-card-icon">✅</div>
      <div class="stat-card-num">${totalCount}</div>
      <div class="stat-card-label">Voltooide items</div>
    </div>
    <div class="stat-card stat-card-green">
      <div class="stat-card-icon">📅</div>
      <div class="stat-card-num">${fmtHours(weekH)}</div>
      <div class="stat-card-label">Gepland komende week</div>
    </div>
    <div class="stat-card stat-card-blue">
      <div class="stat-card-icon">🌅</div>
      <div class="stat-card-num">${fmtHours(tomorrowH)}</div>
      <div class="stat-card-label">Gepland morgen</div>
    </div>
  </div>`;

  // ── Trofeekast ───────────────────────────────────────────────
  html += `<div class="stats-section">
    <div class="stats-section-title">🏆 Trofeekast — voltooide items per type</div>`;

  if (totalCount === 0) {
    html += `<div class="stats-empty">
      <div class="stats-empty-icon">📭</div>
      <p>Nog niets afgewerkt. Zet een item op <strong>Afgewerkt</strong> om het hier te zien.</p>
    </div>`;
  } else {
    html += '<div class="stats-trophy-row">';
    Object.entries(typeLabels).forEach(([type, label]) => {
      const count = byType[type] || 0;
      if (count === 0) return;
      const col = { Studieblok:'#3B82F6', Les:'#8B5CF6', Taak:'#6366F1',
                    Deadline:'#EF4444', Evenement:'#F59E0B', Andere:'#6B7280' }[type] || '#9CA3AF';
      html += `<div class="stats-trophy-card" style="border-top-color:${col}">
        <div class="stats-trophy-label">${label}</div>
        <div class="stats-trophy-count" style="color:${col}">${count}</div>
        <div class="stats-trophy-sub">${count === 1 ? 'item' : 'items'}</div>
      </div>`;
    });
    html += '</div>';
  }
  html += '</div>';

  // ── Per-vak ──────────────────────────────────────────────────
  html += `<div class="stats-section">
    <div class="stats-section-head">
      <div>
        <div class="stats-section-title stats-section-title-inline">📚 Voltooide uren per vak</div>
        <div class="stats-section-sub">Voorbije TimeEdit-lessen tellen alleen mee als je ze niet uit je kalender hebt verwijderd.</div>
      </div>
      <div class="stats-lesson-toggle" role="group" aria-label="TimeEdit-lessen tonen in uren per vak">
        <button class="${!includeTimeEditLessons ? 'active' : ''}" onclick="setStatsIncludeTimeEditLessons(false)">Zonder lessen</button>
        <button class="${includeTimeEditLessons ? 'active' : ''}" onclick="setStatsIncludeTimeEditLessons(true)">Met lessen</button>
      </div>
    </div>`;

  if (classEntries.length === 0) {
    html += `<div class="stats-empty">
      <div class="stats-empty-icon">📊</div>
      <p>Nog geen afgewerkte items met tijdsduur per vak.</p>
    </div>`;
  } else {
    html += '<div class="stats-bars-list">';
    classEntries.forEach(([key, h]) => {
      const cls       = key === '__none__' ? null : classById(key);
      const meta      = timeEditMeta[key] || null;
      const name      = cls ? cls.name : (meta?.name || 'Zonder klasse');
      const color     = cls ? cls.color : (meta?.color || '#9CA3AF');
      const pct       = (h / maxH) * 100;
      const sharePct  = barsGrandTotal > 0 ? Math.round((h / barsGrandTotal) * 100) : 0;
      html += `<div class="stats-bar-row">
        <div class="stats-bar-meta">
          <span class="stats-bar-dot" style="background:${color}"></span>
          <span class="stats-bar-name">${escapeHtml(name)}</span>
          <span class="stats-bar-share">${sharePct}%</span>
        </div>
        <div class="stats-bar-track">
          <div class="stats-bar-fill" style="width:${pct}%;background:${color}"></div>
        </div>
        <div class="stats-bar-hours-wrap">
          <div class="stats-bar-hours">${fmtHours(h)}</div>
        </div>
      </div>`;
    });
    html += `<div class="stats-grand-total">
      <span>${includeTimeEditLessons ? 'Totaal incl. TimeEdit-lessen' : 'Totaal zonder TimeEdit-lessen'}</span>
      <span>${fmtHours(barsGrandTotal)}</span>
    </div>
    ${includeTimeEditLessons && timeEditTotal > 0 ? `<div class="stats-timeedit-total">🎓 Daarvan ${fmtHours(timeEditTotal)} aan zichtbare, voorbije TimeEdit-lessen</div>` : ''}
    </div>`;
  }
  html += '</div>';

  // ── Komende planning ─────────────────────────────────────────
  html += '<div class="stats-two-col">';

  // Morgen
  html += `<div class="stats-section">
    <div class="stats-section-title">🌅 Morgen</div>`;
  if (tomorrowBlocks.length === 0) {
    html += `<div class="stats-upcoming-empty">Niets gepland voor morgen</div>`;
  } else {
    html += `<div class="stats-upcoming-total">Totaal: <strong>${fmtHours(tomorrowH)}</strong></div>`;
    tomorrowBlocks.forEach(ev => { html += _upcomingBlockHtml(ev); });
  }
  html += '</div>';

  // Komende 7 dagen
  html += `<div class="stats-section">
    <div class="stats-section-title">📅 Komende 7 dagen</div>`;
  if (weekBlocks.length === 0) {
    html += `<div class="stats-upcoming-empty">Niets gepland voor de komende week</div>`;
  } else {
    html += `<div class="stats-upcoming-total">Totaal: <strong>${fmtHours(weekH)}</strong></div>`;
    const byDay = {};
    weekBlocks.forEach(ev => {
      const ds = toInputDate(new Date(ev.start));
      if (!byDay[ds]) byDay[ds] = [];
      byDay[ds].push(ev);
    });
    Object.entries(byDay).forEach(([ds, evs]) => {
      const dayObj  = new Date(ds + 'T12:00');
      const dayLbl  = dayObj.toLocaleDateString('nl-BE', { weekday:'long', month:'long', day:'numeric' });
      const dayH    = evs.reduce((s,e) => s + (e.end ? Math.max(0,(new Date(e.end)-new Date(e.start))/3600e3) : 0), 0);
      const cap     = dayLbl.charAt(0).toUpperCase() + dayLbl.slice(1);
      const isToday = ds === toInputDate(now);
      html += `<div class="stats-day-group">
        <div class="stats-day-header${isToday?' today':''}">
          ${cap}
          <span class="stats-day-h">${fmtHours(dayH)}</span>
        </div>`;
      evs.forEach(ev => { html += _upcomingBlockHtml(ev); });
      html += '</div>';
    });
  }
  html += '</div>';
  html += '</div>'; // two-col
  cont.innerHTML = html;
}

function _upcomingBlockHtml(ev) {
  const cls = classById(ev.classId);
  const col = cls ? cls.color : eventColor(ev);
  const h   = ev.end ? Math.max(0,(new Date(ev.end)-new Date(ev.start))/3600e3) : Number(ev.plannedHours || 0);
  const timeStr = fmtTime(ev.start) + (ev.end ? ' – ' + fmtTime(ev.end) : '');
  const openAction = ev._weekTask ? 'openWeekTaskDetail' : 'openEventDetail';
  return `<div class="stats-upcoming-block" onclick="${openAction}('${ev.id}')" style="border-left-color:${col}">
    <div class="sub-title">${ev._weekTask ? '☐ ' : ''}${ev.title}</div>
    <div class="sub-meta">${timeStr} &middot; ${fmtHours(h)}</div>
    ${cls ? `<div class="sub-class" style="color:${col}">${cls.name}</div>` : ''}
  </div>`;
}

// ── RENDER ALL ────────────────────────────────────────────────
function renderAll() {
  renderCalendar();
  renderTodayOverview();
  renderTomorrowOverview();
  renderUpcomingDeadlines();
  renderStudyHours();
  renderStudyHoursNext();
  renderConfidenceWarning();
  const active = document.querySelector('.tab-content.active');
  if (active) {
    if (active.id === 'tab-taken')           renderEventsList();
    if (active.id === 'tab-weekplan')        renderWeekPlan();
    if (active.id === 'tab-confidence')      renderConfidence();
    if (active.id === 'tab-beschikbaarheid') renderAvailabilityList();
    if (active.id === 'tab-kalenders')         renderExternalCalendars();
    if (active.id === 'tab-klasses')         renderClassesList();
    if (active.id === 'tab-statistieken')    renderStats();
  }
}

// ── CLOSE MODAL ON OVERLAY CLICK ─────────────────────────────
document.addEventListener('click', e => {
  if (!e.target.classList.contains('modal-overlay')) return;
  e.target.style.display = 'none';
  currentEventId = null;
  currentAvailId = null;
  currentWeekTaskId = null;
});

// ── COLOR PREVIEW ─────────────────────────────────────────────
document.addEventListener('change', e => {
  if (e.target.id === 'class-color') {
    const prev = document.getElementById('class-color-preview');
    if (prev) prev.textContent = e.target.value;
  }
});

// ── EXPORT / CLEAR (utility, not exposed in UI) ───────────────
function clearAllData() {
  if (!confirm('⚠️ Alle data verwijderen? Dit kan niet ongedaan worden gemaakt.')) return;
  localStorage.removeItem('studieAgenda_v2');
  appData = { classes:[], events:[], availability:[], weekTasks:[], confidence:{}, confidenceSubjects:[], hiddenExternalUids:[] };
  initDefaultClasses();
  renderAll();
}

// ── AVAIL DRAG — DOCUMENT HANDLERS ────────────────────────────
document.addEventListener('pointermove', e => {
  if (dragAvail)  onAvailDragMove(e);
  if (pickerDrag) onPickerDragMove(e);
}, { passive: false });

document.addEventListener('pointerup', e => {
  if (dragAvail)  endAvailDrag(e);
  if (pickerDrag) endPickerDrag(e);
});

document.addEventListener('pointercancel', e => {
  if (dragAvail) {
    if (dragAvail.overlay) dragAvail.overlay.remove();
    dragAvail = null;
  }
  if (pickerDrag) {
    if (pickerDrag.overlay) pickerDrag.overlay.remove();
    pickerDrag = null;
  }
});

// ── BOOT ──────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', init);