'use strict';

const DATA_CACHE_KEY = 'tt_data_v1';
const HW_MIRROR_KEY = 'tt_homework_v1';
const HW_PREFIX = 'hw_';
const SHARED_DONE_KEY = 'tt_shared_done_v1';
const SHARED_DONE_PREFIX = 'hwd_';
const HW_MAX_TEXT = 3000;
const STALE_MINUTES = 180;
const WIDE_GAP_MINUTES = 40;
const SWIPE_DISTANCE = 60;

const WEEK_NAMES = { upper: 'верхняя неделя', lower: 'нижняя неделя' };
const STATUS = {
  cancelled: { label: 'не будет', tone: 'danger' },
  remote: { label: 'дистанционно', tone: 'info' },
  replaced: { label: 'замена', tone: 'warn' },
  added: { label: 'новая пара', tone: 'warn' },
  moved: { label: 'перенос', tone: 'info' },
  room: { label: 'другая аудитория', tone: 'warn' },
};

// Подгруппа и ключ к личным оценкам приходят в адресе кнопок бота. У главного приложения из профиля
// бота адрес общий для всех, поэтому их запоминаем в CloudStorage: оно своё у каждого человека
const IDENTITY_KEY = 'identity';
const urlParams = new URLSearchParams(location.search);
const fromBot = urlParams.has('g');
const initTab = ['schedule', 'changes', 'homework', 'grades'].includes(urlParams.get('tab')) ? urlParams.get('tab') : null;
let initDay = /^\d{4}-\d{2}-\d{2}$/.test(urlParams.get('day') ?? '') ? urlParams.get('day') : '';
let initSubj = urlParams.get('subj') || '';
let subgroup = Number(urlParams.get('sg')) || null;
let gradesKey = (urlParams.get('g') ?? '').toLowerCase();
const GRADES_CACHE_KEY = 'tt_grades_v2';
const VISITS = {
  '+': { label: 'был', tone: 'safe' },
  '-': { label: 'пропуск', tone: 'danger' },
  'Б': { label: 'болел', tone: 'info' },
  'У': { label: 'уважительная', tone: 'info' },
};

const state = {
  data: null,
  tab: initTab ?? 'schedule',
  renderedTab: initTab ?? 'schedule',
  selected: null,
  viewSubgroup: undefined,
  homework: [],
  sharedDone: new Set(),
  hwFilter: 'all',
  doneOpen: false,
  draft: null,
  draftBaseline: '',
  loadFailed: false,
  grades: null,
  gradesFailed: false,
  gradesLoadedFor: '',
  gradeSubject: 0,
  gradeFilter: 'all',
  gradeReverse: false,
  searchQuery: '',
};

function activeSubgroup() {
  return state.viewSubgroup === undefined ? subgroup : state.viewSubgroup;
}

function visible(day) {
  const sg = activeSubgroup();
  return day.entries.filter((entry) => !sg || !entry.subgroup || entry.subgroup === sg);
}

function attending(day) {
  return visible(day).filter((entry) => entry.status !== 'cancelled');
}

function findDay(iso) {
  return state.data.days.find((day) => day.date === iso) ?? null;
}

function nextStudyDay(afterIso) {
  return state.data.days.find((day) => day.date > afterIso && (attending(day).length || sessionEventsFor(day.date).length)) ?? null;
}

function nextLessonDates(subject, afterIso, limit) {
  return state.data.days
    .filter((day) => day.date > afterIso && attending(day).some((entry) => entry.subject === subject))
    .slice(0, limit)
    .map((day) => day.date);
}

// Первая подходящая дата: сегодня, а если пары уже кончились, то следующий учебный день
function defaultDate() {
  const now = mskNow();
  const today = findDay(now.date);
  const entries = today ? attending(today) : [];
  const hasMore = entries.some((entry) => toMinutes(entry.end || entry.start) > now.minutes);
  const hasMoreSession = sessionEventsFor(now.date).some((ev) => !ev.time || toMinutes(ev.time) + 120 > now.minutes);
  if (hasMore || hasMoreSession) return now.date;
  return nextStudyDay(now.date)?.date ?? state.data.days[0]?.date ?? now.date;
}

function heroState() {
  const now = mskNow();
  const today = findDay(now.date);
  const entries = (today ? attending(today) : []).filter((entry) => entry.start);
  const todayEvents = sessionEventsFor(now.date);
  const remaining = entries.filter((entry) => toMinutes(entry.end || entry.start) > now.minutes);
  const lastEntry = remaining[remaining.length - 1];
  const dayEnd = remaining.length && lastEntry?.end
    ? `осталось ${remaining.length} ${plural(remaining.length, 'пара', 'пары', 'пар')} · до ${lastEntry.end}`
    : '';
  const place = (entry) => [roomLabel(entry.room), entry.teacher].filter(Boolean).join(' · ');
  const sessionMeta = (ev) => [ev.room ? roomLabel(ev.room) : '', ev.teacher || ''].filter(Boolean).join(' · ');
  const pairName = (entry) => (entry.pair ? `${entry.pair} пара` : 'Занятие');

  const current = entries.find((entry) => entry.end && toMinutes(entry.start) <= now.minutes && now.minutes < toMinutes(entry.end));
  if (current) {
    const start = toMinutes(current.start);
    const end = toMinutes(current.end);
    return {
      eyebrow: `Сейчас · ${pairName(current)}`,
      title: current.subject,
      meta: place(current),
      left: `До конца ${duration(end - now.minutes)}`,
      until: current.end,
      dayEnd,
      progress: Math.round(((now.minutes - start) / (end - start)) * 100),
      danger: current.danger,
      targetDate: now.date,
      targetStart: current.start,
    };
  }

  const ongoingExam = todayEvents.find((ev) => ev.time && toMinutes(ev.time) <= now.minutes && now.minutes < toMinutes(ev.time) + 120);
  if (ongoingExam) {
    return {
      eyebrow: `Сейчас · ${ongoingExam.kind || 'Сессия'}`,
      title: ongoingExam.subject,
      meta: sessionMeta(ongoingExam),
      until: ongoingExam.time,
      targetDate: now.date,
      targetStart: ongoingExam.time,
    };
  }

  const upcoming = entries.find((entry) => toMinutes(entry.start) > now.minutes);
  const upcomingExam = todayEvents.find((ev) => ev.time && toMinutes(ev.time) > now.minutes);
  if (upcomingExam && (!upcoming || toMinutes(upcomingExam.time) <= toMinutes(upcoming.start))) {
    return {
      eyebrow: `Сегодня · ${upcomingExam.kind || 'Сессия'}`,
      title: upcomingExam.subject,
      meta: sessionMeta(upcomingExam),
      left: `Через ${duration(toMinutes(upcomingExam.time) - now.minutes)}`,
      until: upcomingExam.time,
      targetDate: now.date,
      targetStart: upcomingExam.time,
    };
  }

  if (upcoming) {
    const isFirst = upcoming === entries[0];
    return {
      eyebrow: isFirst ? `Сегодня к ${upcoming.pair ?? '?'} паре` : `Следующая · ${pairName(upcoming)}`,
      title: upcoming.subject,
      meta: place(upcoming),
      left: `Через ${duration(toMinutes(upcoming.start) - now.minutes)}`,
      until: upcoming.start,
      dayEnd,
      danger: upcoming.danger,
      targetDate: now.date,
      targetStart: upcoming.start,
    };
  }

  const untimedExam = todayEvents.find((ev) => !ev.time);
  if (untimedExam) {
    return {
      eyebrow: `Сегодня · ${untimedExam.kind || 'Сессия'}`,
      title: untimedExam.subject,
      meta: sessionMeta(untimedExam),
      until: '',
      targetDate: now.date,
      targetStart: '',
    };
  }

  const next = nextStudyDay(now.date);
  if (!next) return { eyebrow: 'Пар пока не видно', title: 'В расписании пусто', meta: '' };
  const nextEntries = attending(next).filter((entry) => entry.start);
  const nextEvents = sessionEventsFor(next.date);
  const hasDoneToday = Boolean(entries.length || todayEvents.length);
  const eyebrow = hasDoneToday ? 'На сегодня всё' : (isSessionDay(today) ? 'Сегодня экзаменов нет' : 'Сегодня пар нет');

  if (!nextEntries.length && nextEvents.length) {
    const ev = nextEvents[0];
    const when = relativeDay(next.date) ?? shortDate(next.date);
    const kind = (ev.kind || 'сессия').toLowerCase();
    return {
      eyebrow,
      title: `${when} ${kind}${ev.time ? `, ${ev.time}` : ''}`,
      meta: [ev.room ? roomLabel(ev.room) : '', ev.subject].filter(Boolean).join(' · '),
      targetDate: next.date,
      targetStart: ev.time || '',
    };
  }

  const first = nextEntries[0] ?? attending(next)[0];
  const lastNext = nextEntries[nextEntries.length - 1];
  const nextSummary = nextEntries.length && lastNext?.end
    ? `${nextEntries.length} ${plural(nextEntries.length, 'пара', 'пары', 'пар')} · до ${lastNext.end}`
    : '';
  const when = relativeDay(next.date) ?? shortDate(next.date);
  const arrive = first.pair ? `к ${first.pair} паре` : 'к началу';
  return {
    eyebrow,
    title: `${when} ${arrive}, ${first.start}`,
    meta: [first.room ? roomLabel(first.room) : '', first.subject].filter(Boolean).join(' · '),
    dayEnd: nextSummary,
    danger: first.danger,
    targetDate: next.date,
    targetStart: first.start,
  };
}

function renderHero() {
  const hero = heroState();
  document.getElementById('hero')?.classList.toggle('is-danger', Boolean(hero.danger));
  const warning = hero.danger ? '<span class="hero-hazard">⚠ ОПАСНОСТЬ</span>' : '';
  const topRight = hero.dayEnd ? `<span class="hero-badge">${esc(hero.dayEnd)}</span>` : '';
  const timing = hero.left
    ? `<div class="hero-left"><span>${esc(hero.left)}</span><span>${esc(hero.until)}</span></div>`
    : '';
  const bar = hero.progress === undefined ? '' : `<div class="hero-bar"><i style="width:${hero.progress}%"></i></div>`;
  return `
    <div class="hero-top">
      <p class="hero-eyebrow">${esc(hero.eyebrow)}${warning}</p>
      ${topRight}
    </div>
    <h2 class="hero-title">${esc(hero.title)}</h2>
    ${hero.meta ? `<p class="hero-meta">${esc(hero.meta)}</p>` : ''}
    ${timing}${bar}`;
}

function freshnessNote() {
  const checked = Date.parse(state.data.checked_at);
  const minutes = Math.max(0, Math.round((Date.now() - checked) / 60000));
  if (minutes < 2) return { text: 'проверено только что', stale: false };
  const age = minutes < 60 ? `${minutes} мин` : minutes < 1440 ? `${Math.round(minutes / 60)} ч` : `${Math.round(minutes / 1440)} дн`;
  const nextCheck = state.data.next_check ? Date.parse(state.data.next_check) : NaN;
  const stale = Number.isNaN(nextCheck)
    ? minutes > STALE_MINUTES
    : Date.now() > nextCheck + 45 * 60000 || minutes > 26 * 60;
  return { text: `проверено ${age} назад`, stale };
}

function sessionEventsFor(dateIso) {
  return (state.data?.session?.events ?? []).filter((item) => item.date === dateIso);
}

function isSessionDay(day) {
  return day?.stage_kind === 'session' || Boolean(day?.stage && /сесси/i.test(day.stage));
}

function sessionChipLabel() {
  const session = state.data?.session;
  if (!session) return '';
  const today = mskNow().date;
  const events = (session.events ?? []).filter((item) => item.date >= today);
  const start = session.start || events[0]?.date || '';
  if (!start) return '';
  if (start > today) {
    const a = Date.UTC(...start.split('-').map((n, i) => (i === 1 ? n - 1 : Number(n))));
    const b = Date.UTC(...today.split('-').map((n, i) => (i === 1 ? n - 1 : Number(n))));
    const days = Math.round((a - b) / 86400000);
    return `🎓 До сессии ${days} ${plural(days, 'день', 'дня', 'дней')}`;
  }
  if (start === today || events.some((item) => item.date === today)) return '🎓 Сессия сегодня';
  return events.length ? '🎓 Сессия' : '';
}

function renderHead() {
  const now = mskNow();
  const today = findDay(now.date);
  const note = freshnessNote();
  const viewSg = activeSubgroup();
  const isPreview = state.viewSubgroup !== undefined && viewSg !== subgroup;
  const sgLabel = viewSg ? `п/г ${viewSg}` : 'обе п/г';
  const showReturn = state.selected && state.selected !== defaultDate();
  const sessionLabel = sessionChipLabel();
  const statusLine = [today?.week ? WEEK_NAMES[today.week] : '', note.text].filter(Boolean).join(' · ');
  const chips = [
    `<button class="chip chip-button ${isPreview ? 'chip-preview' : ''}" data-action="cycle-subgroup" title="Переключить показ подгруппы">${isPreview ? '👀 ' : ''}${sgLabel}</button>`,
    today?.short ? '<span class="chip chip-short">✂️ сокращённый день</span>' : '',
    sessionLabel ? `<button class="chip chip-button chip-session" data-action="session">${esc(sessionLabel)}</button>` : '',
    showReturn ? '<button class="chip chip-button chip-return" data-action="go-today">↩ К сегодня</button>' : '',
  ].join('');
  const warning = note.stale || !state.data.portal_ok || state.loadFailed
    ? `<p class="banner">${state.loadFailed ? 'Нет связи, показываю сохранённые данные.' : 'Портал давно не отвечал, свежие замены могут не отображаться.'}</p>`
    : '';
  const previewNotice = isPreview
    ? `<p class="banner banner-info">Предпросмотр (${sgLabel}). Уведомления бота по-прежнему для ${subgroup ? `п/г ${subgroup}` : 'обеих подгрупп'} — сменить можно в ⚙️ Настройках.</p>`
    : '';
  return `
    <header class="head">
      <div class="head-top">
        <h1>${esc(fullDate(now.date))}</h1>
        <div class="head-actions">
          <button class="icon-btn" data-action="open-search" aria-label="Поиск" title="Поиск по расписанию и ДЗ">🔍</button>
          ${state.data?.pair_times ? '<button class="icon-btn" data-action="bells" aria-label="Звонки" title="Расписание звонков">🕒</button>' : ''}
          <button class="icon-btn" data-action="settings" aria-label="Настройки" title="Настройки">⚙️</button>
        </div>
      </div>
      ${statusLine ? `<p class="head-sub">${esc(statusLine)}</p>` : ''}
      <div class="head-meta">${chips}</div>
      ${warning}${previewNotice}
    </header>`;
}

function renderStrip() {
  const today = mskNow().date;
  const openHwDates = new Set(allHomework().filter((item) => !item.done).map((item) => item.due));
  const days = state.data.days.filter((day) => dateParts(day.date).weekday !== 0 || day.date === today);
  const parts = [];
  let prevMonth = null;
  days.forEach((day, index) => {
    const { day: number, month, weekday } = dateParts(day.date);
    if (index && prevMonth !== month) parts.push(`<span class="strip-month">${esc(MONTHS_SHORT[month])}</span>`);
    else if (index && weekday === 1) parts.push('<i class="strip-week"></i>');
    prevMonth = month;
    const classes = ['strip-day', day.date === state.selected ? 'is-active' : '', day.date === today ? 'is-today' : ''].join(' ');
    const changed = day.date >= today && visible(day).some((entry) => entry.status !== 'normal');
    const hasSession = day.date >= today && sessionEventsFor(day.date).length > 0;
    const hasHw = day.date >= today && openHwDates.has(day.date);
    const hazard = attending(day).some((entry) => entry.danger) ? '<i class="hazard">!</i>' : '';
    const dot = hasSession ? '<i class="dot dot-session"></i>' : changed ? '<i class="dot"></i>' : hasHw ? '<i class="dot dot-hw"></i>' : '';
    parts.push(`
      <button class="${classes}" data-action="day" data-date="${day.date}" aria-pressed="${day.date === state.selected}">
        <small>${WEEKDAYS_SHORT[weekday]}</small><b>${number}</b>${dot}${hazard}
      </button>`);
  });
  return `<div class="strip" id="strip">${parts.join('')}</div>`;
}

function allHomework() {
  const sg = activeSubgroup();
  const shared = (state.data?.homework ?? [])
    .filter((item) => !sg || !item.subgroup || item.subgroup === sg)
    .map((item) => ({
    ...item,
    id: `s${item.id}`,
    shared: true,
    done: state.sharedDone.has(String(item.id)),
  }));
  return [...state.homework, ...shared];
}

function homeworkFor(date, subject) {
  return allHomework().filter((item) => item.due === date && item.subject === subject && !item.done);
}

// Темы из журналов преподавателей: тема этого дня или, для будущей пары, тема прошлой
function topicLine(day, entry) {
  const topics = (state.data.topics ?? []).filter((item) => item.teacher && entry.teacher.includes(item.teacher));
  if (!topics.length) return '';
  const same = topics.find((item) => item.date === day.date);
  if (same) return `<p class="topic">📖 ${esc(same.topic)}</p>`;
  const before = topics.filter((item) => item.date < day.date).pop();
  return before ? `<p class="topic">📖 Прошлое занятие: ${esc(before.topic)}</p>` : '';
}

function dangerTag(entry) {
  if (!entry.danger) return '';
  return entry.status === 'cancelled'
    ? '<span class="tag tag-safe">опасность миновала</span>'
    : '<span class="tag tag-hazard">⚠ опасность</span>';
}

function manualTag(entry) {
  return entry.manual ? '<span class="tag tag-info">от создателя</span>' : '';
}

function renderLesson(day, entry, isNow, isPast) {
  const status = STATUS[entry.status];
  const pairLabel = entry.pair ? `${entry.pair} пара` : 'Вне сетки';
  const sub = entry.subgroup && !activeSubgroup() ? ` · п/г ${entry.subgroup}` : '';
  const tag = status ? `<span class="tag tag-${status.tone}">${status.label}</span>` : '';
  const details = [
    entry.room ? `<span class="lesson-room">${esc(roomLabel(entry.room))}</span>` : '',
    entry.teacher ? esc(entry.teacher) : '',
  ].filter(Boolean).join(' · ');
  const note = entry.note ? `<p>${esc(entry.note)}</p>` : '';
  const was = entry.was ? `<p>Вместо: ${esc(entry.was)}</p>` : '';
  const tasks = homeworkFor(day.date, entry.subject)
    .map((item) => `<button class="hw-pill" data-action="view-hw" data-id="${esc(item.id)}">ДЗ: ${esc(item.text)}</button>`)
    .join('');
  const addButton = entry.status === 'cancelled'
    ? ''
    : `<button class="hw-add" data-action="add-hw" data-subject="${esc(entry.subject)}" data-after="${day.date}">+ ДЗ</button>`;
  const classes = [
    'lesson',
    'is-clickable',
    entry.status === 'cancelled' ? 'is-cancelled' : '',
    isNow ? 'is-now' : '',
    isPast ? 'is-past' : '',
    entry.danger ? 'is-danger' : '',
  ].join(' ');
  return `
    <article class="${classes}" data-action="lesson-detail" data-date="${day.date}" data-pair="${entry.pair ?? ''}" data-start="${esc(entry.start)}" data-subject="${esc(entry.subject)}">
      <div class="lesson-time"><b>${esc(entry.start)}</b><span>${esc(entry.end)}</span></div>
      <div class="lesson-body" style="--subject:${subjectColor(entry.subject)}">
        <div class="lesson-top"><span>${pairLabel}${sub}</span>${tag}${manualTag(entry)}${dangerTag(entry)}</div>
        <h3>${esc(entry.subject)}</h3>
        ${details ? `<p>${details}</p>` : ''}${note}${was}${topicLine(day, entry)}
        <div class="lesson-foot">${tasks}${addButton}</div>
      </div>
    </article>`;
}

function renderDayList() {
  const day = findDay(state.selected);
  if (!day) return '';
  const relative = relativeDay(day.date);
  const title = relative ?? `${WEEKDAYS[dateParts(day.date).weekday]}`;
  const { day: number, month } = dateParts(day.date);
  const small = `${number} ${MONTHS[month]}${day.week ? ` · ${WEEK_NAMES[day.week].split(' ')[0]}` : ''}${day.short ? ' · сокращённый' : ''}${day.stage ? ` · ${day.stage}` : ''}`;
  const sessionCards = sessionEventsFor(day.date).map((item) => {
    const details = [
      item.room ? `<span class="lesson-room">${esc(roomLabel(item.room))}</span>` : '',
      item.teacher ? esc(item.teacher) : '',
    ].filter(Boolean).join(' · ');
    return `
    <article class="lesson is-session" data-start="${esc(item.time || '')}">
      <div class="lesson-time"><b>${esc(item.time || '—')}</b><span>${esc(item.kind || 'Сессия')}</span></div>
      <div class="lesson-body" style="--subject:var(--accent)">
        <div class="lesson-top"><span class="tag tag-info">🎓 ${esc(item.kind || 'Сессия')}</span></div>
        <h3>${esc(item.subject)}</h3>
        ${details ? `<p>${details}</p>` : ''}
      </div>
    </article>`;
  });

  const entries = visible(day);
  const copyBtn = entries.length || sessionCards.length
    ? '<button class="copy-day-btn" data-action="copy-day" title="Скопировать расписание дня">📋</button>'
    : '';
  const heading = `<h2 class="section-title"><span>${esc(title)}</span><span class="section-side"><small>${esc(small)}</small>${copyBtn}</span></h2>`;
  if (!entries.length && !sessionCards.length) {
    const reason = day.holiday
      ? `<strong>🎉 ${esc(day.holiday)}</strong>Пар нет`
      : isSessionDay(day)
        ? `<strong>🎓 ${esc(day.stage || 'Сессия')}</strong>Экзаменов и пар нет`
        : '<strong>Пар нет</strong>Можно выдохнуть';
    return `${heading}<div class="empty">${reason}</div>`;
  }
  const now = mskNow();
  const blocks = [...sessionCards];
  let previousEnd = null;
  for (const entry of entries) {
    const start = toMinutes(entry.start);
    if (previousEnd !== null && start - previousEnd >= WIDE_GAP_MINUTES) {
      blocks.push(`<div class="gap">перерыв ${esc(duration(start - previousEnd))}</div>`);
    }
    const endMinutes = entry.end ? toMinutes(entry.end) : start + 100;
    const isNow = day.date === now.date && entry.end && entry.status !== 'cancelled'
      && start <= now.minutes && now.minutes < endMinutes;
    const isPast = day.date === now.date && Boolean(entry.start) && !isNow && endMinutes <= now.minutes;
    blocks.push(renderLesson(day, entry, isNow, isPast));
    if (entry.status !== 'cancelled' && entry.end) previousEnd = toMinutes(entry.end);
  }
  return `${heading}<div class="lessons">${blocks.join('')}</div>`;
}

function renderSchedule() {
  const danger = heroState().danger ? ' is-danger' : '';
  return `${renderHead()}<section class="hero${danger}" id="hero" role="button" tabindex="0" data-action="hero-tap">${renderHero()}</section>${renderStrip()}<div id="day-list">${renderDayList()}</div>`;
}

function upcomingChanges() {
  const today = mskNow().date;
  return state.data.days
    .filter((day) => day.date >= today)
    .map((day) => ({ day, entries: visible(day).filter((entry) => entry.status !== 'normal') }))
    .filter((item) => item.entries.length);
}

function renderChanges() {
  const items = upcomingChanges();
  const heading = '<h1 class="section-title page-title">Замены</h1>';
  if (!items.length) {
    return `${heading}<div class="empty"><strong>Замен нет</strong>Как только появятся, бот напишет в личные сообщения.<br>${esc(freshnessNote().text)}</div>`;
  }
  const cards = items.map(({ day, entries }) => {
    const rows = entries.map((entry) => {
      const status = STATUS[entry.status];
      const when = entry.pair ? `${entry.pair} пара, ${entry.start}` : `с ${entry.start}`;
      const details = [entry.teacher, roomLabel(entry.room)].filter(Boolean).join(' · ');
      return `
        <div class="change-row">
          <div class="lesson-top"><span>${esc(when)}</span><span class="tag tag-${status.tone}">${status.label}</span>${manualTag(entry)}</div>
          <strong>${esc(entry.subject)}</strong>
          ${details ? `<p>${esc(details)}</p>` : ''}
          ${entry.was ? `<p>Вместо: ${esc(entry.was)}</p>` : ''}
          ${entry.note ? `<p>${esc(entry.note)}</p>` : ''}
        </div>`;
    }).join('');
    const label = relativeDay(day.date) ? `${relativeDay(day.date)}, ${shortDate(day.date)}` : shortDate(day.date);
    return `<article class="change-day"><h3>${esc(label)}</h3>${rows}</article>`;
  }).join('');
  return heading + cards;
}

function renderSharedHomeworkItem(item) {
  return `
    <article class="hw-item is-shared ${item.done ? 'is-done' : ''}">
      <button class="hw-check" data-action="toggle-hw" data-id="${esc(item.id)}" aria-pressed="${item.done}" aria-label="Отметить выполненным">
        <svg viewBox="0 0 24 24"><path d="M5 12.5 10 17.5 19 7.5"/></svg>
      </button>
      <div class="hw-main">
        <button type="button" class="hw-head-btn" data-action="view-hw" data-id="${esc(item.id)}">
          <strong>${esc(item.subject)} · ${esc(relativeDay(item.due) ?? shortDate(item.due))}</strong>
        </button>
        <div class="hw-text" data-action="view-hw" data-id="${esc(item.id)}">${linkify(item.text)}</div>
      </div>
      <i class="hw-shared-mark">${item.subgroup ? `п/г ${item.subgroup}` : 'общее'}</i>
    </article>`;
}

function renderHomeworkItem(item) {
  if (item.shared) return renderSharedHomeworkItem(item);
  return `
    <article class="hw-item ${item.done ? 'is-done' : ''}">
      <button class="hw-check" data-action="toggle-hw" data-id="${esc(item.id)}" aria-pressed="${item.done}" aria-label="Отметить выполненным">
        <svg viewBox="0 0 24 24"><path d="M5 12.5 10 17.5 19 7.5"/></svg>
      </button>
      <div class="hw-main">
        <button type="button" class="hw-head-btn" data-action="edit-hw" data-id="${esc(item.id)}">
          <strong>${esc(item.subject)} · ${esc(relativeDay(item.due) ?? shortDate(item.due))}</strong>
        </button>
        <div class="hw-text" data-action="edit-hw" data-id="${esc(item.id)}">${linkify(item.text)}</div>
      </div>
    </article>`;
}

function renderHomework() {
  const today = mskNow().date;
  const tomorrow = addDays(today, 1);
  const byDue = (a, b) => a.due.localeCompare(b.due);
  const homework = allHomework();
  const allOpen = homework.filter((item) => !item.done).sort(byDue);
  const filter = allOpen.length >= 4 ? state.hwFilter : 'all';
  const open = allOpen.filter((item) => {
    if (filter === 'tomorrow') return item.due <= tomorrow;
    if (filter === 'shared') return Boolean(item.shared);
    return true;
  });
  const late = open.filter((item) => item.due < today);
  const coming = open.filter((item) => item.due >= today);
  const done = homework.filter((item) => item.done).sort(byDue).reverse();
  const hasPersonalDone = done.some((item) => !item.shared);

  const filterChip = (key, label) => `<button class="chip chip-button ${filter === key ? 'chip-return' : ''}" data-action="hw-filter" data-filter="${key}">${label}</button>`;
  const filters = allOpen.length >= 4
    ? `<div class="hw-filters">${filterChip('all', `Все (${allOpen.length})`)}${filterChip('tomorrow', 'Срочные')}${filterChip('shared', 'Общие')}</div>`
    : '';

  const group = (title, items, extra = '') => items.length
    ? `<h2 class="hw-group ${extra}">${title}</h2>${items.map(renderHomeworkItem).join('')}`
    : '';
  const doneBlock = done.length
    ? `
      <h2 class="hw-group">
        <button class="hw-spoiler" data-action="toggle-done" aria-expanded="${state.doneOpen}">
          <span>Сделано (${done.length})</span>
          <span>${state.doneOpen ? '▴' : '▾'}</span>
        </button>
      </h2>
      ${state.doneOpen ? `
        ${hasPersonalDone ? '<div class="hw-done-bar"><button class="chip chip-button" data-action="clear-done">Очистить личные</button></div>' : ''}
        ${done.map(renderHomeworkItem).join('')}
      ` : ''}`
    : '';
  const heading = '<h1 class="section-title page-title">Домашка</h1>';
  const empty = homework.length ? '' : '<div class="empty"><strong>Пока пусто</strong>Нажми плюс или «+ ДЗ» у пары: срок подставится сам, по следующей паре предмета.</div>';
  const filteredEmpty = homework.length && !open.length && filter !== 'all'
    ? '<div class="empty"><strong>По этому фильтру пусто</strong></div>'
    : '';
  return `${heading}${filters}${empty}${filteredEmpty}${group('Просрочено', late, 'is-late')}${group('Предстоит', coming)}${doneBlock}
    <button class="fab" data-action="add-hw" aria-label="Добавить задание">+</button>`;
}

function gradeTone(value) {
  if (/^н(?:\/|$)/i.test(String(value).trim())) return 'low';
  const number = parseFloat(String(value).replace(',', '.'));
  if (Number.isNaN(number)) return 'none';
  if (number >= 4.5) return 'top';
  if (number >= 3.5) return 'good';
  if (number >= 2.5) return 'mid';
  return 'low';
}

function allMissingWorks() {
  if (!state.grades) return [];
  const subjects = state.grades.subjects ?? [state.grades];
  return subjects
    .map((subject, index) => ({
      index,
      short: subject.short ?? subject.title,
      works: subject.missing_works ?? [],
    }))
    .filter((item) => item.works.length);
}

function renderGrades() {
  const heading = '<h1 class="section-title page-title">Оценки</h1>';
  if (!gradesKey) {
    return `${heading}<div class="empty"><strong>Оценки по предметам</strong>Появятся здесь, когда создатель свяжет тебя со строкой в таблицах преподавателей. Напиши ему, это минута.</div>`;
  }
  if (!state.grades) {
    return state.gradesFailed
      ? `${heading}<div class="empty"><strong>Не удалось загрузить оценки</strong>Проверь интернет и открой приложение ещё раз.</div>`
      : `${heading}<div class="skeleton"></div><div class="skeleton"></div>`;
  }
  // Раньше в файле был один предмет без списка
  const subjects = state.grades.subjects ?? [state.grades];
  const index = Math.min(state.gradeSubject, subjects.length - 1);
  const debtsList = allMissingWorks();
  const totalDebts = debtsList.reduce((sum, item) => sum + item.works.length, 0);
  const debtSummary = subjects.length > 1 && totalDebts
    ? `<section class="debt-summary">
         <div class="debt-summary-head"><strong>📌 Перед сессией · не сдано работ: ${totalDebts}</strong></div>
         <div class="debt-chips">${debtsList.map((item) => `
           <button class="debt-chip" data-action="grade-subject" data-index="${item.index}">
             <b>${esc(item.short)}:</b> ${esc(item.works.join(', '))}
           </button>`).join('')}
         </div>
       </section>`
    : '';
  const switcher = subjects.length > 1
    ? `<div class="grade-tiles">${subjects.map((subject, i) => {
        const debts = (subject.missing_works ?? []).length;
        const badge = debts ? `<span class="grade-tile-debt">⚠ ${debts}</span>` : '';
        const score = subject.final || subject.average || '—';
        return `
          <button class="grade-tile tone-${gradeTone(score)} ${i === index ? 'is-active' : ''}" data-action="grade-subject" data-index="${i}" aria-pressed="${i === index}">
            <div class="grade-tile-top"><strong>${esc(subject.short ?? subject.title)}</strong>${badge}</div>
            <span>${subject.final ? 'итог ' : 'ср. '}${esc(score)}</span>
          </button>`;
      }).join('')}
      </div>`
    : '';
  return heading + debtSummary + switcher + renderSubjectGrades(subjects[index]);
}

function isMixedMark(mark) {
  return /^н\/.+$/i.test(String(mark || '').trim());
}

function isMissedMark(mark) {
  return /^(?:-|н(?:\/.*)?)$/i.test(String(mark || '').trim());
}

function isAbsenceOrExcuse(mark) {
  return /^(?:-|н(?:\/.*)?|б|у)$/i.test(String(mark || '').trim());
}

function isMarkedEntry(grades, mark) {
  const value = String(mark || '').trim();
  if (!value) return false;
  if (grades.graded) return !/^[нбу]$/i.test(value) || isMixedMark(value);
  return value === '+';
}

function lessonMark(grades, lesson) {
  const mark = String(lesson.mark || '').trim();
  const lower = mark.toLowerCase();
  if (lower === 'н') return '<span class="tag tag-danger">не был</span>';
  if (lower === 'б') return '<span class="tag tag-info">болел</span>';
  if (lower === 'у') return '<span class="tag tag-info">уважительная</span>';
  if (grades.graded) {
    if (!mark) return '<span class="tag tag-muted">нет оценки</span>';
    return `<b class="grade-chip tone-${gradeTone(mark)}">${esc(mark)}</b>`;
  }
  const visit = VISITS[lesson.mark];
  return visit ? `<span class="tag tag-${visit.tone}">${visit.label}</span>` : '<span class="tag tag-muted">нет отметки</span>';
}

function renderSubjectGrades(grades) {
  const attendance = parseFloat(String(grades.attendance).replace(',', '.'));
  const works = grades.works.map((work) => `
    <div class="grade-row">
      <span>${esc(work.title)}</span>
      <b class="grade-chip tone-${gradeTone(work.mark)}">${esc(work.mark)}</b>
    </div>`).join('');
  const missing = (grades.missing_works ?? []).map((title) => `
    <div class="grade-row">
      <span>${esc(title)}</span>
      <span class="tag tag-danger">не сдано</span>
    </div>`).join('');
  const missedCount = grades.lessons.filter((lesson) => isMissedMark(lesson.mark)).length;
  const absenceCount = grades.lessons.filter((lesson) => isAbsenceOrExcuse(lesson.mark)).length;
  const markedCount = grades.lessons.filter((lesson) => isMarkedEntry(grades, lesson.mark)).length;
  const filteredLessons = grades.lessons.filter((lesson) => {
    if (state.gradeFilter === 'absent') return isAbsenceOrExcuse(lesson.mark);
    if (state.gradeFilter === 'marked') return isMarkedEntry(grades, lesson.mark);
    return true;
  });
  const ordered = state.gradeReverse ? [...filteredLessons].reverse() : filteredLessons;
  const lessons = ordered.map((lesson) => {
    const when = lesson.date ? shortDate(lesson.date) : lesson.label;
    return `
      <div class="grade-lesson">
        <div><strong>${esc(when)}</strong><span>${esc(lesson.topic || 'Без темы')}</span></div>
        ${lessonMark(grades, lesson)}
      </div>`;
  }).join('');
  const gradeFilterChip = (key, label) => `<button class="chip chip-button ${state.gradeFilter === key ? 'chip-return' : ''}" data-action="grade-filter" data-filter="${key}">${label}</button>`;
  const journalFilters = grades.lessons.length
    ? `<div class="hw-filters">${gradeFilterChip('all', `Все (${grades.lessons.length})`)}${absenceCount ? gradeFilterChip('absent', `Пропуски и ув. (${absenceCount})`) : ''}${markedCount ? gradeFilterChip('marked', grades.graded ? `С оценкой (${markedCount})` : `Был (${markedCount})`) : ''}</div>`
    : '';
  let second;
  if (grades.graded) {
    second = `<p><b>${markedCount}</b> ${plural(markedCount, 'оценка', 'оценки', 'оценок')}${missedCount ? ` · <span class="grade-missed">${missedCount} ${plural(missedCount, 'пропуск', 'пропуска', 'пропусков')}</span>` : ''}</p>`;
  } else {
    second = `
      <p><b>${esc(grades.attendance || '—')}%</b> посещаемость${missedCount ? ` · ${missedCount} ${plural(missedCount, 'пропуск', 'пропуска', 'пропусков')}` : ''}</p>
      <div class="grade-bar"><i style="width:${Number.isNaN(attendance) ? 0 : Math.min(100, attendance)}%"></i></div>`;
  }
  const updated = grades.checked_at ? `обновлено ${esc(dateLabelShort(grades.checked_at))}` : '';
  return `
    <p class="grade-subtitle">${esc(grades.title)}${updated ? ` · ${updated}` : ''}</p>
    <section class="grade-hero tone-${gradeTone(grades.final)}">
      <div class="grade-final"><b>${esc(grades.final || '—')}</b><span>итог</span></div>
      <div class="grade-stats">
        <p><b>${esc(grades.average || '—')}</b> средний балл</p>
        ${second}
      </div>
    </section>
    ${missing ? `<h2 class="hw-group is-late">Не сдано в группе (${grades.missing_works.length})</h2><section class="grade-card">${missing}</section>` : ''}
    ${works ? `<h2 class="hw-group">${esc(grades.works_title ?? 'Практические работы')}</h2><section class="grade-card">${works}</section>` : ''}
    ${grades.lessons.length ? `<h2 class="hw-group hw-group-row"><span>Журнал занятий</span><button class="sort-btn" data-action="toggle-grade-sort">${state.gradeReverse ? '↑ Сначала старые' : '↓ Сначала новые'}</button></h2>${journalFilters}<section class="grade-card">${lessons || '<p class="grade-empty-note">По этому фильтру записей нет</p>'}</section>` : ''}`;
}

function dateLabelShort(iso) {
  const day = iso.slice(0, 10);
  const relative = relativeDay(day);
  return relative ? `${relative.toLowerCase()} в ${iso.slice(11, 16)}` : shortDate(day);
}

function applyInitialSubject() {
  if (!initSubj || !state.grades) return;
  const subjects = state.grades.subjects ?? [state.grades];
  const target = initSubj.toLowerCase();
  const idx = subjects.findIndex((s) => (s.short ?? '').toLowerCase() === target || (s.title ?? '').toLowerCase().includes(target));
  if (idx >= 0) state.gradeSubject = idx;
  initSubj = '';
}

async function loadGrades() {
  if (!/^[0-9a-f]{64}$/.test(gradesKey) || state.gradesLoadedFor === gradesKey) return;
  state.gradesLoadedFor = gradesKey;
  state.grades = readStorage(GRADES_CACHE_KEY);
  applyInitialSubject();
  try {
    const name = (await sha256Hex(gradesKey)).slice(0, 24);
    const response = await fetchFresh(`g/${name}.bin`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.grades = await decrypt(await response.arrayBuffer(), gradesKey);
    writeStorage(GRADES_CACHE_KEY, state.grades);
    applyInitialSubject();
  } catch {
    state.gradesFailed = !state.grades;
    if (!state.grades) state.gradesLoadedFor = '';
  }
  if (state.tab === 'grades') render();
}

function renderBadges() {
  const today = mskNow().date;
  const counters = {
    'badge-changes': upcomingChanges().reduce((sum, item) => sum + item.entries.length, 0),
    'badge-homework': allHomework().filter((item) => !item.done && item.due <= addDays(today, 1)).length,
  };
  for (const [id, count] of Object.entries(counters)) {
    const badge = document.getElementById(id);
    badge.hidden = !count;
    badge.textContent = count;
  }
}

function render() {
  const view = document.getElementById('view');
  const keepScroll = state.renderedTab === state.tab;
  const prevScroll = keepScroll ? window.scrollY : 0;
  state.renderedTab = state.tab;
  view.classList.toggle('has-fab', state.tab === 'homework' && Boolean(state.data));
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.tab === state.tab);
  });
  if (!state.data) {
    view.innerHTML = state.loadFailed
      ? '<div class="empty"><strong>Не удалось загрузить расписание</strong>Проверь интернет и открой приложение ещё раз.</div>'
      : '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
    return;
  }
  if (state.tab === 'schedule') view.innerHTML = renderSchedule();
  if (state.tab === 'changes') view.innerHTML = renderChanges();
  if (state.tab === 'homework') view.innerHTML = renderHomework();
  if (state.tab === 'grades') view.innerHTML = renderGrades();
  renderBadges();
  if (keepScroll) window.scrollTo(0, prevScroll);
}

function revealSelectedDay(behavior = 'auto') {
  document.querySelector('.strip-day.is-active')?.scrollIntoView({ inline: 'center', block: 'nearest', behavior });
}

// ДЗ хранится в Telegram CloudStorage, а копия в браузере нужна на случай работы без Telegram
function cloud() {
  return tg?.CloudStorage && tg.isVersionAtLeast?.('6.9') ? tg.CloudStorage : null;
}

function cloudCall(method, ...args) {
  return new Promise((resolve, reject) => {
    cloud()[method](...args, (error, result) => (error ? reject(new Error(error)) : resolve(result)));
  });
}

async function loadIdentity() {
  const current = JSON.stringify({ sg: subgroup, g: gradesKey });
  if (fromBot) {
    writeStorage(IDENTITY_KEY, current);
    if (history.replaceState) history.replaceState(null, '', location.pathname + location.hash);
    if (cloud()) await cloudCall('setItem', IDENTITY_KEY, current).catch(() => {});
    return;
  }
  let saved = readStorage(IDENTITY_KEY);
  if (cloud()) saved = (await cloudCall('getItem', IDENTITY_KEY).catch(() => '')) || saved;
  if (!saved) return;
  const identity = JSON.parse(saved);
  subgroup = Number(identity.sg) || null;
  gradesKey = String(identity.g ?? '').toLowerCase();
  render();
}

function loadLocalHomework() {
  state.homework = readStorage(HW_MIRROR_KEY) ?? [];
  state.sharedDone = new Set(readStorage(SHARED_DONE_KEY) ?? []);
}

async function loadHomework() {
  loadLocalHomework();
  if (!cloud()) return;
  try {
    const allKeys = await cloudCall('getKeys');
    const keys = allKeys.filter((key) => key.startsWith(HW_PREFIX));
    const values = keys.length ? await cloudCall('getItems', keys) : {};
    state.homework = Object.values(values).filter(Boolean).map((value) => JSON.parse(value));
    writeStorage(HW_MIRROR_KEY, state.homework);
    const doneKeys = allKeys.filter((key) => key.startsWith(SHARED_DONE_PREFIX));
    state.sharedDone = new Set(doneKeys.map((key) => key.slice(SHARED_DONE_PREFIX.length)));
    writeStorage(SHARED_DONE_KEY, [...state.sharedDone]);
  } catch {
    toast('Не удалось загрузить ДЗ из Telegram');
  }
}

async function saveHomework(item) {
  const index = state.homework.findIndex((other) => other.id === item.id);
  if (index >= 0) state.homework[index] = item;
  else state.homework.push(item);
  writeStorage(HW_MIRROR_KEY, state.homework);
  if (!cloud()) return;
  try {
    await cloudCall('setItem', HW_PREFIX + item.id, JSON.stringify(item));
  } catch {
    toast('ДЗ сохранено только на этом устройстве');
  }
}

async function removeHomework(id) {
  state.homework = state.homework.filter((item) => item.id !== id);
  writeStorage(HW_MIRROR_KEY, state.homework);
  if (!cloud()) return;
  try {
    await cloudCall('removeItem', HW_PREFIX + id);
  } catch {
    toast('Не удалось удалить ДЗ в Telegram');
  }
}

async function toggleSharedHomework(id) {
  const key = id.slice(1);
  const done = !state.sharedDone.has(key);
  if (done) state.sharedDone.add(key);
  else state.sharedDone.delete(key);
  writeStorage(SHARED_DONE_KEY, [...state.sharedDone]);
  if (!cloud()) return;
  try {
    await (done ? cloudCall('setItem', SHARED_DONE_PREFIX + key, '1') : cloudCall('removeItem', SHARED_DONE_PREFIX + key));
  } catch {
    toast('Отметка сохранена только на этом устройстве');
  }
}

function openSheet(draft) {
  state.draft = draft;
  state.draftBaseline = draft.type ? '' : JSON.stringify({ subject: draft.subject, text: draft.text, due: draft.due });
  renderSheet();
  tg?.BackButton?.show();
}

function closeSheet() {
  state.draft = null;
  state.draftBaseline = '';
  document.getElementById('sheet-root').innerHTML = '';
  tg?.BackButton?.hide();
}

function closeSheetSafely() {
  if (!state.draft || state.draft.type) {
    closeSheet();
    return;
  }
  keepDraftText();
  const current = JSON.stringify({ subject: state.draft.subject, text: state.draft.text, due: state.draft.due });
  if (state.draft.text.trim() && current !== state.draftBaseline) {
    confirmThen('Закрыть без сохранения изменений?', closeSheet);
    return;
  }
  closeSheet();
}

function sheetShell(title, body, sticky = '') {
  return `
    <div class="sheet-back" data-action="close-sheet"></div>
    <section class="sheet" role="dialog" aria-label="${esc(title)}">
      <div class="sheet-grip"></div>
      <div class="sheet-head">
        <h2>${title}</h2>
        <button type="button" class="sheet-close" data-action="close-sheet" aria-label="Закрыть">×</button>
      </div>
      ${body}
      ${sticky ? `<div class="sheet-sticky">${sticky}</div>` : ''}
    </section>`;
}

function renderBellsSheet() {
  const times = state.data?.pair_times;
  if (!times) return '';
  const today = findDay(mskNow().date);
  const weekday = dateParts(mskNow().date).weekday;
  const activeMode = today?.short ? 'short' : weekday === 6 ? 'saturday' : weekday === 0 ? '' : 'regular';
  const block = (key, title) => {
    const rows = (times[key] ?? [])
      .map((row) => `<div class="bell-row"><span>${row.pair} пара</span><b>${esc(row.start)}–${esc(row.end)}</b></div>`)
      .join('');
    return `
      <span class="field-label">${esc(title)}${activeMode === key ? ' · сегодня' : ''}</span>
      <section class="grade-card">${rows}</section>`;
  };
  return sheetShell('Расписание звонков', `${block('regular', 'Будни')}${block('saturday', 'Суббота (по 1 часу)')}${block('short', 'Сокращённый день (по 45 минут)')}`);
}

function renderViewHomeworkSheet(item) {
  if (!item) return '';
  const meta = `${relativeDay(item.due) ?? shortDate(item.due)} · ${item.shared ? (item.subgroup ? `общее · п/г ${item.subgroup}` : 'общее') : 'личное'}`;
  const sticky = `
    <div class="sheet-actions">
      <button class="primary" data-action="toggle-hw-sheet" data-id="${esc(item.id)}">${item.done ? '↩ Вернуть в работу' : '✓ Сделано'}</button>
      ${item.shared ? '' : `<button class="secondary-btn" data-action="edit-hw" data-id="${esc(item.id)}">✏️ Редактировать</button>`}
      <button class="secondary-btn" data-action="goto-homework">Все задания →</button>
    </div>`;
  return sheetShell(esc(item.subject), `<span class="field-label">${esc(meta)}</span><div class="hw-view-text">${linkify(item.text)}</div>`, sticky);
}

function renderSessionSheet() {
  const session = state.data?.session;
  if (!session) return '';
  const today = mskNow().date;
  const events = (session.events ?? []).filter((item) => item.date >= today);
  const rows = events.map((item) => {
    const meta = [item.subject, item.teacher, item.room ? roomLabel(item.room) : ''].filter(Boolean).join(' · ');
    return `
    <div class="grade-lesson">
      <div><strong>${esc(shortDate(item.date))}${item.time ? ` · ${esc(item.time)}` : ''} · ${esc(item.kind || 'Сессия')}</strong><span>${esc(meta)}</span></div>
    </div>`;
  }).join('');
  const subjects = state.grades?.subjects ?? (state.grades ? [state.grades] : []);
  const debtsList = allMissingWorks();
  const totalDebts = debtsList.reduce((sum, item) => sum + item.works.length, 0);
  const debtCard = totalDebts
    ? `<span class="field-label">Не сдано по таблицам (${totalDebts})</span>
       <section class="grade-card">${debtsList.map((item) => `
         <button class="search-hit" data-action="goto-grade-subject" data-index="${item.index}">
           <strong>${esc(item.short)}</strong>
           <span>${esc(item.works.join(', '))}</span>
         </button>`).join('')}</section>`
    : '';
  const attestations = (session.attestations ?? []).map((item) => {
    const scheduled = events.find((ev) => ev.subject.toLowerCase().includes(item.subject.toLowerCase()));
    const when = scheduled ? `${shortDate(scheduled.date)}${scheduled.time ? ` в ${scheduled.time}` : ''}` : '';
    const gIdx = matchingGradeSubject(item.subject);
    const g = gIdx >= 0 ? subjects[gIdx] : null;
    const gradeMeta = g ? `ср. ${g.average || '—'}${g.missing_works?.length ? ` · не сдано: ${g.missing_works.length}` : ''}` : '';
    const meta = [item.teacher, when, gradeMeta].filter(Boolean).join(' · ') || 'учебный план 5952';
    const tone = item.kind === 'Экзамен' ? 'tag-warn' : 'tag-muted';
    return `
      <div class="grade-lesson">
        <div><strong>${esc(item.subject)}</strong><span>${esc(meta)}</span></div>
        <span class="tag ${tone}">${esc(item.kind)}</span>
      </div>`;
  }).join('');
  const period = session.start ? `${shortDate(session.start)}${session.end ? ` – ${shortDate(session.end)}` : ''}` : '';
  const vac = session.vacation
    ? `<span class="field-label">${esc(session.vacation.title)}: ${esc(shortDate(session.vacation.start))} – ${esc(shortDate(session.vacation.end))}</span>`
    : '';
  const body = `
    ${period ? `<span class="field-label">Сроки: ${esc(period)}</span>` : ''}
    ${vac}
    ${debtCard}
    ${rows ? `<span class="field-label">Точные даты и время</span><section class="grade-card">${rows}</section>` : ''}
    ${attestations ? `<span class="field-label">Что сдаём (${session.term} семестр)</span><section class="grade-card">${attestations}</section>` : ''}`;
  const sticky = totalDebts
    ? '<button class="primary" data-action="goto-grade-subject" data-index="0">📊 Открыть «Оценки» и закрыть долги →</button>'
    : '';
  return sheetShell(`🎓 ${esc(session.title || 'Сессия')}`, body, sticky);
}

function matchingGradeSubject(subjectName) {
  if (!state.grades) return -1;
  const subjects = state.grades.subjects ?? [state.grades];
  const words = subjectName.toLowerCase().replaceAll('ё', 'е').split(/[^а-яa-z0-9]+/i).filter(Boolean);
  const acronymAll = words.map((w) => w[0]).join('');
  const acronymMain = words.filter((w) => w.length > 1).map((w) => w[0]).join('');
  const low = subjectName.toLowerCase();
  return subjects.findIndex((s) => {
    const short = (s.short ?? '').toLowerCase().replaceAll('ё', 'е');
    const titleHead = (s.title ?? '').split('·')[0].toLowerCase().replaceAll('ё', 'е').trim();
    if (short && (low.includes(short) || short === acronymAll || short === acronymMain)) return true;
    const stems = titleHead.split(/\s+/).filter((w) => w.length >= 4).map((w) => w.slice(0, -1));
    return stems.some((stem) => low.includes(stem));
  });
}

function renderLessonSheet(draft) {
  const day = findDay(draft.date);
  const entry = day ? visible(day).find((e) => String(e.pair ?? '') === String(draft.pair ?? '') && e.start === draft.start && e.subject === draft.subject) : null;
  if (!entry) return '';
  const time = entry.end ? `${entry.start}–${entry.end}` : `с ${entry.start}`;
  const info = [entry.pair ? `${entry.pair} пара` : 'Вне сетки', time, entry.room ? roomLabel(entry.room) : '', entry.teacher].filter(Boolean).join(' · ');
  const topic = day ? topicLine(day, entry) : '';
  const openHw = homeworkFor(day.date, entry.subject);
  const hwHtml = openHw.map((item) => `<button class="hw-pill" data-action="view-hw" data-id="${esc(item.id)}">ДЗ: ${esc(item.text)}</button>`).join('');
  const gIdx = matchingGradeSubject(entry.subject);
  const subjects = state.grades?.subjects ?? (state.grades ? [state.grades] : []);
  const g = gIdx >= 0 ? subjects[gIdx] : null;
  const gradeCard = g
    ? `<span class="field-label">Твои оценки по предмету</span>
       <section class="grade-card">
         <div class="grade-row"><span>Средний балл / итог</span><b>${esc(g.average || '—')}${g.final ? ` · итог ${esc(g.final)}` : ''}</b></div>
         ${g.missing_works?.length ? `<div class="grade-row"><span>Не сдано в группе</span><span class="tag tag-danger">${g.missing_works.length}</span></div>` : ''}
       </section>`
    : '';
  const body = `
    <span class="field-label">${esc(shortDate(day.date))} · ${esc(info)}</span>
    ${entry.was ? `<p class="muted">Вместо: ${esc(entry.was)}</p>` : ''}
    ${topic}
    ${hwHtml ? `<span class="field-label">Задания на этот день</span><div class="lesson-foot">${hwHtml}</div>` : ''}
    ${gradeCard}`;
  const sticky = `
    <div class="sheet-actions">
      ${entry.status !== 'cancelled' ? `<button class="primary" data-action="add-hw" data-subject="${esc(entry.subject)}" data-after="${day.date}">+ Добавить ДЗ</button>` : ''}
      ${g ? `<button class="secondary-btn" data-action="goto-grade-subject" data-index="${gIdx}">📊 К оценкам предмета →</button>` : ''}
    </div>`;
  return sheetShell(esc(entry.subject), body, sticky);
}

function renderSearchResults(query) {
  const q = query.trim().toLowerCase().replaceAll('ё', 'е');
  const today = mskNow().date;
  if (!q) {
    const subjects = (state.data?.subjects ?? []).slice(0, 8)
      .map((s) => `<button class="choice" data-action="search-pick" data-query="${esc(s)}">${esc(s)}</button>`)
      .join('');
    return subjects ? `<span class="field-label">Предметы</span><div class="choices">${subjects}</div>` : '';
  }
  const hits = [];
  for (const ev of state.data?.session?.events ?? []) {
    if (ev.date < today) continue;
    const hay = `${ev.subject} ${ev.teacher || ''} ${ev.room || ''} ${ev.kind || ''}`.toLowerCase().replaceAll('ё', 'е');
    if (hay.includes(q)) {
      hits.push({
        day: ev.date,
        entry: {
          start: ev.time || '',
          subject: `🎓 ${ev.kind || 'Сессия'}: ${ev.subject}`,
          teacher: ev.teacher || '',
          room: ev.room || '',
        },
      });
      if (hits.length >= 12) break;
    }
  }
  for (const day of state.data?.days ?? []) {
    if (day.date < today) continue;
    if (hits.length >= 12) break;
    for (const entry of attending(day)) {
      const hay = `${entry.subject} ${entry.teacher} ${entry.room}`.toLowerCase().replaceAll('ё', 'е');
      if (hay.includes(q)) {
        hits.push({ day: day.date, entry });
        if (hits.length >= 12) break;
      }
    }
    if (hits.length >= 12) break;
  }
  const hwHits = allHomework().filter((h) => `${h.subject} ${h.text}`.toLowerCase().replaceAll('ё', 'е').includes(q)).slice(0, 5);
  const rows = hits.map(({ day, entry }) => `
    <button class="search-hit" data-action="jump-day" data-date="${day}" data-start="${esc(entry.start)}">
      <strong>${esc(shortDate(day))}${entry.start ? ` · ${esc(entry.start)}` : ''} · ${esc(entry.subject)}</strong>
      <span>${esc([roomLabel(entry.room), entry.teacher].filter(Boolean).join(' · ') || 'в расписании')}</span>
    </button>`).join('');
  const hwRows = hwHits.map((h) => `
    <button class="search-hit" data-action="view-hw" data-id="${esc(h.id)}">
      <strong>ДЗ · ${esc(h.subject)} (${esc(shortDate(h.due))})</strong>
      <span>${esc(h.text)}</span>
    </button>`).join('');
  if (!rows && !hwRows) return '<p class="grade-empty-note">Ничего не найдено</p>';
  return `${rows ? `<span class="field-label">Ближайшие пары и экзамены</span><section class="grade-card">${rows}</section>` : ''}
    ${hwRows ? `<span class="field-label">Домашка</span><section class="grade-card">${hwRows}</section>` : ''}`;
}

function renderSearchSheet() {
  const body = `
    <input class="input" id="search-input" type="search" value="${esc(state.searchQuery)}" placeholder="Предмет, преподаватель или аудитория…">
    <div id="search-results">${renderSearchResults(state.searchQuery)}</div>`;
  return sheetShell('🔍 Поиск', body);
}

function renderSettingsSheet() {
  const sgLabel = subgroup ? `${subgroup} подгруппа` : 'обе подгруппы';
  const viewSg = activeSubgroup();
  const isFull = Boolean(tg?.isFullscreen);
  const canFull = Boolean(tg?.isVersionAtLeast?.('8.0') && tg?.requestFullscreen);
  const canHome = Boolean(tg?.addToHomeScreen);
  const noBotHint = !fromBot && !gradesKey
    ? '<p class="banner banner-info">Приложение открыто из списка чатов. Чтобы подтянулись твоя подгруппа и оценки, открой его один раз через кнопку «Расписание» внутри чата с ботом.</p>'
    : '';
  const body = `
    ${noBotHint}
    <span class="field-label">Текущий режим</span>
    <section class="grade-card">
      <div class="grade-row"><span>Подгруппа уведомлений</span><b>${esc(sgLabel)}</b></div>
      <div class="grade-row"><span>Просмотр сейчас</span><b>${viewSg ? `${viewSg} п/г` : 'обе п/г'}</b></div>
    </section>
    <div class="sheet-actions">
      <button class="secondary-btn" data-action="cycle-subgroup">👀 Переключить показ подгруппы</button>
      ${canFull ? `<button class="secondary-btn" data-action="toggle-fullscreen">${isFull ? '↙ Свернуть из фулл-скрина' : '↗ Открыть на весь экран'}</button>` : ''}
      ${canHome ? '<button class="secondary-btn" data-action="add-home">📲 Ярлык на экран телефона</button>' : ''}
      <button class="secondary-btn" data-action="refresh-data">🔄 Обновить расписание и оценки</button>
    </div>`;
  const sticky = state.data?.bot
    ? '<button class="primary" data-action="bot-settings">⚙️ Уведомления и смена подгруппы в боте →</button>'
    : '';
  return sheetShell('Настройки', body, sticky);
}

function renderSheet() {
  const draft = state.draft;
  if (!draft) return;
  const root = document.getElementById('sheet-root');
  if (draft.type === 'bells') {
    root.innerHTML = renderBellsSheet();
    return;
  }
  if (draft.type === 'session') {
    root.innerHTML = renderSessionSheet();
    return;
  }
  if (draft.type === 'lesson') {
    root.innerHTML = renderLessonSheet(draft);
    return;
  }
  if (draft.type === 'search') {
    root.innerHTML = renderSearchSheet();
    document.getElementById('search-input')?.focus();
    return;
  }
  if (draft.type === 'settings') {
    root.innerHTML = renderSettingsSheet();
    return;
  }
  if (draft.type === 'view-hw') {
    const item = allHomework().find((other) => other.id === draft.id);
    root.innerHTML = renderViewHomeworkSheet(item);
    return;
  }
  const subjects = state.data.subjects
    .map((subject) => `<button class="choice ${subject === draft.subject ? 'is-active' : ''}" data-action="draft-subject" data-subject="${esc(subject)}">${esc(subject)}</button>`)
    .join('');
  const options = draft.subject ? nextLessonDates(draft.subject, draft.after, 3) : [];
  const dueChoices = options
    .map((iso, index) => `<button class="choice ${iso === draft.due ? 'is-active' : ''}" data-action="draft-due" data-date="${iso}">${index ? '' : 'След. пара · '}${esc(shortDate(iso))}</button>`)
    .join('');
  const body = `
    <span class="field-label">Предмет</span>
    <div class="choices choices-scroll">${subjects}</div>
    <label class="field-label" for="hw-text">Что задали</label>
    <textarea class="input" id="hw-text" maxlength="${HW_MAX_TEXT}" placeholder="Например: выучить параграф 4, задачи 1–5">${esc(draft.text)}</textarea>
    <span class="field-label">Срок</span>
    ${dueChoices ? `<div class="choices" style="margin-bottom:8px">${dueChoices}</div>` : ''}
    <input class="input" id="hw-due" type="date" value="${esc(draft.due)}" aria-label="Срок сдачи">`;
  const sticky = `
    <div class="sheet-actions">
      <button class="primary" data-action="save-hw">${draft.id ? 'Сохранить' : 'Добавить'}</button>
      ${draft.id ? `<button class="danger-btn" data-action="delete-hw" data-id="${esc(draft.id)}">🗑 Удалить задание</button>` : ''}
    </div>`;
  root.innerHTML = sheetShell(draft.id ? 'Задание' : 'Новое задание', body, sticky);
  document.querySelector('.choices-scroll .is-active')?.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function keepDraftText() {
  const text = document.getElementById('hw-text');
  const due = document.getElementById('hw-due');
  if (text) state.draft.text = text.value;
  if (due) state.draft.due = due.value;
}

function pulseLesson(start) {
  const card = [...document.querySelectorAll('#day-list .lesson')].find((el) => el.dataset.start === start)
    ?? document.querySelector('#day-list .lesson.is-now');
  if (!card) return;
  card.scrollIntoView({ block: 'center', behavior: 'smooth' });
  card.classList.remove('is-pulse');
  void card.offsetWidth;
  card.classList.add('is-pulse');
}

const actions = {
  tab({ tab }) {
    if (state.tab === tab && tab === 'schedule') {
      state.selected = defaultDate();
      closeSheet();
      render();
      revealSelectedDay('smooth');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      haptic();
      return;
    }
    state.tab = tab;
    closeSheet();
    render();
    if (tab === 'schedule') revealSelectedDay();
    window.scrollTo(0, 0);
    haptic();
  },
  'hero-tap'() {
    const hero = heroState();
    if (!hero.targetDate) return;
    if (state.selected !== hero.targetDate) {
      state.selected = hero.targetDate;
      render();
      revealSelectedDay('smooth');
    }
    pulseLesson(hero.targetStart);
    haptic();
  },
  'copy-day'() {
    const day = findDay(state.selected);
    if (!day) return;
    const lines = [`📅 ${fullDate(day.date)}`];
    for (const ev of sessionEventsFor(day.date)) {
      lines.push(`🎓 ${ev.time || ''} ${ev.subject}${ev.room ? ` (${roomLabel(ev.room)})` : ''}`.trim());
    }
    for (const e of attending(day)) {
      const place = [roomLabel(e.room), e.teacher].filter(Boolean).join(', ');
      lines.push(`${e.start}${e.end ? `–${e.end}` : ''} · ${e.subject}${place ? ` (${place})` : ''}`);
    }
    const text = lines.join('\n');
    navigator.clipboard?.writeText(text).then(() => toast('Расписание дня скопировано')).catch(() => toast('Не удалось скопировать'));
    haptic();
  },
  'lesson-detail'({ date, pair, start, subject }) {
    openSheet({ type: 'lesson', date, pair, start, subject });
    haptic();
  },
  'goto-grade-subject'({ index }) {
    state.gradeSubject = Number(index);
    state.gradeFilter = 'all';
    state.tab = 'grades';
    closeSheet();
    render();
    window.scrollTo(0, 0);
    haptic();
  },
  'open-search'() {
    openSheet({ type: 'search' });
    haptic();
  },
  'search-pick'({ query }) {
    state.searchQuery = query;
    const input = document.getElementById('search-input');
    if (input) input.value = query;
    const res = document.getElementById('search-results');
    if (res) res.innerHTML = renderSearchResults(query);
    haptic();
  },
  'jump-day'({ date, start }) {
    closeSheet();
    state.tab = 'schedule';
    state.selected = date;
    render();
    revealSelectedDay('smooth');
    pulseLesson(start);
    haptic();
  },
  'grade-subject'({ index }) {
    state.gradeSubject = Number(index);
    state.gradeFilter = 'all';
    render();
    haptic();
  },
  'grade-filter'({ filter }) {
    state.gradeFilter = filter;
    render();
    haptic();
  },
  'toggle-grade-sort'() {
    state.gradeReverse = !state.gradeReverse;
    render();
    haptic();
  },
  session() {
    openSheet({ type: 'session' });
    haptic();
  },
  day({ date }) {
    selectDay(date);
    haptic();
  },
  'cycle-subgroup'() {
    const order = [1, 2, null];
    const current = activeSubgroup();
    state.viewSubgroup = order[(order.indexOf(current) + 1) % order.length];
    render();
    if (state.draft?.type === 'settings') renderSheet();
    revealSelectedDay();
    haptic();
  },
  'go-today'() {
    const target = defaultDate();
    state.selected = target;
    render();
    revealSelectedDay('smooth');
    haptic();
  },
  bells() {
    openSheet({ type: 'bells' });
    haptic();
  },
  'open-link'({ url }) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (tg?.openLink) tg.openLink(url);
    else window.open(url, '_blank', 'noopener');
  },
  'view-hw'({ id }) {
    openSheet({ type: 'view-hw', id });
    haptic();
  },
  'goto-homework'() {
    state.tab = 'homework';
    closeSheet();
    render();
    window.scrollTo(0, 0);
  },
  'hw-filter'({ filter }) {
    state.hwFilter = filter;
    render();
    haptic();
  },
  'toggle-done'() {
    state.doneOpen = !state.doneOpen;
    render();
    haptic();
  },
  'clear-done'() {
    const targets = state.homework.filter((item) => item.done);
    if (!targets.length) return;
    confirmThen(`Удалить выполненные личные задания (${targets.length})?`, async () => {
      for (const item of targets) await removeHomework(item.id);
      render();
      toast('Выполненные удалены');
    });
  },
  'add-hw'({ subject = '', after }) {
    const from = after ?? mskNow().date;
    const due = subject ? nextLessonDates(subject, from, 1)[0] ?? '' : '';
    openSheet({ id: null, subject, text: '', due, after: from });
  },
  'edit-hw'({ id }) {
    const item = state.homework.find((other) => other.id === id);
    if (item) openSheet({ ...item, after: mskNow().date });
  },
  'draft-subject'({ subject }) {
    keepDraftText();
    state.draft.subject = subject;
    state.draft.due = nextLessonDates(subject, state.draft.after, 1)[0] ?? state.draft.due;
    renderSheet();
    haptic();
  },
  'draft-due'({ date }) {
    keepDraftText();
    state.draft.due = date;
    renderSheet();
  },
  'close-sheet'() {
    closeSheetSafely();
  },
  settings() {
    openSheet({ type: 'settings' });
    haptic();
  },
  'toggle-fullscreen'() {
    if (!tg?.isVersionAtLeast?.('8.0')) return;
    if (tg.isFullscreen) {
      writeStorage('tg_fullscreen', false);
      tg.exitFullscreen?.();
    } else {
      writeStorage('tg_fullscreen', true);
      tg.requestFullscreen?.();
    }
    setTimeout(() => { if (state.draft?.type === 'settings') renderSheet(); }, 180);
  },
  'add-home'() {
    tg?.addToHomeScreen?.();
    closeSheet();
  },
  async 'refresh-data'() {
    closeSheet();
    state.gradesLoadedFor = '';
    await Promise.all([loadData(), loadGrades()]);
    toast('Данные обновлены');
  },
  'bot-settings'() {
    const bot = state.data?.bot;
    if (!bot) {
      toast('Настройки появятся после обновления данных');
      return;
    }
    const link = `https://t.me/${bot}?start=settings`;
    if (tg?.openTelegramLink) {
      tg.openTelegramLink(link);
      tg.close();
    } else window.open(link, '_blank');
  },
  async 'save-hw'() {
    keepDraftText();
    const { id, subject, text, due, done } = state.draft;
    if (!subject || !text.trim() || !due) {
      toast('Укажи предмет, задание и срок');
      return;
    }
    const item = { id: id ?? Date.now().toString(36), subject, text: text.trim(), due, done: Boolean(done) };
    closeSheet();
    await saveHomework(item);
    render();
    toast('Сохранено');
  },
  async 'toggle-hw'({ id }) {
    haptic();
    if (id.startsWith('s')) {
      await toggleSharedHomework(id);
    } else {
      const item = state.homework.find((other) => other.id === id);
      if (!item) return;
      await saveHomework({ ...item, done: !item.done });
    }
    render();
  },
  async 'toggle-hw-sheet'({ id }) {
    await actions['toggle-hw']({ id });
    closeSheet();
  },
  'delete-hw'({ id }) {
    confirmThen('Удалить это задание?', async () => {
      closeSheet();
      await removeHomework(id);
      render();
      toast('Удалено');
    });
  },
};

function selectDay(date) {
  if (date === state.selected || !findDay(date)) return;
  const wasDefault = state.selected === defaultDate();
  state.selected = date;
  const isDefault = state.selected === defaultDate();
  if (wasDefault !== isDefault) {
    render();
  } else {
    document.querySelectorAll('.strip-day').forEach((button) => {
      const active = button.dataset.date === date;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active);
    });
    document.getElementById('day-list').innerHTML = renderDayList();
  }
  revealSelectedDay('smooth');
}

function shiftSelectedDay(direction) {
  const today = mskNow().date;
  const days = state.data.days.filter((day) => dateParts(day.date).weekday !== 0 || day.date === today);
  const next = days[days.findIndex((day) => day.date === state.selected) + direction];
  if (next) {
    selectDay(next.date);
    haptic();
  }
}

function bindEvents() {
  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (target) actions[target.dataset.action]?.(target.dataset);
  });
  document.addEventListener('input', (event) => {
    if (event.target.id === 'search-input') {
      state.searchQuery = event.target.value;
      const res = document.getElementById('search-results');
      if (res) res.innerHTML = renderSearchResults(state.searchQuery);
    }
  });
  bindSheetSwipe(closeSheetSafely);
  let touch = null;
  document.addEventListener('touchstart', (event) => {
    const inList = event.target.closest('#day-list');
    touch = inList ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null;
  }, { passive: true });
  document.addEventListener('touchend', (event) => {
    if (!touch) return;
    const dx = event.changedTouches[0].clientX - touch.x;
    const dy = event.changedTouches[0].clientY - touch.y;
    if (Math.abs(dx) > SWIPE_DISTANCE && Math.abs(dy) < SWIPE_DISTANCE / 1.5) shiftSelectedDay(dx < 0 ? 1 : -1);
  }, { passive: true });
}

function connectTelegram() {
  const webApp = window.Telegram?.WebApp;
  if (tg || !webApp?.initData) return;
  tg = webApp;
  bindTheme(tg);
  bindViewport(tg);
  tg.ready();
  tg.expand();
  if (tg.isVersionAtLeast('7.7')) tg.disableVerticalSwipes();
  tg.BackButton?.onClick(closeSheetSafely);
  loadHomework().then(render);
  // До загрузки Telegram подгруппа и ключ брались из копии в браузере; CloudStorage точнее
  loadIdentity().finally(loadGrades);
}

async function loadData() {
  const cached = readStorage(DATA_CACHE_KEY);
  if (cached) {
    state.data = cached;
    state.selected = initDay && findDay(initDay) ? initDay : defaultDate();
    render();
    revealSelectedDay();
  }
  try {
    const response = await fetchFresh('data.json');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    state.data = await response.json();
    state.loadFailed = false;
    writeStorage(DATA_CACHE_KEY, state.data);
  } catch {
    state.loadFailed = true;
  }
  if (state.data && initDay && findDay(initDay)) {
    state.selected = initDay;
    initDay = '';
  } else if (state.data && !findDay(state.selected ?? '')) {
    state.selected = defaultDate();
  }
  render();
  revealSelectedDay();
}

function refreshClock() {
  if (!state.data) return;
  const hero = document.getElementById('hero');
  if (hero) hero.innerHTML = renderHero();
}

applyThemeFromUrl();
loadLocalHomework();
bindEvents();
render();
window.onTelegramReady = connectTelegram;
connectTelegram();
loadData();
loadIdentity().finally(loadGrades);
setInterval(refreshClock, 30000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshClock();
});
