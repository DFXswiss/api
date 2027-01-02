'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const check = require('./check');
const { SOURCE, defaultMaximum, readMaxima } = require('./maximum');
const { HEADER, ROOT } = require('./update');

const { MAX_AGE_HOURS, main, report } = check;
const NOW = Date.parse('2026-01-31T12:00:00.000Z');
const MAX = defaultMaximum();
// No test here depends on the maxima the code holds: each has a table of its own, by default an empty one.
const maximaOf = (...entries) => ({ defaultMs: MAX, endpoints: new Map(entries) });
const judge = (text, endpoints, now, before, options) =>
  check.judge(text, endpoints, now, before, { maxima: maximaOf(), ...options });
const sourceOf = (table = '{}') =>
  `export const DEFAULT_MAX_RESPONSE_MS = ${MAX};\nexport const ENDPOINT_MAX_RESPONSE_MS: Record<string, number> = ${table};\n`;
const ago = (ms) => new Date(NOW - ms).toISOString();
const LIMIT = MAX_AGE_HOURS * 3_600_000;
const csv = (...rows) => `${[HEADER, ...rows.map((row) => `${row},,${MAX},`)].join('\n')}\n`;
const dueOf = (text, endpoints = ['GET /a']) =>
  judge(text, endpoints, NOW).due.map((entry) => `${entry.endpoint} ${entry.reason}`);

test('passes a value of up to 72 hours, to the millisecond', () => {
  assert.equal(MAX_AGE_HOURS, 72);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(0)}`)), []);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(LIMIT)}`)), []);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(LIMIT + 1)}`)), ['GET /a old']);
});

test('is red for a missing row, a missing value and a time in the future', () => {
  assert.deepEqual(dueOf(csv()), ['GET /a row']);
  assert.deepEqual(dueOf(csv('GET /a,0,0')), ['GET /a value']);
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(-1)}`)), ['GET /a future']);
});

test('is red for a row nobody can read', () => {
  for (const row of [
    `GET /a,,${ago(0)}`,
    'GET /a,18.0,',
    'GET /a,,',
    'GET /a,18.0,0',
    `GET /a,0,${ago(0)}`,
    `GET /a,18,${ago(0)}`,
    `GET /a,-1.0,${ago(0)}`,
    'GET /a,18.0,2026-01-31',
    'GET /a,18.0,2026-01-32T00:00:00.000Z',
    `GET /a,18.0,${ago(0)},x`,
    'GET /a',
    `GET /a,18.0,${ago(0)}\nGET /a,18.0,${ago(0)}`,
    `GET /a,18.0,${ago(0)}\r`,
  ]) {
    assert.deepEqual(dueOf(csv(row)), ['GET /a unreadable'], row);
  }
});

test('is red for every endpoint when the file has another header or is cut', () => {
  const whole = csv(`GET /a,18.0,${ago(0)}`, `GET /b,18.0,${ago(0)}`);
  for (const text of ['', whole.replace(HEADER, 'endpoint,ms'), whole.slice(0, -1)]) {
    assert.deepEqual(dueOf(text, ['GET /a', 'GET /b']), ['GET /a unreadable', 'GET /b unreadable'], text);
    // Also when the change touches no endpoint.
    assert.deepEqual(
      judge(text, [], NOW).maximum.map(({ name }) => name),
      ['the file'],
    );
  }
});

// What the report says about the maxima of the rows `rows` below the header, beside a right row of every other endpoint
// of the code. The change touches none of them.
const wrongOf = (rows, maxima = maximaOf()) => {
  const all = ['GET /a', 'GET /b', 'ANY /*', 'WAITED /*'];
  const others = all
    .filter((name) => !rows.some((row) => row.startsWith(`${name},`)))
    .map((name) => `${name},18.0,${ago(0)},,${maxima.endpoints.get(name) ?? MAX},why`);
  const result = judge(`${[HEADER, ...rows, ...others].join('\n')}\n`, [], NOW, undefined, { maxima, all });
  return result.maximum.map(({ name, problem }) => `${name}: ${problem}`);
};

test('is red for a row without a maximum, with no positive whole number, or above the default without a reason', () => {
  const row = (own) => `GET /a,18.0,${ago(0)},,${own}`;
  assert.deepEqual(wrongOf([row(`${MAX},`)]), []);
  assert.deepEqual(wrongOf([row(',')]), ['GET /a: no maximum response time (max_ms)']);
  assert.deepEqual(wrongOf([`GET /a,18.0,${ago(0)},`]), ['GET /a: no maximum response time (max_ms)']);
  for (const max of ['0', '-5', '1.5', 'x', '0500']) assert.match(wrongOf([row(`${max},why`)])[0], /is not a positive whole/, max);

  const maxima = maximaOf(['GET /a', MAX + 1]);
  assert.deepEqual(wrongOf([row(`${MAX + 1},waits by its nature`)], maxima), []);
  for (const reason of ['', '  ']) {
    assert.deepEqual(wrongOf([row(`${MAX + 1},${reason}`)], maxima), [
      `GET /a: a maximum of ${MAX + 1} ms, above the default of ${MAX} ms, without a reason (max_reason)`,
    ]);
  }
  // The file knows no quotes, so a comma in a reason is an error and no lost half of it.
  assert.match(wrongOf([row(`${MAX + 1},"one, two"`)], maxima)[0], /a reason holds no comma/);
  assert.match(wrongOf([row(`${MAX + 1},"one"`)], maxima)[0], /a quote/);

  // The message names it, also for an endpoint the change does not touch.
  const result = judge(`${HEADER}\n${row(',')}\n`, ['GET /b'], NOW, undefined, { all: ['GET /a', 'GET /b'] });
  const lines = report(result).split('\n');
  assert.equal(lines[0], '1 of 1 endpoints due (1 without a row); 0 over maximum; 1 with a wrong maximum; 0 ignored');
  assert.ok(lines.includes('- GET /a: no maximum response time (max_ms)'));
});

test('judges the maximum of every row, also of an endpoint the code does not have', () => {
  const row = (own) => `GET /gone,18.0,${ago(0)},,${own}`;
  assert.deepEqual(wrongOf([row(`${MAX},`)]), []);
  assert.deepEqual(wrongOf([row(`${MAX + 1},waits by its nature`)]), []);
  assert.deepEqual(wrongOf([row(`${MAX + 1},`)]), [
    `GET /gone: a maximum of ${MAX + 1} ms, above the default of ${MAX} ms, without a reason (max_reason)`,
  ]);
  assert.deepEqual(wrongOf([row(',')]), ['GET /gone: no maximum response time (max_ms)']);
  assert.match(wrongOf([''])[0], /^an empty line: not the columns/);
  // Each of two rows of one name.
  assert.equal(wrongOf([row(','), row(`${MAX + 1},`)]).length, 2);
});

test('is red for an endpoint without a row, also when the change does not touch it', () => {
  const text = csv(`GET /b,18.0,${ago(0)}`);
  const all = ['GET /a', 'GET /b'];
  const untouched = judge(text, ['GET /b'], NOW, () => 0, { all });
  assert.deepEqual(untouched.due, []);
  assert.deepEqual(untouched.maximum, [{ name: 'GET /a', problem: 'no row, so no maximum response time (max_ms)' }]);
  // One that is judged is due for it, and named once.
  const judged = judge(text, all, NOW, undefined, { all });
  assert.deepEqual([judged.due.map(({ reason }) => reason), judged.maximum], [['row'], []]);
});

test('is red for a maximum no timer of Node.js can keep, also when the table agrees', () => {
  const row = (max) => `GET /a,18.0,${ago(0)},,${max},waits`;
  assert.deepEqual(wrongOf([row(2147483647)], maximaOf(['GET /a', 2147483647])), []);
  for (const max of ['2147483648', '9'.repeat(400)]) {
    assert.deepEqual(wrongOf([row(max)], maximaOf(['GET /a', Number(max)])), [
      `GET /a: the maximum ${max} is above 2147483647 ms, the longest delay of a Node.js timer`,
    ]);
  }
});

test('is red when the process keeps to another maximum than the row names', () => {
  const row = (name, own) => `${name},18.0,${ago(0)},,${own}`;
  const with800 = maximaOf(['GET /a', 800]);
  assert.deepEqual(wrongOf([row('GET /a', '800,waits')], with800), []);
  assert.deepEqual(wrongOf([row('GET /a', `${MAX},`)], with800), [
    `GET /a: a maximum of ${MAX} ms, but the process keeps to 800 ms (${SOURCE})`,
  ]);
  assert.match(wrongOf([row('GET /a', '800,waits')])[0], new RegExp(`the process keeps to ${MAX} ms`));
  assert.match(wrongOf([row('GET /a', '50,')])[0], new RegExp(`the process keeps to ${MAX} ms`));

  // What this process forwards has no deadline here, so its row alone holds the maximum.
  assert.deepEqual(wrongOf([row('ANY /*', '800,waits')]), []);
  assert.deepEqual(wrongOf([row('WAITED /*', '800,waits')]), []);
  for (const name of ['ANY /*', 'WAITED /*', 'GET /gone', 'HEAD /a']) {
    assert.deepEqual(wrongOf([], maximaOf([name, 800])), [`${name}: ${SOURCE} names it, but this process answers no such endpoint itself`]);
  }
});

test('reads the maxima from the source, and fails loudly when it cannot', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const read = (text) => {
    fs.mkdirSync(path.dirname(path.join(root, SOURCE)), { recursive: true });
    fs.writeFileSync(path.join(root, SOURCE), text);
    return readMaxima(root);
  };

  assert.throws(() => readMaxima(root), /ENOENT/);
  assert.deepEqual(read(sourceOf()), maximaOf());
  const two = sourceOf("{\n  // waits by its nature\n  'GET /version': 800,\n  'GET /': 50, // short\n}");
  assert.deepEqual(read(two), maximaOf(['GET /version', 800], ['GET /', 50]));
  assert.throws(() => read(sourceOf().replace('DEFAULT_MAX_RESPONSE_MS =', 'OTHER =')), /has no DEFAULT_MAX_RESPONSE_MS/);
  assert.throws(() => read(sourceOf().replace('ENDPOINT_MAX_RESPONSE_MS:', 'OTHER:')), /has no ENDPOINT_MAX_RESPONSE_MS/);
  for (const line of ["  'GET /': 8 * 100,", "  'GET /': 800, 'GET /version': 800,", '  ...more,']) {
    assert.throws(() => read(sourceOf(`{\n${line}\n}`)), /cannot read an entry/, line);
  }

  // The source of this repository has that form, whatever its table holds.
  const own = readMaxima(ROOT);
  assert.equal(own.defaultMs, MAX);
  assert.ok(own.endpoints instanceof Map);
});

test('ignores the row of an endpoint the code no longer has', () => {
  assert.deepEqual(dueOf(csv(`GET /a,18.0,${ago(0)}`, 'GET /gone,0,0')), []);
});

test('names every value over the maximum of its row, also an old one, and is not red for it', () => {
  const text = csv(`GET /a,${MAX}.0,${ago(0)}`, `GET /b,${MAX}.1,${ago(0)}`, `GET /c,5000.0,${ago(LIMIT + 1)}`);
  const result = judge(text, ['GET /a', 'GET /b', 'GET /c'], NOW);
  const lines = report(result).split('\n');

  assert.equal(lines[0], '1 of 3 endpoints due (1 older than 72 h); 2 over maximum; 0 ignored');
  assert.ok(lines.includes(`- GET /b: ${MAX}.1 ms (maximum ${MAX} ms), measured at ${ago(0)}`));
  assert.ok(lines.includes(`- GET /c: 5000.0 ms (maximum ${MAX} ms), measured at ${ago(LIMIT + 1)}`));
  assert.ok(lines.includes('- GET /c: older than 72 h'));
  assert.ok(!lines.some((line) => line.startsWith('- GET /a')));

  // The same value is within one maximum and over another.
  const own = [`GET /a,750.0,${ago(0)},,750,waits`, `GET /b,750.0,${ago(0)},,749,waits`, `GET /c,60.0,${ago(0)},,50,`];
  const { over } = judge(`${[HEADER, ...own].join('\n')}\n`, ['GET /a', 'GET /b', 'GET /c'], NOW);
  assert.deepEqual(
    over.map(({ endpoint, max }) => [endpoint, max]),
    [
      ['GET /b', 749],
      ['GET /c', 50],
    ],
  );
});

test('judges a change by what it touches: every such value is newer than the one of the base', () => {
  const before = (endpoint) => (endpoint === 'GET /a' ? NOW - 1000 : 0);
  const due = (row) => judge(csv(row), ['GET /a'], NOW, before).due.map((entry) => entry.reason);
  assert.deepEqual(due(`GET /a,18.0,${ago(999)}`), []);
  assert.deepEqual(due(`GET /a,18.0,${ago(1000)}`), ['same']);
  assert.deepEqual(due('GET /a,0,0'), ['value']);

  // Whatever its age, and another row does not matter.
  const old = judge(csv(`GET /b,18.0,${ago(LIMIT + 1)}`, 'GET /a,0,0'), ['GET /b'], NOW, before);
  assert.deepEqual(old.due, []);

  const lines = report({ ...old, central: ['src/config/x.ts'] }).split('\n');
  assert.equal(lines[0], '0 of 1 touched endpoints due; 0 over maximum; 0 ignored');
  assert.ok(lines.includes('- src/config/x.ts'));
});

const DAY = 86_400_000;
const ahead = (ms) => `${new Date(NOW + ms).toISOString().slice(0, 19)}Z`;
const list = (...rows) => `${[HEADER, ...rows.map((row) => `${row},${MAX},`)].join('\n')}\n`;

test('an ignored row holds nothing back, whatever its value, and the report names it with its value and time', () => {
  const [soon, late] = [ahead(1000), ahead(30 * DAY)];
  const text = list(`GET /a,5000.0,${ago(LIMIT + 1)},${late}`, `GET /b,0,0,${soon}`, `GET /c,5.0,${ago(0)},`);
  const endpoints = ['GET /a', 'GET /b', 'GET /c'];
  for (const before of [undefined, () => NOW - 1]) {
    const result = judge(text, endpoints, NOW, before);
    assert.deepEqual(result.due, []);
    const lines = report(result).split('\n');
    assert.equal(lines[0], `0 of 3 endpoints due; 1 over maximum; 2 ignored, the first until ${soon}`);
    assert.ok(lines.includes(`- GET /a: 5000.0 ms, measured at ${ago(LIMIT + 1)}, ignored until ${late}`));
    assert.ok(lines.includes(`- GET /b: not measured, ignored until ${soon}`));
  }

  // From its time on the row counts like every other one; a row nobody can read is never ignored.
  assert.deepEqual(dueOf(list(`GET /a,0,0,${ago(0).replace('.000', '')}`)), ['GET /a value']);
  for (const rows of [[`GET /a,x,0,${soon}`], [`GET /a,0,0,${soon}`, `GET /a,0,0,${soon}`]]) {
    const [message] = report(judge(list(...rows), ['GET /a'], NOW)).split('\n');
    assert.equal(message, '1 of 1 endpoints due (1 unreadable); 0 over maximum; 0 ignored');
  }
});

test('names a wrong time, also in a current row the change does not touch, and ignores nothing for it', () => {
  for (const [until, problem] of [
    [ahead(30 * DAY + 1000), 'is more than 30 days ahead'],
    ['soon', 'is no time like 2027-01-10T00:00:00Z'],
  ]) {
    const text = list(`GET /a,18.0,${ago(0)},${until}`, `GET /b,0,0,${until}`);
    const lines = report(judge(text, ['GET /b'], NOW)).split('\n');
    assert.equal(
      lines[0],
      '1 of 1 endpoints due (1 not measured); 0 over maximum; 0 ignored; 2 with a wrong ignored_until',
    );
    assert.ok(lines.includes(`- GET /a: ignored_until ${problem}: ${until}`));
  }
});

test('reads the value of a row without the last columns, which is red for its missing maximum alone', () => {
  for (const row of [`GET /a,18.0,${ago(0)}`, `GET /a,18.0,${ago(0)},`]) {
    const { due, maximum } = judge(`${HEADER}\n${row}\n`, ['GET /a'], NOW);
    assert.deepEqual([due.length, maximum.length], [0, 1], row);
  }
});

test('keeps the message within 140 characters with every reason of a release', () => {
  const due = ['row', 'value', 'unreadable', 'future', 'old'].flatMap((reason) =>
    Array(999).fill({ endpoint: 'GET /a', reason }),
  );
  const all = { endpoints: Array(9999), due, over: due, maximum: [], rows: new Map() };
  const [message] = report({ ...all, ignored: new Map(), wrong: [] }).split('\n');
  assert.ok(message.length <= 140, message);

  // With ignored rows and wrong times as well it leaves out the reasons, which the list below names.
  const until = ahead(DAY);
  const names = Array.from({ length: 999 }, (_, index) => `GET /${index}`);
  const wrong = names.map((name) => ({ name, problem: 'x' }));
  const most = {
    ...all,
    central: [],
    rows: new Map(names.map((name) => [name, [[name, '0', '0', until]]])),
    ignored: new Map(names.map((name) => [name, until])),
    wrong,
  };
  const [short] = report(most).split('\n');
  assert.equal(
    short,
    `4995 of 9999 touched endpoints due; 4995 over maximum; 999 ignored, the first until ${until}; 999 with a wrong ignored_until`,
  );
  assert.ok(short.length <= 140, short);

  // With wrong maxima on top it leaves out what is ignored.
  const [shortest] = report({ ...most, maximum: wrong }).split('\n');
  assert.equal(shortest, '4995 of 9999 touched endpoints due; 4995 over maximum; 999 with a wrong maximum');
});

test('reads the file and the routes below --root, and says so when it cannot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const run = (...args) => {
    const lines = [];
    const code = main(args, { log: (line) => lines.push(line), now: NOW });
    return { code, text: lines.join('\n') };
  };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  try {
    assert.equal(run('--root', root).code, 2);

    write(
      'src/listed-route/allowlist.ts',
      `export const CACHE_PREFIXES = ['/v1/asset'];
       export const EXACT_GET_PATHS = ['/'];
       export const DERIVED_GET_PATHS = ['/v1/asset/status'];
       export const PREFLIGHT_PREFIXES = ['/v1/asset'];
       export const QUERY_GET_TARGETS = [];`,
    );
    write('src/wallet-login-metrics/wallet-login-metrics.controller.ts', `@Controller('v1/records')`);
    const unread = run('--root', root);
    assert.equal(unread.code, 2);
    assert.match(unread.text, /^not judged: .*maxima[^]*response-time\.ts/);
    write(SOURCE, sourceOf());
    const missing = run('--root', root);
    assert.equal(missing.code, 1);
    // Three listed paths with a preflight each, the exact path, the two of the login records, the two forwarded groups
    // and the wait.
    assert.match(missing.text, /^12 of 12 endpoints due \(12 without a row\); 0 over maximum; 0 ignored\n/);
    const names = run('--root', root, '--due').text.split('\n');
    assert.equal(names.length, 12);

    const value = `18.0,${ago(0)}`;
    write('docs/response-times.csv', csv(...names.map((name) => `${name},${value}`)));
    assert.equal(run('--root', root).code, 0);
    assert.deepEqual(run('--root', root, '--due'), { code: 0, text: '' });
    write('docs/response-times.csv', list(...names.map((name) => `${name},${value},soon`)));
    assert.equal(run('--root', root).code, 1);
    // A current list with one wrong maximum is red for that alone.
    write('docs/response-times.csv', csv(...names.map((name) => `${name},${value}`)).replace(`,,${MAX},`, ',,,'));
    const wrong = run('--root', root);
    assert.equal(wrong.code, 1);
    assert.match(wrong.text, /^0 of 12 endpoints due; 0 over maximum; 1 with a wrong maximum; 0 ignored\n/);

    // A higher maximum passes with its reason while the table of the code has the same one, and only then.
    const higher = csv(...names.map((name) => `${name},${value}`)).replace(
      `GET /v1/asset,${value},,${MAX},`,
      `GET /v1/asset,${value},,${MAX + 300},waits by its nature`,
    );
    assert.ok(higher.includes('waits by its nature'));
    write('docs/response-times.csv', higher);
    for (const [ms, code] of [[MAX + 300, 0], [MAX + 400, 1]]) {
      write(SOURCE, sourceOf(`{\n  'GET /v1/asset': ${ms},\n}`));
      assert.equal(run('--root', root).code, code, String(ms));
    }
    write(SOURCE, sourceOf());
    assert.match(run('--root', root).text, /- GET \/v1\/asset: a maximum of \d+ ms, but the process keeps to \d+ ms/);

    // An entry beside the list renews its row.
    write('docs/response-times.csv', csv(...names.map((name) => `${name},18.0,${ago(LIMIT + 1)}`)));
    const entry = names.slice(1).map((name) => `0000000a,${ago(0)},18.0,,${name}\n`);
    write('docs/response-times/20260131T120000Z-0000000a.csv', entry.join(''));
    assert.deepEqual(run('--root', root, '--due'), { code: 0, text: names[0] });

    for (const args of [['--root'], ['--base'], ['--base', '', '--root', root], ['--all'], ['--due', 'x']]) assert.equal(run(...args).code, 2, args.join(' '));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The list of this repository with `records` entered as update.js enters them, judged as a release judges it: what is
// over the maximum of its row, and how many of the records that were not taken were.
function overWith(...records) {
  const { FILE, formatCsv, parseRecords, readRows, renew } = require('./update');
  const { listEndpoints } = require('./routes');
  const now = Date.now();
  const lines = records.map((record, index) => `response-time ${new Date(now - 1000 + index).toISOString()} ${record}`);
  const endpoints = listEndpoints(ROOT);
  // Each row with its maximum and without its last value, so that a record replaces it whenever that was measured.
  const list = new Map([...readRows(FILE)].map(([name, row]) => [name, { ...row, duration: '', measuredAt: '' }]));
  const { rows, skipped } = renew(list, endpoints, parseRecords(lines.join('\n')), now);
  const result = check.judge(formatCsv(rows), endpoints, now, undefined, { maxima: readMaxima(ROOT) });
  assert.deepEqual(result.maximum, []);
  return { over: result.over.map(({ endpoint, duration, max }) => `${endpoint} ${duration} of ${max}`), slow: skipped.slow };
}

test('judges a forwarded request that waited for the backend under its own row, and every other one under the default', () => {
  const { FILE, readRows } = require('./update');
  const rows = readRows(FILE);
  const [forwarded, waited] = ['ANY /*', 'WAITED /*'].map((name) => rows.get(name));
  // What is forwarded keeps the default; the wait alone has a maximum of its own, with its reason.
  assert.deepEqual([forwarded.max, forwarded.reason], [String(MAX), '']);
  const wait = Number(waited.max);
  assert.ok(wait > MAX && waited.reason.trim(), `${waited.max},${waited.reason}`);

  // A request that waited may take up to the maximum of its row.
  assert.deepEqual(overWith(`${wait}.000ms 200 WAITED /*`, `${MAX}.000ms 200 ANY /*`), { over: [], slow: 0 });
  assert.deepEqual(overWith(`${wait}.001ms 200 WAITED /*`).over, [`WAITED /* ${wait}.1 of ${wait}`]);
  // One that did not wait is named from the default on, however long a waiting one may take.
  assert.deepEqual(overWith(`${MAX}.001ms 200 ANY /*`).over, [`ANY /* ${MAX}.1 of ${MAX}`]);
  assert.deepEqual(overWith(`${wait}.000ms 200 ANY /*`, `${wait}.000ms 200 WAITED /*`).over, [`ANY /* ${wait}.0 of ${MAX}`]);
  // Also one the list does not take: a failed one counts by the row its record names.
  assert.equal(overWith(`${MAX + 100}.000ms 503 ANY /*`, `${wait}.000ms 503 WAITED /*`).slow, 1);
  assert.equal(overWith(`${wait + 1}.000ms 503 WAITED /*`).slow, 1);
});

test('judges a release without an installed package, as the job Release source branch runs it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    for (const name of ['scripts', 'src', 'docs']) {
      fs.cpSync(path.join(__dirname, '..', '..', name), path.join(root, name), { recursive: true });
    }
    const { stdout, stderr } = spawnSync(process.execPath, [path.join(root, 'scripts/response-times/check.js')], { encoding: 'utf8' });
    assert.match(stdout, /^\d+ of \d+ endpoints due/, stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
