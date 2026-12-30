'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');
const {
  PIECES,
  TESTS,
  TIDIED,
  TIMES,
  csvLineOf,
  folderOf,
  lineOf,
  listAt,
  mergedText,
  readList,
  rowsIn,
  write,
} = require('./entries');

const ROOT = path.join(__dirname, '..', '..');
const START = Date.parse('2026-01-24T08:00:00Z');
const UNTIL = '2026-02-10T00:00:00Z';
const at = (minutes) => START + minutes * 60_000;
const iso = (minutes) => new Date(at(minutes)).toISOString();
const LIST = 'docs/list.csv';

// The values of a run of either list.
const KINDS = [
  {
    form: TESTS,
    run: (minutes, isBad, until = '') => [`${iso(minutes).slice(0, 19)}Z`, '1.0', '4', isBad ? 'fail' : 'pass', until],
  },
  { form: TIMES, run: (minutes, isBad, until = '') => [isBad ? '750.0' : '7.0', iso(minutes), until] },
];

// A repository with a list of the rows a, b and c on `develop`.
function repository(t, { form, run }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entries-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
  const git = (...args) => execFileSync('git', [...who, ...args], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' });
  const file = path.join(root, LIST);
  const commit = () => {
    git('add', '--all');
    git('commit', '-q', '--allow-empty', '-m', 'x');
  };
  const list = {
    file,
    git,
    commit,
    rows: () => rowsIn(form, readList(form, file)),
    entries: () => (fs.existsSync(folderOf(file)) ? fs.readdirSync(folderOf(file)).sort() : []),
    // Enters these values, undefined for a row that goes.
    enter(minutes, values) {
      const rows = new Map([...list.rows(), ...Object.entries(values)]);
      const lines = [...rows].filter(([, row]) => row).map(([name, row]) => [name, ...row].join(','));
      write(form, file, `${[form.header, ...lines].join('\n')}\n`, at(minutes));
    },
    branch(name, ...steps) {
      git('checkout', '-q', '-b', name, 'develop');
      for (const step of steps) {
        step();
        commit();
      }
    },
    // The rows after develop took these branches one after the other, as their squashed merges.
    merged(...names) {
      git('checkout', '-q', '-B', 'result', 'develop');
      for (const name of names) {
        git('merge', '-q', '--squash', name);
        commit();
      }
      return list.rows();
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${[form.header, ...['a', 'b', 'c'].map((name) => [name, ...run(0)].join(','))].join('\n')}\n`,
  );
  git('init', '-q', '-b', 'develop');
  commit();
  return list;
}

const ORDERS = [
  ['one', 'two'],
  ['two', 'one'],
];

for (const kind of KINDS) {
  const { form, run } = kind;
  describe(form.header.split(',')[0], () => {
    // Merges two branches in either order and judges the rows of both.
    const inBothOrders = (t, prepare, judge) => {
      for (const order of ORDERS) {
        const list = repository(t, kind);
        prepare(list);
        judge(list.merged(...order), list);
      }
    };

    test('two branches that renew the same row merge, and the newer run stays', (t) => {
      const prepare = (list) => {
        list.enter(1, { a: run(1) });
        list.commit();
        list.branch('one', () => list.enter(11, { a: run(10, true), b: run(10) }));
        list.branch('two', () => list.enter(21, { a: run(20) }));
      };
      inBothOrders(t, prepare, (rows) => assert.deepEqual([rows.get('a'), rows.get('b')], [run(20), run(10)]));
    });

    test('two branches that renew different rows merge, and both runs stay', (t) => {
      const prepare = (list) => {
        list.branch('one', () => list.enter(11, { a: run(10) }));
        list.branch('two', () => list.enter(21, { b: run(20) }));
      };
      inBothOrders(t, prepare, (rows) =>
        assert.deepEqual(
          [...rows],
          [
            ['a', run(10)],
            ['b', run(20)],
            ['c', run(0)],
          ],
        ),
      );
    });

    test('a reader during a call sees each row as it was or as it is after it', (t) => {
      const list = repository(t, kind);
      list.enter(5, { a: run(4) });
      list.enter(6, { c: undefined });
      const seen = [];
      const look = () => seen.push(list.rows());
      for (const name of ['writeFileSync', 'renameSync', 'rmSync']) {
        const real = fs[name];
        t.mock.method(fs, name, (...args) => {
          if (name === 'writeFileSync') {
            real(args[0], args[1].slice(0, 20));
            look();
          }
          real(...args);
          look();
        });
      }
      // A newer run, an older one in its place, and a row that comes back.
      for (const [index, values] of [
        { a: run(20), b: run(20) },
        { a: run(10) },
        { a: run(30), c: run(30) },
      ].entries()) {
        const before = list.rows();
        list.enter(40 + index * 10, values);
        const after = list.rows();
        assert.ok(seen.length >= 2);
        for (const rows of seen.splice(0)) {
          for (const name of ['a', 'b', 'c']) {
            assert.ok([before, after].some((held) => String(held.get(name)) === String(rows.get(name))), name);
          }
        }
      }
      t.mock.restoreAll();
    });

    test('a reader reads again when a call replaces an entry before it has read it', (t) => {
      const list = repository(t, kind);
      list.enter(5, { a: run(4) });
      const [old] = list.entries();
      for (const name of ['readFileSync', 'readdirSync']) {
        const real = fs[name];
        let isReplaced = false;
        t.mock.method(fs, name, (...args) => {
          const found = name === 'readdirSync' ? real(...args) : undefined;
          if (!isReplaced && String(args[0]).startsWith(folderOf(list.file))) {
            isReplaced = true;
            list.enter(name === 'readFileSync' ? 21 : 31, { a: run(name === 'readFileSync' ? 20 : 30) });
          }
          return found ?? real(...args);
        });
        assert.deepEqual(list.rows().get('a'), run(name === 'readFileSync' ? 20 : 30));
        t.mock.restoreAll();
      }
      assert.ok(!list.entries().includes(old));
      // One that never can be read is an error, no endless reading.
      fs.symlinkSync('nowhere', path.join(folderOf(list.file), old));
      assert.throws(() => list.rows(), /cannot be read/);
    });

    test('a file in place of the folder holds no entries, and another read error is named at once', (t) => {
      const list = repository(t, kind);
      const folder = folderOf(list.file);
      fs.writeFileSync(folder, 'x\n');
      assert.equal(readList(form, list.file), fs.readFileSync(list.file, 'utf8'));
      fs.rmSync(folder);
      fs.mkdirSync(path.join(folder, '20260124T080000Z-00000000.csv'), { recursive: true });
      const { mock } = t.mock.method(fs, 'readdirSync');
      assert.throws(() => list.rows(), { code: 'EISDIR' });
      assert.equal(mock.callCount(), 1);
      t.mock.restoreAll();
    });

    test('a newer failure stays, and an ignored time with it', (t) => {
      const prepare = (list) => {
        list.branch('one', () => list.enter(21, { a: run(20, true, UNTIL) }));
        list.branch('two', () => list.enter(11, { a: run(10) }));
      };
      inBothOrders(t, prepare, (rows) => assert.deepEqual(rows.get('a'), run(20, true, UNTIL)));
    });

    test('a newer good run takes the ignored time back, and so does a call by hand', (t) => {
      const prepare = (list) => {
        list.branch('one', () => list.enter(11, { a: run(10, true, UNTIL) }));
        list.branch('two', () => list.enter(21, { a: run(20) }));
      };
      inBothOrders(t, prepare, (rows) => assert.deepEqual(rows.get('a'), run(20)));
      const list = repository(t, kind);
      list.enter(11, { a: run(10, true, UNTIL) });
      list.enter(12, { a: run(10, true) });
      assert.deepEqual(list.rows().get('a'), run(10, true));
    });

    test('two branches that set an ignored time again merge', (t) => {
      const prepare = (list) => {
        list.enter(2, { a: run(1, true, UNTIL) });
        list.commit();
        for (const [name, minutes] of [
          ['one', 10],
          ['two', 20],
        ]) {
          list.branch(
            name,
            () => list.enter(minutes, { a: run(1, true) }),
            () => list.enter(minutes + 1, { a: run(1, true, UNTIL) }),
          );
        }
      };
      inBothOrders(t, prepare, (rows) => assert.deepEqual(rows.get('a'), run(1, true, UNTIL)));
    });

    test('the ignored time of the CSV file holds when it is taken back and set again', (t) => {
      const list = repository(t, kind);
      const text = fs.readFileSync(list.file, 'utf8');
      fs.writeFileSync(list.file, text.replace(`a,${run(0)}`, `a,${run(0, true, UNTIL)}`));
      list.enter(5, { a: run(0, true), d: run(4) });
      assert.deepEqual(list.rows().get('a'), run(0, true));
      list.enter(6, { a: run(0, true, UNTIL) });
      assert.deepEqual(list.rows().get('a'), run(0, true, UNTIL));
      assert.equal(list.entries().length, 2);
      // Once no entry says something else, the one that repeats the CSV file goes.
      list.enter(8, { d: run(7) });
      list.enter(10, { d: run(9) });
      assert.deepEqual([list.rows().get('a'), list.entries().length], [run(0, true, UNTIL), 1]);
    });

    test('a newer run of the CSV file counts once its row was removed and added anew', (t) => {
      const list = repository(t, kind);
      list.enter(5, { a: undefined });
      list.enter(6, { a: form.never });
      const text = fs.readFileSync(list.file, 'utf8');
      fs.writeFileSync(list.file, text.replace(`a,${run(0)}`, `a,${run(40)}`));
      assert.deepEqual(list.rows().get('a'), run(40));
    });

    test('a row one branch removes stays gone when another one renews it, until it is added anew', (t) => {
      const prepare = (list) => {
        list.branch('one', () => list.enter(5, { a: undefined }));
        list.branch('two', () => list.enter(11, { a: run(10, true, UNTIL) }));
      };
      inBothOrders(t, prepare, (rows, list) => {
        assert.deepEqual([...rows.keys()], ['b', 'c']);
        for (const [index, row] of [form.never, form.never.with(-1, UNTIL), run(20)].entries()) {
          list.enter(30 + index * 10, { a: row });
          assert.deepEqual(list.rows().get('a'), row);
          list.enter(35 + index * 10, { a: undefined });
          assert.deepEqual([...list.rows().keys()], ['b', 'c']);
        }
      });
    });

    test('the CSV file never changes, and a call without a change writes nothing', (t) => {
      const list = repository(t, kind);
      const before = fs.readFileSync(list.file, 'utf8');
      list.enter(1, {});
      assert.deepEqual(list.entries(), []);
      list.enter(5, { a: run(4), d: form.never, c: undefined });
      assert.deepEqual([...list.rows().keys()], ['a', 'b', 'd']);
      assert.equal(fs.readFileSync(list.file, 'utf8'), before);
      assert.equal(list.entries().length, 1);
    });

    test('a row may lose its run or get an older one', (t) => {
      const list = repository(t, kind);
      list.enter(5, { a: form.never, b: run(-10) });
      assert.deepEqual([list.rows().get('a'), list.rows().get('b')], [form.never, run(-10)]);
    });

    test('a call removes at most a few entries no row needs', (t) => {
      const list = repository(t, kind);
      fs.mkdirSync(folderOf(list.file));
      const enter = (minutes) => {
        const name = `${iso(minutes).slice(0, 19).replace(/[-:]/g, '')}Z-00000000.csv`;
        fs.writeFileSync(path.join(folderOf(list.file), name), `${lineOf(form, '00000000', 'a', run(minutes))}\n`);
      };
      for (let minutes = 0; minutes < 30; minutes += 1) enter(minutes);
      list.enter(41, { a: run(40) });
      assert.equal(list.entries().length, 31 - TIDIED);
      // git could take one with a long line for a renamed file.
      const name = 'x'.repeat(PIECES);
      const counts = [42, 43, 44, 45].map((minutes) => {
        list.enter(minutes, { [name]: run(minutes) });
        return list.entries().length;
      });
      assert.deepEqual(counts, [12, 3, 4, 5]);
    });

    test('the list at a commit is the one of its files', (t) => {
      const list = repository(t, kind);
      const first = readList(form, list.file);
      list.enter(5, { a: run(4), d: run(3) });
      list.enter(6, { b: run(5) });
      list.commit();
      for (const setting of ['grep.lineNumber', 'grep.column', 'grep.fullName']) list.git('config', setting, 'true');
      assert.equal(listAt(form, list.git, 'HEAD', LIST), readList(form, list.file));
      assert.equal(listAt(form, list.git, 'HEAD~1', LIST), first);
      list.git('rm', '-q', '-r', 'docs');
      list.commit();
      assert.equal(listAt(form, list.git, 'HEAD', LIST), '');
    });

    test('an entry nobody can read is an error, and of a list of the past only its rows count', (t) => {
      const list = repository(t, kind);
      list.enter(5, { a: run(4) });
      const name = '20260124T080600Z-00000000.csv';
      const [five, six] = [5, 6].map((minutes) => lineOf(form, '00000000', 'b', run(minutes)));
      const gone = lineOf(form, '00000000', 'b', [...form.never.slice(0, -1), 'gone']);
      for (const [file, lines, held] of [
        ['other.csv', [five], run(5)],
        // Its time is no time.
        ['20260132T080600Z-00000000.csv', [five], run(5)],
        [name, ['x'], run(0)],
        [name, ['x', five], run(5)],
        [name, [five, six], run(6)],
        [name, [six, five], run(6)],
        [name, ['x', gone], run(0)],
      ]) {
        const place = path.join(folderOf(list.file), file);
        fs.writeFileSync(place, `${lines.join('\n')}\n`);
        list.commit();
        assert.throws(() => readList(form, list.file), new RegExp(file));
        assert.throws(() => listAt(form, list.git, 'HEAD', LIST), new RegExp(file));
        const past = rowsIn(form, listAt(form, list.git, 'HEAD', LIST, { isPast: true }));
        fs.rmSync(place);
        assert.deepEqual(past, new Map([...list.rows(), ['b', held]]), lines.join());
      }
      // The first second of the time is a time.
      fs.writeFileSync(path.join(folderOf(list.file), '19700101T000000Z-00000000.csv'), `${five}\n`);
      list.commit();
      assert.equal(listAt(form, list.git, 'HEAD', LIST, { isPast: true }), readList(form, list.file));
    });

    test('an empty entry changes nothing, and another error of git stays one', (t) => {
      const list = repository(t, kind);
      const text = readList(form, list.file);
      fs.mkdirSync(folderOf(list.file));
      fs.writeFileSync(path.join(folderOf(list.file), '20260124T080600Z-00000000.csv'), '');
      list.commit();
      assert.equal(readList(form, list.file), text);
      for (const isPast of [false, true]) assert.equal(listAt(form, list.git, 'HEAD', LIST, { isPast }), text);
      const git = (...args) => list.git(...args, ...(args[0] === 'grep' ? ['/outside'] : []));
      assert.throws(() => listAt(form, git, 'HEAD', LIST), { status: 128 });
    });
  });
}

const entry = (minutes, form, rows, mark = '00000000') => {
  const name = `${iso(minutes).slice(0, 19).replace(/[-:]/g, '')}Z-${mark}.csv`;
  return [
    name,
    `${Object.entries(rows)
      .map(([row, values]) => lineOf(form, mark, row, values))
      .join('\n')}\n`,
  ];
};
const [{ run: ran }, { run: timed }] = KINDS;

test('a line has the mark first and the name last', () => {
  const line = lineOf(TESTS, '0a1b2c3d', 'a', ran(5, false, UNTIL));
  assert.equal(line, `0a1b2c3d,2026-01-24T08:05:00Z,1.0,4,pass,${UNTIL},a`);
  assert.equal(csvLineOf(TESTS, line), `a,2026-01-24T08:05:00Z,1.0,4,pass,${UNTIL}`);
  assert.equal(lineOf(TIMES, '0a1b2c3d', 'GET /a', timed(5)), '0a1b2c3d,2026-01-24T08:05:00.000Z,7.0,,GET /a');
  assert.equal(csvLineOf(TESTS, 'a,0,0,0,,'), 'a,0,0,0,,');
});

test('of two runs of one time the worse one stays, and one of a clock that is ahead counts as none', () => {
  const text = `${TESTS.header}\n`;
  const [good, bad] = [entry(2, TESTS, { a: ran(1) }, '00000001'), entry(2, TESTS, { a: ran(1, true) }, '00000002')];
  assert.equal(mergedText(TESTS, text, new Map([good, bad])), `${text}a,${ran(1, true)}\n`);
  const slow = [90, 8].map((ms, index) => entry(2, TIMES, { a: [`${ms}.0`, iso(1), ''] }, `0000000${index}`));
  assert.equal(mergedText(TIMES, `${TIMES.header}\n`, new Map(slow)), `${TIMES.header}\na,90.0,${iso(1)},\n`);
  assert.equal(
    mergedText(TESTS, `${text}a,${ran(0)}\n`, new Map([entry(1, TESTS, { a: ran(60) })])),
    `${text}a,${ran(0)}\n`,
  );
});

test('a row keeps its own columns, and its maximum decides whether a run ends its ignoring', () => {
  const files = new Map([entry(2, TIMES, { a: ['750.0', iso(1), ''], b: ['750.0', iso(1), ''], c: ['60.0', iso(1), ''] })]);
  const list = (...rows) => `${[TIMES.header, ...rows].join('\n')}\n`;
  const old = `5.0,${iso(0)},${UNTIL}`;
  assert.equal(
    mergedText(TIMES, list(`a,${old},750,waits`, `b,${old},749,waits`, `c,${old},50,`), files),
    list(`a,750.0,${iso(1)},,750,waits`, `b,750.0,${iso(1)},${UNTIL},749,waits`, `c,60.0,${iso(1)},${UNTIL},50,`),
  );
});

test('refuses an entry of another form or name and a row twice in one', () => {
  const [name, line] = entry(1, TESTS, { a: ran(1) });
  for (const [file, text] of [
    ['other.csv', line],
    ['20260230T000000Z-00000000.csv', line],
    [name, 'a,b\n'],
    [name, entry(1, TIMES, { a: timed(1) })[1]],
    [name, line + line],
  ]) {
    assert.throws(() => mergedText(TESTS, `${TESTS.header}\n`, new Map([[file, text]])), new RegExp(file));
  }
});

test('leaves every line no entry names as it is, and at its place', () => {
  const text = `${TESTS.header}\n\nx,1\na,${ran(0).slice(0, 4)}\n\nb,0,0,0,\nb,0,0,0,\n`;
  assert.equal(mergedText(TESTS, text, new Map()), text);
  const files = new Map([entry(2, TESTS, { a: ran(1), b: ran(1), c: ran(1) })]);
  const run = ran(1).join(',');
  assert.equal(mergedText(TESTS, text, files), `${TESTS.header}\n\nx,1\na,${run}\n\nb,${run}\nc,${run}\n`);
});

test('git ignores no entry, and every name of the two lists keeps its line short', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entries-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(root, '.gitignore'));
  for (const [form, list] of [
    [TESTS, 'docs/test-results.csv'],
    [TIMES, 'docs/response-times.csv'],
  ]) {
    const file = `${folderOf(list)}/20260124T080000Z-00000000.csv`;
    // Exit code 1: no rule ignores it.
    assert.throws(() => execFileSync('git', ['check-ignore', '-q', file], { cwd: root }), { status: 1 }, file);
    for (const [name, values] of rowsIn(form, readList(form, path.join(ROOT, list)))) {
      assert.ok(Buffer.byteLength(lineOf(form, '00000000', name, values.with(-1, ''))) + 1 < PIECES, name);
    }
  }
});
