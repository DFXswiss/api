'use strict';

/*
 * The heavy test runs of this repository, each started alone.
 *
 *   node scripts/heavy-runs/run.js             names every run, its files and what it needs
 *   node scripts/heavy-runs/run.js '<name>'    makes what this run needs, runs it, removes what it made
 *
 * The start ends with the exit code of the test, or with 70 when the test could not run. A test that ended prints its
 * report as the last line; scripts/heavy-runs/enter.js takes the row of docs/test-results.csv only from there.
 *
 * test/heavy-runs.json is the one definition: `heavy` is the pattern of the test files no light check runs, and each
 * run has a name, its paths (files or folders), its start command, what it needs (scripts/heavy-runs/prepare.js) and
 * the code of its topic; `check` is a command that judges a passed test once more. A heavy test belongs to the run
 * with the longest path that holds it. The command gets the files of its run appended. A file of src/ belongs to the
 * runs with the longest code entry that holds it; `central` names the rest of src/, which belongs to no topic.
 *
 * docs/test-results.csv with the entries beside it (entries.js) holds the last result of every run, one row per run. A
 * row of zeros with an empty result is a run without a result yet. The duration is that of the test, without what the start makes and removes.
 *
 * The last column of this list and of docs/response-times.csv, `ignored_until`, is empty or a time at most 30 days ahead.
 * Until then the row holds nothing back; its result stays as it is. It is set and removed only by enter.js here and by
 * scripts/response-times/update.js there. A row without the column is read like one with an empty one.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCommand } = require('./command');
const { csvLineOf, folderOf, listAt } = require('./entries');
const { cleanUp, prepare } = require('./prepare');

const ROOT = path.join(__dirname, '..', '..');
const IGNORED = 'ignored_until';
const HEADER = `test,last_run,duration_seconds,cpu_cores,result,${IGNORED}`;
const MAX_IGNORE_DAYS = 30;
const NEVER = '0,0,0,';
const RESULT = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)Z,\d+(\.\d+)?,[1-9]\d*,(pass|fail)$/;
const REPORT = 'heavy-run-report ';
const NOT_RUN = 70;

// Without the dependencies a command fails before any test: that is no red test.
const isInstalled = (root = ROOT) => fs.existsSync(path.join(root, 'node_modules', '.package-lock.json'));

const readDefinition = (root = ROOT) => JSON.parse(fs.readFileSync(path.join(root, 'test', 'heavy-runs.json'), 'utf8'));

function filesBelow(folder, root = ROOT) {
  return fs
    .readdirSync(path.join(root, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}

function heavyFiles(heavy, root = ROOT) {
  const pattern = new RegExp(heavy);
  return filesBelow('test', root).filter((name) => pattern.test(name));
}

const holds = (entry, file) => file === entry || file.startsWith(`${entry}/`);

// The longest of the entries that hold the file.
const longestOf = (entries, file) =>
  entries.filter((entry) => holds(entry, file)).sort((one, other) => other.length - one.length)[0];

// The files of every run by its name, and what keeps a heavy test from belonging to exactly one run.
function assign(runs, files) {
  const problems = [];
  const owners = new Map();
  const assigned = new Map();
  for (const run of runs) {
    if (!run.name || /[,"\r\n]/.test(run.name)) problems.push(`not a name for a row: ${run.name}`);
    if (!run.command || !run.needs || !run.paths?.length || !run.code)
      problems.push(`${run.name}: no command, needs, paths or code`);
    if (assigned.has(run.name)) problems.push(`two runs are named ${run.name}`);
    assigned.set(run.name, []);
    for (const entry of run.paths ?? []) {
      if (owners.has(entry)) problems.push(`${entry} is a path of two runs`);
      owners.set(entry, run.name);
    }
  }

  const used = new Set();
  for (const file of files) {
    const longest = longestOf([...owners.keys()], file);
    if (!longest) {
      problems.push(`${file} belongs to no run`);
      continue;
    }
    used.add(longest);
    assigned.get(owners.get(longest)).push(file);
  }
  for (const entry of owners.keys()) if (!used.has(entry)) problems.push(`${entry} holds no heavy test of its run`);
  return { assigned, problems };
}

// The names of the runs whose topic the code file belongs to; none for a central file.
function topicsOf(runs, file) {
  const longest = longestOf([...new Set(runs.flatMap((run) => run.code))], file);
  return runs.filter((run) => run.code.includes(longest)).map((run) => run.name);
}

// What keeps a file of src/ from belonging to a topic or being named central, and an entry from holding a file.
function codeProblems({ central, runs }, files) {
  const entries = [...new Set(runs.flatMap((run) => run.code))];
  const problems = files
    .filter((file) => !longestOf([...entries, ...central], file))
    .map((file) => `${file} belongs to no topic and is not central`);
  for (const entry of [...entries, ...central]) {
    if (entry.startsWith('src/') && !files.some((file) => holds(entry, file))) problems.push(`${entry} holds no file`);
  }
  for (const entry of central) if (longestOf(entries, entry)) problems.push(`${entry} is in a topic and central`);
  return problems;
}

// One value for the content of the tests of a run and the code of its topic: a report belongs to exactly that content.
function contentOf(run, runs, tests, root = ROOT) {
  const code = run.code
    .filter((entry) => fs.existsSync(path.join(root, entry)))
    .flatMap((entry) => (fs.statSync(path.join(root, entry)).isFile() ? [entry] : filesBelow(entry, root)))
    .filter((file) => topicsOf(runs, file).includes(run.name));
  const hash = crypto.createHash('sha256');
  for (const file of [...new Set([...tests, ...code])].sort()) {
    hash
      .update(`${file}\0`)
      .update(fs.readFileSync(path.join(root, file)))
      .update('\0');
  }
  return hash.digest('hex');
}

// Whether the time without its `Z` exists: Date moves a 30 February.
function isTime(time) {
  const date = new Date(`${time}Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(time);
}

// Whether the values of a row are a result of a time that exists.
function isResult(values) {
  const time = RESULT.exec(values)?.[1];
  return Boolean(time) && isTime(time);
}

const isHeader = (line, header) => line === header || `${line},${IGNORED}` === header;

// A row in its parts: its name with the result, and the last column.
function partsOf(line) {
  const cells = line.split(',');
  return { name: cells[0], row: cells.slice(0, 5).join(','), until: cells.slice(5).join(',') };
}

// Why a time that is not empty is none until which a row can be ignored, or undefined; one that has passed is no error.
function ignoreProblem(until, now) {
  const time = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)Z$/.exec(until)?.[1];
  if (!time || !isTime(time)) return 'is no time like 2027-01-10T00:00:00Z';
  return Date.parse(until) > now + MAX_IGNORE_DAYS * 86_400_000
    ? `is more than ${MAX_IGNORE_DAYS} days ahead`
    : undefined;
}

// Of rows with `name` and `until`: until when each ignored one is ignored, and what is wrong with the time of another.
function ignoresOf(rows, now) {
  const ignored = new Map();
  const wrong = [];
  for (const { name, until } of rows.filter((entry) => entry.until)) {
    const problem = ignoreProblem(until, now);
    if (problem) wrong.push({ name, problem: `${IGNORED} ${problem}: ${until}` });
    else if (Date.parse(until) > now) ignored.set(name, until);
  }
  return { ignored, wrong };
}

// What the first line of a check says about it: a green check holds at most until the first of the times.
function ignoreText({ ignored, wrong }) {
  const [first] = [...ignored.values()].sort();
  return [
    `${ignored.size} ignored${first ? `, the first until ${first}` : ''}`,
    ...(wrong.length ? [`${wrong.length} with a wrong ${IGNORED}`] : []),
  ].join('; ');
}

// The row and its new last column of `--ignore <name> <time>` and `--unignore <name>`; undefined for other arguments.
function ignoreOf([option, name, until, ...more], now) {
  if (!['--ignore', '--unignore'].includes(option)) return undefined;
  const isSet = option === '--ignore';
  if (!name || Boolean(until) !== isSet || more.length)
    throw new Error("usage: --ignore '<name>' <time>, or --unignore '<name>'");
  if (!isSet) return { name, until: '' };
  const problem = ignoreProblem(until, now) ?? (Date.parse(until) > now ? undefined : 'is not in the future');
  if (problem) throw new Error(`${IGNORED} ${problem}: ${until}`);
  return { name, until };
}

// What is wrong with the text of the list of test runs: it has exactly one readable row per run.
function rowProblems(text, names) {
  const [header, ...lines] = text.split('\n');
  if (!isHeader(header, HEADER) || lines.pop() !== '')
    return [`the first line is not ${HEADER}, or the last line is cut`];
  const problems = lines
    .filter((line) => {
      const { name, row } = partsOf(line);
      const values = row.slice(name.length + 1);
      return values !== NEVER && !isResult(values);
    })
    .map((line) => `unreadable row: ${line}`);
  const rows = lines.map((line) => line.split(',')[0]);
  if (rows.sort().join('\n') !== [...names].sort().join('\n')) problems.push(`the rows are not the runs: ${rows.join(', ')}`);
  return problems;
}

const quote = (file) => `'${file.replaceAll("'", String.raw`'\''`)}'`;
const commandOf = (run, files) =>
  [`${run.command} ${files.map(quote).join(' ')}`, ...(run.check ? [run.check] : [])].join(' && ');

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const runTest = async (command, env, stop) =>
  (await runCommand(command, [], { cwd: ROOT, env, shell: true, stop })).code;

// A signal to the start ends the step it meets (`docker run` ends by itself), and what was made is removed before the
// start ends.
async function start(run, files, { need, runs, log, run: execRun = runTest, prepare: make = prepare }) {
  const undo = [];
  const stop = new AbortController();
  const abort = () => stop.abort(new Error(`${run.name} was stopped: no result`));
  for (const signal of SIGNALS) process.on(signal, abort);
  try {
    const content = contentOf(run, runs, files);
    const { env, fill } = await make(need, undo, { root: ROOT, log, stop: stop.signal });
    const started = new Date();
    const code = await execRun(fill(commandOf(run, files)), env, stop.signal);
    stop.signal.throwIfAborted();
    // The shell's codes for a command it cannot start: no test ran.
    if ([126, 127].includes(code)) throw new Error(`${run.name}: a command could not start (${code}): no result`);
    const report = {
      test: run.name,
      last_run: `${started.toISOString().slice(0, 19)}Z`,
      duration_seconds: ((Date.now() - started.getTime()) / 1000).toFixed(1),
      cpu_cores: os.availableParallelism(),
      result: code ? 'fail' : 'pass',
      content,
    };
    return { code, report };
  } catch (error) {
    throw stop.signal.aborted ? stop.signal.reason : error;
  } finally {
    await cleanUp(undo);
    for (const signal of SIGNALS) process.off(signal, abort);
  }
}

async function main(args, options = {}) {
  const { log = console.log } = options;
  const { heavy, needs, runs } = readDefinition();
  const { assigned, problems } = assign(runs, heavyFiles(heavy));
  if (problems.length) throw new Error(problems.join('\n'));
  if (!args.length) {
    for (const run of runs)
      log(
        [run.name, `  needs ${needs[run.needs].text}`, ...assigned.get(run.name).map((file) => `  ${file}`)].join('\n'),
      );
    return 0;
  }
  const run = runs.find((entry) => entry.name === args[0]);
  if (!run || args.length > 1)
    throw new Error(`usage: run.js ['<name>'], one of: ${runs.map((entry) => entry.name).join(', ')}`);
  if (!isInstalled()) throw new Error('the dependencies are missing: run npm ci first');
  const { code, report } = await start(run, assigned.get(run.name), { ...options, need: needs[run.needs], runs, log });
  log(`${REPORT}${JSON.stringify(report)}`);
  return code;
}

// The newest result of each name the branch itself entered into the list `file` since it left `base`: a row that no
// parent of its commit holds, and none the base ever had. The entries beside the file count with it, and `form` says
// which list it is. A list may hold a name twice, so every row is judged by itself. Rows are compared without
// `ignored_until`: two results of the same time are two, and of those the worse one counts, a red run or the slower
// measurement. `renewal` is the newest of them, with the commit that entered it first, that is newer than the row the
// base had when the branch left it last: a merge of the base keeps the newer row of the two, so a branch that renewed a
// row before it took a newer one in has renewed it all the same. A result that is no newer renews nothing, but it still
// counts as what the branch found, above all a red run or a slow measurement. A result of the future is none: it
// neither renews a row nor clears an earlier result.
// `isRow` tells a readable result, `timeAt` is the column of the time, `columns` the number of columns before
// `ignored_until`, and `git` runs a command of git in the repository.
function ownRows(git, { form, base, head = 'HEAD', file, timeAt, columns, isRow, now = Date.now() }) {
  // The commits of a log, each as a list of the parts of `format`, the newest first.
  const commits = (format, ...args) =>
    git('log', `--format=${format}`, ...args)
      .split('\n')
      .filter(Boolean)
      .map((line) => line.trim().split(' '));
  const nameOf = (row) => row.split(',')[0];
  const timeOf = (row) => row.split(',')[timeAt];
  const resultOf = (row) => row.split(',').slice(0, columns).join(',');
  // The columns are `test,last_run,duration_seconds,cpu_cores,result` or `endpoint,duration_ms,measured_at`.
  const badness = (row) => {
    const cells = row.split(',');
    return timeAt === 1 ? Number(cells[4] === 'fail') : Number(cells[1]);
  };
  const byTime = (a, b) => timeOf(a).localeCompare(timeOf(b));

  // The first commit of a shallow clone hides its parents, so nothing tells which rows the base had before it. Only a
  // branch that is younger than every such commit cannot have copied one of them; any other cannot be judged.
  const isCut = (commit) => /^tree .*\nparent /.test(git('cat-file', 'commit', commit));
  const start = Math.min(...commits('%ct', `${base}..${head}`).map(([time]) => Number(time)));
  const roots = commits('%H %ct', '--max-parents=0', head);
  if (roots.some(([commit, time]) => Number(time) >= start && isCut(commit)))
    throw new Error('the history is cut after the first commit of the branch: run git fetch --unshallow');

  const tables = new Map();
  const rowsAt = (commit) => {
    if (!tables.has(commit)) {
      tables.set(commit, listAt(form, git, commit, file, { isPast: true }).split('\n').filter(isRow));
    }
    return tables.get(commit);
  };
  // The rows the base had when the branch left it last; without a common commit nothing tells what is new.
  const leftWith = (commit) => {
    try {
      return rowsAt(git('merge-base', commit, base).trim());
    } catch {
      return undefined;
    }
  };

  const entered = [];
  const lists = [file, folderOf(file)];
  for (const [commit, ...parents] of commits('%H %P', '--full-history', `${base}..${head}`, '--', ...lists)) {
    const left = leftWith(commit);
    const olds = new Set(parents.flatMap(rowsAt).map(resultOf));
    for (const row of left ? rowsAt(commit) : []) {
      if (olds.has(resultOf(row)) || Date.parse(timeOf(row)) > now) continue;
      const isNewer = left.every((old) => nameOf(old) !== nameOf(row) || byTime(row, old) > 0);
      entered.push({ row, commit, isNewer });
    }
  }
  if (!entered.length) return new Map();
  // The last one stands. The log names the newest commit first, so of equal rows that is the oldest commit.
  entered.sort((a, b) => byTime(a.row, b.row) || badness(a.row) - badness(b.row));
  // Every line a commit of the base ever added to the list or in an entry, whatever the dates of the commits say.
  const diff = ['-m', '-p', '--unified=0', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
  const patches = git('log', '--full-history', ...diff, '--format=', base, '--', ...lists);
  const lines = patches.split('\n').filter((line) => line.startsWith('+'));
  const ofBase = new Set(lines.map((line) => resultOf(csvLineOf(form, line.slice(1)))));
  const own = new Map();
  for (const { row, commit, isNewer } of entered.filter((entry) => !ofBase.has(resultOf(entry.row)))) {
    own.set(nameOf(row), { row, renewal: isNewer ? { row, commit } : own.get(nameOf(row))?.renewal });
  }
  return own;
}

module.exports = {
  HEADER,
  REPORT,
  ROOT,
  assign,
  codeProblems,
  commandOf,
  contentOf,
  filesBelow,
  heavyFiles,
  ignoreOf,
  ignoreText,
  ignoresOf,
  isHeader,
  isInstalled,
  isResult,
  main,
  ownRows,
  partsOf,
  readDefinition,
  rowProblems,
  topicsOf,
};

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error.message);
      process.exitCode = NOT_RUN;
    },
  );
}
