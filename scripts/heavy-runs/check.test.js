'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MAX_AGE_HOURS, judgeAge, main, touchedBy } = require('./check');
const { TIMES } = require('./entries');
const { HEADER, ownRows } = require('./run');

const NOW = Date.parse('2026-01-31T12:00:00Z');
const ago = (ms) => `${new Date(NOW - ms).toISOString().slice(0, 19)}Z`;
const LIMIT = MAX_AGE_HOURS * 3_600_000;
const csv = (...rows) => `${[HEADER, ...rows.map((row) => `${row},`)].join('\n')}\n`;
const run = (name, paths, code) => ({ name, paths, code, command: 'true', needs: 'nothing' });
const definition = {
  heavy: String.raw`\.db$`,
  central: ['src/common.ts'],
  needs: { nothing: { text: 'nothing' } },
  runs: [run('a', ['test/a'], ['src/a']), run('b', ['test/b'], ['src/b'])],
};

test('a release takes a green row of up to 72 hours, to the second, and nothing else', () => {
  assert.equal(MAX_AGE_HOURS, 72);
  const reasonOf = (values) => judgeAge(csv(`a,${values}`), ['a'], NOW)[0]?.reason;
  assert.equal(reasonOf(`${ago(0)},9.0,1,pass`), undefined);
  assert.equal(reasonOf(`${ago(LIMIT)},9.0,1,pass`), undefined);
  assert.equal(reasonOf(`${ago(LIMIT + 1000)},9.0,1,pass`), 'older than 72 h');
  assert.equal(reasonOf(`${ago(-1000)},9.0,1,pass`), 'in the future');
  assert.equal(reasonOf(`${ago(0)},9.0,1,fail`), 'red');
  assert.equal(reasonOf('0,0,0,'), 'never run');
});

test('a run is touched by its test files and the code of its topic, never by a shared file', () => {
  const changed = [
    'docs/x.md',
    'package-lock.json',
    'scripts/heavy-runs/run.js',
    'src/a/x.ts',
    'src/common.ts',
    'test/b/gone.db',
    'test/b/x.spec.ts',
  ];
  const { touched, shared } = touchedBy(definition, changed);
  assert.deepEqual(
    [...touched],
    [
      ['a', ['src/a/x.ts']],
      ['b', ['test/b/gone.db']],
    ],
  );
  assert.deepEqual(shared, ['package-lock.json', 'scripts/heavy-runs/run.js', 'src/common.ts']);
});

// A repository with the branch `develop` and, checked out, a feature branch from it.
function repository(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: root, env });
  const commit = (files, { isOpen } = {}) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    if (isOpen) return;
    git('add', '-A');
    git('commit', '-q', '-m', 'x');
  };
  const check = (...args) => {
    const lines = [];
    return {
      code: main(['--root', root, ...args], { log: (line) => lines.push(line), now: NOW }),
      text: lines.join('\n'),
    };
  };
  git('init', '-q', '-b', 'develop');
  commit({
    'docs/test-results.csv': csv(`a,${ago(LIMIT * 2)},9.0,1,pass`, 'b,0,0,0,'),
    'test/heavy-runs.json': JSON.stringify(definition),
    'test/a/x.db': '1',
    'test/b/x.db': '1',
    'src/a/x.ts': '1',
    'src/b/x.ts': '1',
    'src/common.ts': '1',
  });
  git('checkout', '-q', '-b', 'feature');
  return { check, commit, env, git };
}

test('a pull request must renew exactly the touched runs, after its last change, and green', (t) => {
  const { check, commit } = repository(t);
  const row = (values) => ({ 'docs/test-results.csv': csv(`a,${values}`, 'b,0,0,0,') });

  commit({ 'src/common.ts': '2' });
  const shared = check('--base', 'develop');
  assert.equal(shared.code, 0);
  assert.match(shared.text, /^0 of 0 touched [^\n]*; 0 ignored\n[^]*## Changed shared files.*\n\n- src\/common\.ts$/);

  commit({ 'src/a/x.ts': '2' });
  const due = check('--base', 'develop');
  assert.equal(due.code, 1);
  assert.match(due.text, /^1 of 1 touched [^]*- a: not renewed after the last change\n[^]*- a: src\/a\/x\.ts/);

  commit(row(`${ago(3000)},9.0,1,fail`));
  assert.match(check('--base', 'develop').text, /- a: red/);
  commit(row(`${ago(2000)},9.0,1,pass`));
  assert.equal(check('--base', 'develop').code, 0);

  commit({ 'src/a/x.ts': '3' });
  assert.equal(check('--base', 'develop').code, 1);
  commit(row(`${ago(1000)},9.0,1,pass`));
  assert.equal(check('--base', 'develop').code, 0);
});

test('a result of the base is no result of the pull request', (t) => {
  const { check, commit, git } = repository(t);
  commit({ 'src/a/x.ts': '2' });
  git('checkout', '-q', 'develop');
  const row = { 'docs/test-results.csv': csv(`a,${ago(1000)},9.0,1,pass`, 'b,0,0,0,') };
  commit(row);
  git('checkout', '-q', 'feature');
  commit(row, { isOpen: true });
  assert.equal(check('--base', 'develop').code, 1);
  git('checkout', '-q', '.');
  git('checkout', '-q', '-b', 'copy');
  commit(row);
  git('checkout', '-q', 'develop');
  // Also when the base has a newer one meanwhile.
  commit({ 'docs/test-results.csv': csv(`a,${ago(0)},9.0,1,pass`, 'b,0,0,0,') });
  git('checkout', '-q', 'copy');
  assert.equal(check('--base', 'develop').code, 1);
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'develop');
  assert.equal(check('--base', 'develop').code, 1);
});

test('a result in an entry counts like one in the list, and one of the base does not', (t) => {
  const entry = (ms, mark, result = 'pass') => ({
    [`docs/test-results/${ago(ms).replace(/[-:]/g, '')}-${mark}.csv`]: `${mark},${ago(ms)},9.0,1,${result},,a\n`,
  });
  const { check, commit, git } = repository(t);
  commit({ 'src/a/x.ts': '2' });
  assert.equal(check('--base', 'develop').code, 1);
  commit(entry(3000, '0000000a'));
  assert.equal(check('--base', 'develop').code, 0);
  // One nobody can read stops the check only while it is there.
  const broken = 'docs/test-results/20260131T110000Z-0000000d.csv';
  commit({ [broken]: 'x\n' });
  assert.match(check('--base', 'develop').text, /^not judged: [^]*20260131T110000Z-0000000d\.csv is no entry/);
  git('rm', '-q', broken);
  git('commit', '-q', '-m', 'x');
  assert.equal(check('--base', 'develop').code, 0);
  // A newer one of the base leaves the own one renewed, until the run is touched again.
  git('checkout', '-q', 'develop');
  commit(entry(2000, '0000000b'));
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'develop');
  assert.equal(check('--base', 'develop').code, 0);
  commit({ 'src/a/x.ts': '3' });
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(entry(1000, '0000000c', 'fail'));
  assert.match(check('--base', 'develop').text, /- a: red/);

  git('checkout', '-q', '-b', 'other', 'develop~1');
  commit({ 'src/a/x.ts': '2' });
  git('merge', '-q', '--no-edit', 'develop');
  assert.equal(check('--base', 'develop').code, 1);
});

test('a list that holds a run twice is not judged, also when an entry names the run', (t) => {
  const { check, commit } = repository(t);
  const [green, red] = [`a,${ago(5000)},9.0,1,pass`, `a,${ago(1000)},9.0,1,fail`];
  const file = `docs/test-results/${ago(3000).replace(/[-:]/g, '')}-0000000a.csv`;
  commit({ [file]: `0000000a,${ago(3000)},9.0,1,pass,,a\n` });
  for (const rows of [
    [green, red],
    [red, green],
  ]) {
    commit({ 'docs/test-results.csv': csv(...rows, `b,${ago(0)},9.0,1,pass`) });
    for (const args of [[], ['--base', 'develop']]) {
      const { code, text } = check(...args);
      assert.equal(code, 2);
      assert.match(text, /^not judged: [^]*\n\nnot one readable row in docs\/test-results\.csv: a$/);
    }
  }
});

test('a row of a broken entry is not renewed when the entry is repaired or named anew', (t) => {
  const line = (ms) => `0000000a,${ago(ms)},9.0,1,pass,,a\n`;
  const file = `docs/test-results/${ago(3000).replace(/[-:]/g, '')}-0000000a.csv`;
  for (const broken of [
    { [file]: `${line(3000)}x\n` },
    { [file]: `${line(4000)}${line(3000)}` },
    { 'docs/test-results/other.csv': line(3000) },
  ]) {
    for (const isOfBase of [true, false]) {
      const { check, commit, git } = repository(t);
      if (isOfBase) git('checkout', '-q', 'develop');
      commit(broken);
      if (isOfBase) git('checkout', '-q', '-B', 'feature');
      commit({ 'src/a/x.ts': '2' });
      git('rm', '-q', ...Object.keys(broken));
      commit({ [file]: line(3000) });
      assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
    }
  }
});

test('a red result ignored before its commit stays the one of the branch after a newer green one of the base', (t) => {
  const entry = (ms, mark, result, until = '') => ({
    [`docs/test-results/${ago(ms).replace(/[-:]/g, '')}-${mark}.csv`]: `${mark},${ago(ms)},9.0,1,${result},${until},a\n`,
  });
  const { check, commit, git } = repository(t);
  commit({ 'src/a/x.ts': '2', ...entry(4000, '0000000a', 'pass') });
  assert.equal(check('--base', 'develop').code, 0);
  commit(entry(3000, '0000000b', 'fail', ago(-LIMIT)));
  git('checkout', '-q', 'develop');
  commit(entry(2000, '0000000c', 'pass'));
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'develop');
  assert.equal(check('--base', 'develop').code, 1);
});

test('a result of the pull request counts after it took a newer one of the base in, but a red one does not', (t) => {
  const row = (ms, result = 'pass') => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,${result}`, 'b,0,0,0,') });
  for (const [mine, code] of [
    [row(3000), 0],
    [row(3000, 'fail'), 1],
    [{}, 1],
  ]) {
    const { check, commit, git } = repository(t);
    commit({ 'src/a/x.ts': '2', ...mine });
    git('checkout', '-q', 'develop');
    commit(row(2000));
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(row(2000));
    assert.equal(check('--base', 'develop').code, code);
    // A change after the own result needs a new one, committed or not.
    commit({ 'src/a/x.ts': '3' }, { isOpen: true });
    assert.equal(check('--base', 'develop').code, 1);
    commit({});
    assert.equal(check('--base', 'develop').code, 1);
  }
});

test('a red result of the branch counts also when the base has a green one of the same second', (t) => {
  const row = (ms, result = 'pass') => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,${result}`, 'b,0,0,0,') });
  for (const [mine, code] of [
    [{}, 0],
    [row(2000, 'fail'), 1],
  ]) {
    const { check, commit, git } = repository(t);
    commit({ 'src/a/x.ts': '2', ...row(3000) });
    commit({ 'README.md': '1', ...mine });
    git('checkout', '-q', 'develop');
    commit(row(2000));
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(row(2000));
    assert.equal(check('--base', 'develop').code, code);
  }
});

test('a red result of the branch counts in a list that holds its run twice, and in the second of a green one it took in', (t) => {
  const list = (...rows) => ({ 'docs/test-results.csv': csv(...rows, 'b,0,0,0,') });
  const row = (ms, result = 'pass') => `a,${ago(ms)},9.0,1,${result}`;
  const [green, red, equal, newer] = [row(4000), row(3000, 'fail'), row(3000), row(2000)];
  const takeIn = ({ commit, git }, theirs) => {
    git('checkout', '-q', 'develop');
    commit(list(theirs));
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(list(theirs));
  };
  for (const mine of [[green, red], [red, green]]) {
    const repo = repository(t);
    repo.commit({ 'src/a/x.ts': '2', ...list(...mine) });
    takeIn(repo, newer);
    assert.equal(repo.check('--base', 'develop').code, 1);
  }
  const repo = repository(t);
  repo.commit({ 'src/a/x.ts': '2', ...list(green) });
  takeIn(repo, equal);
  assert.equal(repo.check('--base', 'develop').code, 0);
  repo.commit(list(red));
  takeIn(repo, newer);
  assert.equal(repo.check('--base', 'develop').code, 1);
});

test('a red result of the branch counts also beside a copied newer row of the base, in either order', (t) => {
  const list = (...rows) => ({ 'docs/test-results.csv': csv(...rows, 'b,0,0,0,') });
  const row = (ms, result = 'pass') => `a,${ago(ms)},9.0,1,${result}`;
  const [green, red, newer] = [row(4000), row(3000, 'fail'), row(2000)];
  for (const [rows, code] of [
    [[red, newer], 1],
    [[newer, red], 1],
    [[newer], 0],
  ]) {
    const { check, commit, git } = repository(t);
    commit({ 'src/a/x.ts': '2', ...list(green) });
    git('checkout', '-q', 'develop');
    commit(list(newer));
    git('checkout', '-q', 'feature');
    commit(list(...rows));
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(list(newer));
    assert.equal(check('--base', 'develop').code, code);
  }
});

test('a result that stood beside another row before the last change does not hold that change, in either order', (t) => {
  const list = (...rows) => ({ 'docs/test-results.csv': csv(...rows, 'b,0,0,0,') });
  const row = (ms) => `a,${ago(ms)},9.0,1,pass`;
  const [older, green, newer] = [row(4000), row(3000), row(2000)];
  for (const rows of [
    [green, older],
    [older, green],
  ]) {
    const { check, commit, git } = repository(t);
    commit(list(...rows));
    commit({ 'src/a/x.ts': '2', ...list(green) });
    assert.equal(check('--base', 'develop').code, 1);
    git('checkout', '-q', 'develop');
    commit(list(newer));
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(list(newer));
    assert.equal(check('--base', 'develop').code, 1);
  }
});

test('a row nobody ran or nobody can read is no own result', (t) => {
  const row = (values) => ({ 'docs/test-results.csv': csv(`a,${values}`, 'b,0,0,0,') });
  const newer = row(`${ago(2000)},9.0,1,pass`);

  // A list that was gone and came back without results, and then with the one of the base.
  const gone = repository(t);
  gone.git('rm', '-q', 'docs/test-results.csv');
  gone.commit({ 'src/a/x.ts': '2' });
  gone.commit(row('0,0,0,'));
  gone.commit(row(`${ago(LIMIT * 2)},9.0,1,pass`));
  assert.equal(gone.check('--base', 'develop').code, 1);

  // Such a row beside a copied one of the base.
  const copied = repository(t);
  copied.git('checkout', '-q', 'develop');
  copied.commit(row(`${ago(3000)},9.0,1,pass`));
  copied.git('checkout', '-q', 'feature');
  copied.git('rm', '-q', 'docs/test-results.csv');
  copied.commit({ 'src/a/x.ts': '2' });
  copied.commit(row(`${ago(3000)},9.0,1,pass`));
  copied.git('checkout', '-q', 'develop');
  copied.commit(newer);
  copied.git('checkout', '-q', 'feature');
  copied.git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
  copied.commit(newer);
  assert.equal(copied.check('--base', 'develop').code, 1);

  for (const values of [`${ago(3000)},,,pass`, `${ago(3000)},x,0,pass`]) {
    const { check, commit, git } = repository(t);
    commit({ 'src/a/x.ts': '2', ...row(values) });
    git('checkout', '-q', 'develop');
    commit(newer);
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(newer);
    assert.equal(check('--base', 'develop').code, 1, values);
  }
});

test('without a take-in the row of the base renews nothing, also after another one of the same time', (t) => {
  const { check, commit } = repository(t);
  const row = (seconds) => ({ 'docs/test-results.csv': csv(`a,${ago(LIMIT * 2)},${seconds},1,pass`, 'b,0,0,0,') });
  commit({ 'src/a/x.ts': '2', ...row('8.0') });
  commit(row('7.0'));
  commit(row('9.0'));
  assert.equal(check('--base', 'develop').code, 1);
});

test('a copied result of the base is none of the branch, whatever the dates of the commits say', (t) => {
  const before = process.env.GIT_COMMITTER_DATE;
  process.env.GIT_COMMITTER_DATE = '2020-01-01T00:00:00Z';
  t.after(() => {
    if (before === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = before;
  });
  const { check, commit, git } = repository(t);
  // Also where git takes the list for a binary file.
  const root = String(git('rev-parse', '--show-toplevel')).trim();
  fs.writeFileSync(path.join(root, '.git', 'info', 'attributes'), '*.csv binary\n');
  const row = (ms) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,pass`, 'b,0,0,0,') });
  git('checkout', '-q', 'develop');
  commit(row(3000));
  git('checkout', '-q', 'feature');
  commit({ 'src/a/x.ts': '2', ...row(3000) });
  git('checkout', '-q', 'develop');
  commit(row(2000));
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
  commit(row(2000));
  assert.equal(check('--base', 'develop').code, 1);
});

test('an own result older than the row taken in renews nothing, but a red one still counts', (t) => {
  const row = (ms, result = 'pass') => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,${result}`, 'b,0,0,0,') });
  for (const [first, second, code] of [
    ['pass', 'pass', 0],
    ['pass', 'fail', 1],
    ['fail', 'pass', 1],
  ]) {
    const { check, commit, git } = repository(t);
    commit({ 'src/a/x.ts': '2', ...row(4000, first) });
    git('checkout', '-q', 'develop');
    commit(row(2000));
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(row(2000));
    commit(row(3000, second));
    commit(row(2000));
    assert.equal(check('--base', 'develop').code, code, `${first}, ${second}`);
    commit(row(1000));
    assert.equal(check('--base', 'develop').code, 0);
  }
});

test('a result of the future is none of the branch: it does not replace the one that renewed the row', (t) => {
  for (const [result, code] of [
    ['pass', 0],
    ['fail', 1],
  ]) {
    const { check, commit, git } = repository(t);
    const row = (ms, of = 'pass') => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,${of}`, 'b,0,0,0,') });
    commit({ 'src/a/x.ts': '2', ...row(4000) });
    commit(row(3000, result));
    commit(row(-3_600_000));
    assert.match(check('--base', 'develop').text, /- a: in the future/);
    git('checkout', '-q', 'develop');
    commit(row(2000));
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(row(2000));
    assert.equal(check('--base', 'develop').code, code, result);
  }
});

test('a measurement that is no newer than the one of the base renews nothing, but a slow one is found', (t) => {
  const { commit, git } = repository(t);
  const [old, slower, mine, slow, newer] = ['5.0,01', '150.0,01', '6.0,10', '160.0,15', '7.0,20'].map((it) => {
    const [duration, day] = it.split(',');
    return `GET /a,${duration},2026-01-${day}T00:00:00.000Z`;
  });
  const own = () =>
    ownRows((...args) => String(git(...args)), {
      form: TIMES,
      base: String(git('merge-base', 'develop', 'HEAD')).trim(),
      file: 'times.csv',
      timeAt: 2,
      columns: 3,
      isRow: Boolean,
    }).get('GET /a');
  git('checkout', '-q', 'develop');
  commit({ 'times.csv': old });
  git('checkout', '-q', '-B', 'feature');
  commit({ 'times.csv': slower });
  commit({ 'times.csv': old });
  assert.deepEqual(own(), { row: slower, renewal: undefined });

  commit({ 'times.csv': mine });
  git('checkout', '-q', 'develop');
  commit({ 'times.csv': newer });
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
  commit({ 'times.csv': newer });
  commit({ 'times.csv': slow });
  const { row, renewal } = own();
  assert.deepEqual([row, renewal.row], [slow, mine]);
});

test('in a shallow clone a branch is judged only when it is younger than the cut, also by a row it renewed last', (t) => {
  for (const [cutAt, code] of [
    ['2026-01-05T00:00:00Z', 0],
    ['2026-01-10T00:00:00Z', 2],
  ]) {
    const { check, commit, env, git } = repository(t);
    const row = (ms) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,pass`, 'b,0,0,0,') });
    git('checkout', '-q', 'develop');
    env.GIT_COMMITTER_DATE = cutAt;
    commit({ 'README.md': '1' });
    env.GIT_COMMITTER_DATE = '2026-01-08T00:00:00Z';
    commit({ 'README.md': '2' });
    git('checkout', '-q', '-B', 'feature');
    commit({ 'src/a/x.ts': '2', ...row(3000) });
    git('checkout', '-q', 'develop');
    commit(row(2000));
    git('checkout', '-q', 'feature');
    git('merge', '-q', '--no-commit', '-s', 'ours', 'develop');
    commit(row(2000));
    assert.equal(check('--base', 'develop').code, 0);

    // It holds three commits of develop, and the first of them hides its parent.
    const root = String(git('rev-parse', '--show-toplevel')).trim();
    for (const name of ['taken-in', 'renewed']) {
      if (name === 'renewed') {
        commit(row(1000), { isOpen: true });
        git('commit', '-q', '-a', '--amend', '-m', 'x');
      }
      // Where the next commit does not see it.
      const clone = path.join(root, '.git', name);
      git('clone', '-q', '--depth=3', '--no-single-branch', `file://${root}`, clone);
      const lines = [];
      const args = ['--root', clone, '--base', 'origin/develop'];
      assert.equal(main(args, { log: (line) => lines.push(line), now: NOW }), code, `${cutAt} ${name}`);
      if (code) assert.match(lines.join('\n'), /git fetch --unshallow/);
    }
  }
});

test('an older green result does not replace a newer red one', (t) => {
  const { check, commit, git } = repository(t);
  const row = (ms, result) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,${result}`, 'b,0,0,0,') });
  commit({ 'src/a/x.ts': '2' });
  commit(row(3000, 'pass'));
  assert.equal(check('--base', 'develop').code, 0);
  commit(row(2000, 'fail'));
  assert.match(check('--base', 'develop').text, /- a: red/);
  git('revert', '--no-edit', 'HEAD');
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(2000, 'pass'));
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(1000, 'pass'));
  assert.equal(check('--base', 'develop').code, 0);
});

test('what a merge of the base resolves by hand is a change of the pull request', (t) => {
  const { check, commit, git } = repository(t);
  const row = (ms) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,pass`, 'b,0,0,0,') });
  commit({ 'src/a/x.ts': '2' });
  commit(row(3000));
  git('checkout', '-q', 'develop');
  commit({ 'src/a/y.ts': '1' });
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'develop');
  assert.equal(check('--base', 'develop').code, 0);

  // The base changed another part of the same file: git merges it without help.
  const lines = (first, last) => ({ 'src/a/long.ts': `${[first, 1, 2, 3, 4, 5, 6, 7, 8, last].join('\n')}\n` });
  git('checkout', '-q', 'develop');
  commit(lines('old', 'old'));
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'develop');
  commit(lines('own', 'old'));
  commit(row(2000));
  git('checkout', '-q', 'develop');
  commit(lines('old', 'theirs'));
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', 'develop');
  assert.equal(check('--base', 'develop').code, 0);

  git('checkout', '-q', 'develop');
  commit({ 'src/a/x.ts': '3' });
  git('checkout', '-q', 'feature');
  assert.throws(() => git('merge', '-q', '--no-edit', 'develop'));
  commit({ 'src/a/x.ts': '4' });
  assert.equal(check('--base', 'develop').code, 1);
  commit(row(1000));
  assert.equal(check('--base', 'develop').code, 0);
});

test('an old result that is entered again is no new one', (t) => {
  const { check, commit, git } = repository(t);
  const row = (ms, result) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,${result}`, 'b,0,0,0,') });
  commit({ 'src/a/x.ts': '2' });
  commit(row(3000, 'pass'));
  commit({ 'src/a/x.ts': '3' });
  commit(row(2000, 'fail'));
  assert.match(check('--base', 'develop').text, /- a: red/);
  commit(row(3000, 'pass'), { isOpen: true });
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(1000, 'pass'), { isOpen: true });
  assert.equal(check('--base', 'develop').code, 0);
  git('checkout', '-q', '.');
  git('revert', '--no-edit', 'HEAD');
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(1000, 'pass'));
  assert.equal(check('--base', 'develop').code, 0);

  // No newer result stands against it: a commit held it before the last change.
  git('checkout', '-q', '-b', 'other', 'develop');
  commit({ 'src/a/x.ts': '2' });
  commit(row(3000, 'pass'));
  git('revert', '--no-edit', 'HEAD');
  commit({ 'src/a/x.ts': '3' });
  commit(row(3000, 'pass'), { isOpen: true });
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
});

test('an old result that a merge of the base replaced is no new one when it comes back', (t) => {
  const { check, commit, git } = repository(t);
  const row = (ms) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,pass`, 'b,0,0,0,') });
  commit({ 'src/a/x.ts': '2' });
  commit(row(2000));
  commit({ 'src/a/x.ts': '3' });
  git('checkout', '-q', 'develop');
  commit(row(3000));
  git('checkout', '-q', 'feature');
  assert.throws(() => git('merge', '-q', '--no-edit', 'develop'));
  commit(row(3000));
  commit(row(2000));
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(1000));
  assert.equal(check('--base', 'develop').code, 0);
});

test('a merged history without a common commit counts like every other branch', (t) => {
  const { check, commit, git } = repository(t);
  commit({ 'src/a/x.ts': '2' });
  commit({ 'docs/test-results.csv': csv(`a,${ago(1000)},9.0,1,pass`, 'b,0,0,0,') });
  git('checkout', '-q', '--orphan', 'other');
  git('rm', '-rfq', '.');
  commit({ 'src/a/other.ts': '1' });
  git('checkout', '-q', 'feature');
  git('merge', '-q', '--no-edit', '--allow-unrelated-histories', 'other');
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
});

test('a result must follow the changes of every merged branch', (t) => {
  const { check, commit, git } = repository(t);
  const row = (ms) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,pass`, 'b,0,0,0,') });
  git('checkout', '-q', '-b', 'side');
  commit({ 'src/a/side.ts': '1' });
  git('checkout', '-q', 'feature');
  commit({ 'src/a/x.ts': '2' });
  commit(row(4000));
  assert.equal(check('--base', 'develop').code, 0);
  git('merge', '-q', '--no-edit', 'side');
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(3000));
  assert.equal(check('--base', 'develop').code, 0);

  // The result of the other branch, taken over by hand, did not see this one.
  git('checkout', '-q', 'side');
  commit(row(2000));
  git('checkout', '-q', 'feature');
  assert.throws(() => git('merge', '-q', '--no-edit', 'side'));
  commit(row(2000));
  assert.equal(check('--base', 'develop').code, 1);
  commit(row(1000));
  assert.equal(check('--base', 'develop').code, 0);
});

test('a change that was taken back after the run is a change', (t) => {
  const { check, commit, git } = repository(t);
  const row = (ms) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,pass`, 'b,0,0,0,') });
  commit({ 'src/a/x.ts': '2', 'src/a/y.ts': '1', 'src/a/z.ts': '1' });
  commit(row(3000));
  assert.equal(check('--base', 'develop').code, 0);
  commit({ 'src/a/x.ts': '1' });
  assert.equal(check('--base', 'develop').code, 1);
  commit(row(2000));
  assert.equal(check('--base', 'develop').code, 0);
  git('rm', '-q', 'src/a/y.ts');
  git('commit', '-q', '-m', 'x');
  assert.equal(check('--base', 'develop').code, 1);
});

test('a file named like a commit in the output of git hides no change', (t) => {
  const { check, commit, git } = repository(t);
  commit({ 'src/a/x.ts': '2' });
  const hash = git('rev-parse', 'HEAD').toString().trim();
  commit({ 'docs/test-results.csv': csv(`a,${ago(1000)},9.0,1,pass`, 'b,0,0,0,') });
  assert.equal(check('--base', 'develop').code, 0);
  commit({ [`>${hash}`]: '1', 'src/a/x.ts': '3' });
  assert.equal(check('--base', 'develop').code, 1);
  git('reset', '-q', '--hard', 'HEAD~1');
  commit({ '\n-': '1', [`\n/${hash}`]: '1', 'src/a/x.ts': '3' });
  assert.equal(check('--base', 'develop').code, 1);
});

test('a row must be newer than that of the base and not in the future, and every changed file counts', (t) => {
  const { check, commit } = repository(t);
  const row = (ms) => ({ 'docs/test-results.csv': csv(`a,${ago(ms)},9.0,1,pass`, 'b,0,0,0,') });
  commit({ 'src/a/\u00fc.ts': '1' });
  assert.equal(check('--base', 'develop').code, 1);
  commit(row(LIMIT * 3));
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(-1000));
  assert.match(check('--base', 'develop').text, /- a: in the future/);
  commit(row(2000));
  assert.equal(check('--base', 'develop').code, 0);
  commit({ 'src/a/new.ts': '1' }, { isOpen: true });
  assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  commit(row(1000));
  assert.equal(check('--base', 'develop').code, 0);
  commit({ 'src/a/x.ts': '2' }, { isOpen: true });
  assert.equal(check('--base', 'develop').code, 1);
});

test('the base may have no list yet, and a run without a result stays red when touched', (t) => {
  const { check, commit, git } = repository(t);
  git('checkout', '-q', 'develop');
  git('rm', '-q', 'docs/test-results.csv');
  git('commit', '-q', '-m', 'x');
  git('checkout', '-q', '-b', 'other');
  commit({ 'docs/test-results.csv': csv(`a,${ago(0)},9.0,1,pass`, 'b,0,0,0,'), 'src/b/x.ts': '2', 'src/a/x.ts': '2' });
  const { code, text } = check('--base', 'develop');
  assert.equal(code, 1);
  assert.match(text, /## Due [^\n]*\n\n- b: never run\n\n/);
});

test('without a base it judges every row, and what it cannot read is not judged', (t) => {
  const { check, commit } = repository(t);
  const due = check();
  assert.equal(due.code, 1);
  assert.match(
    due.text,
    /^2 of 2 heavy test runs due; 0 ignored\n[^]*\n- a: older than 72 h\n- b: never run\n\n## Ignored\n\n- none$/,
  );
  assert.deepEqual(check('--due'), { code: 0, text: 'a\nb' });
  commit({ 'docs/test-results.csv': csv(`a,${ago(0)},9.0,1,pass`, `b,${ago(0)},9.0,1,pass`) });
  assert.equal(check().code, 0);
  assert.match(check().text, /^0 of 2 heavy test runs due; 0 ignored\n[^]*- none$/);

  commit({ 'docs/test-results.csv': csv('a,0,0,0,') });
  assert.equal(check().code, 2);
  assert.match(check().text, /^not judged: [^]*the rows are not the runs/);
  assert.equal(check('--base', 'no-such-commit').code, 2);
  commit({
    'docs/test-results.csv': csv(),
    'test/heavy-runs.json': JSON.stringify({ ...definition, runs: [], heavy: 'x^' }),
  });
  assert.match(check().text, /^not judged: [^]*names no heavy test/);
  for (const args of [['x'], ['--due', 'x'], ['--base'], ['--base', ''], ['--root']])
    assert.match(check(...args).text, /usage/);
});

const ahead = (ms) => ago(-ms);
const DAY = 86_400_000;

test('an ignored row holds nothing back, whatever its result, and the report names it with its result and time', (t) => {
  const { check, commit } = repository(t);
  const list = (...rows) => ({ 'docs/test-results.csv': `${[HEADER, ...rows].join('\n')}\n` });
  const [soon, late] = [ahead(1000), ahead(30 * DAY)];
  commit({
    'src/a/x.ts': '2',
    'src/b/x.ts': '2',
    ...list(`a,${ago(LIMIT * 2)},9.0,1,fail,${late}`, `b,0,0,0,,${soon}`),
  });
  for (const [args, first] of [
    [[], '0 of 2 heavy test runs due'],
    [['--base', 'develop'], '0 of 2 touched heavy test runs due'],
  ]) {
    const { code, text } = check(...args);
    assert.equal(code, 0);
    assert.equal(text.split('\n')[0], `${first}; 2 ignored, the first until ${soon}`);
    assert.ok(
      text.includes(`\n- a: red at ${ago(LIMIT * 2)}, ignored until ${late}\n- b: never run, ignored until ${soon}`),
    );
  }
  assert.deepEqual(check('--due'), { code: 0, text: '' });

  // From its time on the row counts like every other one.
  commit(list(`a,${ago(LIMIT + 1000)},9.0,1,pass,${ago(0)}`, `b,${ago(0)},9.0,1,fail,${ago(1000)}`));
  assert.match(check().text, /^2 of 2 heavy test runs due; 0 ignored\n[^]*- a: older than 72 h\n- b: red\n/);
});

test('a wrong time is red, also in a green row the change does not touch, and ignores nothing', (t) => {
  const { check, commit } = repository(t);
  for (const [until, problem] of [
    [ahead(30 * DAY + 1000), 'is more than 30 days ahead'],
    ['soon', 'is no time like 2027-01-10T00:00:00Z'],
  ]) {
    commit({
      'docs/test-results.csv': `${[HEADER, `a,${ago(0)},9.0,1,pass,`, `b,${ago(0)},9.0,1,fail,${until}`].join('\n')}\n`,
    });
    const release = check();
    assert.equal(release.code, 1);
    assert.match(release.text, /^1 of 2 heavy test runs due; 0 ignored; 1 with a wrong ignored_until\n/);
    assert.ok(release.text.endsWith(`- b: ignored_until ${problem}: ${until}`));
    const change = check('--base', 'develop');
    assert.equal(change.code, 1);
    assert.match(change.text, /^0 of 0 touched heavy test runs due; 0 ignored; 1 with a wrong ignored_until\n/);
  }
});

test('to ignore a row or to add the column is no new result', (t) => {
  const { check, commit, git } = repository(t);
  const values = `${ago(1000)},9.0,1,pass`;
  const old = (row) => ({
    'docs/test-results.csv': `${[HEADER.replace(',ignored_until', ''), row, 'b,0,0,0,'].join('\n')}\n`,
  });
  git('checkout', '-q', 'develop');
  commit(old(`a,${values}`));
  git('checkout', '-q', '-b', 'other');
  commit({ 'src/a/x.ts': '2' });
  for (const until of ['', ago(500)]) {
    commit({ 'docs/test-results.csv': csv(`a,${values}`, 'b,0,0,0,').replace('pass,', `pass,${until}`) });
    assert.match(check('--base', 'develop').text, /- a: not renewed after the last change/);
  }
  // A pull request from before the column.
  commit(old(`a,${ago(0)},9.0,1,pass`));
  assert.equal(check('--base', 'develop').code, 0);
});
