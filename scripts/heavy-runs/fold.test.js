'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { TESTS, TIMES, folderOf, readList, write } = require('./entries');
const { fold, giveLines, giveOwn } = require('./fold');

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

test('the own columns of a list stand in the CSV file alone, and every way to write it keeps them', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fold-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'list.csv');
  const times = (...rows) => `${[TIMES.header, ...rows].join('\n')}\n`;
  const text = () => fs.readFileSync(file, 'utf8');
  const time = (hour) => at(hour).replace('Z', '.000Z');

  // Without a file yet, and for one row alone.
  giveOwn(TIMES, file, times('a,5.0,2026-01-24T01:00:00.000Z,,800,waits'));
  assert.equal(text(), times('a,0,0,,800,waits'));
  giveOwn(TIMES, file, times('b,0,0,,50,'));
  assert.equal(text(), times('a,0,0,,800,waits', 'b,0,0,,50,'));

  write(TIMES, file, times(`a,5.0,${time(1)},,1,x`, 'b,0,0,,1,x', `c,6.0,${time(1)},,1,x`), Date.parse(at(2)));
  const [entry] = fs.readdirSync(folderOf(file));
  assert.doesNotMatch(fs.readFileSync(path.join(folderOf(file), entry), 'utf8'), /waits|x/);
  assert.equal(readList(TIMES, file), times(`a,5.0,${time(1)},,800,waits`, 'b,0,0,,50,', `c,6.0,${time(1)},`));

  giveLines(TIMES, file, ['500', '']);
  assert.equal(text(), times('a,0,0,,800,waits', 'b,0,0,,50,', 'c,0,0,,500,'));
  fold(TIMES, file, times(`a,5.0,${time(1)},,800,waits`, `b,7.0,${time(3)},,50,`, `c,6.0,${time(1)},,500,`));
  assert.equal(text(), times('a,0,0,,800,waits', `b,7.0,${time(3)},,50,`, 'c,0,0,,500,'));
});
