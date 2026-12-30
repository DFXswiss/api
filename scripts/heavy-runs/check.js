'use strict';

/*
 * Judges docs/test-results.csv with the entries beside it (entries.js). It reads files only and starts no test.
 *
 *   node scripts/heavy-runs/check.js [--root <directory>]     the report; exit 0 passed, 1 red, 2 not judged
 *   node scripts/heavy-runs/check.js --base <commit>          the runs the change since <commit> touches
 *   ... --due                                                 only the names of the due runs, one per line
 *
 * The rule it checks: https://github.com/DFXswiss/agent/blob/develop/images/harness/RULES.md#what-a-pull-request-tests-and-measures
 * test/heavy-runs.json names the test files and the topic code of each run. A changed file of no topic makes nothing
 * red; the report names it. A row that is ignored (`ignored_until`, run.js) is never due, but the report always names it; a
 * wrong time there is red. The first line of the report holds only fixed words, counts and the first of those times.
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { TESTS, brokenIn, folderOf, isPartOf, listAt, readList } = require('./entries');
const {
  ROOT,
  assign,
  heavyFiles,
  ignoreText,
  ignoresOf,
  isResult,
  ownRows,
  partsOf,
  readDefinition,
  rowProblems,
  topicsOf,
} = require('./run');

const MAX_AGE_HOURS = 72;
const FILE = 'docs/test-results.csv';
const isList = isPartOf(FILE);
const SHARED =
  /^(src|test|docker|patches|config|packages|scripts\/heavy-runs)\/|^(jest\..*|tsconfig.*|package(-lock)?\.json|docker-compose\.yml|Dockerfile)$/;

// The rows without their last column: to ignore a row is no new result.
const rowsOf = (text) =>
  new Map(
    text
      .split('\n')
      .map(partsOf)
      .map(({ name, row }) => [name, row]),
  );

// Why the row is no green result, or undefined.
function redOf(row) {
  const [, lastRun, , , result] = (row ?? '').split(',');
  if (!row || lastRun === '0') return 'never run';
  return result === 'pass' ? undefined : 'red';
}

// Whether the line is a row with a result, green or red.
const isReadable = (line) => {
  const { name, row } = partsOf(line);
  return isResult(row.slice(name.length + 1));
};

// The runs a release finds red, with the reason. `text` has passed rowProblems.
function judgeAge(text, names, now) {
  const rows = rowsOf(text);
  return names.flatMap((name) => {
    const row = rows.get(name);
    const age = now - Date.parse(row.split(',')[1]);
    const reason =
      redOf(row) ??
      (age < 0 ? 'in the future' : age > MAX_AGE_HOURS * 3_600_000 ? `older than ${MAX_AGE_HOURS} h` : undefined);
    return reason ? [{ name, reason }] : [];
  });
}

const isHeavyTest = ({ heavy }, file) => file.startsWith('test/') && new RegExp(heavy).test(file);

// The names of the runs a change of the file touches.
const runsOf = (definition, file) =>
  isHeavyTest(definition, file)
    ? [...assign(definition.runs, [file]).assigned].filter(([, files]) => files.length).map(([name]) => name)
    : topicsOf(definition.runs, file);

// The files of each run among `changed`, by its name, and the shared files that touch no run.
function touchedBy(definition, changed) {
  const touched = new Map();
  const shared = [];
  for (const file of changed) {
    const isTest = isHeavyTest(definition, file);
    const names = runsOf(definition, file);
    for (const name of names) touched.set(name, [...(touched.get(name) ?? []), file]);
    if (!names.length && !isTest && SHARED.test(file) && !/\.spec\.ts$|\.test\.js$/.test(file)) shared.push(file);
  }
  return { touched, shared };
}

// `text` is the list as it is now. What is not committed yet counts as changed, also a new file.
function judgeTouched(definition, text, base, root, now) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  const list = (output) => output.split('\0').filter(Boolean);
  // The rows of a run at a commit, more than one in a list that holds it twice; a commit before the list exists has none.
  const lists = new Map();
  const rowsAt = (commit, name) => {
    if (!lists.has(commit)) {
      const text = listAt(TESTS, git, commit, FILE, { isPast: true });
      lists.set(commit, text.split('\n').map(partsOf));
    }
    return lists
      .get(commit)
      .filter((it) => it.name === name)
      .map(({ row }) => row);
  };
  const rowAt = (commit, name) => rowsAt(commit, name).at(-1);
  const timeOf = (row) => Date.parse(row?.split(',')[1]) || 0;

  const from = git('merge-base', base, 'HEAD').trim();
  const names = ['--name-only', '--no-renames', '-z'];
  const added = list(git('ls-files', '--others', '--exclude-standard', '-z'));
  const { touched, shared } = touchedBy(definition, [...list(git('diff', ...names, from)), ...added]);

  // The own commits, each with its parents and files. A merge of the base brings changes of others; of a merge only what
  // was resolved by hand is an own change.
  const commits = [];
  // A path of git never starts with a slash, so none can look like the line of a commit.
  for (const entry of list(git('log', '--diff-merges=remerge', '--format=/%H %P', ...names, `${from}..HEAD`))) {
    const [hash, ...parents] = /^\/([0-9a-f]{40,64}(?: [0-9a-f]{40,64})*) ?$/.exec(entry)?.[1].split(' ') ?? [];
    if (hash) commits.push({ hash, parents, files: [] });
    else commits.at(-1).files.push(entry.replace(/^\n/, ''));
  }
  // The commits of the base since then that changed the list.
  const ofBase = git('log', '--full-history', '--format=%H', `${from}..${base}`, '--', FILE, folderOf(FILE))
    .split('\n')
    .filter(Boolean);
  const own = ownRows(git, { form: TESTS, base: from, file: FILE, timeAt: 1, columns: 5, isRow: isReadable, now });
  const isOf = (name) => (file) => runsOf(definition, file).includes(name);
  const open = [...list(git('diff', ...names, 'HEAD')), ...added];

  // A result counts when the commit that entered it holds every own change of the run, also one that was taken back. A
  // result entered again later is still that of the first time, so every commit that entered it must hold them.
  const isRenewed = (name, row) => {
    // A result of the base is no own one, also when it was taken over without a merge.
    if (timeOf(row) <= timeOf(rowAt(from, name)) || ofBase.some((hash) => rowsAt(hash, name).includes(row))) return false;
    // An own result stands until a newer one is entered, above all a red one.
    const earlier = commits.filter(({ files }) => files.some(isList)).flatMap(({ hash }) => rowsAt(hash, name));
    if (earlier.some((other) => other !== row && timeOf(other) >= timeOf(row) && timeOf(other) <= now)) return false;
    // Not committed yet: it is new unless a commit held it before.
    if (row !== rowAt('HEAD', name)) return !earlier.includes(row);
    return !open.some(isOf(name)) && isHeld(name, row);
  };
  // Whether every commit that entered the row holds every own change of the run.
  const isHeld = (name, row) => {
    const changes = commits.filter(({ files }) => files.some(isOf(name)));
    const entered = commits.filter(
      ({ hash, parents, files }) =>
        files.some(isList) &&
        rowsAt(hash, name).includes(row) &&
        !parents.some((parent) => rowsAt(parent, name).includes(row)),
    );
    const holdsAll = ({ hash }) => {
      const held = git('rev-list', `${from}..${hash}`).split('\n');
      return changes.every((change) => held.includes(change.hash));
    };
    return entered.length > 0 && entered.every(holdsAll);
  };

  // A merge of the base keeps the newer row of the two. When that is the one of the base, the branch has renewed its row
  // all the same: with a green result of its own that is no newer and holds every own change, and no red one after it.
  const isKept = (name, row) => {
    if (row !== rowAt(from, name) || row !== rowAt('HEAD', name) || open.some(isOf(name))) return false;
    const mine = own.get(name);
    if (!mine?.renewal || [mine, mine.renewal].some((it) => redOf(partsOf(it.row).row))) return false;
    const renewal = partsOf(mine.renewal.row).row;
    return timeOf(renewal) <= timeOf(row) && isHeld(name, renewal);
  };

  const due = [...touched.keys()].flatMap((name) => {
    const row = rowsOf(text).get(name);
    const reason =
      redOf(row) ??
      (timeOf(row) > now ? 'in the future' : isRenewed(name, row) || isKept(name, row) ? undefined : 'not renewed after the last change');
    return reason ? [{ name, reason }] : [];
  });
  return { touched, shared, due };
}

function readRows(definition, root) {
  const text = readList(TESTS, path.join(root, FILE));
  const names = definition.runs.map((run) => run.name);
  const files = heavyFiles(definition.heavy, root);
  const problems = [
    ...(files.length ? [] : ['the definition names no heavy test']),
    ...assign(definition.runs, files).problems,
    ...brokenIn(TESTS, path.join(root, FILE)).map((name) => `not one readable row in ${FILE}: ${name}`),
    ...rowProblems(text, names),
  ];
  if (problems.length) throw new Error(problems.join('\n'));
  return { text, names };
}

// The last result of a row in words.
function resultOf(row) {
  const [, lastRun, , , result] = row.split(',');
  return result ? `${result === 'pass' ? 'green' : 'red'} at ${lastRun}` : 'never run';
}

function report({ of, due, ignored, wrong, rows, touched, shared }) {
  const list = (title, entries) => ['', `## ${title}`, '', ...(entries.length ? entries : ['- none'])];
  const what = touched ? 'touched heavy test runs' : 'heavy test runs';
  const lines = [
    `${due.length} of ${of} ${what} due; ${ignoreText({ ignored, wrong })}`,
    ...list(
      'Due (scripts/heavy-runs/run.js, then enter.js)',
      due.map(({ name, reason }) => `- ${name}: ${reason}`),
    ),
    ...list(
      'Ignored',
      [...ignored].map(([name, until]) => `- ${name}: ${resultOf(rows.get(name))}, ignored until ${until}`),
    ),
  ];
  if (wrong.length) {
    lines.push(
      ...list(
        'Wrong (scripts/heavy-runs/enter.js --ignore or --unignore)',
        wrong.map(({ name, problem }) => `- ${name}: ${problem}`),
      ),
    );
  }
  if (touched) {
    lines.push(
      ...list(
        'Touched',
        [...touched].map(([name, files]) => `- ${name}: ${files.join(', ')}`),
      ),
      ...list(
        'Changed shared files (a note, they touch no run by themselves)',
        shared.map((file) => `- ${file}`),
      ),
    );
  }
  return lines.join('\n');
}

function judge(root, base, now) {
  const definition = readDefinition(root);
  const { text, names } = readRows(definition, root);
  const ignores = ignoresOf(text.split('\n').slice(1, -1).map(partsOf), now);
  const change = base
    ? judgeTouched(definition, text, base, root, now)
    : { due: judgeAge(text, names, now), touched: undefined };
  return {
    ...change,
    ...ignores,
    of: change.touched?.size ?? names.length,
    rows: rowsOf(text),
    due: change.due.filter(({ name }) => !ignores.ignored.has(name)),
  };
}

function main(args, { log = console.log, now = Date.now() } = {}) {
  try {
    const rest = [...args];
    const take = (option, otherwise) => {
      const at = rest.indexOf(option);
      return at < 0 ? otherwise : rest.splice(at, 2)[1];
    };
    const root = take('--root', ROOT);
    const base = take('--base', null);
    const isDue = rest[0] === '--due';
    if (!root || base === undefined || base === '' || rest.length > (isDue ? 1 : 0)) {
      throw new Error('usage: check.js [--root <directory>] [--base <commit>] [--due]');
    }
    const result = judge(root, base, now);
    if (isDue) {
      for (const { name } of result.due) log(name);
      return 0;
    }
    log(report(result));
    return result.due.length || result.wrong.length ? 1 : 0;
  } catch (error) {
    log(`not judged: the list, the definition or the base cannot be read\n\n${error.message}`);
    return 2;
  }
}

module.exports = { MAX_AGE_HOURS, judgeAge, main, touchedBy };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
