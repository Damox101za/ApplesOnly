// Adds a plan written as JSON (often by an AI) to your data: goals, habits,
// tasks and journal entries in the "applesonly-import" format, documented in
// docs/import-format.md with a JSON Schema in docs/import.schema.json.
//
// Importing is additive only. Nothing you already have is changed or removed:
// every item carries a stable id chosen by the file's author, and an item whose
// id is already in your data is skipped, so importing the same file twice adds
// nothing the second time. Each added item is stamped with the import it came
// from (importBatch), which is how "Undo last import" removes exactly those.
//
// Pure functions only (no DOM, no storage), so the tests run them in Node.
// Used by app.js as window.DataImport, and by the tests through require().
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DataImport = api;
})(this, function () {
  'use strict';

  const FORMAT = 'applesonly-import';
  const VERSION = 1;
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']; // index = JS getDay()
  const DAY_ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const MOODS = ['😄', '🙂', '😐', '🙁', '😢']; // the journal's moods, best first
  const MOOD_WORDS = { great: 0, good: 1, okay: 2, ok: 2, meh: 2, low: 3, bad: 4 };
  const PRIORITIES = ['high', 'medium', 'low'];
  const REPEATS = ['daily', 'weekly', 'monthly'];
  // The Life Wheel's areas; a goal's free-text area that names one of these is
  // passed on to the habits linked to that goal.
  const WHEEL_AREAS = {
    health: 'health', 'well-being': 'health', wellbeing: 'health', 'well being': 'health', career: 'career', finances: 'finances', finance: 'finances', money: 'finances',
    relationships: 'relationships', 'family & friends': 'relationships', family: 'relationships',
    romance: 'romance', 'personal growth': 'growth', growth: 'growth', learning: 'growth',
    fun: 'fun', 'fun & recreation': 'fun', environment: 'environment',
  };

  const MAX_ERRORS = 50;
  const LIMITS = { list: 2000, id: 100, title: 300, text: 20000, description: 5000, area: 60, source: 200, tags: 8, tag: 24, milestones: 100 };

  const TOP_KEYS = ['$schema', 'format', 'version', 'source', 'exportedAt', 'goals', 'habits', 'tasks', 'journal'];
  const ITEM_KEYS = {
    goals: ['id', 'title', 'description', 'area', 'startDate', 'dueDate', 'milestones'],
    habits: ['id', 'title', 'schedule', 'reminder', 'goalId'],
    tasks: ['id', 'title', 'date', 'goalId', 'minutes', 'reminder', 'priority', 'repeat', 'done'],
    journal: ['id', 'date', 'mood', 'text', 'tags'],
  };
  const NOUN = { goals: 'Goal', habits: 'Habit', tasks: 'Task', journal: 'Journal entry' };

  // ---------- small helpers ----------
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const isString = (v) => typeof v === 'string';
  const show = (v) => {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s.length > 40 ? `${s.slice(0, 37)}…` : s;
  };

  function isRealDate(s) {
    if (!isString(s) || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  const isTime = (s) => isString(s) && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

  function localDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function wheelArea(area) {
    return isString(area) ? WHEEL_AREAS[area.trim().toLowerCase()] || null : null;
  }

  function moodEmoji(mood) {
    if (mood === undefined || mood === null) return '';
    if (MOODS.includes(mood)) return mood;
    if (Number.isInteger(mood) && mood >= 1 && mood <= 5) return MOODS[5 - mood]; // 5 = best
    if (isString(mood) && Object.prototype.hasOwnProperty.call(MOOD_WORDS, mood)) return MOODS[MOOD_WORDS[mood]];
    return null;
  }

  // ---------- validation ----------
  // Checks a parsed file against the format. Returns { ok, errors, data }: each
  // error says which item and which field, in words; data is the file with
  // strings trimmed and empty lists filled in, ready for plan().
  //
  // knownGoalIds: ids (or importIds) of goals already in your data, so a habit
  // or task may link to a goal that isn't in this file.
  function validate(input, { knownGoalIds = [] } = {}) {
    const errors = [];
    const fail = (where, field, message) => {
      if (errors.length < MAX_ERRORS) errors.push({ where, field, message });
    };

    if (!isObject(input)) {
      fail('File', '', 'The file must be one JSON object, starting with { and ending with }.');
      return { ok: false, errors, data: null };
    }
    if (input.format !== FORMAT) {
      fail('File', 'format', `Must be "${FORMAT}"${input.format === undefined ? ' (it is missing)' : `, not ${show(input.format)}`}. Is this an ApplesOnly import file?`);
    }
    if (input.version !== VERSION) {
      const newer = Number.isInteger(input.version) && input.version > VERSION;
      fail('File', 'version', newer
        ? `This file is format version ${input.version}, made for a newer version of the app. This app reads version ${VERSION}.`
        : `Must be ${VERSION}${input.version === undefined ? ' (it is missing)' : `, not ${show(input.version)}`}.`);
    }
    for (const key of Object.keys(input)) {
      if (!TOP_KEYS.includes(key)) fail('File', key, `Unknown field. Allowed: ${TOP_KEYS.filter((k) => k !== '$schema').join(', ')}.`);
    }
    if (input.source !== undefined && (!isString(input.source) || input.source.length > LIMITS.source)) {
      fail('File', 'source', `Must be text of at most ${LIMITS.source} characters.`);
    }
    if (input.exportedAt !== undefined && !isString(input.exportedAt)) fail('File', 'exportedAt', 'Must be text (a date and time).');

    const data = { source: isString(input.source) ? input.source.trim() : '', goals: [], habits: [], tasks: [], journal: [] };
    for (const list of ['goals', 'habits', 'tasks', 'journal']) {
      const value = input[list];
      if (value === undefined) continue;
      if (!Array.isArray(value)) {
        fail('File', list, 'Must be a list: [ ... ].');
        continue;
      }
      if (value.length > LIMITS.list) fail('File', list, `At most ${LIMITS.list} items in one file.`);
      data[list] = value.slice(0, LIMITS.list);
    }

    // Each check reports against a readable label: Habit 2 "Weekend deep work".
    const label = (list, item, i) => {
      const title = isObject(item) && isString(item.title) && item.title.trim() ? ` “${item.title.trim().slice(0, 40)}”` : '';
      return `${NOUN[list]} ${i + 1}${title}`;
    };

    const text = (where, obj, field, { required = false, max = LIMITS.title } = {}) => {
      const v = obj[field];
      if (v === undefined || v === null) {
        if (required) fail(where, field, 'Required, and missing.');
        return undefined;
      }
      if (!isString(v)) return fail(where, field, `Must be text, not ${show(v)}.`);
      const trimmed = v.trim();
      if (required && !trimmed) return fail(where, field, 'Must not be empty.');
      if (trimmed.length > max) return fail(where, field, `At most ${max} characters (it has ${trimmed.length}).`);
      return trimmed || undefined;
    };
    const date = (where, obj, field, { required = false } = {}) => {
      const v = obj[field];
      if (v === undefined || v === null) {
        if (required) fail(where, field, 'Required, and missing. Use YYYY-MM-DD, e.g. 2026-12-07.');
        return undefined;
      }
      if (!isRealDate(v)) return fail(where, field, `${show(v)} is not a date. Use YYYY-MM-DD, e.g. 2026-12-07.`);
      return v;
    };
    const minutes = (where, obj, field, shownAs = field) => {
      const v = obj[field];
      if (v === undefined || v === null) return undefined;
      if (!Number.isInteger(v) || v < 1 || v > 1440) return fail(where, shownAs, `Must be a whole number of minutes from 1 to 1440, not ${show(v)}.`);
      return v;
    };
    const reminder = (where, obj) => {
      const v = obj.reminder;
      if (v === undefined || v === null) return undefined;
      if (!isObject(v)) return fail(where, 'reminder', 'Must be an object like { "time": "19:00" }.');
      for (const k of Object.keys(v)) if (k !== 'time') fail(where, `reminder.${k}`, 'Unknown field. A reminder only has "time".');
      if (!isTime(v.time)) return fail(where, 'reminder.time', `${show(v.time)} is not a time. Use 24-hour HH:MM, e.g. 07:30 or 19:00.`);
      return { time: v.time };
    };
    const unknownKeys = (where, obj, list) => {
      for (const k of Object.keys(obj)) {
        if (!ITEM_KEYS[list].includes(k)) fail(where, k, `Unknown field. Allowed: ${ITEM_KEYS[list].join(', ')}.`);
      }
    };

    // Ids: required (journal: optional), text, unique within their list.
    const ids = { goals: new Set(), habits: new Set(), tasks: new Set(), journal: new Set() };
    const checkId = (list, where, item, required) => {
      if (item.id === undefined && !required) return undefined;
      const id = text(where, item, 'id', { required: true, max: LIMITS.id });
      if (id === undefined) return undefined;
      if (ids[list].has(id)) fail(where, 'id', `"${id}" is used twice in ${list}. Every id must be unique.`);
      ids[list].add(id);
      return id;
    };

    const out = { goals: [], habits: [], tasks: [], journal: [] };

    data.goals.forEach((g, i) => {
      const where = label('goals', g, i);
      if (!isObject(g)) return fail(where, '', 'Must be an object: { "id": ..., "title": ... }.');
      unknownKeys(where, g, 'goals');
      const goal = {
        id: checkId('goals', where, g, true),
        title: text(where, g, 'title', { required: true }),
        description: text(where, g, 'description', { max: LIMITS.description }),
        area: text(where, g, 'area', { max: LIMITS.area }),
        startDate: date(where, g, 'startDate'),
        dueDate: date(where, g, 'dueDate'),
        milestones: [],
      };
      if (goal.startDate && goal.dueDate && goal.dueDate < goal.startDate) {
        fail(where, 'dueDate', `${goal.dueDate} is before the start date ${goal.startDate}.`);
      }
      if (g.milestones !== undefined) {
        if (!Array.isArray(g.milestones)) fail(where, 'milestones', 'Must be a list: [ { "title": ... } ].');
        else {
          if (g.milestones.length > LIMITS.milestones) fail(where, 'milestones', `At most ${LIMITS.milestones} milestones per goal.`);
          const seen = new Set();
          g.milestones.slice(0, LIMITS.milestones).forEach((m, j) => {
            const mWhere = `${where}, milestone ${j + 1}`;
            if (!isObject(m)) return fail(mWhere, '', 'Must be an object: { "title": ... }.');
            for (const k of Object.keys(m)) if (k !== 'title' && k !== 'dueDate') fail(mWhere, k, 'Unknown field. A milestone has title and dueDate.');
            const title = text(mWhere, m, 'title', { required: true });
            if (title && seen.has(title.toLowerCase())) fail(mWhere, 'title', `"${title}" appears twice in this goal.`);
            if (title) seen.add(title.toLowerCase());
            goal.milestones.push({ title, dueDate: date(mWhere, m, 'dueDate') });
          });
        }
      }
      out.goals.push(goal);
    });

    const goalIds = new Set([...ids.goals, ...knownGoalIds.map(String)]);
    const goalRef = (where, item) => {
      const v = text(where, item, 'goalId', { max: LIMITS.id });
      if (v !== undefined && !goalIds.has(v)) {
        fail(where, 'goalId', `"${v}" doesn't match any goal in this file or already in your data. Use the id of a goal.`);
      }
      return v;
    };

    data.habits.forEach((h, i) => {
      const where = label('habits', h, i);
      if (!isObject(h)) return fail(where, '', 'Must be an object: { "id": ..., "title": ..., "schedule": ... }.');
      unknownKeys(where, h, 'habits');
      const habit = {
        id: checkId('habits', where, h, true),
        title: text(where, h, 'title', { required: true }),
        reminder: reminder(where, h),
        goalId: goalRef(where, h),
      };
      const s = h.schedule;
      if (!isObject(s)) fail(where, 'schedule', s === undefined ? 'Required, and missing. E.g. { "days": ["mon", "wed", "fri"] }.' : 'Must be an object like { "days": ["mon", "wed", "fri"] }.');
      else {
        for (const k of Object.keys(s)) {
          if (!['days', 'minutes', 'onceAWeek'].includes(k)) fail(where, `schedule.${k}`, 'Unknown field. A schedule has days, minutes and onceAWeek.');
        }
        if (!Array.isArray(s.days) || s.days.length === 0) {
          fail(where, 'schedule.days', 'Required: a list of at least one day, e.g. ["mon", "wed", "fri"].');
        } else {
          s.days.forEach((d, j) => {
            if (!DAYS.includes(d)) fail(where, `schedule.days[${j}]`, `${show(d)} is not a day. Use mon, tue, wed, thu, fri, sat or sun (lower case).`);
          });
          if (new Set(s.days).size !== s.days.length) fail(where, 'schedule.days', 'A day is listed twice.');
        }
        if (s.onceAWeek !== undefined && typeof s.onceAWeek !== 'boolean') fail(where, 'schedule.onceAWeek', 'Must be true or false.');
        habit.schedule = {
          days: Array.isArray(s.days) ? s.days.filter((d) => DAYS.includes(d)) : [],
          minutes: minutes(where, s, 'minutes', 'schedule.minutes'),
          onceAWeek: s.onceAWeek === true,
        };
      }
      out.habits.push(habit);
    });
    data.tasks.forEach((t, i) => {
      const where = label('tasks', t, i);
      if (!isObject(t)) return fail(where, '', 'Must be an object: { "id": ..., "title": ..., "date": ... }.');
      unknownKeys(where, t, 'tasks');
      const task = {
        id: checkId('tasks', where, t, true),
        title: text(where, t, 'title', { required: true }),
        date: date(where, t, 'date'),
        goalId: goalRef(where, t),
        minutes: minutes(where, t, 'minutes'),
        reminder: reminder(where, t),
        priority: undefined,
        repeat: undefined,
        done: t.done === true,
      };
      if (t.priority !== undefined) {
        if (PRIORITIES.includes(t.priority)) task.priority = t.priority;
        else fail(where, 'priority', `${show(t.priority)} is not a priority. Use high, medium or low.`);
      }
      if (t.repeat !== undefined && t.repeat !== null) {
        if (!REPEATS.includes(t.repeat)) fail(where, 'repeat', `${show(t.repeat)} is not a repeat. Use daily, weekly or monthly.`);
        else if (!task.date) fail(where, 'repeat', 'A repeating task needs a date to start from.');
        else task.repeat = t.repeat;
      }
      if (t.done !== undefined && typeof t.done !== 'boolean') fail(where, 'done', 'Must be true or false.');
      out.tasks.push(task);
    });

    data.journal.forEach((j, i) => {
      const where = label('journal', j, i);
      if (!isObject(j)) return fail(where, '', 'Must be an object: { "date": ..., "text": ... }.');
      unknownKeys(where, j, 'journal');
      const entry = {
        id: checkId('journal', where, j, false),
        date: date(where, j, 'date', { required: true }),
        text: text(where, j, 'text', { required: true, max: LIMITS.text }),
        mood: moodEmoji(j.mood),
        tags: [],
      };
      if (entry.mood === null) {
        fail(where, 'mood', `${show(j.mood)} is not a mood. Use 1 (worst) to 5 (best), a word (great, good, okay, low, bad) or one of ${MOODS.join(' ')}.`);
      }
      if (j.tags !== undefined) {
        if (!Array.isArray(j.tags) || !j.tags.every(isString)) fail(where, 'tags', 'Must be a list of words, e.g. ["work", "health"].');
        else if (j.tags.length > LIMITS.tags) fail(where, 'tags', `At most ${LIMITS.tags} tags.`);
        else entry.tags = [...new Set(j.tags.map((t) => t.replace(/^#+/, '').trim().toLowerCase().slice(0, LIMITS.tag)).filter(Boolean))];
      }
      out.journal.push(entry);
    });

    if (!errors.length && !out.goals.length && !out.habits.length && !out.tasks.length && !out.journal.length) {
      fail('File', '', 'There is nothing to import: goals, habits, tasks and journal are all empty or missing.');
    }

    return { ok: errors.length === 0, errors, data: errors.length ? null : { source: data.source, ...out } };
  }

  // Reads JSON text (pasted or from a file) and validates it.
  function parse(textIn, options) {
    const raw = String(textIn || '').replace(/^﻿/, '').trim();
    if (!raw) return { ok: false, errors: [{ where: 'File', field: '', message: 'Paste some JSON or choose a .json file first.' }], data: null };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      // Point at the line, since AI-written files often have a stray comma or a ``` fence.
      const at = /position (\d+)/.exec(err.message);
      let where = '';
      if (at) {
        const line = raw.slice(0, Number(at[1])).split('\n').length;
        where = ` (around line ${line})`;
      }
      const hint = raw.startsWith('```') ? ' Remove the ``` lines around the JSON.' : ' Check for a missing or extra comma, quote or bracket.';
      return { ok: false, errors: [{ where: 'File', field: '', message: `This isn't valid JSON${where}.${hint}` }], data: null };
    }
    return validate(parsed, options);
  }

  function formatError(e) {
    return `${e.where}${e.field ? ` → ${e.field}` : ''}: ${e.message}`;
  }

  // ---------- planning what to add ----------
  // Works out what an import would add to the current data, without changing
  // anything. current: { goals, habits, tasks, journal } as the app keeps them.
  // Returns { add: { goals, habits, tasks, journal } (in the app's own shapes,
  // stamped with batchId), skipped: [{ type, title }], counts }.
  function plan(data, current, { batchId, uid, now = Date.now() }) {
    const cur = {
      goals: Array.isArray(current.goals) ? current.goals : [],
      habits: Array.isArray(current.habits) ? current.habits : [],
      tasks: Array.isArray(current.tasks) ? current.tasks : [],
      journal: Array.isArray(current.journal) ? current.journal : [],
    };
    // An item already exists if its id matches an earlier import's id, or the
    // app's own id (files exported from the app use that).
    const index = (list) => {
      const map = new Map();
      list.forEach((item) => {
        if (!item || typeof item !== 'object') return;
        if (item.importId != null) map.set(String(item.importId), item);
        if (item.id != null && !map.has(String(item.id))) map.set(String(item.id), item);
      });
      return map;
    };
    const existing = { goals: index(cur.goals), habits: index(cur.habits), tasks: index(cur.tasks), journal: index(cur.journal) };
    const add = { goals: [], habits: [], tasks: [], journal: [] };
    const skipped = [];
    const stamp = { importBatch: batchId };
    let milestones = 0;

    // File goal id -> the app id it ends up with (new, or the one already there).
    const goalAppId = new Map();
    const goalArea = new Map();
    cur.goals.forEach((g) => {
      if (!g) return;
      if (g.importId != null) goalAppId.set(String(g.importId), g.id);
      if (g.id != null && !goalAppId.has(String(g.id))) goalAppId.set(String(g.id), g.id);
      goalArea.set(g.id, wheelArea(g.area));
    });

    data.goals.forEach((g) => {
      const found = existing.goals.get(g.id);
      let appId;
      if (found) {
        skipped.push({ type: 'goal', title: g.title });
        appId = found.id;
      } else {
        appId = uid();
        const goal = { id: appId, title: g.title, dueDate: g.dueDate || null, progress: 0, projectId: null, importId: g.id, ...stamp };
        if (g.startDate) goal.startDate = g.startDate;
        if (g.area) goal.area = g.area;
        if (g.description) goal.description = g.description;
        add.goals.push(goal);
        goalArea.set(appId, wheelArea(g.area));
      }
      goalAppId.set(g.id, appId);
      // Milestones become tasks linked to the goal, so its progress counts them.
      // One that the goal already has (same title) is skipped.
      const titles = new Set(
        cur.tasks.filter((t) => t && t.goalId === appId).map((t) => String(t.title).trim().toLowerCase())
      );
      g.milestones.forEach((m) => {
        if (titles.has(m.title.toLowerCase())) {
          skipped.push({ type: 'milestone', title: m.title });
          return;
        }
        titles.add(m.title.toLowerCase());
        add.tasks.push(makeTask({ id: uid(), title: m.title, dueDate: m.dueDate || null, goalId: appId, milestone: true, ...stamp }));
        milestones++;
      });
    });
    const linkGoal = (fileGoalId) => (fileGoalId ? goalAppId.get(fileGoalId) || null : null);

    data.habits.forEach((h, i) => {
      if (existing.habits.has(h.id)) return skipped.push({ type: 'habit', title: h.title });
      const goalId = linkGoal(h.goalId);
      const habit = {
        id: uid(),
        name: h.title,
        log: [],
        area: (goalId && goalArea.get(goalId)) || null,
        createdAt: now + i,
        frequency: frequencyFromDays(h.schedule.days, h.schedule.onceAWeek),
        importId: h.id,
        ...stamp,
      };
      if (h.schedule.minutes) habit.minutes = h.schedule.minutes;
      if (h.reminder) habit.reminder = { time: h.reminder.time };
      if (goalId) habit.goalId = goalId;
      add.habits.push(habit);
    });

    data.tasks.forEach((t) => {
      if (existing.tasks.has(t.id)) return skipped.push({ type: 'task', title: t.title });
      const task = makeTask({
        id: uid(),
        title: t.title,
        dueDate: t.date || null,
        status: t.done ? 'done' : 'todo',
        priority: t.priority || 'medium',
        recurrence: t.repeat || null,
        goalId: linkGoal(t.goalId),
        importId: t.id,
        ...stamp,
      });
      if (t.minutes) task.minutes = t.minutes;
      if (t.reminder) task.reminder = { time: t.reminder.time };
      add.tasks.push(task);
    });

    // Journal entries may have no id: then one with the same day and text counts as already there.
    const sameDayText = new Set(
      cur.journal
        .filter((j) => j && typeof j.createdAt === 'number')
        .map((j) => `${localDateKey(new Date(j.createdAt))}|${String(j.text || '').trim()}`)
    );
    data.journal.forEach((j, i) => {
      const key = `${j.date}|${j.text}`;
      if ((j.id && existing.journal.has(j.id)) || sameDayText.has(key)) {
        return skipped.push({ type: 'journal entry', title: `${j.date}: ${j.text.slice(0, 40)}` });
      }
      sameDayText.add(key);
      const [y, m, d] = j.date.split('-').map(Number);
      const entry = { id: uid(), text: j.text, mood: j.mood, createdAt: new Date(y, m - 1, d, 12, 0, 0, i % 1000).getTime(), tags: j.tags, ...stamp };
      if (j.id) entry.importId = j.id;
      add.journal.push(entry);
    });

    const counts = {
      goals: add.goals.length,
      milestones,
      habits: add.habits.length,
      tasks: add.tasks.length - milestones,
      journal: add.journal.length,
    };
    return { add, skipped, counts, total: add.goals.length + add.habits.length + add.tasks.length + add.journal.length };
  }

  function makeTask(fields) {
    return {
      id: '',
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

  // ["mon".."sun"] -> the app's habit schedule ({ type, days: [0-6] }).
  function frequencyFromDays(days, onceAWeek) {
    if (onceAWeek) return { type: 'weekly', days: [] };
    const nums = [...new Set(days.map((d) => DAYS.indexOf(d)).filter((n) => n >= 0))].sort((a, b) => a - b);
    if (nums.length === 7) return { type: 'daily', days: [] };
    return { type: 'days', days: nums };
  }

  function daysFromFrequency(f) {
    if (f && f.type === 'days' && Array.isArray(f.days) && f.days.length) {
      const set = new Set(f.days.map((n) => DAYS[n]).filter(Boolean));
      return DAY_ORDER.filter((d) => set.has(d));
    }
    return DAY_ORDER.slice();
  }

  // Human summary for the preview: "4 goals (3 milestones), 3 habits, 20 tasks".
  function describeCounts(c) {
    const n = (count, one, many) => `${count} ${count === 1 ? one : many}`;
    const parts = [];
    if (c.goals || c.milestones) parts.push(n(c.goals, 'goal', 'goals') + (c.milestones ? ` (+${n(c.milestones, 'milestone', 'milestones')})` : ''));
    if (c.habits) parts.push(n(c.habits, 'habit', 'habits'));
    if (c.tasks) parts.push(n(c.tasks, 'task', 'tasks'));
    if (c.journal) parts.push(n(c.journal, 'journal entry', 'journal entries'));
    return parts.join(', ') || 'nothing new';
  }

  // ---------- removing an import ----------
  // Takes out exactly the items stamped with batchId, and unlinks anything
  // left pointing at a goal that went with them. Returns the new lists and
  // how many were removed.
  function undo(current, batchId) {
    const keep = (list) => (Array.isArray(list) ? list.filter((x) => !(x && x.importBatch === batchId)) : []);
    const removedGoals = new Set(
      (current.goals || []).filter((g) => g && g.importBatch === batchId).map((g) => g.id)
    );
    const unlink = (item) => (item && removedGoals.has(item.goalId) ? { ...item, goalId: null } : item);
    const out = {
      goals: keep(current.goals),
      habits: keep(current.habits).map((h) => {
        if (!h || !removedGoals.has(h.goalId)) return h;
        const copy = { ...h };
        delete copy.goalId;
        return copy;
      }),
      tasks: keep(current.tasks).map(unlink),
      journal: keep(current.journal),
    };
    const removed = ['goals', 'habits', 'tasks', 'journal'].reduce(
      (sum, k) => sum + ((current[k] || []).length - out[k].length),
      0
    );
    return { ...out, removed };
  }

  // ---------- export ----------
  // Writes current data in the same format, so it can be backed up, edited (by
  // you or an AI) and imported again. Ids are the ones it was imported with, or
  // the app's own, so re-importing an export adds nothing twice.
  function toExport(current, { source = 'ApplesOnly export', now = new Date() } = {}) {
    const goals = (current.goals || []).filter(Boolean);
    const exportId = (item) => String(item.importId != null ? item.importId : item.id);
    const goalExportId = new Map(goals.map((g) => [g.id, exportId(g)]));
    const tasks = (current.tasks || []).filter(Boolean);
    const clean = (obj) => {
      Object.keys(obj).forEach((k) => obj[k] === undefined && delete obj[k]);
      return obj;
    };
    const asDate = (v) => (isRealDate(v) ? v : undefined);

    return {
      format: FORMAT,
      version: VERSION,
      source,
      exportedAt: now.toISOString(),
      goals: goals.map((g) => {
        const milestones = tasks
          .filter((t) => t.milestone && t.goalId === g.id)
          .map((t) => clean({ title: String(t.title), dueDate: asDate(t.dueDate) }));
        return clean({
          id: exportId(g),
          title: String(g.title || '').trim() || 'Untitled goal',
          description: isString(g.description) && g.description ? g.description : undefined,
          area: isString(g.area) && g.area ? g.area : undefined,
          startDate: asDate(g.startDate),
          dueDate: asDate(g.dueDate),
          milestones: milestones.length ? milestones : undefined,
        });
      }),
      habits: (current.habits || []).filter(Boolean).map((h) =>
        clean({
          id: exportId(h),
          title: String(h.name || '').trim() || 'Untitled habit',
          schedule: clean({
            days: daysFromFrequency(h.frequency),
            minutes: Number.isInteger(h.minutes) && h.minutes > 0 ? h.minutes : undefined,
            onceAWeek: h.frequency && h.frequency.type === 'weekly' ? true : undefined,
          }),
          reminder: h.reminder && isTime(h.reminder.time) ? { time: h.reminder.time } : undefined,
          goalId: h.goalId && goalExportId.has(h.goalId) ? goalExportId.get(h.goalId) : undefined,
        })
      ),
      tasks: tasks
        .filter((t) => !t.milestone)
        .map((t) =>
          clean({
            id: exportId(t),
            title: String(t.title || '').trim() || 'Untitled task',
            date: asDate(t.dueDate),
            goalId: t.goalId && goalExportId.has(t.goalId) ? goalExportId.get(t.goalId) : undefined,
            minutes: Number.isInteger(t.minutes) && t.minutes > 0 ? t.minutes : undefined,
            reminder: t.reminder && isTime(t.reminder.time) ? { time: t.reminder.time } : undefined,
            priority: PRIORITIES.includes(t.priority) && t.priority !== 'medium' ? t.priority : undefined,
            repeat: REPEATS.includes(t.recurrence) && asDate(t.dueDate) ? t.recurrence : undefined,
            done: t.status === 'done' ? true : undefined,
          })
        ),
      journal: (current.journal || [])
        .filter((j) => j && typeof j.createdAt === 'number' && String(j.text || '').trim())
        .map((j) =>
          clean({
            id: exportId(j),
            date: localDateKey(new Date(j.createdAt)),
            mood: MOODS.includes(j.mood) ? j.mood : undefined,
            text: String(j.text).trim(),
            tags: Array.isArray(j.tags) && j.tags.length ? j.tags.slice(0, LIMITS.tags) : undefined,
          })
        ),
    };
  }

  return {
    FORMAT,
    VERSION,
    DAYS,
    MOODS,
    validate,
    parse,
    plan,
    undo,
    toExport,
    formatError,
    describeCounts,
    frequencyFromDays,
    daysFromFrequency,
    moodEmoji,
    wheelArea,
  };
});
