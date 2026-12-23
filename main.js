const {
    app,
    BrowserWindow,
    Tray,
    Menu,
    ipcMain,
    nativeImage,
    screen,
    safeStorage,
    shell,
    globalShortcut,
    nativeTheme,
    powerMonitor,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { KeitoApi, KeitoError, WEB_URL } = require('./src/keito-api');
const { JiraApi, JiraError, normalizeSite } = require('./src/jira-api');
const { MeetingDetector } = require('./src/meeting-detector');

// electron-updater is optional in development (npm start works without it).
let autoUpdater = null;
try {
    ({ autoUpdater } = require('electron-updater'));
} catch {
    /* not installed */
}

const WIN_W = 400;
const WIN_H = 620;
const DEFAULT_SHORTCUT = 'CommandOrControl+Shift+K';
const isMac = process.platform === 'darwin';
const IDLE_CHOICES = [5, 10, 15, 20, 30, 60];
const MIN_HOURS_CHOICES = [4, 5, 6, 7, 7.5, 8];
const MEETING_DELAY_CHOICES = [1, 2, 3, 5];
const BUDGET_WARN_CHOICES = [70, 80, 90];
const SNOOZE_MS = 15 * 60e3;

let tray = null;
let win = null;
let quitting = false; // set on before-quit: only then may the window actually close
let api = null;
let me = null;
let running = null; // { entry, fetchedAt }
let trayTicker = null;
let runningPoll = null;
let idlePoll = null;
let reminderPoll = null;

// ---------------------------------------------------------------- config

const configPath = () => path.join(app.getPath('userData'), 'config.json');

function readConfig() {
    try {
        return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    } catch {
        return {};
    }
}
function writeConfig(config) {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    // Write next to it and swap: a shutdown halfway must never leave a broken file, because
    // that reads as an empty config and the API key would be gone.
    const temporaryPath = `${configPath()}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(config, null, 2), { mode: 0o600, flush: true });
    fs.renameSync(temporaryPath, configPath());
}
function prefs() {
    const config = readConfig();
    return {
        timeFormat: config.timeFormat || 'hm',
        trayShowsToday: config.trayShowsToday !== false,
        accent: config.accent || null,
        idleEnabled: config.idleEnabled !== false,
        idleMinutes: IDLE_CHOICES.includes(config.idleMinutes) ? config.idleMinutes : 10,
        remindStart: config.remindStart !== false,
        remindStartTime: validTime(config.remindStartTime) ? config.remindStartTime : '09:15',
        remindEnd: config.remindEnd !== false,
        remindEndTime: validTime(config.remindEndTime) ? config.remindEndTime : '16:45',
        remindMinHours: MIN_HOURS_CHOICES.includes(config.remindMinHours) ? config.remindMinHours : 6,
        workdays: Array.isArray(config.workdays)
            ? config.workdays.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
            : [1, 2, 3, 4, 5],
        meetingEnabled: config.meetingEnabled !== false,
        meetingDelayMinutes: MEETING_DELAY_CHOICES.includes(config.meetingDelayMinutes)
            ? config.meetingDelayMinutes
            : 1,
        budgetEnabled: config.budgetEnabled !== false,
        festiveEnabled: config.festiveEnabled !== false,
        detachedOnTop: config.detachedOnTop === true,
        requireNoteOrTicket: config.requireNoteOrTicket !== false,
        budgetWarnPercent: BUDGET_WARN_CHOICES.includes(config.budgetWarnPercent) ? config.budgetWarnPercent : 80,
        shortcut:
            typeof config.shortcut === 'string' && (config.shortcut === '' || validShortcut(config.shortcut))
                ? config.shortcut // '' means: no shortcut at all
                : DEFAULT_SHORTCUT,
    };
}
function validTime(time) {
    return typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
}

const SHORTCUT_MODIFIERS = [
    'Command',
    'Cmd',
    'Control',
    'Ctrl',
    'CommandOrControl',
    'CmdOrCtrl',
    'Alt',
    'Option',
    'AltGr',
    'Shift',
    'Super',
    'Meta',
];
const SHORTCUT_KEY =
    /^(?:[0-9A-Z]|F(?:[1-9]|1\d|2[0-4])|Space|Tab|Backspace|Delete|Insert|Return|Up|Down|Left|Right|Home|End|PageUp|PageDown|Plus|[,./\\[\]`'";=-])$/;

/** An accelerator Electron understands, with at least one modifier that isn't Shift. */
function validShortcut(accelerator) {
    if (typeof accelerator !== 'string' || !accelerator) return false;
    const parts = accelerator.split('+');
    const key = parts.pop();
    if (!parts.length || !parts.every((part) => SHORTCUT_MODIFIERS.includes(part))) return false;
    if (!parts.some((part) => part !== 'Shift')) return false; // Shift+K alone fires while you type
    return SHORTCUT_KEY.test(key);
}

/** Null when no key was ever saved; throws when there is one but the keychain won't open it. */
function loadCredentials() {
    const envToken = process.env.KEITO_API_KEY;
    const envAccount = process.env.KEITO_ACCOUNT_ID;
    if (envToken && envAccount) return { token: envToken.trim(), accountId: envAccount.trim() };
    const config = readConfig();
    if (!config.token || !config.accountId) return null;
    try {
        const token = config.tokenEncrypted
            ? safeStorage.decryptString(Buffer.from(config.token, 'base64'))
            : config.token;
        return { token, accountId: config.accountId };
    } catch {
        throw new KeitoError(
            'keychain',
            'Keito Bar kan je opgeslagen API key niet uit de macOS-sleutelhanger lezen. Kies Altijd toestaan als macOS erom vraagt.',
        );
    }
}

function saveCredentials(token, accountId) {
    const config = readConfig();
    if (safeStorage.isEncryptionAvailable()) {
        config.token = safeStorage.encryptString(token).toString('base64');
        config.tokenEncrypted = true;
    } else {
        config.token = token;
        config.tokenEncrypted = false;
    }
    config.accountId = accountId;
    writeConfig(config);
}

function clearCredentials() {
    const config = readConfig();
    delete config.token;
    delete config.tokenEncrypted;
    delete config.accountId;
    writeConfig(config);
    api = null;
    me = null;
    running = null;
    resetBudgets();
    updateTray();
}

// ---------------------------------------------------------------- jira

let jira = null;
let jiraMe = null;

const encrypt = (plainText) =>
    safeStorage.isEncryptionAvailable()
        ? { value: safeStorage.encryptString(plainText).toString('base64'), encrypted: true }
        : { value: plainText, encrypted: false };
const decrypt = (stored, encrypted) => (encrypted ? safeStorage.decryptString(Buffer.from(stored, 'base64')) : stored);

function loadJira() {
    const jiraConfig = readConfig().jira;
    if (!jiraConfig?.site || !jiraConfig?.email || !jiraConfig?.token) return null;
    try {
        return new JiraApi({
            site: jiraConfig.site,
            email: jiraConfig.email,
            token: decrypt(jiraConfig.token, jiraConfig.tokenEncrypted),
        });
    } catch {
        return null;
    }
}

function jiraStatus() {
    const jiraConfig = readConfig().jira;
    return { configured: !!jira, site: jiraConfig?.site, email: jiraConfig?.email, name: jiraMe?.name };
}

async function connect(creds) {
    const client = new KeitoApi(creds);
    const identity = await client.me();
    api = client;
    me = identity;
    resetBudgets();
    return identity;
}

// ---------------------------------------------------------------- tray

function formatHours(hours) {
    if (prefs().timeFormat === 'decimal') return hours.toFixed(2);
    const mins = Math.max(0, Math.round(hours * 60));
    return `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`;
}

// ---- Live duration of a running timer
//
// Keito's `hours` on a running entry does not track the running segment live (it was seen to
// return the time before the timer started), so we count from `timer_started_at` instead:
//   live = base + (now - timerStartedAt)
// Whether `hours` already includes the running segment is learned from two fetches of the same
// segment, and remembered. Until then we assume it does not (matches what we observed).

const seenRunning = new Map(); // entryId -> { startMs, hours, at, liveStartMs, liveBaseHours }
let hoursIncludeRunning; // true | false | undefined — loaded from config once the app is ready

function learnHoursModel(value) {
    if (hoursIncludeRunning === value) return;
    hoursIncludeRunning = value;
    const config = readConfig();
    config.hoursIncludeRunning = value;
    writeConfig(config);
}

/** Adds liveStartMs + liveBaseHours to a running entry so everyone can compute the live duration. */
function annotateRunning(entry, fetchedAt) {
    if (!entry || !entry.isRunning) return entry;
    const prev = seenRunning.get(entry.id);
    const startMs = entry.timerStartedAt ? Date.parse(entry.timerStartedAt) : NaN;

    if (!Number.isFinite(startMs) || startMs > fetchedAt + 120e3) {
        // No usable start time: keep counting from when we first saw this run.
        if (prev && Math.abs(prev.hours - entry.hours) < 1 / 120)
            Object.assign(entry, { liveStartMs: prev.liveStartMs, liveBaseHours: prev.liveBaseHours });
        else Object.assign(entry, { liveStartMs: fetchedAt, liveBaseHours: entry.hours });
        seenRunning.set(entry.id, {
            startMs: NaN,
            hours: entry.hours,
            at: fetchedAt,
            liveStartMs: entry.liveStartMs,
            liveBaseHours: entry.liveBaseHours,
        });
        return entry;
    }

    const segment = Math.max(0, (fetchedAt - startMs) / 3.6e6);
    if (entry.hours < segment - 1 / 60) learnHoursModel(false); // can't include it if it's smaller
    if (prev && prev.startMs === startMs && fetchedAt - prev.at > 90e3) {
        const elapsedHours = (fetchedAt - prev.at) / 3.6e6;
        const hoursDelta = entry.hours - prev.hours;
        if (hoursDelta > elapsedHours * 0.5) learnHoursModel(true);
        else if (Math.abs(hoursDelta) < 1 / 120) learnHoursModel(false);
    }
    const base = hoursIncludeRunning === true ? Math.max(0, entry.hours - segment) : entry.hours;
    Object.assign(entry, { liveStartMs: startMs, liveBaseHours: base });
    seenRunning.set(entry.id, {
        startMs,
        hours: entry.hours,
        at: fetchedAt,
        liveStartMs: startMs,
        liveBaseHours: base,
    });
    return entry;
}

function liveHours(runningState) {
    const entry = runningState.entry;
    if (entry.liveStartMs) return entry.liveBaseHours + Math.max(0, Date.now() - entry.liveStartMs) / 3.6e6;
    return entry.hours + (Date.now() - runningState.fetchedAt) / 3.6e6;
}

let todayTotal = null; // hours of today's stopped entries, pushed by the renderer

// Idle is a template image, so macOS tints it like every other menu bar icon. A running
// timer keeps its own green and its hand ticks on once a second: the colour makes it easy
// to find, the movement is what says time is being counted. The trade-off of a coloured
// icon is that it no longer inverts while the menu bar item is highlighted.
const TRAY_FRAMES = 12; // must match FRAMES in build/make-icons.js
const trayImages = new Map(); // decoding the same PNGs once a second would be wasteful
let trayFrame = 0;
let trayAnimation = null;

function icon(isRunning) {
    const file = isRunning ? `trayRunning-${trayFrame}.png` : 'trayTemplate.png';
    let image = trayImages.get(file);
    if (!image) {
        image = nativeImage.createFromPath(path.join(__dirname, 'assets', file));
        image.setTemplateImage(!isRunning);
        trayImages.set(file, image);
    }
    return image;
}

function tickTrayFrame() {
    if (!tray) return;
    trayFrame = (trayFrame + 1) % TRAY_FRAMES;
    tray.setImage(icon(true));
}

function updateTray() {
    if (!tray) return;
    const isRunning = !!running;
    // The hand only moves while something is being timed; idle costs no timer at all.
    if (isRunning && !trayAnimation) trayAnimation = setInterval(tickTrayFrame, 1000);
    else if (!isRunning && trayAnimation) {
        clearInterval(trayAnimation);
        trayAnimation = null;
        trayFrame = 0;
    }
    tray.setImage(icon(isRunning));
    let title = '';
    if (isRunning) title = ` ${formatHours(liveHours(running))}`;
    else if (todayTotal !== null && prefs().trayShowsToday && api) title = ` ${formatHours(todayTotal)}`;
    if (isMac) tray.setTitle(title, { fontType: 'monospacedDigit' });
    const project = running?.entry.projectName;
    tray.setToolTip(
        idlePending
            ? 'Keito · je was even weg — klik om de idle-tijd te verwerken'
            : meetingPending
              ? 'Keito · meeting herkend — klik om te kiezen'
              : isRunning
                ? `Keito · ${project || 'timer loopt'} · ${formatHours(liveHours(running))}`
                : 'Keito',
    );
}

async function refreshRunning() {
    if (!api || !me) return;
    try {
        const list = await api.running(me.userId);
        const at = Date.now();
        running = list[0] ? { entry: annotateRunning(list[0], at), fetchedAt: at } : null;
    } catch {
        // Keep the last known state when offline.
    }
    updateTray();
}

function setRunningFromEntries(entries, fetchedAt) {
    const runningEntry = entries.find((entry) => entry.isRunning);
    if (runningEntry) running = { entry: runningEntry, fetchedAt };
    updateTray();
}

function buildContextMenu() {
    return Menu.buildFromTemplate([
        {
            label: 'Open Keito Bar',
            ...(prefs().shortcut ? { accelerator: prefs().shortcut } : {}),
            click: () => showWindow(),
        },
        { label: 'Open Keito in browser', click: () => shell.openExternal(WEB_URL) },
        { type: 'separator' },
        ...(running
            ? [
                  {
                      label: 'Stop timer',
                      click: async () => {
                          try {
                              await api.stop(running.entry.id);
                          } catch {}
                          await refreshRunning();
                          send('data:changed');
                      },
                  },
              ]
            : []),
        ...(update.state === 'ready'
            ? [
                  {
                      label: `Herstart om bij te werken naar ${update.version}`,
                      click: () => autoUpdater.quitAndInstall(false, true),
                  },
              ]
            : []),
        windowMode() === 'detached'
            ? { label: 'Terugzetten in menubalk', click: () => applyWindowMode('attached') }
            : { label: 'Losmaken van menubalk', click: () => applyWindowMode('detached') },
        ...(windowMode() === 'detached'
            ? [
                  {
                      label: 'Altijd bovenop',
                      type: 'checkbox',
                      checked: prefs().detachedOnTop,
                      click: (item) => {
                          const config = readConfig();
                          config.detachedOnTop = item.checked;
                          writeConfig(config);
                          win.setAlwaysOnTop(item.checked);
                          send('prefs:changed');
                      },
                  },
              ]
            : []),
        { type: 'separator' },
        {
            label: 'Instellingen…',
            click: () => {
                showWindow();
                send('nav', 'settings');
            },
        },
        { type: 'separator' },
        { label: 'Stoppen', accelerator: 'CommandOrControl+Q', click: () => app.quit() },
    ]);
}

// ---------------------------------------------------------------- idle detection
//
// While a timer runs we watch the system idle time (no mouse/keyboard), screen lock and sleep.
// When the user comes back after at least `idleMinutes`, the popover opens with the choice to
// remove that time, book it elsewhere, or keep it — like Harvest.

let awaySince = null; // ms timestamp the user went away
let idlePending = null; // { entryId, projectName, taskName, from, to, hours }

function markAway(at) {
    if (!running || !prefs().idleEnabled) return;
    awaySince = awaySince ? Math.min(awaySince, at) : at;
}

function checkIdle() {
    // In a call you don't touch mouse or keyboard, but you're not away.
    if (!running || !prefs().idleEnabled || meetingDetector?.inCall) {
        awaySince = null;
        return;
    }
    const idleSec = powerMonitor.getSystemIdleTime();
    const thresholdSec = prefs().idleMinutes * 60;
    if (idleSec >= thresholdSec) {
        markAway(Date.now() - idleSec * 1000);
    } else if (awaySince && idleSec < 20 && powerMonitor.getSystemIdleState(1) !== 'locked') {
        const from = awaySince;
        awaySince = null;
        userReturned(from, Date.now() - idleSec * 1000);
    }
}

async function userReturned(from, to) {
    if (idlePending) return; // one question at a time
    if ((to - from) / 60000 < prefs().idleMinutes) return;
    await refreshRunning();
    if (!running) return; // timer was stopped elsewhere meanwhile
    const started = running.entry.timerStartedAt ? Date.parse(running.entry.timerStartedAt) : NaN;
    if (Number.isFinite(started) && started > from) from = started; // timer started while away
    const hours = Math.min((to - from) / 3.6e6, liveHours(running));
    if (hours * 60 < prefs().idleMinutes) return;
    idlePending = {
        entryId: running.entry.id,
        projectName: running.entry.projectName,
        clientName: running.entry.clientName,
        taskName: running.entry.taskName,
        spentDate: running.entry.spentDate,
        from,
        to,
        hours,
    };
    updateTray();
    ask('idle', idlePending);
}

async function resolveIdle(action) {
    const pending = idlePending;
    if (!pending) return { action: 'none' };
    const client = requireApi();
    if (action === 'keep') {
        idlePending = null;
        updateTray();
        return { action };
    }
    if (!['remove-continue', 'remove-stop', 'reassign'].includes(action))
        throw new KeitoError('validation', 'Onbekende keuze.');

    // Stop to freeze the hours, take the idle time off, restart if we keep going. The question may
    // have waited for a form: if another timer was started there, leave that one running.
    await refreshRunning();
    const stillRunning = running?.entry.id === pending.entryId;
    const stopped = stillRunning
        ? await client.stop(pending.entryId)
        : (await client.entries({ userId: me.userId, from: pending.spentDate, to: pending.spentDate })).find(
              (entry) => entry.id === pending.entryId,
          );
    if (!stopped) {
        idlePending = null;
        updateTray();
        throw new KeitoError('not_found', 'Deze registratie bestaat niet meer in Keito.');
    }
    const keepGoing = stillRunning && action !== 'remove-stop';
    let updateError = null;
    try {
        const hours = Math.max(0, Math.round((stopped.hours - pending.hours) * 10000) / 10000);
        await client.update(pending.entryId, { hours });
    } catch (error) {
        updateError = error;
    } finally {
        if (keepGoing) await client.restart(pending.entryId).catch(() => {});
    }
    idlePending = null;
    running = null;
    await refreshRunning();
    if (updateError)
        throw new KeitoError(
            updateError.kind || 'unknown',
            `Idle-tijd kon niet worden afgehaald: ${updateError.message}`,
        );
    return { action, hours: pending.hours, from: pending.from, to: pending.to };
}

// ---------------------------------------------------------------- day reminders
//
// Start: on a workday after `remindStartTime`, no timer running → offer to start one.
// End:   after `remindEndTime`, today's total below `remindMinHours` → offer to fill in hours.
// Both wait until you're actually at the computer, show once a day, and can be snoozed 15 min.

let nudgePending = null; // { type: 'start'|'end', ... }

const padZero = (number) => String(number).padStart(2, '0');
function toLocalIsoDate(date = new Date()) {
    return `${date.getFullYear()}-${padZero(date.getMonth() + 1)}-${padZero(date.getDate())}`;
}
const minutesOf = (time) => {
    const [hours, minutes] = time.split(':').map(Number);
    return hours * 60 + minutes;
};

function reminderState() {
    const state = readConfig().reminderState;
    return state && state.date === toLocalIsoDate() ? state : { date: toLocalIsoDate() };
}
function saveReminderState(state) {
    const config = readConfig();
    config.reminderState = state;
    writeConfig(config);
}

async function todaysEntries() {
    const today = toLocalIsoDate();
    const entries = await api.entries({ userId: me.userId, from: today, to: today });
    const at = Date.now();
    entries.forEach((entry) => annotateRunning(entry, at));
    return entries;
}
const totalOf = (entries) =>
    entries.reduce(
        (total, entry) => total + (entry.isRunning ? liveHours({ entry: entry, fetchedAt: Date.now() }) : entry.hours),
        0,
    );

async function lastUsedEntry() {
    const from = new Date();
    from.setDate(from.getDate() - 14);
    const list = await api.entries({ userId: me.userId, from: toLocalIsoDate(from), to: toLocalIsoDate() });
    list.sort((left, right) =>
        (right.spentDate + (right.createdAt || '')).localeCompare(left.spentDate + (left.createdAt || '')),
    );
    const entry = list.find((candidate) => candidate.projectId && candidate.taskId);
    return entry
        ? {
              projectId: entry.projectId,
              taskId: entry.taskId,
              projectName: entry.projectName,
              clientName: entry.clientName,
              taskName: entry.taskName,
          }
        : null;
}

let checkingReminders = false;
async function checkReminders() {
    if (!api || !me || nudgePending || idlePending || checkingReminders) return;
    const preferences = prefs();
    const now = new Date();
    if (!preferences.workdays.includes(now.getDay())) return;
    if (!preferences.remindStart && !preferences.remindEnd) return;
    // Only when you're at the computer: not locked, input in the last 90 s.
    if (powerMonitor.getSystemIdleState(90) !== 'active') return;

    const mins = now.getHours() * 60 + now.getMinutes();
    const state = reminderState();
    const snoozed = (key) => state[key] && state[key] > Date.now();
    checkingReminders = true;
    try {
        if (
            preferences.remindEnd &&
            !state.endDone &&
            mins >= minutesOf(preferences.remindEndTime) &&
            !snoozed('endSnooze')
        ) {
            const entries = await todaysEntries();
            const total = totalOf(entries);
            state.endDone = true;
            saveReminderState(state);
            if (total < preferences.remindMinHours - 1 / 120) {
                openNudge({
                    type: 'end',
                    total,
                    minHours: preferences.remindMinHours,
                    running: entries.some((entry) => entry.isRunning),
                });
            }
            return;
        }
        if (
            preferences.remindStart &&
            !state.startDone &&
            mins >= minutesOf(preferences.remindStartTime) &&
            (!preferences.remindEnd || mins < minutesOf(preferences.remindEndTime)) &&
            !snoozed('startSnooze')
        ) {
            await refreshRunning();
            state.startDone = true;
            saveReminderState(state);
            if (running) return; // already tracking — nothing to say
            const entries = await todaysEntries();
            openNudge({ type: 'start', total: totalOf(entries), suggest: await lastUsedEntry().catch(() => null) });
        }
    } catch {
        // offline etc. — try again on the next tick
    } finally {
        checkingReminders = false;
    }
}

function openNudge(nudge) {
    nudgePending = { ...nudge, firstName: (me?.name || '').split(' ')[0] };
    ask('nudge', nudgePending);
}

/** The open reminder, unless what you did in the meantime already answered it. */
async function currentNudge() {
    const nudge = nudgePending;
    if (!nudge || nudge.test) return nudge;
    if (nudge.type === 'start' && running) resolveNudge('act');
    if (nudge.type === 'end') {
        const entries = await todaysEntries().catch(() => null); // offline: show what we knew
        if (entries && nudgePending === nudge) {
            nudge.total = totalOf(entries);
            nudge.running = entries.some((entry) => entry.isRunning);
            if (nudge.total >= nudge.minHours - 1 / 120) resolveNudge('act');
        }
    }
    return nudgePending;
}

function resolveNudge(action) {
    const nudge = nudgePending;
    if (!nudge) return null;
    nudgePending = null;
    const state = reminderState();
    const key = nudge.type === 'start' ? 'start' : 'end';
    if (action === 'snooze') {
        state[`${key}Done`] = false;
        state[`${key}Snooze`] = Date.now() + SNOOZE_MS;
    } else {
        state[`${key}Answered`] = true;
    }
    saveReminderState(state);
    return true;
}

// ---------------------------------------------------------------- auto-update
//
// Release builds (npm run release) are signed + notarized and published to GitHub Releases.
// The app checks at startup and every 4 hours, downloads in the background and installs
// on the next restart (or right away via "Herstart om bij te werken").

const update = { state: 'idle', version: null, error: null }; // idle|checking|downloading|ready|none|error|unavailable

function updaterAvailable() {
    return !!autoUpdater && app.isPackaged;
}

function setUpdate(patch) {
    Object.assign(update, patch);
    send('update', { ...update, current: app.getVersion() });
}

function setupUpdater() {
    if (!updaterAvailable()) {
        update.state = 'unavailable';
        return;
    }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => setUpdate({ state: 'checking', error: null }));
    autoUpdater.on('update-available', (info) => setUpdate({ state: 'downloading', version: info.version }));
    autoUpdater.on('update-not-available', () => setUpdate({ state: 'none' }));
    autoUpdater.on('update-downloaded', (info) => setUpdate({ state: 'ready', version: info.version }));
    autoUpdater.on('error', (error) => setUpdate({ state: 'error', error: friendlyUpdateError(error) }));
    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    setTimeout(check, 15_000);
    setInterval(check, 4 * 3600_000);
}

function friendlyUpdateError(error) {
    const message = String(error?.message || error || '');
    if (/code signature|signature.*valid|not signed|SecCode/i.test(message)) {
        return 'Deze versie kan zichzelf niet bijwerken (niet gesigneerd). Installeer één keer de nieuwste DMG handmatig.';
    }
    if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|net::/i.test(message)) return 'Geen verbinding om op updates te controleren.';
    if (/404/.test(message)) return 'Nog geen release gevonden op GitHub.';
    return 'Controleren op updates mislukte.';
}

// ---------------------------------------------------------------- budgets
//
// Keito only shares budget progress with people who may see it in Keito itself:
// - the project budget report: Owners/Administrators (all projects), Managers (managed projects)
// - per-project budget_summary: members an admin explicitly allowed to see money budgets
// Everyone else gets 403s, and Keito Bar simply shows nothing.

const BUDGET_TTL_MS = 10 * 60_000;
const budgetState = {
    reportAccess: 'unknown', // 'yes' | 'denied' | 'unknown'
    byProject: new Map(), // projectId -> budget (from the report)
    summaries: new Map(), // projectId -> { budget|null, at } (from budget_summary)
    loadedAt: 0,
    loading: null,
};

function resetBudgets() {
    budgetState.reportAccess = 'unknown';
    budgetState.byProject = new Map();
    budgetState.summaries = new Map();
    budgetState.loadedAt = 0;
    budgetState.loading = null;
}

const isNoAccess = (error) => error instanceof KeitoError && ['forbidden', 'not_found'].includes(error.kind);

function budgetSnapshot() {
    const budgets = Object.fromEntries(budgetState.byProject);
    for (const [projectId, cached] of budgetState.summaries) if (cached.budget) budgets[projectId] = cached.budget;
    return { enabled: prefs().budgetEnabled, access: budgetState.reportAccess, budgets };
}

async function loadBudgets(force = false) {
    if (!api || !me || !prefs().budgetEnabled) return budgetSnapshot();
    if (!force && Date.now() - budgetState.loadedAt < BUDGET_TTL_MS) return budgetSnapshot();
    if (!budgetState.loading) {
        budgetState.loading = (async () => {
            try {
                const list = await api.projectBudgets();
                budgetState.byProject = new Map(list.map((budget) => [budget.projectId, budget]));
                budgetState.reportAccess = 'yes';
            } catch (error) {
                if (isNoAccess(error)) budgetState.reportAccess = 'denied';
                // offline etc.: keep what we had
            } finally {
                budgetState.loadedAt = Date.now();
                budgetState.loading = null;
            }
        })();
    }
    await budgetState.loading;
    return budgetSnapshot();
}

/** Budget for one project: from the report, else (for members) from budget_summary. */
async function budgetForProject(projectId) {
    if (!api || !me || !prefs().budgetEnabled || !projectId) return null;
    projectId = String(projectId);
    await loadBudgets();
    if (budgetState.byProject.has(projectId)) return budgetState.byProject.get(projectId);
    // The report covers everything an admin/manager may see: not in it = no budget.
    if (budgetState.reportAccess === 'yes') return null;

    const cached = budgetState.summaries.get(projectId);
    if (cached && Date.now() - cached.at < BUDGET_TTL_MS) return cached.budget;
    try {
        const budget = await api.projectBudgetSummary(projectId);
        budgetState.summaries.set(projectId, { budget, at: Date.now() });
        return budget;
    } catch (error) {
        if (isNoAccess(error)) budgetState.summaries.set(projectId, { budget: null, at: Date.now() });
        return cached?.budget ?? null;
    }
}

// ---------------------------------------------------------------- meetings
//
// src/meeting-detector.js tells us when you're in a Google Meet / Teams / Zoom / … call.
// Start: ask whether to track it separately (pausing the running timer).
// End:   if we started a meeting timer, offer to stop it and resume the previous one.

let meetingDetector = null;
let meetingPending = null; // { phase: 'start'|'end', meeting, … } — the open question
let meetingSession = null; // { meetingId, entryId, previous } — a meeting timer we started

function micMonitorPath() {
    return app.isPackaged
        ? path.join(process.resourcesPath, 'bin', 'mic-monitor')
        : path.join(__dirname, 'resources', 'bin', 'mic-monitor');
}

let meetingUnsupportedReason = null;
function meetingSupportStatus() {
    if (meetingUnsupportedReason) return meetingUnsupportedReason; // 'macos' | 'helper-missing' | 'helper-failed'
    if (meetingDetector?.supported) return 'yes';
    return 'unknown';
}

function setupMeetingDetection() {
    meetingDetector = new MeetingDetector({
        helperPath: micMonitorPath(),
        startDelayMs: () => prefs().meetingDelayMinutes * 60_000,
    });
    meetingDetector.on('unsupported', (reason) => {
        meetingUnsupportedReason = reason;
    });
    meetingDetector.on('start', (meeting) => onMeetingStart(meeting).catch(() => {}));
    meetingDetector.on('end', (meeting) => onMeetingEnd(meeting).catch(() => {}));
    if (prefs().meetingEnabled) meetingDetector.start();
}

function summarizeEntry(entry) {
    if (!entry) return null;
    const { id, projectId, taskId, projectName, clientName, taskName, spentDate, notes } = entry;
    return { id, projectId, taskId, projectName, clientName, taskName, spentDate, notes };
}

function meetingDefaults() {
    const config = readConfig();
    if (!config.meetingProjectId || !config.meetingTaskId) return null;
    return {
        projectId: config.meetingProjectId,
        taskId: config.meetingTaskId,
        projectName: config.meetingProjectName || null,
        taskName: config.meetingTaskName || null,
    };
}

function rememberMeetingProject({ projectId, taskId, projectName, taskName }) {
    if (!projectId || !taskId) return;
    const config = readConfig();
    Object.assign(config, {
        meetingProjectId: String(projectId),
        meetingTaskId: String(taskId),
        meetingProjectName: projectName || null,
        meetingTaskName: taskName || null,
    });
    writeConfig(config);
}

function meetingNotes(meeting) {
    return meeting.title ? `${meeting.title} · ${meeting.source}` : meeting.source;
}

function openMeeting(pending) {
    meetingPending = pending;
    updateTray();
    ask('meeting', pending);
}

/** The open meeting question, adjusted to the timer that runs now. */
function currentMeeting() {
    const pending = meetingPending;
    if (!pending || pending.meeting.test) return pending;
    if (pending.phase === 'start') pending.running = summarizeEntry(running?.entry);
    else if (running?.entry.id !== pending.entryId) {
        clearMeeting(); // the meeting timer was already stopped or replaced
    }
    return meetingPending;
}

function clearMeeting() {
    meetingPending = null;
    meetingSession = null;
    updateTray();
    send('meeting', null);
}

async function onMeetingStart(meeting) {
    if (!api || !me || !prefs().meetingEnabled) return;
    await refreshRunning();
    openMeeting({
        phase: 'start',
        meeting,
        running: summarizeEntry(running?.entry),
        defaults: meetingDefaults(),
    });
}

async function onMeetingEnd(meeting) {
    // Never answered the start question: the meeting is over, so the question is moot.
    if (meetingPending?.phase === 'start' && meetingPending.meeting.id === meeting.id) {
        meetingPending = null;
        updateTray();
        send('meeting', null);
        return;
    }
    const session = meetingSession;
    if (!session || session.meetingId !== meeting.id) return;
    await refreshRunning();
    if (!running || running.entry.id !== session.entryId) {
        meetingSession = null; // already stopped (by you, or elsewhere)
        return;
    }
    openMeeting({
        phase: 'end',
        meeting,
        entryId: session.entryId,
        minutes: Math.max(1, Math.round((meeting.endedAt - meeting.startedAt) / 60_000)),
        previous: session.previous,
    });
}

async function resolveMeeting(action, payload = {}) {
    const pending = meetingPending;
    if (!pending) return { action: 'none' };
    meetingPending = null;
    updateTray();
    if (pending.meeting.test) return { action, test: true }; // the "Probeer" preview changes nothing

    const client = requireApi();
    try {
        if (pending.phase === 'start') {
            if (action === 'track') {
                const entry = await client.create({
                    project_id: payload.projectId,
                    task_id: payload.taskId,
                    spent_date: toLocalIsoDate(),
                    notes: meetingNotes(pending.meeting),
                    is_running: true,
                    replace_running: true,
                });
                rememberMeetingProject(payload);
                meetingSession = { meetingId: pending.meeting.id, entryId: entry?.id, previous: pending.running };
            } else if (action === 'session') {
                // You picked a project in the form and the meeting timer was created there.
                meetingSession = {
                    meetingId: pending.meeting.id,
                    entryId: String(payload.entryId),
                    previous: pending.running,
                };
                rememberMeetingProject(payload);
            }
            // 'ignore': nothing to do — no end question for this meeting either.
        } else if (action === 'stop' || action === 'stop-resume') {
            await client.stop(pending.entryId);
            const previous = pending.previous;
            if (action === 'stop-resume' && previous) {
                if (previous.spentDate === toLocalIsoDate()) await client.restart(previous.id);
                else
                    await client.create({
                        project_id: previous.projectId,
                        task_id: previous.taskId,
                        notes: previous.notes || '',
                        spent_date: toLocalIsoDate(),
                        is_running: true,
                        replace_running: true,
                    });
            }
            meetingSession = null;
        } else {
            meetingSession = null; // 'keep': let the meeting timer run
        }
    } catch (error) {
        if (action === 'track') meetingPending = pending; // ask again rather than lose the question
        throw error;
    } finally {
        running = null;
        await refreshRunning();
    }
    return { action };
}

// ---------------------------------------------------------------- window

function createWindow() {
    win = new BrowserWindow({
        width: WIN_W,
        height: WIN_H,
        show: false,
        frame: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        ...(isMac
            ? { vibrancy: 'popover', visualEffectState: 'active', transparent: true, backgroundColor: '#00000000' }
            : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f24' : '#f6f6f7' }),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
        },
    });
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    win.on('blur', () => {
        if (windowMode() === 'attached' && !win.webContents.isDevToolsOpened()) win.hide();
    });
    // Remember where you put the detached window.
    let saveBoundsTimer = null;
    const saveDetachedBounds = () => {
        if (windowMode() !== 'detached') return;
        clearTimeout(saveBoundsTimer);
        saveBoundsTimer = setTimeout(() => {
            const config = readConfig();
            config.detachedBounds = win.getBounds();
            writeConfig(config);
        }, 400);
    };
    win.on('moved', saveDetachedBounds);
    win.on('resized', saveDetachedBounds);
    // Links open in the default browser, never inside the popover.
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    // ⌘W (default menu) and the window buttons would destroy the window while the tray lives on;
    // every later tray click then threw "Object has been destroyed". Hide instead, close only on quit.
    win.on('close', (event) => {
        if (quitting) return;
        event.preventDefault();
        win.hide();
    });
}

function positionWindow() {
    const trayBounds = tray.getBounds();
    const display = screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y });
    const workArea = display.workArea;
    let windowX = Math.round(trayBounds.x + trayBounds.width / 2 - WIN_W / 2);
    let windowY;
    if (trayBounds.y < workArea.y + workArea.height / 2)
        windowY = Math.round(trayBounds.y + trayBounds.height + 4); // menubar on top (macOS)
    else windowY = Math.round(trayBounds.y - WIN_H - 4); // taskbar at the bottom (Windows)
    windowX = Math.min(Math.max(windowX, workArea.x + 8), workArea.x + workArea.width - WIN_W - 8);
    windowY = Math.min(Math.max(windowY, workArea.y), workArea.y + workArea.height - WIN_H);
    win.setPosition(windowX, windowY, false);
}

function showWindow() {
    if (!win) return;
    if (windowMode() === 'attached') positionWindow();
    win.show();
    win.focus();
    send('window:shown');
}

let formOpen = false; // told by the renderer

/**
 * Brings up a question (idle, reminder, meeting). Not while you're filling in the form: the
 * question stays pending and the renderer fetches it as soon as the form closes.
 */
function ask(channel, pending) {
    if (formOpen && win?.isVisible()) return;
    showWindow();
    send(channel, pending);
}

function toggleWindow() {
    // Detached: a click on the menubar icon brings the window forward; only hide it when it already is.
    if (win.isVisible() && (windowMode() === 'attached' || win.isFocused())) win.hide();
    else showWindow();
}

// ---------------------------------------------------------------- global shortcut
//
// One shortcut opens and closes the popover. It can be changed because other apps claim
// ⌘⇧K as well (Axure, for one); an empty value means no shortcut at all.

let shortcutActive = false;

/** (Re)registers the shortcut from the config. Returns false when another app already has it. */
function applyShortcut() {
    globalShortcut.unregisterAll();
    shortcutActive = false;
    const accelerator = prefs().shortcut;
    if (!accelerator) return true; // deliberately turned off
    try {
        shortcutActive = globalShortcut.register(accelerator, toggleWindow);
    } catch {
        shortcutActive = false; // Electron throws on accelerators it cannot parse
    }
    return shortcutActive;
}

// ---------------------------------------------------------------- window mode
//
// 'attached': popover under the menubar icon that hides when you click elsewhere (default).
// 'detached': a normal window you can move and resize, with a Dock icon (⌘-Tab).

const DETACHED_MIN = { width: 360, height: 480 };

function windowMode() {
    return readConfig().windowMode === 'detached' ? 'detached' : 'attached';
}

/** Saved position of the detached window, if it still fits on a connected display. */
function detachedBounds() {
    const saved = readConfig().detachedBounds;
    const fits =
        saved &&
        screen.getAllDisplays().some(({ workArea }) => {
            const overlapX =
                Math.min(saved.x + saved.width, workArea.x + workArea.width) - Math.max(saved.x, workArea.x);
            const overlapY =
                Math.min(saved.y + saved.height, workArea.y + workArea.height) - Math.max(saved.y, workArea.y);
            return overlapX > 120 && overlapY > 120;
        });
    if (fits) return saved;
    // First time: start where the popover was, a little lower so it looks "pulled off".
    positionWindow();
    const [x, y] = win.getPosition();
    return { x, y: y + 24, width: WIN_W, height: WIN_H };
}

function applyWindowMode(mode, { reveal = true } = {}) {
    const detached = mode === 'detached';
    const config = readConfig();
    config.windowMode = detached ? 'detached' : 'attached';
    writeConfig(config);

    win.setResizable(detached);
    win.setMovable(detached);
    win.setMinimumSize(detached ? DETACHED_MIN.width : WIN_W, detached ? DETACHED_MIN.height : WIN_H);
    win.setAlwaysOnTop(detached ? prefs().detachedOnTop : true);
    win.setVisibleOnAllWorkspaces(!detached, { visibleOnFullScreen: !detached });
    if (detached) win.setBounds(detachedBounds());
    else win.setSize(WIN_W, WIN_H);

    send('window:mode', config.windowMode);
    if (isMac) {
        if (detached) {
            // A Dock icon makes the window reachable with ⌘-Tab; showing it can steal focus, so reveal after.
            Promise.resolve(app.dock.show())
                .catch(() => {})
                .then(() => reveal && showWindow());
            return;
        }
        app.dock.hide();
    }
    if (reveal) showWindow();
}

function send(channel, ...args) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

// ---------------------------------------------------------------- IPC

function wrap(handler) {
    return async (_event, ...args) => {
        try {
            return { ok: true, data: await handler(...args) };
        } catch (error) {
            const kind = error instanceof KeitoError || error instanceof JiraError ? error.kind : 'unknown';
            return { ok: false, error: { kind, message: error.message || 'Er ging iets mis.' } };
        }
    };
}

function requireApi() {
    if (!api || !me) throw new KeitoError('auth', 'Nog niet verbonden met Keito.');
    return api;
}

function registerIpc() {
    ipcMain.handle(
        'auth:status',
        wrap(async () => {
            if (me) return { connected: true, me };
            const creds = loadCredentials();
            if (!creds) return { connected: false };
            jira ??= loadJira(); // the keychain may have been locked at startup
            const identity = await connect(creds);
            refreshRunning();
            return { connected: true, me: identity };
        }),
    );

    ipcMain.handle(
        'auth:save',
        wrap(async ({ token, accountId }) => {
            token = String(token || '').trim();
            accountId = String(accountId || '').trim();
            if (!token.startsWith('kto_')) throw new KeitoError('validation', 'Een Keito API key begint met kto_.');
            if (!accountId || /[\s/?#]/.test(accountId))
                throw new KeitoError('validation', 'Vul een geldige Company ID in.');
            const identity = await connect({ token, accountId });
            saveCredentials(token, accountId);
            refreshRunning();
            return { connected: true, me: identity };
        }),
    );

    ipcMain.handle(
        'auth:clear',
        wrap(async () => {
            clearCredentials();
            return true;
        }),
    );

    ipcMain.handle(
        'prefs:get',
        wrap(async () => ({
            ...prefs(),
            launchAtLogin: app.getLoginItemSettings().openAtLogin,
            shortcutDefault: DEFAULT_SHORTCUT,
            shortcutActive,
            isMac,
            encrypted: readConfig().tokenEncrypted === true,
            meetingSupport: meetingSupportStatus(),
            meetingDefaults: meetingDefaults(),
            budgetAccess: budgetState.reportAccess,
        })),
    );

    ipcMain.handle(
        'prefs:set',
        wrap(async (patch) => {
            const config = readConfig();
            if (patch.timeFormat) config.timeFormat = patch.timeFormat === 'decimal' ? 'decimal' : 'hm';
            if (typeof patch.trayShowsToday === 'boolean') config.trayShowsToday = patch.trayShowsToday;
            if (typeof patch.idleEnabled === 'boolean') config.idleEnabled = patch.idleEnabled;
            if (IDLE_CHOICES.includes(Number(patch.idleMinutes))) config.idleMinutes = Number(patch.idleMinutes);
            for (const key of ['remindStart', 'remindEnd'])
                if (typeof patch[key] === 'boolean') config[key] = patch[key];
            for (const key of ['remindStartTime', 'remindEndTime']) if (validTime(patch[key])) config[key] = patch[key];
            if (MIN_HOURS_CHOICES.includes(Number(patch.remindMinHours)))
                config.remindMinHours = Number(patch.remindMinHours);
            if (Array.isArray(patch.workdays))
                config.workdays = [...new Set(patch.workdays.map(Number))].filter((day) => day >= 0 && day <= 6).sort();
            if (
                ['remindStart', 'remindEnd', 'remindStartTime', 'remindEndTime', 'remindMinHours', 'workdays'].some(
                    (key) => key in patch,
                )
            ) {
                // Changing the schedule re-arms today's reminders that haven't been answered yet.
                const state = config.reminderState;
                if (state && state.date === toLocalIsoDate()) {
                    if (!state.startAnswered) delete state.startDone;
                    if (!state.endAnswered) delete state.endDone;
                }
            }
            if (typeof patch.meetingEnabled === 'boolean') config.meetingEnabled = patch.meetingEnabled;
            if (typeof patch.budgetEnabled === 'boolean') config.budgetEnabled = patch.budgetEnabled;
            if (typeof patch.festiveEnabled === 'boolean') config.festiveEnabled = patch.festiveEnabled;
            if (typeof patch.detachedOnTop === 'boolean') config.detachedOnTop = patch.detachedOnTop;
            if (typeof patch.requireNoteOrTicket === 'boolean') config.requireNoteOrTicket = patch.requireNoteOrTicket;
            if (BUDGET_WARN_CHOICES.includes(Number(patch.budgetWarnPercent)))
                config.budgetWarnPercent = Number(patch.budgetWarnPercent);
            if (MEETING_DELAY_CHOICES.includes(Number(patch.meetingDelayMinutes)))
                config.meetingDelayMinutes = Number(patch.meetingDelayMinutes);
            if (patch.meetingDefaults === null) {
                for (const key of ['meetingProjectId', 'meetingTaskId', 'meetingProjectName', 'meetingTaskName'])
                    delete config[key];
            }
            if (patch.accent === null) delete config.accent;
            else if (typeof patch.accent === 'string' && /^#[0-9a-f]{6}$/i.test(patch.accent))
                config.accent = patch.accent.toLowerCase();
            writeConfig(config);
            if (typeof patch.detachedOnTop === 'boolean' && windowMode() === 'detached')
                win.setAlwaysOnTop(patch.detachedOnTop);
            if (typeof patch.meetingEnabled === 'boolean' && meetingDetector) {
                if (patch.meetingEnabled) meetingDetector.start();
                else {
                    meetingDetector.stop();
                    clearMeeting();
                }
            }
            if (typeof patch.launchAtLogin === 'boolean')
                app.setLoginItemSettings({ openAtLogin: patch.launchAtLogin });
            updateTray();
            return prefs();
        }),
    );

    // The shortcut gets its own channel: registering it can fail (another app has it), and
    // then nothing should be saved.
    ipcMain.handle(
        'shortcut:set',
        wrap(async (accelerator) => {
            const wanted = typeof accelerator === 'string' ? accelerator.trim() : '';
            if (wanted && !validShortcut(wanted))
                throw new KeitoError('validation', 'Gebruik ⌘, ⌃ of ⌥ samen met een gewone toets.');
            const config = readConfig();
            const previous = config.shortcut;
            config.shortcut = wanted;
            writeConfig(config);
            if (!applyShortcut()) {
                if (previous === undefined) delete config.shortcut;
                else config.shortcut = previous;
                writeConfig(config);
                applyShortcut();
                throw new KeitoError('validation', 'Die combinatie is al in gebruik door een andere app.');
            }
            return { shortcut: prefs().shortcut, shortcutActive };
        }),
    );

    ipcMain.handle(
        'projects:list',
        wrap(async () => requireApi().projects()),
    );
    ipcMain.handle(
        'tasks:list',
        wrap(async (projectId) => requireApi().tasks(projectId)),
    );

    ipcMain.handle(
        'entries:list',
        wrap(async ({ from, to }) => {
            const entries = await requireApi().entries({ userId: me.userId, from, to });
            const fetchedAt = Date.now();
            entries.forEach((entry) => annotateRunning(entry, fetchedAt));
            setRunningFromEntries(entries, fetchedAt);
            return { entries, fetchedAt };
        }),
    );

    ipcMain.handle(
        'entry:create',
        wrap(async (body) => {
            let entry;
            try {
                entry = await requireApi().create(body);
            } catch (error) {
                // If Keito rejects the Jira link, still save the hours (the ticket key is in the notes anyway).
                if (!(body.external_reference && error instanceof KeitoError && error.kind === 'validation'))
                    throw error;
                const { external_reference, ...rest } = body;
                entry = await requireApi().create(rest);
            }
            await refreshRunning();
            return entry;
        }),
    );
    ipcMain.handle(
        'entry:update',
        wrap(async ({ id, body }) => {
            const entry = await requireApi().update(id, body);
            await refreshRunning();
            return entry;
        }),
    );
    ipcMain.handle(
        'entry:stop',
        wrap(async (id) => {
            const entry = await requireApi().stop(id);
            running = null;
            await refreshRunning();
            return entry;
        }),
    );
    ipcMain.handle(
        'entry:restart',
        wrap(async (id) => {
            const entry = await requireApi().restart(id);
            await refreshRunning();
            return entry;
        }),
    );
    ipcMain.handle(
        'entry:delete',
        wrap(async (id) => {
            await requireApi().remove(id);
            await refreshRunning();
            return true;
        }),
    );

    // ---- Jira
    ipcMain.handle(
        'jira:status',
        wrap(async () => jiraStatus()),
    );

    ipcMain.handle(
        'jira:save',
        wrap(async ({ site, email, token }) => {
            site = normalizeSite(site);
            email = String(email || '').trim();
            token = String(token || '').trim();
            if (!email.includes('@'))
                throw new JiraError('validation', 'Vul het e-mailadres van je Atlassian-account in.');
            if (!token) throw new JiraError('validation', 'Vul een Jira API token in.');
            const client = new JiraApi({ site, email, token });
            jiraMe = await client.myself();
            jira = client;
            const encryptedToken = encrypt(token);
            const config = readConfig();
            config.jira = { site, email, token: encryptedToken.value, tokenEncrypted: encryptedToken.encrypted };
            writeConfig(config);
            return jiraStatus();
        }),
    );

    ipcMain.handle(
        'jira:clear',
        wrap(async () => {
            const config = readConfig();
            delete config.jira;
            writeConfig(config);
            jira = null;
            jiraMe = null;
            return jiraStatus();
        }),
    );

    ipcMain.handle(
        'jira:search',
        wrap(async ({ query, projectKey }) => {
            if (!jira) throw new JiraError('auth', 'Jira is nog niet gekoppeld (Instellingen).');
            return jira.search(query, { projectKey });
        }),
    );

    ipcMain.on('jira:tokens', () => shell.openExternal('https://id.atlassian.com/manage-profile/security/api-tokens'));

    ipcMain.on('jira:open', (_event, key) => {
        if (jira && typeof key === 'string' && /^[A-Z][A-Z0-9_]+-\d+$/i.test(key))
            shell.openExternal(jira.issueUrl(key));
    });

    // ---- Updates
    ipcMain.handle(
        'update:status',
        wrap(async () => ({ ...update, current: app.getVersion() })),
    );
    ipcMain.handle(
        'update:check',
        wrap(async () => {
            if (!updaterAvailable()) return { ...update, current: app.getVersion() };
            setUpdate({ state: 'checking', error: null });
            await autoUpdater
                .checkForUpdates()
                .catch((error) => setUpdate({ state: 'error', error: friendlyUpdateError(error) }));
            return { ...update, current: app.getVersion() };
        }),
    );
    ipcMain.on('update:install', () => {
        if (updaterAvailable() && update.state === 'ready') setImmediate(() => autoUpdater.quitAndInstall(false, true));
    });

    // ---- Budgets
    ipcMain.handle(
        'budgets:get',
        wrap(async (force) => loadBudgets(force === true)),
    );
    ipcMain.handle(
        'budget:project',
        wrap(async (projectId) => budgetForProject(projectId)),
    );

    // ---- Meetings
    ipcMain.handle(
        'meeting:get',
        wrap(async () => currentMeeting()),
    );
    ipcMain.handle(
        'meeting:resolve',
        wrap(async ({ action, payload }) => resolveMeeting(action, payload)),
    );
    ipcMain.handle(
        'meeting:test',
        wrap(async () => {
            requireApi();
            await refreshRunning();
            openMeeting({
                phase: 'start',
                meeting: meetingDetector.simulate(),
                running: summarizeEntry(running?.entry),
                defaults: meetingDefaults(),
            });
            return true;
        }),
    );

    // ---- Day reminders
    ipcMain.handle('nudge:get', wrap(currentNudge));
    ipcMain.handle(
        'nudge:resolve',
        wrap(async (action) => resolveNudge(action)),
    );
    ipcMain.handle(
        'nudge:test',
        wrap(async (type) => {
            // "Probeer" button in settings: show the reminder now, regardless of time/state.
            requireApi();
            const entries = await todaysEntries();
            const total = totalOf(entries);
            if (type === 'end')
                openNudge({
                    type: 'end',
                    total,
                    minHours: prefs().remindMinHours,
                    running: entries.some((entry) => entry.isRunning),
                    test: true,
                });
            else openNudge({ type: 'start', total, suggest: await lastUsedEntry().catch(() => null), test: true });
            return true;
        }),
    );

    // ---- Idle
    ipcMain.handle(
        'idle:get',
        wrap(async () => idlePending),
    );
    ipcMain.handle(
        'idle:resolve',
        wrap(async (action) => resolveIdle(action)),
    );

    ipcMain.on('tray:today', (_event, hours) => {
        todayTotal = typeof hours === 'number' && Number.isFinite(hours) ? hours : null;
        updateTray();
    });
    ipcMain.on('window:hide', () => win?.hide());
    ipcMain.on('form:open', (_event, open) => {
        formOpen = open === true;
    });
    // The running timer (also when it isn't in the week you're looking at).
    ipcMain.handle(
        'running:get',
        wrap(async () => {
            await refreshRunning();
            return running?.entry || null;
        }),
    );
    ipcMain.handle(
        'window:mode',
        wrap(async (mode) => {
            if (mode === 'attached' || mode === 'detached') applyWindowMode(mode);
            return windowMode();
        }),
    );
    ipcMain.on('open:web', (_event, subPath) =>
        shell.openExternal(WEB_URL + (typeof subPath === 'string' && subPath.startsWith('/') ? subPath : '')),
    );
    ipcMain.on('app:quit', () => app.quit());
}

// ---------------------------------------------------------------- lifecycle

// The UI is Dutch: use Dutch formats everywhere (24-hour time inputs, dates), also on an English macOS.
app.commandLine.appendSwitch('lang', 'nl-NL');

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', () => showWindow());

    app.whenReady().then(() => {
        if (isMac) app.dock.hide();
        registerIpc();
        jira = loadJira();
        setupUpdater();
        setupMeetingDetection();
        hoursIncludeRunning = readConfig().hoursIncludeRunning;
        createWindow();

        tray = new Tray(icon(false));
        tray.setIgnoreDoubleClickEvents(true);
        tray.on('click', toggleWindow);
        tray.on('right-click', () => tray.popUpContextMenu(buildContextMenu()));
        updateTray();

        applyShortcut();

        trayTicker = setInterval(updateTray, 15_000);
        runningPoll = setInterval(refreshRunning, 120_000); // pick up timers started elsewhere (web, Raycast)
        idlePoll = setInterval(checkIdle, 10_000);
        reminderPoll = setInterval(checkReminders, 30_000);
        setTimeout(checkReminders, 20_000);
        powerMonitor.on('unlock-screen', () => setTimeout(checkReminders, 5000));
        for (const eventName of ['suspend', 'lock-screen']) powerMonitor.on(eventName, () => markAway(Date.now()));
        for (const eventName of ['resume', 'unlock-screen'])
            powerMonitor.on(eventName, () => setTimeout(checkIdle, 1500));

        // Connecting is up to the renderer (auth:status), which keeps trying while offline.
        if (!readConfig().token && !process.env.KEITO_API_KEY) setTimeout(showWindow, 400); // first run: open setup

        // Was the window detached last time? Then open it that way again.
        if (windowMode() === 'detached') win.once('ready-to-show', () => applyWindowMode('detached'));
    });

    // Clicking the Dock icon (detached mode) brings the window back.
    app.on('activate', () => showWindow());

    app.on('before-quit', () => {
        quitting = true;
    });

    app.on('will-quit', () => {
        globalShortcut.unregisterAll();
        clearInterval(trayTicker);
        clearInterval(trayAnimation);
        clearInterval(runningPoll);
        clearInterval(idlePoll);
        clearInterval(reminderPoll);
        meetingDetector?.stop();
    });
    app.on('window-all-closed', (event) => event.preventDefault());
}
