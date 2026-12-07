'use strict';
// Adding data from an import file (public/data-import.js), the documented
// format (docs/import.schema.json) and the sample plan (docs/sample-import.json).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Ajv2020 = require('ajv/dist/2020');

const D = require('../../public/data-import.js');

const ROOT = path.join(__dirname, '..', '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const SAMPLE = readJson('docs/sample-import.json');
const SCHEMA = readJson('docs/import.schema.json');
const schemaCheck = new Ajv2020({ allErrors: true, strict: false }).compile(SCHEMA);

const empty = () => ({ goals: [], habits: [], tasks: [], journal: [] });
function ids() {
  let n = 0;
  return () => `app-${++n}`;
}
// Runs a whole import the way the app does: validate, plan, add.
function importInto(current, file, batchId) {
  const knownGoalIds = current.goals.flatMap((g) => [g.id, g.importId].filter(Boolean));
  const v = D.validate(file, { knownGoalIds });
  assert.ok(v.ok, v.errors.map(D.formatError).join('\n'));
  const p = D.plan(v.data, current, { batchId, uid: ids(), now: 1000 });
  const next = {};
  for (const k of ['goals', 'habits', 'tasks', 'journal']) next[k] = current[k].concat(p.add[k]);
  return { next, plan: p };
}
const errorsOf = (file, options) => D.validate(file, options).errors.map(D.formatError);

test('the sample plan is valid and maps onto the app’s own shapes', () => {
  assert.ok(schemaCheck(SAMPLE), JSON.stringify(schemaCheck.errors));
  const { next, plan } = importInto(empty(), SAMPLE, 'b1');
  assert.deepEqual(plan.counts, { goals: 6, milestones: 3, habits: 4, tasks: 4, journal: 0 });
  assert.equal(D.describeCounts(plan.counts), '6 goals (+3 milestones), 4 habits, 4 tasks');

  const goal = next.goals.find((g) => g.importId === 'dec-w1-github');
  assert.deepEqual(
    { title: goal.title, dueDate: goal.dueDate, progress: goal.progress, projectId: goal.projectId, area: goal.area, startDate: goal.startDate },
    { title: 'Week 1: GitHub cleaned up + dev CV', dueDate: '2026-12-13', progress: 0, projectId: null, area: 'Career', startDate: '2026-12-07' }
  );
  // Milestones are tasks linked to the goal (so goal progress counts them).
  const milestones = next.tasks.filter((t) => t.milestone);
  assert.deepEqual(milestones.map((t) => [t.title, t.goalId, t.status]), [
    ['Pick and clean 3–4 best repos', goal.id, 'todo'],
    ['Write READMEs and pin repos', goal.id, 'todo'],
    ['Developer CV done', goal.id, 'todo'],
  ]);

  const learn = next.habits.find((h) => h.importId === 'h-learn');
  const job = next.goals.find((g) => g.importId === 'dec-goal-job');
  assert.deepEqual(
    { name: learn.name, log: learn.log, frequency: learn.frequency, minutes: learn.minutes, reminder: learn.reminder, goalId: learn.goalId, area: learn.area },
    { name: '60 min learning / building', log: [], frequency: { type: 'days', days: [1, 2, 3, 4, 5] }, minutes: 60, reminder: { time: '19:00' }, goalId: job.id, area: 'career' }
  );
  assert.deepEqual(next.habits.find((h) => h.importId === 'h-weekend').frequency, { type: 'days', days: [0, 6] });
  assert.deepEqual(next.habits.find((h) => h.importId === 'h-journal').frequency, { type: 'daily', days: [] });
  // "Well-being" counts as the Life Wheel's Health area.
  assert.equal(next.habits.find((h) => h.importId === 'h-journal').area, 'health');

  const task = next.tasks.find((t) => t.importId === 't-repos-list');
  assert.deepEqual(
    { title: task.title, dueDate: task.dueDate, status: task.status, priority: task.priority, recurrence: task.recurrence, goalId: task.goalId, projectId: task.projectId, googleEventId: task.googleEventId },
    { title: 'List my GitHub repos and send to Claude', dueDate: '2026-12-07', status: 'todo', priority: 'medium', recurrence: null, goalId: goal.id, projectId: null, googleEventId: null }
  );
  // Every added item is stamped with its import, and has its own app id.
  for (const k of ['goals', 'habits', 'tasks']) {
    assert.ok(next[k].every((x) => x.importBatch === 'b1' && /^app-/.test(x.id)), k);
  }
});

test('well-being counts as the Life Wheel’s Health area', () => {
  for (const area of ['Well-being', 'wellbeing', ' WELLBEING ', 'Well being', 'Health']) assert.equal(D.wheelArea(area), 'health', area);
  assert.equal(D.wheelArea('Learning'), 'growth');
  assert.equal(D.wheelArea('Hobbies'), null);
  const file = { format: 'applesonly-import', version: 1,
    goals: [{ id: 'g', title: 'Sleep better', area: 'Wellbeing' }],
    habits: [{ id: 'h', title: 'Lights out by 23:00', schedule: { days: ['mon'] }, goalId: 'g' }] };
  const { next } = importInto(empty(), file, 'b');
  assert.equal(next.habits[0].area, 'health');
});

test('the app serves the same sample the docs describe', () => {
  assert.equal(fs.readFileSync(path.join(ROOT, 'public/sample-import.json'), 'utf8'), fs.readFileSync(path.join(ROOT, 'docs/sample-import.json'), 'utf8'));
});

test('importing the same file again adds nothing', () => {
  const first = importInto(empty(), SAMPLE, 'b1');
  const again = importInto(first.next, SAMPLE, 'b2');
  assert.equal(again.plan.total, 0);
  assert.deepEqual(again.plan.counts, { goals: 0, milestones: 0, habits: 0, tasks: 0, journal: 0 });
  assert.equal(again.plan.skipped.length, 6 + 3 + 4 + 4);
});

test('an updated plan adds only what is new, linked to goals already there', () => {
  const first = importInto(empty(), SAMPLE, 'b1');
  const updated = {
    format: 'applesonly-import',
    version: 1,
    goals: [{ id: 'dec-w1-github', title: 'Week 1 (renamed)', milestones: [{ title: 'Developer CV done' }, { title: 'Ask a friend to review the CV' }] }],
    tasks: [
      { id: 't-repos-list', title: 'List my GitHub repos and send to Claude', date: '2026-12-07' },
      { id: 't-new', title: 'Book a mock interview', date: '2026-12-20', goalId: 'dec-goal-job' },
    ],
  };
  const { next, plan } = importInto(first.next, updated, 'b2');
  assert.deepEqual(plan.counts, { goals: 0, milestones: 1, habits: 0, tasks: 1, journal: 0 });
  // The existing goal kept its title: imports never change what you have.
  assert.equal(next.goals.find((g) => g.importId === 'dec-w1-github').title, 'Week 1: GitHub cleaned up + dev CV');
  const jobId = next.goals.find((g) => g.importId === 'dec-goal-job').id;
  assert.equal(next.tasks.find((t) => t.importId === 't-new').goalId, jobId);
});

test('undo removes only what that import added', () => {
  const mine = {
    goals: [{ id: 'g-own', title: 'My own goal', dueDate: null, progress: 20, projectId: null }],
    habits: [{ id: 'h-own', name: 'Read', log: ['2026-12-01'], area: null, createdAt: 1, frequency: { type: 'daily', days: [] } }],
    tasks: [{ id: 't-own', title: 'Mine', dueDate: null, status: 'todo', priority: 'medium', recurrence: null, goalId: null, projectId: null }],
    journal: [{ id: 'j-own', text: 'hello', mood: '🙂', createdAt: 5, tags: [] }],
  };
  const before = JSON.parse(JSON.stringify(mine));
  const { next } = importInto(mine, SAMPLE, 'b1');
  // A task I add myself later, linked to an imported goal.
  const jobId = next.goals.find((g) => g.importId === 'dec-goal-job').id;
  next.tasks.push({ id: 't-later', title: 'Mine, later', dueDate: null, status: 'todo', priority: 'medium', recurrence: null, goalId: jobId, projectId: null });

  const out = D.undo(next, 'b1');
  assert.equal(out.removed, 6 + 4 + 3 + 4);
  assert.deepEqual(out.goals, before.goals);
  assert.deepEqual(out.habits, before.habits);
  assert.deepEqual(out.journal, before.journal);
  // My later task stays, unlinked from the goal that went away.
  assert.deepEqual(out.tasks.map((t) => [t.id, t.goalId]), [['t-own', null], ['t-later', null]]);
  // Undoing another import touches nothing.
  assert.equal(D.undo(next, 'other').removed, 0);
});

test('export writes the same format, and importing it back adds nothing', () => {
  const first = importInto(empty(), SAMPLE, 'b1');
  const data = first.next;
  data.tasks.push({ id: 'own-1', title: 'Water plants', dueDate: '2026-12-08', status: 'done', priority: 'low', recurrence: 'weekly', goalId: null, projectId: null });
  data.habits.push({ id: 'own-h', name: 'Stretch', log: [], area: null, createdAt: 1, frequency: { type: 'weekly', days: [] } });
  data.journal.push({ id: 'own-j', text: 'A good day', mood: '😄', createdAt: new Date(2026, 11, 7, 21, 0).getTime(), tags: ['calm'] });

  const out = D.toExport(data, { now: new Date('2026-12-07T10:00:00Z') });
  assert.ok(schemaCheck(out), JSON.stringify(schemaCheck.errors));
  assert.ok(D.validate(out).ok);
  // Imported items keep the author's ids; milestones go back under their goal.
  const w1 = out.goals.find((g) => g.id === 'dec-w1-github');
  assert.deepEqual(w1.milestones.map((m) => m.title), SAMPLE.goals[1].milestones.map((m) => m.title));
  assert.deepEqual(out.habits.find((h) => h.id === 'h-learn'), SAMPLE.habits[0]);
  assert.deepEqual(out.tasks.find((t) => t.id === 'own-1'), { id: 'own-1', title: 'Water plants', date: '2026-12-08', priority: 'low', repeat: 'weekly', done: true });
  assert.deepEqual(out.habits.find((h) => h.id === 'own-h').schedule, { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], onceAWeek: true });
  assert.deepEqual(out.journal, [{ id: 'own-j', date: '2026-12-07', mood: '😄', text: 'A good day', tags: ['calm'] }]);

  const back = importInto(data, out, 'b2');
  assert.equal(back.plan.total, 0);
  // ...and into an empty account it brings everything over.
  const fresh = importInto(empty(), out, 'b3');
  assert.equal(fresh.plan.total, data.goals.length + data.habits.length + data.tasks.length + data.journal.length);
});

test('journal entries: moods in words or numbers, and no duplicates without ids', () => {
  const file = {
    format: 'applesonly-import',
    version: 1,
    journal: [
      { date: '2026-12-06', mood: 4, text: 'Two lines.' },
      { date: '2026-12-07', mood: 'low', text: 'Tired.', tags: ['#Work'] },
      { id: 'j-x', date: '2026-12-07', text: 'No mood given.' },
    ],
  };
  assert.ok(schemaCheck(file));
  const { next } = importInto(empty(), file, 'b1');
  assert.deepEqual(next.journal.map((j) => [j.mood, j.text, j.tags]), [['🙂', 'Two lines.', []], ['🙁', 'Tired.', ['work']], ['', 'No mood given.', []]]);
  assert.equal(new Date(next.journal[0].createdAt).getDate(), 6);
  assert.equal(importInto(next, file, 'b2').plan.total, 0);
});

test('mistakes are reported by item and field, in words', () => {
  const bad = {
    format: 'applesonly-import',
    version: 1,
    goals: [{ id: 'g1', title: 'Goal', startDate: '2026-12-10', dueDate: '2026-12-01' }, { id: 'g1', title: 'Again' }],
    habits: [
      { id: 'h1', title: 'Weekend deep work', schedule: { days: ['sat', 'Sunday'], minutes: 90.5 }, reminder: { time: '7pm' } },
      { id: 'h2', title: 'No schedule' },
    ],
    tasks: [
      { id: 't1', title: 'Bad date', date: '2026-02-30', goalId: 'nope' },
      { id: 't2', title: '', duedate: '2026-12-01' },
    ],
    journal: [{ date: '07/12/2026', text: 'x', mood: 9 }],
  };
  assert.equal(schemaCheck(bad), false);
  assert.deepEqual(errorsOf(bad), [
    'Goal 1 “Goal” → dueDate: 2026-12-01 is before the start date 2026-12-10.',
    'Goal 2 “Again” → id: "g1" is used twice in goals. Every id must be unique.',
    'Habit 1 “Weekend deep work” → reminder.time: "7pm" is not a time. Use 24-hour HH:MM, e.g. 07:30 or 19:00.',
    'Habit 1 “Weekend deep work” → schedule.days[1]: "Sunday" is not a day. Use mon, tue, wed, thu, fri, sat or sun (lower case).',
    'Habit 1 “Weekend deep work” → schedule.minutes: Must be a whole number of minutes from 1 to 1440, not 90.5.',
    'Habit 2 “No schedule” → schedule: Required, and missing. E.g. { "days": ["mon", "wed", "fri"] }.',
    'Task 1 “Bad date” → date: "2026-02-30" is not a date. Use YYYY-MM-DD, e.g. 2026-12-07.',
    'Task 1 “Bad date” → goalId: "nope" doesn\'t match any goal in this file or already in your data. Use the id of a goal.',
    'Task 2 → duedate: Unknown field. Allowed: id, title, date, goalId, minutes, reminder, priority, repeat, done.',
    'Task 2 → title: Must not be empty.',
    'Journal entry 1 → date: "07/12/2026" is not a date. Use YYYY-MM-DD, e.g. 2026-12-07.',
    'Journal entry 1 → mood: 9 is not a mood. Use 1 (worst) to 5 (best), a word (great, good, okay, low, bad) or one of 😄 🙂 😐 🙁 😢.',
  ]);
});

test('file-level problems: not JSON, wrong format, newer version, nothing in it', () => {
  const one = (text) => D.parse(text).errors.map(D.formatError);
  assert.match(one('{ "format": "applesonly-import", }')[0], /isn't valid JSON \(around line 1\)/);
  assert.match(one('```json\n{}\n```')[0], /Remove the ``` lines/);
  assert.deepEqual(one('[]'), ['File: The file must be one JSON object, starting with { and ending with }.']);
  assert.deepEqual(one('{"format":"applesonly-import","version":2,"tasks":[]}'), [
    'File → version: This file is format version 2, made for a newer version of the app. This app reads version 1.',
  ]);
  assert.deepEqual(one('{"format":"other","version":1,"habits":{}}'), [
    'File → format: Must be "applesonly-import", not "other". Is this an ApplesOnly import file?',
    'File → habits: Must be a list: [ ... ].',
  ]);
  assert.deepEqual(one('{"format":"applesonly-import","version":1}'), [
    'File: There is nothing to import: goals, habits, tasks and journal are all empty or missing.',
  ]);
  // A goal already in your data may be linked from a file that doesn't contain it.
  const linked = { format: 'applesonly-import', version: 1, tasks: [{ id: 't', title: 'x', goalId: 'dec-goal-job' }] };
  assert.equal(D.validate(linked).ok, false);
  assert.equal(D.validate(linked, { knownGoalIds: ['dec-goal-job'] }).ok, true);
});

test('the documented schema and the app agree on what is valid', () => {
  const base = { format: 'applesonly-import', version: 1 };
  const cases = [
    { ...base, tasks: [{ id: 'a', title: 'x' }] },
    { ...base, tasks: [{ id: 'a', title: 'x', date: null, minutes: null, reminder: null, repeat: null }] },
    { ...base, tasks: [{ id: 'a', title: 'x', priority: 'urgent' }] },
    { ...base, tasks: [{ id: 'a', title: 'x', done: 'yes' }] },
    { ...base, tasks: [{ id: 'a', title: 'x', minutes: 0 }] },
    { ...base, tasks: [{ title: 'no id' }] },
    { ...base, habits: [{ id: 'h', title: 'x', schedule: { days: [] } }] },
    { ...base, habits: [{ id: 'h', title: 'x', schedule: { days: ['mon', 'mon'] } }] },
    { ...base, habits: [{ id: 'h', title: 'x', schedule: { days: ['mon'], onceAWeek: true } }] },
    { ...base, habits: [{ id: 'h', title: 'x', schedule: { days: ['mon'], every: 2 } }] },
    { ...base, habits: [{ id: 'h', title: 'x', schedule: { days: ['mon'] }, reminder: { time: '24:00' } }] },
    { ...base, habits: [{ id: 'h', title: 'x', schedule: { days: ['mon'] }, reminder: { time: '09:00', repeat: true } }] },
    { ...base, goals: [{ id: 'g', title: 'x', milestones: [{ title: 'm', note: 'n' }] }] },
    { ...base, goals: [{ id: 'g', title: 'x', area: null, description: null, dueDate: null }] },
    { ...base, journal: [{ date: '2026-12-01', text: 'x', mood: 'good' }] },
    { ...base, journal: [{ date: '2026-12-01', text: 'x', mood: 'Good' }] },
    { ...base, journal: [{ date: '2026-12-01', text: 'x', mood: 0 }] },
    { ...base, journal: [{ date: '2026-12-01' }] },
    { ...base, version: '1', tasks: [{ id: 'a', title: 'x' }] },
    { ...base, extra: true, tasks: [{ id: 'a', title: 'x' }] },
    { ...base, source: 'Claude', exportedAt: '2026-12-07T10:00:00Z', $schema: './import.schema.json', tasks: [{ id: 'a', title: 'x' }] },
  ];
  for (const c of cases) {
    assert.equal(D.validate(c).ok, schemaCheck(c), `disagree on ${JSON.stringify(c)}: ${D.validate(c).errors.map(D.formatError)}`);
  }
});
