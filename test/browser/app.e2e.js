'use strict';
// The app in a real browser (Chromium via Playwright), against the real server
// with sign-in off. Covers the logic that lives in public/app.js and sync.js:
// quick add, data migrations, streaks, goal progress, .ics import, sync
// merging and password-protected backups, plus a click-through of the UI with
// the Content Security Policy enforced.
//
// Run with: npm run test:browser   (needs Playwright's Chromium:
//   npx playwright install chromium)
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer } = require('../helpers');

let srv;
let browser;

test.before(async () => {
  srv = await startServer();
  browser = await chromium.launch();
});

test.after(async () => {
  if (browser) await browser.close();
  if (srv) await srv.stop();
});

// A fresh page with the app loaded and ready. Collects page errors and any
// Content Security Policy violations so tests can assert there were none.
async function openApp(t) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(`CSP: ${m.text()}`);
  });
  await page.goto(srv.base + '/');
  await page.waitForFunction(() => typeof parseQuickAdd === 'function' && document.querySelector('.tab-btn'));
  return { page, problems };
}

test('quick add understands dates, repeats, priority, goals and projects', async (t) => {
  const { page } = await openApp(t);
  const results = await page.evaluate(() => {
    const now = new Date(2026, 10, 13); // Friday 13 November 2026
    const goals = [{ id: 'g1', title: 'Run a 5k' }];
    const projects = [{ id: 'p1', name: 'Home renovation' }];
    const pick = ({ title, dueDate, recurrence, priority, goalId, projectId, unmatchedGoal }) => ({
      title, dueDate, recurrence, priority, goalId, projectId, unmatchedGoal,
    });
    return Object.fromEntries(
      [
        'pay rent every month !high',
        'dentist tomorrow',
        'call mom next friday',
        'gift dec 25',
        'buy shoes #run @home',
        'gym every monday',
        'thing #nothing',
        'water plants every day !low',
        'report in 3 days',
        'taxes 2026-12-01',
      ].map((s) => [s, pick(parseQuickAdd(s, now, goals, projects))])
    );
  });
  const base = { recurrence: null, priority: 'medium', goalId: null, projectId: null, unmatchedGoal: null };
  assert.deepEqual(results['pay rent every month !high'], { ...base, title: 'Pay rent', dueDate: '2026-11-13', recurrence: 'monthly', priority: 'high' });
  assert.deepEqual(results['dentist tomorrow'], { ...base, title: 'Dentist', dueDate: '2026-11-14' });
  assert.deepEqual(results['call mom next friday'], { ...base, title: 'Call mom', dueDate: '2026-11-20' });
  assert.deepEqual(results['gift dec 25'], { ...base, title: 'Gift', dueDate: '2026-12-25' });
  assert.deepEqual(results['buy shoes #run @home'], { ...base, title: 'Buy shoes', dueDate: null, goalId: 'g1', projectId: 'p1' });
  assert.deepEqual(results['gym every monday'], { ...base, title: 'Gym', dueDate: '2026-11-16', recurrence: 'weekly' });
  assert.deepEqual(results['thing #nothing'], { ...base, title: 'Thing #nothing', dueDate: null, unmatchedGoal: 'nothing' });
  assert.deepEqual(results['water plants every day !low'], { ...base, title: 'Water plants', dueDate: '2026-11-13', recurrence: 'daily', priority: 'low' });
  assert.deepEqual(results['report in 3 days'], { ...base, title: 'Report', dueDate: '2026-11-16' });
  assert.deepEqual(results['taxes 2026-12-01'], { ...base, title: 'Taxes', dueDate: '2026-12-01' });
});

test('old saved data is migrated to the current shape', async (t) => {
  const { page } = await openApp(t);
  const out = await page.evaluate(() =>
    migrate({
      schemaVersion: 1,
      habits: [{ id: 'h1', name: 'Read', log: [] }],
      journal: [{ id: 'j1', text: 'hi', mood: '🙂', createdAt: 1 }],
      goals: [{ id: 'g1', title: 'Run', progress: 10 }],
      tasks: [{ id: 't1', title: 'Old done task', done: true }, { id: 't2', title: 'Old open task', done: false }],
    })
  );
  assert.equal(out.schemaVersion, await page.evaluate(() => SCHEMA_VERSION));
  assert.deepEqual(
    out.tasks.map((x) => [x.status, x.priority, x.recurrence, x.goalId, x.projectId, 'done' in x]),
    [['done', 'medium', null, null, null, false], ['todo', 'medium', null, null, null, false]]
  );
  assert.deepEqual(out.habits[0].frequency, { type: 'daily', days: [] });
  assert.deepEqual(out.journal[0].tags, []);
  assert.equal(out.goals[0].projectId, null);
  assert.deepEqual(out.projects, []);
});

test('habit streaks: daily, scheduled days and weekly', async (t) => {
  const { page } = await openApp(t);
  const s = await page.evaluate(() => {
    const day = (n) => {
      const d = new Date();
      d.setDate(d.getDate() - n);
      return localDateKey(d);
    };
    const today = new Date().getDay();
    return {
      // done today and the 3 days before, then a gap
      daily: habitStreak({ log: [day(0), day(1), day(2), day(3), day(5)], frequency: { type: 'daily', days: [] } }),
      // not done yet today: yesterday's run still counts
      notYetToday: habitStreak({ log: [day(1), day(2)], frequency: { type: 'daily', days: [] } }),
      broken: habitStreak({ log: [day(2), day(3)], frequency: { type: 'daily', days: [] } }),
      // scheduled only on today's weekday: off days never break it
      scheduled: habitStreak({ log: [day(0), day(7), day(14)], frequency: { type: 'days', days: [today] } }),
      weekly: habitStreak({ log: [day(0), day(7), day(14)], frequency: { type: 'weekly', days: [] } }),
    };
  });
  assert.deepEqual(s, { daily: 4, notYetToday: 2, broken: 0, scheduled: 3, weekly: 3 });
});

test('goal progress comes from linked tasks, ignoring repeating ones', async (t) => {
  const { page } = await openApp(t);
  const p = await page.evaluate(() => {
    tasks = [
      { id: 'a', goalId: 'g1', status: 'done', recurrence: null },
      { id: 'b', goalId: 'g1', status: 'todo', recurrence: null },
      { id: 'c', goalId: 'g1', status: 'todo', recurrence: 'daily' },
    ];
    const linked = goalProgress({ id: 'g1', progress: 0 });
    const manual = goalProgress({ id: 'g2', progress: 40 });
    tasks = [];
    return { linked, manual };
  });
  assert.deepEqual(p.linked, { pct: 50, auto: true, total: 2, done: 1, repeating: 1 });
  assert.deepEqual(p.manual, { pct: 40, auto: false, total: 0, done: 0, repeating: 0 });
});

test('.ics import reads events, including folded lines', async (t) => {
  const { page } = await openApp(t);
  const events = await page.evaluate(() =>
    parseICS(
      [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:abc-123',
        'SUMMARY:Dentist appoint',
        ' ment',
        'DTSTART;VALUE=DATE:20261201',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:def-456',
        'SUMMARY:Call with Sam',
        'DTSTART:20261203T140000Z',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n')
    )
  );
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => [e.uid, e.title, e.dueDate]), [
    ['abc-123', 'Dentist appointment', '2026-12-01'],
    ['def-456', 'Call with Sam', '2026-12-03'],
  ]);
});

test('sync merging keeps items from both devices', async (t) => {
  const { page } = await openApp(t);
  const merged = await page.evaluate(() =>
    CloudSync._mergeData(
      { tasks: [{ id: 'a', title: 'A (edited here)' }, { id: 'local', title: 'Only here' }], money: { income: 100 } },
      { tasks: [{ id: 'a', title: 'A (old)' }, { id: 'remote', title: 'Only there' }], money: { currency: 'R' } },
      true,
      ['tasks', 'money']
    )
  );
  assert.deepEqual(merged.tasks.map((x) => x.title).sort(), ['A (edited here)', 'Only here', 'Only there']);
  assert.deepEqual(merged.money, { income: 100, currency: 'R' });
});

test('password-protected backups: only the right password opens them', async (t) => {
  const { page } = await openApp(t);
  const r = await page.evaluate(async () => {
    const original = JSON.stringify({ habits: [], journal: [{ text: 'very private' }], goals: [], tasks: [] });
    const fileText = await protectBackup(original, 'correct horse battery');
    const file = JSON.parse(fileText);
    let wrong = null;
    try {
      await unprotectBackup(file, 'wrong password');
    } catch (e) {
      wrong = e.message;
    }
    const tampered = { ...file, data: file.data.slice(0, -4) + (file.data.endsWith('AAAA') ? 'BBBB' : 'AAAA') };
    let tamperErr = null;
    try {
      await unprotectBackup(tampered, 'correct horse battery');
    } catch (e) {
      tamperErr = e.message;
    }
    const back = await unprotectBackup(file, 'correct horse battery');
    return {
      readable: fileText.includes('very private'),
      recognised: isProtectedBackup(file),
      wrong,
      tamperErr,
      roundTrip: JSON.stringify(back) === original,
    };
  });
  assert.equal(r.readable, false, 'the file must not contain the data in readable form');
  assert.equal(r.recognised, true);
  assert.match(r.wrong, /password is not right/);
  assert.ok(r.tamperErr, 'a changed file is rejected');
  assert.equal(r.roundTrip, true);
});

test('spending: logged against the 50/30/20 budget, month by month', async (t) => {
  const { page, problems } = await openApp(t);
  await page.click('.tab-btn[data-tab="money"]');
  await page.fill('#moneyIncome', '10000');
  await page.fill('#moneyCurrency', 'R');
  await page.click('#moneyForm button[type="submit"]');

  const add = async (amount, note, category, date) => {
    await page.fill('#expenseAmount', String(amount));
    await page.fill('#expenseNote', note);
    await page.selectOption('#expenseCategory', category);
    if (date) await page.fill('#expenseDate', date);
    await page.click('#expenseForm button[type="submit"]');
  };
  const today = await page.evaluate(() => todayKey());
  await add(3000, 'Rent', 'needs', today);
  await add(3500, 'Weekend away', 'wants', today); // over the 30% (R3,000) budget
  await add(1000, 'Emergency fund', 'savings', today);

  const rows = await page.locator('#moneyAllocation .money-row').allTextContents();
  const flat = rows.map((r) => r.replace(/\s+/g, ' ').trim());
  assert.match(flat[0], /Needs R3,000 of R5,000/);
  assert.match(flat[0], /R2,000 left/);
  assert.match(flat[1], /Wants R3,500 of R3,000/);
  assert.match(flat[1], /R500 over budget/);
  assert.match(flat[2], /R1,000 of R2,000/);
  assert.match(await page.textContent('#spendSummary'), /Spent R7,500 of R10,000 · R2,500 left/);
  assert.equal(await page.locator('#moneyAllocation .progress-fill.over').count(), 1, 'only Wants is over');
  assert.equal(await page.locator('#expenseList .item-card').count(), 3);

  // An entry in an earlier month goes to that month, not this one.
  const lastMonth = await page.evaluate(() => shiftMonth(monthKey(new Date()), -1));
  await add(200, 'Old groceries', 'needs', `${lastMonth}-15`);
  assert.equal(await page.textContent('#spendMonthLabel'), await page.evaluate((m) => monthLabel(m), lastMonth));
  assert.equal(await page.locator('#expenseList .item-card').count(), 1);
  await page.click('#spendNext');
  assert.equal(await page.locator('#expenseList .item-card').count(), 3);
  assert.equal(await page.isDisabled('#spendNext'), true, "can't page into the future");

  // Delete with undo.
  await page.locator('#expenseList [data-delete-expense]').first().click();
  assert.equal(await page.locator('#expenseList .item-card').count(), 2);
  await page.click('.toast-undo');
  assert.equal(await page.locator('#expenseList .item-card').count(), 3);

  // Saved, and part of backups and search.
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lifeTracker.expenses')).length);
  assert.equal(stored, 4);
  await page.keyboard.press('Control+k');
  await page.keyboard.type('weekend');
  assert.match(await page.locator('.search-hit').first().textContent(), /Weekend away/);
  await page.keyboard.press('Escape');

  assert.deepEqual(problems, []);
});

test('spending sums: by day, by place and month by month', async (t) => {
  const { page, problems } = await openApp(t);
  await page.evaluate(() => {
    const now = monthKey(new Date());
    const last = shiftMonth(now, -1);
    const e = (id, month, day, amount, note, category, time = null) => ({ id, amount, note, category, date: `${month}-${day}`, time, createdAt: 1 });
    localStorage.setItem('lifeTracker.money', JSON.stringify({ income: 10000, currency: 'R' }));
    localStorage.setItem('lifeTracker.expenses', JSON.stringify([
      e('a', now, '03', 860.5, 'POS PURCHASE CHECKERS HYPER, CAPE TOWN', 'needs', '17:42'),
      e('b', now, '03', 120, 'UBER EATS', 'wants', '19:05'),
      e('c', now, '05', 540, 'CHECKERS HYPER', 'needs'),
      e('d', last, '10', 3000, 'Rent', 'needs'),
      e('e', last, '12', 500, 'Savings', 'savings'),
    ]));
  });
  await page.reload();
  await page.waitForFunction(() => typeof parseQuickAdd === 'function' && document.querySelector('.tab-btn'));
  await page.click('.tab-btn[data-tab="money"]');

  // Grouped by day, with each day's total; times shown.
  const days = await page.locator('#expenseList .expense-day').allTextContents();
  assert.equal(days.length, 2);
  assert.match(days[1].replace(/\s+/g, ' '), /R980\.50 · 2 entries/);
  assert.match(await page.locator('#expenseList').textContent(), /19:05/);

  // Where it went: two different descriptions of the same shop become one place.
  const places = await page.locator('#spendPlaces .place-row').allTextContents();
  assert.match(places[0].replace(/\s+/g, ' '), /Checkers Hyper R1,400\.50 2 times · 92% of the month/);

  // Over time: one column per month, hover shows the sums, a click opens that month.
  assert.equal(await page.locator('.trend-hit').count(), 6);
  await page.locator('.trend-hit').nth(4).hover();
  assert.match((await page.textContent('#spendTrendTip')).replace(/\s+/g, ' '), /Needs ?R3,000.*Savings & debt ?R500.*Total ?R3,500.*R6,500 left of income/);
  await page.locator('.trend-hit').nth(4).click();
  assert.equal(await page.textContent('#spendMonthLabel'), await page.evaluate(() => monthLabel(shiftMonth(monthKey(new Date()), -1))));
  await page.click('.trend-range [data-months="12"]');
  assert.equal(await page.locator('.trend-hit').count(), 12);
  assert.equal(await page.locator('#spendTrendTable tbody tr').count(), 12, 'the same numbers as a table');

  // A time typed in by hand is kept.
  await page.click('#spendNext');
  await page.fill('#expenseAmount', '45');
  await page.fill('#expenseNote', 'Coffee');
  await page.fill('#expenseTime', '08:30');
  await page.click('#expenseForm button[type="submit"]');
  const coffee = await page.evaluate(() => JSON.parse(localStorage.getItem('lifeTracker.expenses')).find((x) => x.note === 'Coffee'));
  assert.equal(coffee.time, '08:30');

  assert.deepEqual(problems, []);
});

test('spending import: messy bank CSV and Excel, with fixes in the preview', async (t) => {
  const path = require('path');
  const fixtures = path.join(__dirname, '..', 'fixtures');
  const { page, problems } = await openApp(t);
  await page.click('.tab-btn[data-tab="money"]');

  await page.setInputFiles('#spendImportFile', path.join(fixtures, 'bank-statement.csv'));
  await page.waitForSelector('#spendImportDialog[open]');
  assert.match(await page.textContent('#spendImportFileName'), /9 rows · skipped 3 lines above the table/);
  assert.match(await page.textContent('#spendImportSummary'), /8 to add, \$6,960\.24\. Left out: 1 money in\./);
  assert.equal(await page.locator('#spendImportRows select.guessed').count(), 1, 'the one it could not sort is marked');

  // Fix the guess, leave one row out, and add.
  const rows = page.locator('#spendImportRows tr');
  await rows.nth(0).locator('select').selectOption('wants');
  await rows.nth(1).locator('input[type="checkbox"]').uncheck();
  assert.equal(await page.textContent('#spendImportGo'), 'Add 7 entries');
  await page.click('#spendImportGo');
  assert.equal(await page.isVisible('#spendImportDialog'), false);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('lifeTracker.expenses')));
  assert.equal(saved.length, 7);
  assert.equal(saved.find((e) => e.note === 'SOMETHING UNUSUAL').category, 'wants');
  assert.ok(!saved.some((e) => e.note === 'ENGEN GARAGE N1'), 'the unticked row stayed out');

  // The same file again: everything already there is left unticked.
  await page.setInputFiles('#spendImportFile', path.join(fixtures, 'bank-statement.csv'));
  await page.waitForSelector('#spendImportDialog[open]');
  assert.match(await page.textContent('#spendImportSummary'), /^1 to add/, 'only the row left out last time');
  assert.match(await page.textContent('#spendImportSummary'), /7 already logged/);

  // Point "Description" at another column: the preview follows.
  await page.click('#spendImportMap summary');
  await page.selectOption('#mapDescription', '2'); // the Balance column
  assert.match(await page.locator('#spendImportRows tr').first().textContent(), /6039\.76/);
  await page.click('#spendImportCancel');

  // Excel, read entirely in the browser under the Content Security Policy.
  await page.setInputFiles('#spendImportFile', path.join(fixtures, 'budget.xlsx'));
  await page.waitForSelector('#spendImportDialog[open]');
  assert.match(await page.textContent('#spendImportSummary'), /^4 to add/);
  await page.click('#spendImportGo');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('lifeTracker.expenses')).length), 11);

  // Undo takes the whole import back out.
  await page.click('.toast-undo');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('lifeTracker.expenses')).length), 7);

  assert.deepEqual(problems, []);
});

test('import data: preview, confirm, nothing twice, undo, export', async (t) => {
  const { page, problems } = await openApp(t);
  const sample = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'docs', 'sample-import.json'), 'utf8');
  page.on('dialog', (d) => d.accept());
  // Something of my own first, which no import may touch.
  await page.evaluate(() => {
    showTab('settings');
    habits.push({ id: 'mine', name: 'Read', log: ['2026-12-01'], area: null, createdAt: 1, frequency: { type: 'daily', days: [] } });
    save(STORAGE_KEYS.habits, habits);
  });
  const counts = () => page.evaluate(() => [goals.length, habits.length, tasks.length, journal.length]);

  await page.fill('#dataImportText', sample.replace('"mon","wed","fri"', '"mon","wed","Friday"'));
  await page.click('#dataImportCheckBtn');
  assert.match(await page.textContent('#dataImportErrors'), /Habit 3 “20 min job search” → schedule\.days\[2\]: "Friday" is not a day/);
  assert.deepEqual(await counts(), [0, 1, 0, 0]);

  await page.fill('#dataImportText', sample);
  await page.click('#dataImportCheckBtn');
  assert.match(await page.textContent('#dataImportSummary'), /Will add: 6 goals \(\+3 milestones\), 4 habits, 4 tasks\./);
  assert.deepEqual(await counts(), [0, 1, 0, 0], 'nothing is saved before confirming');
  await page.click('#dataImportConfirmBtn');
  assert.deepEqual(await counts(), [6, 5, 7, 0]);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lifeTracker.goals')).length);
  assert.equal(stored, 6);

  await page.fill('#dataImportText', sample);
  await page.click('#dataImportCheckBtn');
  assert.match(await page.textContent('#dataImportSummary'), /Nothing new to add — all 17 items are already in your data/);
  assert.equal(await page.isHidden('#dataImportConfirmBtn'), true);
  await page.click('#dataImportCancelBtn');

  assert.match(await page.textContent('#importHistoryList'), /Claude – December 2026 career plan/);
  await page.click('#undoImportBtn');
  assert.deepEqual(await counts(), [0, 1, 0, 0]);
  assert.deepEqual(await page.evaluate(() => habits[0]), { id: 'mine', name: 'Read', log: ['2026-12-01'], area: null, createdAt: 1, frequency: { type: 'daily', days: [] } });
  assert.equal(await page.isDisabled('#undoImportBtn'), true);

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#dataExportBtn')]);
  const exported = JSON.parse(require('fs').readFileSync(await download.path(), 'utf8'));
  assert.equal(exported.format, 'applesonly-import');
  assert.deepEqual(exported.habits.map((h) => h.id), ['mine']);
  assert.deepEqual(problems, []);
});

test('reminders: what is due now, and one tap from Today ticks it off', async (t) => {
  const { page, problems } = await openApp(t);
  const out = await page.evaluate(() => {
    const today = todayKey();
    const noon = new Date(`${today}T12:00:00`);
    const habit = (id, time, extra = {}) => ({ id, name: id, log: [], area: null, createdAt: 1, frequency: { type: 'daily', days: [] }, reminder: time ? { time } : undefined, ...extra });
    const task = (id, dueDate, time, status = 'todo') => makeTask({ id, title: id, dueDate, status, ...(time ? { reminder: { time } } : {}) });
    habits = [habit('h-morning', '11:00'), habit('h-evening', '13:00'), habit('h-none', null), habit('h-done', '09:00', { log: [today] })];
    tasks = [task('t-overdue', '2020-01-01'), task('t-today', today), task('t-later', today, '18:00'), task('t-timed', today, '08:30'), task('t-done', today, null, 'done'), task('t-future', '2999-01-01')];
    const due = dueReminders(noon).map((r) => [r.kind, r.id, r.time, r.overdue]);
    save(STORAGE_KEYS.habits, habits);
    save(STORAGE_KEYS.tasks, tasks);
    renderDashboard();
    return due;
  });
  assert.deepEqual(out, [
    ['task', 't-overdue', null, true],
    ['task', 't-timed', '08:30', false],
    ['habit', 'h-morning', '11:00', false],
    ['task', 't-today', null, false],
  ]);
  // Editing sets or clears a reminder time.
  const edited = await page.evaluate(() => {
    const h = { id: 'x' };
    const box = reminderInput(h);
    box.input.value = '07:45';
    box.apply(h);
    const set = h.reminder;
    box.input.value = '';
    box.apply(h);
    return [set, 'reminder' in h, durationAndReminderText({ minutes: 60, reminder: { time: '19:00' } })];
  });
  assert.deepEqual(edited, [{ time: '07:45' }, false, ' · 60 min · ⏰ 19:00']);
  // Today lists the habit; one tap ticks it off.
  await page.click('#todayContent [data-habit="h-morning"]');
  assert.deepEqual(await page.evaluate(() => habits.find((h) => h.id === 'h-morning').log), [await page.evaluate(() => todayKey())]);
  await page.click('#todayContent [data-task="t-today"]');
  assert.equal(await page.evaluate(() => tasks.find((x) => x.id === 't-today').status), 'done');
  assert.deepEqual(problems, []);
});

test('install: a button when the browser offers one, a how-to sheet on iPhone, nothing once installed', async (t) => {
  const { page, problems } = await openApp(t);
  assert.equal(await page.isHidden('#installBanner'), true, 'desktop Chrome with no prompt yet: nothing to show');
  await page.evaluate(() => {
    const e = new Event('beforeinstallprompt');
    e.prompt = () => (window.__prompted = true);
    e.userChoice = Promise.resolve({ outcome: 'accepted' });
    window.dispatchEvent(e);
  });
  assert.equal(await page.isVisible('#installBanner'), true);
  await page.click('#installBannerBtn');
  assert.equal(await page.evaluate(() => window.__prompted), true);
  await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
  assert.equal(await page.isHidden('#installBanner'), true);
  assert.equal(await page.isHidden('#installCard'), true);

  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  for (const installed of [false, true]) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: iphone });
    t.after(() => context.close());
    if (installed) await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { get: () => true }));
    const p = await context.newPage();
    await p.goto(srv.base + '/');
    await p.waitForFunction(() => typeof renderInstallUI === 'function');
    if (installed) {
      assert.equal(await p.isHidden('#installBanner'), true, 'no install prompts inside the installed app');
      assert.equal(await p.isHidden('#installCard'), true);
    } else {
      await p.click('#installBannerBtn');
      assert.equal(await p.evaluate(() => document.getElementById('iosInstallSheet').open), true);
      assert.match(await p.textContent('#iosInstallSheet'), /Tap Share[\s\S]*Add to Home Screen/);
      await p.click('#iosInstallClose');
      await p.click('#installDismissBtn');
      await p.reload();
      await p.waitForFunction(() => typeof renderInstallUI === 'function');
      assert.equal(await p.isHidden('#installBanner'), true, 'Not now is remembered');
    }
  }
  assert.deepEqual(problems, []);
});

test('phones (360, 390, 430px): bottom bar reaches every page, no sideways scroll, 44px targets, 16px fields', async (t) => {
  for (const width of [360, 390, 430]) {
    const context = await browser.newContext({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });
    t.after(() => context.close());
    const page = await context.newPage();
    const problems = [];
    page.on('pageerror', (e) => problems.push(e.message));
    await page.goto(srv.base + '/');
    await page.waitForFunction(() => typeof showTab === 'function' && document.querySelector('.bottom-tab'));
    await page.evaluate(() => {
      tasks.push(makeTask({ id: 'long', title: 'A really quite long task title that has to wrap on a small phone screen', dueDate: todayKey(), reminder: { time: '00:00' } }));
      habits.push({ id: 'h', name: 'Read', log: [], area: null, createdAt: 1, frequency: { type: 'daily', days: [] } });
      goals.push({ id: 'g', title: 'Goal', dueDate: null, progress: 0, projectId: null });
      journal.push({ id: 'j', text: 'Hi', mood: '🙂', createdAt: Date.now(), tags: ['x'] });
      save(STORAGE_KEYS.tasks, tasks);
      save(STORAGE_KEYS.habits, habits);
      save(STORAGE_KEYS.goals, goals);
      save(STORAGE_KEYS.journal, journal);
      renderHabits();
      renderJournal();
      renderTasksAndGoals();
      renderDashboard();
    });
    assert.equal(await page.isHidden('.sidebar'), true);
    const tabs = await page.$$eval('.tab-btn[data-tab]', (b) => b.map((x) => x.dataset.tab));
    for (const tab of tabs) {
      // Reach the page the way a person would: the bottom bar, or More.
      if (await page.isVisible(`.bottom-tab[data-tab="${tab}"]`)) await page.click(`.bottom-tab[data-tab="${tab}"]`);
      else {
        await page.click('#moreBtn');
        await page.click(`.more-item[data-tab="${tab}"]`);
      }
      assert.equal(await page.evaluate(() => document.body.dataset.tab), tab);
      const r = await page.evaluate(() => {
        const visible = (el) => {
          const b = el.getBoundingClientRect();
          return b.width > 0 && b.height > 0 && getComputedStyle(el).visibility !== 'hidden' && el.closest('dialog:not([open])') === null;
        };
        const label = (el) => `${el.tagName.toLowerCase()}#${el.id}.${el.className} "${(el.textContent || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 24)}"`;
        const small = [];
        const tiny = [];
        document.querySelectorAll('main button, main input, main select, main textarea, main label.file-btn, .panel-header button, .panel-header input, .bottom-nav button').forEach((el) => {
          if (!visible(el) || el.type === 'file' || el.type === 'range' || el.type === 'checkbox') return;
          const b = el.getBoundingClientRect();
          // Small round ticks get their 44px from an invisible ::after; measure that.
          const after = getComputedStyle(el, '::after');
          const grow = after.content !== 'none' && after.position === 'absolute' ? -parseFloat(after.top) * 2 || 0 : 0;
          if (b.height + grow < 43.5) small.push(`${label(el)} ${Math.round(b.width)}x${Math.round(b.height + grow)}`);
          if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) && parseFloat(getComputedStyle(el).fontSize) < 16) tiny.push(label(el));
        });
        return { sideways: document.documentElement.scrollWidth > innerWidth, small, tiny };
      });
      assert.equal(r.sideways, false, `${width}px ${tab}: page scrolls sideways`);
      assert.deepEqual(r.small, [], `${width}px ${tab}: tap targets under 44px`);
      assert.deepEqual(r.tiny, [], `${width}px ${tab}: fields under 16px (iOS zooms in)`);
    }
    // Today: one tap ticks a task off.
    await page.click('.bottom-tab[data-tab="today"]');
    await page.click('#todayContent [data-task="long"]');
    assert.equal(await page.evaluate(() => tasks.find((x) => x.id === 'long').status), 'done');
    assert.deepEqual(problems, []);
  }
});

test('click-through: add, search, every page, no CSP violations or errors', async (t) => {
  const { page, problems } = await openApp(t);

  await page.fill('#quickAddInput', 'renew passport tomorrow !high');
  await page.press('#quickAddInput', 'Enter');
  await page.click('.tab-btn[data-tab="tasks"]');
  await page.fill('#taskInput', 'Book dentist');
  await page.press('#taskInput', 'Enter');
  assert.equal(await page.locator('#taskList .item-card').count(), 2);

  await page.keyboard.press('Control+k');
  await page.keyboard.type('passport');
  assert.match(await page.locator('.search-hit').first().textContent(), /Renew passport/);
  await page.keyboard.press('Enter');
  assert.equal(await page.textContent('#pageTitle'), 'Tasks');

  for (const tab of await page.$$eval('.tab-btn', (els) => els.map((e) => e.dataset.tab))) {
    await page.click(`.tab-btn[data-tab="${tab}"]`);
  }
  await page.click('#exportBtn');
  assert.equal(await page.isVisible('#exportPanel'), true, 'export offers a password');
  assert.equal(await page.isHidden('#versionsCard'), true, 'no account versions without sign-in');

  assert.deepEqual(problems, []);
});

test('task dates read "Today", "Tomorrow", "Due 1 Dec" and never break mid-value', async (t) => {
  const { page, problems } = await openApp(t);
  const labels = await page.evaluate(() => [
    dueLabel('2026-12-07', '2026-12-07'),
    dueLabel('2026-12-08', '2026-12-07'),
    dueLabel('2027-01-01', '2026-12-31'),
    dueLabel('2026-12-01', '2026-12-07'),
    dueLabel('2027-01-03', '2026-12-07'),
    dueLabel('2026-03-01', '2026-02-28'),
  ]);
  assert.deepEqual(labels, ['Today', 'Tomorrow', 'Tomorrow', 'Due 1 Dec', 'Due 3 Jan 2027', 'Tomorrow']);

  await page.setViewportSize({ width: 360, height: 800 });
  await page.evaluate(() => {
    tasks = [makeTask({ id: 'late', title: 'A task with a fairly long title that wraps', dueDate: '2020-12-01', minutes: 45, reminder: { time: '08:00' } })];
    save(STORAGE_KEYS.tasks, tasks);
    renderDashboard();
    showTab('today');
  });
  const meta = page.locator('#today .item-meta').filter({ hasText: 'Overdue' }).first();
  assert.match(await meta.innerText(), /^Overdue · Due 1 Dec 2020 · 45 min · ⏰ 08:00/);
  // Every value sits on a single line.
  const split = await meta.locator('.nowrap').evaluateAll((els) => els.filter((e) => e.getClientRects().length > 1).map((e) => e.textContent));
  assert.deepEqual(split, []);
  // The quick-add hint fits its box at 360px.
  const fits = await page.$eval('#quickAddInput', (el) => {
    const c = document.createElement('canvas').getContext('2d');
    const s = getComputedStyle(el);
    c.font = `${s.fontSize} ${s.fontFamily}`;
    const room = el.getBoundingClientRect().width - ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((n, k) => n + parseFloat(s[k]), 0);
    return c.measureText(el.placeholder).width <= room;
  });
  assert.ok(fits, 'quick-add placeholder is cut off at 360px');
  assert.deepEqual(problems, []);
});

test('an imported journal tag cannot break out of an HTML attribute', async (t) => {
  const { page, problems } = await openApp(t);
  const dialogs = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  assert.equal(await page.evaluate(() => escapeHtml(`<a href="x" title='y'>&</a>`)),
    '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');

  const evil = `"onclick=alert(1)//`;
  const file = { format: 'applesonly-import', version: 1, source: `x" onmouseover="alert(2)`,
    journal: [{ date: '2026-12-01', text: `'><img src=x onerror=alert(3)>`, tags: [evil, `x' onfocus='alert(4)`] }] };
  await page.evaluate(() => showTab('settings'));
  await page.fill('#dataImportText', JSON.stringify(file));
  await page.click('#dataImportCheckBtn');
  await page.click('#dataImportConfirmBtn');
  await page.evaluate(() => showTab('journal'));

  const chips = page.locator('#journalList .tag-chip');
  assert.equal(await chips.count(), 2);
  // The tag is kept as data, whole, and is not turned into markup.
  assert.equal(await chips.first().getAttribute('data-filter'), evil);
  assert.equal(await chips.first().textContent(), `#${evil}`);
  const injected = await page.evaluate(() =>
    [...document.querySelectorAll('*')].flatMap((el) => [...el.attributes].filter((a) => /^on/i.test(a.name)).map((a) => `${el.tagName} ${a.name}`)));
  assert.deepEqual(injected, []);
  assert.equal(await page.locator('#journalList img').count(), 0);
  await chips.first().click();
  await page.locator('#journalList .tag-chip').nth(1).hover();
  assert.deepEqual(dialogs, []);
  assert.deepEqual(problems, []);
});
