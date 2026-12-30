'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');
const { REPORT } = require('../heavy-runs/run');
const { defaultMaximum } = require('./maximum');
const { listEndpoints } = require('./routes');
const { FILE, ROOT, parseRecords } = require('./update');

const { lists, setup } = JSON.parse(fs.readFileSync(path.join(ROOT, '.agent', 'measuring.json'), 'utf8'));

// Runs the setup for entering results in a VM that has Node.js 99 first on PATH, where the package gives `installed`:
// the stand-in of `ln` puts that version where the script puts its links. Gives the exit code and the version the
// commands after the setup find. PATH holds the stand-ins and the helpers named here alone, so a stand-in that cannot be
// run ends the setup with an error and never reaches a command of the system. The directory lies in /tmp and not where
// TMPDIR says: a colon there would add places to PATH, and other characters would be read by the shell of a stand-in.
function setUp(installed) {
  const directory = fs.mkdtempSync('/tmp/measuring-setup-');
  try {
    const local = path.join(directory, 'local');
    const node = (version) => `#!/bin/sh\necho ${version}\n`;
    const files = {
      'bin/apt-get': '#!/bin/sh\n',
      'bin/curl': '#!/bin/sh\n',
      'bin/ln': `#!/bin/sh\n[ "$*" = "-sf /usr/bin/node /usr/bin/npm /usr/bin/npx /usr/local/bin/" ] && cp "${directory}/package/node" "${local}/node"\n`,
      'local/node': node('v99.0.0'),
      'package/node': node(installed),
    };
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      fs.writeFileSync(path.join(directory, name), text, { mode: 0o755 });
    }
    for (const helper of ['bash', 'cp', 'grep', 'sed']) {
      const system = ['/usr/bin', '/bin'].map((place) => path.join(place, helper)).find((file) => fs.existsSync(file));
      fs.symlinkSync(system, path.join(directory, 'bin', helper));
    }
    const env = { PATH: `${path.join(directory, 'bin')}:${local}`, KIND: 'enter' };
    const [shell, script] = setup.split(' ');
    const { status } = spawnSync(shell, [script], { cwd: ROOT, env });
    return { status, version: spawnSync('node', ['--version'], { env, encoding: 'utf8' }).stdout.trim() };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

describe('the setup of the VM', () => {
  const major = Number(/^>=(\d+) /.exec(require('../../package.json').engines.node)[1]);

  test('gives every later command the version of package.json, whatever the VM has', () => {
    assert.deepEqual(setUp(`v${major}.1.0`), { status: 0, version: `v${major}.1.0` });
  });

  test('refuses another version', () => {
    for (const version of [`v${major + 1}.0.0`, `v${major}0.0.0`]) assert.notEqual(setUp(version).status, 0, version);
  });
});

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

  test('reads the record of every endpoint, its duration and the default maximum', () => {
    const { line, milliseconds, over } = lists['response-times'];
    for (const endpoint of listEndpoints(ROOT)) {
      const record = `response-time 2026-01-01T00:00:00.001Z 100.040ms 200 ${endpoint}`;

      assert.match(record, new RegExp(`^(?:${line})`));
      assert.equal(new RegExp(milliseconds).exec(record)[1], '100.040');
      assert.equal(parseRecords(record)[0].endpoint, endpoint);
    }
    // The file is JSON the platform reads, so it repeats the number.
    assert.equal(over, defaultMaximum());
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
