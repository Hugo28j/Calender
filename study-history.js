/* Animated cumulative study-hours chart, built from the same data as Statistics. */
(function () {
  'use strict';

  const originalRenderStats = renderStats;
  const HOUR = 3600000;
  const state = {
    timer: null,
    step: 0,
    speed: 1,
    playedOnce: false,
    data: null,
    ui: null
  };

  function make(tag, className, parent, label) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (label !== undefined) node.textContent = label;
    if (parent) parent.appendChild(node);
    return node;
  }

  function validColor(value) {
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? value : '#6366F1';
  }

  function dateLabel(iso) {
    return new Date(iso + 'T12:00:00').toLocaleDateString('nl-BE', {
      weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'
    });
  }

  function buildHistory() {
    const today = toInputDate(new Date());
    const now = Date.now();
    const daily = new Map();
    const subjects = new Map();
    const totals = new Map();
    const countedTypes = new Set(['Studieblok', 'Les', 'Taak', 'Evenement', 'Andere']);

    function add(key, name, color, day, hours) {
      if (!key || !day || day > today || !Number.isFinite(hours) || hours <= 0) return;
      if (!subjects.has(key)) subjects.set(key, { key, name, color: validColor(color) });
      if (!daily.has(day)) daily.set(day, new Map());
      const row = daily.get(day);
      row.set(key, (row.get(key) || 0) + hours);
      totals.set(key, (totals.get(key) || 0) + hours);
    }

    function addDuration(key, name, color, start, end) {
      let cursor = new Date(start).getTime();
      const last = Math.min(new Date(end).getTime(), now);
      if (!Number.isFinite(cursor) || !Number.isFinite(last) || last <= cursor) return;

      // Split blocks that cross midnight so every hour belongs to its actual day.
      let guard = 0;
      while (cursor < last && guard++ < 366) {
        const midnight = new Date(cursor);
        midnight.setHours(24, 0, 0, 0);
        const next = Math.min(last, midnight.getTime());
        if (next <= cursor) break;
        add(key, name, color, toInputDate(new Date(cursor)), (next - cursor) / HOUR);
        cursor = next;
      }
    }

    (appData.events || []).forEach(ev => {
      if (ev.status !== 'Afgewerkt' || !ev.end || !countedTypes.has(ev.type)) return;
      if (isExcludedFromStudyStats(ev)) return;
      const cls = classById(ev.classId);
      const key = ev.classId || '__none__';
      addDuration(key, cls ? cls.name : 'Zonder klasse',
        cls ? cls.color : '#9CA3AF', ev.start, ev.end);
    });

    (appData.weekTasks || []).forEach(task => {
      if (!task.done || isExcludedFromStudyStats(task)) return;
      const hours = Math.max(0, Number(task.plannedHours || 0));
      if (!Number.isFinite(hours) || !hours) return;
      const cls = classById(task.classId);
      const key = task.classId || '__none__';
      // Scheduled date when available; otherwise the date marked completed.
      // Planned hours are estimates, not measured stopwatch time.
      let when = task.scheduledStart || task.completedAt ||
        (task.weekStart ? task.weekStart + 'T12:00:00' : null);
      if (when && new Date(when).getTime() > now && task.completedAt) {
        when = task.completedAt;
      }
      const parsed = when && new Date(when);
      if (!parsed || !Number.isFinite(parsed.getTime())) return;
      add(key, cls ? cls.name : 'Zonder klasse',
        cls ? cls.color : '#9CA3AF', toInputDate(parsed), hours);
    });

    if (statsIncludeTimeEditLessons()) {
      const hidden = new Set(appData.hiddenExternalUids || []);
      (externalEvents || []).forEach(ev => {
        if (!ev.start || !ev.end || hidden.has(ev.uid)) return;
        const end = new Date(ev.end).getTime();
        if (!Number.isFinite(end) || end > now) return;
        const bucket = resolveTimeEditStudyBucket(ev);
        if (!bucket || !bucket.key || isExcludedFromStudyStats(bucket)) return;
        addDuration(bucket.key, bucket.name, bucket.color, ev.start, ev.end);
      });
    }

    const first = Array.from(daily.keys()).sort()[0];
    if (!first) return { days: [], items: [], frames: [], maxHours: 1 };

    const items = Array.from(subjects.values())
      .map(subject => ({ ...subject, finalHours: totals.get(subject.key) || 0 }))
      .sort((a, b) => b.finalHours - a.finalHours || a.name.localeCompare(b.name, 'nl'));
    const days = [];
    const cursor = new Date(first + 'T12:00:00');
    const endDay = new Date(today + 'T12:00:00');
    let guard = 0;
    while (cursor <= endDay && guard++ < 5000) {
      days.push(toInputDate(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }

    const running = Object.create(null);
    const frames = [{ values: {}, total: 0, gain: 0 }];
    days.forEach(day => {
      const valuesOnDay = daily.get(day);
      let gain = 0;
      if (valuesOnDay) {
        valuesOnDay.forEach((hours, key) => {
          running[key] = (running[key] || 0) + hours;
          gain += hours;
        });
      }
      const values = {};
      let total = 0;
      items.forEach(item => {
        const amount = running[item.key] || 0;
        values[item.key] = amount;
        total += amount;
      });
      frames.push({ values, total, gain });
    });
    return { days, items, frames, maxHours: Math.max(...items.map(item => item.finalHours), 1) };
  }

  function stop() {
    if (state.timer !== null) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  function updateButtons() {
    if (!state.ui) return;
    state.ui.play.textContent = state.timer === null ? '▶ Afspelen' : '⏸ Pauze';
    state.ui.play.setAttribute('aria-label',
      state.timer === null ? 'Animatie afspelen' : 'Animatie pauzeren');
    state.ui.speed.textContent = state.speed + '× snelheid';
  }

  function showStep(index) {
    if (!state.data || !state.data.days.length || !state.ui) return;
    state.step = Math.max(0, Math.min(state.data.days.length, Math.round(Number(index) || 0)));
    const frame = state.data.frames[state.step];
    const day = state.step === 0 ? state.data.days[0] : state.data.days[state.step - 1];

    state.ui.date.textContent = state.step === 0 ? 'Begin · ' + dateLabel(day) : dateLabel(day);
    state.ui.total.textContent = fmtHours(frame.total);
    state.ui.gain.textContent = state.step === 0
      ? 'Start van de telling'
      : '+' + fmtHours(frame.gain) + ' op deze dag';
    state.ui.progress.textContent = state.step + ' / ' + state.data.days.length + ' dagen';
    state.ui.slider.value = state.step;
    state.ui.slider.setAttribute('aria-valuetext', state.ui.date.textContent);

    state.ui.rows.forEach((row, i) => {
      const item = state.data.items[i];
      const hours = frame.values[item.key] || 0;
      row.fill.style.width = (100 * hours / state.data.maxHours) + '%';
      row.hours.textContent = fmtHours(hours);
      row.root.setAttribute('aria-label', item.name + ': ' + fmtHours(hours));
    });
    updateButtons();
  }

  function play() {
    if (!state.data || !state.data.days.length) return;
    if (state.step >= state.data.days.length) showStep(0);
    stop();
    state.timer = setInterval(() => {
      showStep(state.step + 1);
      if (state.step >= state.data.days.length) {
        stop();
        updateButtons();
      }
    }, Math.max(30, Math.round(115 / state.speed)));
    updateButtons();
  }

  function drawHistory() {
    const container = document.getElementById('stats-content');
    if (!container) return;
    const target = Array.from(container.querySelectorAll('.stats-section')).find(section => {
      const title = section.querySelector('.stats-section-title');
      return title && title.textContent.includes('Voltooide uren per vak');
    });

    const data = buildHistory();
    state.data = data;
    const section = make('section', 'stats-section study-history-section');
    const headingRow = make('div', 'study-history-heading', section);
    const heading = make('div', '', headingRow);
    make('div', 'stats-section-title study-history-title', heading,
      '📊 Studieuren doorheen de tijd');
    make('p', 'study-history-explanation', heading,
      'Geanimeerd totaal per vak, dag na dag opgebouwd tot vandaag.');

    if (!data.days.length) {
      make('div', 'stats-empty', section,
        'Nog geen afgewerkte studieblokken of taken om weer te geven.');
      if (target) target.before(section); else container.appendChild(section);
      state.ui = null;
      return;
    }

    const actions = make('div', 'study-history-actions', headingRow);
    const replay = make('button', 'study-history-btn', actions, '↺ Opnieuw');
    replay.type = 'button';
    const playButton = make('button', 'study-history-btn study-history-btn-primary', actions, '▶ Afspelen');
    playButton.type = 'button';
    const speed = make('button', 'study-history-btn', actions, '1× snelheid');
    speed.type = 'button';
    const todayButton = make('button', 'study-history-btn', actions, '⏭ Vandaag');
    todayButton.type = 'button';

    const hero = make('div', 'study-history-summary', section);
    const dateWrap = make('div', '', hero);
    make('div', 'study-history-caption', dateWrap, 'Geselecteerde dag');
    const date = make('div', 'study-history-date', dateWrap);
    const numberWrap = make('div', 'study-history-total-wrap', hero);
    make('div', 'study-history-caption', numberWrap, 'Opgetelde uren');
    const total = make('div', 'study-history-total', numberWrap);
    const gain = make('div', 'study-history-gain', numberWrap);

    const timeline = make('div', 'study-history-timeline', section);
    const slider = make('input', 'study-history-slider', timeline);
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(data.days.length);
    slider.step = '1';
    slider.setAttribute('aria-label', 'Kies de dag van de studieuren-grafiek');
    const axis = make('div', 'study-history-axis', timeline);
    make('span', '', axis, dateLabel(data.days[0]));
    const progress = make('span', '', axis);
    make('span', '', axis, 'Vandaag');

    const bars = make('div', 'study-history-bars', section);
    const rows = data.items.map(item => {
      const root = make('div', 'study-history-row', bars);
      const name = make('div', 'study-history-name', root);
      const dot = make('span', 'study-history-dot', name);
      dot.style.backgroundColor = item.color;
      make('span', 'study-history-name-text', name, item.name);
      const track = make('div', 'study-history-track', root);
      const fill = make('div', 'study-history-fill', track);
      fill.style.backgroundColor = item.color;
      const hours = make('div', 'study-history-hours', root, '0u');
      return { root, fill, hours };
    });

    make('p', 'study-history-footnote', section,
      'Afgewerkte eigen items + afgevinkte weektaken (geplande uren). Met lessen: ook voorbije, zichtbare TimeEdit-roosteruren. Roosteruren bevestigen geen aanwezigheid.');

    if (target) target.before(section); else container.appendChild(section);
    state.ui = { play: playButton, speed, date, total, gain, progress, slider, rows };

    replay.addEventListener('click', () => { stop(); showStep(0); play(); });
    playButton.addEventListener('click', () => {
      if (state.timer !== null) { stop(); updateButtons(); }
      else play();
    });
    speed.addEventListener('click', () => {
      const wasPlaying = state.timer !== null;
      stop();
      state.speed = state.speed === 1 ? 2 : (state.speed === 2 ? 4 : 1);
      if (wasPlaying) play();
      else updateButtons();
    });
    todayButton.addEventListener('click', () => {
      stop();
      showStep(data.days.length);
    });
    slider.addEventListener('input', () => {
      stop();
      showStep(Number(slider.value));
    });

    const reduceMotion = window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!state.playedOnce && !reduceMotion) {
      state.playedOnce = true;
      showStep(0);
      play();
    } else {
      state.playedOnce = true;
      showStep(data.days.length);
    }
  }

  // Keep the existing Statistics tab and its TimeEdit toggle intact.
  renderStats = function () {
    stop();
    originalRenderStats();
    drawHistory();
  };
})();
