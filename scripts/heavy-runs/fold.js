'use strict';

/*
 * The nightly measuring run of agent.dfx.swiss alone writes the CSV files of the two lists (.agent/measuring.json,
 * ADR-3245 of DFXswiss/agent): it takes over the lines its VM changed there. Everyone else adds an entry (entries.js).
 */

const fs = require('node:fs');
const { readList, rowsIn } = require('./entries');

// Gives the CSV file these rows: each at the place of its row, a new one at the end.
function put(form, file, rows) {
  const [header, ...lines] = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  const left = new Map(rows);
  const next = lines.map((line) => {
    const [name] = line.split(',');
    const values = left.get(name);
    left.delete(name);
    return values ? [name, ...values].join(',') : line;
  });
  for (const [name, values] of left) next.push([name, ...values].join(','));
  fs.writeFileSync(`${file}.new`, `${[header, ...next].join('\n')}\n`);
  fs.renameSync(`${file}.new`, file);
}

// Writes the rows of the CSV text `text` that are other ones than the list `file` has now into the CSV file. A row only
// another entry renewed is none of them and keeps its old line.
function fold(form, file, text) {
  const old = rowsIn(form, readList(form, file));
  put(form, file, new Map([...rowsIn(form, text)].filter(([name, row]) => old.get(name)?.join(',') !== row.join(','))));
}

// Gives the CSV file a row without a run for each one only the entries have, so that the run finds its line.
function giveLines(form, file) {
  const held = rowsIn(form, fs.readFileSync(file, 'utf8'));
  const names = [...rowsIn(form, readList(form, file)).keys()].filter((name) => !held.has(name));
  put(form, file, new Map(names.map((name) => [name, form.never])));
}

module.exports = { fold, giveLines };
