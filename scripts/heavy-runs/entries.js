'use strict';

/*
 * The entries beside docs/test-results.csv and docs/response-times.csv, so that two branches never conflict there. The
 * decision is ADR-3245 of DFXswiss/agent, and this file follows scripts/list_entries.py of that repository:
 * https://github.com/DFXswiss/agent/blob/develop/docs/platform/adr/3245-two-branches-never-conflict-in-a-result-list.md
 *
 * A list is a CSV file with one row per name and a folder of the same name without `.csv`. Whoever renews rows adds one
 * file to that folder and changes no other: `<time of the entry>-<mark>.csv`, one line per row, without a header; the
 * mark is random. Its columns are the mark, the time of the run, the other values, `ignored_until` and the name. The
 * list as it stands is the CSV file with every entry on top (`merge`):
 *
 * - The run of a row is the newest one, whatever the order of the merges. Of two with the same time the worse one
 *   stays: a failure, or the longer duration. One more than five minutes ahead of its own entry counts as none.
 * - `ignored_until` is what the newest run that decides it says: a good run takes it back, a line with a time sets it,
 *   `0` takes it back by hand, and a bad run without one says nothing. Of one run the later entry decides.
 * - `new` gives a row that never ran. `gone` takes a row away for good; only an entry with `new` after it brings the
 *   row back. The line with `gone` has the time of the row in the CSV file, which stays gone then too.
 *
 * The last columns of a list may be its `own`: they say what a row has to keep to (the maximum response time of an
 * endpoint and its reason), not what a run gave. Only the CSV file holds them, an entry never names them, and `write`
 * never changes them (scripts/heavy-runs/fold.js does).
 *
 * `write` also removes files no row needs any more, at most ten per call. git takes a removed file and an added one for
 * a renamed file when half of it is the same in pieces of 64 bytes, and two such renames conflict. So the mark comes
 * first, and a file with a line of 128 bytes or more is never removed.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { maximumOf } = require('../response-times/maximum');

const [NEVER, NEW, GONE, TAKEN_BACK] = ['0', 'new', 'gone', '0'];
const CLOCKS_MS = 5 * 60_000;
const PIECES = 128;
const TIDIED = 10;
const READS = 100;
const NAME = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-[0-9a-f]{8}\.csv$/;
const MARK = /^[0-9a-f]{8}$/;

const milliseconds = (value) => (value !== '' && Number.isFinite(Number(value)) ? Number(value) : Infinity);

// `time` is the place of the time among the values, the columns after the name. `never` are those of a row that never
// ran, `bad` says how bad a run is, and `good` whether it takes the `ignored_until` of its row back, by its values and the
// `own` cells of its row. `own` is the number of these columns.
const TESTS = {
  header: 'test,last_run,duration_seconds,cpu_cores,result,ignored_until',
  time: 0,
  never: [NEVER, '0', '0', '', ''],
  bad: (values) => Number(values[3] === 'fail'),
  good: (values) => values[3] === 'pass',
};
const TIMES = {
  header: 'endpoint,duration_ms,measured_at,ignored_until,max_ms,max_reason',
  own: 2,
  time: 1,
  never: ['0', NEVER, ''],
  bad: (values) => milliseconds(values[0]),
  good: (values, [max] = []) => milliseconds(values[0]) <= maximumOf(max),
};

// The columns an entry holds too, all but the `own` ones.
const widthOf = (form) => form.header.split(',').length - (form.own ?? 0);
const untilOf = (values) => values.at(-1);
const isSame = (a, b) => a?.join(',') === b?.join(',');
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The time in milliseconds, or -Infinity for a row that never ran and for a day that does not exist.
function moment(text) {
  const date = new Date(text);
  const isTime = !Number.isNaN(date.getTime()) && /Z$/.test(text) && date.toISOString().startsWith(text.slice(0, 19));
  return isTime ? date.getTime() : -Infinity;
}

function enteredAt(file) {
  const parts = NAME.exec(file);
  const time = parts ? moment(`${parts.slice(1, 4).join('-')}T${parts.slice(4).join(':')}Z`) : -Infinity;
  if (time === -Infinity) throw new Error(`${file} is not named as an entry of a list`);
  return time;
}

// The name and the values of one line of an entry, or undefined for a line of another form.
function rowOf(form, line) {
  const [mark, at, ...rest] = line.split(',');
  if (!MARK.test(mark) || rest.length !== widthOf(form) - 1) return undefined;
  const name = rest.pop();
  return { name, values: [...rest.slice(0, form.time), at, ...rest.slice(form.time)] };
}

const lineOf = (form, mark, name, values) =>
  [mark, values[form.time], ...values.slice(0, form.time), ...values.slice(form.time + 1), name].join(',');

function read(form, file, text) {
  const rows = new Map();
  for (const line of text.split('\n').filter(Boolean)) {
    const row = rowOf(form, line);
    if (!row || rows.has(row.name)) throw new Error(`${file} is no entry of ${form.header.split(',')[0]} rows`);
    rows.set(row.name, row.values);
  }
  return rows;
}

const maxBy = (items, order) => items.reduce((best, item) => (best && order(best, item) >= 0 ? best : item), undefined);

// Whether the row `held` of the CSV file is a later run than the entry that took the row away.
function stays(form, held, gone) {
  const at = moment(held[form.time]);
  return at > enteredAt(gone.file) && at !== moment(gone.values[form.time]);
}

// The row of one name from the CSV file (`held`) and its entries in the order of their files, undefined when it is gone,
// and the files that decide it. `cells` are the `own` ones of the row.
function decide(form, held, entries, cells) {
  const gone = entries.findLast(({ values }) => untilOf(values) === GONE);
  const live = gone ? entries.filter(({ file }) => file > gone.file) : entries;
  const anew = live.findLast(({ values }) => untilOf(values) === NEW);
  if (gone && !anew) return { row: undefined, used: [gone.file] };
  const own = held && (!gone || stays(form, held, gone)) ? held : undefined;
  const used = gone ? [gone.file, anew.file] : [];

  const timed = [
    ...(own ? [{ at: moment(own[form.time]), file: '', values: own }] : []),
    ...live
      .map(({ file, values }) => ({ at: moment(values[form.time]), file, values }))
      .filter(({ at, file }) => at <= enteredAt(file) + CLOCKS_MS),
  ];
  // The CSV file goes before an entry it holds already, which then decides nothing.
  const byRun = (a, b) =>
    compare(a.at, b.at) ||
    compare(form.bad(a.values), form.bad(b.values)) ||
    Number(!a.file) - Number(!b.file) ||
    compare(a.file, b.file);
  const run =
    maxBy(
      timed.filter(({ at }) => at !== -Infinity),
      byRun,
    ) ?? (own ? { file: '', values: own } : { file: live.at(-1).file, values: form.never });
  used.push(run.file);

  const says = timed.filter(
    ({ at, values }) => !['', NEW].includes(untilOf(values)) || (at !== -Infinity && form.good(values, cells)),
  );
  const last = maxBy(says, (a, b) => compare(a.at, b.at) || compare(a.file, b.file));
  const saidBy = ({ values }) => (untilOf(values) === TAKEN_BACK ? '' : untilOf(values));
  const until = last ? saidBy(last) : '';
  // One that takes nothing back decides nothing, and neither does one that repeats the CSV file, unless another entry
  // of the same run says something else and would decide without it.
  const ofRun = says.filter(({ at }) => at === last?.at);
  const isHeld = ofRun.some(({ file }) => !file) && ofRun.every((entry) => saidBy(entry) === until);
  const isSet = says.some(({ values }) => !['', TAKEN_BACK].includes(untilOf(values)));
  if (isSet && (untilOf(last.values) === TAKEN_BACK || !isHeld)) used.push(last.file);
  return { row: [...run.values.slice(0, -1), until], used: used.filter(Boolean) };
}

// The rows of the CSV file (`base`) with the texts of the entries by their file name, and the files that still decide
// something of a row. `own` holds the cells `ownIn` gives.
function merge(form, base, files, own) {
  const entries = new Map();
  for (const file of [...files.keys()].sort()) {
    enteredAt(file);
    for (const [name, values] of read(form, file, files.get(file))) {
      entries.set(name, [...(entries.get(name) ?? []), { file, values }]);
    }
  }
  const rows = new Map(base);
  const used = new Set();
  for (const [name, found] of entries) {
    const { row, used: needed } = decide(form, base.get(name), found, own.get(name));
    for (const file of needed) used.add(file);
    if (row) rows.set(name, row);
    else rows.delete(name);
  }
  return { rows, used, named: new Set(entries.keys()) };
}

// The cells of the readable lines of a CSV text. One with another number of columns and a name that stands twice are left
// out.
function cellsIn(form, text) {
  const width = widthOf(form);
  const lines = text
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((line) => line.split(','));
  const count = new Map();
  for (const [name] of lines) count.set(name, (count.get(name) ?? 0) + 1);
  return lines.filter(
    (cells) => [width + (form.own ?? 0), width, width - 1].includes(cells.length) && count.get(cells[0]) === 1,
  );
}

// The rows of a CSV text without the `own` cells.
function rowsIn(form, text) {
  const width = widthOf(form);
  return new Map(
    cellsIn(form, text).map(([name, ...values]) => [
      name,
      values.length === width - 2 ? [...values, ''] : values.slice(0, width - 1),
    ]),
  );
}

// The `own` cells of the rows of a CSV text that have them.
function ownIn(form, text) {
  const width = widthOf(form);
  return new Map(
    cellsIn(form, text)
      .filter((cells) => cells.length > width)
      .map((cells) => [cells[0], cells.slice(width)]),
  );
}

// The CSV text of a list with its entries, for a reader that judges its form itself: every line stays as it is, and at
// its place, unless an entry names its row. A new row comes last.
function mergedText(form, text, files) {
  if (!files.size) return text;
  const own = ownIn(form, text);
  const { rows, named } = merge(form, rowsIn(form, text), files, own);
  const [header, ...lines] = text.split('\n');
  const end = lines.pop() ?? '';
  const put = new Set();
  const lineFor = (line) => {
    const [name] = line.split(',');
    if (!line || !named.has(name)) return [line];
    if (put.has(name) || !rows.has(name)) return [];
    put.add(name);
    return [[name, ...rows.get(name), ...(own.get(name) ?? [])].join(',')];
  };
  const kept = lines.flatMap(lineFor);
  const added = [...named].filter((name) => rows.has(name) && !put.has(name)).sort();
  return [header, ...kept, ...added.map((name) => [name, ...rows.get(name)].join(',')), end].join('\n');
}

// The lines that turn the rows `old` into `rows`, none for a row that stays.
function changes(form, old, rows, own) {
  const found = new Map();
  for (const name of new Set([...old.keys(), ...rows.keys()])) {
    const [before, after] = [old.get(name), rows.get(name)];
    if (isSame(before, after)) continue;
    const isRun = after && moment(after[form.time]) !== -Infinity;
    if (!after) found.set(name, [...form.never.slice(0, -1), GONE]);
    else if (!before && !isRun && !untilOf(after)) found.set(name, [...form.never.slice(0, -1), NEW]);
    else {
      const isRenewed = !before || !isSame(before.slice(0, -1), after.slice(0, -1));
      const left = !before || (isRenewed && isRun && form.good(after, own.get(name))) ? '' : untilOf(before);
      found.set(name, [...after.slice(0, -1), untilOf(after) || (left ? TAKEN_BACK : '')]);
    }
  }
  return found;
}

const folderOf = (file) => file.replace(/\.csv$/, '');

// Whether the changed file is the list `file` or an entry of it.
const isPartOf = (file) => (changed) => changed === file || changed.startsWith(`${folderOf(file)}/`);

// The text of the list `file`, a missing one as a file without a row, and those of its entries by their names. A reader
// holds no lock, so it reads again when a call added or removed an entry meanwhile. A file in place of the folder holds
// no entries.
function held(form, file) {
  const folder = folderOf(file);
  const listed = () =>
    fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()
      ? fs
          .readdirSync(folder)
          .filter((name) => name.endsWith('.csv'))
          .sort()
      : [];
  for (let left = READS; left > 0; left -= 1) {
    try {
      const names = listed();
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : `${form.header}\n`;
      const files = new Map(names.map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]));
      if (names.join() === listed().join()) return { text, files };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`${folder} changed during each of ${READS} readings, or a file in it cannot be read`);
}

// The text of the list `file` with its entries.
function readList(form, file) {
  const { text, files } = held(form, file);
  return mergedText(form, text, files);
}

// The names of all lines of a CSV text, also of those nobody can read.
const namesIn = (text) =>
  new Set(
    text
      .split('\n')
      .slice(1)
      .filter(Boolean)
      .map((line) => line.split(',')[0]),
  );

// The names whose row the CSV file `file` holds twice or not readable, unless an entry took it away. An entry of such a
// name replaces these lines whatever they say, also a newer red run, so a verdict refuses the list.
function brokenIn(form, file) {
  const { text, files } = held(form, file);
  const readable = rowsIn(form, text);
  const kept = namesIn(mergedText(form, text, files));
  return [...namesIn(text)].filter((name) => !readable.has(name) && kept.has(name));
}

function isEntry(form, file, text) {
  try {
    enteredAt(file);
    return Boolean(read(form, file, text));
  } catch {
    return false;
  }
}

// The entries of an earlier commit. One nobody can read as a whole gives the rows it holds, each as an entry behind all
// others, but takes no row away: what a later commit repairs or names anew was there before.
function pastOf(form, files) {
  const past = new Map([...files].filter(([file, text]) => isEntry(form, file, text)));
  const broken = [...files].filter(([file]) => !past.has(file)).flatMap(([, text]) => text.split('\n'));
  const isHeld = (row) => row && untilOf(row.values) !== GONE;
  broken
    .filter((line) => isHeld(rowOf(form, line)))
    .forEach((line, index) => past.set(`99991231T235959Z-${index.toString(16).padStart(8, '0')}.csv`, line));
  return past;
}

// The lines of all entries at a commit, each with the name of its file.
function linesAt(git, commit, folder) {
  // Without what the settings of a person may add to a line.
  const plain = ['--text', '--no-color', '--no-line-number', '--no-column'];
  try {
    const found = git('grep', ...plain, '-z', '-e', '', commit, '--', `:(glob)${folder}/*.csv`);
    return found
      .split('\n')
      .filter(Boolean)
      .map((entry) => entry.split('\0'))
      .map(([place, line]) => [path.posix.basename(place), line]);
  } catch (error) {
    // Every entry is empty.
    if (error.status === 1) return [];
    throw error;
  }
}

// The same at a commit, for `file` as its path in the repository; empty when the commit has no such list. `git` runs a
// command of git in the repository. With `isPast` an entry nobody can read is no error as it is in `readList`, because a
// later commit may have repaired or removed it (`pastOf`).
function listAt(form, git, commit, file, { isPast = false } = {}) {
  const folder = folderOf(file);
  const names = git('ls-tree', '-r', '-z', '--name-only', commit, '--', file, `${folder}/`).split('\0');
  const direct = names.filter((name) => path.posix.dirname(name) === folder && name.endsWith('.csv'));
  const files = new Map(direct.map((name) => [path.posix.basename(name), '']));
  const lines = files.size ? linesAt(git, commit, folder) : [];
  for (const [name, line] of lines) files.set(name, `${files.get(name)}${line}\n`);
  const text = names.includes(file) ? git('show', `${commit}:${file}`) : '';
  return text || files.size ? mergedText(form, text || `${form.header}\n`, isPast ? pastOf(form, files) : files) : '';
}

// The line of the CSV file with the values of a line of an entry, or the line itself.
function csvLineOf(form, line) {
  const row = rowOf(form, line);
  return row ? [row.name, ...row.values].join(',') : line;
}

const superseded = (form, base, files, own) => {
  const { used } = merge(form, base, files, own);
  const isShort = (file) =>
    files
      .get(file)
      .split('\n')
      .every((line) => Buffer.byteLength(line) + 1 < PIECES);
  return [...files.keys()]
    .sort()
    .filter((file) => !used.has(file) && isShort(file))
    .slice(0, TIDIED);
};

// The texts of new entries by their names, each later than every one before it, so that of two calls in one second the
// second one decides.
function named(form, files, entries, now) {
  const start = Math.max(Math.floor(now / 1000) * 1000, ...[...files.keys()].map((name) => enteredAt(name) + 1000));
  return new Map(
    entries
      .filter((rows) => rows.size)
      .map((rows, index) => {
        const mark = crypto.randomBytes(4).toString('hex');
        const time = new Date(start + index * 1000).toISOString().slice(0, 19).replace(/[-:]/g, '');
        const lines = [...rows].sort(([a], [b]) => compare(a, b)).map(([name, row]) => lineOf(form, mark, name, row));
        return [`${time}Z-${mark}.csv`, `${lines.join('\n')}\n`];
      }),
  );
}

// Enters what turns the list `file` into the CSV text `text`, and removes entries no row needs any more. Nothing is
// written when no row changes. The caller holds the list from its reading on.
function write(form, file, text, now = Date.now()) {
  const { text: csv, files } = held(form, file);
  const base = rowsIn(form, csv);
  const own = ownIn(form, csv);
  const rows = rowsIn(form, text);
  const old = merge(form, base, files, own).rows;
  const lines = changes(form, old, rows, own);
  if (!lines.size) return;

  // The line with `gone` has the time of the row in the CSV file.
  const goneOf = (name) => form.never.with(form.time, base.get(name)?.[form.time] ?? NEVER).with(-1, GONE);
  for (const [name, values] of lines) if (untilOf(values) === GONE) lines.set(name, goneOf(name));
  // The lines that bring those of `names` back which `found` give a run or an ignored time.
  const anew = (found, names) =>
    new Map(
      [...names]
        .filter((name) => found.has(name) && ![NEW, GONE].includes(untilOf(found.get(name))))
        .map((name) => [name, form.never.with(-1, NEW)]),
    );
  const went = new Set();
  for (const [name, entry] of files) {
    for (const [row, values] of read(form, name, entry)) if (untilOf(values) === GONE && !old.has(row)) went.add(row);
  }
  const back = anew(lines, went);
  let added = named(form, files, [back, lines], now);
  const found = merge(form, base, new Map([...files, ...added]), own).rows;
  const kept = [...lines.keys()].filter((name) => !isSame(found.get(name), rows.get(name)));
  if (kept.length) {
    // The row holds a run no newer one replaces: it goes, and the entries after that give the new one.
    const gone = new Map([...lines, ...kept.map((name) => [name, goneOf(name)])]);
    const again = changes(form, new Map(), new Map([...rows].filter(([name]) => kept.includes(name))), own);
    added = named(form, files, [back, gone, anew(again, kept), again], now);
  }

  const folder = folderOf(file);
  fs.mkdirSync(folder, { recursive: true });
  // A reader meanwhile sees each entry whole or not at all, and each row as it was or as it is now: the last entry comes
  // first, so that the one with `gone` finds those after it.
  for (const [name, entry] of [...added].reverse()) {
    const place = path.join(folder, name);
    fs.writeFileSync(`${place}.new`, entry);
    fs.renameSync(`${place}.new`, place);
  }
  for (const name of superseded(form, base, new Map([...files, ...added]), own)) {
    fs.rmSync(path.join(folder, name), { force: true });
  }
}

module.exports = {
  PIECES,
  TESTS,
  TIDIED,
  TIMES,
  brokenIn,
  csvLineOf,
  folderOf,
  isPartOf,
  lineOf,
  listAt,
  mergedText,
  ownIn,
  readList,
  rowsIn,
  write,
};
