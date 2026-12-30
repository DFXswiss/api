'use strict';

/*
 * The nightly measuring run of agent.dfx.swiss alone writes the CSV files of the two lists (.agent/measuring.json,
 * ADR-3245 of DFXswiss/agent): it takes over the lines its VM changed there. Everyone else adds an entry (entries.js).
 * Only the `own` columns of a list are always written into the CSV file itself (`giveOwn`): an entry has no place for them.
 */

const fs = require('node:fs');
const { ownIn, readList, rowsIn } = require('./entries');

const isSame = (a, b) => a?.join(',') === b?.join(',');

// Gives the CSV file these rows and `own` cells: each at the place of its row, a new one at the end. What neither names
// stays. A missing file is one without a row.
function put(form, file, rows, own = new Map()) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : form.header;
  const [header, ...lines] = text.trimEnd().split('\n');
  const [oldRows, oldOwn] = [rowsIn(form, text), ownIn(form, text)];
  const left = new Set([...rows.keys(), ...own.keys()]);
  const lineOf = (name) =>
    [name, ...(rows.get(name) ?? oldRows.get(name) ?? form.never), ...(own.get(name) ?? oldOwn.get(name) ?? [])].join(',');
  const next = lines.map((line) => {
    const [name] = line.split(',');
    return left.delete(name) ? lineOf(name) : line;
  });
  for (const name of left) next.push(lineOf(name));
  fs.writeFileSync(`${file}.new`, `${[form.own ? form.header : header, ...next].join('\n')}\n`);
  fs.renameSync(`${file}.new`, file);
}

// The `own` cells of the CSV text `text` that the CSV file has not.
function otherOwn(form, file, text) {
  const old = fs.existsSync(file) ? ownIn(form, fs.readFileSync(file, 'utf8')) : new Map();
  return new Map([...ownIn(form, text)].filter(([name, cells]) => !isSame(old.get(name), cells)));
}

// Writes the rows of the CSV text `text` that are other ones than the list `file` has now into the CSV file. A row only
// another entry renewed is none of them and keeps its old line.
function fold(form, file, text) {
  const old = rowsIn(form, readList(form, file));
  const rows = new Map([...rowsIn(form, text)].filter(([name, row]) => !isSame(old.get(name), row)));
  put(form, file, rows, otherOwn(form, file, text));
}

// Writes the `own` cells of the CSV text `text` into the CSV file and changes no run. A row it has not yet gets a line
// without a run.
function giveOwn(form, file, text) {
  const own = otherOwn(form, file, text);
  if (own.size) put(form, file, new Map(), own);
}

// Gives the CSV file a row without a run for each one only the entries have, so that the run finds its line. `own` are the
// cells such a row gets.
function giveLines(form, file, own) {
  const held = rowsIn(form, fs.readFileSync(file, 'utf8'));
  const names = [...rowsIn(form, readList(form, file)).keys()].filter((name) => !held.has(name));
  const cells = own ? new Map(names.map((name) => [name, own])) : undefined;
  put(form, file, new Map(names.map((name) => [name, form.never])), cells);
}

module.exports = { fold, giveLines, giveOwn };
