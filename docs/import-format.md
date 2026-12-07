# Import format (`applesonly-import`, version 1)

A plain JSON file that **adds** goals, habits, tasks and journal entries to
ApplesOnly. It is meant to be easy for you or an AI to write: ask an AI for a
plan "in the ApplesOnly import format" (Settings → Import data → **Copy AI
template** puts the instructions and an example on your clipboard), then paste
the answer into **Settings → Import data**.

- **Additive only.** Importing never changes or deletes anything you already
  have, and never touches your settings.
- **Safe to repeat.** Every item has an `id` chosen by the author. An item whose
  `id` is already in your data is skipped, so importing the same file twice adds
  nothing the second time, and an updated plan only adds what is new.
- **Preview first.** You see what will be added and what is skipped before
  anything is saved, and **Undo last import** takes out exactly what one import
  added.
- **Checked.** Mistakes are listed by item and field (for example
  `Habit 2 “Weekend deep work” → schedule.days[1]: "Sunday" is not a day`), and
  nothing is imported until the file is correct.

The machine-readable definition is [`import.schema.json`](import.schema.json)
(JSON Schema 2020-12). A complete example is
[`sample-import.json`](sample-import.json).

## The file

```json
{
  "format": "applesonly-import",
  "version": 1,
  "source": "Claude – December plan",
  "goals":   [ ... ],
  "habits":  [ ... ],
  "tasks":   [ ... ],
  "journal": [ ... ]
}
```

| Field | Required | |
|---|---|---|
| `format` | yes | Always `"applesonly-import"`. |
| `version` | yes | Always `1`. |
| `source` | no | Free text, up to 200 characters: who or what wrote it. Shown in your import history. |
| `goals`, `habits`, `tasks`, `journal` | no | Lists. Leave out any you don't need, but at least one must have something in it. |
| `exportedAt` | no | Written by **Export data**; ignored on import. |

Anything else is an error, so a typo like `"duedate"` is caught instead of
silently ignored. Optional fields may be left out or set to `null`.

### Common values

- **`id`** — text you choose, up to 100 characters, unique within its list, e.g.
  `"dec-w1-github"`. Keep it the same when you edit and re-import a plan.
- **Dates** — `YYYY-MM-DD`, e.g. `"2026-12-07"`. Days that don't exist
  (`2026-02-30`) are rejected.
- **Times** — 24-hour `HH:MM` in your local time, e.g. `"07:30"`, `"19:00"`.
- **Days** — `"mon" "tue" "wed" "thu" "fri" "sat" "sun"`, lower case.

## Goals

```json
{ "id": "dec-w1-github", "title": "Week 1: GitHub cleaned up + dev CV",
  "description": "Optional longer notes", "area": "Career",
  "startDate": "2026-12-07", "dueDate": "2026-12-13",
  "milestones": [{ "title": "Developer CV done", "dueDate": "2026-12-12" }] }
```

| Field | Required | Becomes in the app |
|---|---|---|
| `id` | yes | Kept as the goal's `importId`. |
| `title` | yes | The goal's title. |
| `description` | no | Kept with the goal (`description`). |
| `area` | no | Kept with the goal (`area`, shown next to it). If it names a Life Wheel area (Health — `Well-being` counts as this —, Career, Finances, Family & Friends, Romance, Personal Growth — `Learning` counts as this —, Fun, Environment), habits linked to the goal count towards that area. |
| `startDate` | no | Kept with the goal (`startDate`). |
| `dueDate` | no | The goal's due date. Must not be before `startDate`. |
| `milestones` | no | Each becomes a **task linked to the goal** (with its `dueDate`, if any). The app works out a goal's progress from its linked tasks, so ticking off milestones moves the goal forward. A milestone the goal already has (same title) is skipped. |

## Habits

```json
{ "id": "h-learn", "title": "60 min learning / building",
  "schedule": { "days": ["mon","tue","wed","thu","fri"], "minutes": 60 },
  "reminder": { "time": "19:00" }, "goalId": "dec-goal-job" }
```

| Field | Required | Becomes in the app |
|---|---|---|
| `id` | yes | Kept as the habit's `importId`. |
| `title` | yes | The habit's name. |
| `schedule.days` | yes | The days it is due. All seven = every day. |
| `schedule.minutes` | no | How long, 1–1440. Shown with the habit. |
| `schedule.onceAWeek` | no | `true` = once a week on any day (then `days` is ignored). |
| `reminder.time` | no | When to remind you on the days it is due (see *Reminders* in the README). |
| `goalId` | no | The `id` of a goal in this file or already in your data. |

Habits start with no check-ins; streaks start from your first tick.

## Tasks

```json
{ "id": "t-readmes", "title": "Write READMEs + pin repos",
  "date": "2026-12-12", "goalId": "dec-w1-github", "minutes": 45 }
```

| Field | Required | Becomes in the app |
|---|---|---|
| `id` | yes | Kept as the task's `importId`. |
| `title` | yes | The task's title. |
| `date` | for planned tasks | The due date. Leave it out only for a task with no date. |
| `goalId` | no | Links the task to a goal (counts towards its progress). |
| `minutes` | no | How long, 1–1440. |
| `reminder.time` | no | When to remind you on the due date. |
| `priority` | no | `"high"`, `"medium"` (default) or `"low"`. |
| `repeat` | no | `"daily"`, `"weekly"` or `"monthly"` (needs a `date`). |
| `done` | no | `true` to add it already ticked off (exports use this). |

## Journal entries

```json
{ "date": "2026-12-07", "mood": 4, "text": "Cleaned up two repos.", "tags": ["career"] }
```

| Field | Required | |
|---|---|---|
| `date` | yes | The day of the entry. |
| `text` | yes | The entry. |
| `mood` | no | `1` (worst) to `5` (best), a word (`great`, `good`, `okay`/`ok`/`meh`, `low`, `bad`) or one of the app's moods 😄 🙂 😐 🙁 😢. |
| `tags` | no | Up to 8 words. |
| `id` | no | Without one, an entry with the same day and text as one you already have is skipped. |

## How importing works

1. **Settings → Import data**: paste the JSON or choose a `.json` file, then
   **Check**.
2. The file is checked. Problems are listed by item and field; fix them and
   check again.
3. The preview says what will be added and what is skipped because it is
   already there, e.g. *Will add: 6 goals (+3 milestones), 4 habits, 4 tasks.
   Skipped (already exist): 2.* Nothing is saved until you press **Add to my
   data**.
4. Each import is recorded (date, source, what it added). **Undo last import**
   removes exactly the items that import added — including any you've since
   ticked off or edited — and leaves everything else alone. Tasks of your own
   that you linked to a removed goal stay, unlinked.

What counts as "already there": an item whose `id` matches the `id` it was
imported with before, or the app's own id for that item (which is what
**Export data** writes for things you created in the app).

## Export

**Settings → Import data → Export data** downloads everything in this same
format: goals (with milestone tasks back under their goal), habits, tasks and
journal entries. Items you imported keep their original ids, so you can edit an
export (or hand it to an AI to edit) and import it again: only new items are
added.

The export is a plan, not a full backup: habit check-in history, projects,
spending, Life Wheel ratings and settings are not in it. Use **Settings → Your
data → Export backup** for a complete copy.
