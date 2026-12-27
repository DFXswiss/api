'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');
const { REPORT } = require('../heavy-runs/run');
const { listEndpoints } = require('./routes');
const { BOUND_MS, FILE, ROOT, parseRecords } = require('./update');

const { lists, setup } = JSON.parse(fs.readFileSync(path.join(ROOT, '.agent', 'measuring.json'), 'utf8'));

describe('.agent/measuring.json', () => {
  test('names the two lists and scripts of this repository', () => {
    assert.deepEqual(Object.keys(lists), ['test-results', 'response-times']);
    assert.equal(path.join(ROOT, lists['response-times'].file), FILE);
    const commands = [setup, ...Object.values(lists).flatMap(({ run, enter }) => [run, enter])];
    const files = commands.map((command) => command.split(' ')[1]);
    for (const file of [...files, ...Object.values(lists).map((list) => list.file)]) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), file);
    }
  });

  test('reads the report of a heavy run and its result', () => {
    const { line, fail } = lists['test-results'];
    const report = (result) => `${REPORT}${JSON.stringify({ result })}`;

    assert.match(report('pass'), new RegExp(`^(?:${line})`));
    assert.doesNotMatch(report('pass'), new RegExp(fail));
    assert.match(report('fail'), new RegExp(fail));
  });

  test('reads the record of every endpoint, its duration and the bound of the rule', () => {
    const { line, milliseconds, over } = lists['response-times'];
    for (const endpoint of listEndpoints(ROOT)) {
      const record = `response-time 2026-01-01T00:00:00.001Z 100.040ms 200 ${endpoint}`;

      assert.match(record, new RegExp(`^(?:${line})`));
      assert.equal(new RegExp(milliseconds).exec(record)[1], '100.040');
      assert.equal(parseRecords(record)[0].endpoint, endpoint);
    }
    assert.equal(over, BOUND_MS);
  });

  test('takes no record of a refused request or of one that did not end', () => {
    const pattern = new RegExp(`^(?:${lists['response-times'].line})`);
    for (const end of ['401 GET /v1/asset', '200 GET /v1/asset aborted', '200 GET /v1/asset stream']) {
      assert.doesNotMatch(`response-time 2026-01-01T00:00:00.001Z 1.000ms ${end}`, pattern);
    }
  });

  test('enters its results into the CSV files, the only place the run reads them from', () => {
    for (const { enter } of Object.values(lists)) assert.match(enter, / --into-file /);
  });

  test('keeps the values of Production', () => {
    assert.match(lists['response-times'].enter, / --keep-production -$/);
  });
});
