'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { describe, test } = require('node:test');
const { defaultMaximum } = require('./maximum');
const { listEndpoints } = require('./routes');
const {
  FILE,
  HEADER,
  ROOT,
  byPath,
  formatCsv,
  formatDuration,
  main,
  parseCsv,
  parseRecords,
  readRows,
  renew,
  summarize,
} = require('./update');

const RUNS = 'endpoint,duration_ms,measured_at,ignored_until';
const MAX = defaultMaximum();
const ENDPOINTS = ['POST /v1/b', 'GET /v1/b', 'GET /v1/a/{id}'];
const T1 = '2026-01-01T00:00:00.001Z';
const T2 = '2026-01-01T00:00:00.002Z';

const listOf = (file) => formatCsv(readRows(file));

// Runs the script on a file of its own and gives its content, output and exit code.
function run({ before, input, args, production, endpoints = ENDPOINTS }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  try {
    const file = path.join(directory, 'response-times.csv');
    const log = path.join(directory, 'requests.log');
    if (before !== undefined) fs.writeFileSync(file, before);
    if (input !== undefined) fs.writeFileSync(log, input);
    if (production !== undefined) fs.writeFileSync(path.join(directory, 'production-values.csv'), production);
    const output = [];
    const code = main([...(args ?? []), ...(input === undefined ? [] : [log])], {
      file,
      endpoints,
      log: (line) => output.push(line),
    });
    const text = fs.readdirSync(directory).some((name) => /^response-times/.test(name)) ? listOf(file) : undefined;
    return { code, output, text, own: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// Rows with the default maximum that are not ignored, the same ignored until `until`, and a list without maxima.
const csv = (...rows) => `${[HEADER, ...rows.map((row) => `${row},,${MAX},`)].join('\n')}\n`;
const ignoredTo = (until, text) => text.replaceAll(`,,${MAX},`, `,${until},${MAX},`);
const runs = (...rows) => `${[RUNS, ...rows.map((row) => `${row},`)].join('\n')}\n`;

describe('docs/response-times.csv', () => {
  test('has rows the script can read, and gives them in order', () => {
    // The measuring run adds a new row at the end of the file.
    parseCsv(fs.readFileSync(FILE, 'utf8'));
    const rows = readRows(FILE);
    const names = [...rows.keys()];

    assert.deepEqual(names, [...names].sort(byPath));
    assert.ok(listEndpoints(ROOT).length > 0);
    assert.match(summarize(rows), /^\d+ endpoints, \d+ measured, \d+ over their maximum$/);
    assert.equal(HEADER, `${RUNS},max_ms,max_reason`);
  });
});

describe('renewing the file', () => {
  test('gives every endpoint of the code a row, sorted by path and then by method, 0 without a record', () => {
    const { text, code } = run({});

    assert.equal(code, 0);
    assert.equal(text, csv('GET /v1/a/{id},0,0', 'GET /v1/b,0,0', 'POST /v1/b,0,0'));
  });

  test('replaces a row only with a newer record, whatever the order of the lines', () => {
    const before = csv(
      'GET /v1/a/{id},5.0,2026-01-01T00:00:00.001Z',
      'GET /v1/b,7.0,2026-01-01T00:00:00.002Z',
      'POST /v1/b,0,0',
    );
    const tie = [`response-time ${T2} 8.000ms 200 POST /v1/b`, `response-time ${T2} 8.500ms 200 POST /v1/b`];
    const { text } = run({
      before,
      input: [
        `response-time ${T2} 9.000ms 200 GET /v1/a/{id}`,
        `response-time ${T1} 8.000ms 200 GET /v1/a/{id}`,
        `response-time ${T1} 1.000ms 200 GET /v1/b`,
        ...tie,
      ].join('\n'),
    });

    assert.equal(text, csv(`GET /v1/a/{id},9.0,${T2}`, `GET /v1/b,7.0,${T2}`, `POST /v1/b,8.5,${T2}`));
    assert.match(run({ input: tie.reverse().join('\n') }).text, /POST \/v1\/b,8\.5,/);
  });

  test('keeps a row without a new record, adds a new endpoint and drops one the code no longer has', () => {
    const { text } = run({ before: csv(`GET /v1/b,7.0,${T1}`, `GET /v1/gone,3.0,${T1}`) });

    assert.equal(text, csv('GET /v1/a/{id},0,0', `GET /v1/b,7.0,${T1}`, 'POST /v1/b,0,0'));
  });

  test('never writes a path that is no endpoint of the code, and says how many records it left out', () => {
    const { text, output } = run({
      input: [
        `response-time ${T1} 1.0ms 200 GET /v1/a/12345`,
        `response-time ${T1} 1.0ms 401 GET /v1/b`,
        `response-time ${T1} 1.0ms 200 GET /v1/b aborted`,
        `response-time ${T1} 900.0ms 200 GET /v1/b stream`,
        `response-time ${T1} 1.0ms 304 POST /v1/b`,
        `response-time ${T2} 1.0ms 103 POST /v1/b`,
        `response-time ${T2} 1.0ms 600 POST /v1/b`,
        'response-time 2026-02-30T00:00:00.000Z 1.0ms 200 POST /v1/b',
        'response-time 9999-12-31T23:59:59.999Z 1.0ms 200 POST /v1/b',
      ].join('\n'),
    });

    assert.equal(text, csv('GET /v1/a/{id},0,0', 'GET /v1/b,0,0', `POST /v1/b,1.0,${T1}`));
    assert.deepEqual(output, [
      '3 endpoints, 1 measured, 0 over their maximum',
      '9 records read, not taken: 5 refused, failed, aborted or streamed, 1 without a row, 2 with a time that does not exist or is to come',
    ]);
  });

  test('says that it read no record when a file holds none', () => {
    const { output } = run({ input: 'started\n' });

    assert.match(output[1], /^0 records read/);
  });

  test('says how many requests it left out were over the maximum of their endpoint', () => {
    const input = [
      `response-time ${T1} ${MAX}.1ms 503 GET /v1/b`,
      `response-time ${T1} 750.0ms 200 GET /v1/b aborted`,
      `response-time ${T1} ${MAX}.0ms 503 GET /v1/b`,
      `response-time ${T1} 850.0ms 200 HEAD /v1/b`,
      `response-time ${T1} 850.0ms 503 HEAD /v1/b`,
      `response-time ${T1} 850.0ms 400 M-SEARCH unmatched`,
      `response-time ${T1} 900.0ms 200 GET /v1/b stream`,
    ].join('\n');
    const { text, output } = run({ input });
    // A HEAD request has the maximum of the GET, a request without an endpoint the default.
    const higher = `${HEADER}\nGET /v1/b,0,0,,850,waits by its nature\n`;
    assert.match(run({ before: higher, input }).output[2], /^1 of those not taken took longer/);

    assert.equal(text, csv('GET /v1/a/{id},0,0', 'GET /v1/b,0,0', 'POST /v1/b,0,0'));
    assert.deepEqual(output.slice(1), [
      '7 records read, not taken: 6 refused, failed, aborted or streamed, 1 without a row, 0 with a time that does not exist or is to come',
      '5 of those not taken took longer than the maximum of their endpoint, open streams not counted',
    ]);
  });

  const UNTIL = new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+/, '');

  test('a value within the maximum of its row ends the ignoring of the row, one over it leaves it', () => {
    const before = ignoredTo(UNTIL, csv(`GET /v1/a/{id},750.0,${T1}`, `GET /v1/b,750.0,${T1}`, 'POST /v1/b,0,0'));
    const { text } = run({
      before,
      input: `response-time ${T2} ${MAX}.0ms 200 GET /v1/a/{id}\nresponse-time ${T2} ${MAX}.04ms 200 GET /v1/b`,
    });

    const rows = [
      `GET /v1/a/{id},${MAX}.0,${T2},,${MAX},`,
      `GET /v1/b,${MAX}.1,${T2},${UNTIL},${MAX},`,
      `POST /v1/b,0,0,${UNTIL},${MAX},`,
    ];
    assert.equal(text, `${[HEADER, ...rows].join('\n')}\n`);

    // Each row by its own maximum, a higher one and a lower one.
    const own = [
      `GET /v1/a/{id},900.0,${T1},${UNTIL},800,waits by its nature`,
      `GET /v1/b,90.0,${T1},${UNTIL},50,`,
      `POST /v1/b,0,0,,${MAX},`,
    ];
    const renewed = run({
      before: `${[HEADER, ...own].join('\n')}\n`,
      input: `response-time ${T2} 800.0ms 200 GET /v1/a/{id}\nresponse-time ${T2} 60.0ms 200 GET /v1/b`,
    });
    assert.deepEqual(renewed.text.split('\n').slice(1, 3), [
      `GET /v1/a/{id},800.0,${T2},,800,waits by its nature`,
      `GET /v1/b,60.0,${T2},${UNTIL},50,`,
    ]);
    assert.equal(renewed.output[0], '3 endpoints, 2 measured, 1 over their maximum');
  });

  test('the last value decides whether a row stays ignored, whatever the order of the lines', () => {
    const before = ignoredTo(UNTIL, csv('GET /v1/a/{id},0,0', 'GET /v1/b,0,0', 'POST /v1/b,0,0'));
    const lines = [
      `response-time ${T1} 5.0ms 200 GET /v1/a/{id}`,
      `response-time ${T2} 750.0ms 200 GET /v1/a/{id}`,
      `response-time ${T1} 750.0ms 200 GET /v1/b`,
      `response-time ${T2} 5.0ms 200 GET /v1/b`,
      `response-time ${T2} 5.0ms 200 POST /v1/b`,
      `response-time ${T2} 750.0ms 200 POST /v1/b`,
    ];
    const rows = [
      `GET /v1/a/{id},750.0,${T2},${UNTIL},${MAX},`,
      `GET /v1/b,5.0,${T2},,${MAX},`,
      `POST /v1/b,750.0,${T2},${UNTIL},${MAX},`,
    ];
    for (const input of [lines, [...lines].reverse()]) {
      assert.equal(run({ before, input: input.join('\n') }).text, `${[HEADER, ...rows].join('\n')}\n`);
    }
  });

  test('ignores a row and ends that, without a change of its value', () => {
    const before = csv('GET /v1/a/{id},0,0', `GET /v1/b,750.0,${T1}`, 'POST /v1/b,0,0');
    const ignored = run({ before, args: ['--ignore', 'GET /v1/b', UNTIL] });

    assert.equal(ignored.text, before.replace(`${T1},`, `${T1},${UNTIL}`));
    assert.deepEqual(ignored.output, [`ignored until ${UNTIL}: GET /v1/b`]);
    assert.equal(run({ before: ignored.text, args: ['--check'] }).code, 0);
    assert.equal(run({ before: ignored.text, args: ['--unignore', 'GET /v1/b'] }).text, before);

    const refused = (...args) => assert.throws.bind(assert, () => run({ before, args }));
    refused('--ignore', 'GET /v1/c', UNTIL)(/no row for GET \/v1\/c/);
    refused('--ignore', 'GET /v1/b', '9999-01-01T00:00:00Z')(/more than 30 days/);
    refused('--ignore', 'GET /v1/b')(/usage/);
  });

  test('refuses a list without maxima in --check, and gives each row the default', () => {
    const rows = ['GET /v1/a/{id},0,0', `GET /v1/b,7.0,${T1}`, 'POST /v1/b,0,0'];
    const short = `${['endpoint,duration_ms,measured_at', ...rows].join('\n')}\n`;
    const empty = csv(...rows).replace(`${T1},,${MAX},`, `${T1},,,`);
    for (const before of [short, runs(...rows), empty]) {
      assert.equal(run({ before, args: ['--check'] }).code, 1);
      const { text, own } = run({ before });
      assert.deepEqual([own, text], [csv(...rows), csv(...rows)]);
    }
  });

  test('sets the maximum of one row, and refuses one above the default without a reason', () => {
    const before = csv('GET /v1/a/{id},0,0', `GET /v1/b,750.0,${T1}`, 'POST /v1/b,0,0');
    const set = (...args) => run({ before, args: ['--max', ...args] });
    const reason = 'waits for the block; up to 5 s';
    const higher = set('GET /v1/b', '5000', reason);
    const expected = before.replace(`${T1},,${MAX},`, `${T1},,5000,${reason}`);

    // The CSV file alone holds it, and the measured value stays.
    assert.deepEqual([higher.code, higher.own, higher.text], [0, expected, expected]);
    assert.deepEqual(higher.output, [`maximum of GET /v1/b: 5000 ms (${reason})`]);
    assert.equal(run({ before: expected, args: ['--check'] }).output[0], '3 endpoints, 1 measured, 0 over their maximum');
    assert.equal(run({ before: expected, args: ['--max', 'GET /v1/b', String(MAX)] }).own, before);
    assert.match(set('GET /v1/b', '50').own, /\nGET \/v1\/b,750\.0,[^,]+,,50,\n/);

    const refused = (args, problem) => assert.throws(() => set(...args), problem, args.join(' '));
    refused(['GET /v1/b', String(MAX + 1)], /above the default of \d+ ms, without a reason/);
    refused(['GET /v1/b', '5000', '  '], /without a reason/);
    for (const text of ['one, two', 'a "quote"', 'two\nlines']) refused(['GET /v1/b', '5000', text], /a comma, a quote or a line break/);
    for (const max of ['0', '-1', '1.5', 'x']) refused(['GET /v1/b', max], /not a positive whole number/);
    // Node.js runs a timer with a longer delay after 1 ms.
    assert.match(set('GET /v1/b', '2147483647', 'waits').own, /,2147483647,waits\n/);
    refused(['GET /v1/b', '2147483648', 'waits'], /above 2147483647 ms, the longest delay of a Node\.js timer/);
    refused(['GET /v1/c', '50'], /no row for GET \/v1\/c/);
    refused(['GET /v1/b'], /usage/);
    refused(['GET /v1/b', '5000', 'slow', 'x'], /usage/);
  });

  test('keeps the maximum and its reason on every other way to write the list', () => {
    const own = '5000,waits for the block';
    const row = (values) => `${HEADER}\nGET /v1/b,${values},${own}\n`;
    const before = row(`750.0,${T1},`);
    const endpoints = ['GET /v1/b'];
    const production = runs(`GET /v1/b,750.0,${T1}`); // within the maximum of the row
    const input = `response-time ${T2} 5.0ms 200 GET /v1/b`;

    for (const args of [[], ['--into-file'], ['--into-file', '--keep-production']]) {
      assert.equal(run({ before, endpoints, production, input, args }).text, row(`5.0,${T2},`), args.join(' '));
    }
    assert.equal(run({ before, endpoints, args: ['--new'] }).own, before);
    assert.equal(run({ before, endpoints, args: ['--show'] }).output[0], before.trimEnd());
    const ignored = run({ before, endpoints, args: ['--ignore', 'GET /v1/b', UNTIL] }).text;
    assert.equal(ignored, row(`750.0,${T1},${UNTIL}`));
    assert.equal(run({ before: ignored, endpoints, args: ['--unignore', 'GET /v1/b'] }).text, before);
  });

  test('writes the maximum of a new endpoint into the CSV file, and its value beside it', () => {
    const { own, text } = run({ before: csv(`GET /v1/b,7.0,${T1}`), input: `response-time ${T1} 5.0ms 200 POST /v1/b` });

    assert.equal(own, csv(`GET /v1/b,7.0,${T1}`, 'GET /v1/a/{id},0,0', 'POST /v1/b,0,0'));
    assert.equal(text, csv('GET /v1/a/{id},0,0', `GET /v1/b,7.0,${T1}`, `POST /v1/b,5.0,${T1}`));
  });

  test('stops at an endpoint whose name the file cannot hold, and writes nothing', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
    const file = path.join(directory, 'response-times.csv');
    try {
      assert.throws(() => main([], { file, endpoints: ['GET /v1/{id}(a,b)'], log: () => undefined }), /not a row/);
      assert.equal(fs.existsSync(file), false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test('prints the list with its entries', () => {
    const before = csv('GET /v1/a/{id},0,0', 'GET /v1/b,0,0', 'POST /v1/b,0,0');
    assert.deepEqual(run({ before, args: ['--show'] }).output, [before.trimEnd()]);
  });

  test('leaves the CSV file alone, but writes the records of the measuring run into it', () => {
    const before = csv('GET /v1/a/{id},0,0', 'GET /v1/b,0,0', 'POST /v1/b,0,0');
    const renewed = before.replace('GET /v1/b,0,0', `GET /v1/b,5.0,${T1}`);
    const input = `response-time ${T1} 5.0ms 200 GET /v1/b`;
    const entered = run({ before, input });

    assert.deepEqual([entered.own, entered.text], [before, renewed]);
    const folded = run({ before, input, args: ['--into-file'] });
    assert.deepEqual([folded.own, folded.text], [renewed, renewed]);
    assert.equal(run({ before, args: ['--new'] }).own, before);
    assert.throws(() => run({ before, args: ['--check', '--into-file'] }), /no other option/);
  });

  test('enters a record of a request long after the start, while the input was still open', (t) => {
    let calls = 0;
    t.mock.method(Date, 'now', () => Date.parse(calls++ ? '2026-01-01T00:20:00Z' : '2026-01-01T00:00:00Z'));
    const measuredAt = '2026-01-01T00:10:00.000Z';
    const { text } = run({
      before: csv(`GET /v1/b,7.0,${T1}`),
      input: `response-time ${measuredAt} 750.0ms 200 GET /v1/b`,
      endpoints: ['GET /v1/b'],
    });

    assert.equal(text, csv(`GET /v1/b,750.0,${measuredAt}`));
  });

  test('changes nothing when it runs again', () => {
    const input = `response-time ${T1} ${MAX}.04ms 200 GET /v1/b\n`;
    const first = run({ input });

    assert.equal(run({ before: first.text, input }).text, first.text);
    assert.equal(first.output[0], '3 endpoints, 1 measured, 1 over their maximum');
  });
});

describe('--check', () => {
  test('passes on a current file and leaves it alone', () => {
    const before = csv('GET /v1/a/{id},0,0', 'GET /v1/b,0,0', 'POST /v1/b,0,0');

    assert.deepEqual(run({ before, args: ['--check'] }), {
      code: 0,
      output: ['3 endpoints, 0 measured, 0 over their maximum'],
      text: before,
      own: before,
    });
  });

  test('fails on a file without a row for an endpoint, or without a file, and writes nothing', () => {
    const before = csv('GET /v1/b,0,0');
    const { code, text, output } = run({ before, args: ['--check'] });

    assert.equal(code, 1);
    assert.equal(text, before);
    assert.match(output[1], /is not current/);

    const withoutFile = run({ args: ['--check'] });
    assert.equal(withoutFile.code, 1);
    assert.equal(withoutFile.text, undefined);
    assert.match(withoutFile.output[1], /is not current/);
  });

  test('takes no file', () => {
    assert.throws(() => run({ args: ['--check', 'requests.log'] }), /takes no file/);
  });

  test('is the only option', () => {
    for (const option of ['--help', '-h']) {
      assert.throws(() => run({ args: [option] }), new RegExp(`unknown option ${option}:`));
    }
  });
});

describe('reading records', () => {
  test('finds a record at the start of a line and behind the prefix of the log, also coloured and in a JSON line', () => {
    const record = `response-time ${T1} 12.345ms 200 GET /v1/a/{id}`;
    const expected = { measuredAt: T1, ms: 12.345, status: 200, endpoint: 'GET /v1/a/{id}', end: '' };
    const lines = [
      record,
      `GET /v1/a/7 200 1.5 ms - 12 ${record} req=0f client=app`,
      `GET /v1/a/response-time - - ms - - ${record} req=0f`,
      `\u001b[0mGET /v1/a/7 \u001b[32m200\u001b[0m 1.5 ms - 12\u001b[0m ${record} req=0f`,
      `[Nest] 1  - 01/01/2026, 12:00:00 AM     LOG [RequestTime] ${record}`,
      `\u001b[32m[Nest] 1  - \u001b[39m01/01/2026, 12:00:00 AM \u001b[32m    LOG\u001b[39m \u001b[38;5;3m[RequestTime] \u001b[39m\u001b[32m${record}\u001b[39m`,
      JSON.stringify({ line: record, timestamp: T2 }),
      `\u001b[32m${record}\u001b[39m`,
      JSON.stringify({ line: `\u001b[32m${record}\u001b[39m` }),
    ];

    assert.deepEqual(
      parseRecords(lines.join('\n')),
      lines.map(() => expected),
    );
  });

  test('finds the record of an unusual method behind the access line', () => {
    const line = `M-SEARCH /v1/b 404 1.5 ms - 12 response-time ${T1} 1.0ms 404 M-SEARCH unmatched req=0f`;

    assert.equal(parseRecords(line)[0].endpoint, 'M-SEARCH unmatched');
    assert.equal(parseRecords(line.replace('unmatched', '/v1/b'))[0].endpoint, 'M-SEARCH /v1/b');
  });

  test('takes how a request ended only as a word of its own', () => {
    const ends = ['', ' aborted', ' stream req=0f', ' streamed'].map(
      (end) => parseRecords(`response-time ${T1} 1.0ms 200 GET /v1/b${end}`)[0].end,
    );

    assert.deepEqual(ends, ['', 'aborted', 'stream', '']);
  });

  test('takes a page without a method', () => {
    assert.equal(parseRecords(`response-time ${T1} 1.0ms 200 /v1/page`)[0].endpoint, '/v1/page');
  });

  test('leaves out a record in text a client sent', () => {
    const forged = `response-time ${T2} 1.0ms 200 GET /v1/b`;
    const lines = [
      `GET /v1/b 200 1.5 ms - 12 req=0f ua="${forged}"`,
      `[Nest] 1  - 01/01/2026, 12:00:00 AM    WARN [ApiExceptionFilter] 400 ua="${forged}"`,
      `[Nest] 1  - 01/01/2026, 12:00:00 AM     LOG [Trace] body=" LOG [RequestTime] ${forged}"`,
      `[Nest] 1  - 01/01/2026, 12:00:00 AM    WARN bad path LOG [RequestTime] ${forged}`,
      `[Nest] 1  - 01/01/2026, 12:00:00 AM     LOG hello LOG [RequestTime] ${forged}`,
      JSON.stringify({ line: `body=${forged}` }),
      JSON.stringify({ line: `body=\n${forged}` }),
      JSON.stringify({ text: forged }),
      `{ ${forged}`,
    ];

    assert.deepEqual(parseRecords(lines.join('\n')), []);
    assert.equal(parseRecords(`response-time ${T1} 5.0ms 200 GET /v1/b ua="${forged}"`)[0].ms, 5);
  });

  test('leaves out a line without a record, with another path, status or duration', () => {
    const lines = [
      'started',
      `response-time ${T1} 1.0ms 200 GET /v1/b\u00fc`,
      `response-time ${T1} 1.0ms 200 GET /v1/b?x=1&y=2`,
      `response-time ${T1} 1.0ms 099 GET /v1/b`,
      `response-time ${T1} ${'9'.repeat(22)}ms 200 GET /v1/b`,
    ];

    assert.deepEqual(parseRecords(lines.join('\n')), []);
    // The name of a listed target with one parameter is a record; it renews a row only if the code registers it.
    assert.equal(parseRecords(`response-time ${T1} 1.0ms 200 GET /v1/b?x=1`)[0].endpoint, 'GET /v1/b?x=1');
  });
});

describe('the form of the file', () => {
  test('refuses another header, a missing end of line, a broken row and a second row of an endpoint', () => {
    assert.throws(() => parseCsv('endpoint\n'), /first line/);
    assert.throws(() => parseCsv(`${HEADER}\nGET /v1/b,0,0`), /line break/);
    for (const row of [
      'GET /v1/b,5.0,',
      `GET /v1/b,,${T1}`,
      'GET /v1/b,,',
      `GET /v1/b,0,${T1}`,
      'GET /v1/b,0.0,0',
      'GET /v1/b,5.0,0',
      `GET /v1/b,5,${T1}`,
      'GET /v1/b,5.0,2026-02-30T00:00:00.000Z',
      'GET /v1/b,5.0,9999-12-31T23:59:59.999Z',
      'GET /v1/b?x=1&y=2,0,0',
      'GET /v1/b?x=%31,0,0',
      'GET /v1/b,0,0,',
    ]) {
      assert.throws(() => parseCsv(csv(row)), /not a row/, row);
    }
    // A listed target with one parameter is a name the code registers (QUERY_GET_TARGETS).
    assert.ok(parseCsv(csv('GET /v1/b?x=1,0,0')).has('GET /v1/b?x=1'));
    assert.throws(() => parseCsv(csv('GET /v1/b,0,0', 'GET /v1/b,0,0')), /two rows/);
    // A maximum that is no positive whole number, a reason with a comma or a quote, and a row without the last column.
    for (const own of ['0,', 'x,', '1.5,', '800,one, two', '800,"one"', '800']) {
      assert.throws(() => parseCsv(`${HEADER}\nGET /v1/b,0,0,,${own}\n`), /not a row/, own);
    }
  });

  test('writes one decimal and never hides a value over the maximum by rounding', () => {
    assert.deepEqual(
      [18, 0.04, 800, 800.04, 800.06, 1234.56].map((ms) => formatDuration(ms, 800)),
      ['18.0', '0.0', '800.0', '800.1', '800.1', '1234.6'],
    );
    assert.equal(formatDuration(800.04, 900), '800.0');
  });

  test('keeps the rows it was given when there is nothing new', () => {
    const rows = parseCsv(csv(`GET /v1/b,5.0,${T1}`));

    assert.deepEqual(renew(rows, ['GET /v1/b'], []).rows, rows);
  });
});

test('reads records from stdin', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const file = path.join(directory, 'response-times.csv');
  try {
    const code = `require('./update').main(['-'], { file: process.argv[1], endpoints: ['GET /v1/b'] })`;
    const input = `response-time ${T1} 5.0ms 200 GET /v1/b\n`;
    const result = spawnSync(process.execPath, ['-e', code, file], { cwd: __dirname, input, encoding: 'utf8' });

    assert.equal(result.stderr, '');
    assert.equal(listOf(file), csv(`GET /v1/b,5.0,${T1}`));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('two runs at once each renew their own row', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const file = path.join(directory, 'response-times.csv');
  const code = `require('./update').main(['-'], { file: process.argv[1], endpoints: JSON.parse(process.argv[2]) })`;
  const endpoints = Array.from({ length: 6 }, (_, index) => `GET /v1/${index}`);
  try {
    await Promise.all(
      endpoints.map((endpoint) => {
        const child = spawn(process.execPath, ['-e', code, file, JSON.stringify(endpoints)], { cwd: __dirname });
        child.stdin.end(`response-time ${T1} 5.0ms 200 ${endpoint}\n`);
        return new Promise((resolve) => child.on('close', resolve));
      }),
    );

    assert.equal(listOf(file), csv(...endpoints.map((endpoint) => `${endpoint},5.0,${T1}`)));
    assert.deepEqual(fs.readdirSync(directory).sort(), ['response-times', 'response-times.csv']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('--keep-production', () => {
  const args = ['--keep-production'];
  const endpoints = ['GET /v1/b'];
  const until = '2027-01-10T00:00:00Z';
  const held = ignoredTo(until, csv(`GET /v1/b,750.0,${T1}`));
  const production = runs(`GET /v1/b,750.0,${T1}`);
  const input = (ms) => `response-time ${T2} ${ms}ms 200 GET /v1/b`;

  test('keeps a slow value of Production and its ignoring when the test VM was faster, and names both', () => {
    const { code, text, output } = run({ args, before: held, production, endpoints, input: input('2.000') });

    assert.equal(code, 0);
    assert.equal(text, held);
    assert.ok(output.includes('production value kept: GET /v1/b: 750.0 ms, test VM 2.0 ms'), output.join('\n'));
  });

  test('takes a slower value, and keeps that one too against a faster one', () => {
    const slower = ignoredTo(until, csv(`GET /v1/b,800.0,${T2}`));
    const later = 'response-time 2026-01-01T00:00:00.003Z 2.000ms 200 GET /v1/b';

    assert.equal(run({ args, before: held, production, endpoints, input: input('800.000') }).text, slower);
    assert.equal(run({ args, before: slower, production, endpoints, input: later }).text, slower);
  });

  test('keeps the row when the test VM gave the same value after rounding', () => {
    assert.equal(run({ args, before: held, production, endpoints, input: input('750.040') }).text, held);
  });

  test('takes a value for a row that was renewed below Production since', () => {
    const repaired = csv(`GET /v1/b,20.0,${T2}`);
    const later = 'response-time 2026-01-01T00:00:00.003Z 2.000ms 200 GET /v1/b';
    const renewed = csv('GET /v1/b,2.0,2026-01-01T00:00:00.003Z');

    assert.equal(run({ args, before: repaired, production, endpoints, input: later }).text, renewed);
  });

  test('takes a value for a row the list names with a value within the maximum of the row', () => {
    const within = csv(`GET /v1/b,${MAX}.0,${T1}`);
    const renewed = csv(`GET /v1/b,2.0,${T2}`);
    const list = runs(`GET /v1/b,${MAX}.0,${T1}`);

    assert.equal(run({ args, before: within, production: list, endpoints, input: input('2.000') }).text, renewed);

    // The same value of Production is kept or not by the maximum of the row alone.
    const own = (value, max) => `${HEADER}\nGET /v1/b,${value},,${max}\n`;
    const textWith = (max) => {
      const before = own(`750.0,${T1}`, max);
      return run({ args, before, production, endpoints, input: input('2.000') }).text;
    };
    assert.equal(textWith('750,waits by its nature'), own(`2.0,${T2}`, '750,waits by its nature'));
    assert.equal(textWith('749,waits by its nature'), own(`750.0,${T1}`, '749,waits by its nature'));
  });

  test('names nothing for a refused request and for a record that is no newer one of the past', () => {
    const ahead = '2999-01-01T00:00:00.000Z';
    for (const answered of [`${T2} 2.000ms 401`, `${T1} 2.000ms 200`, `${ahead} 2.000ms 200`]) {
      const record = `${answered} GET /v1/b`;
      const { text, output } = run({ args, before: held, production, endpoints, input: `response-time ${record}` });

      assert.equal(text, held);
      assert.ok(!output.some((line) => line.startsWith('production value kept')), output.join('\n'));
    }
  });

  test('keeps the row whenever the clock reaches the time of the record during the run', (t) => {
    for (let jump = 0; jump < 20; jump += 1) {
      let calls = 0;
      t.mock.method(Date, 'now', () => Date.parse(calls++ < jump ? T1 : T2));
      const { text } = run({ args, before: held, production, endpoints, input: input('2.000') });
      t.mock.restoreAll();

      assert.equal(text, held, `the clock moved on after ${jump} readings`);
    }
  });

  test('is refused together with --check, and named for an unknown option', () => {
    assert.throws(() => run({ args: ['--check', ...args], before: held, production, endpoints }), /no other option/);
    assert.throws(() => run({ args: ['--other'], before: held, endpoints }), /--keep-production/);
  });

  test('takes a faster value for a row that holds no value of Production', () => {
    const renewed = csv(`GET /v1/b,2.0,${T2}`);

    assert.equal(run({ args, before: held, production: runs(), endpoints, input: input('2.000') }).text, renewed);
    assert.equal(run({ before: held, production, endpoints, input: input('2.000') }).text, renewed);
  });

  test('stops without the list of these values', () => {
    assert.throws(() => run({ args, before: held, endpoints, input: input('2.000') }), /ENOENT/);
  });

  test('reads the committed list', () => {
    parseCsv(fs.readFileSync(path.join(path.dirname(FILE), 'production-values.csv'), 'utf8'));
  });
});

test('runs from the command line', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'update.js'), '--check', 'x'], { encoding: 'utf8' });

  assert.equal(result.status, 1);
  assert.equal(result.stderr, '--check takes no file and no other option\n');
});
