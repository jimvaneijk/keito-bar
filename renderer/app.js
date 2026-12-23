/* Keito Bar — renderer. Plain JS, no framework. All API calls go through window.keito (preload). */
'use strict';

const keitoBridge = window.keito;
const findElement = (selector) => document.querySelector(selector);

// ---------------------------------------------------------------- dates

const padZero = (number) => String(number).padStart(2, '0');
const toIsoDate = (date) => `${date.getFullYear()}-${padZero(date.getMonth() + 1)}-${padZero(date.getDate())}`;
const parseIsoDate = (isoDate) => {
    const [year, month, day] = isoDate.split('-').map(Number);
    return new Date(year, month - 1, day);
};
const addDays = (isoDate, days) => {
    const date = parseIsoDate(isoDate);
    date.setDate(date.getDate() + days);
    return toIsoDate(date);
};
const todayIsoDate = () => toIsoDate(new Date());
const mondayOf = (isoDate) => {
    const date = parseIsoDate(isoDate);
    const weekdayIndex = (date.getDay() + 6) % 7;
    date.setDate(date.getDate() - weekdayIndex);
    return toIsoDate(date);
};
function isoWeek(isoDate) {
    const date = parseIsoDate(isoDate);
    date.setDate(date.getDate() + 3 - ((date.getDay() + 6) % 7));
    const jan4 = new Date(date.getFullYear(), 0, 4);
    return 1 + Math.round(((date - jan4) / 864e5 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
}
const dayFormatter = new Intl.DateTimeFormat('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' });
const weekdayFormatter = new Intl.DateTimeFormat('nl-NL', { weekday: 'short' });
const monthFormatter = new Intl.DateTimeFormat('nl-NL', { month: 'short' });
const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

// ---------------------------------------------------------------- hours

function formatHours(hours) {
    if (state.prefs.timeFormat === 'decimal') return Math.max(0, hours).toFixed(2);
    const mins = Math.max(0, Math.round(hours * 60));
    return `${Math.floor(mins / 60)}:${padZero(mins % 60)}`;
}

/** "1:30", "1.5", "1,5", "90m", "1h30", "1h 30m", "45" (≤ 10 = hours, else minutes?) — keep it predictable: bare number = hours. */
function parseDuration(input) {
    const normalized = String(input || '')
        .trim()
        .toLowerCase()
        .replace(',', '.')
        .replace(/\s+/g, '');
    if (!normalized) return null;
    let match;
    if ((match = normalized.match(/^(\d+):(\d{1,2})$/))) return +match[1] + +match[2] / 60;
    if ((match = normalized.match(/^:(\d{1,2})$/))) return +match[1] / 60;
    if ((match = normalized.match(/^(\d+(?:\.\d+)?)(?:h|u|uur)(?:(\d+)m?(?:in)?)?$/)))
        return +match[1] + (match[2] ? +match[2] / 60 : 0);
    if ((match = normalized.match(/^(\d+)(?:m|min)$/))) return +match[1] / 60;
    if ((match = normalized.match(/^\d+(?:\.\d+)?$/))) return +normalized;
    return NaN;
}

// Running timers carry liveStartMs/liveBaseHours from the main process (see annotateRunning).
const liveHours = (entry) => {
    if (!entry.isRunning) return entry.hours;
    if (entry.liveStartMs) return entry.liveBaseHours + Math.max(0, Date.now() - entry.liveStartMs) / 3.6e6;
    return entry.hours + (Date.now() - state.fetchedAt) / 3.6e6;
};

// ---------------------------------------------------------------- state

const state = {
    me: null,
    prefs: { timeFormat: 'hm' },
    projects: [],
    projectsById: new Map(),
    projectsLoadedAt: 0,
    tasks: new Map(), // projectId -> tasks[]
    weekStart: mondayOf(todayIsoDate()),
    selected: todayIsoDate(),
    weeks: new Map(), // weekStart -> { entries, fetchedAt }
    entries: [],
    fetchedAt: Date.now(),
    loadingWeek: false,
    view: 'loading',
    form: null,
    lastSeenToday: todayIsoDate(),
    busy: false,
    jira: { configured: false },
    jiraCache: new Map(), // default-list key -> { at, items }
};

const JIRA_KEY_RE = /\b([A-Z][A-Z0-9_]+-\d+)\b/;
const JIRA_KEY_RE_G = /\b([A-Z][A-Z0-9_]+-\d+)\b/g;

// ---------------------------------------------------------------- helpers

function escapeHtml(value) {
    return String(value ?? '').replace(
        /[&<>"']/g,
        (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
    );
}

let toastTimer;
function toast(message, kind = 'info') {
    const element = findElement('#toast');
    element.textContent = message;
    element.className = `toast ${kind}`;
    element.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (element.hidden = true), kind === 'error' || kind === 'warn' ? 6000 : 2500);
}

async function run(promise, { quiet = false } = {}) {
    const result = await promise;
    if (!result.ok) {
        if (result.error.kind === 'auth' && state.view !== 'setup') {
            toast(result.error.message, 'error');
        } else if (!quiet) {
            toast(result.error.message, 'error');
        }
        throw Object.assign(new Error(result.error.message), { kind: result.error.kind, handled: true });
    }
    return result.data;
}

function show(view) {
    state.view = view;
    for (const name of ['main', 'settings', 'setup', 'loading']) findElement(`#view-${name}`).hidden = name !== view;
    if (view !== 'main' && state.form) closeForm();
}

// ---------------------------------------------------------------- data

async function loadProjects(force = false) {
    if (!force && state.projects.length && Date.now() - state.projectsLoadedAt < 30 * 60e3) return;
    const list = await run(keitoBridge.projects(), { quiet: state.projects.length > 0 });
    list.sort(
        (left, right) =>
            (left.clientName || '~').localeCompare(right.clientName || '~', 'nl') ||
            left.name.localeCompare(right.name, 'nl'),
    );
    state.projects = list;
    state.projectsById = new Map(list.map((project) => [project.id, project]));
    state.projectsLoadedAt = Date.now();
}

async function loadTasks(projectId) {
    if (state.tasks.has(projectId)) return state.tasks.get(projectId);
    const list = await run(keitoBridge.tasks(projectId));
    state.tasks.set(projectId, list);
    return list;
}

let latestWeekRequest = 0;
async function loadWeek({ silent = false } = {}) {
    const key = state.weekStart;
    const cached = state.weeks.get(key);
    if (cached) {
        state.entries = cached.entries;
        state.fetchedAt = cached.fetchedAt;
    } else {
        state.entries = [];
    }
    state.loadingWeek = !cached;
    render();

    const requestId = ++latestWeekRequest;
    try {
        const data = await run(keitoBridge.entries({ from: key, to: addDays(key, 6) }), { quiet: silent && !!cached });
        state.weeks.set(key, data);
        if (requestId !== latestWeekRequest || key !== state.weekStart) return; // user moved on
        state.entries = data.entries;
        state.fetchedAt = data.fetchedAt;
    } catch {
        /* toast already shown */
    } finally {
        if (requestId === latestWeekRequest) {
            state.loadingWeek = false;
            render();
        }
    }
}

function invalidateWeeks() {
    state.weeks.clear();
}

// ---------------------------------------------------------------- navigation

function selectDay(date) {
    state.selected = date;
    const weekStart = mondayOf(date);
    if (weekStart !== state.weekStart) {
        state.weekStart = weekStart;
        loadWeek({ silent: true });
    } else render();
}

// ---------------------------------------------------------------- rendering

const ICON_PLAY =
    '<svg viewBox="0 0 12 12"><path d="M3 1.8v8.4c0 .4.4.6.7.4l6.6-4.2a.5.5 0 0 0 0-.8L3.7 1.4c-.3-.2-.7 0-.7.4Z"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 12 12"><rect x="2.5" y="2.5" width="7" height="7" rx="1.2"/></svg>';
const ICON_LOCK =
    '<svg viewBox="0 0 16 16"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>';

function entriesOn(date) {
    return state.entries
        .filter((entry) => entry.spentDate === date)
        .sort((left, right) => (left.createdAt || '').localeCompare(right.createdAt || ''));
}
const sum = (list) => list.reduce((total, entry) => total + liveHours(entry), 0);

function render() {
    if (state.view !== 'main') return;
    const today = todayIsoDate();
    const week = state.weekStart;

    // Header
    const end = addDays(week, 6);
    const firstDay = parseIsoDate(week),
        lastDay = parseIsoDate(end);
    findElement('#week-title').textContent = `Week ${isoWeek(week)}`;
    findElement('#week-range').textContent =
        firstDay.getMonth() === lastDay.getMonth()
            ? `${firstDay.getDate()} – ${lastDay.getDate()} ${monthFormatter.format(lastDay)} ${lastDay.getFullYear()}`
            : `${firstDay.getDate()} ${monthFormatter.format(firstDay)} – ${lastDay.getDate()} ${monthFormatter.format(lastDay)}`;
    findElement('#btn-today').classList.toggle('is-hidden', state.selected === today);

    // Week strip
    let html = '';
    for (let index = 0; index < 7; index++) {
        const date = addDays(week, index);
        const list = entriesOn(date);
        const total = sum(list);
        const classNames = [
            'day',
            date === state.selected && 'selected',
            date === today && 'today',
            index >= 5 && 'weekend',
        ]
            .filter(Boolean)
            .join(' ');
        const hoursLabel = state.loadingWeek ? '' : total > 0 ? formatHours(total) : '–';
        html += `<button class="${classNames}" data-day="${date}" title="${capitalize(dayFormatter.format(parseIsoDate(date)))} (${index + 1})">
      ${list.some((entry) => entry.isRunning) ? '<span class="run-dot"></span>' : ''}
      <span class="day-name">${weekdayFormatter.format(parseIsoDate(date)).replace('.', '')}</span>
      <span class="day-num">${parseIsoDate(date).getDate()}</span>
      <span class="day-hours ${total > 0 ? '' : 'empty'}" ${list.some((entry) => entry.isRunning) ? 'data-live-day="' + date + '"' : ''}>${hoursLabel}</span>
    </button>`;
    }
    findElement('#week').innerHTML = html;

    // Day header
    const dayList = entriesOn(state.selected);
    findElement('#day-title').textContent =
        state.selected === today
            ? `Vandaag · ${dayFormatter.format(parseIsoDate(state.selected)).split(' ').slice(1).join(' ')}`
            : capitalize(dayFormatter.format(parseIsoDate(state.selected)));
    findElement('#day-total').textContent = state.loadingWeek ? '' : formatHours(sum(dayList));
    findElement('#week-total').textContent = state.loadingWeek ? '' : `week ${formatHours(sum(state.entries))}`;

    // Entries
    const entriesList = findElement('#entries');
    if (state.loadingWeek) {
        entriesList.innerHTML = '<div class="skeleton"></div><div class="skeleton"></div>';
    } else if (!dayList.length) {
        const isToday = state.selected === today;
        entriesList.innerHTML = `<div class="empty-state">
      <strong>${isToday ? 'Nog niets geschreven vandaag' : 'Geen uren op deze dag'}</strong>
      <span>Druk op <kbd>N</kbd> om ${isToday ? 'een timer te starten' : 'uren toe te voegen'}.</span>
    </div>`;
    } else {
        entriesList.innerHTML = dayList.map((entry) => entryHtml(entry, today)).join('');
        if (state.scrollToEntry) {
            const row = entriesList.querySelector(`[data-entry="${CSS.escape(state.scrollToEntry)}"]`);
            if (row) {
                row.scrollIntoView({ block: 'nearest' });
                row.classList.add('flash');
            }
            state.scrollToEntry = null;
        }
    }
    updateRunningBar();
    refreshRunningElsewhere();

    findElement('#new-label').textContent =
        state.selected === today
            ? 'Nieuwe registratie'
            : `Uren toevoegen op ${weekdayFormatter.format(parseIsoDate(state.selected)).replace('.', '')} ${parseIsoDate(state.selected).getDate()}`;

    // Menubar shows today's total when no timer runs
    if (mondayOf(today) === state.weekStart && !state.loadingWeek)
        keitoBridge.setTodayTotal(
            entriesOn(today)
                .filter((entry) => !entry.isRunning)
                .reduce((total, entry) => total + entry.hours, 0),
        );
}

function entryHtml(entry, today) {
    const knownProject = state.projectsById.get(entry.projectId);
    const project = entry.projectName || knownProject?.name || 'Onbekend project';
    const client = entry.clientName || knownProject?.clientName || '';
    const task =
        entry.taskName ||
        state.tasks.get(entry.projectId)?.find((candidateTask) => candidateTask.id === entry.taskId)?.name ||
        '';
    const canTimer = !entry.locked && (entry.isRunning || entry.spentDate === today);
    const timerControl = entry.locked
        ? `<span class="lock" title="${escapeHtml(entry.lockedReason)}">${ICON_LOCK}</span>`
        : canTimer
          ? `<button class="timer-btn ${entry.isRunning ? 'stop' : ''}" data-timer="${escapeHtml(entry.id)}" title="${entry.isRunning ? 'Stop timer (S)' : 'Hervat timer'}" aria-label="${entry.isRunning ? 'Stop timer' : 'Start timer'}">${entry.isRunning ? ICON_STOP : ICON_PLAY}</button>`
          : '<span class="timer-btn placeholder"></span>';
    const span = entry.startedTime && entry.endedTime ? ` · ${entry.startedTime}–${entry.endedTime}` : '';
    return `<div class="entry ${entry.isRunning ? 'running' : ''} ${entry.locked ? 'locked' : ''}" data-entry="${escapeHtml(entry.id)}" role="listitem" title="${entry.locked ? escapeHtml(entry.lockedReason) : 'Klik om te bewerken'}">
    <div class="entry-main">
      <div class="entry-project"><b>${escapeHtml(project)}</b>${budgetBadgeHtml(entry.projectId)}${client ? `<span class="entry-client">${escapeHtml(client)}</span>` : ''}</div>
      <div class="entry-meta"><span class="task">${escapeHtml(task)}</span>${entry.notes ? ` · ${notesHtml(entry.notes)}` : ''}${span}</div>
    </div>
    <div class="entry-time" ${entry.isRunning ? `data-live="${escapeHtml(entry.id)}"` : ''}>${formatHours(liveHours(entry))}</div>
    ${timerControl}
  </div>`;
}

/** Notes with Jira keys turned into clickable tags (only when Jira is linked). */
function notesHtml(notes) {
    const safe = escapeHtml(notes);
    if (!state.jira.configured) return safe;
    return safe.replace(JIRA_KEY_RE_G, '<span class="jira-tag" data-jira="$1" title="Open $1 in Jira">$1</span>');
}

// Live ticking of running timers without full re-render.
setInterval(() => {
    if (state.view !== 'main') return;
    const runningEntry = currentRunningEntry();
    if (!runningEntry) return;
    if (!findElement('#running-bar').hidden)
        findElement('#running-time').textContent = formatHours(liveHours(runningEntry));
    document.querySelectorAll('[data-live]').forEach((element) => {
        const entry = state.entries.find((candidate) => candidate.id === element.dataset.live);
        if (entry) element.textContent = formatHours(liveHours(entry));
    });
    document
        .querySelectorAll('[data-live-day]')
        .forEach((element) => (element.textContent = formatHours(sum(entriesOn(element.dataset.liveDay)))));
    if (runningEntry.spentDate === state.selected)
        findElement('#day-total').textContent = formatHours(sum(entriesOn(state.selected)));
    findElement('#week-total').textContent = `week ${formatHours(sum(state.entries))}`;
}, 1000);

// ---------------------------------------------------------------- running timer in sight
//
// Like Harvest's running-timer indicator: when the running timer's row is out of sight
// (scrolled away, another day or another week), a bar above "Nieuwe registratie" shows it.

const runningInfo = { entry: null, fetchedAt: 0 }; // running timer outside the loaded week

function currentRunningEntry() {
    return state.entries.find((entry) => entry.isRunning) || runningInfo.entry;
}

async function refreshRunningElsewhere() {
    if (state.loadingWeek || state.entries.some((entry) => entry.isRunning)) {
        runningInfo.entry = null;
        return;
    }
    if (Date.now() - runningInfo.fetchedAt < 60_000) return;
    runningInfo.fetchedAt = Date.now();
    const result = await keitoBridge.running();
    runningInfo.entry = result.ok ? result.data : null;
    updateRunningBar();
}

function runningRowVisible(entry) {
    const row = document.querySelector(`#entries [data-entry="${CSS.escape(entry.id)}"]`);
    if (!row) return false;
    const list = findElement('#entries').getBoundingClientRect();
    const box = row.getBoundingClientRect();
    return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
}

function updateRunningBar() {
    const bar = findElement('#running-bar');
    const entry = state.view === 'main' && !state.loadingWeek ? currentRunningEntry() : null;
    if (!entry || runningRowVisible(entry)) {
        bar.hidden = true;
        return;
    }
    const project = state.projectsById.get(entry.projectId);
    findElement('#running-project').textContent = entry.projectName || project?.name || 'Lopende timer';
    const otherDay =
        entry.spentDate !== state.selected
            ? entry.spentDate === todayIsoDate()
                ? 'vandaag'
                : capitalize(dayFormatter.format(parseIsoDate(entry.spentDate)))
            : null;
    findElement('#running-meta').textContent = [otherDay, entry.taskName, entry.notes].filter(Boolean).join(' · ');
    findElement('#running-time').textContent = formatHours(liveHours(entry));
    bar.hidden = false;
}

findElement('#entries').addEventListener('scroll', updateRunningBar, { passive: true });
window.addEventListener('resize', updateRunningBar);

/** Note or Jira ticket required: Keito's company setting, or the "verplicht" setting in Keito Bar. */
function notesRequired() {
    return state.me?.requireNotes === true || state.prefs.requireNoteOrTicket !== false;
}

// ---------------------------------------------------------------- timer actions

async function toggleTimer(id) {
    if (state.busy) return;
    const entry = state.entries.find((candidate) => candidate.id === id);
    if (!entry) return;
    state.busy = true;
    try {
        if (entry.isRunning) await run(keitoBridge.stop(id));
        else {
            await run(keitoBridge.restart(id));
            warnAboutBudget(entry.projectId, entry.projectName);
        }
        invalidateWeeks();
        await loadWeek({ silent: true });
    } catch {
        /* toast shown */
    } finally {
        state.busy = false;
    }
}

function stopRunning() {
    const runningEntry = currentRunningEntry();
    if (!runningEntry) return;
    if (state.entries.some((entry) => entry.id === runningEntry.id)) {
        toggleTimer(runningEntry.id);
        return;
    }
    // Running on a day outside the week you're looking at.
    run(keitoBridge.stop(runningEntry.id))
        .then(() => {
            runningInfo.entry = null;
            invalidateWeeks();
            return loadWeek({ silent: true });
        })
        .catch(() => {});
}

// ---------------------------------------------------------------- form

async function openForm(entry, prefill = {}) {
    const date = entry ? entry.spentDate : state.selected;
    const project = entry ? state.projectsById.get(entry.projectId) : null;
    state.form = {
        id: entry?.id || null,
        date,
        isRunning: !!entry?.isRunning,
        projectId: entry?.projectId || null,
        taskId: entry?.taskId || null,
        tasks: [],
        confirmDelete: false,
    };
    keitoBridge.setFormOpen(true); // questions wait until the form closes
    findElement('#project-budget').hidden = true;
    findElement('#view-form').hidden = false;
    findElement('#form-title').textContent = entry
        ? 'Bewerken'
        : date === todayIsoDate()
          ? 'Nieuwe registratie'
          : 'Uren toevoegen';
    findElement('#form-date').textContent = capitalize(
        dayFormatter.format(parseIsoDate(date)).split(' ').slice(0, 2).join(' '),
    );
    findElement('#f-project').value = entry
        ? projectLabel(project || { name: entry.projectName, clientName: entry.clientName })
        : '';
    findElement('#f-notes').value = entry?.notes || '';
    findElement('#f-duration').value = entry && !entry.isRunning ? formatHours(entry.hours) : '';
    findElement('#f-duration').disabled = !!entry?.isRunning;
    if (prefill.hours) findElement('#f-duration').value = formatHours(prefill.hours);
    if (prefill.notes) findElement('#f-notes').value = prefill.notes;
    findElement('#notes-required').hidden = !notesRequired();
    findElement('#notes-required').textContent = state.jira.configured ? 'of Jira-ticket verplicht' : 'verplicht';
    findElement('#btn-delete').hidden = !entry;
    findElement('#btn-delete').classList.remove('confirm');
    findElement('#btn-delete').textContent = 'Verwijderen';
    setTaskOptions([], null, 'Kies eerst een project');
    updateSubmitLabel();
    closeCombos();
    closeJira();
    findElement('#jira-field').hidden = !state.jira.configured;
    findElement('#f-jira').value = '';
    // Existing note "KEY-1 · summary — own text": ticket goes to the chip, own text to the textarea.
    const ticketMatch =
        state.jira.configured && entry?.notes?.match(/^([A-Z][A-Z0-9_]+-\d+)(?:\s*·\s*(.*?))?(?:\s+—\s+([\s\S]*))?$/);
    if (ticketMatch) {
        setJiraIssue({ key: ticketMatch[1], summary: ticketMatch[2] || '', projectKey: ticketMatch[1].split('-')[0] });
        findElement('#f-notes').value = ticketMatch[3] || '';
    } else {
        setJiraIssue(null);
    }

    if (entry) {
        if (entry.projectId) await chooseProject(entry.projectId, entry.taskId, { focusNext: false });
        findElement('#f-notes').focus();
    } else if (prefill.projectId) {
        await chooseProject(prefill.projectId, prefill.taskId, { focusNext: false });
        if (state.jira.configured) focusJira();
        else findElement('#f-notes').focus();
    } else {
        findElement('#f-project').focus();
        projectCombo.open();
    }
    loadProjects()
        .then(() => {
            if (projectCombo.isOpen()) projectCombo.render();
        })
        .catch(() => {});
}

function closeForm() {
    if (state.meetingContext) {
        keitoBridge.meetingResolve('ignore');
        state.meetingContext = null;
    }
    state.form = null;
    findElement('#view-form').hidden = true;
    closeCombos();
    closeJira();
    keitoBridge.setFormOpen(false);
    showPendingQuestions();
}

/** Questions the main process still has open, for instance because they waited for the form. */
async function showPendingQuestions() {
    const questions = [
        [keitoBridge.idleGet, () => state.idle, showIdle],
        [keitoBridge.nudgeGet, () => state.nudge, showNudge],
        [keitoBridge.meetingGet, () => state.meeting, showMeeting],
    ];
    for (const [fetchPending, isShown, showQuestion] of questions) {
        if (!state.me || state.form) return;
        const result = await fetchPending();
        if (result.ok && result.data && !state.form && !isShown()) showQuestion(result.data);
    }
}

// ---------------------------------------------------------------- jira picker

const jiraPrefix = (issue) => (issue.summary ? `${issue.key} · ${issue.summary}` : issue.key);

/** Link a ticket to the form. Saved notes become "KEY · summary — your notes". */
function setJiraIssue(issue) {
    const form = state.form;
    if (!form) return;
    form.jira = issue;
    findElement('#jira-chip').hidden = !issue;
    findElement('#jira-combo').hidden = !!issue;
    if (issue) {
        findElement('#jira-chip .jira-key').textContent = issue.key;
        findElement('#jira-chip .jira-sum').textContent = issue.summary || '';
    }
    findElement('#f-notes').placeholder = issue ? 'Optioneel: wat heb je gedaan?' : 'Waar werk je aan?';

    // Jira project ↔ Keito project: pick the Keito project you used last time for this Jira project.
    if (issue && !form.projectId) {
        const mapped = safeGet(`jira2keito:${issue.projectKey || issue.key.split('-')[0]}`);
        if (mapped && state.projectsById.has(mapped)) chooseProject(mapped, null, { focusNext: false });
    }
}

let jiraTimer = null;
let latestJiraRequest = 0;
async function searchJira() {
    const form = state.form;
    if (!form || !state.jira.configured) return;
    const query = findElement('#f-jira').value.trim();
    const projectKey = form.projectId ? safeGet(`keito2jira:${form.projectId}`) : null;
    const cacheKey = `default:${projectKey || ''}`;
    const list = findElement('#jira-list');
    list.hidden = false;
    findElement('#f-jira').setAttribute('aria-expanded', 'true');

    if (!query && state.jiraCache.has(cacheKey) && Date.now() - state.jiraCache.get(cacheKey).at < 120e3) {
        form.jiraItems = state.jiraCache.get(cacheKey).items;
        form.jiraActive = 0;
        renderJira(query);
        return;
    }
    if (!form.jiraItems?.length) list.innerHTML = '<div class="combo-empty">Zoeken in Jira…</div>';
    const requestId = ++latestJiraRequest;
    const result = await keitoBridge.jiraSearch(query, projectKey);
    if (requestId !== latestJiraRequest || state.form !== form) return;
    if (!result.ok) {
        list.innerHTML = `<div class="combo-empty">${escapeHtml(result.error.message)}</div>`;
        form.jiraItems = [];
        return;
    }
    form.jiraItems = result.data;
    form.jiraActive = 0;
    if (!query) state.jiraCache.set(cacheKey, { at: Date.now(), items: result.data });
    renderJira(query);
}

function renderJira(query) {
    const form = state.form;
    const list = findElement('#jira-list');
    if (!form || list.hidden) return;
    const items = form.jiraItems || [];
    if (!items.length) {
        list.innerHTML = `<div class="combo-empty">${query ? 'Geen tickets gevonden.' : 'Geen open tickets op jouw naam.'}</div>`;
        return;
    }
    list.innerHTML =
        (query ? '' : '<div class="combo-group">Open tickets</div>') +
        items
            .map(
                (issue, index) => `
    <div class="combo-item jira-item ${index === form.jiraActive ? 'active' : ''}" role="option" data-jidx="${index}">
      <span class="jkey">${escapeHtml(issue.key)}</span><span class="jsum">${highlight(issue.summary, query)}</span>${issue.status ? `<span class="jstat">${escapeHtml(issue.status)}</span>` : ''}
    </div>`,
            )
            .join('');
    list.querySelector('.jira-item.active')?.scrollIntoView({ block: 'nearest' });
}

function pickJira(index) {
    const issue = state.form?.jiraItems?.[index];
    if (!issue) return;
    setJiraIssue(issue);
    closeJira();
    findElement('#f-notes').focus();
    const notesInput = findElement('#f-notes');
    notesInput.setSelectionRange(notesInput.value.length, notesInput.value.length);
}

function closeJira() {
    findElement('#jira-list').hidden = true;
    findElement('#f-jira').setAttribute('aria-expanded', 'false');
}

function focusJira() {
    if (!state.form || !state.jira.configured) return;
    if (state.form.jira) setJiraIssue(null);
    findElement('#f-jira').focus();
}

function projectLabel(project) {
    if (!project) return '';
    return project.clientName ? `${project.name} — ${project.clientName}` : project.name;
}

/** Fill the task picker; `message` replaces the list when there is nothing to pick yet. */
function setTaskOptions(tasks, selectedId, message = 'Geen taken in dit project') {
    const form = state.form;
    if (!form) return;
    form.tasks = tasks;
    form.tasksMessage = tasks.length ? null : message;
    const selected = tasks.find((task) => task.id === selectedId) || tasks[0] || null;
    form.taskId = selected?.id || null;
    const taskInput = findElement('#f-task');
    taskInput.value = selected ? selected.name : '';
    taskInput.placeholder = form.tasksMessage || 'Zoek een taak…';
    taskInput.disabled = !tasks.length;
    if (taskCombo.isOpen()) taskCombo.render();
}

async function chooseProject(projectId, taskId = null, { focusNext = true } = {}) {
    if (!state.form) return;
    state.form.projectId = projectId;
    renderProjectBudget(projectId);
    const project = state.projectsById.get(projectId);
    if (project) findElement('#f-project').value = projectLabel(project);
    closeCombos();
    setTaskOptions([], null, 'Taken laden…');
    try {
        const tasks = await loadTasks(projectId);
        if (!state.form || state.form.projectId !== projectId) return;
        // Remember the last task used per project — handy, and no "recent projects" noise.
        const remembered = taskId || safeGet(`lastTask:${projectId}`);
        setTaskOptions(tasks, remembered);
        if (focusNext) {
            if (tasks.length) findElement('#f-task').focus();
            else focusAfterTask();
        }
    } catch {
        setTaskOptions([], null);
    }
}

/** Form order: project → task → Jira ticket (if linked and still empty) → notes. */
function focusAfterTask() {
    if (state.jira.configured && !state.form.jira) focusJira();
    else findElement('#f-notes').focus();
}

function safeGet(storageKey) {
    try {
        return localStorage.getItem(storageKey);
    } catch {
        return null;
    }
}
function safeSet(storageKey, value) {
    try {
        localStorage.setItem(storageKey, value);
    } catch {
        /* ignore */
    }
}

function updateSubmitLabel() {
    const form = state.form;
    if (!form) return;
    const submitButton = findElement('#btn-submit');
    const durationInput = findElement('#f-duration').value.trim();
    const isToday = form.date === todayIsoDate();
    const startsTimer = !form.id && isToday && !durationInput;
    submitButton.innerHTML = `${form.id ? 'Opslaan' : startsTimer ? 'Start timer' : 'Opslaan'} <kbd>⌘↵</kbd>`;
    submitButton.classList.toggle('run', startsTimer);
    const parsed = parseDuration(durationInput);
    const hint = findElement('#duration-hint');
    if (form.isRunning) hint.textContent = 'Timer loopt — stop hem om de duur aan te passen.';
    else if (durationInput && Number.isNaN(parsed)) hint.textContent = 'Gebruik 1:30, 1.5, 90m of 1h30.';
    else if (durationInput && parsed !== null) hint.textContent = `= ${formatHours(parsed)} uur`;
    else if (!form.id && isToday) hint.textContent = 'Laat leeg om een timer te starten.';
    else hint.textContent = '1:30 · 1.5 · 90m · 1h30';
}

async function submitForm() {
    const form = state.form;
    if (!form || state.busy) return;
    const notes = findElement('#f-notes').value.trim();
    const durRaw = findElement('#f-duration').value.trim();
    const hours = parseDuration(durRaw);

    if (!form.projectId) {
        toast('Kies een project.', 'error');
        findElement('#f-project').focus();
        projectCombo.open();
        return;
    }
    if (!form.taskId) {
        toast('Kies een taak.', 'error');
        findElement('#f-task').focus();
        return;
    }
    if (notesRequired() && !notes && !form.jira) {
        toast(state.jira.configured ? 'Vul een notitie in of kies een Jira-ticket.' : 'Vul een notitie in.', 'error');
        findElement('#f-notes').focus();
        return;
    }
    if (durRaw && (Number.isNaN(hours) || hours < 0 || hours > 24)) {
        toast('Ongeldige duur.', 'error');
        findElement('#f-duration').focus();
        return;
    }

    const isToday = form.date === todayIsoDate();
    let finalNotes = notes;
    let externalRef;
    if (form.jira) {
        finalNotes = finalNotes ? `${jiraPrefix(form.jira)} — ${finalNotes}` : jiraPrefix(form.jira);
        const jiraProjectKey = form.jira.projectKey || form.jira.key.split('-')[0];
        safeSet(`jira2keito:${jiraProjectKey}`, form.projectId);
        safeSet(`keito2jira:${form.projectId}`, jiraProjectKey);
        if (form.jira.url) {
            externalRef = {
                id: form.jira.id || form.jira.key,
                permalink: form.jira.url,
                service: new URL(form.jira.url).host,
                service_name: 'Jira',
                group_id: jiraProjectKey,
                display_name: form.jira.key,
            };
        }
    }
    const base = { project_id: form.projectId, task_id: form.taskId, notes: finalNotes };
    safeSet(`lastTask:${form.projectId}`, form.taskId);

    state.busy = true;
    findElement('#btn-submit').disabled = true;
    try {
        if (form.id) {
            const body = { ...base };
            if (!form.isRunning && hours !== null) body.hours = round(hours);
            await run(keitoBridge.update(form.id, body));
            toast('Opgeslagen');
        } else if (hours === null) {
            if (!isToday) {
                toast('Vul een duur in voor een andere dag dan vandaag.', 'error');
                findElement('#f-duration').focus();
                return;
            }
            const created = await run(
                keitoBridge.create({
                    ...base,
                    spent_date: form.date,
                    is_running: true,
                    replace_running: true,
                    ...(externalRef && { external_reference: externalRef }),
                }),
            );
            toast('Timer gestart');
            warnAboutBudget(form.projectId);
            if (state.meetingContext) {
                const taskName = form.tasks.find((task) => task.id === form.taskId)?.name || null;
                const project = state.projectsById.get(form.projectId);
                keitoBridge.meetingResolve('session', {
                    entryId: created?.id,
                    projectId: form.projectId,
                    taskId: form.taskId,
                    projectName: project?.name || null,
                    taskName,
                });
                state.meetingContext = null;
            }
        } else {
            await run(
                keitoBridge.create({
                    ...base,
                    spent_date: form.date,
                    hours: round(hours),
                    ...(externalRef && { external_reference: externalRef }),
                }),
            );
            toast('Toegevoegd');
        }
        if (state.meetingContext) {
            keitoBridge.meetingResolve('ignore'); // booked as a fixed duration: no "meeting over" question
            state.meetingContext = null;
        }
        closeForm();
        invalidateWeeks();
        await loadWeek({ silent: true });
    } catch {
        /* toast shown */
    } finally {
        state.busy = false;
        findElement('#btn-submit').disabled = false;
    }
}

const round = (hours) => Math.round(hours * 10000) / 10000;

async function deleteEntry() {
    const form = state.form;
    if (!form?.id) return;
    const deleteButton = findElement('#btn-delete');
    if (!form.confirmDelete) {
        form.confirmDelete = true;
        deleteButton.classList.add('confirm');
        deleteButton.textContent = 'Zeker weten?';
        setTimeout(() => {
            if (state.form === form) {
                form.confirmDelete = false;
                deleteButton.classList.remove('confirm');
                deleteButton.textContent = 'Verwijderen';
            }
        }, 3000);
        return;
    }
    try {
        await run(keitoBridge.remove(form.id));
        toast('Verwijderd');
        closeForm();
        invalidateWeeks();
        await loadWeek({ silent: true });
    } catch {
        /* toast shown */
    }
}

// ---------------------------------------------------------------- comboboxes

function highlight(text, query) {
    const escaped = escapeHtml(text);
    if (!query) return escaped;
    const terms = query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!terms.length) return escaped;
    return escaped.replace(new RegExp(`(${terms.map(escapeHtml).join('|')})`, 'gi'), '<mark>$1</mark>');
}

const comboboxes = [];

/**
 * Searchable picker: type to filter, arrows to walk the list, Enter or click to pick,
 * Escape to close. Shared by the project field and the task field.
 */
function createCombobox(config) {
    const input = findElement(config.inputSelector);
    const list = findElement(config.listSelector);
    const itemText = config.itemText || config.label;
    const combo = { items: [], active: 0 };

    // What the user typed: the value of a picked item counts as "nothing typed", so the full list stays.
    const typedQuery = () => {
        const value = input.value.trim();
        const selected = config.selected();
        return selected && value === config.label(selected) ? '' : value;
    };

    const filtered = () => {
        const terms = typedQuery().toLowerCase().split(/\s+/).filter(Boolean);
        if (!terms.length) return config.source();
        return config.source().filter((item) => {
            const haystack = config.haystack(item).toLowerCase();
            return terms.every((term) => haystack.includes(term));
        });
    };

    combo.isOpen = () => !list.hidden;

    combo.render = () => {
        const message = config.placeholder?.();
        combo.items = message ? [] : filtered();
        if (combo.active >= combo.items.length) combo.active = Math.max(0, combo.items.length - 1);
        if (message) {
            list.innerHTML = `<div class="combo-empty">${escapeHtml(message)}</div>`;
            return;
        }
        if (!combo.items.length) {
            list.innerHTML = `<div class="combo-empty">${escapeHtml(config.emptyText)}</div>`;
            return;
        }
        const query = typedQuery();
        let html = '';
        let lastGroup = null;
        combo.items.forEach((item, index) => {
            const group = config.group?.(item);
            if (group && group !== lastGroup) {
                html += `<div class="combo-group">${highlight(group, query)}</div>`;
                lastGroup = group;
            }
            const code = config.code?.(item);
            html += `<div class="combo-item ${index === combo.active ? 'active' : ''}" role="option" data-idx="${index}">
      <span>${highlight(itemText(item), query)}</span>${code ? `<span class="code">${highlight(code, query)}</span>` : ''}</div>`;
        });
        list.innerHTML = html;
        list.querySelector('.combo-item.active')?.scrollIntoView({ block: 'nearest' });
    };

    const show = () => {
        list.hidden = false;
        input.setAttribute('aria-expanded', 'true');
    };

    combo.open = () => {
        if (!state.form) return;
        show();
        const selected = config.selected();
        combo.active = selected ? Math.max(0, filtered().indexOf(selected)) : 0;
        combo.render();
    };

    combo.close = () => {
        list.hidden = true;
        input.setAttribute('aria-expanded', 'false');
    };

    // Escape closes the list, except on an untouched empty field — there it closes the whole form.
    combo.dismissable = () => combo.isOpen() && (!!config.selected() || !!input.value.trim());

    combo.setValue = (item) => {
        input.value = item ? config.label(item) : '';
    };

    const pick = (index) => {
        const item = combo.items[index];
        if (!item) return;
        combo.setValue(item);
        combo.close();
        config.onPick(item);
    };

    input.addEventListener('focus', () => {
        closeJira();
        comboboxes.forEach((other) => other !== combo && other.close());
        input.select();
        combo.open();
    });
    input.addEventListener('input', () => {
        if (!state.form) return;
        combo.active = 0;
        show();
        combo.render();
    });
    input.addEventListener('keydown', (event) => {
        if (!state.form) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (!combo.isOpen()) {
                combo.open();
                return;
            }
            const count = combo.items.length;
            if (!count) return;
            combo.active = (combo.active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
            combo.render();
        } else if (event.key === 'Enter' && combo.isOpen() && !event.metaKey && !event.ctrlKey) {
            event.preventDefault();
            pick(combo.active);
        } else if (event.key === 'Tab' && combo.isOpen()) {
            const item = combo.items[combo.active];
            if (item && input.value.trim() && item !== config.selected()) {
                event.preventDefault();
                pick(combo.active);
            } else combo.close();
        }
    });
    input.addEventListener('blur', () => {
        // Typing without picking leaves the field showing what is actually selected.
        const selected = config.selected();
        if (selected) combo.setValue(selected);
    });
    list.addEventListener('mousedown', (event) => event.preventDefault()); // keep focus in the input
    list.addEventListener('mousemove', (event) => {
        const item = event.target.closest('.combo-item');
        if (!item || combo.active === +item.dataset.idx) return;
        combo.active = +item.dataset.idx;
        list.querySelectorAll('.combo-item').forEach((element) => element.classList.toggle('active', element === item));
    });
    list.addEventListener('click', (event) => {
        event.preventDefault(); // the list sits in a <label>, which would pull focus back to this input
        const item = event.target.closest('.combo-item');
        if (item) pick(+item.dataset.idx);
    });

    comboboxes.push(combo);
    return combo;
}

const projectCombo = createCombobox({
    inputSelector: '#f-project',
    listSelector: '#combo-list',
    source: () => state.projects,
    selected: () => state.projectsById.get(state.form?.projectId) || null,
    placeholder: () => (state.projects.length ? null : 'Projecten laden…'),
    label: (project) => projectLabel(project),
    itemText: (project) => project.name,
    code: (project) => project.code,
    group: (project) => project.clientName || 'Zonder klant',
    haystack: (project) => `${project.name} ${project.clientName || ''} ${project.code || ''}`,
    emptyText: 'Geen project gevonden.',
    onPick: (project) => chooseProject(project.id),
});

const taskCombo = createCombobox({
    inputSelector: '#f-task',
    listSelector: '#task-list',
    source: () => state.form?.tasks || [],
    selected: () => (state.form?.tasks || []).find((task) => task.id === state.form.taskId) || null,
    placeholder: () => state.form?.tasksMessage || null,
    label: (task) => task.name,
    haystack: (task) => task.name,
    emptyText: 'Geen taak gevonden.',
    onPick: (task) => {
        state.form.taskId = task.id;
        focusAfterTask();
    },
});

function closeCombos() {
    comboboxes.forEach((combo) => combo.close());
}

// ---------------------------------------------------------------- settings

async function openSettings() {
    show('settings');
    recordingShortcut = false;
    const prefs = await run(keitoBridge.prefsGet()).catch(() => null);
    if (prefs) Object.assign(state.prefs, prefs);
    const me = state.me || {};
    findElement('#s-avatar').textContent = (me.name || '?')
        .split(' ')
        .map((word) => word[0])
        .slice(0, 2)
        .join('')
        .toUpperCase();
    findElement('#s-name').textContent = me.name || '';
    findElement('#s-company').textContent = [me.companyName, me.email].filter(Boolean).join(' · ');
    renderShortcut();
    findElement('#s-storage').textContent = state.prefs.encrypted
        ? 'API keys staan versleuteld opgeslagen (macOS-sleutelhanger).'
        : '';
    syncPrefControls();
    renderJiraSettings();
}

function renderJiraSettings() {
    const jira = state.jira;
    findElement('#j-state').textContent = jira.configured ? 'Gekoppeld' : 'Niet gekoppeld';
    findElement('#j-connected').hidden = !jira.configured;
    findElement('#jira-form').hidden = jira.configured;
    if (jira.configured)
        findElement('#j-who').textContent = [jira.name, jira.site?.replace(/^https:\/\//, '')]
            .filter(Boolean)
            .join(' · ');
    else {
        if (!findElement('#j-site').value && jira.site)
            findElement('#j-site').value = jira.site.replace(/^https:\/\//, '');
        if (!findElement('#j-email').value) findElement('#j-email').value = jira.email || state.me?.email || '';
    }
}

findElement('#jira-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const submitButton = findElement('#j-submit');
    submitButton.disabled = true;
    submitButton.textContent = 'Koppelen…';
    const result = await keitoBridge.jiraSave({
        site: findElement('#j-site').value,
        email: findElement('#j-email').value,
        token: findElement('#j-token').value,
    });
    submitButton.disabled = false;
    submitButton.textContent = 'Koppelen';
    if (!result.ok) {
        toast(result.error.message, 'error');
        return;
    }
    findElement('#j-token').value = '';
    state.jira = result.data;
    state.jiraCache.clear();
    toast(`Jira gekoppeld${state.jira.name ? ` als ${state.jira.name}` : ''}`);
    renderJiraSettings();
});

// ---------------------------------------------------------------- global shortcut
//
// The combination that opens the popover is configurable: click the button in Instellingen
// and press what you want. Handy when another app has claimed ⌘⇧K (Axure, for one).

let recordingShortcut = false;

const SHORTCUT_SYMBOLS = {
    Command: '⌘',
    CommandOrControl: '⌘',
    Control: '⌃',
    Alt: '⌥',
    Option: '⌥',
    Shift: '⇧',
    Super: '❖',
    Up: '↑',
    Down: '↓',
    Left: '←',
    Right: '→',
    Return: '↵',
    Space: 'spatie',
    Backspace: '⌫',
    Delete: '⌦',
    Tab: '⇥',
    PageUp: '⇞',
    PageDown: '⇟',
    Home: '↖',
    End: '↘',
};

/** Accelerator ('CommandOrControl+Shift+K') as the keys look on the keyboard ('⌘⇧K'). */
function formatAccelerator(accelerator) {
    if (!accelerator) return 'Geen';
    return accelerator
        .split('+')
        .map((part) => SHORTCUT_SYMBOLS[part] || part)
        .join('');
}

// event.code, so the physical key is taken: on an azerty keyboard ⌘⇧A stays ⌘⇧A.
const SHORTCUT_CODES = {
    Space: 'Space',
    Enter: 'Return',
    NumpadEnter: 'Return',
    Tab: 'Tab',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Insert: 'Insert',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backslash: '\\',
    BracketLeft: '[',
    BracketRight: ']',
    Semicolon: ';',
    Quote: "'",
    Backquote: '`',
    Minus: '-',
    Equal: '=',
};

function keyNameFromEvent(event) {
    const code = event.code || '';
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
    if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return code;
    return SHORTCUT_CODES[code] || null;
}

/** The accelerator for a keydown, or null when it can't be a global shortcut. */
function acceleratorFromEvent(event) {
    const key = keyNameFromEvent(event);
    if (!key) return null;
    const modifiers = [];
    if (event.ctrlKey) modifiers.push('Control');
    if (event.altKey) modifiers.push('Alt');
    if (event.shiftKey) modifiers.push('Shift');
    if (event.metaKey) modifiers.push(state.prefs.isMac === false ? 'Super' : 'Command');
    if (!modifiers.some((modifier) => modifier !== 'Shift')) return null; // Shift alone fires while typing
    return [...modifiers, key].join('+');
}

function renderShortcut() {
    const button = findElement('#s-shortcut');
    if (!button) return;
    const accelerator = state.prefs.shortcut || '';
    button.textContent = recordingShortcut ? 'Druk een combinatie…' : formatAccelerator(accelerator);
    button.classList.toggle('recording', recordingShortcut);
    button.classList.toggle('none', !recordingShortcut && !accelerator);
    findElement('#s-shortcut-reset').hidden = recordingShortcut || accelerator === state.prefs.shortcutDefault;
    const hint = findElement('#s-shortcut-hint');
    const taken = !!accelerator && state.prefs.shortcutActive === false;
    hint.hidden = !recordingShortcut && !taken;
    hint.textContent = recordingShortcut
        ? 'Esc annuleert · ⌫ zet de sneltoets uit'
        : 'Deze combinatie werkt niet: een andere app heeft hem al. Kies een andere.';
}

function stopRecordingShortcut() {
    if (!recordingShortcut) return;
    recordingShortcut = false;
    renderShortcut();
}

async function saveShortcut(accelerator) {
    const result = await run(keitoBridge.shortcutSet(accelerator)).catch(() => null);
    if (!result) {
        renderShortcut();
        return;
    }
    Object.assign(state.prefs, result);
    renderShortcut();
    toast(result.shortcut ? `Sneltoets is nu ${formatAccelerator(result.shortcut)}` : 'Sneltoets uitgezet');
}

// Capture, so the app's own keyboard shortcuts don't swallow the keys you're recording.
document.addEventListener(
    'keydown',
    (event) => {
        if (!recordingShortcut) return;
        if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        stopRecordingShortcut();
        if (event.key === 'Escape') return;
        const bare = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
        if (bare && (event.code === 'Backspace' || event.code === 'Delete')) {
            saveShortcut('');
            return;
        }
        const accelerator = acceleratorFromEvent(event);
        if (!accelerator) {
            toast('Gebruik ⌘, ⌃ of ⌥ samen met een gewone toets.', 'error');
            return;
        }
        saveShortcut(accelerator);
    },
    true,
);

// ---------------------------------------------------------------- accent colour

const ACCENTS = [
    { name: 'Oranje', hex: null }, // default (slightly brighter in dark mode)
    { name: 'Roze', hex: '#e0457b' },
    { name: 'Paars', hex: '#7c5cf0' },
    { name: 'Blauw', hex: '#2f6fed' },
    { name: 'Teal', hex: '#0f9488' },
    { name: 'Groen', hex: '#3f9b3a' },
    { name: 'Goud', hex: '#d9a21b' },
    { name: 'Grafiet', hex: '#4a4f5c' },
];
const DEFAULT_ACCENT = '#f0662a';

/** White or near-black text, whichever reads better on the accent (WCAG relative luminance). */
function inkFor(hex) {
    const [red, green, blue] = [1, 3, 5]
        .map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255)
        .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    const onWhite = 1.05 / (luminance + 0.05);
    const onDark = (luminance + 0.05) / 0.061;
    // Prefer white text (looks best on buttons) as long as it is readable.
    return onWhite >= 2.6 || onWhite >= onDark ? '#ffffff' : '#1b1c20';
}

function applyAccent(hex) {
    const root = document.documentElement.style;
    if (!hex) {
        root.removeProperty('--accent');
        root.removeProperty('--accent-ink');
        return;
    }
    root.setProperty('--accent', hex);
    root.setProperty('--accent-ink', inkFor(hex));
}

/** Christmas theme, from the day after Sinterklaas up to and including 27 December. */
function isFestiveSeason(isoDate) {
    const monthDay = isoDate.slice(5);
    return monthDay >= '12-06' && monthDay <= '12-27';
}

function applyFestive() {
    const festive = state.prefs.festiveEnabled !== false && isFestiveSeason(todayIsoDate());
    const root = document.documentElement;
    root.classList.remove('festive');
    if (!festive) return;
    void root.offsetWidth; // restart the snowfall: it runs briefly each time you open the window
    root.classList.add('festive');
}

function renderSwatches() {
    const current = state.prefs.accent || null;
    const isPreset = ACCENTS.some((accent) => accent.hex === current);
    findElement('#swatches').innerHTML =
        ACCENTS.map(
            (accent) => `
    <button class="swatch ${accent.hex === current ? 'on' : ''}" data-c="${accent.hex || DEFAULT_ACCENT}"
      data-accent="${accent.hex || ''}" role="radio" aria-checked="${accent.hex === current}" title="${accent.name}" aria-label="${accent.name}"></button>`,
        ).join('') +
        `
    <label class="swatch custom ${!isPreset ? 'on' : ''}" data-c="${!isPreset ? current : DEFAULT_ACCENT}" title="Eigen kleur">
      <input type="color" id="accent-custom" value="${!isPreset ? current : DEFAULT_ACCENT}" aria-label="Eigen kleur" />
    </label>`;
    // CSP forbids inline style attributes; CSSOM is fine.
    document
        .querySelectorAll('.swatch[data-c]')
        .forEach((element) => element.style.setProperty('--c', element.dataset.c));
}

function setAccent(hex, { live = false } = {}) {
    state.prefs.accent = hex;
    applyAccent(hex);
    if (live) {
        // Dragging in the colour picker: don't rebuild the swatches (that would close the picker).
        document
            .querySelectorAll('.swatch')
            .forEach((element) => element.classList.toggle('on', element.classList.contains('custom')));
        document.querySelector('.swatch.custom')?.style.setProperty('--c', hex);
    } else {
        renderSwatches();
    }
    clearTimeout(setAccent.t);
    setAccent.t = setTimeout(() => keitoBridge.prefsSet({ accent: hex }).catch(() => {}), 250); // colour picker fires a lot
}

const MEETING_SUPPORT_TEXT = {
    yes: 'Werkt met Google Meet, Microsoft Teams, Zoom, Slack-huddles, FaceTime en Webex. Voor Meet en Teams in de browser vraagt macOS één keer of Keito Bar je browser mag lezen.',
    unknown:
        'Werkt met Google Meet, Microsoft Teams, Zoom, Slack-huddles, FaceTime en Webex. Voor Meet en Teams in de browser vraagt macOS één keer of Keito Bar je browser mag lezen.',
    macos: 'Meetings herkennen werkt vanaf macOS 14 (Sonoma).',
    'helper-missing': 'Meetingdetectie is niet meegebouwd in deze versie (Swift-compiler ontbrak bij het bouwen).',
    'helper-failed': 'Meetingdetectie kon niet starten.',
};

function syncMeetingSettings() {
    const support = state.prefs.meetingSupport || 'unknown';
    const supportElement = findElement('#meeting-support');
    if (supportElement) supportElement.textContent = MEETING_SUPPORT_TEXT[support] || MEETING_SUPPORT_TEXT.unknown;
    const defaults = state.prefs.meetingDefaults;
    const row = findElement('#meeting-default-row');
    if (row) {
        row.hidden = !defaults;
        if (defaults)
            findElement('#meeting-default').textContent = [defaults.projectName, defaults.taskName]
                .filter(Boolean)
                .join(' · ');
    }
}

function syncBudgetSettings() {
    const element = findElement('#budget-status');
    if (!element) return;
    const count = budgetCache.byProject.size;
    if (!state.prefs.budgetEnabled) element.textContent = '';
    else if (budgetCache.access === 'yes')
        element.textContent = `Je ziet het budget van ${count} ${count === 1 ? 'project' : 'projecten'} (als beheerder of manager in Keito).`;
    else if (count)
        element.textContent = `Je ziet het budget van ${count} ${count === 1 ? 'project' : 'projecten'} waarvoor je inzage hebt.`;
    else if (budgetCache.access === 'denied')
        element.textContent =
            'Keito geeft jouw account (nog) geen inzage in projectbudgetten. Een beheerder kan dat per project aanzetten; dan verschijnt het hier vanzelf.';
    else element.textContent = '';
}

function syncPrefControls() {
    syncMeetingSettings();
    syncBudgetSettings();
    renderSwatches();
    document
        .querySelectorAll('[data-pref="timeFormat"]')
        .forEach((button) => button.classList.toggle('on', button.dataset.val === state.prefs.timeFormat));
    document
        .querySelectorAll('input[type="checkbox"][data-pref]')
        .forEach((input) => (input.checked = !!state.prefs[input.dataset.pref]));
    document.querySelectorAll('input[type="time"][data-pref]').forEach((input) => {
        if (document.activeElement !== input) input.value = state.prefs[input.dataset.pref] || '';
    });
    document
        .querySelectorAll('[data-dep]')
        .forEach((row) => row.classList.toggle('off', !state.prefs[row.dataset.dep]));
    const workdays = state.prefs.workdays || [1, 2, 3, 4, 5];
    document
        .querySelectorAll('[data-wd]')
        .forEach((button) => button.classList.toggle('on', workdays.includes(+button.dataset.wd)));
    document
        .querySelectorAll('select[data-pref]')
        .forEach((selectElement) => (selectElement.value = String(state.prefs[selectElement.dataset.pref] ?? '')));
    const minutes = findElement('select[data-pref="idleMinutes"]');
    if (minutes) minutes.disabled = !state.prefs.idleEnabled;
}

async function setPref(patch) {
    Object.assign(state.prefs, patch);
    syncPrefControls();
    if ('festiveEnabled' in patch) applyFestive();
    await run(keitoBridge.prefsSet(patch)).catch(() => {});
    if ('budgetEnabled' in patch || 'budgetWarnPercent' in patch) {
        await loadBudgets(true);
        syncPrefControls();
    }
}

// ---------------------------------------------------------------- boot / auth

const BOOT_RETRY_MS = 15_000;
const KEY_REJECTED = ['auth', 'company_mismatch', 'read_only_key'];
let bootRetryTimer = null;

/** The key is still there, we just can't use it right now (no wifi yet, keychain locked): don't ask for it again. */
function showConnectionProblem(error) {
    findElement('#loading-hint').hidden = true;
    findElement('#loading-problem').hidden = false;
    findElement('#loading-message').textContent = error.message;
    // Retrying by itself would pop up the macOS keychain prompt over and over.
    if (error.kind !== 'keychain') bootRetryTimer = setTimeout(boot, BOOT_RETRY_MS);
}

async function boot() {
    clearTimeout(bootRetryTimer);
    bootRetryTimer = null;
    show('loading');
    const prefs = await keitoBridge.prefsGet();
    if (prefs.ok) Object.assign(state.prefs, prefs.data);
    applyAccent(state.prefs.accent);
    applyFestive();
    const result = await keitoBridge.authStatus();
    if (!result.ok) {
        if (state.view !== 'loading') return; // you chose to enter another key meanwhile
        if (KEY_REJECTED.includes(result.error.kind)) {
            show('setup');
            toast(result.error.message, 'error');
        } else showConnectionProblem(result.error);
        return;
    }
    if (!result.data.connected) {
        show('setup');
        findElement('#setup-token').focus();
        return;
    }
    state.me = result.data.me;
    const jiraResult = await keitoBridge.jiraStatus();
    if (jiraResult.ok) state.jira = jiraResult.data;
    enterMain();
    showPendingQuestions();
}

function enterMain() {
    show('main');
    state.selected = todayIsoDate();
    state.weekStart = mondayOf(state.selected);
    state.lastSeenToday = state.selected;
    loadWeek();
    loadProjects()
        .then(render)
        .catch(() => {});
    loadBudgets().then(render);
}

findElement('#setup-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const submitButton = findElement('#setup-submit');
    submitButton.disabled = true;
    submitButton.textContent = 'Verbinden…';
    const result = await keitoBridge.authSave({
        token: findElement('#setup-token').value,
        accountId: findElement('#setup-account').value,
    });
    submitButton.disabled = false;
    submitButton.textContent = 'Verbinden';
    if (!result.ok) {
        toast(result.error.message, 'error');
        return;
    }
    findElement('#setup-token').value = '';
    state.me = result.data.me;
    toast(`Verbonden als ${state.me.name}`);
    enterMain();
});

// ---------------------------------------------------------------- events

document.addEventListener('click', (event) => {
    const target = event.target;
    if (recordingShortcut && !target.closest('#s-shortcut')) stopRecordingShortcut();
    const timer = target.closest('[data-timer]');
    if (timer) {
        event.stopPropagation();
        toggleTimer(timer.dataset.timer);
        return;
    }
    const tag = target.closest('[data-jira]');
    if (tag) {
        keitoBridge.jiraOpen(tag.dataset.jira);
        return;
    }
    const jItem = target.closest('.jira-item');
    if (jItem) {
        pickJira(+jItem.dataset.jidx);
        return;
    }
    if (!target.closest('#jira-combo')) closeJira();
    const day = target.closest('[data-day]');
    if (day) {
        selectDay(day.dataset.day);
        return;
    }
    const entry = target.closest('[data-entry]');
    if (entry && state.view === 'main') {
        const clickedEntry = state.entries.find((candidate) => candidate.id === entry.dataset.entry);
        if (clickedEntry && !clickedEntry.locked) openForm(clickedEntry);
        else if (clickedEntry) toast(clickedEntry.lockedReason || 'Deze registratie is vergrendeld.');
        return;
    }
    const wdBtn = target.closest('button[data-wd]');
    if (wdBtn) {
        const weekday = +wdBtn.dataset.wd;
        const current = new Set(state.prefs.workdays || [1, 2, 3, 4, 5]);
        current.has(weekday) ? current.delete(weekday) : current.add(weekday);
        setPref({ workdays: [...current].sort() });
        return;
    }
    const swatch = target.closest('button[data-accent]');
    if (swatch) {
        setAccent(swatch.dataset.accent || null);
        return;
    }
    const pref = target.closest('button[data-pref]');
    if (pref) {
        setPref({ [pref.dataset.pref]: pref.dataset.val });
        return;
    }
    if (!target.closest('.combo')) closeCombos();

    const action = target.closest('[data-act]')?.dataset.act;
    switch (action) {
        case 'goto-running': {
            const runningEntry = currentRunningEntry();
            if (!runningEntry) break;
            state.scrollToEntry = runningEntry.id;
            selectDay(runningEntry.spentDate);
            break;
        }
        case 'stop-running':
            stopRunning();
            break;
        case 'toggle-detach':
            keitoBridge.setWindowMode(state.windowMode === 'detached' ? 'attached' : 'detached');
            break;
        case 'prev-week':
            selectDay(addDays(state.selected, -7));
            break;
        case 'next-week':
            selectDay(addDays(state.selected, 7));
            break;
        case 'today':
            selectDay(todayIsoDate());
            break;
        case 'new':
            openForm(null);
            break;
        case 'cancel-form':
            closeForm();
            break;
        case 'delete':
            deleteEntry();
            break;
        case 'settings':
            openSettings();
            break;
        case 'retry-boot':
            boot();
            break;
        case 'enter-key':
            clearTimeout(bootRetryTimer);
            bootRetryTimer = null;
            show('setup');
            findElement('#setup-token').focus();
            break;
        case 'back':
            show('main');
            render();
            break;
        case 'open-web':
            keitoBridge.openWeb();
            break;
        case 'open-web-settings':
            keitoBridge.openWeb('/settings/developers');
            break;
        case 'quit':
            keitoBridge.quit();
            break;
        case 'jira-open':
            if (state.form?.jira) keitoBridge.jiraOpen(state.form.jira.key);
            break;
        case 'jira-unlink':
            setJiraIssue(null);
            findElement('#f-jira').focus();
            break;
        case 'jira-token-page':
            keitoBridge.jiraTokenPage();
            break;
        case 'update-check':
            checkUpdates();
            break;
        case 'update-install':
            keitoBridge.updateInstall();
            break;
        case 'test-meeting':
            run(keitoBridge.meetingTest()).catch(() => {});
            break;
        case 'record-shortcut':
            if (recordingShortcut) stopRecordingShortcut();
            else {
                recordingShortcut = true;
                renderShortcut();
            }
            break;
        case 'reset-shortcut':
            saveShortcut(state.prefs.shortcutDefault || 'CommandOrControl+Shift+K');
            break;
        case 'meeting-forget':
            setPref({ meetingDefaults: null });
            state.prefs.meetingDefaults = null;
            syncPrefControls();
            break;
        case 'test-nudge': {
            const type = target.closest('[data-act]').dataset.type;
            run(keitoBridge.nudgeTest(type)).catch(() => {});
            break;
        }
        case 'jira-logout':
            keitoBridge.jiraClear().then((result) => {
                if (result.ok) state.jira = result.data;
                state.jiraCache.clear();
                renderJiraSettings();
            });
            break;
        case 'logout':
            keitoBridge.authClear().then(() => {
                state.me = null;
                state.weeks.clear();
                state.entries = [];
                state.projects = [];
                state.tasks.clear();
                show('setup');
            });
            break;
    }
});

document.addEventListener('input', (event) => {
    if (event.target.id === 'accent-custom') setAccent(event.target.value.toLowerCase(), { live: true });
});

document.addEventListener('change', (event) => {
    const input = event.target.closest('input[data-pref]');
    if (input && input.type === 'checkbox') setPref({ [input.dataset.pref]: input.checked });
    else if (input && input.type === 'time' && /^\d{2}:\d{2}$/.test(input.value))
        setPref({ [input.dataset.pref]: input.value });
    const selectElement = event.target.closest('select[data-pref]');
    if (selectElement) setPref({ [selectElement.dataset.pref]: Number(selectElement.value) });
});

findElement('#entry-form').addEventListener('submit', (event) => {
    event.preventDefault();
    submitForm();
});
findElement('#f-duration').addEventListener('input', updateSubmitLabel);
findElement('#f-duration').addEventListener('blur', () => {
    const hours = parseDuration(findElement('#f-duration').value);
    if (hours !== null && !Number.isNaN(hours)) findElement('#f-duration').value = formatHours(hours);
    updateSubmitLabel();
});
findElement('#f-jira').addEventListener('focus', () => {
    closeCombos();
    searchJira();
});
findElement('#f-jira').addEventListener('input', () => {
    clearTimeout(jiraTimer);
    jiraTimer = setTimeout(searchJira, 250);
});
findElement('#f-jira').addEventListener('keydown', (event) => {
    const form = state.form;
    if (!form) return;
    const open = !findElement('#jira-list').hidden;
    const count = (form.jiraItems || []).length;
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
        event.preventDefault();
        if (!open) {
            searchJira();
            return;
        }
        form.jiraActive = ((form.jiraActive || 0) + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
        renderJira(findElement('#f-jira').value.trim());
    } else if (event.key === 'Enter' && open && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        if (count) pickJira(form.jiraActive || 0);
    } else if (event.key === 'Tab') {
        closeJira();
    }
});
findElement('#jira-list').addEventListener('mousedown', (event) => event.preventDefault());

document.addEventListener('keydown', (event) => {
    const inField = event.target.matches('input, textarea, select');

    if (state.meeting && !state.idle) {
        if (/^[1-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey) {
            const meetingAction = state.meeting.actions?.[+event.key - 1];
            if (meetingAction) {
                event.preventDefault();
                resolveMeetingAction(meetingAction.id);
            }
        } else if (event.key === 'Escape') {
            event.preventDefault();
            keitoBridge.hide(); // the question stays until answered or the meeting ends
        }
        return;
    }

    if (state.nudge && !state.idle) {
        if (/^[1-9]$/.test(event.key) && !event.metaKey && !event.ctrlKey) {
            const nudgeAction = state.nudge.actions?.[+event.key - 1];
            if (nudgeAction) {
                event.preventDefault();
                resolveNudge(nudgeAction.id);
            }
        } else if (event.key === 'Escape') {
            event.preventDefault();
            keitoBridge.hide();
        }
        return;
    }

    if (state.idle) {
        if (/^[1-4]$/.test(event.key) && !event.metaKey && !event.ctrlKey) {
            event.preventDefault();
            resolveIdle(['remove-continue', 'remove-stop', 'reassign', 'keep'][+event.key - 1]);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            keitoBridge.hide(); // question stays open until answered
        }
        return;
    }

    if (state.form && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'j') {
        event.preventDefault();
        focusJira();
        return;
    }

    if (event.key === 'Escape') {
        event.preventDefault();
        if (state.form && !findElement('#jira-list').hidden) {
            closeJira();
            return;
        }
        const openCombobox = state.form && comboboxes.find((combo) => combo.dismissable());
        if (openCombobox) {
            openCombobox.close();
            return;
        }
        if (state.form) {
            closeForm();
            return;
        }
        if (state.view === 'settings') {
            show('main');
            render();
            return;
        }
        keitoBridge.hide();
        return;
    }
    if (state.form && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        submitForm();
        return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w') {
        event.preventDefault();
        keitoBridge.hide(); // ⌘W closes the (detached) window; the menubar icon brings it back
        return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault();
        if (state.me) openSettings();
        return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'r') {
        event.preventDefault();
        invalidateWeeks();
        loadWeek();
        return;
    }

    if (inField || state.form || state.view !== 'main' || event.metaKey || event.ctrlKey || event.altKey) return;

    if (event.key === 'ArrowLeft') {
        event.preventDefault();
        selectDay(addDays(state.selected, event.shiftKey ? -7 : -1));
    } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        selectDay(addDays(state.selected, event.shiftKey ? 7 : 1));
    } else if (/^[1-7]$/.test(event.key)) selectDay(addDays(state.weekStart, +event.key - 1));
    else if (event.key.toLowerCase() === 't') selectDay(todayIsoDate());
    else if (event.key.toLowerCase() === 'n') {
        event.preventDefault();
        openForm(null);
    } else if (event.key.toLowerCase() === 's') stopRunning();
});

// ---------------------------------------------------------------- idle time

function formatAwayDuration(hours) {
    const mins = Math.max(1, Math.round(hours * 60));
    if (mins < 60) return `${mins} min`;
    const wholeHours = Math.floor(mins / 60),
        restMinutes = mins % 60;
    return restMinutes ? `${wholeHours} u ${restMinutes} min` : `${wholeHours} uur`;
}
const formatClock = (timestamp) => {
    const date = new Date(timestamp);
    return `${padZero(date.getHours())}:${padZero(date.getMinutes())}`;
};

function showIdle(pending) {
    if (!pending || !state.me) return;
    state.idle = pending;
    closeCombos();
    closeJira();
    findElement('#idle-dur').textContent = formatAwayDuration(pending.hours);
    document
        .querySelectorAll('.idle-dur')
        .forEach((element) => (element.textContent = formatAwayDuration(pending.hours)));
    findElement('#idle-range').textContent = `${formatClock(pending.from)} – ${formatClock(pending.to)}`;
    const proj = state.projectsById.get(state.entries.find((entry) => entry.id === pending.entryId)?.projectId);
    findElement('#idle-project').textContent = pending.projectName || proj?.name || 'Lopende timer';
    findElement('#idle-task').textContent = [pending.clientName || proj?.clientName, pending.taskName]
        .filter(Boolean)
        .join(' · ');
    document.querySelectorAll('[data-idle]').forEach((button) => (button.disabled = false));
    findElement('#view-idle').hidden = false;
}

function hideIdle() {
    state.idle = null;
    findElement('#view-idle').hidden = true;
}

async function resolveIdle(action) {
    const pending = state.idle;
    if (!pending || state.busy) return;
    state.busy = true;
    document.querySelectorAll('[data-idle]').forEach((button) => (button.disabled = true));
    const result = await keitoBridge.idleResolve(action);
    state.busy = false;
    hideIdle();
    invalidateWeeks();
    if (!result.ok) {
        toast(result.error.message, 'error');
        await loadWeek({ silent: true });
        return;
    }
    const away = formatAwayDuration(pending.hours);
    if (action === 'keep') toast('Timer loopt gewoon door');
    else if (action === 'remove-stop') toast(`${away} eraf gehaald, timer gestopt`);
    else if (action === 'remove-continue') toast(`${away} eraf gehaald`);
    if (state.view !== 'main') {
        show('main');
    }
    state.selected = todayIsoDate();
    state.weekStart = mondayOf(state.selected);
    await loadWeek({ silent: true });
    if (action === 'reassign') {
        openForm(null, { hours: pending.hours });
        findElement('#duration-hint').textContent =
            `Idle-tijd ${formatClock(pending.from)}–${formatClock(pending.to)}. Kies waar je mee bezig was.`;
    }
}

document.addEventListener(
    'click',
    (event) => {
        const button = event.target.closest('[data-idle]');
        if (button) {
            event.stopPropagation();
            resolveIdle(button.dataset.idle);
        }
    },
    true,
);

keitoBridge.on('idle', (pending) => showIdle(pending));

// ---------------------------------------------------------------- day reminders

const ICON_PLAYCIRCLE =
    '<svg viewBox="0 0 24 24" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l5.5-3.5z" fill="currentColor" stroke="none"/></svg>';
const ICON_HOURGLASS =
    '<svg viewBox="0 0 24 24" stroke-width="2"><path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9"/></svg>';

function greeting(name) {
    const hour = new Date().getHours();
    const salutation = hour < 12 ? 'Goedemorgen' : hour < 18 ? 'Goedemiddag' : 'Goedenavond';
    return name ? `${salutation}, ${name}` : salutation;
}

function showNudge(nudge) {
    if (!nudge || !state.me) return;
    const actions = [];
    if (nudge.type === 'start') {
        const project = nudge.suggest && state.projectsById.get(nudge.suggest.projectId);
        if (nudge.suggest && (project || !state.projects.length)) {
            const label = [nudge.suggest.projectName || project?.name, nudge.suggest.taskName]
                .filter(Boolean)
                .join(' · ');
            actions.push({ id: 'suggest', label: `Start ${label}${notesRequired() ? '…' : ''}`, primary: true });
        }
        actions.push({ id: 'new', label: 'Andere timer starten…', primary: !actions.length });
        actions.push({ id: 'snooze', label: 'Herinner me over 15 min' });
        actions.push({ id: 'dismiss', label: 'Vandaag niet meer vragen' });
        findElement('#nudge-mark').innerHTML = ICON_PLAYCIRCLE;
        findElement('#nudge-title').textContent = greeting(nudge.firstName);
        findElement('#nudge-text').textContent =
            nudge.total > 0
                ? `Er loopt nu geen timer (vandaag al ${formatHours(nudge.total)} geschreven).`
                : 'Je werkdag is begonnen, maar er loopt nog geen timer.';
        findElement('#nudge-progress').hidden = true;
    } else {
        const left = Math.max(0, nudge.minHours - nudge.total);
        actions.push({ id: 'fill', label: `Uren aanvullen (nog ${formatHours(left)})`, primary: true });
        actions.push({ id: 'review', label: 'Bekijk mijn dag' });
        actions.push({ id: 'snooze', label: 'Herinner me over 15 min' });
        actions.push({ id: 'dismiss', label: 'Klopt zo' });
        findElement('#nudge-mark').innerHTML = ICON_HOURGLASS;
        findElement('#nudge-title').textContent = `Je staat op ${formatHours(nudge.total)} vandaag`;
        findElement('#nudge-text').textContent =
            `Nog ${formatHours(left)} tot ${formatHours(nudge.minHours)}.${nudge.running ? ' Je timer loopt nog.' : ''} Even je uren nalopen?`;
        findElement('#nudge-progress').hidden = false;
        findElement('#nudge-fill').style.width = `${Math.min(100, (nudge.total / nudge.minHours) * 100)}%`;
        findElement('#nudge-have').textContent = formatHours(nudge.total);
        findElement('#nudge-goal').textContent = formatHours(nudge.minHours);
    }
    state.nudge = { ...nudge, actions };
    findElement('#nudge-actions').innerHTML = actions
        .map(
            (nudgeAction, index) =>
                `<button class="${nudgeAction.primary ? 'primary-btn' : 'ghost-btn'}" data-nudge="${nudgeAction.id}"><span class="label">${escapeHtml(nudgeAction.label)}</span> <kbd>${index + 1}</kbd></button>`,
        )
        .join('');
    closeCombos();
    closeJira();
    findElement('#view-nudge').hidden = false;
}

function hideNudge() {
    state.nudge = null;
    findElement('#view-nudge').hidden = true;
}

async function resolveNudge(id) {
    const nudge = state.nudge;
    if (!nudge || state.busy) return;
    hideNudge();
    // Main only needs to know: snooze, or answered.
    await keitoBridge.nudgeResolve(id === 'snooze' ? 'snooze' : id === 'dismiss' ? 'dismiss' : 'act');
    if (id === 'snooze') {
        toast('Ik herinner je over 15 minuten');
        keitoBridge.hide();
        return;
    }
    if (id === 'dismiss') {
        if (nudge.type === 'start') keitoBridge.hide();
        return;
    }

    if (state.view !== 'main') show('main');
    state.selected = todayIsoDate();
    state.weekStart = mondayOf(state.selected);
    invalidateWeeks();
    await loadWeek({ silent: true });

    if (id === 'suggest' && nudge.suggest && notesRequired()) {
        // A note or Jira ticket is required: open the form with project and task filled in.
        await openForm(null, { projectId: nudge.suggest.projectId, taskId: nudge.suggest.taskId });
        findElement('#duration-hint').textContent = state.jira.configured
            ? 'Kies een Jira-ticket of vul een notitie in, en druk op ⌘↵ om de timer te starten.'
            : 'Vul een notitie in en druk op ⌘↵ om de timer te starten.';
    } else if (id === 'suggest' && nudge.suggest) {
        state.busy = true;
        try {
            await run(
                keitoBridge.create({
                    project_id: nudge.suggest.projectId,
                    task_id: nudge.suggest.taskId,
                    spent_date: todayIsoDate(),
                    notes: '',
                    is_running: true,
                    replace_running: true,
                }),
            );
            toast(`Timer gestart: ${nudge.suggest.projectName || 'project'}`);
            warnAboutBudget(nudge.suggest.projectId, nudge.suggest.projectName);
            invalidateWeeks();
            await loadWeek({ silent: true });
        } catch {
            /* toast shown */
        } finally {
            state.busy = false;
        }
    } else if (id === 'new') {
        openForm(null);
    } else if (id === 'fill') {
        const left = Math.max(0, nudge.minHours - nudge.total);
        await openForm(null, { hours: left });
        findElement('#duration-hint').textContent =
            `Ingevuld: wat er nog ontbreekt tot ${formatHours(nudge.minHours)}. Pas gerust aan.`;
    }
}

document.addEventListener(
    'click',
    (event) => {
        const button = event.target.closest('[data-nudge]');
        if (button) {
            event.stopPropagation();
            resolveNudge(button.dataset.nudge);
        }
    },
    true,
);

keitoBridge.on('nudge', (nudge) => showNudge(nudge));

// ---------------------------------------------------------------- budgets
//
// Keito decides who sees budgets (see main.js). We only show what comes back.

const budgetCache = { enabled: true, access: 'unknown', byProject: new Map() };

async function loadBudgets(force = false) {
    const result = await keitoBridge.budgets(force === true);
    if (!result.ok) return;
    budgetCache.enabled = result.data.enabled;
    budgetCache.access = result.data.access;
    budgetCache.byProject = new Map(Object.entries(result.data.budgets));
}

async function budgetFor(projectId) {
    if (!projectId || !budgetCache.enabled) return null;
    if (budgetCache.byProject.has(projectId)) return budgetCache.byProject.get(projectId);
    if (budgetCache.access === 'yes') return null; // the report covers every budget you may see
    const result = await keitoBridge.budget(projectId);
    const budget = result.ok ? result.data : null;
    if (budget) budgetCache.byProject.set(projectId, budget);
    return budget;
}

function budgetLevel(budget) {
    if (budget.percent >= 100) return 'over';
    if (budget.percent >= (state.prefs.budgetWarnPercent || 80)) return 'warn';
    return 'ok';
}

function formatBudgetAmount(value, budget) {
    if (budget.unit === 'hours') return `${formatHours(Math.abs(value))} uur`;
    return new Intl.NumberFormat('nl-NL', {
        style: 'currency',
        currency: budget.currency || 'EUR',
        maximumFractionDigits: 0,
    }).format(Math.abs(value));
}

function budgetSentence(budget) {
    const percentage = Math.round(budget.percent);
    const period = budget.isMonthly ? ' deze maand' : '';
    if (budget.percent >= 100)
        return `Over budget${period}: ${percentage}% · ${formatBudgetAmount(budget.spent - budget.budget, budget)} eroverheen`;
    return `Budget${period}: ${percentage}% gebruikt · nog ${formatBudgetAmount(budget.remaining, budget)}`;
}

async function renderProjectBudget(projectId) {
    const meter = findElement('#project-budget');
    meter.hidden = true;
    if (!projectId) return;
    const budget = await budgetFor(projectId);
    if (!budget || !state.form || state.form.projectId !== projectId) return;
    meter.className = `budget-meter ${budgetLevel(budget)}`;
    findElement('#project-budget-fill').style.width = `${Math.min(100, Math.max(0, budget.percent))}%`;
    findElement('#project-budget-text').textContent = budgetSentence(budget);
    meter.hidden = false;
}

async function warnAboutBudget(projectId, projectName) {
    const budget = await budgetFor(projectId);
    if (!budget || budgetLevel(budget) === 'ok') return;
    const name = projectName || state.projectsById.get(projectId)?.name || 'Dit project';
    const percentage = Math.round(budget.percent);
    toast(
        budget.percent >= 100
            ? `Let op: ${name} zit over budget (${percentage}%)`
            : `Let op: ${name} zit op ${percentage}% van het budget`,
        'warn',
    );
}

function budgetBadgeHtml(projectId) {
    const budget = budgetCache.enabled ? budgetCache.byProject.get(projectId) : null;
    if (!budget) return '';
    const level = budgetLevel(budget);
    if (level === 'ok') return '';
    return `<span class="budget-badge ${level}" title="${escapeHtml(budgetSentence(budget))}">${Math.round(budget.percent)}%</span>`;
}

// ---------------------------------------------------------------- meetings

const ICON_VIDEO =
    '<svg viewBox="0 0 24 24" stroke-width="2"><rect x="3" y="6" width="13" height="12" rx="2.5"/><path d="m16 10.5 5-3v9l-5-3z"/></svg>';
const ICON_CHECK_CIRCLE =
    '<svg viewBox="0 0 24 24" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.8 2.8L16.5 9.5"/></svg>';

function meetingLabel(meeting) {
    return meeting.title || meeting.source;
}

function showMeeting(pending) {
    if (!pending || !state.me) return;
    const { meeting } = pending;
    const actions = [];
    findElement('#meeting-name').textContent = meetingLabel(meeting);
    const sourceParts = meeting.title ? [meeting.source] : [];
    if (meeting.appName && meeting.appName !== meeting.source) sourceParts.push(meeting.appName);
    const note = findElement('#meeting-note');

    if (pending.phase === 'start') {
        findElement('#meeting-mark').innerHTML = ICON_VIDEO;
        findElement('#meeting-title').textContent = 'Het lijkt erop dat je in een meeting zit';
        findElement('#meeting-text').textContent = 'Wil je deze apart tracken?';
        sourceParts.push(`sinds ${formatClock(meeting.startedAt)}`);
        const defaults = pending.defaults;
        if (defaults) {
            const label = [defaults.projectName, defaults.taskName].filter(Boolean).join(' · ') || 'meetingproject';
            actions.push({ id: 'track', label: `Start meetingtimer · ${label}`, primary: true });
        }
        actions.push({
            id: 'choose',
            label: defaults ? 'Ander project kiezen…' : 'Kies project en start timer…',
            primary: !defaults,
        });
        if (pending.running) {
            actions.push({ id: 'ignore', label: `Hoort bij ${pending.running.projectName || 'mijn huidige timer'}` });
        }
        actions.push({ id: 'ignore', label: 'Niet tracken' });
        note.hidden = !pending.running;
        if (pending.running)
            note.textContent = `Je timer voor ${pending.running.projectName || 'je huidige werk'} pauzeert zolang de meeting loopt.`;
    } else {
        findElement('#meeting-mark').innerHTML = ICON_CHECK_CIRCLE;
        findElement('#meeting-title').textContent = 'Meeting afgelopen';
        findElement('#meeting-text').textContent = `Je meetingtimer liep ${formatAwayDuration(pending.minutes / 60)}.`;
        if (pending.previous) {
            actions.push({
                id: 'stop-resume',
                label: `Stop en hervat ${pending.previous.projectName || 'vorige timer'}`,
                primary: true,
            });
            actions.push({ id: 'stop', label: 'Alleen meetingtimer stoppen' });
        } else {
            actions.push({ id: 'stop', label: 'Stop meetingtimer', primary: true });
        }
        actions.push({ id: 'keep', label: 'Laat doorlopen' });
        note.hidden = true;
    }
    findElement('#meeting-source').textContent = sourceParts.join(' · ');

    state.meeting = { ...pending, actions };
    findElement('#meeting-actions').innerHTML = actions
        .map(
            (meetingAction, index) =>
                `<button class="${meetingAction.primary ? 'primary-btn' : 'ghost-btn'}" data-meeting="${index}"><span class="label">${escapeHtml(meetingAction.label)}</span> <kbd>${index + 1}</kbd></button>`,
        )
        .join('');
    closeCombos();
    closeJira();
    findElement('#view-meeting').hidden = false;
}

function hideMeeting() {
    state.meeting = null;
    findElement('#view-meeting').hidden = true;
}

async function resolveMeetingAction(actionId) {
    const pending = state.meeting;
    if (!pending || state.busy) return;
    hideMeeting();

    if (actionId === 'choose') {
        // The form creates the meeting timer; submitForm() links it to the meeting.
        if (state.view !== 'main') show('main');
        state.selected = todayIsoDate();
        state.weekStart = mondayOf(state.selected);
        await openForm(null, {
            notes: pending.meeting.title
                ? `${pending.meeting.title} · ${pending.meeting.source}`
                : pending.meeting.source,
        });
        state.meetingContext = pending;
        findElement('#duration-hint').textContent =
            'Leeg laten: de meetingtimer start nu en je huidige timer pauzeert.';
        return;
    }

    state.busy = true;
    const payload = actionId === 'track' ? pending.defaults : undefined;
    const result = await keitoBridge.meetingResolve(actionId, payload);
    state.busy = false;
    if (!result.ok) {
        toast(result.error.message, 'error');
        return;
    }
    if (result.data?.test) {
        toast('Dit was een voorbeeld — er is niets veranderd');
        return;
    }
    const messages = {
        track: 'Meetingtimer gestart',
        'stop-resume': `Meetingtimer gestopt, ${pending.previous?.projectName || 'vorige timer'} loopt weer`,
        stop: 'Meetingtimer gestopt',
    };
    if (messages[actionId]) toast(messages[actionId]);
    if (actionId === 'track') warnAboutBudget(pending.defaults?.projectId, pending.defaults?.projectName);
    if (actionId === 'stop-resume' && pending.previous)
        warnAboutBudget(pending.previous.projectId, pending.previous.projectName);
    if (actionId === 'keep' || actionId === 'ignore') keitoBridge.hide();
    if (state.view !== 'main') show('main');
    state.selected = todayIsoDate();
    state.weekStart = mondayOf(state.selected);
    invalidateWeeks();
    await loadWeek({ silent: true });
}

document.addEventListener(
    'click',
    (event) => {
        const button = event.target.closest('[data-meeting]');
        if (!button || !state.meeting) return;
        event.stopPropagation();
        const meetingAction = state.meeting.actions[+button.dataset.meeting];
        if (meetingAction) resolveMeetingAction(meetingAction.id);
    },
    true,
);

keitoBridge.on('meeting', (pending) => (pending ? showMeeting(pending) : hideMeeting()));

// ---------------------------------------------------------------- updates

function renderUpdate(updateInfo) {
    if (!updateInfo) return;
    state.update = updateInfo;
    findElement('#update-banner').hidden = updateInfo.state !== 'ready';
    findElement('#update-version').textContent = updateInfo.version || '';
    findElement('#s-version').textContent = updateInfo.current ? `v${updateInfo.current}` : '';
    const updateButton = findElement('#btn-update');
    const label =
        {
            checking: 'Controleren…',
            downloading: `Versie ${updateInfo.version} downloaden…`,
            ready: `Versie ${updateInfo.version} klaar`,
            none: 'Je hebt de nieuwste versie',
            error: updateInfo.error || 'Controleren mislukte',
            unavailable: 'Updates werken alleen in de geïnstalleerde app',
        }[updateInfo.state] || '';
    findElement('#s-update').textContent = label;
    updateButton.textContent = updateInfo.state === 'ready' ? 'Herstart nu' : 'Controleer op updates';
    updateButton.dataset.act = updateInfo.state === 'ready' ? 'update-install' : 'update-check';
    updateButton.hidden =
        updateInfo.state === 'checking' || updateInfo.state === 'downloading' || updateInfo.state === 'unavailable';
}

async function checkUpdates() {
    renderUpdate({ ...(state.update || {}), state: 'checking' });
    const result = await keitoBridge.updateCheck();
    if (result.ok) renderUpdate(result.data);
}

keitoBridge.on('update', (updateInfo) => renderUpdate(updateInfo));
keitoBridge.updateStatus().then((result) => result.ok && renderUpdate(result.data));

// ---------------------------------------------------------------- window mode (menubar ↔ losgemaakt)

function applyWindowModeUi(mode) {
    state.windowMode = mode;
    const detached = mode === 'detached';
    document.body.classList.toggle('detached', detached);
    // SVG elements have no .hidden property: toggle the attribute itself.
    findElement('#icon-detach').toggleAttribute('hidden', detached);
    findElement('#icon-attach').toggleAttribute('hidden', !detached);
    const label = detached ? 'Terugzetten in menubalk' : 'Losmaken van menubalk';
    findElement('#btn-detach').title = label;
    findElement('#btn-detach').setAttribute('aria-label', label);
}

keitoBridge.on('window:mode', (mode) => applyWindowModeUi(mode));
keitoBridge.windowMode().then((result) => result.ok && applyWindowModeUi(result.data));

// Settings changed from the menubar menu (e.g. "Altijd bovenop").
keitoBridge.on('prefs:changed', async () => {
    const result = await keitoBridge.prefsGet();
    if (!result.ok) return;
    Object.assign(state.prefs, result.data);
    syncPrefControls();
});

// Window re-opened from the menubar: refresh, and follow "today" across midnight.
keitoBridge.on('window:shown', () => {
    applyFestive();
    if (bootRetryTimer) boot(); // you're looking at it: try again now
    if (!state.me) return;
    showPendingQuestions();
    const today = todayIsoDate();
    if (state.lastSeenToday !== today) {
        if (state.selected === state.lastSeenToday) {
            state.selected = today;
            state.weekStart = mondayOf(today);
        }
        state.lastSeenToday = today;
    }
    if (state.view === 'main' && !state.form) {
        invalidateWeeks();
        loadWeek({ silent: true });
        loadProjects().catch(() => {});
        loadBudgets().then(render);
    }
});
keitoBridge.on('data:changed', () => {
    invalidateWeeks();
    if (state.me) loadWeek({ silent: true });
});
keitoBridge.on('nav', (where) => {
    if (where === 'settings' && state.me) {
        closeForm();
        openSettings();
    }
});

// If the main process is blocked (usually a macOS keychain prompt after an update), say so.
setTimeout(() => {
    const waiting = state.view === 'loading' && findElement('#loading-problem').hidden;
    if (waiting) findElement('#loading-hint').hidden = false;
}, 4000);

boot();
