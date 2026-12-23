'use strict';
// The wallpaper feed: a read-only peek at today, for a desktop wallpaper that
// can't sign in.
//
//   GET    /api/wallpaper?today=YYYY-MM-DD   today's and overdue tasks, and today's habits
//                                            (Authorization: Bearer <key>)
//   GET    /api/wallpaper-key                is a key set up? (signed in)
//   POST   /api/wallpaper-key                make a key, replacing any earlier one (signed in)
//   DELETE /api/wallpaper-key                cancel it (signed in)
//
// The key sits in a wallpaper app's settings, so assume it can leak. That is
// why buildFeed() copies out named fields only: nothing from the journal,
// money, goals, projects or check-ins may ever be added here, and nothing can
// be changed with a key. Only a hash of the key is stored, so the database
// can't give it away, and the key itself is shown once.

const crypto = require('crypto');
const store = require('./store');
const vault = require('./vault');
const auth = require('./auth');
const { sendJson, sameOrigin, clientIp } = require('./httpkit');

const FEED_PATH = '/api/wallpaper';
const KEY_PATH = '/api/wallpaper-key';

const MAX_ITEMS = 30;
const MAX_TITLE_CHARS = 120;
const DAY_MS = 24 * 60 * 60 * 1000;

const WINDOW_MS = 10 * 60 * 1000;
const FEED_LIMIT = 120; // per address; a wallpaper asks every 5 minutes
const KEY_LIMIT = 30; // per account
const hits = new Map();

function underLimit(bucket, limit) {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [k, times] of hits) if (now - times[times.length - 1] >= WINDOW_MS) hits.delete(k);
  }
  const recent = (hits.get(bucket) || []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= limit) return false;
  recent.push(now);
  hits.set(bucket, recent);
  return true;
}

// ---------- keys ----------
// "ao_<account id>.<32 random bytes>". The account id only says whose hash to
// compare with; the random part is the secret.
const hashOf = (key) => crypto.createHash('sha256').update(key).digest('hex');

function makeKey(userId) {
  return `ao_${Buffer.from(userId).toString('base64url')}.${crypto.randomBytes(32).toString('base64url')}`;
}

function keyOwner(key) {
  const m = /^ao_([A-Za-z0-9_-]{1,700})\.[A-Za-z0-9_-]{43}$/.exec(key);
  return m ? Buffer.from(m[1], 'base64url').toString('utf8') : null;
}

// The account a key belongs to, or null if it is wrong or was cancelled.
async function checkKey(key) {
  const owner = keyOwner(key);
  if (!owner) return null;
  const saved = await store.loadFeedKey(owner);
  if (!saved || typeof saved.hash !== 'string') return null;
  const a = Buffer.from(saved.hash);
  const b = Buffer.from(hashOf(key));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? owner : null;
}

// ---------- what counts as today (same rules as renderToday in public/app.js) ----------
const utcDay = (key) => new Date(`${key}T00:00:00Z`);
const keyOfUtc = (date) => date.toISOString().slice(0, 10);

function isDayKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = utcDay(value);
  return !Number.isNaN(d.getTime()) && keyOfUtc(d) === value;
}

function weekStart(key) {
  const d = utcDay(key);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday-based weeks
  return keyOfUtc(d);
}

function habitDue(habit, log, today) {
  if (log.includes(today)) return true;
  const f = habit.frequency;
  if (f && f.type === 'weekly') return !log.some((k) => weekStart(k) === weekStart(today));
  if (f && f.type === 'days' && Array.isArray(f.days) && f.days.length) return f.days.includes(utcDay(today).getUTCDay());
  return true;
}

const listOf = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
const text = (v) => String(v ?? '').slice(0, MAX_TITLE_CHARS);
const RANK = { high: 0, medium: 1, low: 2 };
const rank = (t) => RANK[t.priority] ?? 1;

function buildFeed(data, today) {
  const tasks = listOf(data.tasks)
    .filter((t) => isDayKey(t.dueDate) && (t.dueDate === today || (t.dueDate < today && t.status !== 'done')))
    .sort((a, b) => (a.status === 'done') - (b.status === 'done') || (b.dueDate < today) - (a.dueDate < today) || rank(a) - rank(b) || a.dueDate.localeCompare(b.dueDate))
    .map((t) => ({ title: text(t.title), done: t.status === 'done', overdue: t.dueDate < today }));
  const habits = listOf(data.habits)
    .map((h) => ({ h, log: Array.isArray(h.log) ? h.log.filter(isDayKey) : [] }))
    .filter(({ h, log }) => habitDue(h, log, today))
    .map(({ h, log }) => ({ title: text(h.name), done: log.includes(today) }));
  return {
    today,
    taskCount: tasks.length,
    habitCount: habits.length,
    tasks: tasks.slice(0, MAX_ITEMS),
    habits: habits.slice(0, MAX_ITEMS),
  };
}

// ---------- routes ----------
function fail(res, err) {
  console.error('Wallpaper feed failed:', err.message);
  return sendJson(res, err.status || 502, { error: err.status ? err.message : 'Storage had a problem. Please try again.' });
}

const isReady = () => auth.isEnabled() && store.isConfigured();

async function handleFeed(req, res) {
  // A wallpaper is a page from another origin. Any origin may ask, because the
  // answer depends only on the key: cookies are never read here.
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'Authorization',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return sendJson(res, 405, { error: 'Use GET.' });
  }
  if (!isReady()) return sendJson(res, 503, { error: 'Cloud storage is not set up.' });
  if (!underLimit(`ip:${clientIp(req)}`, FEED_LIMIT)) return sendJson(res, 429, { error: 'Too many requests.' });

  try {
    const bearer = /^Bearer (\S{1,800})$/.exec(req.headers.authorization || '');
    const owner = bearer && (await checkKey(bearer[1]));
    if (!owner) return sendJson(res, 401, { error: 'That key is not valid.' });

    // The caller says what day it is, since only it knows its time zone. No
    // time zone is more than a day from UTC, so a key can't browse other days.
    const today = new URL(req.url, 'http://localhost').searchParams.get('today');
    if (!isDayKey(today) || Math.abs(utcDay(today) - utcDay(keyOfUtc(new Date()))) > DAY_MS) {
      return sendJson(res, 400, { error: "today must be today's date, as YYYY-MM-DD." });
    }

    const rec = await store.load(owner);
    return sendJson(res, 200, buildFeed(JSON.parse(vault.open(owner, rec.data) || '{}'), today));
  } catch (err) {
    return fail(res, err);
  }
}

async function handleKey(req, res) {
  res.setHeader('Vary', 'Cookie');
  if (!isReady()) return sendJson(res, 503, { error: 'Cloud storage is not set up.' });
  const session = auth.getSession(req);
  if (!session || !session.sub) return sendJson(res, 401, { error: 'Sign in required.' });
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST, DELETE');
    return sendJson(res, 405, { error: 'Use GET, POST or DELETE.' });
  }

  try {
    if (req.method === 'GET') {
      const saved = await store.loadFeedKey(session.sub);
      return sendJson(res, 200, { connected: Boolean(saved), createdAt: saved ? saved.createdAt : null });
    }
    if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
    if (req.method === 'DELETE') {
      await store.deleteFeedKey(session.sub); // never rate limited: cancelling must always work
      return sendJson(res, 200, { connected: false, createdAt: null });
    }
    if (!underLimit(`key:${session.sub}`, KEY_LIMIT)) return sendJson(res, 429, { error: 'Too many new keys. Try again in a few minutes.' });
    const key = makeKey(session.sub);
    const createdAt = Date.now();
    await store.saveFeedKey(session.sub, { hash: hashOf(key), createdAt });
    return sendJson(res, 200, { connected: true, createdAt, key });
  } catch (err) {
    return fail(res, err);
  }
}

module.exports = { FEED_PATH, KEY_PATH, handleFeed, handleKey, buildFeed };
