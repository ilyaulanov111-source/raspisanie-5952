'use strict';

// Панель создателя. Снимок данных зашифрован, ключ приходит в адресе кнопки из бота.
// Действия уходят боту через sendData: это работает только при запуске кнопкой клавиатуры,
// приложение при этом закрывается, а итог приходит сообщением.

const MAX_ACTION_BYTES = 4096;
const EVENTS_SHOWN = 14;
const DATE_CHOICES = 10;
const KINDS = {
  cancelled: 'Отмена',
  moved: 'Перенести пару',
  remote: 'Дистанционно',
  replaced: 'Другая пара',
  room: 'Другая аудитория',
  added: 'Новая пара',
};
const PAIR_NUMBERS = [1, 2, 3, 4, 5, 6];
const HOLIDAY_PRESETS = ['Выходной день', 'Ярославов день', 'День здоровья', 'Занятия отменены'];
const SESSION_KINDS = ['Экзамен', 'Зачёт', 'Консультация'];
const STATUS_TITLES = {
  pending: 'Заявки',
  approved: 'С доступом',
  new: 'Заходили, но не просили',
  rejected: 'Отклонённые',
  blocked: 'Заблокированные',
};

const PANEL_SESSION_KEY = 'tg_panel_key_v1';
const urlPanelKey = new URLSearchParams(location.search).get('k');
if (urlPanelKey) {
  try {
    sessionStorage.setItem(PANEL_SESSION_KEY, urlPanelKey);
  } catch {
    // Без sessionStorage останется ключ из адреса
  }
  if (history.replaceState) history.replaceState(null, '', location.pathname + location.hash);
}
const panelKey = urlPanelKey || (() => {
  try {
    return sessionStorage.getItem(PANEL_SESSION_KEY);
  } catch {
    return null;
  }
})();

const state = {
  tab: 'pulse',
  panel: null,
  schedule: null,
  draft: null,
  failure: '',
  broadcastText: '',
  peopleQuery: '',
  peopleOpen: { pending: true, approved: true, new: false, rejected: false, blocked: false },
  lastAction: null,
};

function canSend() {
  return Boolean(tg) && !tg.initData;
}

function send(action) {
  const body = JSON.stringify(action);
  state.lastAction = action;
  if (new TextEncoder().encode(body).length > MAX_ACTION_BYTES) {
    toast('Слишком длинный текст, сократи его');
    return;
  }
  if (!canSend()) {
    toast('Открой панель кнопкой 🛠 Админка в боте');
    return;
  }
  haptic();
  tg.sendData(body);
}

function confirmThen(text, action) {
  if (tg?.showConfirm && tg.isVersionAtLeast('6.2')) tg.showConfirm(text, (ok) => ok && action());
  else action();
}

function timeOf(iso) {
  return iso ? iso.slice(11, 16) : '—';
}

function dateLabel(iso) {
  if (!iso) return 'никогда';
  const day = iso.slice(0, 10);
  const relative = relativeDay(day);
  if (relative) return `${relative.toLowerCase()} в ${timeOf(iso)}`;
  const { day: number, month } = dateParts(day);
  return `${number} ${MONTHS[month]}`;
}

function inDays(days) {
  if (days === 0) return 'сегодня';
  if (days === 1) return 'завтра';
  return `через ${days} ${plural(days, 'день', 'дня', 'дней')}`;
}

function usersWith(status) {
  return state.panel.users.filter((user) => user.status === status);
}

function systemStatus() {
  const { portal } = state.panel;
  const pending = usersWith('pending').length;
  if (portal.format_error) return { tone: 'bad', title: 'Портал сменил формат', text: portal.format_error };
  if (portal.failures) {
    const count = `${portal.failures} ${plural(portal.failures, 'проверка', 'проверки', 'проверок')}`;
    return { tone: 'warn', title: 'Портал молчит', text: `${count} подряд без ответа` };
  }
  if (pending) {
    return { tone: 'warn', title: `Заявок: ${pending}`, text: 'Ждут твоего решения во вкладке «Люди» →', tab: 'people' };
  }
  const next = portal.next_check ? `, следующая проверка ${dateLabel(portal.next_check)}` : '';
  return { tone: 'ok', title: 'Всё спокойно', text: `Портал отвечал ${dateLabel(portal.last_success)}${next}` };
}

function renderStatusCard() {
  const status = systemStatus();
  const action = status.tab ? `data-action="tab" data-tab="${status.tab}" role="button" tabindex="0"` : '';
  return `
    <section class="status status-${status.tone} ${status.tab ? 'status-link' : ''}" ${action}>
      <i class="status-light"></i>
      <div>
        <h2>${esc(status.title)}</h2>
        <p>${esc(status.text)}</p>
      </div>
    </section>`;
}

function portalPercent() {
  const { checks } = state.panel;
  if (!checks.length) return '—';
  return `${Math.round((checks.filter((check) => check.ok).length / checks.length) * 100)}%`;
}

function renderTiles() {
  const { changes, week } = state.panel;
  const tile = (value, label) => `<div class="tile"><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
  return `<div class="tiles">
    ${tile(usersWith('approved').length, 'с доступом')}
    ${tile(portalPercent(), 'портал отвечает')}
    ${tile(changes.total, 'замен поймано')}
    ${tile(`${week.hours} ч`, `пар на неделе: ${week.pairs}`)}
  </div>`;
}

function renderChecks() {
  const { checks } = state.panel;
  if (!checks.length) return '';
  const ticks = checks.map((check) => `<i class="${check.ok ? 'ok' : 'bad'}" title="${esc(timeOf(check.at))}"></i>`).join('');
  return `<section class="card"><h3>Последние проверки портала</h3><div class="ticks">${ticks}</div></section>`;
}

function renderDanger() {
  const { danger } = state.panel;
  const next = danger.next;
  const when = next
    ? `<p class="danger-when">${esc(inDays(next.in_days))}</p>
       <p>${esc(shortDate(next.date))}, ${next.pair} пара в ${esc(next.start)}</p>`
    : '<p class="danger-when">пока не видно</p>';
  return `
    <section class="danger-card">
      <h3>⚠ До встречи с электротехникой</h3>
      ${when}
      <p class="danger-count">Пережито встреч в семестре: <b>${danger.survived}</b></p>
    </section>`;
}

function uptimeLabel(minutes) {
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} дн`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)} ч`;
  return `${minutes} мин`;
}

const BATTERY_STATUS = {
  CHARGING: 'заряжается',
  FULL: 'заряжен',
  DISCHARGING: 'работает от батареи',
  NOT_CHARGING: 'не заряжается',
};
const BATTERY_HEALTH = {
  OVERHEAT: 'перегрев',
  COLD: 'переохлаждение',
  DEAD: 'батарея изношена',
  OVER_VOLTAGE: 'перенапряжение',
  UNSPECIFIED_FAILURE: 'сбой батареи',
};

function renderBattery(battery) {
  if (!battery) {
    return '<p class="muted">Заряд появится, когда на телефоне будет приложение Termux:API: Android отдаёт заряд только ему.</p>';
  }
  const tone = battery.charging || battery.percent >= 50 ? 'ok' : battery.percent >= 25 ? 'warn' : 'danger';
  const problem = BATTERY_HEALTH[battery.health];
  const details = [
    BATTERY_STATUS[battery.status] ?? battery.status.toLowerCase(),
    battery.temp_c === null ? '' : `батарея ${String(battery.temp_c).replace('.', ',')}°`,
  ].filter(Boolean).join(' · ');
  return `
    <div class="battery battery-${tone}">
      <div class="battery-shell"><i style="width:${Math.max(3, Math.min(100, battery.percent))}%"></i></div>
      <div>
        <b>${battery.percent}%${battery.charging ? ' ⚡' : ''}</b>
        <span>${esc(details)}</span>
        ${problem ? `<span class="danger-text">${esc(problem)}</span>` : ''}
      </div>
    </div>`;
}

function formatBytes(bytes) {
  if (bytes >= 2 ** 30) return `${(bytes / 2 ** 30).toFixed(1).replace('.', ',')} ГБ`;
  return `${Math.round(bytes / 2 ** 20)} МБ`;
}

function signalLabel(signal) {
  if (!signal) return '';
  const words = ['нет сигнала', 'слабый', 'так себе', 'хороший', 'отличный'];
  const level = words[signal.level] ?? '';
  return [level ? `сигнал ${level}` : '', signal.dbm ? `${signal.dbm} дБм`.replace('-', '−') : ''].filter(Boolean).join(', ');
}

const INTERNET = { full: 'есть', whitelist: 'только белый список', none: 'нет' };

function renderNetwork(network, traffic, link) {
  if (!network) return '';
  const row = (label, value, bad = false) => `<p class="net-row"><span>${esc(label)}</span><b class="${bad ? 'danger-text' : ''}">${esc(value)}</b></p>`;
  const tgText = link?.telegram
    ? (link.via === 'proxy' ? 'доступен (через ПК)' : 'доступен')
    : `нет с ${dateLabel(link?.telegram_down_since)}`;
  const telegram = link?.checked_at
    ? row('Telegram', tgText, !link.telegram)
      + row('Интернет', INTERNET[link.internet] ?? link.internet, link.internet !== 'full')
    : '';
  const cellular = network.sim_ready
    ? [network.type || 'нет сети', network.operator, signalLabel(network.signal)].filter(Boolean).join(' · ')
    : 'SIM-карта не видна';
  const mobile = traffic?.mobile;
  const usage = mobile === undefined
    ? ''
    : row('Трафик сегодня', `${formatBytes(mobile)}${traffic.usb ? `, компьютер ${formatBytes(traffic.usb)}` : ''}`);
  return `
    ${telegram}
    ${row('Мобильная сеть', cellular, !network.sim_ready || !network.type)}
    ${row('VPN для Telegram', network.vpn ? 'работает' : 'выключен', !network.vpn)}
    ${row('Раздача по USB', network.usb_tethering ? 'включена' : 'выключена', !network.usb_tethering)}
    ${usage}`;
}

function renderPhone() {
  const { phone, outbox } = state.panel;
  const metric = (value, label) => `<div><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
  const known = (value, suffix, label) => (value === null || value === undefined ? '' : metric(`${value}${suffix}`, label));
  const sampled = phone.sampled_at ? `<small>${esc(dateLabel(phone.sampled_at))}</small>` : '';
  return `
    <section class="card">
      <h3>Телефон-сервер ${sampled}</h3>
      ${renderBattery(phone.battery)}
      ${renderNetwork(phone.network, phone.traffic_today, phone.link)}
      <div class="metrics phone-metrics">
        ${known(phone.temp_c, '°', 'процессор')}
        ${known(phone.ram_free_mb, ' МБ', 'свободно памяти')}
        ${known(phone.disk_free_gb, ' ГБ', 'на диске')}
        ${metric(uptimeLabel(phone.bot_uptime_min), 'бот работает')}
        ${metric(outbox, 'в очереди')}
      </div>
    </section>`;
}

function renderActivity() {
  const { activity } = state.panel;
  const peak = Math.max(1, ...activity.map((item) => item.count));
  const total = activity.reduce((sum, item) => sum + item.count, 0);
  const bars = activity.map((item) => {
    const height = Math.max(4, Math.round((item.count / peak) * 100));
    return `<i style="height:${height}%" title="${esc(item.day)}: ${item.count}"></i>`;
  }).join('');
  return `<section class="card"><h3>Активность за 2 недели <small>${total}</small></h3><div class="bars">${bars}</div></section>`;
}

function renderTopCancelled() {
  const { changes } = state.panel;
  const top = changes.top_cancelled;
  if (!top) return '';
  return `
    <section class="card">
      <h3>Чаще всего отменяют</h3>
      <p class="fame">${esc(top.subject)}</p>
      <p class="muted">${top.count} ${plural(top.count, 'раз', 'раза', 'раз')} · всего отмен: ${changes.cancelled}, дистанционно: ${changes.remote}</p>
    </section>`;
}

function renderGradesCard() {
  const { grades, users, grade_students: students } = state.panel;
  const linked = users.filter((user) => user.grades_name).length;
  // До обновления бота в снимке была одна таблица без списка
  const sheets = (Array.isArray(grades) ? grades : [{ title: 'ОАиП', ...grades }]).map((sheet) => {
    const status = sheet.error
      ? `<span class="danger-text">${esc(sheet.error)}</span>`
      : `проверена ${esc(dateLabel(sheet.checked_at))}${sheet.next_check ? `, следующая ${esc(dateLabel(sheet.next_check))}` : ''}`;
    return `<p class="muted"><b>${esc(sheet.title)}</b>: ${status}</p>`;
  }).join('');
  return `
    <section class="card">
      <h3>Оценки <small>связано ${linked} из ${students.length}</small></h3>
      ${sheets}
      <p class="muted">Каждая таблица проверяется во время пар своего преподавателя, два часа после них и в 21:00. Свяжи человека со строкой в его подписи во вкладке «Люди»: одна связь работает для всех таблиц, у человека появится вкладка «Оценки» и уведомления о новых оценках.</p>
      ${renderHiddenStudents()}
    </section>`;
}

function renderHiddenStudents() {
  const hidden = (state.panel.grade_hidden ?? [])
    .map((name) => `<button class="mini" data-action="grades-unhide" data-student="${esc(name)}">↩ ${esc(name)}</button>`)
    .join('');
  const options = state.panel.grade_students.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
  return `
    <span class="field-label">Скрыть строку из списка (например, кто ушёл из группы)</span>
    <div class="hide-row">
      <select class="input" id="hide-student"><option value="">— выбери —</option>${options}</select>
      <button class="mini" data-action="grades-hide">Скрыть</button>
    </div>
    ${state.panel.grade_students.length > 1 ? '<div class="person-actions"><button class="mini" data-action="grades-hide-multi">Выбрать несколько…</button></div>' : ''}
    ${hidden ? `<div class="person-actions">${hidden}</div>` : ''}`;
}

function renderSafety() {
  const { backup_at: backup, watchdog_error: watchdog } = state.panel;
  return `
    <section class="card">
      <h3>Надёжность</h3>
      <p class="muted">Резервная копия базы: ${backup ? esc(dateLabel(backup)) : 'ещё не делалась'}</p>
      ${watchdog ? `<p class="danger-text">Сторож не выложен: ${esc(watchdog)}</p>` : '<p class="muted">Сторож телефона выложен на GitHub</p>'}
      <div class="person-actions"><button class="mini" data-action="panel-rotate">🔑 Сменить ключ панели</button></div>
    </section>`;
}

function renderEvents() {
  const events = state.panel.events.slice(0, EVENTS_SHOWN);
  if (!events.length) return '';
  const rows = events.map((event) => `
    <li><time>${esc(event.at.slice(8, 10))}.${esc(event.at.slice(5, 7))} ${esc(timeOf(event.at))}</time><span>${esc(event.text)}</span></li>`).join('');
  return `<section class="card"><h3>Что происходило</h3><ul class="feed">${rows}</ul></section>`;
}

function renderHeading(title) {
  return `
    <header class="head">
      <h1>${esc(title)}</h1>
      <div class="head-meta"><span>снимок: ${esc(dateLabel(state.panel.generated_at))}</span></div>
    </header>`;
}

function hasSystemAlert() {
  const { phone, portal, watchdog_error: watchdog } = state.panel;
  const lowBat = phone.battery && !phone.battery.charging && phone.battery.percent < 25;
  const linkDown = phone.link?.checked_at && (!phone.link.telegram || phone.link.internet !== 'full');
  const vpnOff = phone.network && !phone.network.vpn;
  return Boolean(portal.failures || portal.format_error || watchdog || lowBat || linkDown || vpnOff);
}

function renderPulse() {
  const alertFirst = hasSystemAlert()
    ? `${renderPhone()}${renderSafety()}${renderDanger()}${renderChecks()}${renderGradesCard()}`
    : `${renderDanger()}${renderChecks()}${renderGradesCard()}${renderSafety()}${renderPhone()}`;
  return `${renderHeading('Пульт')}${renderStatusCard()}${renderTiles()}
    <button class="primary" data-action="check">🔄 Проверить портал сейчас</button>
    ${alertFirst}${renderActivity()}${renderTopCancelled()}${renderEvents()}`;
}

function renderPerson(user) {
  const isCreator = user.id === state.panel.admin_id;
  const details = [
    user.label ? user.name : null,
    user.username ? `@${user.username}` : 'без ника',
    user.subgroup ? `п/г ${user.subgroup}` : null,
    user.seen_at ? `заходил ${dateLabel(user.seen_at)}` : null,
    `${user.actions} ${plural(user.actions, 'действие', 'действия', 'действий')}`,
    user.grades_name ? `📊 ${user.grades_name}` : null,
    user.remind ? '⏰ напоминания' : null,
    user.active ? null : 'заблокировал бота',
  ].filter(Boolean).join(' · ');
  const decide = (decision, label, tone = '') => `<button class="mini ${tone}" data-action="decide" data-id="${user.id}" data-decision="${decision}" data-name="${esc(user.name)}">${label}</button>`;
  const setup = `<button class="mini" data-action="approve-setup" data-id="${user.id}">⚙️ Принять и настроить</button>`;
  const buttons = {
    pending: decide('approve', '✅ Принять', 'mini-accent') + setup + decide('reject', 'Отклонить') + decide('block', '🚫'),
    approved: decide('revoke', 'Закрыть доступ') + decide('block', '🚫'),
    new: decide('approve', 'Открыть доступ') + decide('block', '🚫'),
    rejected: decide('approve', 'Открыть доступ'),
    blocked: decide('approve', 'Разблокировать'),
  }[user.status];
  const labelButton = `<button class="mini" data-action="label-edit" data-id="${user.id}">🏷 ${user.label ? 'Подпись' : 'Подписать'}</button>`;
  return `
    <article class="person">
      <h3>${esc(user.label || user.name)}${isCreator ? ' <span class="tag tag-info">это ты</span>' : ''}</h3>
      <p>${esc(details)}</p>
      <div class="person-actions">${isCreator ? '' : buttons}${labelButton}</div>
    </article>`;
}

function matchesPerson(user, query) {
  if (!query) return true;
  const hay = [user.name, user.label, user.username, user.grades_name].filter(Boolean).join(' ').toLowerCase().replaceAll('ё', 'е');
  return query.split(/\s+/).every((part) => hay.includes(part));
}

function renderPeopleList() {
  const query = state.peopleQuery.trim().toLowerCase().replaceAll('ё', 'е');
  const sections = Object.keys(STATUS_TITLES).map((status) => {
    const users = usersWith(status).filter((user) => matchesPerson(user, query));
    if (!users.length) return '';
    const open = query ? true : Boolean(state.peopleOpen[status]);
    return `
      <button class="accordion-head" data-action="toggle-people-section" data-status="${status}" aria-expanded="${open}">
        <span>${STATUS_TITLES[status]} · ${users.length}</span>
        <span>${open ? '▴' : '▾'}</span>
      </button>
      ${open ? users.map(renderPerson).join('') : ''}`;
  }).join('');
  return sections || '<div class="empty"><strong>Никого не найдено</strong>Попробуй изменить запрос</div>';
}

function renderPeople() {
  return `${renderHeading('Люди')}
    <input class="input search-input" id="people-search" type="search" value="${esc(state.peopleQuery)}" placeholder="Поиск по имени, нику, подписи…">
    <div id="people-list">${renderPeopleList()}</div>`;
}

function renderHomework() {
  const items = state.panel.homework;
  const today = mskNow().date;
  const rows = items.map((item) => `
    <article class="hw-item admin-hw">
      <button class="hw-main" data-action="hw-open" data-id="${item.id}">
        <strong>${esc(item.subject)} · ${esc(relativeDay(item.due) ?? shortDate(item.due))}${item.subgroup ? ` · п/г ${item.subgroup}` : ''}${item.due < today ? ' · <span class="tag tag-danger">просрочено</span>' : ''}</strong>
        <span>${esc(item.text)}</span>
      </button>
      <button class="hw-remove" data-action="hw-delete" data-id="${item.id}" aria-label="Удалить">×</button>
    </article>`).join('');
  const empty = items.length ? '' : '<div class="empty"><strong>Общих заданий нет</strong>Что добавишь здесь, увидят все в приложении.</div>';
  return `${renderHeading('Общее ДЗ')}${empty}${rows}
    <button class="fab" data-action="hw-new" aria-label="Добавить задание">+</button>`;
}

function renderSessionCard() {
  const session = state.panel.session ?? { start: '', events: [] };
  const rows = (session.events ?? []).map((item) => `
    <article class="hw-item admin-hw">
      <div class="hw-main">
        <strong>${esc(shortDate(item.date))}${item.time ? ` · ${esc(item.time)}` : ''} · ${esc(item.kind || 'Сессия')}</strong>
        <span>${esc(item.subject)}${item.room ? ` · ${esc(roomLabel(item.room))}` : ''}</span>
      </div>
      ${item.manual ? `<button class="hw-remove" data-action="session-delete" data-id="${item.id}" aria-label="Удалить">×</button>` : '<span class="tag tag-muted">в конфиге</span>'}
    </article>`).join('');
  return `
    <section class="card">
      <h3>🎓 Сессия</h3>
      <p class="muted">Покажет в шапке счётчик дней до первой сессии, а экзамены и зачёты — прямо в расписании дня.</p>
      <label class="field-label" for="session-start-input">Дата первой сессии</label>
      <div class="session-start-row">
        <input class="input" id="session-start-input" type="date" value="${esc(session.start ?? '')}">
        <button class="mini mini-accent" data-action="session-start">Сохранить</button>
        ${session.start ? '<button class="mini" data-action="session-clear">Сброс</button>' : ''}
      </div>
      ${rows}
      <button class="primary primary-soft" data-action="session-new">🎓 + Экзамен или зачёт</button>
    </section>`;
}

function renderAir() {
  const rows = state.panel.manual.map((item) => {
    const slot = item.kind === 'moved' && item.to_pair ? `${item.pair} → ${item.to_pair} пара` : `${item.pair} пара`;
    return `
      <article class="hw-item admin-hw">
        <div class="hw-main">
          <strong>${esc(relativeDay(item.date) ?? shortDate(item.date))} · ${slot} · ${esc(KINDS[item.kind] ?? item.kind)}</strong>
          <span>${esc([item.text, item.room].filter(Boolean).join(', ') || (item.kind === 'moved' ? 'перенос на свободную пару' : 'без пояснения'))}</span>
        </div>
        <button class="hw-remove" data-action="manual-delete" data-id="${item.id}" aria-label="Отменить">×</button>
      </article>`;
  }).join('');
  return `${renderHeading('Эфир')}
    <section class="card">
      <h3>Объявление всем</h3>
      <textarea class="input" id="broadcast-text" maxlength="1500" placeholder="Например: завтра сбор у 409 в 8:20">${esc(state.broadcastText)}</textarea>
      <div class="sheet-actions">
        <button class="primary" data-action="broadcast">📣 Отправить всем</button>
        <button class="secondary-btn" data-action="broadcast-preview">👁 Тест себе</button>
      </div>
    </section>
    ${renderPolls()}
    ${renderHolidays()}
    ${renderShortDays()}
    ${renderSessionCard()}
    <section class="card">
      <h3>Ручные замены</h3>
      <p class="muted">Узнал раньше портала? Перенеси, отмени или замени пару: все получат уведомление, а в расписании сразу обновится.</p>
      ${rows}
      <button class="primary primary-soft" data-action="manual-new">⚡ Добавить замену</button>
    </section>`;
}

function renderPollResult(poll) {
  const total = poll.options.reduce((sum, option) => sum + option.count, 0);
  const rows = poll.options.map((option) => {
    const share = total ? Math.round((option.count / total) * 100) : 0;
    const voters = option.voters.length ? `<small>${esc(option.voters.join(', '))}</small>` : '';
    return `
      <div class="poll-option">
        <div class="poll-line"><span>${esc(option.text)}</span><b>${option.count}</b></div>
        <div class="poll-bar"><i style="width:${share}%"></i></div>
        ${voters}
      </div>`;
  }).join('');
  const close = poll.closed
    ? '<span class="tag tag-safe">закрыт</span>'
    : `<button class="mini" data-action="poll-close" data-id="${poll.id}">Закрыть</button>`;
  return `
    <article class="poll">
      <div class="poll-head"><strong>${esc(poll.question)}</strong>${close}</div>
      <p class="muted">${total} ${plural(total, 'голос', 'голоса', 'голосов')} · ${esc(dateLabel(poll.created_at))}</p>
      ${rows}
    </article>`;
}

function renderPolls() {
  const polls = state.panel.polls.map(renderPollResult).join('');
  return `
    <section class="card">
      <h3>Опросы</h3>
      ${polls || '<p class="muted">Вопрос с вариантами-кнопками: у каждого один голос, итоги видишь здесь.</p>'}
      <button class="primary primary-soft" data-action="poll-new">📊 Новый опрос</button>
    </section>`;
}

function renderHolidays() {
  const rows = (state.panel.holidays ?? []).map((item) => `
    <article class="hw-item admin-hw">
      <div class="hw-main">
        <strong>${esc(relativeDay(item.date) ?? shortDate(item.date))}</strong>
        <span>🎉 ${esc(item.title)}</span>
      </div>
      <button class="hw-remove" data-action="holiday-del" data-date="${esc(item.date)}" aria-label="Отменить выходной">×</button>
    </article>`).join('');
  return `
    <section class="card">
      <h3>Выходные и отмена дней</h3>
      <p class="muted">Сделай любой день праздником или отменой всех пар: у группы пропадут пары и лишние напоминания.</p>
      ${rows}
      <button class="primary primary-soft" data-action="holiday-new">🎉 Сделать выходной / отменить день</button>
    </section>`;
}

function renderShortDays() {
  const rows = state.panel.short_days.map((iso) => `
    <article class="hw-item admin-hw">
      <div class="hw-main"><strong>${esc(relativeDay(iso) ?? shortDate(iso))}</strong><span>Пары по 45 минут</span></div>
      <button class="hw-remove" data-action="short-off" data-date="${iso}" aria-label="Вернуть обычный день">×</button>
    </article>`).join('');
  return `
    <section class="card">
      <h3>Сокращённые дни</h3>
      <p class="muted">Дни перед праздниками бот сокращает сам. Здесь можно сократить любой другой день.</p>
      ${rows}
      <button class="primary primary-soft" data-action="short-new">✂️ Сократить день</button>
    </section>`;
}

function renderBadges() {
  const count = usersWith('pending').length;
  const badge = document.getElementById('badge-people');
  badge.hidden = !count;
  badge.textContent = count;
}

function renderLocked(text) {
  document.getElementById('view').innerHTML = `<div class="locked"><b>🔒</b><h1>Панель закрыта</h1><p>${esc(text)}</p></div>`;
}

function render() {
  if (state.failure) {
    renderLocked(state.failure);
    return;
  }
  if (!state.panel) {
    document.getElementById('view').innerHTML = '<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>';
    return;
  }
  document.getElementById('tabbar').hidden = false;
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('is-active', tab.dataset.tab === state.tab);
  });
  const screens = { pulse: renderPulse, people: renderPeople, homework: renderHomework, air: renderAir };
  document.getElementById('view').innerHTML = screens[state.tab]();
  renderBadges();
}

function studyDays() {
  const today = mskNow().date;
  return (state.schedule?.days ?? []).filter((day) => day.date >= today && day.entries.length).slice(0, DATE_CHOICES);
}

function lessonDates(subject, subgroup = null) {
  const today = mskNow().date;
  const fits = (entry) => entry.subject === subject && entry.status !== 'cancelled'
    && (!subgroup || !entry.subgroup || entry.subgroup === subgroup);
  return (state.schedule?.days ?? [])
    .filter((day) => day.date > today && day.entries.some(fits))
    .slice(0, 3)
    .map((day) => day.date);
}

// Подгруппы предмета берём из расписания: если пары идут по подгруппам, ДЗ тоже можно дать отдельно
function subjectSubgroups(subject) {
  const found = new Set();
  for (const day of state.schedule?.days ?? []) {
    for (const entry of day.entries) {
      if (entry.subject === subject && entry.subgroup) found.add(entry.subgroup);
    }
  }
  return [...found].sort();
}

function choice(active, action, attributes, label) {
  return `<button class="choice ${active ? 'is-active' : ''}" data-action="${action}" ${attributes}>${esc(label)}</button>`;
}

function renderHomeworkSheet(draft) {
  const subjects = (state.schedule?.subjects ?? [])
    .map((subject) => choice(subject === draft.subject, 'draft-subject', `data-subject="${esc(subject)}"`, subject))
    .join('');
  const dueChoices = (draft.subject ? lessonDates(draft.subject, draft.subgroup) : [])
    .map((iso, index) => choice(iso === draft.due, 'draft-due', `data-date="${iso}"`, `${index ? '' : 'След. пара · '}${shortDate(iso)}`))
    .join('');
  const groups = draft.subject ? subjectSubgroups(draft.subject) : [];
  if (draft.subgroup && !groups.includes(draft.subgroup)) groups.push(draft.subgroup);
  const groupChoices = groups.length
    ? `<span class="field-label">Для кого</span><div class="choices">
        ${choice(!draft.subgroup, 'draft-subgroup', 'data-subgroup="0"', 'Для всех')}
        ${groups.map((group) => choice(draft.subgroup === group, 'draft-subgroup', `data-subgroup="${group}"`, `${group} подгруппа`)).join('')}
      </div>`
    : '';
  return `
    <h2>${draft.id ? 'Изменить задание' : 'Общее задание'}</h2>
    <span class="field-label">Предмет</span>
    <div class="choices choices-scroll">${subjects}</div>
    ${groupChoices}
    <label class="field-label" for="draft-text">Что задали</label>
    <textarea class="input" id="draft-text" maxlength="1500" placeholder="Увидят все в приложении">${esc(draft.text)}</textarea>
    <span class="field-label">Срок</span>
    ${dueChoices ? `<div class="choices" style="margin-bottom:8px">${dueChoices}</div>` : ''}
    <input class="input" id="draft-due" type="date" value="${esc(draft.due)}" aria-label="Срок сдачи">
    <label class="switch"><input type="checkbox" id="draft-notify" ${draft.notify ? 'checked' : ''}><span>${draft.id ? 'Сообщить об изменении в личку' : 'Написать в личку'}</span></label>
    <button class="primary" data-action="hw-save">${draft.id ? 'Сохранить' : 'Добавить'}</button>`;
}

function suggestStudent(label) {
  const words = label.toLowerCase().replaceAll('ё', 'е').split(/\s+/).filter((word) => word.length > 2);
  if (!words.length) return '';
  return state.panel.grade_students.find((name) => {
    const target = name.toLowerCase().replaceAll('ё', 'е');
    return words.every((word) => target.includes(word));
  }) ?? '';
}

function renderLabelSheet(draft) {
  const students = state.panel.grade_students;
  const options = students
    .map((name) => `<option value="${esc(name)}" ${name === draft.student ? 'selected' : ''}>${esc(name)}</option>`)
    .join('');
  const grades = students.length
    ? `<label class="field-label" for="draft-student">Строка в таблице оценок</label>
       <select class="input" id="draft-student"><option value="">— не связан —</option>${options}</select>`
    : '<p class="muted">Таблица оценок ещё не загружена.</p>';
  return `
    <h2>Подпись</h2>
    <p class="muted">${esc(draft.name)}. Подпись видишь только ты: в панели и в итогах решений по заявкам.</p>
    <label class="field-label" for="draft-label">Например, имя и фамилия или «староста»</label>
    <input class="input" id="draft-label" maxlength="60" value="${esc(draft.label)}">
    ${grades}
    <button class="primary" data-action="label-save">Сохранить</button>`;
}

function renderPollSheet(draft) {
  const options = draft.options
    .map((option, index) => `<input class="input poll-input" data-option="${index}" maxlength="60" placeholder="Вариант ${index + 1}" value="${esc(option)}">`)
    .join('');
  const more = draft.options.length < 6 ? '<button class="choice" data-action="poll-more">+ вариант</button>' : '';
  return `
    <h2>Новый опрос</h2>
    <label class="field-label" for="draft-question">Вопрос</label>
    <input class="input" id="draft-question" maxlength="200" value="${esc(draft.question)}" placeholder="Например: когда собираемся?">
    <span class="field-label">Варианты</span>
    <div class="poll-inputs">${options}</div>
    ${more}
    <button class="primary" data-action="poll-save">Отправить всем</button>`;
}

function renderShortSheet(draft) {
  const today = mskNow().date;
  const days = (state.schedule?.days ?? [])
    .filter((day) => day.date >= today && day.entries.length && !day.short && dateParts(day.date).weekday !== 6)
    .slice(0, 12);
  const chips = days.map((day) => choice(day.date === draft.date, 'draft-date', `data-date="${day.date}"`, shortDate(day.date))).join('');
  return `
    <h2>Сократить день</h2>
    <p class="muted">Все пары в этот день пойдут по 45 минут, как перед праздником. Каждый получит сообщение с новым временем.</p>
    <span class="field-label">День</span>
    <div class="choices choices-scroll">${chips}</div>
    <button class="primary" data-action="short-save">Сократить и уведомить всех</button>`;
}

function renderApproveSetupSheet(draft) {
  const students = state.panel.grade_students;
  const options = students
    .map((name) => `<option value="${esc(name)}" ${name === draft.student ? 'selected' : ''}>${esc(name)}</option>`)
    .join('');
  const grades = students.length
    ? `<label class="field-label" for="draft-student">Строка в таблице оценок</label>
       <select class="input" id="draft-student"><option value="">— не связывать —</option>${options}</select>`
    : '';
  return `
    <h2>Принять и настроить</h2>
    <p class="muted">${esc(draft.name)}. Одним нажатием откроет доступ, подпишет и свяжет с оценками.</p>
    <label class="field-label" for="draft-label">Подпись</label>
    <input class="input" id="draft-label" maxlength="60" value="${esc(draft.label)}" placeholder="Имя и фамилия">
    ${grades}
    <span class="field-label">Подгруппа</span>
    <div class="choices">
      ${choice(!draft.subgroup, 'draft-subgroup', 'data-subgroup="0"', 'Обе')}
      ${choice(draft.subgroup === 1, 'draft-subgroup', 'data-subgroup="1"', '1 подгруппа')}
      ${choice(draft.subgroup === 2, 'draft-subgroup', 'data-subgroup="2"', '2 подгруппа')}
    </div>
    <button class="primary" data-action="approve-setup-save">✅ Принять и сохранить</button>`;
}

function renderHideMultiSheet() {
  const items = state.panel.grade_students
    .map((name) => `<label class="multi-row"><input type="checkbox" class="hide-multi-box" value="${esc(name)}"><span>${esc(name)}</span></label>`)
    .join('');
  return `
    <h2>Скрыть несколько строк</h2>
    <p class="muted">Отметь тех, кого не показывать в списке для связи с оценками.</p>
    <div class="multi-list">${items}</div>
    <button class="primary" data-action="grades-hide-multi-save">🙈 Скрыть выбранных</button>`;
}

function renderSessionSheet(draft) {
  const list = [...new Set([
    ...(state.panel.session?.attestations ?? []).map((item) => item.subject),
    ...(state.schedule?.subjects ?? []),
  ])];
  const subjects = list
    .map((subject) => choice(subject === draft.subject, 'draft-session-subject', `data-subject="${esc(subject)}"`, subject))
    .join('');
  const kinds = SESSION_KINDS
    .map((kind) => choice(kind === draft.kind, 'draft-session-kind', `data-kind="${esc(kind)}"`, kind))
    .join('');
  return `
    <h2>Событие сессии</h2>
    <span class="field-label">Вид</span>
    <div class="choices">${kinds}</div>
    ${subjects ? `<span class="field-label">Быстрый выбор предмета</span><div class="choices choices-scroll">${subjects}</div>` : ''}
    <label class="field-label" for="draft-text">Предмет</label>
    <input class="input" id="draft-text" maxlength="200" value="${esc(draft.subject)}" placeholder="Например: Математический анализ">
    <label class="field-label" for="draft-due">Дата</label>
    <input class="input" id="draft-due" type="date" value="${esc(draft.date)}">
    <label class="field-label" for="draft-time">Время (ЧЧ:ММ)</label>
    <input class="input" id="draft-time" type="time" value="${esc(draft.time)}">
    <label class="field-label" for="draft-room">Аудитория</label>
    <input class="input" id="draft-room" maxlength="60" value="${esc(draft.room)}" placeholder="Например: 4202">
    <button class="primary" data-action="session-save">🎓 Добавить</button>`;
}

function renderHolidaySheet(draft) {
  const days = studyDays();
  const dateChoices = days
    .map((day) => choice(day.date === draft.due, 'draft-date', `data-date="${day.date}"`, shortDate(day.date)))
    .join('');
  const presets = HOLIDAY_PRESETS
    .map((title) => choice(title === draft.text, 'draft-holiday-title', `data-title="${esc(title)}"`, title))
    .join('');
  return `
    <h2>Выходной или отмена дня</h2>
    <p class="muted">На этот день не будет ни одной пары, а расписание и напоминания сразу обновятся.</p>
    <span class="field-label">Быстрый выбор дня</span>
    <div class="choices choices-scroll">${dateChoices}</div>
    <label class="field-label" for="draft-due">Или любая дата</label>
    <input class="input" id="draft-due" type="date" value="${esc(draft.due)}">
    <span class="field-label">Повод / название</span>
    <div class="choices" style="margin-bottom:8px">${presets}</div>
    <input class="input" id="draft-text" maxlength="80" value="${esc(draft.text)}" placeholder="Например: Ярославов день">
    <label class="switch"><input type="checkbox" id="draft-notify" ${draft.notify ? 'checked' : ''}><span>Сообщить всем в личку</span></label>
    <button class="primary" data-action="holiday-save">🎉 Сделать выходным</button>`;
}

function renderManualSheet(draft) {
  const days = studyDays();
  const dateChoices = days
    .map((day) => choice(day.date === draft.date, 'draft-date', `data-date="${day.date}"`, shortDate(day.date)))
    .join('');
  const day = days.find((item) => item.date === draft.date);
  const byPair = new Map((day?.entries ?? []).filter((entry) => entry.pair).map((entry) => [entry.pair, entry]));
  const pairChoices = PAIR_NUMBERS
    .map((pair) => {
      const entry = byPair.get(pair);
      const label = entry ? `${pair} · ${entry.subject}` : `${pair} · (окно)`;
      return choice(pair === draft.pair, 'draft-pair', `data-pair="${pair}"`, label);
    })
    .join('');
  const selectedEntry = draft.pair ? byPair.get(draft.pair) : null;
  const availableKinds = !draft.pair || selectedEntry
    ? ['cancelled', 'moved', 'remote', 'replaced', 'room']
    : ['added'];
  const effectiveKind = availableKinds.includes(draft.kind) ? draft.kind : availableKinds[0];
  draft.kind = effectiveKind;
  const kinds = availableKinds
    .map((kind) => choice(kind === effectiveKind, 'draft-kind', `data-kind="${kind}"`, KINDS[kind]))
    .join('');
  const freePairs = PAIR_NUMBERS.filter((pair) => {
    if (pair === draft.pair) return false;
    const other = byPair.get(pair);
    return !other || other.status === 'cancelled';
  });
  if (effectiveKind === 'moved' && (!draft.to_pair || !freePairs.includes(draft.to_pair))) {
    draft.to_pair = freePairs[0] ?? null;
  }
  const toPairChoices = effectiveKind === 'moved'
    ? (freePairs.length
      ? freePairs.map((pair) => choice(pair === draft.to_pair, 'draft-to-pair', `data-pair="${pair}"`, `${pair} пара`)).join('')
      : '<p class="muted">На этот день нет свободных пар для переноса</p>')
    : '';
  const textLabel = {
    cancelled: 'Причина (необязательно)',
    moved: 'Пояснение (необязательно)',
    replaced: 'Какая пара вместо',
    added: 'Какая пара (название, препод)',
    remote: 'Пояснение (необязательно)',
  }[effectiveKind];
  const needsRoom = ['replaced', 'room', 'added', 'moved'].includes(effectiveKind);
  const roomLabelText = effectiveKind === 'moved' ? 'Аудитория (если изменилась)' : 'Аудитория';
  return `
    <h2>Ручная замена</h2>
    <span class="field-label">День</span>
    <div class="choices choices-scroll">${dateChoices}</div>
    <span class="field-label">Пара</span>
    <div class="choices choices-column pair-grid">${pairChoices}</div>
    <span class="field-label">Что случилось</span>
    <div class="choices">${kinds}</div>
    ${effectiveKind === 'moved' ? `<span class="field-label">На какую пару перенести</span><div class="choices">${toPairChoices}</div>` : ''}
    ${textLabel ? `<label class="field-label" for="draft-text">${textLabel}</label><input class="input" id="draft-text" maxlength="200" value="${esc(draft.text)}">` : ''}
    ${needsRoom ? `<label class="field-label" for="draft-room">${roomLabelText}</label><input class="input" id="draft-room" maxlength="60" value="${esc(draft.room)}">` : ''}
    <button class="primary" data-action="manual-save">Добавить и уведомить всех</button>`;
}

function renderSheet() {
  const renderers = {
    homework: renderHomeworkSheet,
    manual: renderManualSheet,
    label: renderLabelSheet,
    approve: renderApproveSetupSheet,
    hideMulti: renderHideMultiSheet,
    session: renderSessionSheet,
    holiday: renderHolidaySheet,
    poll: renderPollSheet,
    short: renderShortSheet,
  };
  const content = renderers[state.draft.type](state.draft).replace(
    /<h2>([\s\S]*?)<\/h2>/,
    '<div class="sheet-head"><h2>$1</h2><button type="button" class="sheet-close" data-action="close-sheet" aria-label="Закрыть">×</button></div>',
  );
  document.getElementById('sheet-root').innerHTML = `
    <div class="sheet-back" data-action="close-sheet"></div>
    <section class="sheet" role="dialog"><div class="sheet-grip"></div>${content}</section>`;
  document.querySelectorAll('.choices-scroll .is-active').forEach((item) => item.scrollIntoView({ inline: 'center', block: 'nearest' }));
}

function openSheet(draft) {
  state.draft = draft;
  renderSheet();
  tg?.BackButton?.show();
}

function closeSheet() {
  state.draft = null;
  document.getElementById('sheet-root').innerHTML = '';
  tg?.BackButton?.hide();
}

function keepDraft() {
  const field = (id) => document.getElementById(id);
  if (state.draft.type === 'session') {
    if (field('draft-text')) state.draft.subject = field('draft-text').value;
    if (field('draft-due')) state.draft.date = field('draft-due').value;
    if (field('draft-time')) state.draft.time = field('draft-time').value;
    if (field('draft-room')) state.draft.room = field('draft-room').value;
    return;
  }
  if (field('draft-text')) state.draft.text = field('draft-text').value;
  if (field('draft-due')) state.draft.due = field('draft-due').value;
  if (field('draft-room')) state.draft.room = field('draft-room').value;
  if (field('draft-notify')) state.draft.notify = field('draft-notify').checked;
  if (field('draft-label')) state.draft.label = field('draft-label').value;
  if (field('draft-student')) state.draft.student = field('draft-student').value;
  if (field('draft-question')) state.draft.question = field('draft-question').value;
  document.querySelectorAll('.poll-input').forEach((input) => {
    state.draft.options[Number(input.dataset.option)] = input.value;
  });
}

function updateDraft(change) {
  keepDraft();
  Object.assign(state.draft, change);
  renderSheet();
  haptic();
}

const actions = {
  tab({ tab }) {
    state.broadcastText = document.getElementById('broadcast-text')?.value ?? state.broadcastText;
    state.tab = tab;
    closeSheet();
    render();
    window.scrollTo(0, 0);
    haptic();
  },
  check() {
    send({ a: 'check' });
  },
  decide({ id, decision, name }) {
    const questions = {
      revoke: `Закрыть доступ: ${name}?`,
      block: `Заблокировать: ${name}?`,
    };
    const run = () => send({ a: 'user', id: Number(id), decision });
    if (questions[decision]) confirmThen(questions[decision], run);
    else run();
  },
  'hw-new'() {
    openSheet({ type: 'homework', id: null, subject: '', text: '', due: '', subgroup: null, notify: true });
  },
  'hw-open'({ id }) {
    const item = state.panel.homework.find((other) => other.id === Number(id));
    if (item) openSheet({ type: 'homework', ...item, subgroup: item.subgroup || null, notify: false });
  },
  'draft-subject'({ subject }) {
    const subgroup = subjectSubgroups(subject).includes(state.draft.subgroup) ? state.draft.subgroup : null;
    updateDraft({ subject, subgroup, due: lessonDates(subject, subgroup)[0] ?? '' });
  },
  'draft-subgroup'({ subgroup }) {
    const value = Number(subgroup) || null;
    if (state.draft.type === 'approve') {
      updateDraft({ subgroup: value });
      return;
    }
    updateDraft({ subgroup: value, due: lessonDates(state.draft.subject, value)[0] ?? state.draft.due });
  },
  'toggle-people-section'({ status }) {
    state.peopleOpen[status] = !state.peopleOpen[status];
    document.getElementById('people-list').innerHTML = renderPeopleList();
    haptic();
  },
  'approve-setup'({ id }) {
    const user = state.panel.users.find((other) => other.id === Number(id));
    if (!user) return;
    const student = user.grades_name || suggestStudent(user.label || user.name);
    openSheet({
      type: 'approve',
      id: user.id,
      name: user.name,
      label: user.label ?? '',
      student,
      subgroup: user.subgroup || null,
    });
  },
  'approve-setup-save'() {
    keepDraft();
    const action = {
      a: 'user',
      id: state.draft.id,
      decision: 'approve',
      label: state.draft.label.trim(),
      subgroup: state.draft.subgroup || 0,
    };
    if (state.panel.grade_students.length) action.student = state.draft.student;
    send(action);
  },
  'label-edit'({ id }) {
    const user = state.panel.users.find((other) => other.id === Number(id));
    if (!user) return;
    const student = user.grades_name || suggestStudent(user.label || user.name);
    openSheet({ type: 'label', id: user.id, name: user.name, label: user.label ?? '', student });
  },
  'label-save'() {
    keepDraft();
    const action = { a: 'user_label', id: state.draft.id, label: state.draft.label.trim() };
    if (state.panel.grade_students.length) action.student = state.draft.student;
    send(action);
  },
  'grades-hide'() {
    const student = document.getElementById('hide-student').value;
    if (!student) {
      toast('Выбери строку');
      return;
    }
    confirmThen(`Скрыть «${student}» из списка?`, () => send({ a: 'grades_hide', student, hidden: true }));
  },
  'grades-unhide'({ student }) {
    send({ a: 'grades_hide', student, hidden: false });
  },
  'grades-hide-multi'() {
    openSheet({ type: 'hideMulti' });
  },
  'grades-hide-multi-save'() {
    const students = [...document.querySelectorAll('.hide-multi-box:checked')].map((el) => el.value);
    if (!students.length) {
      toast('Отметь хотя бы одного');
      return;
    }
    confirmThen(`Скрыть выбранные строки (${students.length})?`, () => send({ a: 'grades_hide', students, hidden: true }));
  },
  'session-start'() {
    const start = document.getElementById('session-start-input')?.value || '';
    if (!start) {
      toast('Выбери дату начала сессии');
      return;
    }
    send({ a: 'session_start', start });
  },
  'session-clear'() {
    confirmThen('Сбросить дату начала сессии?', () => send({ a: 'session_start', start: '' }));
  },
  'session-new'() {
    openSheet({ type: 'session', date: state.panel.session?.start || mskNow().date, time: '10:00', kind: 'Экзамен', subject: '', room: '' });
  },
  'draft-session-kind'({ kind }) {
    updateDraft({ kind });
  },
  'draft-session-subject'({ subject }) {
    updateDraft({ subject });
  },
  'session-save'() {
    keepDraft();
    const { date, time, kind, subject, room } = state.draft;
    if (!date || !subject.trim()) {
      toast('Укажи предмет и дату');
      return;
    }
    send({ a: 'session_add', date, time: time.trim(), kind, subject: subject.trim(), room: room.trim() });
  },
  'session-delete'({ id }) {
    confirmThen('Удалить событие из расписания сессии?', () => send({ a: 'session_del', id: Number(id) }));
  },
  'panel-rotate'() {
    confirmThen('Сменить ключ панели? Старая кнопка 🛠 Админка перестанет работать.', () => send({ a: 'panel_rotate' }));
  },
  'poll-new'() {
    openSheet({ type: 'poll', question: '', options: ['', ''] });
  },
  'poll-more'() {
    keepDraft();
    state.draft.options.push('');
    renderSheet();
  },
  'poll-save'() {
    keepDraft();
    const options = state.draft.options.map((option) => option.trim()).filter(Boolean);
    if (!state.draft.question.trim() || options.length < 2) {
      toast('Нужен вопрос и хотя бы два варианта');
      return;
    }
    send({ a: 'poll_new', question: state.draft.question.trim(), options });
  },
  'poll-close'({ id }) {
    confirmThen('Закрыть опрос? Голосовать больше будет нельзя.', () => send({ a: 'poll_close', id: Number(id) }));
  },
  'short-new'() {
    openSheet({ type: 'short', date: '' });
  },
  'short-save'() {
    if (!state.draft.date) {
      toast('Выбери день');
      return;
    }
    send({ a: 'short_day', date: state.draft.date, on: true });
  },
  'short-off'({ date }) {
    confirmThen('Вернуть обычное расписание на этот день?', () => send({ a: 'short_day', date, on: false }));
  },
  'holiday-new'() {
    const first = studyDays()[0];
    openSheet({ type: 'holiday', due: first?.date ?? mskNow().date, text: 'Выходной день', notify: true });
  },
  'draft-holiday-title'({ title }) {
    updateDraft({ text: title });
  },
  'holiday-save'() {
    keepDraft();
    const { due, text, notify } = state.draft;
    if (!due) {
      toast('Выбери дату');
      return;
    }
    send({ a: 'holiday', date: due, title: text.trim() || 'Выходной', on: true, notify: Boolean(notify) });
  },
  'holiday-del'({ date }) {
    confirmThen('Отменить выходной и вернуть пары на этот день?', () => send({ a: 'holiday', date, on: false, notify: true }));
  },
  'draft-due'({ date }) {
    updateDraft({ due: date });
  },
  'hw-save'() {
    keepDraft();
    const { id, subject, text, due, notify, subgroup } = state.draft;
    if (!subject || !text.trim() || !due) {
      toast('Укажи предмет, задание и срок');
      return;
    }
    const fields = { subject, text: text.trim(), due, notify, subgroup: subgroup || 0 };
    send(id ? { a: 'hw_edit', id, ...fields } : { a: 'hw_add', ...fields });
  },
  'hw-delete'({ id }) {
    confirmThen('Удалить это задание у всех?', () => send({ a: 'hw_del', id: Number(id) }));
  },
  'manual-new'() {
    const first = studyDays()[0];
    const firstPair = first?.entries?.find((entry) => entry.pair)?.pair ?? null;
    openSheet({ type: 'manual', date: first?.date ?? '', pair: firstPair, to_pair: null, kind: 'cancelled', text: '', room: '' });
  },
  'draft-date'({ date }) {
    if (state.draft.type === 'holiday') {
      updateDraft({ due: date });
      return;
    }
    const day = studyDays().find((item) => item.date === date);
    const firstPair = day?.entries?.find((entry) => entry.pair)?.pair ?? null;
    updateDraft({ date, pair: firstPair, to_pair: null, kind: 'cancelled' });
  },
  'draft-pair'({ pair }) {
    const num = Number(pair);
    const day = studyDays().find((item) => item.date === state.draft.date);
    const occupied = (day?.entries ?? []).some((entry) => entry.pair === num);
    const nextKind = occupied ? (state.draft.kind === 'added' ? 'cancelled' : state.draft.kind) : 'added';
    updateDraft({ pair: num, to_pair: null, kind: nextKind });
  },
  'draft-to-pair'({ pair }) {
    updateDraft({ to_pair: Number(pair) });
  },
  'draft-kind'({ kind }) {
    updateDraft({ kind, to_pair: null, text: '', room: '' });
  },
  'manual-save'() {
    keepDraft();
    const { date, pair, to_pair, kind, text, room } = state.draft;
    if (!date || !pair) {
      toast('Выбери день и пару');
      return;
    }
    if (kind === 'moved' && !to_pair) {
      toast('Нет свободной пары для переноса');
      return;
    }
    send({ a: 'manual_add', date, pair, to_pair: kind === 'moved' ? to_pair : 0, kind, text: text.trim(), room: room.trim() });
  },
  'manual-delete'({ id }) {
    confirmThen('Отменить замену и уведомить всех?', () => send({ a: 'manual_del', id: Number(id) }));
  },
  broadcast() {
    const text = document.getElementById('broadcast-text').value.trim();
    if (!text) {
      toast('Напиши текст объявления');
      return;
    }
    confirmThen('Отправить объявление всем?', () => send({ a: 'broadcast', text }));
  },
  'broadcast-preview'() {
    const text = document.getElementById('broadcast-text').value.trim();
    if (!text) {
      toast('Напиши текст объявления');
      return;
    }
    send({ a: 'broadcast', text, preview: true });
  },
  'close-sheet'() {
    closeSheet();
  },
};

function bindEvents() {
  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-action]');
    if (target) actions[target.dataset.action]?.(target.dataset);
  });
  document.addEventListener('input', (event) => {
    if (event.target.id === 'people-search') {
      state.peopleQuery = event.target.value;
      const list = document.getElementById('people-list');
      if (list) list.innerHTML = renderPeopleList();
    }
  });
  bindSheetSwipe(closeSheet);
}

function connectTelegram() {
  const webApp = window.Telegram?.WebApp;
  if (tg || !webApp || webApp.platform === 'unknown') return;
  tg = webApp;
  bindTheme(tg);
  bindViewport(tg);
  tg.ready();
  tg.expand();
  if (tg.isVersionAtLeast('7.7')) tg.disableVerticalSwipes();
  tg.BackButton?.onClick(closeSheet);
}

async function loadPanel() {
  if (!/^[0-9a-f]{64}$/.test(panelKey ?? '')) {
    state.failure = 'Она открывается только кнопкой в боте.';
    render();
    return;
  }
  try {
    const [blob, schedule] = await Promise.all([fetchFresh('admin.bin'), fetchFresh('data.json')]);
    if (!blob.ok) throw new Error(`HTTP ${blob.status}`);
    state.panel = await decrypt(await blob.arrayBuffer(), panelKey);
    state.schedule = schedule.ok ? await schedule.json() : null;
  } catch {
    state.failure = 'Не удалось открыть данные. Проверь интернет или запроси кнопку заново командой /admin.';
  }
  render();
}

applyThemeFromUrl();
bindEvents();
render();
window.onTelegramReady = connectTelegram;
connectTelegram();
loadPanel();
