'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { TESTS, folderOf, readList, write } = require('./entries');
const { fold, giveLines } = require('./fold');

const at = (hour) => `2026-01-24T${String(hour).padStart(2, '0')}:00:00Z`;
const csv = (...rows) => `${[TESTS.header, ...rows].join('\n')}\n`;
const run = (name, hour, result = 'pass', until = '') => `${name},${at(hour)},1.0,4,${result},${until}`;

test('the measuring run writes its own rows into the CSV file and no other', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fold-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'list.csv');
  const until = '2026-02-10T00:00:00Z';
  fs.writeFileSync(file, csv(run('a', 1), run('b', 1), run('c', 1)));
  // Others renewed b, and c is red and ignored; d is new.
  write(TESTS, file, csv(run('a', 1), run('b', 2), run('c', 2, 'fail', until), 'd,0,0,0,,'), Date.parse(at(3)));
  const entries = fs.readdirSync(folderOf(file));

  giveLines(TESTS, file);
  assert.equal(fs.readFileSync(file, 'utf8'), csv(run('a', 1), run('b', 1), run('c', 1), 'd,0,0,0,,'));

  const renewed = csv(run('a', 4), run('b', 2), run('c', 4, 'fail', until), run('d', 4));
  fold(TESTS, file, renewed);
  assert.equal(fs.readFileSync(file, 'utf8'), csv(run('a', 4), run('b', 1), run('c', 4, 'fail', until), run('d', 4)));
  assert.equal(readList(TESTS, file), renewed);
  assert.deepEqual(fs.readdirSync(folderOf(file)), entries);
});
