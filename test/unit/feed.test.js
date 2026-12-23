'use strict';
// The wallpaper feed (feed.js): what it shows, what it must never show, and
// who can make, use and cancel a key.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { SIGN_IN_ENV, TEST_DATA_KEY, tempFile, sessionCookie, startServer } = require('../helpers');
const { buildFeed } = require('../../feed');
const gate = require('../../gate');

const alice = sessionCookie({ sub: 'alice', email: 'alice@example.com', name: 'Alice' });
const bob = sessionCookie({ sub: 'bob', email: 'bob@example.com', name: 'Bob' });
const today = new Date().toISOString().slice(0, 10);

test('feed: overdue and today, most urgent first, with done ones last', () => {
  const feed = buildFeed({
    tasks: [
      { title: 'Low today', dueDate: '2026-12-23', status: 'todo', priority: 'low' },
      { title: 'Done today', dueDate: '2026-12-23', status: 'done', priority: 'high' },
      { title: 'High today', dueDate: '2026-12-23', status: 'todo', priority: 'high' },
      { title: 'Overdue', dueDate: '2026-12-20', status: 'todo' },
      { title: 'Old and done', dueDate: '2026-12-20', status: 'done' },
      { title: 'Tomorrow', dueDate: '2026-12-24', status: 'todo' },
      { title: 'No date', dueDate: null, status: 'todo' },
    ],
  }, '2026-12-23');
  assert.deepEqual(feed.tasks.map((t) => t.title), ['Overdue', 'High today', 'Low today', 'Done today']);
  assert.deepEqual(feed.tasks[0], { title: 'Overdue', done: false, overdue: true });
});

test('feed: habits follow their schedule', () => {
  const on = (frequency, log, day) => buildFeed({ habits: [{ name: 'H', frequency, log }] }, day).habits;
  // 2026-12-23 is a Wednesday (3).
  assert.deepEqual(on(undefined, [], '2026-12-23'), [{ title: 'H', done: false }]);
  assert.deepEqual(on(undefined, ['2026-12-23'], '2026-12-23'), [{ title: 'H', done: true }]);
  assert.equal(on({ type: 'days', days: [3] }, [], '2026-12-23').length, 1);
  assert.equal(on({ type: 'days', days: [1, 5] }, [], '2026-12-23').length, 0);
  assert.equal(on({ type: 'weekly' }, ['2026-12-21'], '2026-12-23').length, 0, 'done on Monday covers the week');
  assert.equal(on({ type: 'weekly' }, ['2026-12-20'], '2026-12-23').length, 1, 'Sunday was last week');
});

test('feed: nothing but titles and ticks gets out, and odd data is survived', () => {
  const secret = 'SECRET';
  const feed = buildFeed({
    tasks: [{ id: secret, title: 'T', dueDate: '2026-12-23', status: 'todo', goalId: secret, notes: secret }, null, 'x', { dueDate: 5 }],
    habits: [{ id: secret, name: 'H', log: null, area: secret }, null],
    journal: [{ text: secret }], checkins: [{ score: secret }], expenses: [{ what: secret }],
    goals: [{ title: secret }], projects: [{ name: secret }], money: { income: secret }, wheelRatings: { a: secret },
  }, '2026-12-23');
  assert.doesNotMatch(JSON.stringify(feed), /SECRET/);
  assert.deepEqual(Object.keys(feed).sort(), ['habitCount', 'habits', 'taskCount', 'tasks', 'today']);
  assert.deepEqual(buildFeed({}, '2026-12-23').tasks, []);
});

test('gate: only the exact feed path skips the session check', () => {
  const saved = { ...process.env };
  Object.assign(process.env, SIGN_IN_ENV);
  try {
    assert.equal(gate.decide('/api/wallpaper', '').action, 'next');
    for (const p of ['/api/wallpaper-key', '/api/wallpaper/', '/api/wallpaper/x', '/api/data']) {
      assert.equal(gate.decide(p, '').action, 'deny', p);
    }
  } finally {
    for (const k of Object.keys(SIGN_IN_ENV)) if (saved[k] === undefined) delete process.env[k];
  }
});

test('feed api: make a key, read with it, cancel it', async (t) => {
  const file = tempFile('store.json');
  const srv = await startServer({ ...SIGN_IN_ENV, DATA_FILE: file, DATA_ENCRYPTION_KEY: TEST_DATA_KEY });
  t.after(srv.stop);
  const keyApi = async (method, cookie, headers = {}) => {
    const res = await fetch(`${srv.base}/api/wallpaper-key`, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
    return { status: res.status, json: await res.json() };
  };
  const read = (key, { query = `?today=${today}`, ...init } = {}) =>
    fetch(`${srv.base}/api/wallpaper${query}`, { headers: { Origin: 'null', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, ...init });

  await fetch(`${srv.base}/api/data`, {
    method: 'PUT',
    headers: { Cookie: alice, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseRev: 0, data: { tasks: [{ title: 'Pay rent', dueDate: today, status: 'todo' }], journal: [{ text: 'private' }] } }),
  });

  // Making one needs a session, from our own pages.
  assert.equal((await keyApi('POST', null)).status, 401);
  assert.equal((await keyApi('POST', alice, { Origin: 'https://evil.example' })).status, 403);
  assert.deepEqual((await keyApi('GET', alice)).json, { connected: false, createdAt: null });
  const { key } = (await keyApi('POST', alice)).json;
  assert.match(key, /^ao_/);
  assert.equal((await keyApi('GET', alice)).json.key, undefined, 'a key is only shown once');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(key.split('.')[1]), 'and only its hash is stored');

  const ok = await read(key);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('access-control-allow-origin'), '*');
  assert.equal(ok.headers.get('access-control-allow-credentials'), null);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const body = await ok.text();
  assert.match(body, /Pay rent/);
  assert.doesNotMatch(body, /private/);

  const preflight = await read(null, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Authorization');

  // Refused: no key, a cookie instead, a wrong secret, someone else's account, writing, other days.
  assert.equal((await read(null)).status, 401);
  assert.equal((await read(null, { headers: { Cookie: alice } })).status, 401);
  assert.equal((await read(`${key.slice(0, -4)}AAAA`)).status, 401);
  const bobsKey = (await keyApi('POST', bob)).json.key;
  assert.equal((await read(`${key.split('.')[0]}.${bobsKey.split('.')[1]}`)).status, 401);
  assert.equal((await read(key, { method: 'PUT' })).status, 405);
  for (const query of ['', '?today=2020-01-01', '?today=2026-02-31', '?today=x']) {
    assert.equal((await read(key, { query })).status, 400, query);
  }
  assert.equal((await fetch(`${srv.base}/api/data`, { headers: { Authorization: `Bearer ${key}` } })).status, 401, 'the key opens nothing else');

  const second = (await keyApi('POST', alice)).json.key;
  assert.equal((await read(key)).status, 401, 'a new key replaces the old one');
  assert.equal((await read(second)).status, 200);
  assert.equal((await keyApi('DELETE', alice)).status, 200);
  assert.equal((await read(second)).status, 401, 'cancelled at once');
  assert.equal((await read(bobsKey)).status, 200, "another account's key is untouched");
});

test('feed api: off when there is no sign-in', async (t) => {
  const srv = await startServer();
  t.after(srv.stop);
  assert.equal((await fetch(`${srv.base}/api/wallpaper?today=${today}`)).status, 503);
  assert.equal((await fetch(`${srv.base}/api/wallpaper-key`, { method: 'POST' })).status, 503);
});
