'use strict';

const STORAGE_KEYS = {
  habits: 'lifeTracker.habits',
  journal: 'lifeTracker.journal',
  goals: 'lifeTracker.goals',
  tasks: 'lifeTracker.tasks',
  schemaVersion: 'lifeTracker.schemaVersion',
  lastBackupAt: 'lifeTracker.lastBackupAt',
  lastGoogleSyncAt: 'lifeTracker.lastGoogleSyncAt',
  taskViewMode: 'lifeTracker.taskViewMode',
  wheelRatings: 'lifeTracker.wheelRatings',
  checkins: 'lifeTracker.checkins', // PHQ-9 / GAD-7 results (synced)
  projects: 'lifeTracker.projects',
  money: 'lifeTracker.money',
  expenses: 'lifeTracker.expenses',
  spendTrendMonths: 'lifeTracker.spendTrendMonths',
  theme: 'lifeTracker.theme',
  background: 'lifeTracker.background',
  taskFormMore: 'lifeTracker.taskFormMore',
  imports: 'lifeTracker.imports', // history of data imports, for "Undo last import" (synced)
  remindersShown: 'lifeTracker.remindersShown', // which reminders already went off today (this device)
  installDismissed: 'lifeTracker.installDismissed', // the install banner was closed (this device)
};

const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events';

const SCHEMA_VERSION = 4;

// ---------- Storage helpers ----------
function safeParse(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function load(key, fallback = []) {
  try {
    return safeParse(localStorage.getItem(key), fallback);
  } catch {
    return fallback;
  }
}

function save(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify(data));
    if (window.CloudSync) CloudSync.changed(key); // copy it to the signed-in account shortly
    return true;
  } catch (err) {
    showWarning('Could not save — your browser storage may be full or blocked.');
    return false;
  }
}

function showWarning(message) {
  const el = document.getElementById('warningBanner');
  if (!el) return;
  el.textContent = message;
  el.classList.add('visible');
  clearTimeout(showWarning._t);
  showWarning._t = setTimeout(() => el.classList.remove('visible'), 5000);
}

// ---------- Local date helpers (avoid UTC/local-day mismatch) ----------
function localDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function todayKey() {
  return localDateKey(new Date());
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// A due date the friendly way: "Today", "Tomorrow", "Due 1 Dec" (with the year
// when it isn't this year's, e.g. "Due 3 Jan 2027").
function dueLabel(iso, today = todayKey()) {
  if (!iso) return '';
  if (iso === today) return 'Today';
  const [ty, tm, td] = today.split('-').map(Number);
  if (iso === localDateKey(new Date(ty, tm - 1, td + 1))) return 'Tomorrow';
  return `Due ${dayMonth(iso, today)}`;
}

// "1 Dec", or "3 Jan 2027" when the year isn't this one.
function dayMonth(iso, today = todayKey()) {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]}${String(y) !== today.slice(0, 4) ? ` ${y}` : ''}`;
}

// A habit's or task's reminder time (HH:MM, local), or null.
function reminderTime(item) {
  const t = item && item.reminder && item.reminder.time;
  return typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? t : null;
}

// " · 60 min · ⏰ 19:00" for the meta line (empty when neither is set).
function durationAndReminderText(item) {
  let out = '';
  if (Number.isInteger(item.minutes) && item.minutes > 0) out += ` · ${item.minutes} min`;
  if (reminderTime(item)) out += ` · ⏰ ${reminderTime(item)}`;
  return out;
}

// A time box for the inline editors; empty means no reminder.
function reminderInput(item) {
  const input = document.createElement('input');
  input.type = 'time';
  input.className = 'edit-input';
  input.value = reminderTime(item) || '';
  input.setAttribute('aria-label', 'Reminder time (optional)');
  input.title = 'Reminder time (optional)';
  const el = document.createElement('label');
  el.className = 'edit-reminder';
  el.append(Object.assign(document.createElement('span'), { textContent: 'Remind at' }), input);
  return {
    el,
    input,
    apply(target) {
      const v = input.value.slice(0, 5);
      if (/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) target.reminder = { time: v };
      else delete target.reminder;
    },
  };
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ---------- Schema migrations ----------
// Each migration takes the full {habits, journal, goals} bundle at version N-1
// and returns it upgraded to version N. Add new entries here as the data
// model changes; never edit old ones once shipped.
const MIGRATIONS = {
  1(data) {
    // Clean up data that predates versioning: dedupe ids and dedupe
    // per-habit log dates (both could occur from double-clicks/races).
    const seenIds = new Set();
    const dedupeId = (item) => {
      if (seenIds.has(item.id)) item.id = uid();
      seenIds.add(item.id);
      return item;
    };
    data.habits = (data.habits || []).map((h) => {
      h.log = [...new Set(h.log || [])];
      return dedupeId(h);
    });
    data.journal = (data.journal || []).map(dedupeId);
    data.goals = (data.goals || []).map(dedupeId);
    return data;
  },
  2(data) {
    // Replace the old done boolean with a three-state status so tasks can
    // live on a kanban board (todo / in_progress / done).
    data.tasks = (data.tasks || []).map((t) => {
      if (t.status === undefined) {
        t.status = t.done ? 'done' : 'todo';
      }
      delete t.done;
      return t;
    });
    return data;
  },
  3(data) {
    // Tasks gain priority, optional recurrence, and an optional link to a goal.
    data.tasks = (data.tasks || []).map((t) => {
      if (t.priority === undefined) t.priority = 'medium';
      if (t.recurrence === undefined) t.recurrence = null;
      if (t.goalId === undefined) t.goalId = null;
      return t;
    });
    return data;
  },
  4(data) {
    // Projects group goals and tasks; habits get a schedule; journal gets tags.
    data.projects = data.projects || [];
    data.goals = (data.goals || []).map((g) => {
      if (g.projectId === undefined) g.projectId = null;
      return g;
    });
    data.tasks = (data.tasks || []).map((t) => {
      if (t.projectId === undefined) t.projectId = null;
      return t;
    });
    data.habits = (data.habits || []).map((h) => {
      if (!h.frequency) h.frequency = { type: 'daily', days: [] };
      return h;
    });
    data.journal = (data.journal || []).map((j) => {
      if (!Array.isArray(j.tags)) j.tags = [];
      return j;
    });
    return data;
  },
};

function migrate(data) {
  let version = data.schemaVersion || 0;
  while (MIGRATIONS[version + 1]) {
    data = MIGRATIONS[version + 1](data);
    version++;
  }
  data.schemaVersion = version;
  return data;
}

function loadAndMigrate() {
  const storedVersion = load(STORAGE_KEYS.schemaVersion, 0);
  let data = {
    habits: load(STORAGE_KEYS.habits, []),
    journal: load(STORAGE_KEYS.journal, []),
    goals: load(STORAGE_KEYS.goals, []),
    tasks: load(STORAGE_KEYS.tasks, []),
    projects: load(STORAGE_KEYS.projects, []),
    schemaVersion: storedVersion,
  };

  if (data.schemaVersion < SCHEMA_VERSION) {
    data = migrate(data);
    save(STORAGE_KEYS.habits, data.habits);
    save(STORAGE_KEYS.journal, data.journal);
    save(STORAGE_KEYS.goals, data.goals);
    save(STORAGE_KEYS.tasks, data.tasks);
    save(STORAGE_KEYS.projects, data.projects);
    save(STORAGE_KEYS.schemaVersion, data.schemaVersion);
  }

  return data;
}

let { habits, journal, goals, tasks, projects } = loadAndMigrate();
let money = load(STORAGE_KEYS.money, {});
let expenses = loadExpenses();

// Spending entries: { id, amount, note, category: needs|wants|savings, date: YYYY-MM-DD, time?: HH:MM, createdAt }.
function loadExpenses() {
  const list = load(STORAGE_KEYS.expenses, []);
  if (!Array.isArray(list)) return [];
  return list
    .filter((e) => e && typeof e.amount === 'number' && e.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(e.date))
    .map((e) => (e.time && !/^\d{2}:\d{2}$/.test(e.time) ? { ...e, time: null } : e));
}

// Set once everything is defined; the page banner reads data declared further down.
let appReady = false;
let todayBanner = { title: '', sub: '' };

// ---------- Icons ----------
// Small stroke icons (24px grid), inlined so there are no extra requests.
const ICON_PATHS = {
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  'layout-dashboard': '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
  'list-checks': '<path d="m3 17 2 2 4-4"/><path d="m3 7 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>',
  calendar: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>',
  'calendar-check': '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="m9 16 2 2 4-4"/>',
  flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
  'book-open': '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
  target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  hexagon: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>',
  wallet: '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/>',
  'check-circle': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
  heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
  smile: '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><path d="M9 9h.01"/><path d="M15 9h.01"/>',
  'alert-triangle': '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  'trending-up': '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  sparkles: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 3v4M17 5h4"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  more: '<circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/>',
  'chart-pie': '<path d="M21 12c.552 0 1.005-.449.95-.998a10 10 0 0 0-8.953-8.951c-.55-.055-.998.398-.998.95v8a1 1 0 0 0 1 1z"/><path d="M21.21 15.89A10 10 0 1 1 8 2.83"/>',
};

function icon(name, cls = '') {
  return `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
}

// ---------- Tabs ----------
const NAV = [
  { group: 'Daily', items: [['today', 'Today', 'sun'], ['tasks', 'Tasks', 'list-checks'], ['calendar', 'Calendar', 'calendar'], ['habits', 'Habits', 'flame'], ['journal', 'Journal', 'book-open']] },
  { group: 'Plan', items: [['goals', 'Goals', 'target'], ['projects', 'Projects', 'folder']] },
  { group: 'Insights', items: [['dashboard', 'Dashboard', 'layout-dashboard'], ['wheel', 'Life Wheel', 'hexagon'], ['checkin', 'Check-in', 'heart'], ['money', 'Money', 'wallet']] },
  { group: 'App', items: [['settings', 'Settings', 'settings']] },
];

// On phones these sit in the bottom bar; the rest are one tap away under More.
const BOTTOM_TABS = ['today', 'tasks', 'habits', 'journal'];

function showTab(tab) {
  const btn = document.querySelector(`.tab-btn[data-tab="${tab}"]`);
  if (!btn) return;
  document.body.dataset.tab = tab;
  document.querySelectorAll('.bottom-tab').forEach((b) => {
    const on = b.dataset.tab === tab || (b.id === 'moreBtn' && !BOTTOM_TABS.includes(tab));
    b.classList.toggle('active', on);
    if (on && b.dataset.tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  const moreSheet = document.getElementById('moreSheet');
  if (moreSheet && moreSheet.open) moreSheet.close();
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.remove('active');
    b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
  btn.classList.add('active');
  btn.setAttribute('aria-current', 'page');
  document.getElementById(tab).classList.add('active');
  document.getElementById('pageTitle').textContent = btn.dataset.label;
  document.getElementById('pageIcon').innerHTML = icon(btn.dataset.icon);
  const main = document.getElementById('main');
  if (main) main.scrollTo(0, 0);
  if (appReady) renderBanner();
}

document.getElementById('tabs').innerHTML = NAV.map(
  (g) => `
  <div class="nav-group">
    <div class="nav-group-label">${g.group}</div>
    ${g.items
      .map(
        ([tab, label, ic]) =>
          `<button type="button" class="tab-btn" data-tab="${tab}" data-label="${label}" data-icon="${ic}">${icon(ic)}<span>${label}</span></button>`
      )
      .join('')}
  </div>`
).join('');

document.getElementById('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab-btn');
  if (btn) showTab(btn.dataset.tab);
});

{
  const all = NAV.flatMap((g) => g.items);
  const main = all.filter(([tab]) => BOTTOM_TABS.includes(tab));
  const rest = all.filter(([tab]) => !BOTTOM_TABS.includes(tab));
  document.getElementById('bottomNav').innerHTML =
    main
      .map(([tab, label, ic]) => `<button type="button" class="bottom-tab" data-tab="${tab}">${icon(ic)}<span>${label}</span></button>`)
      .join('') +
    `<button type="button" class="bottom-tab" id="moreBtn" aria-haspopup="dialog" aria-controls="moreSheet">${icon('more')}<span>More</span></button>`;
  document.getElementById('moreGrid').innerHTML = rest
    .map(([tab, label, ic]) => `<button type="button" class="more-item" data-tab="${tab}">${icon(ic)}<span>${label}</span></button>`)
    .join('');
}
const moreSheet = document.getElementById('moreSheet');
document.getElementById('bottomNav').addEventListener('click', (e) => {
  const btn = e.target.closest('.bottom-tab');
  if (!btn) return;
  if (btn.id !== 'moreBtn') return showTab(btn.dataset.tab);
  // The sidebar's sync status isn't on screen on a phone; show it here.
  document.getElementById('moreSync').textContent = document.getElementById('syncStatus').textContent;
  moreSheet.showModal();
});
document.getElementById('moreGrid').addEventListener('click', (e) => {
  const btn = e.target.closest('.more-item');
  if (btn) showTab(btn.dataset.tab);
});
moreSheet.addEventListener('click', (e) => {
  if (e.target === moreSheet) moreSheet.close(); // tap outside the sheet
});
showTab('today');
// Links like /?tab=tasks (home-screen shortcuts, notifications) open that page.
{
  const wanted = new URLSearchParams(location.search).get('tab');
  if (wanted && wanted !== 'today') showTab(wanted);
}

// ---------- Undo-delete ----------
// Deleting an item hides it immediately but defers the actual save+removal
// until the toast times out, so Undo can restore it for free. Only one
// pending delete is tracked at a time; starting a new one finalizes the last.
let pendingDelete = null; // { type, item, index, timer }

function listFor(type) {
  if (type === 'habit') return habits;
  if (type === 'journal') return journal;
  if (type === 'goal') return goals;
  if (type === 'project') return projects;
  if (type === 'expense') return expenses;
  if (type === 'checkin') return checkins;
  return tasks;
}

function saveList(type) {
  if (type === 'habit') save(STORAGE_KEYS.habits, habits);
  else if (type === 'journal') save(STORAGE_KEYS.journal, journal);
  else if (type === 'goal') save(STORAGE_KEYS.goals, goals);
  else if (type === 'project') save(STORAGE_KEYS.projects, projects);
  else if (type === 'expense') save(STORAGE_KEYS.expenses, expenses);
  else if (type === 'checkin') save(STORAGE_KEYS.checkins, checkins);
  else save(STORAGE_KEYS.tasks, tasks);
}

function finalizePendingDelete() {
  if (!pendingDelete) return;
  clearTimeout(pendingDelete.timer);
  const { type, item } = pendingDelete;
  pendingDelete = null;
  hideToast();
  saveList(type);
  if (type === 'task' && item.googleEventId) {
    deleteTaskFromCalendar(item.googleEventId);
  }
  if (type === 'goal') {
    // Goal is gone for good now (no Undo) — unlink any tasks that pointed at it.
    let unlinked = false;
    tasks.forEach((t) => {
      if (t.goalId === item.id) {
        t.goalId = null;
        unlinked = true;
      }
    });
    if (unlinked) {
      save(STORAGE_KEYS.tasks, tasks);
      renderTasksAndGoals();
    }
  }
  if (type === 'project') {
    goals.forEach((g) => {
      if (g.projectId === item.id) g.projectId = null;
    });
    tasks.forEach((t) => {
      if (t.projectId === item.id) t.projectId = null;
    });
    save(STORAGE_KEYS.goals, goals);
    save(STORAGE_KEYS.tasks, tasks);
    renderTasksAndGoals();
  }
}

function queueDelete(type, list, id, renderFn) {
  finalizePendingDelete();
  const index = list.findIndex((item) => item.id === id);
  if (index === -1) return;
  const [item] = list.splice(index, 1);
  renderFn();
  renderDashboard();
  pendingDelete = {
    type,
    item,
    index,
    timer: setTimeout(finalizePendingDelete, 6000),
  };
  showToast('Deleted.', () => undoDelete(renderFn));
}

function undoDelete(renderFn) {
  if (!pendingDelete) return;
  clearTimeout(pendingDelete.timer);
  const { type, item, index } = pendingDelete;
  listFor(type).splice(index, 0, item);
  pendingDelete = null;
  hideToast();
  renderFn();
  renderDashboard();
}

function showToast(message, onUndo) {
  const toast = document.getElementById('toast');
  toast.querySelector('.toast-message').textContent = message;
  const undoBtn = toast.querySelector('.toast-undo');
  undoBtn.onclick = onUndo;
  toast.classList.add('visible');
}

function hideToast() {
  document.getElementById('toast').classList.remove('visible');
}

window.addEventListener('beforeunload', finalizePendingDelete);

// ---------- Habits ----------
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// A habit's schedule: every day, specific weekdays, or once a week (any day).
function habitFrequency(habit) {
  const f = habit.frequency;
  if (f && f.type === 'weekly') return { type: 'weekly', days: [] };
  if (f && f.type === 'days' && Array.isArray(f.days) && f.days.length) {
    return { type: 'days', days: [...new Set(f.days)].sort((a, b) => a - b) };
  }
  return { type: 'daily', days: [] };
}

function describeFrequency(f) {
  if (f.type === 'weekly') return 'Once a week';
  if (f.type === 'daily') return 'Every day';
  const key = f.days.join(',');
  if (key === '1,2,3,4,5') return 'Weekdays';
  if (key === '0,6') return 'Weekends';
  return f.days.map((d) => WEEKDAY_SHORT[d]).join(', ');
}

function weekStartKey(date) {
  const d = new Date(date);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // Monday-based weeks
  return localDateKey(d);
}

// Is this habit part of today's to-do? Done-today always counts; a weekly
// habit stays due until it's done once this week.
function habitDueToday(habit) {
  const now = new Date();
  if (habit.log.includes(localDateKey(now))) return true;
  const f = habitFrequency(habit);
  if (f.type === 'daily') return true;
  if (f.type === 'days') return f.days.includes(now.getDay());
  const wk = weekStartKey(now);
  return !habit.log.some((k) => weekStartKey(new Date(`${k}T00:00:00`)) === wk);
}

function habitStreakUnit(habit) {
  return habitFrequency(habit).type === 'weekly' ? 'week' : 'day';
}

// Daily habits count consecutive days; "specific days" habits count
// consecutive scheduled days (off days never break a streak); weekly habits
// count consecutive weeks with at least one check-in.
function habitStreak(habit) {
  const f = habitFrequency(habit);
  const log = new Set(habit.log);
  const cursor = new Date();
  cursor.setHours(0, 0, 0, 0);

  if (f.type === 'weekly') {
    const weeks = new Set(habit.log.map((k) => weekStartKey(new Date(`${k}T00:00:00`))));
    if (!weeks.has(weekStartKey(cursor))) cursor.setDate(cursor.getDate() - 7);
    let streak = 0;
    while (weeks.has(weekStartKey(cursor))) {
      streak++;
      cursor.setDate(cursor.getDate() - 7);
    }
    return streak;
  }

  // If today isn't logged yet, start counting from yesterday so the streak
  // doesn't drop to 0 every morning before you've had a chance to check in.
  if (!log.has(localDateKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  for (let i = 0; i < 3660; i++) {
    if (log.has(localDateKey(cursor))) streak++;
    else if (f.type === 'daily' || f.days.includes(cursor.getDay())) break;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

// Select + weekday chips. Used by the add form and the inline editor.
const FREQ_PRESETS = {
  daily: 'Every day',
  weekdays: 'Weekdays',
  weekends: 'Weekends',
  weekly: 'Once a week',
  custom: 'Specific days…',
};

function frequencyPresetOf(f) {
  if (f.type === 'daily') return 'daily';
  if (f.type === 'weekly') return 'weekly';
  const key = f.days.join(',');
  if (key === '1,2,3,4,5') return 'weekdays';
  if (key === '0,6') return 'weekends';
  return 'custom';
}

function createFrequencyControl(initial) {
  const wrap = document.createElement('div');
  wrap.className = 'freq-control';
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Schedule');
  select.innerHTML = Object.entries(FREQ_PRESETS)
    .map(([k, label]) => `<option value="${k}">${label}</option>`)
    .join('');
  const chips = document.createElement('div');
  chips.className = 'freq-days';
  chips.innerHTML = [1, 2, 3, 4, 5, 6, 0]
    .map(
      (d) =>
        `<label class="freq-day"><input type="checkbox" value="${d}"><span>${WEEKDAY_SHORT[d]}</span></label>`
    )
    .join('');
  wrap.append(select, chips);

  const boxes = () => [...chips.querySelectorAll('input')];
  const sync = () => {
    chips.hidden = select.value !== 'custom';
  };
  const set = (f) => {
    const freq = f || { type: 'daily', days: [] };
    select.value = frequencyPresetOf(freq);
    boxes().forEach((b) => {
      b.checked = freq.type === 'days' && freq.days.includes(Number(b.value));
    });
    sync();
  };
  const get = () => {
    const days = boxes().filter((b) => b.checked).map((b) => Number(b.value)).sort((a, b) => a - b);
    switch (select.value) {
      case 'weekly':
        return { type: 'weekly', days: [] };
      case 'weekdays':
        return { type: 'days', days: [1, 2, 3, 4, 5] };
      case 'weekends':
        return { type: 'days', days: [0, 6] };
      case 'custom':
        return days.length ? { type: 'days', days } : { type: 'daily', days: [] };
      default:
        return { type: 'daily', days: [] };
    }
  };
  select.addEventListener('change', sync);
  set(initial);
  return { el: wrap, get, set };
}

function habitStreakText(habit) {
  const n = habitStreak(habit);
  const unit = habitStreakUnit(habit);
  return `${n}-${unit} streak`;
}

function renderHabits() {
  const list = document.getElementById('habitList');
  list.innerHTML = '';
  if (habits.length === 0) {
    list.innerHTML = '<li class="empty-state">No habits yet. Add one above.</li>';
    return;
  }
  const today = todayKey();
  habits.forEach((habit) => {
    const done = habit.log.includes(today);
    const li = document.createElement('li');
    li.className = 'item-card';
    li.dataset.id = habit.id;
    li.innerHTML = `
      <button class="check-btn ${done ? 'done' : ''}" data-id="${escapeHtml(habit.id)}" aria-label="Mark done today">${done ? '✓' : ''}</button>
      <div class="item-main">
        <div class="item-title" data-title>${escapeHtml(habit.name)}</div>
        <div class="item-meta">🔥 ${escapeHtml(habitStreakText(habit))} · ${escapeHtml(describeFrequency(habitFrequency(habit)))}${escapeHtml(durationAndReminderText(habit))}${habitDueToday(habit) ? '' : ' · not today'}
          <select class="area-select small" data-area="${escapeHtml(habit.id)}" aria-label="Life area">${areaOptionsHTML(habit.area)}</select>
        </div>
      </div>
      <button class="edit-btn" data-edit="${escapeHtml(habit.id)}" aria-label="Edit">✎</button>
      <button class="delete-btn" data-delete="${escapeHtml(habit.id)}" aria-label="Delete">✕</button>
    `;
    list.appendChild(li);
  });
}

function toggleHabitToday(id) {
  const habit = habits.find((h) => h.id === id);
  if (!habit) return;
  const today = todayKey();
  const idx = habit.log.indexOf(today);
  if (idx >= 0) habit.log.splice(idx, 1);
  else habit.log.push(today);
  save(STORAGE_KEYS.habits, habits);
  renderHabits();
  renderDashboard();
}

const habitFreqControl = createFrequencyControl(null);
document.getElementById('habitFreqMount').appendChild(habitFreqControl.el);

document.getElementById('habitForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('habitInput');
  const name = input.value.trim();
  if (!name) return;
  const area = document.getElementById('habitArea').value || null;
  habits.push({ id: uid(), name, log: [], area, createdAt: Date.now(), frequency: habitFreqControl.get() });
  save(STORAGE_KEYS.habits, habits);
  input.value = '';
  habitFreqControl.set(null);
  renderHabits();
  renderDashboard();
});

document.getElementById('habitList').addEventListener('click', (e) => {
  const checkBtn = e.target.closest('.check-btn');
  const editBtn = e.target.closest('[data-edit]');
  const delBtn = e.target.closest('[data-delete]');
  if (checkBtn) {
    toggleHabitToday(checkBtn.dataset.id);
  } else if (editBtn) {
    startHabitEdit(editBtn.dataset.edit);
  } else if (delBtn) {
    queueDelete('habit', habits, delBtn.dataset.delete, renderHabits);
  }
});

document.getElementById('habitList').addEventListener('change', (e) => {
  const sel = e.target.closest('[data-area]');
  if (!sel) return;
  const habit = habits.find((h) => h.id === sel.dataset.area);
  if (!habit) return;
  habit.area = sel.value || null;
  save(STORAGE_KEYS.habits, habits);
  renderWheel();
});

function startHabitEdit(id) {
  const habit = habits.find((h) => h.id === id);
  const li = document.querySelector(`#habitList [data-id="${CSS.escape(id)}"]`);
  const titleEl = li.querySelector('[data-title]');
  const metaEl = li.querySelector('.item-meta');
  const wrap = document.createElement('div');
  wrap.className = 'edit-goal';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'edit-input';
  input.value = habit.name;
  const freq = createFrequencyControl(habitFrequency(habit));
  freq.el.classList.add('edit');
  const remind = reminderInput(habit);
  wrap.append(input, freq.el, remind.el);
  titleEl.replaceWith(wrap);
  if (metaEl) metaEl.remove();
  input.focus();
  input.select();

  const commit = () => {
    const val = input.value.trim();
    if (val) {
      habit.name = val;
      habit.frequency = freq.get();
      remind.apply(habit);
      save(STORAGE_KEYS.habits, habits);
    }
    renderHabits();
    renderDashboard();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit();
    else if (e.key === 'Escape') renderHabits();
  });
  wrap.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!wrap.contains(document.activeElement)) commit();
    }, 0);
  });
}

// ---------- Journal ----------
const MOODS = ['😄', '🙂', '😐', '🙁', '😢'];
let selectedMood = '🙂';
document.getElementById('moodPicker').addEventListener('click', (e) => {
  const btn = e.target.closest('.mood-btn');
  if (!btn) return;
  document.querySelectorAll('#moodPicker .mood-btn').forEach((b) => {
    b.classList.remove('selected');
    b.setAttribute('aria-checked', 'false');
  });
  btn.classList.add('selected');
  btn.setAttribute('aria-checked', 'true');
  selectedMood = btn.dataset.mood;
});

// Tags: comma- or space-separated, lowercased, '#' optional, de-duplicated.
function parseTags(str) {
  const tags = String(str || '')
    .split(/[,\s]+/)
    .map((t) => t.replace(/^#+/, '').trim().toLowerCase().slice(0, 24))
    .filter(Boolean);
  return [...new Set(tags)].slice(0, 8);
}

let journalTagFilter = null;

function renderJournalFilter() {
  const bar = document.getElementById('journalFilter');
  const counts = {};
  journal.forEach((j) => (j.tags || []).forEach((t) => (counts[t] = (counts[t] || 0) + 1)));
  const tags = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b));
  if (journalTagFilter && !counts[journalTagFilter]) journalTagFilter = null;
  bar.hidden = tags.length === 0;
  bar.innerHTML = tags.length
    ? `<button type="button" class="tag-chip ${journalTagFilter ? '' : 'active'}" data-filter="">All</button>` +
      tags
        .map(
          (t) =>
            `<button type="button" class="tag-chip ${journalTagFilter === t ? 'active' : ''}" data-filter="${escapeHtml(t)}">#${escapeHtml(t)} <span class="tag-count">${counts[t]}</span></button>`
        )
        .join('')
    : '';
}

document.getElementById('journalFilter').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  journalTagFilter = btn.dataset.filter || null;
  renderJournal();
});

function renderJournal() {
  const list = document.getElementById('journalList');
  list.innerHTML = '';
  renderJournalFilter();
  if (journal.length === 0) {
    list.innerHTML = '<li class="empty-state">No journal entries yet.</li>';
    return;
  }
  const visible = journalTagFilter ? journal.filter((j) => (j.tags || []).includes(journalTagFilter)) : journal;
  [...visible]
    .sort((a, b) => b.createdAt - a.createdAt)
    .forEach((entry) => {
      const li = document.createElement('li');
      li.className = 'item-card';
      li.dataset.id = entry.id;
      const editedTag = entry.editedAt ? ' <span class="edited-tag">(edited)</span>' : '';
      li.innerHTML = `
        <div class="item-main">
          <div class="item-title" data-title>${escapeHtml(entry.mood)} ${new Date(entry.createdAt).toLocaleDateString()}${editedTag}</div>
          <div class="item-text" data-text>${escapeHtml(entry.text)}</div>
          ${
            (entry.tags || []).length
              ? `<div class="tag-row" data-tags>${entry.tags
                  .map((t) => `<button type="button" class="tag-chip small" data-filter="${escapeHtml(t)}">#${escapeHtml(t)}</button>`)
                  .join('')}</div>`
              : ''
          }
        </div>
        <button class="edit-btn" data-edit="${escapeHtml(entry.id)}" aria-label="Edit">✎</button>
        <button class="delete-btn" data-delete="${escapeHtml(entry.id)}" aria-label="Delete">✕</button>
      `;
      list.appendChild(li);
    });
}

document.getElementById('journalForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('journalInput');
  const text = input.value.trim();
  if (!text) return;
  const tagsInput = document.getElementById('journalTags');
  journal.push({ id: uid(), text, mood: selectedMood, createdAt: Date.now(), tags: parseTags(tagsInput.value) });
  const ok = save(STORAGE_KEYS.journal, journal);
  if (!ok) {
    // Roll back the in-memory push so state matches what's actually saved,
    // and keep the user's text in the box so nothing is lost.
    journal.pop();
    return;
  }
  input.value = '';
  tagsInput.value = '';
  renderJournal();
  renderDashboard();
});

document.getElementById('journalList').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-filter]');
  if (chip) {
    journalTagFilter = journalTagFilter === chip.dataset.filter ? null : chip.dataset.filter;
    renderJournal();
    return;
  }
  const editBtn = e.target.closest('[data-edit]');
  const delBtn = e.target.closest('[data-delete]');
  if (editBtn) {
    startJournalEdit(editBtn.dataset.edit);
  } else if (delBtn) {
    queueDelete('journal', journal, delBtn.dataset.delete, renderJournal);
  }
});

function startJournalEdit(id) {
  const entry = journal.find((j) => j.id === id);
  const li = document.querySelector(`#journalList [data-id="${CSS.escape(id)}"]`);
  const textEl = li.querySelector('[data-text]');

  const wrap = document.createElement('div');
  wrap.className = 'edit-journal';

  const moodRow = document.createElement('div');
  moodRow.className = 'mood-picker';
  MOODS.forEach((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mood-btn' + (m === entry.mood ? ' selected' : '');
    b.dataset.mood = m;
    b.textContent = m;
    moodRow.appendChild(b);
  });
  let editMood = entry.mood;
  moodRow.addEventListener('click', (e) => {
    const btn = e.target.closest('.mood-btn');
    if (!btn) return;
    moodRow.querySelectorAll('.mood-btn').forEach((b) => b.classList.remove('selected'));
    btn.classList.add('selected');
    editMood = btn.dataset.mood;
  });

  const textarea = document.createElement('textarea');
  textarea.className = 'edit-input';
  textarea.rows = 3;
  textarea.value = entry.text;

  const tagsEdit = document.createElement('input');
  tagsEdit.type = 'text';
  tagsEdit.className = 'edit-input';
  tagsEdit.placeholder = 'Tags (comma separated)';
  tagsEdit.setAttribute('aria-label', 'Tags');
  tagsEdit.value = (entry.tags || []).map((t) => `#${t}`).join(', ');

  wrap.appendChild(moodRow);
  wrap.appendChild(textarea);
  wrap.appendChild(tagsEdit);
  const oldTags = li.querySelector('[data-tags]');
  if (oldTags) oldTags.remove();
  textEl.replaceWith(wrap);
  textarea.focus();

  const commit = () => {
    const val = textarea.value.trim();
    if (val) {
      entry.text = val;
      entry.mood = editMood;
      entry.tags = parseTags(tagsEdit.value);
      entry.editedAt = Date.now();
      save(STORAGE_KEYS.journal, journal);
    }
    renderJournal();
  };
  [textarea, tagsEdit].forEach((el) => {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') renderJournal();
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commit();
      else if (e.key === 'Enter' && el === tagsEdit) commit();
    });
  });
  wrap.addEventListener('focusout', () => {
    // Allow a click on the mood row or tags field without losing the edit.
    setTimeout(() => {
      if (!wrap.contains(document.activeElement)) commit();
    }, 0);
  });
}

// ---------- Goals ----------
// A goal with linked (non-repeating) tasks gets its progress from them;
// otherwise the manual +/- value is used. Repeating tasks never "finish", so
// they're excluded from the percentage.
function goalProgress(goal) {
  const linked = tasks.filter((t) => t.goalId === goal.id);
  const counted = linked.filter((t) => !t.recurrence);
  const repeating = linked.length - counted.length;
  if (counted.length === 0) return { pct: goal.progress, auto: false, total: 0, done: 0, repeating };
  const done = counted.filter((t) => t.status === 'done').length;
  return { pct: Math.round((done / counted.length) * 100), auto: true, total: counted.length, done, repeating };
}

function goalOptionsHTML(selectedId) {
  return (
    '<option value="">No goal</option>' +
    goals
      .map(
        (g) =>
          `<option value="${escapeHtml(g.id)}"${g.id === selectedId ? ' selected' : ''}>${escapeHtml(g.title)}</option>`
      )
      .join('')
  );
}

function populateGoalSelect() {
  const select = document.getElementById('taskGoal');
  const current = select.value;
  select.innerHTML = goalOptionsHTML(current);
  select.disabled = goals.length === 0;
}

function renderTasksAndGoals() {
  renderTasksView();
  renderGoals();
  renderProjects();
}

function renderGoals() {
  populateGoalSelect();
  const list = document.getElementById('goalList');
  list.innerHTML = '';
  if (goals.length === 0) {
    list.innerHTML = '<li class="empty-state">No goals yet. Add one above.</li>';
    return;
  }
  goals.forEach((goal) => {
    const li = document.createElement('li');
    li.className = 'item-card';
    li.dataset.id = goal.id;
    const nowrap = (x) => `<span class="nowrap">${escapeHtml(x)}</span>`;
    const dueText = goal.dueDate ? ` · ${nowrap(dueLabel(goal.dueDate))}` : '';
    const startText = goal.startDate && goal.startDate > todayKey() ? ` · ${nowrap(`Starts ${dayMonth(goal.startDate)}`)}` : '';
    const areaBadge = goal.area ? ` <span class="sync-badge">${escapeHtml(goal.area)}</span>` : '';
    const p = goalProgress(goal);
    const taskText = p.auto ? ` · ${p.done}/${p.total} tasks done` : '';
    const repeatText = p.repeating ? ` · ${p.repeating} repeating not counted` : '';
    const controls = p.auto
      ? '<span class="auto-badge" title="Progress is calculated from the tasks linked to this goal">auto</span>'
      : `<button class="step-btn" data-dec="${escapeHtml(goal.id)}">-</button>
        <button class="step-btn" data-inc="${escapeHtml(goal.id)}">+</button>`;
    li.innerHTML = `
      <div class="item-main">
        <div class="item-title" data-title>${escapeHtml(goal.title)}${p.pct >= 100 ? ' 🎉' : ''}</div>
        ${goal.description ? `<div class="item-text goal-description">${escapeHtml(goal.description)}</div>` : ''}
        <div class="item-meta" data-meta>${p.pct}% complete${escapeHtml(taskText)}${escapeHtml(repeatText)}${dueText}${startText}${areaBadge}</div>
        <div class="progress-track"><div class="progress-fill" style="width:${p.pct}%"></div></div>
      </div>
      <div class="goal-controls">
        ${controls}
      </div>
      <button class="edit-btn" data-edit="${escapeHtml(goal.id)}" aria-label="Edit">✎</button>
      <button class="delete-btn" data-delete="${escapeHtml(goal.id)}" aria-label="Delete">✕</button>
    `;
    list.appendChild(li);
  });
}

document.getElementById('goalForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('goalInput');
  const dateInput = document.getElementById('goalDate');
  const title = input.value.trim();
  if (!title) return;
  const projectSel = document.getElementById('goalProject');
  goals.push({ id: uid(), title, dueDate: dateInput.value || null, progress: 0, projectId: projectSel.value || null });
  save(STORAGE_KEYS.goals, goals);
  input.value = '';
  dateInput.value = '';
  projectSel.value = '';
  renderTasksAndGoals();
  renderDashboard();
});

document.getElementById('goalList').addEventListener('click', (e) => {
  const incBtn = e.target.closest('[data-inc]');
  const decBtn = e.target.closest('[data-dec]');
  const editBtn = e.target.closest('[data-edit]');
  const delBtn = e.target.closest('[data-delete]');
  if (incBtn) {
    const goal = goals.find((g) => g.id === incBtn.dataset.inc);
    if (!goal) return;
    goal.progress = Math.min(100, goal.progress + 10);
    save(STORAGE_KEYS.goals, goals);
    renderGoals();
    renderDashboard();
  } else if (decBtn) {
    const goal = goals.find((g) => g.id === decBtn.dataset.dec);
    if (!goal) return;
    goal.progress = Math.max(0, goal.progress - 10);
    save(STORAGE_KEYS.goals, goals);
    renderGoals();
    renderDashboard();
  } else if (editBtn) {
    startGoalEdit(editBtn.dataset.edit);
  } else if (delBtn) {
    queueDelete('goal', goals, delBtn.dataset.delete, renderTasksAndGoals);
  }
});

function startGoalEdit(id) {
  const goal = goals.find((g) => g.id === id);
  const li = document.querySelector(`#goalList [data-id="${CSS.escape(id)}"]`);
  const titleEl = li.querySelector('[data-title]');
  const metaEl = li.querySelector('[data-meta]');

  const wrap = document.createElement('div');
  wrap.className = 'edit-goal';
  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'edit-input';
  titleInput.value = goal.title;
  const dateInput = document.createElement('input');
  dateInput.type = 'date';
  dateInput.className = 'edit-input';
  dateInput.value = goal.dueDate || '';
  const projectSelect = document.createElement('select');
  projectSelect.className = 'edit-input';
  projectSelect.setAttribute('aria-label', 'Project');
  projectSelect.innerHTML = projectOptionsHTML(goal.projectId);
  wrap.appendChild(titleInput);
  wrap.appendChild(dateInput);
  wrap.appendChild(projectSelect);

  titleEl.replaceWith(wrap);
  metaEl.remove();
  titleInput.focus();
  titleInput.select();

  const commit = () => {
    const val = titleInput.value.trim();
    if (val) {
      goal.title = val;
      goal.dueDate = dateInput.value || null;
      goal.projectId = projectSelect.value || null;
      save(STORAGE_KEYS.goals, goals);
      renderDashboard();
    }
    renderTasksAndGoals();
  };
  [titleInput, dateInput, projectSelect].forEach((el) => {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit();
      else if (e.key === 'Escape') renderTasksAndGoals();
    });
    el.addEventListener('blur', () => {
      setTimeout(() => {
        if (!wrap.contains(document.activeElement)) commit();
      }, 0);
    });
  });
}

// ---------- Projects ----------
// A project groups goals and tasks. A task belongs to a project directly, or
// through its goal.
function projectOptionsHTML(selectedId) {
  return (
    '<option value="">No project</option>' +
    projects
      .map(
        (p) =>
          `<option value="${escapeHtml(p.id)}"${p.id === selectedId ? ' selected' : ''}>${escapeHtml(p.name)}</option>`
      )
      .join('')
  );
}

function populateProjectSelects() {
  ['taskProject', 'goalProject'].forEach((id) => {
    const select = document.getElementById(id);
    if (!select) return;
    const current = select.value;
    select.innerHTML = projectOptionsHTML(current);
    select.disabled = projects.length === 0;
  });
}

function taskProjectId(task) {
  if (task.projectId) return task.projectId;
  const goal = task.goalId && goals.find((g) => g.id === task.goalId);
  return goal ? goal.projectId || null : null;
}

function projectStats(project) {
  const pGoals = goals.filter((g) => g.projectId === project.id);
  const pTasks = tasks.filter((t) => taskProjectId(t) === project.id);
  const counted = pTasks.filter((t) => !t.recurrence);
  const done = counted.filter((t) => t.status === 'done').length;
  let pct = 0;
  if (counted.length) pct = Math.round((done / counted.length) * 100);
  else if (pGoals.length) pct = Math.round(pGoals.reduce((sum, g) => sum + goalProgress(g).pct, 0) / pGoals.length);
  return { goals: pGoals, tasks: pTasks, counted: counted.length, done, pct };
}

const openProjects = new Set();

function renderProjects() {
  populateProjectSelects();
  const list = document.getElementById('projectList');
  if (!list) return;
  list.innerHTML = '';
  if (projects.length === 0) {
    list.innerHTML = '<li class="empty-state">No projects yet. A project groups related goals and tasks.</li>';
    return;
  }
  projects.forEach((project) => {
    const st = projectStats(project);
    const goalRows = st.goals
      .map((g) => `<li>🎯 ${escapeHtml(g.title)} <span class="item-meta">${goalProgress(g).pct}%</span></li>`)
      .join('');
    const taskRows = [...st.tasks]
      .sort((a, b) => (a.status === 'done') - (b.status === 'done') || priorityRank(a) - priorityRank(b))
      .map(
        (t) =>
          `<li class="${t.status === 'done' ? 'is-done' : ''}">${t.status === 'done' ? '✓' : '○'} ${escapeHtml(t.title)}${t.dueDate ? ` <span class="item-meta">${escapeHtml(t.dueDate)}</span>` : ''}</li>`
      )
      .join('');
    const summary = [
      `${st.goals.length} goal${st.goals.length === 1 ? '' : 's'}`,
      `${st.tasks.length} task${st.tasks.length === 1 ? '' : 's'}`,
      `${st.pct}% done`,
    ].join(' · ');
    const li = document.createElement('li');
    li.className = 'item-card project-card';
    li.dataset.id = project.id;
    li.innerHTML = `
      <div class="project-body">
        <div class="project-head">
          <div class="item-main">
            <div class="item-title" data-title>${icon('folder', 'inline')}${escapeHtml(project.name)}${st.pct >= 100 && st.counted ? ' 🎉' : ''}</div>
            <div class="item-meta" data-meta>${escapeHtml(summary)}</div>
          </div>
          <button class="edit-btn" data-edit="${escapeHtml(project.id)}" aria-label="Rename">✎</button>
          <button class="delete-btn" data-delete="${escapeHtml(project.id)}" aria-label="Delete">✕</button>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${st.pct}%"></div></div>
        <details class="project-details" data-project="${escapeHtml(project.id)}" ${openProjects.has(project.id) ? 'open' : ''}>
          <summary>Goals &amp; tasks</summary>
          ${goalRows || taskRows ? `<ul class="project-items">${goalRows}${taskRows}</ul>` : '<p class="item-meta">Nothing linked yet. Pick this project when adding a goal or task.</p>'}
        </details>
      </div>`;
    list.appendChild(li);
  });
}

document.getElementById('projectForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('projectInput');
  const name = input.value.trim();
  if (!name) return;
  projects.push({ id: uid(), name, createdAt: Date.now() });
  if (!save(STORAGE_KEYS.projects, projects)) {
    projects.pop();
    return;
  }
  input.value = '';
  renderProjects();
});

document.getElementById('projectList').addEventListener('toggle', (e) => {
  const d = e.target.closest('[data-project]');
  if (!d) return;
  if (d.open) openProjects.add(d.dataset.project);
  else openProjects.delete(d.dataset.project);
}, true);

document.getElementById('projectList').addEventListener('click', (e) => {
  const editBtn = e.target.closest('[data-edit]');
  const delBtn = e.target.closest('[data-delete]');
  if (editBtn) {
    startProjectEdit(editBtn.dataset.edit);
  } else if (delBtn) {
    queueDelete('project', projects, delBtn.dataset.delete, renderTasksAndGoals);
  }
});

function startProjectEdit(id) {
  const project = projects.find((p) => p.id === id);
  const li = document.querySelector(`#projectList [data-id="${CSS.escape(id)}"]`);
  if (!project || !li) return;
  const titleEl = li.querySelector('[data-title]');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'edit-input';
  input.value = project.name;
  titleEl.replaceWith(input);
  input.focus();
  input.select();
  const commit = () => {
    const val = input.value.trim();
    if (val) {
      project.name = val;
      save(STORAGE_KEYS.projects, projects);
    }
    renderTasksAndGoals();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commit();
    else if (e.key === 'Escape') renderProjects();
  });
  input.addEventListener('blur', commit);
}

// ---------- Google Calendar ----------
// Calendar access goes through Firebase Authentication: the same Google sign-in
// window as login, with the calendar.events scope added. Firebase owns the
// Google OAuth client, so there is no Client ID to set up. The access token
// lasts about an hour and is kept in memory only (never persisted); when it
// runs out, the next Calendar action opens the Google window again.
let googleAccessToken = null;
let googleTokenExpiresAt = 0;
let googleConnected = false;
let accountEmail = ''; // set by initAccount; used to pre-select the right Google account

function isGoogleConnected() {
  return googleConnected;
}

function calendarAuthMessage(err) {
  switch (err && err.code) {
    case 'auth/popup-blocked':
      return 'Your browser blocked the Google window. Allow pop-ups for this site, then click Connect again.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'The Google window was closed before access was granted.';
    case 'auth/unauthorized-domain':
      return `${location.hostname} is not an authorized domain in Firebase yet.`;
    case 'auth/network-request-failed':
      return "Couldn't reach Google. Check your connection and try again.";
    default:
      return (err && err.message) || 'Google did not give calendar access.';
  }
}

async function requestGoogleAccessToken() {
  const fb = await FirebaseClient.load();
  const provider = new fb.GoogleAuthProvider();
  provider.addScope(GOOGLE_CALENDAR_SCOPE);
  if (accountEmail) provider.setCustomParameters({ login_hint: accountEmail });
  try {
    const result = await fb.signInWithPopup(fb.auth, provider);
    const credential = fb.GoogleAuthProvider.credentialFromResult(result);
    if (!credential || !credential.accessToken) throw new Error('Google did not give calendar access.');
    googleAccessToken = credential.accessToken;
    googleTokenExpiresAt = Date.now() + 55 * 60 * 1000;
    return googleAccessToken;
  } catch (err) {
    throw new Error(calendarAuthMessage(err));
  } finally {
    // We only wanted the calendar token; our own session cookie is what signs us in.
    fb.auth.signOut().catch(() => {});
  }
}

async function calendarFetch(path, options = {}, retried = false) {
  if (!googleAccessToken || Date.now() >= googleTokenExpiresAt - 5000) {
    await requestGoogleAccessToken();
  }
  const res = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${googleAccessToken}`,
      'Content-Type': 'application/json',
    },
  });
  if (res.status === 401 && !retried) {
    googleAccessToken = null;
    return calendarFetch(path, options, true);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Google Calendar error ${res.status}${text ? `: ${text}` : ''}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function setGoogleStatus(text) {
  const el = document.getElementById('googleStatus');
  if (el) el.textContent = text;
}

function updateGoogleUI() {
  const connected = isGoogleConnected();
  document.getElementById('googleConnectBtn').hidden = connected;
  document.getElementById('googleDisconnectBtn').hidden = !connected;
  document.getElementById('googleSyncBtn').hidden = !connected;
  if (connected) {
    const last = load(STORAGE_KEYS.lastGoogleSyncAt, null);
    const lastText = last ? ` · last synced ${new Date(last).toLocaleTimeString()}` : '';
    setGoogleStatus(`Connected${lastText}`);
  } else {
    setGoogleStatus('Not connected.');
  }
}

async function connectGoogleCalendar() {
  try {
    await requestGoogleAccessToken();
    // The calendar.events scope covers the Events resource but not
    // Calendars.get, so verify the token with an events call, not a
    // calendar-metadata call (which would 403 with this scope).
    await calendarFetch('/calendars/primary/events?maxResults=1');
    googleConnected = true;
    updateGoogleUI();
    await syncFromGoogleCalendar();
  } catch (err) {
    showWarning('Could not connect to Google Calendar: ' + err.message);
  }
}

function disconnectGoogleCalendar() {
  if (googleAccessToken) {
    fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(googleAccessToken)}`,
    }).catch(() => {});
  }
  googleAccessToken = null;
  googleTokenExpiresAt = 0;
  googleConnected = false;
  updateGoogleUI();
}

async function pushTaskToCalendar(task) {
  if (!isGoogleConnected() || !task.dueDate) return;
  const body = {
    summary: task.title,
    start: { date: task.dueDate },
    end: { date: task.dueDate },
    extendedProperties: { private: { appleTaskApp: 'true', appleTaskId: task.id } },
  };
  try {
    let ev;
    if (task.googleEventId) {
      ev = await calendarFetch(`/calendars/primary/events/${task.googleEventId}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
    } else {
      ev = await calendarFetch('/calendars/primary/events', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      task.googleEventId = ev.id;
    }
    save(STORAGE_KEYS.tasks, tasks);
    renderTasksView();
  } catch (err) {
    showWarning('Could not sync task to Google Calendar: ' + err.message);
  }
}

async function deleteTaskFromCalendar(googleEventId) {
  try {
    await calendarFetch(`/calendars/primary/events/${googleEventId}`, { method: 'DELETE' });
  } catch (err) {
    showWarning('Could not remove the matching Google Calendar event: ' + err.message);
  }
}

function eventDueDate(ev) {
  return ev.start && (ev.start.date || (ev.start.dateTime || '').slice(0, 10));
}

async function tagEventAsTask(googleEventId, taskId) {
  try {
    await calendarFetch(`/calendars/primary/events/${googleEventId}`, {
      method: 'PATCH',
      body: JSON.stringify({ extendedProperties: { private: { appleTaskApp: 'true', appleTaskId: taskId } } }),
    });
  } catch (err) {
    // Import still succeeds locally even if tagging fails — worst case this
    // event gets re-checked as "untagged" on the next sync.
  }
}

async function syncFromGoogleCalendar() {
  if (!isGoogleConnected()) return;
  try {
    const tracked = new URLSearchParams({
      privateExtendedProperty: 'appleTaskApp=true',
      showDeleted: 'false',
      singleEvents: 'true',
      maxResults: '250',
    });
    const trackedData = await calendarFetch(`/calendars/primary/events?${tracked}`);

    // Also pull everything else on the primary calendar in a near-term
    // window, so an event added straight in Google Calendar (never touched
    // by this app) shows up as a task too — not just round-tripped edits to
    // tasks the app already created.
    const now = Date.now();
    const windowParams = new URLSearchParams({
      timeMin: new Date(now - 30 * 86400000).toISOString(),
      timeMax: new Date(now + 90 * 86400000).toISOString(),
      showDeleted: 'false',
      singleEvents: 'true',
      maxResults: '250',
      orderBy: 'startTime',
    });
    const windowData = await calendarFetch(`/calendars/primary/events?${windowParams}`);

    const remoteById = new Map();
    (trackedData.items || []).forEach((ev) => remoteById.set(ev.id, ev));
    (windowData.items || []).forEach((ev) => remoteById.set(ev.id, ev));

    let changed = false;
    tasks.forEach((task) => {
      if (!task.googleEventId) return;
      const ev = remoteById.get(task.googleEventId);
      if (!ev) {
        // Removed on Google's side — unlink but keep the local task, so a
        // calendar-side delete never silently destroys tracked data here.
        task.googleEventId = null;
        changed = true;
        return;
      }
      const remoteDue = eventDueDate(ev);
      if (ev.summary && ev.summary !== task.title) {
        task.title = ev.summary;
        changed = true;
      }
      if (remoteDue && remoteDue !== task.dueDate) {
        task.dueDate = remoteDue;
        changed = true;
      }
    });

    const linkedIds = new Set(tasks.map((t) => t.googleEventId).filter(Boolean));
    const imported = [];
    (windowData.items || []).forEach((ev) => {
      if (ev.status === 'cancelled' || linkedIds.has(ev.id)) return;
      if (ev.extendedProperties && ev.extendedProperties.private && ev.extendedProperties.private.appleTaskApp === 'true') return;
      const dueDate = eventDueDate(ev);
      if (!dueDate) return;
      const task = makeTask({ title: ev.summary || '(untitled event)', dueDate, googleEventId: ev.id });
      tasks.push(task);
      linkedIds.add(ev.id);
      imported.push(task);
      changed = true;
    });

    if (changed) {
      save(STORAGE_KEYS.tasks, tasks);
      renderTasksAndGoals();
      renderDashboard();
    }
    save(STORAGE_KEYS.lastGoogleSyncAt, Date.now());
    updateGoogleUI();

    // Tag imports after the local state is saved so a page reload never
    // loses the task even if these PATCH calls are slow or fail.
    await Promise.all(imported.map((task) => tagEventAsTask(task.googleEventId, task.id)));
  } catch (err) {
    showWarning('Google Calendar sync failed: ' + err.message);
  }
}

document.getElementById('googleConnectBtn').addEventListener('click', connectGoogleCalendar);
document.getElementById('googleDisconnectBtn').addEventListener('click', disconnectGoogleCalendar);
document.getElementById('googleSyncBtn').addEventListener('click', syncFromGoogleCalendar);
// Connecting opens a pop-up, which browsers only allow straight after a click,
// so get the sign-in library ready before the click lands.
['pointerenter', 'focus', 'touchstart'].forEach((type) =>
  document.getElementById('googleConnectBtn').addEventListener(type, () => FirebaseClient.load().catch(() => {}), { once: true })
);

(function initGoogleCalendarCard() {
  try {
    localStorage.removeItem('lifeTracker.googleClientId'); // the old hand-made Client ID is no longer used
  } catch {
    /* storage unavailable */
  }
  updateGoogleUI();
})();

// ---------- Tasks ----------
const TASK_STATUSES = ['todo', 'in_progress', 'done'];
const TASK_STATUS_LABELS = { todo: 'Open', in_progress: 'In Progress', done: 'Done' };

const PRIORITIES = ['high', 'medium', 'low'];
const PRIORITY_LABELS = { high: 'High', medium: 'Medium', low: 'Low' };
const RECURRENCE_LABELS = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };

function makeTask(fields) {
  return {
    id: uid(),
    title: '',
    dueDate: null,
    status: 'todo',
    googleEventId: null,
    priority: 'medium',
    recurrence: null,
    goalId: null,
    projectId: null,
    ...fields,
  };
}

function priorityRank(task) {
  const i = PRIORITIES.indexOf(task.priority);
  return i === -1 ? 1 : i;
}

// Next due date for a repeating task: step forward from its current due date
// until it lands after today, so finishing a task late doesn't schedule the
// next one in the past. Monthly keeps the original day (clamped to month end).
function nextOccurrence(dueKey, recurrence) {
  const today = todayKey();
  let d = new Date(`${dueKey}T00:00:00`);
  const anchorDay = d.getDate();
  do {
    if (recurrence === 'daily') {
      d.setDate(d.getDate() + 1);
    } else if (recurrence === 'weekly') {
      d.setDate(d.getDate() + 7);
    } else {
      const y = d.getFullYear();
      const m = d.getMonth() + 1;
      const lastDay = new Date(y, m + 1, 0).getDate();
      d = new Date(y, m, Math.min(anchorDay, lastDay));
    }
  } while (localDateKey(d) <= today);
  return localDateKey(d);
}

function spawnNextOccurrence(task) {
  if (!task.recurrence || !task.dueDate || task.nextTaskId) return;
  const next = makeTask({
    title: task.title,
    dueDate: nextOccurrence(task.dueDate, task.recurrence),
    priority: task.priority,
    recurrence: task.recurrence,
    goalId: task.goalId,
    projectId: task.projectId,
  });
  if (reminderTime(task)) next.reminder = { time: reminderTime(task) };
  if (task.minutes) next.minutes = task.minutes;
  tasks.push(next);
  task.nextTaskId = next.id;
  pushTaskToCalendar(next);
}

// Un-completing a repeating task takes back the occurrence it created, as
// long as that occurrence hasn't been touched yet.
function retractNextOccurrence(task) {
  if (!task.nextTaskId) return;
  const idx = tasks.findIndex((t) => t.id === task.nextTaskId);
  if (idx === -1) {
    task.nextTaskId = null;
    return;
  }
  const next = tasks[idx];
  if (next.status !== 'todo') return;
  tasks.splice(idx, 1);
  if (next.googleEventId) deleteTaskFromCalendar(next.googleEventId);
  task.nextTaskId = null;
}

function taskMeta(task, today) {
  const overdue = task.dueDate && task.dueDate < today && task.status !== 'done';
  const label = overdue ? 'Overdue' : TASK_STATUS_LABELS[task.status];
  return { overdue, label };
}

function taskMetaHTML(task, today) {
  const { label } = taskMeta(task, today);
  // Each value stays on one line; only the gaps between them may wrap.
  const parts = [label, task.dueDate && dueLabel(task.dueDate, today),
    Number.isInteger(task.minutes) && task.minutes > 0 && `${task.minutes} min`,
    reminderTime(task) && `⏰ ${reminderTime(task)}`].filter(Boolean);
  const text = parts.map((x) => `<span class="nowrap">${escapeHtml(x)}</span>`).join(' · ');
  const priority = task.priority && PRIORITY_LABELS[task.priority] ? task.priority : 'medium';
  const priorityBadge = `<span class="priority-badge ${priority}">${escapeHtml(PRIORITY_LABELS[priority])}</span>`;
  const repeatBadge = task.recurrence && RECURRENCE_LABELS[task.recurrence]
    ? `<span class="sync-badge">🔁 ${escapeHtml(RECURRENCE_LABELS[task.recurrence])}</span>`
    : '';
  const goal = task.goalId && goals.find((g) => g.id === task.goalId);
  const goalBadge = goal ? `<span class="sync-badge">🎯 ${escapeHtml(goal.title)}</span>` : '';
  const project = projects.find((p) => p.id === taskProjectId(task));
  const projectBadge = project ? `<span class="sync-badge">📁 ${escapeHtml(project.name)}</span>` : '';
  const syncBadge = task.googleEventId ? '<span class="sync-badge">📅 synced</span>' : '';
  return `${text} ${priorityBadge}${repeatBadge}${goalBadge}${projectBadge}${syncBadge}`;
}

function taskCardHTML(task, today) {
  const { overdue } = taskMeta(task, today);
  return `
    <button class="check-btn ${task.status === 'done' ? 'done' : ''}" data-id="${escapeHtml(task.id)}" aria-label="Mark done">${task.status === 'done' ? '✓' : ''}</button>
    <div class="item-main">
      <div class="item-title" data-title>${escapeHtml(task.title)}</div>
      <div class="item-meta ${overdue ? 'overdue' : ''}" data-meta>${taskMetaHTML(task, today)}</div>
    </div>
    <button class="edit-btn" data-edit="${escapeHtml(task.id)}" aria-label="Edit">✎</button>
    <button class="delete-btn" data-delete="${escapeHtml(task.id)}" aria-label="Delete">✕</button>
  `;
}

function sortedTasks() {
  return [...tasks].sort(
    (a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999') || priorityRank(a) - priorityRank(b)
  );
}

function renderTasks() {
  const list = document.getElementById('taskList');
  list.innerHTML = '';
  if (tasks.length === 0) {
    list.innerHTML = '<li class="empty-state">No tasks yet. Add one above.</li>';
    return;
  }
  const today = todayKey();
  sortedTasks().forEach((task) => {
    const li = document.createElement('li');
    li.className = 'item-card';
    li.dataset.id = task.id;
    li.innerHTML = taskCardHTML(task, today);
    list.appendChild(li);
  });
}

// ---------- Task board (kanban) ----------
function renderBoard() {
  const board = document.getElementById('taskBoard');
  board.innerHTML = '';
  const today = todayKey();
  const byStatus = sortedTasks().reduce(
    (acc, t) => {
      (acc[t.status] || acc.todo).push(t);
      return acc;
    },
    { todo: [], in_progress: [], done: [] }
  );

  TASK_STATUSES.forEach((status) => {
    const col = document.createElement('div');
    col.className = 'board-column';
    col.dataset.status = status;
    const statusIdx = TASK_STATUSES.indexOf(status);
    const cards = byStatus[status]
      .map((task) => {
        const { overdue } = taskMeta(task, today);
        return `
        <li class="item-card board-card" draggable="true" data-id="${escapeHtml(task.id)}">
          <div class="item-main">
            <div class="item-title" data-title>${escapeHtml(task.title)}</div>
            <div class="item-meta ${overdue ? 'overdue' : ''}" data-meta>${taskMetaHTML(task, today)}</div>
          </div>
          <div class="board-card-actions">
            <button class="board-move-btn" data-move="prev" data-id="${escapeHtml(task.id)}" aria-label="Move left" ${statusIdx === 0 ? 'disabled' : ''}>‹</button>
            <button class="board-move-btn" data-move="next" data-id="${escapeHtml(task.id)}" aria-label="Move right" ${statusIdx === TASK_STATUSES.length - 1 ? 'disabled' : ''}>›</button>
            <button class="edit-btn" data-edit="${escapeHtml(task.id)}" aria-label="Edit">✎</button>
            <button class="delete-btn" data-delete="${escapeHtml(task.id)}" aria-label="Delete">✕</button>
          </div>
        </li>`;
      })
      .join('');
    col.innerHTML = `
      <div class="board-column-header">
        <span>${escapeHtml(TASK_STATUS_LABELS[status])}</span>
        <span class="board-count">${byStatus[status].length}</span>
      </div>
      <ul class="board-card-list">${cards || '<li class="empty-state board-empty">No tasks</li>'}</ul>
    `;
    board.appendChild(col);
  });
}

function setTaskStatus(id, newStatus) {
  const task = tasks.find((t) => t.id === id);
  if (!task || task.status === newStatus) return;
  const wasDone = task.status === 'done';
  task.status = newStatus;
  if (newStatus === 'done' && !wasDone) spawnNextOccurrence(task);
  else if (wasDone && newStatus !== 'done') retractNextOccurrence(task);
  save(STORAGE_KEYS.tasks, tasks);
  // Kanban status has no Google Calendar equivalent, so this deliberately
  // never calls pushTaskToCalendar() on the task itself — only title/date
  // edits sync (a spawned repeat occurrence is pushed as its own new task).
  renderTasksAndGoals();
  renderDashboard();
}

// ---------- List / Board view toggle ----------
let taskViewMode = load(STORAGE_KEYS.taskViewMode, 'list');

function renderTasksView() {
  const isBoard = taskViewMode === 'board';
  document.getElementById('taskList').hidden = isBoard;
  document.getElementById('taskBoard').hidden = !isBoard;
  document.querySelectorAll('#taskViewToggle .view-toggle-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === taskViewMode);
  });
  if (isBoard) renderBoard();
  else renderTasks();
}

document.getElementById('taskViewToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-view]');
  if (!btn) return;
  taskViewMode = btn.dataset.view;
  save(STORAGE_KEYS.taskViewMode, taskViewMode);
  renderTasksView();
});

// Shared by the Tasks form and Quick Add. Returns the task, or null if it
// couldn't be saved (e.g. storage full).
function addTask(fields) {
  const task = makeTask(fields);
  tasks.push(task);
  if (!save(STORAGE_KEYS.tasks, tasks)) {
    tasks.pop();
    return null;
  }
  renderTasksAndGoals();
  renderDashboard();
  pushTaskToCalendar(task);
  return task;
}

// The extra task fields stay tucked away until asked for; the choice is remembered.
const taskMoreBtn = document.getElementById('taskMoreBtn');
const taskMoreOptions = document.getElementById('taskMoreOptions');

// How many extra fields differ from their defaults, so a collapsed form still says so.
function updateTaskMoreNote() {
  const set = [
    document.getElementById('taskDate').value,
    document.getElementById('taskPriority').value !== 'medium',
    document.getElementById('taskRepeat').value,
    document.getElementById('taskGoal').value,
    document.getElementById('taskProject').value,
  ].filter(Boolean).length;
  document.getElementById('taskMoreNote').textContent = set && taskMoreOptions.hidden ? `· ${set} set` : '';
}

function setTaskMore(open) {
  taskMoreOptions.hidden = !open;
  taskMoreBtn.setAttribute('aria-expanded', String(open));
  document.getElementById('taskMoreLabel').textContent = open ? 'Fewer options' : 'More options';
  updateTaskMoreNote();
}

taskMoreBtn.addEventListener('click', () => {
  const open = taskMoreOptions.hidden;
  setTaskMore(open);
  save(STORAGE_KEYS.taskFormMore, open);
});
taskMoreOptions.addEventListener('change', updateTaskMoreNote);
setTaskMore(load(STORAGE_KEYS.taskFormMore, false) === true);

document.getElementById('taskForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('taskInput');
  const dateInput = document.getElementById('taskDate');
  const title = input.value.trim();
  if (!title) return;
  const repeatSel = document.getElementById('taskRepeat');
  const prioritySel = document.getElementById('taskPriority');
  const goalSel = document.getElementById('taskGoal');
  const projectSel = document.getElementById('taskProject');
  const recurrence = repeatSel.value || null;
  const task = addTask({
    title,
    // A repeating task needs an anchor date to repeat from.
    dueDate: dateInput.value || (recurrence ? todayKey() : null),
    priority: prioritySel.value,
    recurrence,
    goalId: goalSel.value || null,
    projectId: projectSel.value || null,
  });
  if (!task) return;
  input.value = '';
  dateInput.value = '';
  repeatSel.value = '';
  prioritySel.value = 'medium';
  goalSel.value = '';
  projectSel.value = '';
  updateTaskMoreNote();
});

document.getElementById('taskList').addEventListener('click', (e) => {
  const checkBtn = e.target.closest('.check-btn');
  const editBtn = e.target.closest('[data-edit]');
  const delBtn = e.target.closest('[data-delete]');
  if (checkBtn) {
    const task = tasks.find((t) => t.id === checkBtn.dataset.id);
    setTaskStatus(task.id, task.status === 'done' ? 'todo' : 'done');
  } else if (editBtn) {
    startTaskEdit(editBtn.dataset.edit);
  } else if (delBtn) {
    queueDelete('task', tasks, delBtn.dataset.delete, renderTasksAndGoals);
  }
});

document.getElementById('taskBoard').addEventListener('click', (e) => {
  const moveBtn = e.target.closest('[data-move]');
  const editBtn = e.target.closest('[data-edit]');
  const delBtn = e.target.closest('[data-delete]');
  if (moveBtn) {
    const task = tasks.find((t) => t.id === moveBtn.dataset.id);
    const idx = TASK_STATUSES.indexOf(task.status) + (moveBtn.dataset.move === 'next' ? 1 : -1);
    if (idx >= 0 && idx < TASK_STATUSES.length) setTaskStatus(task.id, TASK_STATUSES[idx]);
  } else if (editBtn) {
    startTaskEdit(editBtn.dataset.edit);
  } else if (delBtn) {
    queueDelete('task', tasks, delBtn.dataset.delete, renderTasksAndGoals);
  }
});

document.getElementById('taskBoard').addEventListener('dragstart', (e) => {
  const card = e.target.closest('.board-card');
  if (!card) return;
  e.dataTransfer.setData('text/plain', card.dataset.id);
  card.classList.add('dragging');
});

document.getElementById('taskBoard').addEventListener('dragend', (e) => {
  const card = e.target.closest('.board-card');
  if (card) card.classList.remove('dragging');
});

document.getElementById('taskBoard').addEventListener('dragover', (e) => {
  const col = e.target.closest('.board-column');
  if (!col) return;
  e.preventDefault();
  col.classList.add('drag-over');
});

document.getElementById('taskBoard').addEventListener('dragleave', (e) => {
  const col = e.target.closest('.board-column');
  if (col) col.classList.remove('drag-over');
});

document.getElementById('taskBoard').addEventListener('drop', (e) => {
  const col = e.target.closest('.board-column');
  if (!col) return;
  e.preventDefault();
  col.classList.remove('drag-over');
  const id = e.dataTransfer.getData('text/plain');
  if (id) setTaskStatus(id, col.dataset.status);
});

function startTaskEdit(id) {
  const task = tasks.find((t) => t.id === id);
  const li = document.querySelector(`#taskList [data-id="${CSS.escape(id)}"], #taskBoard [data-id="${CSS.escape(id)}"]`);
  const titleEl = li.querySelector('[data-title]');
  const metaEl = li.querySelector('[data-meta]');

  const wrap = document.createElement('div');
  wrap.className = 'edit-goal';
  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'edit-input';
  titleInput.value = task.title;
  const dateInput = document.createElement('input');
  dateInput.type = 'date';
  dateInput.className = 'edit-input';
  dateInput.value = task.dueDate || '';
  const prioritySelect = document.createElement('select');
  prioritySelect.className = 'edit-input';
  prioritySelect.setAttribute('aria-label', 'Priority');
  prioritySelect.innerHTML = PRIORITIES.map(
    (p) => `<option value="${p}"${p === (task.priority || 'medium') ? ' selected' : ''}>${PRIORITY_LABELS[p]} priority</option>`
  ).join('');
  const repeatSelect = document.createElement('select');
  repeatSelect.className = 'edit-input';
  repeatSelect.setAttribute('aria-label', 'Repeat');
  repeatSelect.innerHTML =
    `<option value="">Does not repeat</option>` +
    Object.entries(RECURRENCE_LABELS)
      .map(([k, label]) => `<option value="${k}"${k === task.recurrence ? ' selected' : ''}>Repeats ${label.toLowerCase()}</option>`)
      .join('');
  const goalSelect = document.createElement('select');
  goalSelect.className = 'edit-input';
  goalSelect.setAttribute('aria-label', 'Goal');
  goalSelect.innerHTML = goalOptionsHTML(task.goalId);
  const projectSelect = document.createElement('select');
  projectSelect.className = 'edit-input';
  projectSelect.setAttribute('aria-label', 'Project');
  projectSelect.innerHTML = projectOptionsHTML(task.projectId);
  const remind = reminderInput(task);
  const controls = [titleInput, dateInput, remind.input, prioritySelect, repeatSelect, goalSelect, projectSelect];
  controls.forEach((el) => wrap.appendChild(el));

  titleEl.replaceWith(wrap);
  metaEl.remove();
  titleInput.focus();
  titleInput.select();

  const commit = () => {
    const val = titleInput.value.trim();
    if (val) {
      task.title = val;
      task.recurrence = repeatSelect.value || null;
      // A repeating task needs an anchor date to repeat from.
      task.dueDate = dateInput.value || (task.recurrence ? todayKey() : null);
      task.priority = prioritySelect.value;
      task.goalId = goalSelect.value || null;
      task.projectId = projectSelect.value || null;
      remind.apply(task);
      save(STORAGE_KEYS.tasks, tasks);
      pushTaskToCalendar(task);
      renderDashboard();
    }
    renderTasksAndGoals();
  };
  controls.forEach((el) => {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit();
      else if (e.key === 'Escape') renderTasksAndGoals();
    });
    el.addEventListener('blur', () => {
      setTimeout(() => {
        if (!wrap.contains(document.activeElement)) commit();
      }, 0);
    });
  });
}

// ---------- Quick Add ----------
// Rule-based natural-language parsing (no AI, works offline). Recognises:
//   dates:      today, tomorrow, in 3 days, next week, friday, next friday,
//               dec 25, 25 dec, 2026-12-25 (optionally after by/on/due/before)
//   repeats:    every day|week|month, every monday, or a trailing
//               daily|weekly|monthly
//   priority:   !high !medium !low, or "high priority"
//   goal:       #run matches a goal whose title contains "run"
//   project:    @home matches a project whose name contains "home"
const QA_WEEKDAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
const QA_WEEKDAY_ABBR = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, weds: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
const QA_MONTHS = {
  january: 0, jan: 0, february: 1, feb: 1, march: 2, mar: 2, april: 3, apr: 3, may: 4, june: 5, jun: 5,
  july: 6, jul: 6, august: 7, aug: 7, september: 8, sept: 8, sep: 8, october: 9, oct: 9,
  november: 10, nov: 10, december: 11, dec: 11,
};
const QA_PREP = '(?:(?:by|on|due|due on|before|until)\\s+)?';
const qaAlt = (obj) => Object.keys(obj).sort((a, b) => b.length - a.length).join('|');

function parseQuickAdd(input, now = new Date(), goalList = goals, projectList = projects) {
  let text = ` ${input} `;
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const result = {
    title: '',
    dueDate: null,
    recurrence: null,
    priority: 'medium',
    goalId: null,
    unmatchedGoal: null,
    projectId: null,
    unmatchedProject: null,
  };
  const take = (re) => {
    const m = text.match(re);
    if (m) text = text.replace(re, ' ');
    return m;
  };
  const shift = (n) => {
    const d = new Date(base);
    d.setDate(d.getDate() + n);
    return d;
  };
  // Next occurrence of a weekday. includeToday=false means strictly after today.
  const weekdayDate = (target, includeToday) => {
    let diff = (target - base.getDay() + 7) % 7;
    if (diff === 0 && !includeToday) diff = 7;
    return shift(diff);
  };
  const mondayOf = (d) => {
    const m = new Date(d);
    m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
    return localDateKey(m);
  };

  // Priority
  let m;
  if ((m = take(/\s!(high|h|medium|med|m|low|l)(?=\s)/i))) {
    const k = m[1].toLowerCase()[0];
    result.priority = k === 'h' ? 'high' : k === 'l' ? 'low' : 'medium';
  } else if ((m = take(/\b(high|medium|low)\s+priority\b/i))) {
    result.priority = m[1].toLowerCase();
  }

  // Goal (#tag)
  const norm = (str) => str.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  text = text.replace(/\s#([\p{L}\p{N}_-]+)(?=\s)/gu, (whole, tag) => {
    const tagN = norm(tag);
    if (result.goalId || tagN.length < 2) return whole;
    const matches = goalList.filter((g) => norm(g.title).includes(tagN));
    const best = matches.find((g) => norm(g.title).startsWith(tagN)) || matches[0];
    if (best) {
      result.goalId = best.id;
      return ' ';
    }
    result.unmatchedGoal = result.unmatchedGoal || tag;
    return whole;
  });

  // Project (@name)
  text = text.replace(/\s@([\p{L}\p{N}_-]+)(?=\s)/gu, (whole, tag) => {
    const tagN = norm(tag);
    if (result.projectId || tagN.length < 2) return whole;
    const matches = projectList.filter((p) => norm(p.name).includes(tagN));
    const best = matches.find((p) => norm(p.name).startsWith(tagN)) || matches[0];
    if (best) {
      result.projectId = best.id;
      return ' ';
    }
    result.unmatchedProject = result.unmatchedProject || tag;
    return whole;
  });

  // Repeat
  let anchorWeekday = null;
  if ((m = take(new RegExp(`\\bevery\\s+(${qaAlt(QA_WEEKDAYS)})\\b`, 'i')))) {
    result.recurrence = 'weekly';
    anchorWeekday = QA_WEEKDAYS[m[1].toLowerCase()];
  } else if ((m = take(/\bevery\s+(day|week|month)\b/i))) {
    result.recurrence = { day: 'daily', week: 'weekly', month: 'monthly' }[m[1].toLowerCase()];
  } else if ((m = take(/\s(daily|weekly|monthly)\s*$/i))) {
    result.recurrence = m[1].toLowerCase();
  }

  // Due date
  const fromKey = (d) => localDateKey(d);
  if ((m = take(/\b(\d{4})-(\d{2})-(\d{2})\b/))) {
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    if (d.getMonth() === +m[2] - 1) result.dueDate = fromKey(d);
  } else if ((m = take(new RegExp(`${QA_PREP}\\bin\\s+(\\d{1,3})\\s+(day|days|week|weeks|month|months)\\b`, 'i')))) {
    const n = +m[1];
    const unit = m[2].toLowerCase();
    if (unit.startsWith('month')) {
      const d = new Date(base);
      d.setMonth(d.getMonth() + n);
      result.dueDate = fromKey(d);
    } else {
      result.dueDate = fromKey(shift(unit.startsWith('week') ? n * 7 : n));
    }
  } else if (take(new RegExp(`${QA_PREP}\\bday after tomorrow\\b`, 'i'))) {
    result.dueDate = fromKey(shift(2));
  } else if (take(new RegExp(`${QA_PREP}\\b(?:tomorrow|tmrw|tmr)\\b`, 'i'))) {
    result.dueDate = fromKey(shift(1));
  } else if (take(new RegExp(`${QA_PREP}\\b(?:today|tonight)\\b`, 'i'))) {
    result.dueDate = fromKey(base);
  } else if (take(new RegExp(`${QA_PREP}\\bnext\\s+week\\b`, 'i'))) {
    result.dueDate = fromKey(shift(7));
  } else if (take(new RegExp(`${QA_PREP}\\bnext\\s+month\\b`, 'i'))) {
    const d = new Date(base);
    d.setMonth(d.getMonth() + 1);
    result.dueDate = fromKey(d);
  } else {
    const monthRe = new RegExp(
      `${QA_PREP}\\b(?:(${qaAlt(QA_MONTHS)})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${qaAlt(QA_MONTHS)}))\\b`,
      'i'
    );
    const mm = text.match(monthRe);
    const monthIdx = mm && QA_MONTHS[(mm[1] || mm[4]).toLowerCase()];
    const dayNum = mm && +(mm[2] || mm[3]);
    if (mm && dayNum >= 1 && dayNum <= 31) {
      let d = new Date(base.getFullYear(), monthIdx, dayNum);
      if (d.getMonth() === monthIdx) {
        if (d < base) d = new Date(base.getFullYear() + 1, monthIdx, dayNum);
        if (d.getMonth() === monthIdx) {
          text = text.replace(monthRe, ' ');
          result.dueDate = fromKey(d);
        }
      }
    }
    if (!result.dueDate) {
      const fullRe = new RegExp(`${QA_PREP}\\b(?:(next|this)\\s+)?(${qaAlt(QA_WEEKDAYS)})\\b`, 'i');
      const abbrRe = new RegExp(`(?:by|on|next|this|due|before|until)\\s+(?:(next|this)\\s+)?(${qaAlt(QA_WEEKDAY_ABBR)})\\b`, 'i');
      const wm = take(fullRe) || take(abbrRe);
      if (wm) {
        const wd = QA_WEEKDAYS[wm[2].toLowerCase()] ?? QA_WEEKDAY_ABBR[wm[2].toLowerCase()];
        let d = weekdayDate(wd, false);
        // "next friday" means the one in next week, not later this week.
        if (wm[1] && wm[1].toLowerCase() === 'next' && mondayOf(d) === mondayOf(base)) d = shift(Math.round((d - base) / 86400000) + 7);
        result.dueDate = fromKey(d);
      }
    }
  }

  if (result.recurrence && !result.dueDate) {
    result.dueDate = fromKey(anchorWeekday !== null ? weekdayDate(anchorWeekday, true) : base);
  }

  let title = text.replace(/\s+/g, ' ').trim().replace(/^[\s,;:.\-–]+|[\s,;:\-–]+$/g, '');
  if (title) title = title[0].toUpperCase() + title.slice(1);
  result.title = title;
  return result;
}

function describeQuickAdd(parsed) {
  const bits = [`“${parsed.title}”`];
  if (parsed.dueDate) {
    bits.push(
      'due ' +
        new Date(`${parsed.dueDate}T00:00:00`).toLocaleDateString(undefined, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        })
    );
  }
  if (parsed.recurrence) bits.push(`🔁 ${RECURRENCE_LABELS[parsed.recurrence]}`);
  if (parsed.priority !== 'medium') bits.push(`${PRIORITY_LABELS[parsed.priority]} priority`);
  const goal = parsed.goalId && goals.find((g) => g.id === parsed.goalId);
  if (goal) bits.push(`🎯 ${goal.title}`);
  const project = parsed.projectId && projects.find((p) => p.id === parsed.projectId);
  if (project) bits.push(`📁 ${project.name}`);
  return bits.join(' · ');
}

const quickAddInput = document.getElementById('quickAddInput');
const quickAddPreview = document.getElementById('quickAddPreview');
let quickAddStatusTimer = null;

function setQuickAddPreview(text, isError = false) {
  clearTimeout(quickAddStatusTimer);
  quickAddPreview.textContent = text;
  quickAddPreview.classList.toggle('error', isError);
}

quickAddInput.addEventListener('input', () => {
  const value = quickAddInput.value.trim();
  if (!value) {
    setQuickAddPreview('');
    return;
  }
  const parsed = parseQuickAdd(value);
  if (!parsed.title) {
    setQuickAddPreview('Add a task name, e.g. “pay rent tomorrow”.');
    return;
  }
  const notes = [];
  if (parsed.unmatchedGoal) notes.push(`no goal matches #${parsed.unmatchedGoal}`);
  if (parsed.unmatchedProject) notes.push(`no project matches @${parsed.unmatchedProject}`);
  const note = notes.length ? ` (${notes.join('; ')})` : '';
  setQuickAddPreview(`Will add ${describeQuickAdd(parsed)}${note}`);
});

document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
  e.preventDefault();
  quickAddInput.focus();
});

quickAddInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    quickAddInput.value = '';
    setQuickAddPreview('');
  }
});

document.getElementById('quickAddForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = quickAddInput.value.trim();
  if (!value) return;
  const parsed = parseQuickAdd(value);
  if (!parsed.title) {
    setQuickAddPreview('Add a task name first, e.g. “pay rent tomorrow”.', true);
    return;
  }
  const task = addTask({
    title: parsed.title,
    dueDate: parsed.dueDate,
    priority: parsed.priority,
    recurrence: parsed.recurrence,
    goalId: parsed.goalId,
    projectId: parsed.projectId,
  });
  if (!task) return;
  quickAddInput.value = '';
  setQuickAddPreview(`Added ${describeQuickAdd(parsed)}`);
  quickAddStatusTimer = setTimeout(() => setQuickAddPreview(''), 5000);
});

// ---------- .ics import / export ----------
// Lets tasks round-trip through any calendar app (not just Google): export
// writes a standard iCalendar file, import reads one (e.g. a forwarded
// meeting invite) and turns each VEVENT into a task.
function icsUnescapeText(str) {
  return str.replace(/\\n/gi, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

function icsEscapeText(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function icsDateValueToLocalDateKey(value) {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(value || '');
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function parseICS(text) {
  // Unfold RFC5545 continuation lines (a line starting with a space/tab
  // continues the previous line) before parsing property:value pairs.
  const rawLines = text.split(/\r\n|\n|\r/);
  const lines = [];
  rawLines.forEach((line) => {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  });

  const events = [];
  let current = null;
  lines.forEach((line) => {
    if (line === 'BEGIN:VEVENT') {
      current = {};
    } else if (line === 'END:VEVENT') {
      if (current) events.push(current);
      current = null;
    } else if (current) {
      const idx = line.indexOf(':');
      if (idx === -1) return;
      const key = line.slice(0, idx).split(';')[0].toUpperCase();
      const value = line.slice(idx + 1);
      if (key === 'SUMMARY') current.summary = icsUnescapeText(value);
      else if (key === 'DTSTART') current.dtstart = value;
      else if (key === 'UID') current.uid = value;
    }
  });

  return events
    .map((ev) => ({
      title: ev.summary || 'Untitled event',
      dueDate: icsDateValueToLocalDateKey(ev.dtstart),
      uid: ev.uid || null,
    }))
    .filter((ev) => ev.dueDate);
}

function exportTasksAsICS() {
  const withDates = tasks.filter((t) => t.dueDate);
  if (withDates.length === 0) {
    showWarning('No tasks with a due date to export.');
    return;
  }
  const stampDate = `${todayKey().replace(/-/g, '')}T000000Z`;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ApplesOnly//Tasks//EN', 'CALSCALE:GREGORIAN'];
  withDates.forEach((t) => {
    const dateStr = t.dueDate.replace(/-/g, '');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${t.icsUid || t.id}@applesonly`,
      `DTSTAMP:${stampDate}`,
      `DTSTART;VALUE=DATE:${dateStr}`,
      `DTEND;VALUE=DATE:${dateStr}`,
      `SUMMARY:${icsEscapeText(t.title)}`,
      `STATUS:${t.status === 'done' ? 'CONFIRMED' : 'NEEDS-ACTION'}`,
      'END:VEVENT'
    );
  });
  lines.push('END:VCALENDAR');

  const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `apples-only-tasks-${todayKey()}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

let pendingICSImport = null;

function handleICSFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let events;
    try {
      events = parseICS(reader.result);
    } catch {
      showWarning("Could not read that .ics file.");
      return;
    }
    if (events.length === 0) {
      showWarning('No dated events found in that file.');
      return;
    }
    pendingICSImport = events;
    document.getElementById('icsImportSummary').textContent =
      `Found ${events.length} event(s) in this file. Add them as tasks?`;
    document.getElementById('icsImportConfirm').classList.add('visible');
  };
  reader.readAsText(file);
}

function confirmICSImport() {
  if (!pendingICSImport) return;
  const existingUids = new Set(tasks.map((t) => t.icsUid).filter(Boolean));
  const newTasks = [];
  pendingICSImport.forEach((ev) => {
    if (ev.uid && existingUids.has(ev.uid)) return; // already imported previously
    const task = makeTask({ title: ev.title, dueDate: ev.dueDate, icsUid: ev.uid || null });
    tasks.push(task);
    newTasks.push(task);
  });
  const skipped = pendingICSImport.length - newTasks.length;
  save(STORAGE_KEYS.tasks, tasks);
  renderTasksAndGoals();
  renderDashboard();
  newTasks.forEach((task) => {
    if (task.dueDate) pushTaskToCalendar(task);
  });
  cancelICSImport();
  showWarning(`Imported ${newTasks.length} task(s).${skipped ? ` Skipped ${skipped} already-imported duplicate(s).` : ''}`);
}

function cancelICSImport() {
  pendingICSImport = null;
  document.getElementById('icsImportConfirm').classList.remove('visible');
  document.getElementById('icsImportFile').value = '';
}

document.getElementById('icsExportBtn').addEventListener('click', exportTasksAsICS);
document.getElementById('icsImportFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) handleICSFile(file);
});
document.getElementById('icsImportConfirmBtn').addEventListener('click', confirmICSImport);
document.getElementById('icsImportCancelBtn').addEventListener('click', cancelICSImport);

// ---------- Backup: export / import ----------
function hasAnyData() {
  return habits.length > 0 || journal.length > 0 || goals.length > 0 || tasks.length > 0 || projects.length > 0 || expenses.length > 0;
}

function daysSinceLastBackup() {
  const last = load(STORAGE_KEYS.lastBackupAt, null);
  if (!last) return Infinity;
  return (Date.now() - last) / (1000 * 60 * 60 * 24);
}

// ---------- Password-protected backups ----------
// Done entirely in the browser: the password never leaves this device. The key
// comes from the password via PBKDF2 (SHA-256, many rounds, so guessing is slow),
// and the data is sealed with AES-GCM, which also detects any tampering.
const PROTECTED_BACKUP_FORMAT = 'lifetracker-protected-backup';
const BACKUP_KDF_ITERATIONS = 600000;
const MIN_BACKUP_PASSWORD = 8;
const canProtectBackups = Boolean(window.crypto && crypto.subtle && window.isSecureContext);

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function base64ToBytes(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function backupKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function protectBackup(json, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await backupKey(password, salt, BACKUP_KDF_ITERATIONS);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(json)));
  return JSON.stringify({
    format: PROTECTED_BACKUP_FORMAT,
    version: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: BACKUP_KDF_ITERATIONS, salt: bytesToBase64(salt) },
    cipher: { name: 'AES-GCM', iv: bytesToBase64(iv) },
    data: bytesToBase64(sealed),
  }, null, 2);
}

async function unprotectBackup(file, password) {
  const iterations = Number(file.kdf && file.kdf.iterations);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 10000000) throw new Error('This backup file is damaged.');
  const key = await backupKey(password, base64ToBytes(file.kdf.salt), iterations);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(file.cipher.iv) }, key, base64ToBytes(file.data));
  } catch {
    throw new Error('That password is not right (or the file has been changed).');
  }
  return JSON.parse(new TextDecoder().decode(plain));
}

function isProtectedBackup(data) {
  return Boolean(data && data.format === PROTECTED_BACKUP_FORMAT && data.kdf && data.cipher && typeof data.data === 'string');
}

async function exportBackup(password = '') {
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    exportedAt: Date.now(),
    habits,
    journal,
    goals,
    tasks,
    projects,
    money,
    expenses,
    wheelRatings,
    checkins,
    imports: importLog,
  };
  const json = JSON.stringify(payload, null, 2);
  const body = password ? await protectBackup(json, password) : json;
  const blob = new Blob([body], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = todayKey();
  a.href = url;
  a.download = `apples-only-backup-${stamp}${password ? '-protected' : ''}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  save(STORAGE_KEYS.lastBackupAt, Date.now());
  renderDashboard();
}

function isValidBackup(data) {
  return (
    data &&
    typeof data === 'object' &&
    Array.isArray(data.habits) &&
    Array.isArray(data.journal) &&
    Array.isArray(data.goals) &&
    (data.tasks === undefined || Array.isArray(data.tasks)) &&
    (data.projects === undefined || Array.isArray(data.projects)) &&
    (data.expenses === undefined || Array.isArray(data.expenses)) &&
    (data.checkins === undefined || Array.isArray(data.checkins))
  );
}

let pendingImport = null;
let pendingProtected = null; // a password-protected file waiting for its password
let pendingImportDone = 'Backup imported.';

function contentsText(data) {
  const n = (v) => (Array.isArray(v) ? v.length : 0);
  const journalCount = n(data.journal);
  return (
    `${n(data.habits)} habit(s), ${journalCount} journal entr${journalCount === 1 ? 'y' : 'ies'}, ` +
    `${n(data.goals)} goal(s), ${n(data.tasks)} task(s), ${n(data.projects)} project(s), and ${n(data.expenses)} spending entr${n(data.expenses) === 1 ? 'y' : 'ies'}`
  );
}

// Shows the "replace my data?" step for a backup file or an earlier version.
function askToReplace(data, { intro, button, done }) {
  pendingImport = data;
  pendingImportDone = done;
  const keepsVersion = window.CloudSync && CloudSync.isEnabled();
  document.getElementById('importSummary').textContent =
    `${intro} ${contentsText(data)}. This replaces your current data` +
    (keepsVersion ? '; your current data is kept under Earlier versions, so you can switch back.' : '. You can Undo straight afterwards.') +
    ' Continue?';
  document.getElementById('importConfirmBtn').textContent = button;
  const box = document.getElementById('importConfirm');
  box.classList.add('visible');
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function acceptBackupData(data) {
  if (!isValidBackup(data)) {
    showWarning('That file doesn’t look like an ApplesOnly backup.');
    return;
  }
  askToReplace(data, {
    intro: `This backup${data.exportedAt ? ` from ${new Date(data.exportedAt).toLocaleString()}` : ''} has`,
    button: 'Replace my data',
    done: 'Backup imported.',
  });
}

function handleImportFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try {
      data = JSON.parse(reader.result);
    } catch {
      showWarning('That file isn’t valid JSON.');
      return;
    }
    if (isProtectedBackup(data)) {
      if (!canProtectBackups) {
        showWarning('This browser can’t open password-protected backups here. Use the app over https.');
        return;
      }
      pendingProtected = data;
      document.getElementById('importPasswordError').textContent = '';
      document.getElementById('importPassword').value = '';
      document.getElementById('importPasswordPanel').classList.add('visible');
      document.getElementById('importPassword').focus();
      return;
    }
    acceptBackupData(data);
  };
  reader.readAsText(file);
}

function closeImportPassword() {
  pendingProtected = null;
  document.getElementById('importPassword').value = '';
  document.getElementById('importPasswordPanel').classList.remove('visible');
  document.getElementById('importFile').value = '';
}

document.getElementById('importPasswordPanel').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingProtected) return;
  const btn = document.getElementById('importPasswordBtn');
  const err = document.getElementById('importPasswordError');
  btn.disabled = true;
  btn.textContent = 'Unlocking…';
  try {
    const data = await unprotectBackup(pendingProtected, document.getElementById('importPassword').value);
    closeImportPassword();
    acceptBackupData(data);
  } catch (error) {
    err.textContent = error.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Unlock';
  }
});
document.getElementById('importPasswordCancelBtn').addEventListener('click', closeImportPassword);

// ---------- Export panel (optional password) ----------
const exportPanel = document.getElementById('exportPanel');

function closeExportPanel() {
  exportPanel.classList.remove('visible');
  document.getElementById('exportPassword').value = '';
  document.getElementById('exportPassword2').value = '';
  document.getElementById('exportError').textContent = '';
}

exportPanel.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = document.getElementById('exportPassword').value;
  const pw2 = document.getElementById('exportPassword2').value;
  const err = document.getElementById('exportError');
  if (pw || pw2) {
    if (pw.length < MIN_BACKUP_PASSWORD) return (err.textContent = `Use at least ${MIN_BACKUP_PASSWORD} characters.`);
    if (pw !== pw2) return (err.textContent = 'The two passwords don’t match.');
  }
  const btn = document.getElementById('exportGoBtn');
  btn.disabled = true;
  try {
    await exportBackup(pw);
    closeExportPanel();
  } catch {
    err.textContent = 'Couldn’t create the backup. Please try again.';
  } finally {
    btn.disabled = false;
  }
});
document.getElementById('exportCancelBtn').addEventListener('click', closeExportPanel);

function confirmImport() {
  if (!pendingImport) return;
  // Have the account keep what it has now as an earlier version first.
  if (window.CloudSync && CloudSync.isEnabled()) CloudSync.keepVersionBeforeNextSave();
  const previous = { habits, journal, goals, tasks, projects, money, expenses, importLog, checkins };
  const migrated = migrate({
    habits: pendingImport.habits,
    journal: pendingImport.journal,
    goals: pendingImport.goals,
    tasks: Array.isArray(pendingImport.tasks) ? pendingImport.tasks : [],
    projects: Array.isArray(pendingImport.projects) ? pendingImport.projects : [],
    schemaVersion: pendingImport.schemaVersion || 0,
  });
  habits = migrated.habits;
  journal = migrated.journal;
  goals = migrated.goals;
  tasks = migrated.tasks;
  projects = migrated.projects;
  money = pendingImport.money && typeof pendingImport.money === 'object' ? pendingImport.money : {};
  save(STORAGE_KEYS.expenses, Array.isArray(pendingImport.expenses) ? pendingImport.expenses : []);
  expenses = loadExpenses();
  save(STORAGE_KEYS.habits, habits);
  save(STORAGE_KEYS.journal, journal);
  save(STORAGE_KEYS.goals, goals);
  save(STORAGE_KEYS.tasks, tasks);
  save(STORAGE_KEYS.projects, projects);
  save(STORAGE_KEYS.money, money);
  save(STORAGE_KEYS.schemaVersion, migrated.schemaVersion);
  importLog = Array.isArray(pendingImport.imports) ? pendingImport.imports : [];
  save(STORAGE_KEYS.imports, importLog);
  if (pendingImport.wheelRatings && typeof pendingImport.wheelRatings === 'object') {
    wheelRatings = pendingImport.wheelRatings;
    save(STORAGE_KEYS.wheelRatings, wheelRatings);
  }
  checkins = Array.isArray(pendingImport.checkins) ? pendingImport.checkins : [];
  save(STORAGE_KEYS.checkins, checkins);
  renderCheckins();
  renderHabits();
  renderJournal();
  renderTasksAndGoals();
  renderMoney();
  renderDashboard();
  cancelImport();
  showToast(pendingImportDone, () => {
    habits = previous.habits;
    journal = previous.journal;
    goals = previous.goals;
    tasks = previous.tasks;
    projects = previous.projects;
    money = previous.money;
    expenses = previous.expenses;
    importLog = previous.importLog;
    checkins = previous.checkins;
    save(STORAGE_KEYS.checkins, checkins);
    renderCheckins();
    save(STORAGE_KEYS.imports, importLog);
    save(STORAGE_KEYS.expenses, expenses);
    save(STORAGE_KEYS.habits, habits);
    save(STORAGE_KEYS.journal, journal);
    save(STORAGE_KEYS.goals, goals);
    save(STORAGE_KEYS.tasks, tasks);
    save(STORAGE_KEYS.projects, projects);
    save(STORAGE_KEYS.money, money);
    renderHabits();
    renderJournal();
    renderTasksAndGoals();
    renderMoney();
    renderDashboard();
    hideToast();
  });
}

function cancelImport() {
  pendingImport = null;
  document.getElementById('importConfirm').classList.remove('visible');
  document.getElementById('importFile').value = '';
}

document.getElementById('exportBtn').addEventListener('click', () => {
  if (!canProtectBackups) return exportBackup(); // no Web Crypto here (plain http): plain file only
  closeImportPassword();
  exportPanel.classList.add('visible');
  document.getElementById('exportPassword').focus();
});

// ---------- Import data (applesonly-import format) ----------
// Adds a plan from JSON (see docs/import-format.md and data-import.js). Only
// ever adds: existing items and settings are never changed. Each import is
// recorded, and "Undo last import" removes exactly the items it added (they
// carry its importBatch id).
let importLog = loadImportLog();
let pendingDataImport = null; // { batchId, source, plan }

function loadImportLog() {
  const list = load(STORAGE_KEYS.imports, []);
  return Array.isArray(list) ? list.filter((r) => r && typeof r.id === 'string' && typeof r.at === 'number') : [];
}

function planLists() {
  return { goals, habits, tasks, journal };
}

function knownGoalIds() {
  return goals.flatMap((g) => [g.id, g.importId].filter((v) => v != null).map(String));
}

const dataImportText = document.getElementById('dataImportText');
const dataImportErrors = document.getElementById('dataImportErrors');
const dataImportPreview = document.getElementById('dataImportPreview');

function clearDataImportResult() {
  pendingDataImport = null;
  dataImportErrors.hidden = true;
  dataImportErrors.innerHTML = '';
  dataImportPreview.classList.remove('visible');
}

function showDataImportErrors(errors) {
  const shown = errors.slice(0, 20);
  const more = errors.length - shown.length;
  dataImportErrors.innerHTML = `
    <p><strong>Nothing was imported.</strong> ${errors.length === 1 ? 'Fix this and check again:' : `Fix these ${errors.length} problems and check again:`}</p>
    <ul>${shown.map((e) => `<li>${escapeHtml(DataImport.formatError(e))}</li>`).join('')}</ul>
    ${more > 0 ? `<p>…and ${more} more.</p>` : ''}`;
  dataImportErrors.hidden = false;
  dataImportErrors.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function checkDataImport(text) {
  finalizePendingDelete(); // a delete waiting on Undo counts as done
  clearDataImportResult();
  const result = DataImport.parse(text, { knownGoalIds: knownGoalIds() });
  if (!result.ok) return showDataImportErrors(result.errors);
  const batchId = uid();
  const plan = DataImport.plan(result.data, planLists(), { batchId, uid });
  pendingDataImport = { batchId, source: result.data.source, plan };

  const skipped = plan.skipped.length;
  const from = result.data.source ? `From “${escapeHtml(result.data.source)}”. ` : '';
  const summary = document.getElementById('dataImportSummary');
  const confirmBtn = document.getElementById('dataImportConfirmBtn');
  if (plan.total === 0) {
    summary.innerHTML = `${from}<strong>Nothing new to add</strong> — all ${skipped} item${skipped === 1 ? ' is' : 's are'} already in your data.`;
    confirmBtn.hidden = true;
  } else {
    summary.innerHTML =
      `${from}<strong>Will add:</strong> ${escapeHtml(DataImport.describeCounts(plan.counts))}.` +
      (skipped ? ` <strong>Skipped (already exist):</strong> ${skipped}.` : '') +
      ' Nothing you already have changes.';
    confirmBtn.hidden = false;
  }
  const details = document.getElementById('dataImportSkipped');
  details.hidden = skipped === 0;
  details.open = false;
  document.getElementById('dataImportSkippedLabel').textContent = `Show what's skipped (${skipped})`;
  document.getElementById('dataImportSkippedList').innerHTML = plan.skipped
    .slice(0, 100)
    .map((s) => `<li>${escapeHtml(s.type)}: ${escapeHtml(s.title)}</li>`)
    .join('');
  dataImportPreview.classList.add('visible');
  dataImportPreview.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function saveCoreLists() {
  save(STORAGE_KEYS.goals, goals);
  save(STORAGE_KEYS.habits, habits);
  save(STORAGE_KEYS.tasks, tasks);
  save(STORAGE_KEYS.journal, journal);
}

function renderAfterImport() {
  renderHabits();
  renderJournal();
  renderTasksAndGoals();
  renderDashboard();
  renderImportHistory();
}

function confirmDataImport() {
  if (!pendingDataImport) return;
  const { batchId, source, plan } = pendingDataImport;
  if (window.CloudSync && CloudSync.isEnabled()) CloudSync.keepVersionBeforeNextSave();
  goals.push(...plan.add.goals);
  habits.push(...plan.add.habits);
  tasks.push(...plan.add.tasks);
  journal.push(...plan.add.journal);
  saveCoreLists();
  importLog.push({ id: batchId, at: Date.now(), source: source || '', counts: plan.counts, skipped: plan.skipped.length, undoneAt: null });
  save(STORAGE_KEYS.imports, importLog);
  plan.add.tasks.forEach((t) => {
    if (t.dueDate) pushTaskToCalendar(t);
  });
  dataImportText.value = '';
  document.getElementById('dataImportFile').value = '';
  clearDataImportResult();
  renderAfterImport();
  showToast(`Added ${DataImport.describeCounts(plan.counts)}.`, () => {
    hideToast();
    undoDataImport(batchId);
  });
}

function undoDataImport(batchId) {
  const record = importLog.find((r) => r.id === batchId);
  const gone = [...tasks].filter((t) => t.importBatch === batchId && t.googleEventId);
  const out = DataImport.undo(planLists(), batchId);
  ({ goals, habits, tasks, journal } = out);
  saveCoreLists();
  if (record) record.undoneAt = Date.now();
  save(STORAGE_KEYS.imports, importLog);
  gone.forEach((t) => deleteTaskFromCalendar(t.googleEventId));
  renderAfterImport();
  showWarning(`Removed ${out.removed} item${out.removed === 1 ? '' : 's'} added by that import.`);
}

function lastUndoableImport() {
  return [...importLog].sort((a, b) => b.at - a.at).find((r) => !r.undoneAt) || null;
}

function renderImportHistory() {
  const wrap = document.getElementById('importHistory');
  wrap.hidden = importLog.length === 0;
  const recent = [...importLog].sort((a, b) => b.at - a.at).slice(0, 5);
  document.getElementById('importHistoryList').innerHTML = recent
    .map((r) => {
      const when = new Date(r.at).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      const what = DataImport.describeCounts(r.counts || {});
      return `<li class="${r.undoneAt ? 'undone' : ''}">
        <div class="item-title">${escapeHtml(r.source || 'Import')}</div>
        <div class="item-meta">${escapeHtml(when)} · ${escapeHtml(what)}${r.skipped ? ` · ${r.skipped} skipped` : ''}${r.undoneAt ? ' · undone' : ''}</div>
      </li>`;
    })
    .join('');
  document.getElementById('undoImportBtn').disabled = !lastUndoableImport();
}

document.getElementById('dataImportCheckBtn').addEventListener('click', () => checkDataImport(dataImportText.value));
document.getElementById('dataImportFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) {
    clearDataImportResult();
    showDataImportErrors([{ where: 'File', field: '', message: 'That file is over 2 MB, too big for an import.' }]);
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    dataImportText.value = String(reader.result || '');
    checkDataImport(dataImportText.value);
  };
  reader.onerror = () => showDataImportErrors([{ where: 'File', field: '', message: "Couldn't read that file." }]);
  reader.readAsText(file);
});
dataImportText.addEventListener('input', () => {
  if (pendingDataImport || !dataImportErrors.hidden) clearDataImportResult();
});
document.getElementById('dataImportCancelBtn').addEventListener('click', () => {
  clearDataImportResult();
  document.getElementById('dataImportFile').value = '';
});
document.getElementById('dataImportConfirmBtn').addEventListener('click', confirmDataImport);

document.getElementById('undoImportBtn').addEventListener('click', () => {
  const record = lastUndoableImport();
  if (!record) return;
  finalizePendingDelete();
  const count = ['goals', 'habits', 'tasks', 'journal'].reduce(
    (n, k) => n + planLists()[k].filter((x) => x.importBatch === record.id).length,
    0
  );
  const when = new Date(record.at).toLocaleString();
  if (!confirm(`Undo the import “${record.source || 'Import'}” from ${when}? This removes the ${count} item${count === 1 ? '' : 's'} it added (even ones you've ticked off or edited since). Everything else stays.`)) return;
  undoDataImport(record.id);
});

document.getElementById('dataExportBtn').addEventListener('click', () => {
  finalizePendingDelete();
  const data = DataImport.toExport(planLists(), { source: 'ApplesOnly export' });
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `applesonly-data-${todayKey()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

function aiTemplateText(sample) {
  return `I use a habits and goals app called ApplesOnly. Please write my plan as ONE JSON object in its import format, and reply with only the JSON (no \`\`\` fences, no comments).

Rules:
- "format": "applesonly-import" and "version": 1, exactly as written.
- "source": a short note on who wrote it, e.g. "Claude – January plan".
- Lists: "goals", "habits", "tasks", and optionally "journal". Leave out any you don't need.
- Every goal, habit and task needs an "id": short, unique, stable text like "jan-w1-cv". If you update the plan later, keep the same ids so re-importing doesn't create duplicates.
- Goals: id, title, and optionally description, area, startDate, dueDate, milestones: [{ "title", "dueDate" }].
- Habits: id, title, schedule: { "days": ["mon","tue","wed","thu","fri","sat","sun"], "minutes" }, optionally reminder: { "time": "HH:MM" } and goalId.
- Tasks: id, title, date, and optionally goalId, minutes, reminder: { "time": "HH:MM" }, priority ("high", "medium" or "low").
- Journal entries (optional): date, text, mood (1 = worst to 5 = best).
- goalId must be the id of a goal in the file.
- Dates are YYYY-MM-DD and times are 24-hour HH:MM. Use no other fields.

Today is ${todayKey()}. Here is an example of the format:

${sample.trim()}

My plan: [describe what you want here]
`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers, or no permission: copy from a hidden text box instead.
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

document.getElementById('copyTemplateBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  let sample;
  try {
    const res = await fetch('/sample-import.json');
    if (!res.ok) throw new Error(String(res.status));
    sample = await res.text();
  } catch {
    showWarning("Couldn't load the example plan. Check your connection and try again.");
    return;
  }
  if (await copyText(aiTemplateText(sample))) {
    const label = btn.textContent;
    btn.textContent = 'Copied ✓';
    setTimeout(() => (btn.textContent = label), 2000);
  } else {
    showWarning("Couldn't copy to the clipboard in this browser.");
  }
});

// ---------- Earlier versions (kept by the account) ----------
const versionsCard = document.getElementById('versionsCard');
const versionsBtn = document.getElementById('versionsBtn');
const versionList = document.getElementById('versionList');

function versionWhatText(counts) {
  const parts = [
    [counts.tasks, 'task'],
    [counts.habits, 'habit'],
    [counts.goals, 'goal'],
    [counts.projects, 'project'],
    [counts.journal, 'journal entry'],
    [counts.expenses, 'spending entry'],
  ]
    .filter(([n]) => n)
    .map(([n, word]) => `${n} ${n === 1 ? word : word.replace(/y$/, 'ie') + 's'}`);
  return parts.join(' · ') || 'Empty';
}

async function showVersions() {
  versionList.hidden = false;
  versionsBtn.setAttribute('aria-expanded', 'true');
  versionsBtn.textContent = 'Hide';
  versionList.innerHTML = '<li class="version-empty">Loading…</li>';
  try {
    const { versions, keep, gapHours } = await CloudSync.listVersions();
    document.getElementById('versionsHint').textContent =
      `Before your data changes, your account keeps a copy: at most one every ${gapHours} hours, and the last ${keep}. ` +
      'Restoring or importing always keeps one first.';
    versionList.innerHTML = versions.length
      ? versions
          .map(
            (v) => `<li>
              <div><div class="version-when">${escapeHtml(new Date(v.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }))}</div>
              <div class="version-what">${escapeHtml(versionWhatText(v.counts))}</div></div>
              <button type="button" class="secondary-btn" data-version="${escapeHtml(String(v.at))}">Restore</button>
            </li>`
          )
          .join('')
      : '<li class="version-empty">No earlier versions yet. They appear once your data has changed.</li>';
  } catch (err) {
    versionList.innerHTML = `<li class="version-empty">${escapeHtml(err.message)}</li>`;
  }
}

function hideVersions() {
  versionList.hidden = true;
  versionsBtn.setAttribute('aria-expanded', 'false');
  versionsBtn.textContent = 'Show';
}

versionsBtn.addEventListener('click', () => (versionList.hidden ? showVersions() : hideVersions()));
versionList.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-version]');
  if (!btn) return;
  btn.disabled = true;
  try {
    const v = await CloudSync.getVersion(btn.dataset.version);
    const data = v.data || {};
    // A version only holds what existed then; fill in empty lists so it imports cleanly.
    ['habits', 'journal', 'goals', 'tasks', 'projects', 'expenses'].forEach((k) => {
      if (!Array.isArray(data[k])) data[k] = [];
    });
    askToReplace(data, {
      intro: `The version from ${new Date(v.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} has`,
      button: 'Restore this version',
      done: 'Version restored.',
    });
  } catch (err) {
    showWarning(err.message);
  } finally {
    btn.disabled = false;
  }
});

// Only shown when this server keeps your data in your account.
if (window.CloudSync && CloudSync.isEnabled()) versionsCard.hidden = false;

// ---------- Desktop wallpaper (a read-only key; see feed.js) ----------
const wallpaperStatus = document.getElementById('wallpaperStatus');
const wallpaperKeyBtn = document.getElementById('wallpaperKeyBtn');
const wallpaperOffBtn = document.getElementById('wallpaperOffBtn');
const wallpaperKeyBox = document.getElementById('wallpaperKeyBox');
const wallpaperKeyInput = document.getElementById('wallpaperKey');
let wallpaperConnected = false;

async function wallpaperApi(method) {
  const res = await fetch('/api/wallpaper-key', { method, credentials: 'same-origin' });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || "Couldn't reach the server. Please try again.");
  return json;
}

function showWallpaper({ connected, createdAt, key = '' }) {
  wallpaperConnected = connected;
  wallpaperStatus.textContent = connected
    ? `Connected since ${new Date(createdAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}. It can read the titles of today's tasks and habits, and nothing else.`
    : "Show today's tasks and habits on your desktop. The key can only read those titles: never your journal, money, goals or check-ins.";
  wallpaperKeyBtn.textContent = connected ? 'New key' : 'Connect wallpaper';
  wallpaperOffBtn.hidden = !connected;
  wallpaperKeyInput.value = key;
  wallpaperKeyBox.hidden = !key;
}

async function changeWallpaper(method) {
  wallpaperKeyBtn.disabled = wallpaperOffBtn.disabled = true;
  try {
    showWallpaper(await wallpaperApi(method));
  } catch (err) {
    if (method === 'GET') wallpaperStatus.textContent = "Couldn't check the wallpaper connection.";
    else showWarning(err.message);
  } finally {
    wallpaperKeyBtn.disabled = wallpaperOffBtn.disabled = false;
  }
}

wallpaperKeyBtn.addEventListener('click', () => {
  if (wallpaperConnected && !confirm('Make a new key? The one your wallpaper uses now stops working.')) return;
  changeWallpaper('POST');
});
wallpaperOffBtn.addEventListener('click', () => {
  if (confirm('Disconnect the wallpaper? Its key stops working straight away.')) changeWallpaper('DELETE');
});
document.getElementById('wallpaperCopyBtn').addEventListener('click', async (e) => {
  if (await copyText(wallpaperKeyInput.value)) {
    e.target.textContent = 'Copied ✓';
    setTimeout(() => (e.target.textContent = 'Copy'), 2000);
  } else {
    wallpaperKeyInput.select();
    showWarning("Couldn't copy to the clipboard. The key is selected, so copy it by hand.");
  }
});

if (window.CloudSync && CloudSync.isEnabled()) {
  document.getElementById('wallpaperCard').hidden = false;
  changeWallpaper('GET');
}
document.getElementById('importFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) handleImportFile(file);
});
document.getElementById('importConfirmBtn').addEventListener('click', confirmImport);
document.getElementById('importCancelBtn').addEventListener('click', cancelImport);

// ---------- Cross-tab sync ----------
window.addEventListener('storage', (e) => {
  if (!Object.values(STORAGE_KEYS).includes(e.key)) return;
  finalizePendingDelete();
  habits = load(STORAGE_KEYS.habits, []);
  journal = load(STORAGE_KEYS.journal, []);
  goals = load(STORAGE_KEYS.goals, []);
  tasks = load(STORAGE_KEYS.tasks, []);
  projects = load(STORAGE_KEYS.projects, []);
  money = load(STORAGE_KEYS.money, {});
  expenses = loadExpenses();
  wheelRatings = load(STORAGE_KEYS.wheelRatings, {});
  checkins = load(STORAGE_KEYS.checkins, []);
  importLog = loadImportLog();
  renderCheckins();
  renderHabits();
  renderJournal();
  renderTasksAndGoals();
  renderMoney();
  renderDashboard();
  renderImportHistory();
});

// ---------- Activity heatmap ----------
const HEATMAP_WEEKS = 53;

function activityCounts() {
  const counts = {};
  habits.forEach((h) => {
    h.log.forEach((d) => {
      counts[d] = (counts[d] || 0) + 1;
    });
  });
  journal.forEach((entry) => {
    const d = localDateKey(new Date(entry.createdAt));
    counts[d] = (counts[d] || 0) + 1;
  });
  return counts;
}

function activityStreaks(counts) {
  let current = 0;
  const cursor = new Date();
  if (!counts[localDateKey(cursor)]) cursor.setDate(cursor.getDate() - 1);
  while (counts[localDateKey(cursor)]) {
    current++;
    cursor.setDate(cursor.getDate() - 1);
  }

  const days = Object.keys(counts).sort();
  let longest = 0;
  let run = 0;
  let prevKey = null;
  days.forEach((d) => {
    if (prevKey) {
      const expected = new Date(prevKey + 'T00:00:00');
      expected.setDate(expected.getDate() + 1);
      run = localDateKey(expected) === d ? run + 1 : 1;
    } else {
      run = 1;
    }
    longest = Math.max(longest, run);
    prevKey = d;
  });

  const totalEvents = Object.values(counts).reduce((a, b) => a + b, 0);
  return { current, longest, activeDays: days.length, totalEvents };
}

function heatLevel(count) {
  if (!count) return 0;
  if (count === 1) return 1;
  if (count === 2) return 2;
  if (count <= 4) return 3;
  return 4;
}

function renderActivity() {
  const counts = activityCounts();
  const stats = activityStreaks(counts);

  const grid = document.getElementById('streakGrid');
  grid.innerHTML = [
    { icon: 'flame', value: stats.current, label: 'Current streak (days)' },
    { icon: 'trending-up', value: stats.longest, label: 'Longest streak (days)' },
    { icon: 'calendar', value: stats.activeDays, label: 'Active days total' },
    { icon: 'check-circle', value: stats.totalEvents, label: 'Total check-ins' },
  ]
    .map(kpiHTML)
    .join('');

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const end = new Date(today);
  end.setDate(end.getDate() + (6 - end.getDay())); // round out to end of this week (Sat)
  const start = new Date(end);
  start.setDate(start.getDate() - (HEATMAP_WEEKS * 7 - 1));

  const heatmap = document.getElementById('activityHeatmap');
  const monthsRow = document.getElementById('activityMonths');
  document.getElementById('heatmapInner').style.setProperty('--weeks', HEATMAP_WEEKS);
  heatmap.innerHTML = '';
  monthsRow.innerHTML = '';

  let cursor = new Date(start);
  let prevMonth = null;
  for (let w = 0; w < HEATMAP_WEEKS; w++) {
    const label = document.createElement('div');
    label.className = 'heatmap-month-label';
    if (cursor.getMonth() !== prevMonth) {
      label.textContent = cursor.toLocaleDateString(undefined, { month: 'short' });
      prevMonth = cursor.getMonth();
    }
    monthsRow.appendChild(label);

    const col = document.createElement('div');
    col.className = 'heatmap-col';
    for (let d = 0; d < 7; d++) {
      const inRange = cursor <= today;
      const key = localDateKey(cursor);
      const count = counts[key] || 0;
      const cell = document.createElement('div');
      cell.className = `heatmap-cell ${inRange ? `heat-${heatLevel(count)}` : 'heat-empty'}`;
      if (inRange) {
        cell.title = `${count} ${count === 1 ? 'check-in' : 'check-ins'} on ${key}`;
      }
      col.appendChild(cell);
      cursor.setDate(cursor.getDate() + 1);
    }
    heatmap.appendChild(col);
  }

  // On narrow screens the grid scrolls sideways; start at the most recent weeks.
  const scroller = document.getElementById('heatmapScroll');
  scroller.scrollLeft = scroller.scrollWidth;
}

// ---------- Calendar ----------
let calendarViewDate = new Date();
calendarViewDate.setDate(1);
let calendarSelectedDay = null;

function getMonthGrid(year, month) {
  const first = new Date(year, month, 1);
  const start = new Date(first);
  start.setDate(start.getDate() - start.getDay()); // back up to the Sunday on/before the 1st
  const days = [];
  const cursor = new Date(start);
  for (let i = 0; i < 42; i++) {
    days.push({ date: new Date(cursor), key: localDateKey(cursor), inMonth: cursor.getMonth() === month });
    cursor.setDate(cursor.getDate() + 1);
  }
  return days;
}

function itemsByDueDate() {
  const map = {};
  tasks.forEach((t) => {
    if (!t.dueDate) return;
    (map[t.dueDate] = map[t.dueDate] || { tasks: [], goals: [] }).tasks.push(t);
  });
  goals.forEach((g) => {
    if (!g.dueDate) return;
    (map[g.dueDate] = map[g.dueDate] || { tasks: [], goals: [] }).goals.push(g);
  });
  return map;
}

function renderCalendar() {
  const year = calendarViewDate.getFullYear();
  const month = calendarViewDate.getMonth();
  document.getElementById('calendarMonthLabel').textContent = calendarViewDate.toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
  });

  const today = todayKey();
  const byDate = itemsByDueDate();
  const grid = document.getElementById('calendarGrid');
  grid.innerHTML = '';

  getMonthGrid(year, month).forEach((day) => {
    const entry = byDate[day.key];
    const itemCount = entry ? entry.tasks.length + entry.goals.length : 0;
    const overdue = entry && entry.tasks.some((t) => t.status !== 'done' && day.key < today);
    const firstTitle = entry ? (entry.tasks[0] || entry.goals[0]).title : '';

    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'calendar-day';
    if (!day.inMonth) cell.classList.add('other-month');
    if (day.key === today) cell.classList.add('today');
    if (day.key === calendarSelectedDay) cell.classList.add('selected');
    cell.dataset.date = day.key;
    cell.innerHTML = `
      <span class="calendar-day-num">${day.date.getDate()}</span>
      ${itemCount ? `<span class="calendar-day-badge ${overdue ? 'overdue' : ''}">${itemCount}</span>` : ''}
      ${firstTitle ? `<span class="calendar-day-preview">${escapeHtml(firstTitle)}</span>` : ''}
    `;
    grid.appendChild(cell);
  });

  renderCalendarDayDetail(calendarSelectedDay);
  renderBanner();
}

function renderCalendarDayDetail(dateKey) {
  const panel = document.getElementById('calendarDayDetail');
  const byDate = itemsByDueDate();
  const entry = dateKey && byDate[dateKey];
  if (!entry) {
    panel.hidden = true;
    return;
  }
  const today = todayKey();
  document.getElementById('calendarDayDetailTitle').textContent = new Date(`${dateKey}T00:00:00`).toLocaleDateString(
    undefined,
    { weekday: 'long', month: 'long', day: 'numeric' }
  );
  const list = document.getElementById('calendarDayDetailList');
  const taskRows = entry.tasks.map((t) => {
    const overdue = t.status !== 'done' && dateKey < today;
    return `<li class="item-card"><div class="item-main"><div class="item-title">📋 ${escapeHtml(t.title)}</div><div class="item-meta ${overdue ? 'overdue' : ''}">${escapeHtml(TASK_STATUS_LABELS[t.status])}</div></div></li>`;
  });
  const goalRows = entry.goals.map(
    (g) =>
      `<li class="item-card"><div class="item-main"><div class="item-title">🎯 ${escapeHtml(g.title)}</div><div class="item-meta">${goalProgress(g).pct}% complete</div></div></li>`
  );
  list.innerHTML = taskRows.concat(goalRows).join('') || '<li class="empty-state">Nothing due.</li>';
  panel.hidden = false;
}

document.getElementById('calendarPrevBtn').addEventListener('click', () => {
  calendarViewDate.setMonth(calendarViewDate.getMonth() - 1);
  renderCalendar();
});

document.getElementById('calendarNextBtn').addEventListener('click', () => {
  calendarViewDate.setMonth(calendarViewDate.getMonth() + 1);
  renderCalendar();
});

document.getElementById('calendarTodayBtn').addEventListener('click', () => {
  calendarViewDate = new Date();
  calendarViewDate.setDate(1);
  calendarSelectedDay = todayKey();
  renderCalendar();
});

document.getElementById('calendarGrid').addEventListener('click', (e) => {
  const cell = e.target.closest('.calendar-day');
  if (!cell) return;
  calendarSelectedDay = calendarSelectedDay === cell.dataset.date ? null : cell.dataset.date;
  renderCalendar();
});

// ---------- Today ----------
function daysBetweenKeys(fromKey, toKey) {
  const a = new Date(`${fromKey}T00:00:00`);
  const b = new Date(`${toKey}T00:00:00`);
  return Math.round((b - a) / 86400000);
}

function todayTaskRowHTML(task, today, { reschedule = false } = {}) {
  const done = task.status === 'done';
  const overdue = !done && task.dueDate && task.dueDate < today;
  const at = reminderTime(task);
  const dueNow = !done && task.dueDate === today && at && at <= hhmm(new Date());
  return `
    <li class="item-card ${dueNow ? 'due-now' : ''}" data-id="${escapeHtml(task.id)}">
      <button class="check-btn ${done ? 'done' : ''}" data-task="${escapeHtml(task.id)}" aria-label="${done ? `Mark “${escapeHtml(task.title)}” not done` : `Mark “${escapeHtml(task.title)}” done`}">${done ? '✓' : ''}</button>
      <div class="item-main">
        <div class="item-title">${escapeHtml(task.title)}</div>
        <div class="item-meta ${overdue ? 'overdue' : ''}">${taskMetaHTML(task, today)}</div>
      </div>
      ${reschedule ? `<button type="button" class="secondary-btn today-move-btn" data-reschedule="${escapeHtml(task.id)}">Move to today</button>` : ''}
    </li>`;
}

function renderToday() {
  const root = document.getElementById('todayContent');
  if (!root) return;
  const today = todayKey();
  const byUrgency = (a, b) =>
    priorityRank(a) - priorityRank(b) || (a.dueDate || '').localeCompare(b.dueDate || '');

  const overdue = tasks
    .filter((t) => t.status !== 'done' && t.dueDate && t.dueDate < today)
    .sort((a, b) => priorityRank(a) - priorityRank(b) || a.dueDate.localeCompare(b.dueDate));
  const dueToday = tasks
    .filter((t) => t.dueDate === today)
    .sort((a, b) => (a.status === 'done') - (b.status === 'done') || byUrgency(a, b));

  const habitStates = habits.filter(habitDueToday).map((h) => {
    const done = h.log.includes(today);
    const streak = habitStreak(h);
    const lastLogged = h.log.length ? [...h.log].sort().pop() : null;
    return {
      habit: h,
      done,
      streak,
      atRisk: !done && streak > 0,
      lapsed: !done && streak === 0 && lastLogged !== null,
      daysAgo: lastLogged ? daysBetweenKeys(lastLogged, today) : 0,
    };
  });

  const doneCount = dueToday.filter((t) => t.status === 'done').length + habitStates.filter((h) => h.done).length;
  const totalCount = dueToday.length + habitStates.length;
  const pct = totalCount ? Math.round((doneCount / totalCount) * 100) : 0;

  // Rule-based nudges: no AI, just what the data says is slipping.
  const lapsed = habitStates.filter((h) => h.lapsed).sort((a, b) => a.daysAgo - b.daysAgo);
  const atRisk = habitStates.filter((h) => h.atRisk).sort((a, b) => b.streak - a.streak);
  const steps = [];
  if (overdue.length) {
    const more = overdue.length > 1 ? ` (${overdue.length - 1} more overdue)` : '';
    steps.push(`Finish or reschedule “${overdue[0].title}”${more}.`);
  }
  if (lapsed.length) {
    steps.push(`Do a tiny version of “${lapsed[0].habit.name}” today — it’s been ${lapsed[0].daysAgo} days.`);
  }
  if (atRisk.length) {
    steps.push(`Keep your ${atRisk[0].streak}-${habitStreakUnit(atRisk[0].habit)} streak alive: “${atRisk[0].habit.name}”.`);
  }
  const slipping = overdue.length > 0 || lapsed.length > 0;
  const nudgeHTML = steps.length
    ? `<div class="nudge ${slipping ? 'slipping' : ''}">
        <div class="nudge-title">${icon(slipping ? 'alert-triangle' : 'flame')}<span>${slipping ? 'Back on track' : 'Streaks to protect'}</span></div>
        <ol class="nudge-steps">${steps.slice(0, 3).map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ol>
      </div>`
    : '';

  const due = dueReminders();
  lastDueSignature = due.map((r) => r.key).join('|');
  const dueNow = new Set(due.filter((r) => r.time).map((r) => `${r.kind}:${r.id}`));
  const hasReminders = habits.some(reminderTime) || tasks.some((t) => t.status !== 'done' && reminderTime(t));
  const notifyHTML =
    hasReminders && notificationState() === 'default'
      ? `<div class="notify-prompt">
          <span>${icon('sparkles')}Get a notification when a habit or task is due.</span>
          <button type="button" class="secondary-btn" data-ask-notify>Turn on</button>
        </div>`
      : '';

  const listCard = (iconName, title, count, body, tone = '') => `
    <section class="card list-card ${tone}">
      <header class="card-head">
        <div class="card-title">${icon(iconName)}<span>${escapeHtml(title)}</span><span class="count-pill">${count}</span></div>
      </header>
      <ul class="item-list">${body}</ul>
    </section>`;

  const habitOrder = (s) => (s.done ? 2 : dueNow.has(`habit:${s.habit.id}`) ? 0 : 1);
  const habitsBody = [...habitStates]
    .sort((a, b) => habitOrder(a) - habitOrder(b) || (reminderTime(a.habit) || '99').localeCompare(reminderTime(b.habit) || '99'))
    .map(({ habit, done }) => {
      const isDue = dueNow.has(`habit:${habit.id}`);
      return `
      <li class="item-card ${isDue ? 'due-now' : ''}">
        <button class="check-btn ${done ? 'done' : ''}" data-habit="${escapeHtml(habit.id)}" aria-label="${done ? `Mark “${escapeHtml(habit.name)}” not done today` : `Mark “${escapeHtml(habit.name)}” done today`}">${done ? '✓' : ''}</button>
        <div class="item-main">
          <div class="item-title">${escapeHtml(habit.name)}</div>
          <div class="item-meta">${isDue ? '<strong class="due-label">Due now</strong> · ' : ''}${escapeHtml(habitStreakText(habit))}${escapeHtml(durationAndReminderText(habit))}</div>
        </div>
      </li>`;
    })
    .join('');

  const openDue = dueToday.filter((t) => t.status !== 'done').length;
  const habitsLeft = habitStates.filter((h) => !h.done).length;
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const dateLabel = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let sentence;
  if (totalCount === 0 && overdue.length === 0) sentence = 'Nothing is scheduled yet. Add a task or a habit to get started.';
  else if (openDue === 0 && habitsLeft === 0 && overdue.length === 0) sentence = 'Everything for today is done. Nice work.';
  else {
    const parts = [`<strong>${plural(openDue, 'task')}</strong> due today`];
    if (overdue.length) parts.push(`<strong>${overdue.length} overdue</strong>`);
    if (habitStates.length) parts.push(`<strong>${plural(habitsLeft, 'habit')}</strong> left`);
    sentence = `You have ${parts.join(', ')}.`;
  }
  const empty = !overdue.length && !dueToday.length && !habitStates.length;

  // The banner lives outside todayContent so its canvas survives re-renders.
  todayBanner = { title: greeting, sub: `${escapeHtml(dateLabel)} · ${sentence}` };

  root.innerHTML = `
    ${dailyLogCardHTML()}
    ${totalCount ? `<div class="today-progress"><div class="progress-track" role="progressbar" aria-label="Done today" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><div class="progress-fill" style="width:${pct}%"></div></div><span>${doneCount} of ${totalCount} done</span></div>` : ''}
    <div class="kpi-strip">
      ${kpiHTML({
        icon: 'check-circle',
        label: 'Progress today',
        value: `${pct}%`,
        sub: totalCount ? `${doneCount} of ${totalCount} done` : 'Nothing scheduled',
        extra: `<div class="progress-track kpi-progress"><div class="progress-fill" style="width:${pct}%"></div></div>`,
      })}
      ${kpiHTML({ icon: 'calendar-check', label: 'Due today', value: openDue, sub: `${dueToday.length - openDue} completed` })}
      ${kpiHTML({
        icon: 'alert-triangle',
        label: 'Overdue',
        value: overdue.length,
        sub: overdue.length ? 'Needs attention' : 'All caught up',
        tone: overdue.length ? 'neg' : 'pos',
      })}
      ${kpiHTML({ icon: 'flame', label: 'Habits left', value: habitsLeft, sub: `${habitStates.length} scheduled today` })}
    </div>
    ${notifyHTML}
    ${nudgeHTML}
    ${overdue.length ? listCard('alert-triangle', 'Overdue', overdue.length, overdue.map((t) => todayTaskRowHTML(t, today, { reschedule: true })).join(''), 'danger') : ''}
    ${dueToday.length ? listCard('calendar-check', 'Due today', dueToday.length, dueToday.map((t) => todayTaskRowHTML(t, today)).join('')) : ''}
    ${habitStates.length ? listCard('flame', 'Habits', habitStates.length, habitsBody) : ''}
    ${
      empty
        ? `<div class="card today-empty">
            <p class="today-empty-title">Nothing planned for today</p>
            <p class="item-meta">Type a task in the quick add bar above (try “call the bank tomorrow”), start a habit, or import a plan.</p>
            <div class="today-empty-actions">
              <button type="button" class="secondary-btn" data-goto="habits">Start a habit</button>
              <button type="button" class="secondary-btn" data-goto="import">Import a plan</button>
            </div>
          </div>`
        : ''
    }
  `;
}

document.getElementById('todayContent').addEventListener('click', (e) => {
  const taskBtn = e.target.closest('[data-task]');
  const habitBtn = e.target.closest('[data-habit]');
  const moveBtn = e.target.closest('[data-reschedule]');
  if (e.target.closest('[data-ask-notify]')) return askForNotifications();
  if (e.target.closest('[data-daily-log]')) return openDailyLog();
  const goto = e.target.closest('[data-goto]');
  if (goto) {
    if (goto.dataset.goto === 'import') {
      showTab('settings');
      document.getElementById('dataImportCard').scrollIntoView({ block: 'start' });
    } else {
      showTab(goto.dataset.goto);
    }
    return;
  }
  if (taskBtn) {
    const task = tasks.find((t) => t.id === taskBtn.dataset.task);
    if (task) setTaskStatus(task.id, task.status === 'done' ? 'todo' : 'done');
  } else if (habitBtn) {
    toggleHabitToday(habitBtn.dataset.habit);
  } else if (moveBtn) {
    const task = tasks.find((t) => t.id === moveBtn.dataset.reschedule);
    if (!task) return;
    task.dueDate = todayKey();
    save(STORAGE_KEYS.tasks, tasks);
    pushTaskToCalendar(task);
    renderTasksAndGoals();
    renderDashboard();
  }
});

// ---------- Daily log (guided path) ----------
// One short walk through the day: mood, habits, tasks, spending, journal.
// Each step saves into the normal section as soon as you press Next, so
// closing half-way loses nothing. The day's reflection is a journal entry
// tagged "daily-log", which is also how a day counts as logged.
const DAILY_LOG_TAG = 'daily-log';
const DLOG_STEPS = ['mood', 'habits', 'tasks', 'spending', 'reflect', 'done'];
const DLOG_TITLES = {
  mood: 'How are you feeling?',
  habits: 'Habits for today',
  tasks: 'Your tasks',
  spending: 'Money spent today',
  reflect: 'Reflect on your day',
  done: 'Day logged',
};
let dlog = null; // { step, mood, added: {...} } while the dialog is open

function addDaysToKey(key, days) {
  const [y, m, d] = key.split('-').map(Number);
  return localDateKey(new Date(y, m - 1, d + days));
}

function dailyLogEntry(day = todayKey()) {
  return journal.find((j) => (j.tags || []).includes(DAILY_LOG_TAG) && localDateKey(new Date(j.createdAt)) === day);
}

function dailyLogStreak() {
  const days = new Set(journal.filter((j) => (j.tags || []).includes(DAILY_LOG_TAG)).map((j) => localDateKey(new Date(j.createdAt))));
  let day = todayKey();
  if (!days.has(day)) day = addDaysToKey(day, -1); // today not logged yet doesn't break the streak
  let n = 0;
  while (days.has(day)) {
    n++;
    day = addDaysToKey(day, -1);
  }
  return n;
}

function dailyLogCardHTML() {
  const logged = dailyLogEntry();
  const streak = dailyLogStreak();
  const streakText = streak ? ` · ${streak}-day streak` : '';
  return `
    <div class="card dlog-card ${logged ? 'logged' : ''}">
      <div class="dlog-card-text">
        <div class="dlog-card-title">${logged ? `Today is logged ${escapeHtml(logged.mood || '')}` : 'Log your day'}</div>
        <div class="item-meta">${logged ? `Run it again to add more${streakText}` : `2 minutes: mood, habits, tasks, spending, journal${streakText}`}</div>
      </div>
      <button type="button" class="${logged ? 'secondary-btn' : 'dlog-primary'}" data-daily-log>${logged ? 'Update' : 'Start'}</button>
    </div>`;
}

function dlogTaskList() {
  const today = todayKey();
  return tasks
    .filter((t) => t.status !== 'done' && t.dueDate && t.dueDate <= today)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || priorityRank(a) - priorityRank(b));
}

function dlogStepBody(step) {
  const today = todayKey();
  if (step === 'mood') {
    return `
      <div class="dlog-moods" role="radiogroup" aria-label="Mood">
        ${MOODS.map(
          (m) => `<button type="button" class="mood-btn ${dlog.mood === m ? 'selected' : ''}" role="radio" aria-checked="${dlog.mood === m}" data-dlog-mood="${m}">${m}</button>`
        ).join('')}
      </div>
      <p class="item-meta">Pick the one closest to how today feels. It goes into your journal with your reflection.</p>`;
  }
  if (step === 'habits') {
    const due = habits.filter(habitDueToday);
    if (!due.length) return '<p class="item-meta">No habits are scheduled today. You can add habits on the Habits tab.</p>';
    return `
      <p class="item-meta">Tick what you did today.</p>
      <div class="dlog-checks">
        ${due
          .map(
            (h) => `
          <label class="dlog-check">
            <input type="checkbox" data-dlog-habit="${escapeHtml(h.id)}" ${h.log.includes(today) ? 'checked' : ''}>
            <span>${escapeHtml(h.name)}</span>
            <span class="item-meta">${escapeHtml(habitStreakText(h))}</span>
          </label>`
          )
          .join('')}
      </div>`;
  }
  if (step === 'tasks') {
    const open = dlogTaskList();
    return `
      ${
        open.length
          ? `<p class="item-meta">Tick what you finished. Anything left moves to tomorrow if you choose.</p>
        <div class="dlog-checks">
          ${open
            .map(
              (t) => `
            <label class="dlog-check">
              <input type="checkbox" data-dlog-task="${escapeHtml(t.id)}">
              <span>${escapeHtml(t.title)}</span>
              <span class="item-meta ${t.dueDate < today ? 'overdue' : ''}">${escapeHtml(dueLabel(t.dueDate, today))}</span>
            </label>`
            )
            .join('')}
        </div>
        <label class="dlog-inline"><input type="checkbox" id="dlogMoveLeft"> Move what’s left to tomorrow</label>`
          : '<p class="item-meta">Nothing due today or overdue.</p>'
      }
      <label class="dlog-field">
        <span>Anything to do tomorrow?</span>
        <input type="text" id="dlogNewTask" maxlength="200" placeholder="e.g. Call the bank">
      </label>`;
  }
  if (step === 'spending') {
    const todays = expenses.filter((x) => x.date === today);
    return `
      <p class="item-meta">Add each purchase, or press Next if you spent nothing.</p>
      <div class="dlog-spend">
        <input type="number" id="dlogAmount" inputmode="decimal" min="0" step="0.01" placeholder="Amount" aria-label="Amount">
        <select id="dlogCategory" aria-label="Category">
          ${Object.entries(CATEGORY_LABELS).map(([k, v]) => `<option value="${k}">${escapeHtml(v)}</option>`).join('')}
        </select>
        <input type="text" id="dlogSpendNote" maxlength="80" placeholder="What for?" aria-label="What for">
        <button type="button" class="secondary-btn" data-dlog-add-spend>Add</button>
      </div>
      <ul class="dlog-spent">
        ${todays.map((x) => `<li><span>${escapeHtml(x.note || CATEGORY_LABELS[x.category] || '')}</span><strong>${escapeHtml(fmtMoneyExact(x.amount))}</strong></li>`).join('')}
      </ul>
      ${todays.length ? `<p class="item-meta">Total today: <strong>${escapeHtml(fmtMoneyExact(todays.reduce((s, x) => s + x.amount, 0)))}</strong></p>` : ''}`;
  }
  if (step === 'reflect') {
    return `
      <label class="dlog-field"><span>What went well?</span><textarea id="dlogWell" rows="2" maxlength="1000"></textarea></label>
      <label class="dlog-field"><span>What was hard?</span><textarea id="dlogHard" rows="2" maxlength="1000"></textarea></label>
      <label class="dlog-field"><span>Anything else on your mind?</span><textarea id="dlogMind" rows="2" maxlength="2000"></textarea></label>`;
  }
  // done
  const a = dlog.added;
  const lines = [
    dlog.mood ? `Mood: ${dlog.mood}` : '',
    a.habits ? `${a.habits} habit${a.habits === 1 ? '' : 's'} ticked off` : '',
    a.tasksDone ? `${a.tasksDone} task${a.tasksDone === 1 ? '' : 's'} completed` : '',
    a.tasksMoved ? `${a.tasksMoved} task${a.tasksMoved === 1 ? '' : 's'} moved to tomorrow` : '',
    a.taskAdded ? '1 task added for tomorrow' : '',
    a.spend ? `${a.spend} purchase${a.spend === 1 ? '' : 's'} logged` : '',
    a.journal ? 'Reflection saved to your journal' : '',
  ].filter(Boolean);
  const streak = dailyLogStreak();
  return `
    <p class="dlog-streak">${streak > 1 ? `${streak} days logged in a row.` : 'First day logged. Come back tomorrow to start a streak.'}</p>
    <ul class="dlog-summary">${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`;
}

function renderDailyLog() {
  const step = DLOG_STEPS[dlog.step];
  const last = DLOG_STEPS.length - 1;
  document.getElementById('dlogTitle').textContent = DLOG_TITLES[step];
  document.getElementById('dlogProgress').innerHTML =
    step === 'done' ? '' : `Step ${dlog.step + 1} of ${last} <span class="dlog-dots">${DLOG_STEPS.slice(0, last).map((_, i) => `<i class="${i <= dlog.step ? 'on' : ''}"></i>`).join('')}</span>`;
  document.getElementById('dlogBody').innerHTML = dlogStepBody(step);
  document.getElementById('dlogBack').hidden = dlog.step === 0 || step === 'done';
  document.getElementById('dlogNext').textContent = step === 'done' ? 'Close' : step === 'reflect' ? 'Save my day' : 'Next';
  document.getElementById('dlogBody').scrollTop = 0;
}

function openDailyLog() {
  const existing = dailyLogEntry();
  dlog = { step: 0, mood: existing ? existing.mood : null, added: { habits: 0, tasksDone: 0, tasksMoved: 0, taskAdded: 0, spend: 0, journal: 0 } };
  renderDailyLog();
  document.getElementById('dailyLogDialog').showModal();
}

function addDlogSpend() {
  const amountInput = document.getElementById('dlogAmount');
  const amount = Math.round(parseFloat(amountInput.value) * 100) / 100;
  if (!(amount > 0) || amount > 1e9) {
    amountInput.focus();
    return false;
  }
  const category = document.getElementById('dlogCategory').value;
  expenses.push({
    id: uid(),
    amount,
    note: document.getElementById('dlogSpendNote').value.trim().slice(0, 80),
    category: CATEGORY_LABELS[category] ? category : 'needs',
    date: todayKey(),
    time: null,
    createdAt: Date.now(),
  });
  save(STORAGE_KEYS.expenses, expenses);
  dlog.added.spend++;
  renderMoney();
  renderDailyLog();
  document.getElementById('dlogAmount').focus();
  return true;
}

// Saves the current step. Returns false to stay on it.
function saveDlogStep(step) {
  const body = document.getElementById('dlogBody');
  const today = todayKey();
  if (step === 'habits') {
    body.querySelectorAll('[data-dlog-habit]').forEach((box) => {
      const h = habits.find((x) => x.id === box.dataset.dlogHabit);
      if (!h) return;
      const has = h.log.includes(today);
      if (box.checked && !has) {
        h.log.push(today);
        dlog.added.habits++;
      } else if (!box.checked && has) h.log.splice(h.log.indexOf(today), 1);
    });
    save(STORAGE_KEYS.habits, habits);
    renderHabits();
  } else if (step === 'tasks') {
    const tomorrow = addDaysToKey(today, 1);
    const moveLeft = document.getElementById('dlogMoveLeft')?.checked;
    body.querySelectorAll('[data-dlog-task]').forEach((box) => {
      const t = tasks.find((x) => x.id === box.dataset.dlogTask);
      if (!t) return;
      if (box.checked) {
        setTaskStatus(t.id, 'done');
        dlog.added.tasksDone++;
      } else if (moveLeft) {
        t.dueDate = tomorrow;
        pushTaskToCalendar(t);
        dlog.added.tasksMoved++;
      }
    });
    save(STORAGE_KEYS.tasks, tasks);
    const title = document.getElementById('dlogNewTask').value.trim();
    if (title && addTask({ title: title.slice(0, 200), dueDate: tomorrow })) dlog.added.taskAdded = 1;
    renderTasksAndGoals();
  } else if (step === 'spending') {
    // An amount typed but not added yet still counts.
    if (document.getElementById('dlogAmount').value.trim() && !addDlogSpend()) return false;
  } else if (step === 'reflect') {
    const parts = [
      ['What went well', document.getElementById('dlogWell').value.trim()],
      ['What was hard', document.getElementById('dlogHard').value.trim()],
      ['On my mind', document.getElementById('dlogMind').value.trim()],
    ].filter(([, v]) => v);
    const text = parts.length ? parts.map(([k, v]) => `${k}: ${v}`).join('\n\n') : 'Logged my day.';
    const existing = dailyLogEntry();
    if (existing) {
      existing.text = parts.length ? `${existing.text}\n\n${text}` : existing.text;
      if (dlog.mood) existing.mood = dlog.mood;
    } else {
      journal.push({ id: uid(), text, mood: dlog.mood || '😐', createdAt: Date.now(), tags: [DAILY_LOG_TAG] });
    }
    save(STORAGE_KEYS.journal, journal);
    dlog.added.journal = 1;
    renderJournal();
  }
  return true;
}

document.getElementById('dlogBody').addEventListener('click', (e) => {
  const mood = e.target.closest('[data-dlog-mood]');
  if (mood) {
    dlog.mood = mood.dataset.dlogMood;
    renderDailyLog();
    return;
  }
  if (e.target.closest('[data-dlog-add-spend]')) addDlogSpend();
});
document.getElementById('dlogBody').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.closest('.dlog-spend input')) {
    e.preventDefault();
    addDlogSpend();
  }
});
document.getElementById('dlogNext').addEventListener('click', () => {
  const step = DLOG_STEPS[dlog.step];
  if (step === 'done') return document.getElementById('dailyLogDialog').close();
  if (!saveDlogStep(step)) return;
  dlog.step++;
  renderDailyLog();
});
document.getElementById('dlogBack').addEventListener('click', () => {
  if (dlog.step > 0) dlog.step--;
  renderDailyLog();
});
document.getElementById('dlogClose').addEventListener('click', () => document.getElementById('dailyLogDialog').close());
document.getElementById('dailyLogDialog').addEventListener('close', () => {
  dlog = null;
  renderDashboard();
  renderToday();
  renderBanner();
});

// ---------- Reminders ----------
// No server is involved: while the app is open (or each time it's opened
// again) this checks what is due. A habit with a reminder time is due from
// that time on a day it's scheduled, until it's ticked off; a task is due on
// its date (from its reminder time, if it has one) and stays due once
// overdue. Each one is announced once a day: as a system notification when
// you've allowed them, otherwise as a banner. Today always lists them.
// Reminders while the app is fully closed would need web push and a server.
const REMINDER_CHECK_MS = 30 * 1000;
const notificationsSupported = 'Notification' in window;

function hhmm(date) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function dueReminders(now = new Date()) {
  const today = localDateKey(now);
  const time = hhmm(now);
  const out = [];
  habits.forEach((h) => {
    const at = reminderTime(h);
    if (!at || at > time || h.log.includes(today) || !habitDueToday(h)) return;
    out.push({ key: `habit:${h.id}:${today}`, kind: 'habit', id: h.id, title: h.name, time: at, overdue: false });
  });
  tasks.forEach((t) => {
    if (t.status === 'done' || !t.dueDate || t.dueDate > today) return;
    const at = reminderTime(t);
    if (t.dueDate === today && at && at > time) return;
    out.push({ key: `task:${t.id}:${today}`, kind: 'task', id: t.id, title: t.title, time: t.dueDate === today ? at : null, overdue: t.dueDate < today, dueDate: t.dueDate });
  });
  // Overdue first, then by time of day; untimed tasks due today last.
  return out.sort((a, b) => b.overdue - a.overdue || (a.time || '99').localeCompare(b.time || '99'));
}

function loadRemindersShown() {
  const shown = load(STORAGE_KEYS.remindersShown, null);
  return shown && shown.date === todayKey() && Array.isArray(shown.keys) ? shown : { date: todayKey(), keys: [] };
}

async function showSystemNotification(title, body, tag) {
  const options = { body, tag, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: '/?tab=today' } };
  try {
    // Android only shows notifications through the service worker, which may
    // still be starting on a first visit; wait a moment for it.
    const reg =
      'serviceWorker' in navigator && window.isSecureContext
        ? await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 3000))])
        : null;
    if (reg) return await reg.showNotification(title, options);
    new Notification(title, options);
  } catch (err) {
    console.warn('Notification failed:', err.message);
  }
}

let lastDueSignature = '';

function checkReminders() {
  if (!appReady) return;
  const due = dueReminders();
  // Redraw Today when something new comes due (or drops off).
  const signature = due.map((r) => r.key).join('|');
  if (signature !== lastDueSignature) {
    lastDueSignature = signature;
    renderToday();
  }
  const shown = loadRemindersShown();
  const fresh = due.filter((r) => !shown.keys.includes(r.key));
  if (!fresh.length) return;
  shown.keys.push(...fresh.map((r) => r.key));
  try {
    localStorage.setItem(STORAGE_KEYS.remindersShown, JSON.stringify(shown)); // device-only: never synced
  } catch {
    /* storage full: worst case a reminder repeats */
  }
  const label = (r) => (r.overdue ? `${r.title} (overdue)` : r.time ? `${r.title} · ${r.time}` : r.title);
  if (notificationsSupported && Notification.permission === 'granted') {
    if (fresh.length <= 3) {
      fresh.forEach((r) =>
        showSystemNotification(r.title, r.kind === 'habit' ? `Habit · ${r.time}` : r.overdue ? `Task · overdue since ${dayMonth(r.dueDate)}` : `Task · due today${r.time ? ` · ${r.time}` : ''}`, r.key)
      );
    } else {
      showSystemNotification(`${fresh.length} things to do`, fresh.slice(0, 4).map(label).join('\n') + (fresh.length > 4 ? '\n…' : ''), `summary:${todayKey()}`);
    }
  }
  if (document.visibilityState === 'visible') {
    showWarning(`⏰ ${fresh.length === 1 ? label(fresh[0]) : `${fresh.length} reminders: ${fresh.slice(0, 3).map((r) => r.title).join(', ')}${fresh.length > 3 ? '…' : ''}`}`);
  }
}

function notificationState() {
  if (!notificationsSupported) return 'unsupported';
  return Notification.permission; // 'default' | 'granted' | 'denied'
}

function renderNotificationSetting() {
  const status = document.getElementById('notifyStatus');
  const btn = document.getElementById('notifyBtn');
  const state = notificationState();
  btn.hidden = state !== 'default';
  document.getElementById('notifyTestBtn').hidden = state !== 'granted';
  status.textContent = {
    default: 'Get a notification when a habit or task with a reminder time is due. They arrive while the app is open or in the background; when you next open it, anything missed shows up.',
    granted: 'On. Reminders show as notifications while the app is open or in the background, and on the Today page.',
    denied: 'Blocked for this site. Allow notifications in your browser or phone settings, then reload. Reminders still show on the Today page.',
    unsupported: isIOS && !runningInstalled
      ? 'On iPhone and iPad, notifications need the app on your Home Screen first (iOS 16.4 or later). Reminders still show on the Today page.'
      : "This browser can't show notifications. Reminders still show on the Today page.",
  }[state];
}

async function askForNotifications() {
  if (!notificationsSupported) return;
  try {
    await Notification.requestPermission();
  } catch {
    /* old Safari takes a callback instead; the state is re-read below either way */
  }
  renderNotificationSetting();
  renderToday();
  if (Notification.permission === 'granted') {
    // Announce what's already due right away.
    try {
      localStorage.removeItem(STORAGE_KEYS.remindersShown);
    } catch {
      /* fine */
    }
    checkReminders();
  }
}

document.getElementById('notifyBtn').addEventListener('click', askForNotifications);
document.getElementById('notifyTestBtn').addEventListener('click', () =>
  showSystemNotification('Reminders are on', 'This is how a reminder will look.', 'test')
);

setInterval(checkReminders, REMINDER_CHECK_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkReminders();
});
window.addEventListener('focus', checkReminders);
// A tap on a notification asks the open app to show Today.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'open-tab') showTab(e.data.tab);
  });
}

// ---------- Dashboard ----------
function kpiHTML({ icon: name, label, value, sub = '', tone = '', extra = '' }) {
  return `
    <div class="kpi">
      <div class="kpi-label">${icon(name)}<span>${escapeHtml(label)}</span></div>
      <div class="kpi-value">${escapeHtml(String(value))}</div>
      ${sub ? `<div class="kpi-sub ${tone}">${escapeHtml(sub)}</div>` : ''}
      ${extra}
    </div>`;
}

function renderTaskStatus() {
  const el = document.getElementById('taskStatusCard');
  if (!el) return;
  const counts = { todo: 0, in_progress: 0, done: 0 };
  tasks.forEach((t) => {
    counts[counts[t.status] === undefined ? 'todo' : t.status]++;
  });
  const total = tasks.length;
  const rows = TASK_STATUSES.map((st, i) => ({ st, i, n: counts[st], pct: total ? Math.round((counts[st] / total) * 100) : 0 }));
  el.innerHTML = `
    <div class="card-head">
      <div class="card-title">${icon('list-checks')}<span>Task status</span></div>
      <span class="card-sub">${total} task${total === 1 ? '' : 's'}</span>
    </div>
    ${
      total
        ? `<div class="stack-bar" role="img" aria-label="Task status breakdown">${rows
            .filter((r) => r.n)
            .map((r) => `<span class="stack-seg seg-${r.i + 1}" style="width:${(r.n / total) * 100}%"></span>`)
            .join('')}</div>
           <div class="stack-legend">${rows
             .map(
               (r) =>
                 `<span class="legend-item"><span class="legend-dot seg-${r.i + 1}"></span>${escapeHtml(TASK_STATUS_LABELS[r.st])}<b>${r.n}</b><span class="legend-pct">${r.pct}%</span></span>`
             )
             .join('')}</div>`
        : '<p class="empty-state">No tasks yet. Add one with the quick add bar.</p>'
    }`;
}

function renderDashboard() {
  const grid = document.getElementById('dashboardGrid');
  const today = todayKey();
  const dueHabits = habits.filter(habitDueToday);
  const habitsDoneToday = dueHabits.filter((h) => h.log.includes(today)).length;
  const bestStreak = habits.reduce((max, h) => (habitStreakUnit(h) === 'day' ? Math.max(max, habitStreak(h)) : max), 0);
  const activeGoals = goals.filter((g) => goalProgress(g).pct < 100).length;
  const completedGoals = goals.filter((g) => goalProgress(g).pct >= 100).length;
  const latestMood = journal.length
    ? [...journal].sort((a, b) => b.createdAt - a.createdAt)[0].mood
    : '—';
  const tasksDueToday = tasks.filter((t) => t.status !== 'done' && t.dueDate === today).length;
  const overdueTasks = tasks.filter((t) => t.status !== 'done' && t.dueDate && t.dueDate < today).length;

  const stats = [
    { icon: 'check-circle', value: `${habitsDoneToday}/${dueHabits.length}`, label: 'Habits done today' },
    { icon: 'flame', value: bestStreak, label: 'Best streak (days)' },
    { icon: 'target', value: activeGoals, label: 'Active goals' },
    { icon: 'flag', value: completedGoals, label: 'Goals completed' },
    { icon: 'book-open', value: journal.length, label: 'Journal entries' },
    { icon: 'smile', value: latestMood, label: 'Latest mood' },
    { icon: 'calendar-check', value: tasksDueToday, label: 'Tasks due today' },
    {
      icon: 'alert-triangle',
      value: overdueTasks,
      label: 'Overdue tasks',
      sub: overdueTasks ? 'Needs attention' : 'All caught up',
      tone: overdueTasks ? 'neg' : 'pos',
    },
  ];

  grid.innerHTML = stats.map(kpiHTML).join('');
  renderTaskStatus();

  renderActivity();
  renderCalendar();
  renderToday();
  renderWheel();

  const backupCard = document.getElementById('backupCard');
  const backupStatus = document.getElementById('backupStatus');
  const daysSince = daysSinceLastBackup();
  const stale = hasAnyData() && daysSince >= 7;
  backupCard.classList.toggle('stale', stale);
  // The backup card lives on Settings, so flag the nav item when it needs a look.
  const settingsBtn = document.querySelector('.tab-btn[data-tab="settings"]');
  document.querySelectorAll('#moreBtn, .more-item[data-tab="settings"]').forEach((b) => b.classList.toggle('needs-attention', stale));
  if (settingsBtn) {
    settingsBtn.classList.toggle('needs-attention', stale);
    settingsBtn.title = stale ? 'Settings: time for a backup' : '';
  }
  if (!hasAnyData()) {
    backupStatus.textContent = 'No data yet.';
  } else if (daysSince === Infinity) {
    backupStatus.textContent = "You haven't backed up yet.";
  } else {
    const d = Math.floor(daysSince);
    backupStatus.textContent = d === 0 ? 'Backed up today.' : `Last backed up ${d} day${d === 1 ? '' : 's'} ago.`;
  }
  renderBanner();
}

// ---------- Life Wheel ----------
// Each life area gets a 0-10 score. If any habits are tagged with the area,
// the score is the share of possible check-ins actually done in the last 30
// days. Areas with no habits fall back to a manual slider rating.
const LIFE_AREAS = [
  { id: 'health', label: 'Health' },
  { id: 'career', label: 'Career' },
  { id: 'finances', label: 'Finances' },
  { id: 'relationships', label: 'Family & Friends', short: 'Family' },
  { id: 'romance', label: 'Romance' },
  { id: 'growth', label: 'Personal Growth', short: 'Growth' },
  { id: 'fun', label: 'Fun & Recreation', short: 'Fun' },
  { id: 'environment', label: 'Environment' },
];
const WHEEL_WINDOW_DAYS = 30;

let wheelRatings = load(STORAGE_KEYS.wheelRatings, {});

function areaOptionsHTML(selected) {
  return (
    `<option value="">No area</option>` +
    LIFE_AREAS.map(
      (a) => `<option value="${a.id}"${a.id === selected ? ' selected' : ''}>${escapeHtml(a.label)}</option>`
    ).join('')
  );
}

function habitCompletionRate(habit) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // Don't punish a habit for days before it existed.
  let days = WHEEL_WINDOW_DAYS;
  if (habit.createdAt) {
    const created = new Date(habit.createdAt);
    created.setHours(0, 0, 0, 0);
    const age = Math.round((today - created) / 86400000) + 1;
    days = Math.max(1, Math.min(days, age));
  }
  const start = new Date(today);
  start.setDate(start.getDate() - (days - 1));
  const startKey = localDateKey(start);
  const logged = habit.log.filter((d) => d >= startKey && d <= localDateKey(today));
  const f = habitFrequency(habit);

  if (f.type === 'weekly') {
    const expected = Math.max(1, Math.round(days / 7));
    const weeks = new Set(logged.map((k) => weekStartKey(new Date(`${k}T00:00:00`)))).size;
    return Math.min(1, weeks / expected);
  }
  if (f.type === 'days') {
    let expected = 0;
    const cursor = new Date(start);
    for (let i = 0; i < days; i++) {
      if (f.days.includes(cursor.getDay())) expected++;
      cursor.setDate(cursor.getDate() + 1);
    }
    return Math.min(1, new Set(logged).size / Math.max(1, expected));
  }
  return new Set(logged).size / days;
}

function wheelScores() {
  return LIFE_AREAS.map((area) => {
    const tagged = habits.filter((h) => h.area === area.id);
    if (tagged.length) {
      const avg = tagged.reduce((sum, h) => sum + habitCompletionRate(h), 0) / tagged.length;
      return { ...area, score: Math.round(avg * 100) / 10, source: 'habits', count: tagged.length };
    }
    const manual = wheelRatings[area.id];
    return { ...area, score: typeof manual === 'number' ? manual : 5, source: 'manual' };
  });
}

function wheelSVG(scores) {
  const size = 320;
  const c = size / 2;
  const r = 110;
  const n = scores.length;
  const pt = (i, frac) => {
    const ang = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return [c + Math.cos(ang) * r * frac, c + Math.sin(ang) * r * frac];
  };
  let out = `<svg viewBox="0 0 ${size} ${size}" role="img" aria-label="Life wheel">`;
  [0.2, 0.4, 0.6, 0.8, 1].forEach((f) => {
    const ring = scores.map((_, i) => pt(i, f).map((v) => v.toFixed(1)).join(',')).join(' ');
    out += `<polygon class="wheel-ring" points="${ring}"/>`;
  });
  scores.forEach((s, i) => {
    const [x, y] = pt(i, 1);
    out += `<line class="wheel-spoke" x1="${c}" y1="${c}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`;
    const [lx, ly] = pt(i, 1.2);
    const anchor = Math.abs(lx - c) < 5 ? 'middle' : lx > c ? 'start' : 'end';
    out += `<text class="wheel-label" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" dominant-baseline="middle">${escapeHtml(s.short || s.label)}</text>`;
  });
  const shape = scores
    .map((s, i) => pt(i, Math.max(0.02, s.score / 10)).map((v) => v.toFixed(1)).join(','))
    .join(' ');
  out += `<polygon class="wheel-shape" points="${shape}"/>`;
  scores.forEach((s, i) => {
    const [x, y] = pt(i, Math.max(0.02, s.score / 10));
    out += `<circle class="wheel-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5"/>`;
  });
  return out + '</svg>';
}

function renderWheel() {
  const chart = document.getElementById('wheelChart');
  const list = document.getElementById('wheelList');
  if (!chart || !list) return;
  const scores = wheelScores();
  chart.innerHTML = wheelSVG(scores);
  list.innerHTML = scores
    .map((s) => {
      const value = Number.isInteger(s.score) ? s.score : s.score.toFixed(1);
      const detail =
        s.source === 'habits'
          ? `From ${s.count} habit${s.count === 1 ? '' : 's'}, last ${WHEEL_WINDOW_DAYS} days`
          : `<input type="range" min="0" max="10" step="1" value="${escapeHtml(s.score)}" data-rate="${escapeHtml(s.id)}" aria-label="Rate ${escapeHtml(s.label)}">`;
      return `
      <li class="item-card wheel-row">
        <div class="item-main">
          <div class="item-title">${escapeHtml(s.label)}</div>
          <div class="item-meta">${detail}</div>
        </div>
        <div class="wheel-score">${value}</div>
      </li>`;
    })
    .join('');
}

document.getElementById('wheelList').addEventListener('input', (e) => {
  const slider = e.target.closest('[data-rate]');
  if (!slider) return;
  wheelRatings[slider.dataset.rate] = Number(slider.value);
  // Update chart + number live without rebuilding the slider mid-drag.
  document.getElementById('wheelChart').innerHTML = wheelSVG(wheelScores());
  slider.closest('.wheel-row').querySelector('.wheel-score').textContent = slider.value;
  renderBanner();
});
document.getElementById('wheelList').addEventListener('change', (e) => {
  if (e.target.closest('[data-rate]')) save(STORAGE_KEYS.wheelRatings, wheelRatings);
});

// ---------- Check-in (screening questionnaires) ----------
// Standard, freely usable screening tools. Each test lists its questions and
// answer choices and knows how to score itself. Results are kept so the trend
// is visible. A result is a prompt to look closer, never a diagnosis.
const FREQ_2W = ['Not at all', 'Several days', 'More than half the days', 'Nearly every day'];
const ASRS_OPTS = ['Never', 'Rarely', 'Sometimes', 'Often', 'Very often'];
const PCL_OPTS = ['Not at all', 'A little bit', 'Moderately', 'Quite a bit', 'Extremely'];
const YES_NO = ['No', 'Yes'];
const AUDIT_FREQ = ['Never', 'Less than monthly', 'Monthly', 'Weekly', 'Daily or almost daily'];
const AUDIT_HARM = [
  ['No', 0],
  ['Yes, but not in the last year', 2],
  ['Yes, during the last year', 4],
];

const sum = (answers) => answers.reduce((total, v) => total + v, 0);
function bandFor(bands, score) {
  const band = bands.find(([upTo]) => score <= upTo);
  return band ? { band: band[1], level: band[2] } : { band: '', level: 'low' };
}

const CHECKIN_TESTS = {
  phq9: {
    name: 'Mood check',
    short: 'PHQ-9',
    about: 'Depression · 9 questions',
    lead: 'Over the <strong>last 2 weeks</strong>, how often have you been bothered by the following?',
    max: 27,
    options: FREQ_2W,
    questions: [
      'Little interest or pleasure in doing things',
      'Feeling down, depressed, or hopeless',
      'Trouble falling or staying asleep, or sleeping too much',
      'Feeling tired or having little energy',
      'Poor appetite or overeating',
      'Feeling bad about yourself, or that you are a failure or have let yourself or your family down',
      'Trouble concentrating on things, such as reading or watching TV',
      'Moving or speaking so slowly that other people could have noticed, or being so fidgety or restless that you have been moving around a lot more than usual',
      'Thoughts that you would be better off dead, or of hurting yourself in some way',
    ],
    result(a) {
      const score = sum(a);
      const { band, level } = bandFor(
        [[4, 'Minimal', 'low'], [9, 'Mild', 'low'], [14, 'Moderate', 'mid'], [19, 'Moderately severe', 'high'], [27, 'Severe', 'high']],
        score
      );
      return { score, band, level, advice: severityAdvice(score) };
    },
    help: (a) => (a[8] > 0 ? 'crisis' : null),
  },
  gad7: {
    name: 'Anxiety check',
    short: 'GAD-7',
    about: 'Anxiety · 7 questions',
    lead: 'Over the <strong>last 2 weeks</strong>, how often have you been bothered by the following?',
    max: 21,
    options: FREQ_2W,
    questions: [
      'Feeling nervous, anxious, or on edge',
      'Not being able to stop or control worrying',
      'Worrying too much about different things',
      'Trouble relaxing',
      'Being so restless that it is hard to sit still',
      'Becoming easily annoyed or irritable',
      'Feeling afraid, as if something awful might happen',
    ],
    result(a) {
      const score = sum(a);
      const { band, level } = bandFor([[4, 'Minimal', 'low'], [9, 'Mild', 'low'], [14, 'Moderate', 'mid'], [21, 'Severe', 'high']], score);
      return { score, band, level, advice: severityAdvice(score) };
    },
  },
  asrs: {
    name: 'ADHD check',
    short: 'ASRS',
    about: 'Adult ADHD · 6 questions',
    lead: 'Thinking about the <strong>last 6 months</strong>, how often:',
    max: 6,
    options: ASRS_OPTS,
    questions: [
      'Do you have trouble wrapping up the final details of a project, once the challenging parts have been done?',
      'Do you have difficulty getting things in order when you have to do a task that requires organisation?',
      'Do you have problems remembering appointments or obligations?',
      'When you have a task that requires a lot of thought, do you avoid or delay getting started?',
      'Do you fidget or squirm with your hands or feet when you have to sit down for a long time?',
      'Do you feel overly active and compelled to do things, like you were driven by a motor?',
    ],
    // Questions 1-3 count from "Sometimes", 4-6 from "Often" (ASRS v1.1 Part A).
    result(a) {
      const score = a.filter((v, i) => v >= (i < 3 ? 2 : 3)).length;
      const flagged = score >= 4;
      return {
        score,
        band: flagged ? 'Consistent with ADHD' : 'Not flagged',
        level: flagged ? 'high' : 'low',
        advice: flagged
          ? `${score} of 6 answers are in the range that matters. That is consistent with adult ADHD and worth a full assessment by a psychiatrist or psychologist.`
          : `${score} of 6 answers are in the range that matters (4 or more flags it). This short screener doesn’t point to ADHD, but if focus problems affect your work or life, it’s still worth raising with a doctor.`,
      };
    },
  },
  mdq: {
    name: 'Bipolar check',
    short: 'MDQ',
    about: 'Bipolar · 15 questions',
    lead: 'Has there <strong>ever</strong> been a period of time when you were not your usual self and…',
    max: 13,
    options: YES_NO,
    questions: [
      '…you felt so good or so hyper that other people thought you were not your normal self, or you were so hyper that you got into trouble?',
      '…you were so irritable that you shouted at people or started fights or arguments?',
      '…you felt much more self-confident than usual?',
      '…you got much less sleep than usual and found you didn’t really miss it?',
      '…you were much more talkative or spoke much faster than usual?',
      '…thoughts raced through your head or you couldn’t slow your mind down?',
      '…you were so easily distracted by things around you that you had trouble concentrating or staying on track?',
      '…you had much more energy than usual?',
      '…you were much more active or did many more things than usual?',
      '…you were much more social or outgoing than usual, for example phoning friends in the middle of the night?',
      '…you were much more interested in sex than usual?',
      '…you did things that were unusual for you, or that other people might have thought were excessive, foolish, or risky?',
      '…spending money got you or your family into trouble?',
      { text: 'If you answered Yes to more than one of the above, have several of these ever happened during the same period of time?' },
      {
        text: 'How much of a problem did any of these cause you, like being unable to work, having family, money or legal troubles, or getting into arguments or fights?',
        options: ['No problem', 'Minor problem', 'Moderate problem', 'Serious problem'],
      },
    ],
    // Positive screen: 7+ Yes in part 1, Yes to "same period", and a moderate or serious problem.
    result(a) {
      const score = sum(a.slice(0, 13));
      const positive = score >= 7 && a[13] === 1 && a[14] >= 2;
      return {
        score,
        band: positive ? 'Positive screen' : 'Negative screen',
        level: positive ? 'high' : 'low',
        advice: positive
          ? `${score} of 13 Yes, at the same time, causing a real problem. That is a positive screen for bipolar disorder. Please discuss it with a psychiatrist or GP; only they can diagnose it.`
          : `${score} of 13 Yes. The screen needs 7 or more, happening at the same time and causing a moderate or serious problem. It can miss milder forms, so if mood swings worry you, still talk to a doctor.`,
      };
    },
  },
  pcl5: {
    name: 'Trauma (PTSD) check',
    short: 'PCL-5',
    about: 'PTSD · 20 questions',
    lead: 'Think of a very stressful experience. In the <strong>past month</strong>, how much were you bothered by:',
    max: 80,
    options: PCL_OPTS,
    questions: [
      'Repeated, disturbing, and unwanted memories of the stressful experience?',
      'Repeated, disturbing dreams of the stressful experience?',
      'Suddenly feeling or acting as if the stressful experience were actually happening again (as if you were back there reliving it)?',
      'Feeling very upset when something reminded you of the stressful experience?',
      'Having strong physical reactions when something reminded you of it (for example, heart pounding, trouble breathing, sweating)?',
      'Avoiding memories, thoughts, or feelings related to the stressful experience?',
      'Avoiding external reminders of it (for example, people, places, conversations, activities, objects, or situations)?',
      'Trouble remembering important parts of the stressful experience?',
      'Having strong negative beliefs about yourself, other people, or the world (for example: I am bad, no one can be trusted, the world is completely dangerous)?',
      'Blaming yourself or someone else for the stressful experience or what happened after it?',
      'Having strong negative feelings such as fear, horror, anger, guilt, or shame?',
      'Loss of interest in activities that you used to enjoy?',
      'Feeling distant or cut off from other people?',
      'Trouble experiencing positive feelings (for example, being unable to feel happiness or loving feelings for people close to you)?',
      'Irritable behaviour, angry outbursts, or acting aggressively?',
      'Taking too many risks or doing things that could cause you harm?',
      'Being “superalert” or watchful or on guard?',
      'Feeling jumpy or easily startled?',
      'Having difficulty concentrating?',
      'Trouble falling or staying asleep?',
    ],
    result(a) {
      const score = sum(a);
      const { band, level } = bandFor([[19, 'Low', 'low'], [32, 'Some symptoms', 'mid'], [80, 'Probable PTSD', 'high']], score);
      return {
        score,
        band,
        level,
        advice:
          score >= 33
            ? 'This is at or above the usual cut-off (33). Please see a psychologist or psychiatrist who works with trauma; PTSD responds well to treatment.'
            : score >= 20
              ? 'Below the usual cut-off of 33, but these symptoms are real. If they get in the way of your life, talk to a psychologist.'
              : 'Few symptoms right now. Check in again if things change.',
      };
    },
    help: (a) => (a[15] >= 2 ? 'crisis' : null),
  },
  audit: {
    name: 'Alcohol check',
    short: 'AUDIT',
    about: 'Alcohol use · 10 questions',
    lead: 'One <strong>drink</strong> = a can of beer, a glass of wine, or a tot of spirits. Questions 3 to 8 are about the <strong>last year</strong>.',
    max: 40,
    questions: [
      { text: 'How often do you have a drink containing alcohol?', options: ['Never', 'Monthly or less', '2 to 4 times a month', '2 to 3 times a week', '4 or more times a week'] },
      { text: 'How many drinks do you have on a typical day when you are drinking?', options: ['1 or 2', '3 or 4', '5 or 6', '7 to 9', '10 or more'] },
      { text: 'How often do you have six or more drinks on one occasion?', options: AUDIT_FREQ },
      { text: 'How often have you found that you were not able to stop drinking once you had started?', options: AUDIT_FREQ },
      { text: 'How often have you failed to do what was normally expected of you because of drinking?', options: AUDIT_FREQ },
      { text: 'How often have you needed a first drink in the morning to get yourself going after a heavy drinking session?', options: AUDIT_FREQ },
      { text: 'How often have you had a feeling of guilt or remorse after drinking?', options: AUDIT_FREQ },
      { text: 'How often have you been unable to remember what happened the night before because you had been drinking?', options: AUDIT_FREQ },
      { text: 'Have you or someone else been injured because of your drinking?', options: AUDIT_HARM },
      { text: 'Has a relative, friend, doctor or other health worker been concerned about your drinking or suggested you cut down?', options: AUDIT_HARM },
    ],
    result(a) {
      const score = sum(a);
      const { band, level } = bandFor(
        [[7, 'Low risk', 'low'], [15, 'Risky drinking', 'mid'], [19, 'Harmful drinking', 'high'], [40, 'Possible dependence', 'high']],
        score
      );
      const advice = {
        'Low risk': 'Low-risk drinking. Keep it there.',
        'Risky drinking': 'Your drinking is at a level that raises health risks. Try cutting down: set drink-free days and a limit per occasion.',
        'Harmful drinking': 'Your drinking is likely already causing harm. Talk to a GP about cutting down; support makes it much easier.',
        'Possible dependence': 'This range suggests possible alcohol dependence. Please see a GP before stopping suddenly, as heavy drinkers can need medical help to stop safely.',
      }[band];
      return { score, band, level, advice };
    },
    help: (a) => (sum(a) >= 16 ? 'alcohol' : null),
  },
};

const CHECKIN_HELP_HTML = {
  crisis: `
  <div class="checkin-help" role="alert">
    <strong>Please talk to someone today.</strong>
    <span>SADAG Suicide Crisis Helpline (24 hours, free): <a href="tel:0800567567">0800 567 567</a></span>
    <span>Cipla Mental Health Helpline (24 hours, free): <a href="tel:0800456789">0800 456 789</a></span>
    <span>In an emergency, call <a href="tel:112">112</a> from a cell phone.</span>
  </div>`,
  alcohol: `
  <div class="checkin-help">
    <strong>Free, confidential support</strong>
    <span>Substance Abuse Helpline (24 hours, free): <a href="tel:0800121314">0800 12 13 14</a> or SMS 32312</span>
  </div>`,
};

function severityAdvice(score) {
  if (score >= 15) return 'This is a high score. Please book a visit with a GP, psychologist or psychiatrist soon and show them this result.';
  if (score >= 10) return 'This score is worth talking to a GP or psychologist about. Show them this result.';
  if (score >= 5) return 'Some symptoms. Keep checking in every 2 weeks; if it stays here or rises, talk to a GP.';
  return 'Few or no symptoms right now. Check in again in 2 weeks to keep the trend going.';
}

// Every question as { text, options: [[label, points], ...] }.
function checkinQuestions(test) {
  const t = CHECKIN_TESTS[test];
  return t.questions.map((q) => {
    const text = typeof q === 'string' ? q : q.text;
    const opts = (typeof q === 'object' && q.options) || t.options;
    return { text, options: opts.map((o, i) => (Array.isArray(o) ? o : [o, i])) };
  });
}

let checkins = load(STORAGE_KEYS.checkins, []);
if (!Array.isArray(checkins)) checkins = [];
let activeCheckin = null; // test id while the form is open

function checkinResultOf(entry) {
  const t = CHECKIN_TESTS[entry.test];
  return t && Array.isArray(entry.answers) ? t.result(entry.answers) : { score: entry.score, band: '', level: 'low', advice: '' };
}

function latestCheckin(test) {
  return checkins
    .filter((c) => c.test === test)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

document.getElementById('checkinStart').innerHTML = Object.entries(CHECKIN_TESTS)
  .map(
    ([id, t]) => `
  <button type="button" class="checkin-pick" data-start-test="${id}">
    <span class="checkin-pick-name">${escapeHtml(t.name)}</span>
    <span class="checkin-pick-about">${escapeHtml(t.short)} · ${escapeHtml(t.about)}</span>
  </button>`
  )
  .join('');

function startCheckin(test) {
  const t = CHECKIN_TESTS[test];
  if (!t) return;
  activeCheckin = test;
  const form = document.getElementById('checkinForm');
  form.innerHTML = `
    <header class="card-head"><div class="card-title"><span>${escapeHtml(t.name)} (${escapeHtml(t.short)})</span></div></header>
    <p class="checkin-lead">${t.lead}</p>
    <ol class="checkin-questions">
      ${checkinQuestions(test)
        .map(
          (q, i) => `
        <li>
          <fieldset>
            <legend>${i + 1}. ${escapeHtml(q.text)}</legend>
            <div class="checkin-options">
              ${q.options
                .map(
                  ([label], v) => `
                <label class="checkin-option">
                  <input type="radio" name="q${i}" value="${v}" required>
                  <span>${escapeHtml(label)}</span>
                </label>`
                )
                .join('')}
            </div>
          </fieldset>
        </li>`
        )
        .join('')}
    </ol>
    <div class="checkin-actions">
      <button type="submit">See my result</button>
      <button type="button" class="secondary-btn" data-cancel-checkin>Cancel</button>
    </div>`;
  form.hidden = false;
  document.getElementById('checkinResult').hidden = true;
  form.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function closeCheckinForm() {
  activeCheckin = null;
  const form = document.getElementById('checkinForm');
  form.hidden = true;
  form.innerHTML = '';
}

function showCheckinResult(entry) {
  const t = CHECKIN_TESTS[entry.test];
  if (!t) return;
  const r = checkinResultOf(entry);
  const box = document.getElementById('checkinResult');
  const previous = checkins
    .filter((c) => c.test === entry.test && c.id !== entry.id && c.createdAt < entry.createdAt)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  const change = previous
    ? r.score === previous.score
      ? 'Same as last time.'
      : `${r.score > previous.score ? 'Up' : 'Down'} ${Math.abs(r.score - previous.score)} from last time (${previous.score}).`
    : '';
  const helpKind = t.help ? t.help(entry.answers || []) : null;
  box.innerHTML = `
    <header class="card-head"><div class="card-title"><span>${escapeHtml(t.name)} (${escapeHtml(t.short)})</span></div></header>
    <div class="checkin-score">
      <span class="checkin-score-num">${r.score}</span><span class="checkin-score-max">/ ${t.max}</span>
      <span class="checkin-band" data-level="${r.level}">${escapeHtml(r.band)}</span>
    </div>
    ${change ? `<p class="item-meta">${escapeHtml(change)}</p>` : ''}
    ${helpKind ? CHECKIN_HELP_HTML[helpKind] : ''}
    <p>${escapeHtml(r.advice)}</p>
    <p class="item-meta">This is a screening tool, not a diagnosis.</p>`;
  box.hidden = false;
  box.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

function checkinSparkline(test) {
  const points = checkins
    .filter((c) => c.test === test)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-12);
  if (!points.length) return '';
  const t = CHECKIN_TESTS[test];
  const w = 160;
  const h = 40;
  const step = points.length > 1 ? w / (points.length - 1) : 0;
  const coords = points.map((p, i) => [points.length > 1 ? i * step : w / 2, h - (Math.min(p.score, t.max) / t.max) * h]);
  const line = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = points[points.length - 1];
  return `
    <div class="checkin-trend-row">
      <span class="checkin-trend-label">${t.short}</span>
      <svg class="checkin-spark" viewBox="-4 -4 ${w + 8} ${h + 8}" role="img" aria-label="${t.short} scores over time">
        <polyline points="${line}"/>
        ${coords.map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.5"/>`).join('')}
      </svg>
      <span class="checkin-trend-last">${last.score} · ${escapeHtml(checkinResultOf(last).band)}</span>
    </div>`;
}

function renderCheckins() {
  const trend = document.getElementById('checkinTrend');
  const list = document.getElementById('checkinHistory');
  if (!trend || !list) return;
  const rows = Object.keys(CHECKIN_TESTS).map(checkinSparkline).join('');
  trend.innerHTML = rows || '<span class="item-meta">No check-ins yet. Pick a check above to start.</span>';
  const sorted = [...checkins].filter((c) => CHECKIN_TESTS[c.test]).sort((a, b) => b.createdAt - a.createdAt);
  list.innerHTML = sorted
    .map((c) => {
      const t = CHECKIN_TESTS[c.test];
      const when = new Date(c.createdAt);
      return `
      <li class="item-card">
        <div class="item-main">
          <div class="item-title">${t.short}: ${c.score} · ${escapeHtml(checkinResultOf(c).band)}</div>
          <div class="item-meta">${escapeHtml(dayMonth(localDateKey(when)))} · ${escapeHtml(when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</div>
        </div>
        <button type="button" class="secondary-btn" data-view-checkin="${escapeHtml(c.id)}">View</button>
        <button type="button" class="icon-btn small" data-delete-checkin="${escapeHtml(c.id)}" aria-label="Delete check-in">✕</button>
      </li>`;
    })
    .join('');
}

document.getElementById('checkinStart').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-start-test]');
  if (btn) startCheckin(btn.dataset.startTest);
});

document.getElementById('checkinForm').addEventListener('click', (e) => {
  if (e.target.closest('[data-cancel-checkin]')) closeCheckinForm();
});

document.getElementById('checkinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const test = activeCheckin;
  if (!CHECKIN_TESTS[test]) return;
  const form = e.target;
  const qs = checkinQuestions(test);
  const picks = qs.map((_, i) => Number((form.querySelector(`input[name="q${i}"]:checked`) || {}).value));
  if (picks.some((v) => !Number.isInteger(v))) {
    form.reportValidity();
    return;
  }
  const answers = picks.map((pick, i) => qs[i].options[pick][1]); // stored as points
  const entry = { id: uid(), test, answers, createdAt: Date.now() };
  entry.score = CHECKIN_TESTS[test].result(answers).score;
  checkins.push(entry);
  save(STORAGE_KEYS.checkins, checkins);
  closeCheckinForm();
  renderCheckins();
  renderBanner();
  showCheckinResult(entry);
});

document.getElementById('checkinHistory').addEventListener('click', (e) => {
  const view = e.target.closest('[data-view-checkin]');
  if (view) {
    const entry = checkins.find((c) => c.id === view.dataset.viewCheckin);
    if (entry) showCheckinResult(entry);
    return;
  }
  const del = e.target.closest('[data-delete-checkin]');
  if (del) {
    document.getElementById('checkinResult').hidden = true;
    queueDelete('checkin', checkins, del.dataset.deleteCheckin, renderCheckins);
  }
});

document.getElementById('habitArea').innerHTML = areaOptionsHTML(null);

// ---------- Money ----------
// Monthly income drives a 50/30/20 split and a sinking-fund calculator.
// Everything stays local, like the rest of the app.
function moneyCurrency() {
  return typeof money.currency === 'string' ? money.currency : '$';
}

function moneyIncome() {
  return typeof money.income === 'number' && money.income >= 0 ? money.income : 0;
}

function fmtMoney(n) {
  return `${moneyCurrency()}${Math.round(n).toLocaleString()}`;
}

const MONEY_SPLITS = [
  { key: 'needs', label: 'Needs', pct: 50, hint: 'Housing, utilities, groceries, transport' },
  { key: 'wants', label: 'Wants', pct: 30, hint: 'Eating out, hobbies, entertainment' },
  { key: 'savings', label: 'Savings & debt', pct: 20, hint: 'Emergency fund, investing, debt repayment' },
];

function renderMoney() {
  const incomeInput = document.getElementById('moneyIncome');
  const currencyInput = document.getElementById('moneyCurrency');
  if (!incomeInput) return;
  if (document.activeElement !== incomeInput) incomeInput.value = typeof money.income === 'number' ? money.income : '';
  if (document.activeElement !== currencyInput) currencyInput.value = moneyCurrency();

  const income = moneyIncome();
  const spent = spendingByCategory(spendMonth);
  const total = spent.needs + spent.wants + spent.savings;

  document.getElementById('spendMonthLabel').textContent = monthLabel(spendMonth);
  document.getElementById('spendNext').disabled = spendMonth >= monthKey(new Date());
  document.getElementById('spendSummary').innerHTML = income
    ? `Spent <strong>${escapeHtml(fmtMoney(total))}</strong> of ${escapeHtml(fmtMoney(income))}` +
      (total > income
        ? ` · <span class="neg">${escapeHtml(fmtMoney(total - income))} over</span>`
        : ` · ${escapeHtml(fmtMoney(income - total))} left`)
    : total
      ? `Spent <strong>${escapeHtml(fmtMoney(total))}</strong>. Add your income above to see it against your budget.`
      : 'Add your monthly income above to see your 50/30/20 budget.';

  document.getElementById('moneyAllocation').innerHTML = MONEY_SPLITS.map((r) => {
    const budget = (income * r.pct) / 100;
    const used = spent[r.key];
    const over = income > 0 && used > budget;
    const fill = income > 0 ? Math.min(100, (used / budget) * 100) : 0;
    const verb = r.key === 'savings' ? 'put away' : 'spent';
    const amount = income > 0
      ? `${escapeHtml(fmtMoney(used))} <span class="item-meta">of ${escapeHtml(fmtMoney(budget))}</span>`
      : escapeHtml(fmtMoney(used));
    const note = income > 0
      ? over
        ? r.key === 'savings'
          ? `${escapeHtml(fmtMoney(used - budget))} more than the ${r.pct}% goal. Nice.`
          : `<span class="neg">${escapeHtml(fmtMoney(used - budget))} over budget</span>`
        : `${escapeHtml(fmtMoney(budget - used))} ${r.key === 'savings' ? 'to go' : 'left'} · ${r.pct}% · ${escapeHtml(r.hint)}`
      : escapeHtml(r.hint);
    return `
        <div class="money-row">
          <div class="money-row-head">
            <span class="money-row-label">${escapeHtml(r.label)}</span>
            <span class="money-row-amount" title="${verb}">${amount}</span>
          </div>
          <div class="progress-track"><div class="progress-fill money-${r.key}${over && r.key !== 'savings' ? ' over' : ''}" style="width:${fill}%"></div></div>
          <div class="item-meta">${note}</div>
        </div>`;
  }).join('');

  renderExpenseList();
  renderPlaces();
  renderTrend();
  renderSinkingFund();
  renderBanner();
}

// ---------- Spending ----------
const monthKey = (d) => localDateKey(d).slice(0, 7);
let spendMonth = monthKey(new Date()); // the month the Money page is showing, YYYY-MM

function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function shiftMonth(key, by) {
  const [y, m] = key.split('-').map(Number);
  return monthKey(new Date(y, m - 1 + by, 1));
}

function spendingByCategory(month) {
  const out = { needs: 0, wants: 0, savings: 0 };
  expenses.forEach((e) => {
    if (e.date.startsWith(month) && out[e.category] !== undefined) out[e.category] += e.amount;
  });
  return out;
}

const CATEGORY_LABELS = { needs: 'Needs', wants: 'Wants', savings: 'Savings & debt' };

function renderExpenseList() {
  const list = document.getElementById('expenseList');
  const rows = expenses
    .filter((e) => e.date.startsWith(spendMonth))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.time || '').localeCompare(a.time || '') || b.createdAt - a.createdAt);
  if (!rows.length) {
    list.innerHTML = `<li class="empty-state">No spending logged for ${escapeHtml(monthLabel(spendMonth))}.</li>`;
    return;
  }
  // Grouped by day, each day with its total.
  const days = [];
  rows.forEach((e) => {
    if (!days.length || days[days.length - 1].date !== e.date) days.push({ date: e.date, items: [] });
    days[days.length - 1].items.push(e);
  });
  list.innerHTML = days
    .map((day) => {
      const total = day.items.reduce((sum, e) => sum + e.amount, 0);
      const label = new Date(`${day.date}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
      return `
      <li class="expense-day">
        <span>${escapeHtml(label)}</span>
        <span class="expense-day-total">${escapeHtml(fmtMoneyExact(Math.round(total * 100) / 100))}${day.items.length > 1 ? ` <span class="item-meta">· ${day.items.length} entries</span>` : ''}</span>
      </li>
      ${day.items
        .map(
          (e) => `
      <li class="item-card" data-id="${escapeHtml(e.id)}">
        <div class="item-main">
          <div class="item-title">${escapeHtml(e.note || CATEGORY_LABELS[e.category])}</div>
          <div class="item-meta"><span class="spend-chip spend-${escapeHtml(e.category)}">${escapeHtml(CATEGORY_LABELS[e.category] || '')}</span>${e.time ? escapeHtml(e.time) : ''}</div>
        </div>
        <div class="expense-amount">${escapeHtml(fmtMoneyExact(e.amount))}</div>
        <button type="button" class="icon-btn small" data-delete-expense="${escapeHtml(e.id)}" aria-label="Delete">✕</button>
      </li>`
        )
        .join('')}`;
    })
    .join('');
}

// ---------- Where it went: totals by place ----------
let placesShowAll = false;
const PLACES_SHOWN = 8;

function renderPlaces() {
  const list = document.getElementById('spendPlaces');
  const more = document.getElementById('spendPlacesMore');
  document.getElementById('spendPlacesMonth').textContent = monthLabel(spendMonth);
  const month = expenses.filter((e) => e.date.startsWith(spendMonth));
  const total = month.reduce((sum, e) => sum + e.amount, 0);
  const places = new Map();
  month.forEach((e) => {
    const name = (window.SpendingImport && SpendingImport.merchantName(e.note)) || e.note || CATEGORY_LABELS[e.category];
    const key = name.toLowerCase();
    const p = places.get(key) || { name, total: 0, count: 0, byCat: { needs: 0, wants: 0, savings: 0 } };
    p.total += e.amount;
    p.count++;
    p.byCat[e.category] = (p.byCat[e.category] || 0) + e.amount;
    places.set(key, p);
  });
  const sorted = [...places.values()].sort((a, b) => b.total - a.total);
  if (!sorted.length) {
    list.innerHTML = '<li class="empty-state">Nothing logged this month yet.</li>';
    more.hidden = true;
    return;
  }
  const shown = placesShowAll ? sorted : sorted.slice(0, PLACES_SHOWN);
  const top = sorted[0].total;
  list.innerHTML = shown
    .map((p) => {
      const cat = Object.entries(p.byCat).sort((a, b) => b[1] - a[1])[0][0];
      const share = total ? Math.round((p.total / total) * 100) : 0;
      return `<li class="place-row">
        <div class="place-head">
          <span class="place-name">${escapeHtml(p.name)}</span>
          <span class="place-total">${escapeHtml(fmtMoneyExact(Math.round(p.total * 100) / 100))}</span>
        </div>
        <div class="place-bar-track"><div class="place-bar spend-fill-${cat}" style="width:${Math.max(2, (p.total / top) * 100)}%"></div></div>
        <div class="item-meta">${p.count} ${p.count === 1 ? 'time' : 'times'} · ${share}% of the month · <span class="spend-chip spend-${cat}">${escapeHtml(CATEGORY_LABELS[cat])}</span></div>
      </li>`;
    })
    .join('');
  more.hidden = sorted.length <= PLACES_SHOWN;
  more.textContent = placesShowAll ? 'Show fewer' : `Show all ${sorted.length} places`;
}

document.getElementById('spendPlacesMore').addEventListener('click', () => {
  placesShowAll = !placesShowAll;
  renderPlaces();
});

// ---------- Spending over time: monthly totals, stacked by budget part ----------
let trendMonths = Number(load(STORAGE_KEYS.spendTrendMonths, 6)) === 12 ? 12 : 6;
const TREND_PARTS = ['needs', 'wants', 'savings'];

function trendData() {
  const now = monthKey(new Date());
  const months = [];
  for (let i = trendMonths - 1; i >= 0; i--) months.push(shiftMonth(now, -i));
  return months.map((m) => {
    const parts = spendingByCategory(m);
    return { month: m, ...parts, total: parts.needs + parts.wants + parts.savings };
  });
}

// A round axis top just above v (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 or 10 times a power of ten),
// so the tallest bar uses most of the height.
function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((m) => m >= v - 1e-9);
}

function shortMoney(n) {
  const c = moneyCurrency();
  if (n >= 1e6) return `${c}${(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}m`;
  if (n >= 1e3) return `${c}${(n / 1e3).toFixed(n % 1e3 ? 1 : 0)}k`;
  return `${c}${Math.round(n)}`;
}

function renderTrend() {
  const chart = document.getElementById('spendTrendChart');
  const data = trendData();
  document.querySelectorAll('.trend-range .view-toggle-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.months) === trendMonths));
  const income = moneyIncome();
  document.getElementById('spendTrendLegend').innerHTML =
    TREND_PARTS.map((k) => `<span class="legend-item"><span class="legend-swatch spend-fill-${k}"></span>${escapeHtml(CATEGORY_LABELS[k])}</span>`).join('') +
    (income ? '<span class="legend-item"><span class="legend-line"></span>Income</span>' : '');

  const table = document.getElementById('spendTrendTable');
  table.innerHTML =
    `<thead><tr><th>Month</th>${TREND_PARTS.map((k) => `<th class="num">${escapeHtml(CATEGORY_LABELS[k])}</th>`).join('')}<th class="num">Total</th></tr></thead><tbody>` +
    data
      .slice()
      .reverse()
      .map((d) => `<tr><td>${escapeHtml(monthLabel(d.month))}</td>${TREND_PARTS.map((k) => `<td class="num">${escapeHtml(fmtMoney(d[k]))}</td>`).join('')}<td class="num"><strong>${escapeHtml(fmtMoney(d.total))}</strong></td></tr>`)
      .join('') +
    '</tbody>';

  if (!data.some((d) => d.total > 0)) {
    chart.innerHTML = '<p class="empty-state">Log or import spending to see it month by month.</p>';
    return;
  }

  const W = Math.max(280, chart.clientWidth || 600);
  const H = 220;
  const m = { top: 14, right: 8, bottom: 26, left: 46 };
  const plotW = W - m.left - m.right;
  const plotH = H - m.top - m.bottom;
  const max = niceMax(Math.max(income, ...data.map((d) => d.total)) * 1.05);
  const y = (v) => m.top + plotH - (v / max) * plotH;
  const band = plotW / data.length;
  const barW = Math.min(44, band * 0.62);
  const ticks = [0, max / 2, max];
  const now = monthKey(new Date());

  const grid = ticks
    .map((t) => `<line class="trend-grid" x1="${m.left}" x2="${W - m.right}" y1="${y(t)}" y2="${y(t)}"/>
      <text class="trend-axis" x="${m.left - 6}" y="${y(t) + 4}" text-anchor="end">${escapeHtml(shortMoney(t))}</text>`)
    .join('');

  // Rounded top on the highest segment only; segments separated by a 2px gap.
  const roundTop = (x, top, w, h, r) => {
    r = Math.min(r, h, w / 2);
    return `M${x},${top + h}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${top + h}Z`;
  };
  const bars = data
    .map((d, i) => {
      const x = m.left + band * i + (band - barW) / 2;
      let base = d.total;
      const parts = TREND_PARTS.filter((k) => d[k] > 0);
      const segs = parts
        .slice()
        .reverse()
        .map((k, j) => {
          const top = y(base);
          const h = Math.max(1, y(base - d[k]) - top - (j < parts.length - 1 ? 2 : 0));
          base -= d[k];
          return j === 0
            ? `<path class="spend-fill-${k}" d="${roundTop(x, top, barW, h, 4)}"/>`
            : `<rect class="spend-fill-${k}" x="${x}" y="${top + 2}" width="${barW}" height="${Math.max(0, h - 2)}"/>`;
        })
        .join('');
      const label = new Date(`${d.month}-01T00:00:00`).toLocaleDateString(undefined, { month: 'short' });
      const selected = d.month === spendMonth;
      const summary = `${monthLabel(d.month)}: ${fmtMoney(d.total)} spent`;
      return `<g class="trend-month${selected ? ' selected' : ''}">
        ${selected ? `<rect class="trend-selected" x="${m.left + band * i + 2}" y="${m.top}" width="${band - 4}" height="${plotH}" rx="6"/>` : ''}
        ${segs}
        <text class="trend-axis trend-month-label" x="${x + barW / 2}" y="${H - 8}" text-anchor="middle">${escapeHtml(label)}${d.month.slice(0, 4) !== now.slice(0, 4) && (i === 0 || d.month.endsWith('-01')) ? ` ’${d.month.slice(2, 4)}` : ''}</text>
        <rect class="trend-hit" data-month="${escapeHtml(d.month)}" x="${m.left + band * i}" y="${m.top}" width="${band}" height="${plotH + m.bottom}"
          tabindex="0" role="button" aria-label="${escapeHtml(summary)}. Show this month."/>
      </g>`;
    })
    .join('');

  const incomeLine = income && income <= max
    ? `<line class="trend-income" x1="${m.left}" x2="${W - m.right}" y1="${y(income)}" y2="${y(income)}"/>
       <text class="trend-axis" x="${W - m.right}" y="${y(income) - 5}" text-anchor="end">Income ${escapeHtml(shortMoney(income))}</text>`
    : '';

  chart.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img"
      aria-label="Spending per month for the last ${trendMonths} months, split into needs, wants and savings. The table below has the numbers.">
      ${grid}${bars}${incomeLine}</svg>`;
}

function showTrendTip(month, anchor) {
  const tip = document.getElementById('spendTrendTip');
  const d = trendData().find((x) => x.month === month);
  if (!d) return;
  const income = moneyIncome();
  tip.innerHTML =
    `<div class="trend-tip-title">${escapeHtml(monthLabel(month))}</div>` +
    TREND_PARTS.map((k) => `<div class="trend-tip-row"><span><span class="legend-swatch spend-fill-${k}"></span>${escapeHtml(CATEGORY_LABELS[k])}</span><span>${escapeHtml(fmtMoney(d[k]))}</span></div>`).join('') +
    `<div class="trend-tip-row trend-tip-total"><span>Total</span><span>${escapeHtml(fmtMoney(d.total))}</span></div>` +
    (income ? `<div class="item-meta">${d.total > income ? `${escapeHtml(fmtMoney(d.total - income))} more than income` : `${escapeHtml(fmtMoney(income - d.total))} left of income`}</div>` : '');
  tip.hidden = false;
  // Beside the month (right of it, or left near the edge), level with the top of the plot.
  const card = document.getElementById('spendTrendCard').getBoundingClientRect();
  const plot = document.getElementById('spendTrendChart').getBoundingClientRect();
  const r = anchor.getBoundingClientRect();
  const right = r.right - card.left + 6;
  const left = right + tip.offsetWidth > card.width - 8 ? r.left - card.left - tip.offsetWidth - 6 : right;
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${plot.top - card.top + 8}px`;
}

const trendChart = document.getElementById('spendTrendChart');
trendChart.addEventListener('pointerover', (e) => {
  const hit = e.target.closest('.trend-hit');
  if (hit) showTrendTip(hit.dataset.month, hit);
});
trendChart.addEventListener('focusin', (e) => {
  const hit = e.target.closest('.trend-hit');
  if (hit) showTrendTip(hit.dataset.month, hit);
});
trendChart.addEventListener('pointerleave', () => (document.getElementById('spendTrendTip').hidden = true));
trendChart.addEventListener('focusout', () => (document.getElementById('spendTrendTip').hidden = true));
const pickTrendMonth = (month) => {
  spendMonth = month;
  renderMoney();
  document.getElementById('spendingCard').scrollIntoView({ block: 'start', behavior: 'smooth' });
};
trendChart.addEventListener('click', (e) => {
  const hit = e.target.closest('.trend-hit');
  if (hit) pickTrendMonth(hit.dataset.month);
});
trendChart.addEventListener('keydown', (e) => {
  const hit = e.target.closest('.trend-hit');
  if (hit && (e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    pickTrendMonth(hit.dataset.month);
  }
});
document.querySelector('.trend-range').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-months]');
  if (!btn) return;
  trendMonths = Number(btn.dataset.months);
  save(STORAGE_KEYS.spendTrendMonths, trendMonths);
  renderTrend();
});
// Redraw at the new width when the card resizes (sidebar, phone rotation...).
if (window.ResizeObserver) {
  let lastWidth = 0;
  new ResizeObserver(([entry]) => {
    const w = Math.round(entry.contentRect.width);
    if (w && Math.abs(w - lastWidth) > 4) {
      lastWidth = w;
      renderTrend();
    }
  }).observe(trendChart);
}

// Amounts in the list keep their cents; budget totals round to whole units.
function fmtMoneyExact(n) {
  return `${moneyCurrency()}${n.toLocaleString(undefined, { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

document.getElementById('expenseDate').value = todayKey();

document.getElementById('expenseForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const amountInput = document.getElementById('expenseAmount');
  const amount = Math.round(parseFloat(amountInput.value) * 100) / 100;
  const date = document.getElementById('expenseDate').value;
  if (!(amount > 0) || amount > 1e9 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    amountInput.focus();
    return;
  }
  const category = document.getElementById('expenseCategory').value;
  const time = document.getElementById('expenseTime').value;
  expenses.push({
    id: uid(),
    amount,
    note: document.getElementById('expenseNote').value.trim().slice(0, 80),
    category: CATEGORY_LABELS[category] ? category : 'needs',
    date,
    time: /^\d{2}:\d{2}$/.test(time) ? time : null,
    createdAt: Date.now(),
  });
  save(STORAGE_KEYS.expenses, expenses);
  spendMonth = date.slice(0, 7); // show the month it went into
  amountInput.value = '';
  document.getElementById('expenseNote').value = '';
  document.getElementById('expenseTime').value = '';
  renderMoney();
  amountInput.focus();
});

document.getElementById('expenseList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-delete-expense]');
  if (btn) queueDelete('expense', expenses, btn.dataset.deleteExpense, renderMoney);
});

// ---------- Importing spending from CSV / Excel ----------
// spending-import.js reads the file and guesses the columns; this shows a
// preview where every guess can be changed before anything is added.
const importDialog = document.getElementById('spendImportDialog');
let spendImport = null; // { name, analysis, columns, order, spending, overrides: Map(row -> { include, category }), result }

const MAP_FIELDS = { mapDate: 'date', mapTime: 'time', mapDescription: 'description', mapAmount: 'amount', mapDebit: 'debit', mapCredit: 'credit', mapCategory: 'category' };
const MAX_IMPORT_BYTES = 15 * 1024 * 1024;

async function openSpendImport(file) {
  if (!window.SpendingImport) return showWarning('The importer did not load. Refresh the page and try again.');
  if (file.size > MAX_IMPORT_BYTES) return showWarning('That file is too big to import (the limit is 15 MB).');
  let rows;
  try {
    rows = await SpendingImport.readFile(file);
  } catch (err) {
    return showWarning(err.message || "Couldn't read that file.");
  }
  if (!rows.length) return showWarning("Couldn't find any rows in that file.");
  // Day-first unless this really looks like a US setup (US English and dollars).
  const usStyle = /^en-US$/i.test(navigator.language || '') && moneyCurrency() === '$';
  const analysis = SpendingImport.analyse(rows, { locale: usStyle ? 'en-US' : 'en-GB' });
  spendImport = {
    name: file.name,
    analysis,
    columns: { ...analysis.columns },
    order: analysis.dateOrder,
    spending: analysis.spending,
    overrides: new Map(),
    result: null,
  };
  document.getElementById('spendImportFileName').textContent =
    `${file.name} · ${analysis.data.length} row${analysis.data.length === 1 ? '' : 's'}` +
    (() => {
      const above = analysis.headerRow >= 0 ? analysis.headerRow : analysis.start;
      return above > 0 ? ` · skipped ${above} line${above === 1 ? '' : 's'} above the table` : '';
    })();

  const options = `<option value="-1">— none —</option>` + analysis.labels.map((l, i) => `<option value="${i}">${escapeHtml(l)}</option>`).join('');
  for (const [id, key] of Object.entries(MAP_FIELDS)) {
    const sel = document.getElementById(id);
    sel.innerHTML = options;
    sel.value = String(spendImport.columns[key]);
  }
  document.getElementById('mapOrder').value = spendImport.order;
  // Only ask about date order when the dates could be read either way.
  document.getElementById('mapOrder').closest('.field').hidden = !analysis.dateAmbiguous;
  document.getElementById('mapSpending').value = spendImport.spending;
  const c = spendImport.columns;
  // Open the column chooser straight away when something important wasn't found.
  document.getElementById('spendImportMap').open = c.date < 0 || (c.amount < 0 && c.debit < 0) || analysis.dateAmbiguous;
  renderSpendImport();
  importDialog.showModal();
}

function renderSpendImport() {
  const st = spendImport;
  const c = st.columns;
  const usesDebit = c.debit >= 0;
  document.getElementById('mapSpendingField').hidden = usesDebit;
  const hint = [];
  if (c.date < 0) hint.push('choose the date column');
  if (c.amount < 0 && c.debit < 0) hint.push('choose the amount column');
  if (st.analysis.dateAmbiguous) hint.push('check how dates are written');
  document.getElementById('spendImportMapHint').textContent = hint.length ? `(${hint.join(', ')})` : '(worked out from the file)';

  st.result = SpendingImport.buildEntries(st.analysis.data, c, { dateOrder: st.order, spending: st.spending, existing: expenses });
  const { entries, skipped } = st.result;
  const rowsHtml = entries
    .map((e) => {
      const o = st.overrides.get(e.row) || {};
      const include = o.include !== undefined ? o.include : !e.duplicate;
      const cat = o.category || e.category;
      return `<tr class="${include ? '' : 'excluded'}" data-row="${e.row}">
        <td><input type="checkbox" data-include ${include ? 'checked' : ''} aria-label="Import this row"></td>
        <td class="nowrap">${escapeHtml(shortDate(e.date))}${e.time ? ` <span class="item-meta">${escapeHtml(e.time)}</span>` : ''}</td>
        <td>${escapeHtml(e.note || '—')}${e.duplicate ? ' <span class="import-flag">already logged</span>' : ''}</td>
        <td class="num">${escapeHtml(fmtMoneyExact(e.amount))}</td>
        <td><select data-category class="${e.guessed && !o.category ? 'guessed' : ''}" aria-label="Part of budget">
          ${Object.entries(CATEGORY_LABELS).map(([k, l]) => `<option value="${k}"${k === cat ? ' selected' : ''}>${escapeHtml(l)}</option>`).join('')}
        </select></td>
      </tr>`;
    })
    .join('');
  document.getElementById('spendImportRows').innerHTML =
    rowsHtml || '<tr><td colspan="5" class="empty-state">No spending found with these columns. Open “Which column is which?” above.</td></tr>';

  const chosen = spendImportSelection();
  const total = chosen.reduce((sum, e) => sum + e.amount, 0);
  const months = new Set(chosen.map((e) => e.date.slice(0, 7))).size;
  const dupes = entries.filter((e) => e.duplicate).length;
  const guessed = chosen.filter((e) => e.guessed && !(st.overrides.get(e.row) || {}).category).length;
  const parts = [];
  if (skipped.income) parts.push(`${skipped.income} money in`);
  if (dupes) parts.push(`${dupes} already logged (unticked)`);
  if (skipped.unreadable) parts.push(`${skipped.unreadable} without a readable date or amount`);
  if (skipped.zero) parts.push(`${skipped.zero} of zero`);
  document.getElementById('spendImportSummary').innerHTML =
    `<strong>${chosen.length}</strong> to add, ${escapeHtml(fmtMoneyExact(Math.round(total * 100) / 100))}` +
    (months > 1 ? ` across ${months} months` : '') +
    (parts.length ? `. Left out: ${escapeHtml(parts.join(', '))}.` : '.') +
    (guessed
      ? guessed === 1
        ? ' 1 couldn’t be sorted from its description and is marked in orange; check its part of the budget.'
        : ` ${guessed} couldn’t be sorted from their descriptions and are marked in orange; check their part of the budget.`
      : '');
  const go = document.getElementById('spendImportGo');
  go.disabled = !chosen.length;
  go.textContent = chosen.length ? `Add ${chosen.length} entr${chosen.length === 1 ? 'y' : 'ies'}` : 'Add entries';
  const all = document.getElementById('spendImportAll');
  all.checked = entries.length > 0 && chosen.length === entries.length;
  all.indeterminate = chosen.length > 0 && chosen.length < entries.length;
}

// "11 Nov", with the year only when it isn't this year.
function shortDate(iso) {
  const d = new Date(`${iso}T00:00:00`);
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

function spendImportSelection() {
  const st = spendImport;
  return st.result.entries
    .filter((e) => {
      const o = st.overrides.get(e.row);
      return o && o.include !== undefined ? o.include : !e.duplicate;
    })
    .map((e) => ({ ...e, category: (st.overrides.get(e.row) || {}).category || e.category }));
}

function setOverride(row, patch) {
  spendImport.overrides.set(row, { ...(spendImport.overrides.get(row) || {}), ...patch });
}

for (const [id, key] of Object.entries(MAP_FIELDS)) {
  document.getElementById(id).addEventListener('change', (e) => {
    const col = Number(e.target.value);
    // One column can only mean one thing: free it from whatever else had it.
    for (const k of Object.keys(spendImport.columns)) if (k !== key && spendImport.columns[k] === col && col >= 0) spendImport.columns[k] = -1;
    spendImport.columns[key] = col;
    if (key === 'debit' && col >= 0) spendImport.columns.amount = -1;
    if (key === 'amount' && col >= 0) spendImport.columns.debit = spendImport.columns.credit = -1;
    for (const [i, k] of Object.entries(MAP_FIELDS)) document.getElementById(i).value = String(spendImport.columns[k]);
    spendImport.overrides.clear(); // rows may now mean something else
    renderSpendImport();
  });
}
document.getElementById('mapOrder').addEventListener('change', (e) => {
  spendImport.order = e.target.value;
  renderSpendImport();
});
document.getElementById('mapSpending').addEventListener('change', (e) => {
  spendImport.spending = e.target.value;
  spendImport.overrides.clear();
  renderSpendImport();
});

document.getElementById('spendImportRows').addEventListener('change', (e) => {
  const tr = e.target.closest('tr[data-row]');
  if (!tr) return;
  const row = Number(tr.dataset.row);
  if (e.target.matches('[data-include]')) setOverride(row, { include: e.target.checked });
  if (e.target.matches('[data-category]')) setOverride(row, { category: e.target.value });
  renderSpendImport();
});
document.getElementById('spendImportAll').addEventListener('change', (e) => {
  spendImport.result.entries.forEach((x) => setOverride(x.row, { include: e.target.checked }));
  renderSpendImport();
});

function closeSpendImport() {
  if (importDialog.open) importDialog.close();
}
importDialog.addEventListener('close', () => {
  spendImport = null;
  document.getElementById('spendImportFile').value = '';
});
document.getElementById('spendImportClose').addEventListener('click', closeSpendImport);
document.getElementById('spendImportCancel').addEventListener('click', closeSpendImport);

document.getElementById('spendImportGo').addEventListener('click', () => {
  const chosen = spendImportSelection();
  if (!chosen.length) return;
  const now = Date.now();
  const added = chosen.map((e, i) => ({
    id: uid(),
    amount: e.amount,
    note: e.note,
    category: CATEGORY_LABELS[e.category] ? e.category : 'needs',
    date: e.date,
    time: e.time || null,
    createdAt: now + i,
  }));
  if (window.CloudSync && CloudSync.isEnabled()) CloudSync.keepVersionBeforeNextSave();
  expenses.push(...added);
  save(STORAGE_KEYS.expenses, expenses);
  spendMonth = added.map((e) => e.date.slice(0, 7)).sort().pop(); // the latest month imported
  closeSpendImport();
  renderMoney();
  const ids = new Set(added.map((e) => e.id));
  showToast(`Added ${added.length} entr${added.length === 1 ? 'y' : 'ies'}.`, () => {
    expenses = expenses.filter((e) => !ids.has(e.id));
    save(STORAGE_KEYS.expenses, expenses);
    renderMoney();
    hideToast();
  });
  const message = document.querySelector('#toast .toast-message').textContent;
  setTimeout(() => {
    if (document.querySelector('#toast .toast-message').textContent === message) hideToast();
  }, 10000);
});

document.getElementById('spendImportFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (file) openSpendImport(file);
});

document.getElementById('spendPrev').addEventListener('click', () => {
  spendMonth = shiftMonth(spendMonth, -1);
  renderMoney();
});
document.getElementById('spendNext').addEventListener('click', () => {
  if (spendMonth < monthKey(new Date())) spendMonth = shiftMonth(spendMonth, 1);
  renderMoney();
});

function renderSinkingFund() {
  const target = parseFloat(document.getElementById('sfTarget').value);
  const months = parseInt(document.getElementById('sfMonths').value, 10);
  const out = document.getElementById('sfResult');
  if (!(target > 0) || !(months > 0)) {
    out.textContent = 'Enter a target and a number of months.';
    return;
  }
  const monthly = target / months;
  const income = moneyIncome();
  const share = income ? ` — ${Math.round((monthly / income) * 100)}% of your income` : '';
  out.textContent = `Set aside ${fmtMoney(monthly)} a month${share}.`;
}

document.getElementById('moneyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = document.getElementById('moneyIncome').value.trim();
  const status = document.getElementById('moneyStatus');
  const income = raw === '' ? null : parseFloat(raw);
  if (income !== null && (Number.isNaN(income) || income < 0)) {
    status.textContent = 'Enter a positive number for your income.';
    status.classList.add('error');
    return;
  }
  const currency = document.getElementById('moneyCurrency').value.trim().slice(0, 4);
  money = { income, currency: currency || '$' };
  if (save(STORAGE_KEYS.money, money)) {
    status.textContent = 'Saved.';
    status.classList.remove('error');
    setTimeout(() => {
      status.textContent = '';
    }, 3000);
  }
  renderMoney();
});

['sfTarget', 'sfMonths'].forEach((id) => document.getElementById(id).addEventListener('input', renderSinkingFund));

// ---------- Theme ----------
function currentTheme() {
  return (
    document.documentElement.dataset.theme ||
    (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  );
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  const btn = document.getElementById('themeToggle');
  if (btn) {
    const dark = currentTheme() === 'dark';
    btn.setAttribute('aria-pressed', String(dark));
    btn.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    btn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    btn.innerHTML = icon(dark ? 'sun' : 'moon');
  }
  const select = document.getElementById('themeSelect');
  if (select) select.value = theme === 'light' || theme === 'dark' ? theme : 'system';
}

document.getElementById('themeSelect').addEventListener('change', (e) => {
  const value = e.target.value === 'system' ? null : e.target.value;
  applyTheme(value);
  save(STORAGE_KEYS.theme, value);
});

document.getElementById('themeToggle').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  save(STORAGE_KEYS.theme, next);
});

// ---------- AI helpers (optional) ----------
// The server only exposes /api/ai/* when GEMINI_API_KEY is set. We probe once
// and reveal the AI controls only if it answers, so static hosting and
// key-less setups never show buttons that can't work.
let aiAvailable = false;

async function aiRequest(kind, body) {
  const res = await fetch(`/api/ai/${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showWarning('Your session has expired. Taking you to sign in…');
    setTimeout(() => location.replace('/login.html'), 1500);
    throw new Error('Your session has expired.');
  }
  if (!res.ok) throw new Error(data.error || `AI request failed (${res.status})`);
  return data;
}

async function detectAI() {
  try {
    const res = await fetch('/api/ai/status');
    if (res.ok) aiAvailable = !!(await res.json()).enabled;
  } catch {
    aiAvailable = false;
  }
  document.querySelectorAll('.ai-only').forEach((el) => {
    el.hidden = !aiAvailable;
  });
}

async function withBusy(btn, label, fn) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try {
    await fn();
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

function aiListHTML(items, { addTask: withAdd = false } = {}) {
  if (!items.length) return '<p class="item-meta">Nothing suggested.</p>';
  return `<ul class="ai-list">${items
    .map(
      (t) =>
        `<li><span>${escapeHtml(t)}</span>${withAdd ? ` <button type="button" class="mini-btn" data-add-task="${escapeHtml(t)}">+ Task</button>` : ''}</li>`
    )
    .join('')}</ul>`;
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-add-task]');
  if (!btn || btn.disabled) return;
  const task = addTask({ title: btn.dataset.addTask.slice(0, 200) });
  if (task) {
    btn.textContent = 'Added ✓';
    btn.disabled = true;
  }
});

// Goal plan
const goalPlanPanel = document.getElementById('goalPlanPanel');
let pendingPlan = null;

document.getElementById('goalPlanBtn').addEventListener('click', () => {
  if (!document.getElementById('goalInput').value.trim()) {
    showWarning('Type your goal first, then ask for a plan.');
    return;
  }
  goalPlanPanel.hidden = false;
  document.getElementById('goalPlanResult').innerHTML = '';
  pendingPlan = null;
  document.getElementById('goalAvailability').focus();
});

document.getElementById('goalPlanClose').addEventListener('click', () => {
  goalPlanPanel.hidden = true;
  pendingPlan = null;
});

document.getElementById('goalPlanGo').addEventListener('click', (e) => {
  const goalText = document.getElementById('goalInput').value.trim();
  const availability = document.getElementById('goalAvailability').value.trim() || 'flexible';
  if (!goalText) return;
  const result = document.getElementById('goalPlanResult');
  withBusy(e.currentTarget, 'Thinking…', async () => {
    try {
      const plan = await aiRequest('plan', { goalText, availability });
      pendingPlan = plan;
      result.innerHTML = `
        <h4>Phases</h4>
        <ol class="ai-list">${plan.phases.map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ol>
        <h4>Weekly tasks</h4>
        <ul class="ai-list checks">${plan.tasks
          .map((t, i) => `<li><label><input type="checkbox" data-plan-task="${i}" checked> ${escapeHtml(t)}</label></li>`)
          .join('')}</ul>
        <h4>14-day checkpoints</h4>
        <ul class="ai-list checks">${plan.checkpoints
          .map((t, i) => `<li><label><input type="checkbox" data-plan-check="${i}" checked> ${escapeHtml(t)}</label></li>`)
          .join('')}</ul>
        <button type="button" id="goalPlanApply">Add goal + selected tasks</button>`;
    } catch (err) {
      result.innerHTML = `<p class="ai-error">${escapeHtml(err.message)}</p>`;
    }
  });
});

document.getElementById('goalPlanResult').addEventListener('click', (e) => {
  if (!e.target.closest('#goalPlanApply') || !pendingPlan) return;
  const title = document.getElementById('goalInput').value.trim();
  if (!title) return;
  const goal = {
    id: uid(),
    title,
    dueDate: document.getElementById('goalDate').value || null,
    progress: 0,
    projectId: document.getElementById('goalProject').value || null,
  };
  goals.push(goal);
  save(STORAGE_KEYS.goals, goals);

  const picked = (attr) =>
    [...document.querySelectorAll(`#goalPlanResult [${attr}]:checked`)].map((el) => Number(el.getAttribute(attr)));
  const taskIdx = picked('data-plan-task');
  const checkIdx = picked('data-plan-check');
  taskIdx.forEach((i) => tasks.push(makeTask({ title: pendingPlan.tasks[i], goalId: goal.id })));
  // Spread checkpoints evenly across the next 14 days.
  checkIdx.forEach((i, n) => {
    const d = new Date();
    d.setDate(d.getDate() + Math.round(((n + 1) / checkIdx.length) * 14));
    tasks.push(makeTask({ title: pendingPlan.checkpoints[i], goalId: goal.id, dueDate: localDateKey(d), priority: 'high' }));
  });
  save(STORAGE_KEYS.tasks, tasks);

  document.getElementById('goalInput').value = '';
  document.getElementById('goalDate').value = '';
  document.getElementById('goalProject').value = '';
  goalPlanPanel.hidden = true;
  pendingPlan = null;
  renderTasksAndGoals();
  renderDashboard();
  showWarning(`Added “${title}” with ${taskIdx.length + checkIdx.length} task(s).`);
});

// Journal: decision helper + summary
function entryText(entry) {
  return `${new Date(entry.createdAt).toLocaleDateString()} (${entry.mood}): ${entry.text}`.slice(0, 800);
}

document.getElementById('decisionBtn').addEventListener('click', (e) => {
  const decision = document.getElementById('decisionInput').value.trim();
  const out = document.getElementById('decisionResult');
  if (!decision) {
    out.innerHTML = '<p class="ai-error">Describe the decision first.</p>';
    return;
  }
  const entries = [...journal].sort((a, b) => b.createdAt - a.createdAt).slice(0, 5).map(entryText);
  withBusy(e.currentTarget, 'Thinking…', async () => {
    try {
      const r = await aiRequest('decision', { decision, entries });
      out.innerHTML = `
        <h4>Pros</h4>${aiListHTML(r.pros)}
        <h4>Cons</h4>${aiListHTML(r.cons)}
        <h4>Suggested next step</h4><p>${escapeHtml(r.nextStep)}</p>
        <h4>Small ways to test it</h4>${aiListHTML(r.microTasks, { addTask: true })}`;
    } catch (err) {
      out.innerHTML = `<p class="ai-error">${escapeHtml(err.message)}</p>`;
    }
  });
});

document.getElementById('summaryBtn').addEventListener('click', (e) => {
  const out = document.getElementById('summaryResult');
  if (journal.length === 0) {
    out.innerHTML = '<p class="ai-error">Write a few journal entries first.</p>';
    return;
  }
  const sorted = [...journal].sort((a, b) => b.createdAt - a.createdAt);
  const weekAgo = Date.now() - 7 * 86400000;
  let recent = sorted.filter((j) => j.createdAt >= weekAgo);
  if (recent.length === 0) recent = sorted.slice(0, 5);
  const recentIds = new Set(recent.map((j) => j.id));
  const past = sorted.filter((j) => !recentIds.has(j.id)).slice(0, 5);
  withBusy(e.currentTarget, 'Thinking…', async () => {
    try {
      const r = await aiRequest('summary', {
        entries: recent.slice(0, 15).map(entryText),
        pastEntries: past.map(entryText),
      });
      out.innerHTML = `
        <h4>Summary</h4><p>${escapeHtml(r.summary)}</p>
        <h4>Suggested actions</h4>${aiListHTML(r.actionItems, { addTask: true })}`;
    } catch (err) {
      out.innerHTML = `<p class="ai-error">${escapeHtml(err.message)}</p>`;
    }
  });
});

// ---------- Page banner ----------
// One banner (and one canvas) sits above every tab. Its headline is friendlier
// than the tab name, and the line under it is a live summary of that tab.
function bannerFor(tab) {
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const today = todayKey();
  switch (tab) {
    case 'today':
      return todayBanner;
    case 'tasks': {
      const open = tasks.filter((t) => t.status !== 'done');
      const overdue = open.filter((t) => t.dueDate && t.dueDate < today).length;
      return { title: 'Get it done', sub: `${open.length} open · ${overdue} overdue · ${tasks.length - open.length} done` };
    }
    case 'calendar': {
      const prefix = localDateKey(calendarViewDate).slice(0, 7);
      const due = tasks.filter((t) => t.dueDate && t.dueDate.startsWith(prefix)).length + goals.filter((g) => g.dueDate && g.dueDate.startsWith(prefix)).length;
      return {
        title: calendarViewDate.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
        sub: due ? `${plural(due, 'thing')} due this month` : 'Nothing due this month',
      };
    }
    case 'habits': {
      const due = habits.filter(habitDueToday);
      const done = due.filter((h) => h.log.includes(today)).length;
      return { title: 'Keep the chain going', sub: due.length ? `${done} of ${due.length} done today` : 'No habits scheduled today' };
    }
    case 'journal': {
      const latest = journal.length ? [...journal].sort((a, b) => b.createdAt - a.createdAt)[0].mood : '';
      return { title: 'How are you feeling?', sub: journal.length ? `${plural(journal.length, 'entry').replace('entrys', 'entries')} · latest mood ${escapeHtml(latest)}` : 'Write your first entry' };
    }
    case 'goals': {
      const active = goals.filter((g) => goalProgress(g).pct < 100).length;
      return { title: "Where you're headed", sub: goals.length ? `${active} active · ${goals.length - active} completed` : 'Add a goal to get started' };
    }
    case 'projects': {
      const linked = tasks.filter((t) => projects.some((p) => p.id === taskProjectId(t))).length;
      return { title: 'Big things, in pieces', sub: projects.length ? `${plural(projects.length, 'project')} · ${plural(linked, 'linked task')}` : 'Group goals and tasks into projects' };
    }
    case 'dashboard': {
      const stats = activityStreaks(activityCounts());
      return { title: 'Your progress', sub: `Current streak: ${plural(stats.current, 'day')} · ${plural(stats.totalEvents, 'check-in')}` };
    }
    case 'wheel': {
      const scores = wheelScores();
      const avg = scores.reduce((sum, s) => sum + s.score, 0) / scores.length;
      return { title: 'Balance check', sub: `Average ${avg.toFixed(1)} out of 10 across ${scores.length} areas` };
    }
    case 'checkin': {
      const latest = [...checkins].filter((c) => CHECKIN_TESTS[c.test]).sort((a, b) => b.createdAt - a.createdAt)[0];
      return {
        title: 'How have you been?',
        sub: latest ? `Last check-in ${dayMonth(localDateKey(new Date(latest.createdAt)))} · ${CHECKIN_TESTS[latest.test].short} ${latest.score}` : 'Take a 2-minute check-in',
      };
    }
    case 'settings':
      return { title: 'Make it yours', sub: 'Appearance, calendar connections and backups' };
    case 'money': {
      const s = spendingByCategory(monthKey(new Date()));
      const spentNow = s.needs + s.wants + s.savings;
      const income = moneyIncome();
      let sub = 'Add your income to see your split';
      if (income && spentNow) sub = `Spent ${escapeHtml(fmtMoney(spentNow))} of ${escapeHtml(fmtMoney(income))} this month`;
      else if (income) sub = `Monthly income ${escapeHtml(fmtMoney(income))} · ${escapeHtml(fmtMoney(income * 0.2))} to save`;
      else if (spentNow) sub = `Spent ${escapeHtml(fmtMoney(spentNow))} this month`;
      return { title: 'Your money', sub };
    }
    default:
      return { title: '', sub: '' };
  }
}

function renderBanner() {
  const active = document.querySelector('.tab-btn.active');
  if (!active) return;
  const { title, sub } = bannerFor(active.dataset.tab);
  document.getElementById('heroTitle').textContent = title;
  document.getElementById('heroSub').innerHTML = sub;
}

// ---------- Animated background on/off ----------
const bgToggle = document.getElementById('bgToggle');

function applyBackground(on) {
  if (on) delete document.documentElement.dataset.bg;
  else document.documentElement.dataset.bg = 'off';
  bgToggle.setAttribute('aria-checked', String(on));
  if (window.AnimatedBackground) AnimatedBackground.setEnabled(on);
}

bgToggle.addEventListener('click', () => {
  const on = document.documentElement.dataset.bg === 'off'; // flip
  applyBackground(on);
  save(STORAGE_KEYS.background, on ? 'on' : 'off');
});

// ---------- Search (Ctrl+K / Cmd+K) ----------
// One box over everything: pick a result to jump to its page and item.
const searchDialog = document.getElementById('searchDialog');
const searchInput = document.getElementById('searchInput');
const searchResults = document.getElementById('searchResults');
let searchHits = [];
let searchActive = 0;

function searchIndex() {
  const pages = NAV.flatMap((g) => g.items).map(([tab, label, ic]) => ({
    kind: 'Pages', tab, icon: ic, title: label, meta: 'Go to page', text: label,
  }));
  return [
    ...tasks.map((t) => ({
      kind: 'Tasks', tab: 'tasks', id: t.id, icon: 'list-checks', title: t.title,
      meta: [TASK_STATUS_LABELS[t.status], t.dueDate ? dueLabel(t.dueDate) : ''].filter(Boolean).join(' · '),
      text: t.title, done: t.status === 'done',
    })),
    ...habits.map((h) => ({
      kind: 'Habits', tab: 'habits', id: h.id, icon: 'flame', title: h.name,
      meta: describeFrequency(habitFrequency(h)), text: h.name,
    })),
    ...goals.map((g) => ({
      kind: 'Goals', tab: 'goals', id: g.id, icon: 'target', title: g.title,
      meta: `${goalProgress(g).pct}% complete${g.dueDate ? ` · ${dueLabel(g.dueDate)}` : ''}`, text: g.title,
    })),
    ...projects.map((p) => ({
      kind: 'Projects', tab: 'projects', id: p.id, icon: 'folder', title: p.name, meta: 'Project', text: p.name,
    })),
    ...[...journal].sort((a, b) => b.createdAt - a.createdAt).map((j) => ({
      kind: 'Journal', tab: 'journal', id: j.id, icon: 'book-open', title: j.text,
      meta: [`${j.mood} ${new Date(j.createdAt).toLocaleDateString()}`, ...(j.tags || []).map((t) => `#${t}`)].join(' '),
      text: `${j.text} ${(j.tags || []).join(' ')}`,
    })),
    ...[...expenses].sort((a, b) => b.date.localeCompare(a.date)).map((x) => ({
      kind: 'Spending', tab: 'money', id: x.id, icon: 'wallet', title: x.note || CATEGORY_LABELS[x.category],
      meta: `${fmtMoneyExact(x.amount)} · ${CATEGORY_LABELS[x.category]} · ${x.date}${x.time ? ` ${x.time}` : ''}`,
      text: `${x.note} ${CATEGORY_LABELS[x.category]}`, month: x.date.slice(0, 7),
    })),
    ...pages,
  ];
}

// Every word has to appear somewhere; open items rank above finished ones.
function searchFind(query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits = searchIndex().filter((item) => {
    const hay = item.text.toLowerCase();
    // Page names only match from the start of a word, so "r" doesn't list every page with an r in it.
    if (item.kind === 'Pages') return words.every((w) => hay.split(/\s+/).some((part) => part.startsWith(w)));
    return words.every((w) => hay.includes(w));
  });
  const order = ['Pages', 'Tasks', 'Habits', 'Goals', 'Projects', 'Journal', 'Spending'];
  hits.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || Number(!!a.done) - Number(!!b.done));
  // At most 6 of each kind, so one busy section can't push the rest out.
  const seen = {};
  return hits.filter((h) => (seen[h.kind] = (seen[h.kind] || 0) + 1) <= 6);
}

// Escape, then wrap matched words in <mark>; long journal text is cut around the first match.
function searchHighlight(text, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  let str = String(text).replace(/\s+/g, ' ');
  if (str.length > 90) {
    const at = Math.max(0, str.toLowerCase().indexOf(words[0] || '') - 30);
    str = (at > 0 ? '…' : '') + str.slice(at, at + 90) + (at + 90 < str.length ? '…' : '');
  }
  if (!words.length) return escapeHtml(str);
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return str.split(re).map((part, i) => (i % 2 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part))).join('');
}

function renderSearch() {
  const q = searchInput.value.trim();
  searchHits = searchFind(q);
  searchActive = 0;
  if (!q) {
    searchResults.innerHTML = '<li class="search-empty">Type to search everything you have added.</li>';
    searchInput.removeAttribute('aria-activedescendant');
    return;
  }
  if (!searchHits.length) {
    searchResults.innerHTML = `<li class="search-empty">Nothing matches “${escapeHtml(q)}”.</li>`;
    searchInput.removeAttribute('aria-activedescendant');
    return;
  }
  let lastKind = '';
  searchResults.innerHTML = searchHits
    .map((h, i) => {
      const head = h.kind !== lastKind ? `<li class="search-group" role="presentation">${h.kind}</li>` : '';
      lastKind = h.kind;
      return `${head}<li class="search-hit${h.done ? ' is-done' : ''}" role="option" id="search-hit-${i}" data-index="${i}">
        ${icon(h.icon)}
        <span class="search-hit-text"><span class="search-hit-title">${searchHighlight(h.title, q)}</span>
        <span class="search-hit-meta">${escapeHtml(h.meta)}</span></span></li>`;
    })
    .join('');
  setSearchActive(0);
}

function setSearchActive(i) {
  if (!searchHits.length) return;
  searchActive = (i + searchHits.length) % searchHits.length;
  searchResults.querySelectorAll('.search-hit').forEach((el) => {
    const on = Number(el.dataset.index) === searchActive;
    el.classList.toggle('active', on);
    el.setAttribute('aria-selected', String(on));
    if (on) el.scrollIntoView({ block: 'nearest' });
  });
  searchInput.setAttribute('aria-activedescendant', `search-hit-${searchActive}`);
}

function openSearch() {
  if (searchDialog.open) return;
  searchInput.value = '';
  renderSearch();
  searchDialog.showModal();
  searchInput.focus();
}

function openSearchHit(hit) {
  if (!hit) return;
  searchDialog.close();
  // A journal tag filter could be hiding the entry we're jumping to.
  if (hit.tab === 'journal' && journalTagFilter) {
    journalTagFilter = null;
    renderJournal();
  }
  // A spending entry may be in another month than the one showing.
  if (hit.month && hit.month !== spendMonth) {
    spendMonth = hit.month;
    renderMoney();
  }
  showTab(hit.tab);
  if (!hit.id) return;
  const el = document.querySelector(`#${hit.tab} .item-card[data-id="${CSS.escape(hit.id)}"]`);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('search-flash');
  void el.offsetWidth; // restart the animation if it's the same item again
  el.classList.add('search-flash');
  setTimeout(() => el.classList.remove('search-flash'), 1800);
}

document.getElementById('searchBtn').innerHTML = icon('search');
document.getElementById('searchBtn').addEventListener('click', openSearch);
searchInput.addEventListener('input', renderSearch);
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    setSearchActive(searchActive + (e.key === 'ArrowDown' ? 1 : -1));
  } else if (e.key === 'Enter') {
    e.preventDefault();
    openSearchHit(searchHits[searchActive]);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    searchDialog.close();
  }
});
searchResults.addEventListener('click', (e) => {
  const li = e.target.closest('.search-hit');
  if (li) openSearchHit(searchHits[Number(li.dataset.index)]);
});
searchResults.addEventListener('mousemove', (e) => {
  const li = e.target.closest('.search-hit');
  if (li && Number(li.dataset.index) !== searchActive) setSearchActive(Number(li.dataset.index));
});
// A click on the dimmed backdrop (outside the box) closes it.
searchDialog.addEventListener('click', (e) => {
  if (e.target === searchDialog) searchDialog.close();
});
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (searchDialog.open) searchDialog.close();
    else openSearch();
  }
});

// ---------- Install as an app ----------
// The service worker keeps a copy of the app so it opens offline. Browsers only
// allow one on https or localhost.
if ('serviceWorker' in navigator && window.isSecureContext) {
  const registerWorker = () =>
    navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('Offline support unavailable:', err.message));
  // sync.js loads this file late, often after 'load' has already fired.
  if (document.readyState === 'complete') registerWorker();
  else window.addEventListener('load', registerWorker);
}

const installCard = document.getElementById('installCard');
const installBtn = document.getElementById('installBtn');
const installHint = document.getElementById('installHint');
const installBanner = document.getElementById('installBanner');
const iosSheet = document.getElementById('iosInstallSheet');
let installPrompt = null;

const standaloneQuery = window.matchMedia ? window.matchMedia('(display-mode: standalone)') : null;
let runningInstalled = Boolean(standaloneQuery && standaloneQuery.matches) || window.navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function installDismissed() {
  return Boolean(load(STORAGE_KEYS.installDismissed, null));
}

// One place decides what install UI shows: nothing once installed; on
// Android/Chrome/Edge an Install button (when the browser offers it); on
// iPhone/iPad a "how to" sheet, since Safari has no button a page can press.
function renderInstallUI() {
  const canPrompt = Boolean(installPrompt);
  const showIOS = isIOS && !runningInstalled;
  installCard.hidden = runningInstalled || (!canPrompt && !showIOS);
  installBtn.hidden = !canPrompt;
  document.getElementById('iosHowBtn').hidden = !showIOS || canPrompt;
  if (showIOS && !canPrompt) {
    installHint.innerHTML = 'Tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>. It opens full screen and works without a connection.';
  }
  installBanner.hidden = runningInstalled || installDismissed() || (!canPrompt && !showIOS);
}

async function runInstall() {
  if (installPrompt) {
    const prompt = installPrompt;
    installPrompt = null; // a prompt can only be used once
    prompt.prompt();
    await prompt.userChoice.catch(() => null);
    renderInstallUI();
  } else if (isIOS) {
    if (typeof iosSheet.showModal === 'function') iosSheet.showModal();
    else iosSheet.setAttribute('open', '');
  }
}

// Chrome, Edge and Android hand us a prompt we can show from our own button.
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  renderInstallUI();
});

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  runningInstalled = true;
  renderInstallUI();
});

if (standaloneQuery && standaloneQuery.addEventListener) {
  standaloneQuery.addEventListener('change', (e) => {
    runningInstalled = e.matches || window.navigator.standalone === true;
    renderInstallUI();
  });
}

installBtn.addEventListener('click', runInstall);
document.getElementById('installBannerBtn').addEventListener('click', runInstall);
document.getElementById('iosHowBtn').addEventListener('click', runInstall);
document.getElementById('installDismissBtn').addEventListener('click', () => {
  save(STORAGE_KEYS.installDismissed, Date.now());
  renderInstallUI();
});
document.getElementById('iosInstallClose').addEventListener('click', () => iosSheet.close());
iosSheet.addEventListener('click', (e) => {
  if (e.target === iosSheet) iosSheet.close(); // tap outside the sheet
});
renderInstallUI();

// ---------- Account (shown only when the server has Google sign-in on) ----------
const accountEl = document.getElementById('account');
const accountBtn = document.getElementById('accountBtn');
const accountMenu = document.getElementById('accountMenu');

function setAccountMenu(open) {
  accountMenu.hidden = !open;
  accountBtn.setAttribute('aria-expanded', String(open));
}

async function initAccount() {
  let user = null;
  try {
    const res = await fetch('/api/auth/me');
    if (res.ok) user = (await res.json()).user;
  } catch {
    user = null;
  }
  if (!user) return; // login is off, or this is a static host without the server

  const initial = (user.name || user.email || '?').trim().charAt(0).toUpperCase();
  const showInitial = () => {
    accountBtn.textContent = initial;
  };
  accountBtn.textContent = '';
  if (user.picture) {
    const img = document.createElement('img');
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', showInitial);
    img.src = user.picture;
    accountBtn.appendChild(img);
  } else {
    showInitial();
  }
  accountBtn.setAttribute('aria-label', `Account: ${user.email}`);
  document.getElementById('accountName').textContent = user.name;
  document.getElementById('accountEmail').textContent = user.email;
  accountEmail = user.email;
  accountEl.hidden = false;
}

accountBtn.addEventListener('click', () => setAccountMenu(accountMenu.hidden));
document.addEventListener('click', (e) => {
  if (!accountMenu.hidden && !accountEl.contains(e.target)) setAccountMenu(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !accountMenu.hidden) {
    setAccountMenu(false);
    accountBtn.focus();
  }
});

document.getElementById('signOutBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!res.ok) throw new Error('logout failed');
    location.replace('/login.html');
  } catch {
    btn.disabled = false;
    showWarning("Couldn't sign out. Please try again.");
  }
});

document.getElementById('signOutWipeBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const label = btn.textContent;
  const reset = () => {
    btn.disabled = false;
    btn.textContent = label;
  };
  finalizePendingDelete(); // a delete still waiting on Undo counts as done
  const synced = window.CloudSync && CloudSync.isEnabled();
  btn.disabled = true;
  if (synced) {
    btn.textContent = 'Saving your latest changes…';
    const allSaved = await CloudSync.flush();
    if (
      !allSaved &&
      !confirm("Some changes haven't reached your account yet (you may be offline), so removing them here deletes them for good. Remove anyway?")
    ) {
      return reset();
    }
    if (allSaved && !confirm('Sign out and remove your data from this device? It stays in your account and comes back when you sign in again.')) {
      return reset();
    }
  } else if (
    !confirm("This server doesn't keep a copy of your data in your account, so this permanently deletes it from this browser. Export a backup first if you want to keep it. Continue?")
  ) {
    return reset();
  }
  btn.textContent = 'Signing out…';
  try {
    const res = await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!res.ok) throw new Error('logout failed');
  } catch {
    reset();
    showWarning("Couldn't sign out, so nothing was removed. Please try again.");
    return;
  }
  if (window.CloudSync) await CloudSync.wipeDevice();
  location.replace('/login.html');
});

// Safe in text and in quoted attributes ("…" or '…').
// (A function declaration, so it works before this line runs at start-up.)
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

applyTheme(load(STORAGE_KEYS.theme, null));
applyBackground(load(STORAGE_KEYS.background, 'on') !== 'off');
if (window.AnimatedBackground) AnimatedBackground.mount(document.getElementById('heroCanvas'));
renderHabits();
renderJournal();
renderGoals();
renderTasksView();
renderProjects();
renderMoney();
renderDashboard();
renderImportHistory();
renderCheckins();
appReady = true;
renderBanner();
renderNotificationSetting();
checkReminders();
detectAI();
initAccount();

// When another device's changes arrive (or are merged in), re-read storage and redraw.
function reloadFromStorage() {
  ({ habits, journal, goals, tasks, projects } = loadAndMigrate());
  money = load(STORAGE_KEYS.money, {});
  expenses = loadExpenses();
  wheelRatings = load(STORAGE_KEYS.wheelRatings, {});
  checkins = load(STORAGE_KEYS.checkins, []);
  importLog = loadImportLog();
  renderCheckins();
  renderHabits();
  renderJournal();
  renderGoals();
  renderTasksView();
  renderProjects();
  renderMoney();
  renderDashboard();
  renderImportHistory();
  renderBanner();
}
if (window.CloudSync) CloudSync.onRemoteChange(reloadFromStorage);
