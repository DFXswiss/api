'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { TESTS, brokenIn, readList } = require('./entries');
const {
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
  ignoresOf,
  isInstalled,
  main,
  readDefinition,
  rowProblems,
  topicsOf,
} = require('./run');

const definition = readDefinition();
const { heavy, needs, runs } = definition;
const files = heavyFiles(heavy);
const names = runs.map((run) => run.name);
const run = (name, ...paths) => ({ name, paths, command: 'true', needs: 'nothing', code: [] });

test('every heavy test of the code belongs to exactly one run, and every path of a run holds one', () => {
  assert.ok(files.length > 0);
  assert.deepEqual(assign(runs, files).problems, []);
  for (const entry of runs) assert.ok(Object.hasOwn(needs, entry.needs), entry.name);
});

test('the command of every run runs all of its files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const two = ['first.js', 'second.js'].map((name) => path.join(dir, name));
  // Without it, a test runner started by a test runs nothing.
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
  for (const { command } of runs) {
    for (const code of [0, 1]) {
      fs.writeFileSync(two[0], '');
      fs.writeFileSync(two[1], `process.exitCode = ${code};`);
      const { status } = spawnSync(commandOf({ command }, two), { cwd: ROOT, env, shell: true });
      assert.equal(status, code, command);
    }
  }
});

test('the list of docs/test-results.csv has exactly one readable row per run', () => {
  const file = path.join(ROOT, 'docs', 'test-results.csv');
  assert.deepEqual(rowProblems(readList(TESTS, file), names), []);
  assert.deepEqual(brokenIn(TESTS, file), []);
});

test('the longest path decides, and a test without a run or a path without a test is a problem', () => {
  const all = ['test/a/one', 'test/a/two', 'test/ab/one'];
  const { assigned, problems } = assign([run('a', 'test/a'), run('two', 'test/a/two'), run('gone', 'test/gone')], all);

  assert.deepEqual(
    [...assigned],
    [
      ['a', ['test/a/one']],
      ['two', ['test/a/two']],
      ['gone', []],
    ],
  );
  assert.deepEqual(problems, ['test/ab/one belongs to no run', 'test/gone holds no heavy test of its run']);
});

test('refuses a name or a path twice, a name that breaks a row, and a run without a command', () => {
  const twice = assign([run('a', 'test/a'), run('a', 'test/a')], ['test/a/one']);
  assert.deepEqual(twice.problems, ['two runs are named a', 'test/a is a path of two runs']);
  assert.deepEqual(assign([run('a,b', 'test/a')], ['test/a/one']).problems, ['not a name for a row: a,b']);
  assert.deepEqual(assign([{ ...run('a', 'test/a'), command: '' }], ['test/a/one']).problems, [
    'a: no command, needs, paths or code',
  ]);
  assert.deepEqual(assign([run('a')], []).problems, ['a: no command, needs, paths or code']);
  assert.deepEqual(assign([{ ...run('a', 'test/a'), code: undefined }], ['test/a/one']).problems, [
    'a: no command, needs, paths or code',
  ]);
});

test('takes a run without a result and a passed or failed one, and nothing between', () => {
  const csv = (...rows) => `${[HEADER, ...rows].join('\n')}\n`;
  for (const values of ['0,0,0,', '2026-01-31T08:58:08Z,61.500,1,pass', '2026-01-31T08:58:08Z,61,4,fail']) {
    assert.deepEqual(rowProblems(csv(`a,${values}`), ['a']), [], values);
  }
  for (const values of [
    '0,0,0,pass',
    '0,5,1,',
    '2026-01-31T08:58:08Z,61,1,',
    '2026-01-31,61,1,pass',
    '2026-02-30T08:58:08Z,61,1,pass',
    '2026-01-31T25:58:08Z,61,1,pass',
    ',,,',
    '0,0,0',
  ]) {
    assert.deepEqual(rowProblems(csv(`a,${values}`), ['a']), [`unreadable row: a,${values}`], values);
  }
  for (const rows of [[], ['b,0,0,0,'], ['a,0,0,0,', 'a,0,0,0,'], ['a,0,0,0,', 'b,0,0,0,']]) {
    assert.equal(rowProblems(csv(...rows), ['a']).length, 1, rows.join(' '));
  }
  assert.equal(rowProblems(csv('a,0,0,0,').slice(0, -1), ['a']).length, 1);
  assert.equal(rowProblems('test,last_run\n', []).length, 1);
});

test('reads a row with and without the last column, below the header with and without it', () => {
  const old = HEADER.replace(/,ignored_until$/, '');
  assert.notEqual(old, HEADER);
  for (const header of [HEADER, old]) {
    for (const row of ['a,0,0,0,', 'a,0,0,0,,', 'a,0,0,0,,2026-02-01T00:00:00Z']) {
      assert.deepEqual(rowProblems(`${header}\n${row}\n`, ['a']), [], row);
    }
  }
});

test('a row is ignored until a time at most 30 days ahead', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const judged = (until) => {
    const { ignored, wrong } = ignoresOf([{ name: 'a', until }], now);
    return ignored.get('a') ?? wrong[0]?.problem;
  };
  const [far, unreadable] = ['is more than 30 days ahead', 'is no time like 2027-01-10T00:00:00Z'];
  for (const [until, expected] of [
    ['', undefined],
    [undefined, undefined],
    ['2025-12-31T23:59:59Z', undefined],
    ['2026-01-01T00:00:00Z', undefined],
    ['2026-01-01T00:00:01Z', '2026-01-01T00:00:01Z'],
    ['2026-01-31T00:00:00Z', '2026-01-31T00:00:00Z'],
    ['2026-01-31T00:00:01Z', `ignored_until ${far}: 2026-01-31T00:00:01Z`],
    ...['x', '0', '2026-01-10', '2026-01-10T00:00:00.000Z', '2026-02-30T00:00:00Z', '2026-01-10T00:00:00Z,'].map(
      (text) => [text, `ignored_until ${unreadable}: ${text}`],
    ),
  ]) {
    assert.equal(judged(until), expected, until);
  }

  const set = (until) => ignoreOf(['--ignore', 'a', until], now);
  assert.deepEqual(set('2026-01-31T00:00:00Z'), { name: 'a', until: '2026-01-31T00:00:00Z' });
  assert.deepEqual(ignoreOf(['--unignore', 'a'], now), { name: 'a', until: '' });
  assert.throws(() => set('2026-01-31T00:00:01Z'), /more than 30 days/);
  assert.throws(() => set('2026-01-01T00:00:00Z'), /not in the future/);
  assert.throws(() => set('x'), /no time like/);
  for (const args of [
    ['--ignore'],
    ['--ignore', 'a'],
    ['--unignore'],
    ['--unignore', 'a', 'x'],
    ['--ignore', 'a', 'x', 'y'],
  ])
    assert.throws(() => ignoreOf(args, now), /usage/, args.join(' '));
  assert.equal(ignoreOf(['run.log'], now), undefined);
});

test('every file of src/ belongs to a topic or is named central, and every entry holds a file', () => {
  assert.deepEqual(codeProblems(definition, filesBelow('src')), []);

  const topics = { central: ['src/c', 'src/a', 'src/a/x.ts'], runs: [{ ...run('a'), code: ['src/a', 'src/gone'] }] };
  assert.deepEqual(codeProblems(topics, ['src/a/x.ts', 'src/b.ts', 'src/c/x.ts']), [
    'src/b.ts belongs to no topic and is not central',
    'src/gone holds no file',
    'src/a is in a topic and central',
    'src/a/x.ts is in a topic and central',
  ]);
});

test('a code file belongs to every run that names the longest entry, a central one to none', () => {
  const topics = [
    { ...run('all'), code: ['src/a'] },
    { ...run('part'), code: ['src/a/part.ts'] },
    { ...run('same'), code: ['src/a/part.ts'] },
  ];
  assert.deepEqual(topicsOf(topics, 'src/a/x.ts'), ['all']);
  assert.deepEqual(topicsOf(topics, 'src/a/part.ts'), ['part', 'same']);
  assert.deepEqual(topicsOf(topics, 'src/ab.ts'), []);
});

test('the content of a run changes with its tests and the code of its topic, and with nothing else', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const topics = [
    { ...run('a'), code: ['src/a', 'src/gone'] },
    { ...run('b'), code: ['src/a/b.ts'] },
  ];
  const content = () => contentOf(topics[0], topics, ['test/a'], root);
  try {
    for (const file of ['test/a', 'src/a/a.ts', 'src/a/b.ts', 'src/c.ts']) write(file, '1');
    const before = content();
    write('src/a/b.ts', '2');
    write('src/c.ts', '2');
    assert.equal(content(), before);
    write('src/a/a.ts', '2');
    const changed = content();
    assert.notEqual(changed, before);
    write('test/a', '2');
    assert.notEqual(content(), changed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Starts the first run with stand-ins for what it needs and for the test; `stopIn` names the step a signal meets.
async function startFirst(end, stopIn) {
  const seen = { lines: [], removed: 0 };
  const code = await main([names[0]], {
    log: (line) => seen.lines.push(line),
    prepare: async (need, undo) => {
      seen.need = need;
      undo.push(() => (seen.removed += 1));
      if (stopIn === 'prepare') process.emit('SIGTERM');
      return { env: { A: '1' }, fill: (text) => `${text} filled` };
    },
    run: async (command, env, stop) => {
      stop.throwIfAborted();
      seen.started = [command, env];
      if (stopIn === 'test') process.emit('SIGINT');
      return end;
    },
  }).catch((error) => error.message);
  return { ...seen, code };
}

test('starts exactly the named run with what it needs, reports it and ends with its code', async () => {
  const command = commandOf(runs[0], assign(runs, files).assigned.get(names[0]));
  for (const [end, result] of [
    [0, 'pass'],
    [3, 'fail'],
  ]) {
    const { code, lines, need, removed, started } = await startFirst(end);
    assert.equal(code, end);
    assert.equal(removed, 1);
    assert.deepEqual(need, needs[runs[0].needs]);
    assert.deepEqual(started, [`${command} filled`, { A: '1' }]);
    const report = JSON.parse(lines.at(-1).slice(REPORT.length));
    assert.equal(report.result, result);
    const row = [report.test, report.last_run, report.duration_seconds, report.cpu_cores, report.result].join(',');
    assert.deepEqual(rowProblems(`${HEADER}\n${row}\n`, [names[0]]), []);
  }
});

test('a command that cannot start is no red test', async () => {
  for (const end of [126, 127]) {
    const { code, lines, removed } = await startFirst(end);
    assert.match(code, /could not start \(\d+\): no result/);
    assert.deepEqual([lines, removed], [[], 1]);
  }
});

test('a stopped run has no report, and what it needed is removed', async () => {
  const listeners = process.listenerCount('SIGTERM');
  for (const step of ['prepare', 'test']) {
    const { code, lines, removed, started } = await startFirst(1, step);
    assert.match(code, /was stopped: no result/);
    assert.deepEqual([lines, removed, Boolean(started)], [[], 1, step === 'test']);
  }
  assert.equal(process.listenerCount('SIGTERM'), listeners);
});

test('sees whether the dependencies are installed', () => {
  assert.equal(isInstalled(), true);
  assert.equal(isInstalled(os.tmpdir()), false);
});

test('quotes the files, and adds the check of a run', async () => {
  assert.equal(commandOf(run('a'), ["test/it's", 'test/b']), String.raw`true 'test/it'\''s' 'test/b'`);
  assert.equal(commandOf({ ...run('a'), check: 'c' }, ['test/b']), "true 'test/b' && c");
  await assert.rejects(main(['no such run']), /one of: /);
  await assert.rejects(main([names[0], 'x']), /usage/);
});

test('names every run without a name to start', async () => {
  const lines = [];
  assert.equal(await main([], { log: (text) => lines.push(text.split('\n')[0]) }), 0);
  assert.deepEqual(lines, names);
});
