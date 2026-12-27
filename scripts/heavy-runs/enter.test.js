'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { enter, ignore, main, reportsOf, withRuns } = require('./enter');
const { TESTS, folderOf, readList } = require('./entries');
const { HEADER, REPORT, assign, contentOf, heavyFiles, readDefinition } = require('./run');

const NOW = Date.parse('2026-01-31T12:00:00Z');
const OLD = '2026-01-30T08:58:08Z';
const text = `${HEADER}\na,${OLD},9.0,1,pass\nb,0,0,0,\n`;
const report = (values) => ({
  test: 'a',
  last_run: '2026-01-31T08:58:08Z',
  duration_seconds: '61.5',
  cpu_cores: 4,
  result: 'pass',
  content: 'content of a',
  ...values,
});
const options = { names: ['a', 'b'], contentOfRun: (name) => `content of ${name}`, now: NOW };

test('enters a passed and a failed run and leaves every other row as it is', () => {
  assert.equal(enter(text, [report()], options), `${HEADER}\na,2026-01-31T08:58:08Z,61.5,4,pass,\nb,0,0,0,,\n`);
  assert.equal(
    enter(text, [report({ test: 'b', result: 'fail', content: 'content of b' })], options),
    `${HEADER}\na,${OLD},9.0,1,pass,\nb,2026-01-31T08:58:08Z,61.5,4,fail,\n`,
  );
});

test('a green result ends the ignoring of its row, a red one leaves it, and ignoring leaves the result', () => {
  const until = '2026-02-01T00:00:00Z';
  const ignored = ignore(text, { name: 'a', until }, options.names);
  assert.equal(ignored, `${HEADER}\na,${OLD},9.0,1,pass,${until}\nb,0,0,0,,\n`);
  assert.equal(
    enter(ignored, [report({ result: 'fail' })], options),
    `${HEADER}\na,2026-01-31T08:58:08Z,61.5,4,fail,${until}\nb,0,0,0,,\n`,
  );
  assert.equal(enter(ignored, [report()], options), `${HEADER}\na,2026-01-31T08:58:08Z,61.5,4,pass,\nb,0,0,0,,\n`);
  const later = report({ last_run: '2026-01-31T09:58:08Z', result: 'fail' });
  assert.equal(
    enter(ignored, [report(), later], options),
    `${HEADER}\na,2026-01-31T09:58:08Z,61.5,4,fail,${until}\nb,0,0,0,,\n`,
  );
  assert.equal(
    ignore(ignored, { name: 'a', until: '' }, options.names),
    `${HEADER}\na,${OLD},9.0,1,pass,\nb,0,0,0,,\n`,
  );
  assert.throws(() => ignore(text, { name: 'c', until }, options.names), /no such run: c/);
});

test('refuses what is no report of this content, and what is not newer than the row', () => {
  const refused = [
    [{ test: 'c' }, /not the report/],
    [{ result: '' }, /not the report/],
    [{ last_run: '2026-02-30T08:58:08Z' }, /not the report/],
    [{ last_run: '2026-01-31T12:00:01Z' }, /of the future/],
    [{ last_run: OLD }, /the row is not older/],
    [{ content: 'x' }, /changed since that run/],
    [{ content: undefined }, /changed since that run/],
  ];
  for (const [values, message] of refused) assert.throws(() => enter(text, [report(values)], options), message);
  assert.throws(() => enter('test\n', [report()], options), /the first line is not/);
});

test('gives every run a row and no other', () => {
  assert.equal(withRuns(text, ['b', 'c']), `${HEADER}\nb,0,0,0,,\nc,0,0,0,,\n`);
  assert.ok(withRuns(text, ['a']).includes(`\na,${OLD},9.0,1,pass,\n`));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  try {
    const [file, lines] = [path.join(dir, 'results.csv'), []];
    fs.writeFileSync(file, text);
    main(['--rows'], { file });
    main(['--show'], { file, log: (line) => lines.push(line) });
    const names = readDefinition().runs.map((run) => run.name);
    assert.deepEqual(lines[0].split('\n').slice(1), names.map((name) => `${name},0,0,0,,`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reads the reports of a log, also behind a prefix', () => {
  const line = `${REPORT}${JSON.stringify(report())}`;
  assert.deepEqual(reportsOf(`x\n${line}\n2026-01-31T08:59:00Z ${line}\ny\n`), [report(), report()]);
  assert.deepEqual(reportsOf('x\n'), []);
});

test('writes the file only when every report counts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  const [file, log] = [path.join(dir, 'results.csv'), path.join(dir, 'log')];
  const { heavy, runs } = readDefinition();
  const empty = `${[HEADER, ...runs.map((run) => `${run.name},0,0,0,`)].join('\n')}\n`;
  const content = contentOf(runs[0], runs, assign(runs, heavyFiles(heavy)).assigned.get(runs[0].name));
  const write = (...reports) =>
    fs.writeFileSync(log, reports.map((entry) => `${REPORT}${JSON.stringify(entry)}\n`).join(''));
  try {
    fs.writeFileSync(file, empty);
    write(report({ test: runs[0].name, content }), report({ test: 'no such run' }));
    assert.throws(() => main([log], { file }), /not the report/);
    assert.equal(readList(TESTS, file), empty);

    write(report({ test: runs[0].name, content }));
    main([log], { file, log: () => undefined });
    assert.ok(readList(TESTS, file).includes(`\n${runs[0].name},2026-01-31T08:58:08Z,61.5,4,pass,\n`));
    assert.throws(() => main([], { file }), /usage/);

    assert.equal(fs.readFileSync(file, 'utf8'), empty);
    fs.rmSync(folderOf(file), { recursive: true });
    main(['--into-file', log], { file, log: () => undefined });
    assert.ok(fs.readFileSync(file, 'utf8').includes(`\n${runs[0].name},2026-01-31T08:58:08Z,61.5,4,pass,\n`));
    assert.ok(!fs.existsSync(folderOf(file)));
    fs.writeFileSync(file, empty);
    main(['--new'], { file });
    assert.equal(fs.readFileSync(file, 'utf8'), empty);

    const last = runs.at(-1).name;
    main(['--ignore', last, '2026-02-01T00:00:00Z'], { file, log: () => undefined, now: NOW });
    assert.ok(readList(TESTS, file).endsWith(`\n${last},0,0,0,,2026-02-01T00:00:00Z\n`));
    main(['--unignore', last], { file, log: () => undefined });
    assert.ok(readList(TESTS, file).endsWith(`\n${last},0,0,0,,\n`));
    assert.throws(() => main(['--ignore', last, '2026-03-03T00:00:00Z'], { file, now: NOW }), /more than 30 days/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
