'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main, runOne } = require('./measure');
const { defaultMaximum } = require('./maximum');
const { listEndpoints } = require('./routes');
const { HEADER, ROOT, formatCsv, parseRecords, readRows } = require('./update');

const ENDPOINTS = ['GET /a', 'GET /b', 'ANY /*'];
const TIME = '2026-01-31T08:58:08.537Z';
const OLD = '2026-01-30T08:58:08.537Z';
const OWN = `,,${defaultMaximum()},`; // not ignored, the default maximum, no reason

// Runs measure.js with a stand-in for the application, which leaves `records`.
async function measure(args, records) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const file = path.join(directory, 'response-times.csv');
  const lines = [];
  const asked = [];
  fs.writeFileSync(file, `${HEADER}\nGET /a,1.0,${OLD}${OWN}\nGET /b,0,0${OWN}\nANY /*,0,0${OWN}\n`);
  try {
    const stub = (endpoint) => {
      asked.push(endpoint);
      return records.map((record) => `response-time ${record}\n`).join('');
    };
    const code = main(args, { file, endpoints: ENDPOINTS, log: (line) => lines.push(line), measure: stub });
    return { asked, code, csv: formatCsv(readRows(file)), output: lines.join('\n') };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('enters the measured endpoints and leaves the others', async () => {
  const result = await measure(['GET /b'], [`${TIME} 5.04ms 200 GET /b`]);

  assert.equal(result.code, 0);
  assert.deepEqual(result.asked, ['GET /b']);
  assert.ok(result.csv.includes(`GET /a,1.0,${OLD}${OWN}\n`) && result.csv.includes(`GET /b,5.0,${TIME}${OWN}\n`), result.csv);
});

test('names what is left', async () => {
  const result = await measure(['GET /a', 'ANY /*'], [`${TIME} 5.0ms 503 GET /a`]);

  assert.equal(result.code, 1);
  assert.deepEqual(result.asked, ['GET /a', 'ANY /*']);
  assert.ok(result.csv.includes(`GET /a,1.0,${OLD}${OWN}\n`) && result.csv.includes(`ANY /*,0,0${OWN}\n`), result.csv);
  assert.match(result.output, /not measured, .*:\nGET \/a\nANY \/\*$/);
});

test('refuses a name this process does not have', async () => {
  await assert.rejects(measure(['GET /c'], []), /no endpoint of this process: GET \/c/);
});

test('gets one complete record of every kind of endpoint, in a run of its own', () => {
  const endpoints = listEndpoints(ROOT);
  const [listed, nested, preflight, nestedPreflight] = [/^GET .*[^*]$/, /^GET .*\/\*$/, /^OPTIONS .*[^*]$/, /^OPTIONS .*\/\*$/].map(
    (kind) => endpoints.find((name) => kind.test(name)),
  );
  // The preflight of a listed GET, not that of the login records, which the POST stands for.
  assert.ok(endpoints.includes(preflight.replace('OPTIONS ', 'GET ')), preflight);
  for (const endpoint of [
    listed,
    nested,
    preflight,
    nestedPreflight,
    'GET /version',
    endpoints.find((name) => name.startsWith('POST ')),
    ...endpoints.filter((name) => name.startsWith('ANY ')),
    // Its upstream is away when the request comes, so the request waits for it.
    'WAITED /*',
  ]) {
    const records = parseRecords(runOne(endpoint));

    assert.deepEqual(
      records.map((record) => record.endpoint),
      [endpoint],
    );
    assert.ok(records[0].status >= 200 && records[0].status < 400 && !records[0].end, endpoint);
  }
});
