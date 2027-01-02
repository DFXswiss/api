'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { main } = require('./check');
const { codeByEndpoint, mergedTree } = require('./touched');
const { SOURCE, defaultMaximum } = require('./maximum');
const { HEADER: COLUMNS, ROOT } = require('./update');

const ROUTES = 'scripts/response-times/routes.js';
const HEADER = `${COLUMNS}\n`;
const OWN = `,,${defaultMaximum()},`; // not ignored, the default maximum, no reason
// The other endpoints of FILES, each with its row: an endpoint without one is red whatever the change touches.
const ROOT_ROW = `GET /,0,0${OWN}\n`;
const REST = ['GET /version', 'POST /v1/login', 'OPTIONS /v1/login', 'ANY /v1/wallet/*', 'ANY /*', 'WAITED /*']
  .map((endpoint) => `${endpoint},0,0${OWN}\n`)
  .join('');
const FILES = {
  // Its own table of maxima, whatever the one of the code holds.
  [SOURCE]: `export const DEFAULT_MAX_RESPONSE_MS = ${defaultMaximum()};
export const ENDPOINT_MAX_RESPONSE_MS: Record<string, number> = {};
`,
  'src/listed-route/allowlist.ts': `
    export const CACHE_PREFIXES = [];
    export const EXACT_GET_PATHS = ['/', '/version'];
    export const DERIVED_GET_PATHS = ['/v1/status'];
    export const PREFLIGHT_PREFIXES = [];
    export const QUERY_GET_TARGETS = [];`,
  'src/listed-route/listed-route.controller.ts': `
    import { Cache } from './cache';
    import { headers } from './preflight';
    import { send } from '../http/send';
    export class Listed {
      constructor(private readonly cache: Cache) {}
      redirectToSwagger() { return send(1); }
      answerListed() { return this.cache.get(); }
      answerPreflight() { return headers(); }
    }`,
  'src/listed-route/preflight.ts': 'export function headers() { return 4; }',
  'src/listed-route/cache.ts': `
    import { deep } from './deep';
    export class Cache {
      get() { return deep(); }
      other() { return 3; }
    }`,
  'src/listed-route/deep.ts': 'export function deep() { return 2; }',
  'src/version/version.controller.ts': 'export class Version { answerVersion() { return 1; } }',
  'src/wallet-login-metrics/wallet-login-metrics.controller.ts': `
    @Controller('v1/login') export class Login { answerRecord() { return 1; } answerPreflight() { return 2; } }`,
  'src/wallet/wallet-forward.service.ts': 'export class Wallet { proxyWallet() { return 1; } }',
  'src/forward/backend-forward.service.ts': 'export class Backend { proxy() { return 1; } }',
  'src/http/send.ts': 'export const send = (n: number) => n;',
  'package-lock.json': '{}',
  [ROUTES]: fs.readFileSync(path.join(ROOT, ROUTES), 'utf8'),
  'docs/response-times.csv': `${HEADER}${ROOT_ROW}GET /v1/status,5.0,2026-01-01T00:00:00.000Z${OWN}\n${REST}`,
};
// The same tree with one listed prefix whose preflight is answered here, each of its endpoints with its row.
const WITH_PREFLIGHT = {
  ...FILES,
  'src/listed-route/allowlist.ts': `
    export const CACHE_PREFIXES = ['/v1/list'];
    export const EXACT_GET_PATHS = ['/', '/version'];
    export const DERIVED_GET_PATHS = ['/v1/status'];
    export const PREFLIGHT_PREFIXES = ['/v1/list'];
    export const QUERY_GET_TARGETS = [];`,
  'docs/response-times.csv':
    FILES['docs/response-times.csv'] +
    ['GET /v1/list', 'GET /v1/list/*', 'OPTIONS /v1/list', 'OPTIONS /v1/list/*'].map((endpoint) => `${endpoint},0,0${OWN}\n`).join(''),
};

// The endpoints that are due after `edits` (file -> [from, to]) on a branch from `files`, and the report.
function change(edits, isCommitted = true, files = FILES) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: root });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const run = (...args) => {
    const lines = [];
    const code = main(['--root', root, '--base', 'base', ...args], { log: (line) => lines.push(line) });
    return { code, text: lines.join('\n') };
  };
  try {
    for (const [file, text] of Object.entries(files)) write(file, text);
    git('init', '-q', '-b', 'base');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'change');
    for (const [file, [from, to]] of Object.entries(edits)) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      assert.ok(text.includes(from), from);
      write(file, text.replace(from, to));
    }
    if (isCommitted) git('commit', '-q', '-a', '--allow-empty', '-m', 'change');
    return { ...run(), due: run('--due').text.split('\n').filter(Boolean) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a change of a handler, or of what it calls itself, touches its endpoint only', () => {
  const listed = 'src/listed-route/listed-route.controller.ts';
  assert.deepEqual(change({ [listed]: ['send(1)', 'send(2)'] }).due, ['GET /']);
  assert.deepEqual(change({ 'src/listed-route/cache.ts': ['return deep();', 'return deep() + 1;'] }, false).due, [
    'GET /v1/status',
  ]);
  assert.deepEqual(change({ 'src/version/version.controller.ts': ['return 1', 'return 2'] }).due, ['GET /version']);
  assert.deepEqual(
    change({
      'src/wallet-login-metrics/wallet-login-metrics.controller.ts': ['return 2', 'return 3'],
      'src/wallet/wallet-forward.service.ts': ['return 1', 'return 2'],
      'src/forward/backend-forward.service.ts': ['return 1', 'return 2'],
    }).due,
    // The forward to the backend answers two rows: what it passes on, and what waited for the backend.
    ['ANY /*', 'WAITED /*', 'OPTIONS /v1/login', 'ANY /v1/wallet/*'],
  );
  // The preflight of a listed GET has its handler in the controller of the listed routes, that of the login records in
  // theirs: a change of one touches the other no more than the GET.
  const preflights = ['OPTIONS /v1/list', 'OPTIONS /v1/list/*'];
  assert.deepEqual(change({ 'src/listed-route/preflight.ts': ['return 4', 'return 5'] }, true, WITH_PREFLIGHT).due, preflights);
  assert.deepEqual(change({ [listed]: ['return headers()', 'return headers() + 1'] }, true, WITH_PREFLIGHT).due, preflights);
});

const HANDLER = 'src/listed-route/listed-route.controller.ts';
const CALLED = 'src/listed-route/cache.ts';

// The check after a branch that changed the handler of GET /v1/status and measured it on the day `mine` took the base in, which
// has the endpoint measured on day 20. The merge keeps the row of the day `kept`. `theirs` is a change of the base,
// `ours` a further one of the branch, `resolved` what the merge makes of them by hand, and `after` a change of the branch
// behind it (file -> [from, to]).
// With `isLinear` the branch takes nothing in and only enters that row.
// `future` is the duration of a second measurement of the branch, dated on day 30, and `now` the clock of the check.
function takeIn({ mine, duration = '750.0', kept, ours = {}, theirs = {}, resolved = {}, after = {}, isCommitted = true, isLinear = false, now, future }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: root, stdio: 'pipe' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const edit = (edits) => {
    for (const [file, [from, to]] of Object.entries(edits)) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      assert.ok(text.includes(from), from);
      write(file, text.replace(from, to));
    }
  };
  const commit = () => git('add', '.') && git('commit', '-q', '--allow-empty', '-m', 'state');
  const measure = (day, duration = '5.0') =>
    write('docs/response-times.csv', `${HEADER}${ROOT_ROW}GET /v1/status,${duration},2026-01-${day}T00:00:00.000Z${OWN}\n${REST}`);
  try {
    git('init', '-q', '-b', 'base');
    for (const [file, text] of Object.entries(FILES)) write(file, text);
    measure('01');
    commit();
    git('checkout', '-q', '-b', 'change');
    edit({ [HANDLER]: ['this.cache.get()', 'this.cache.get(1)'] });
    edit(ours);
    if (mine) measure(mine, duration);
    commit();
    if (future) {
      measure('30', future);
      commit();
    }
    git('checkout', '-q', 'base');
    edit(theirs);
    measure('20');
    commit();
    git('checkout', '-q', 'change');
    const merge = () => git('merge', '-q', '--no-commit', 'base');
    // Exit code 1: both have another row, and both may have changed the same line.
    if (mine && !isLinear) assert.throws(merge, { status: 1 });
    else if (!isLinear) merge();
    for (const [file, text] of Object.entries(resolved)) write(file, text);
    measure(kept);
    commit();
    edit(after);
    if (isCommitted) commit();
    const lines = [];
    const code = main(['--root', root, '--base', 'base'], { log: (line) => lines.push(line), now });
    // The slow measurement of the branch is named, whatever row stands.
    assert.equal(lines.join('\n').includes('- GET /v1/status: 750.0 ms'), Boolean(mine) && duration === '750.0');
    return code;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a measurement of the branch counts after it took a newer one of the base in', () => {
  assert.equal(takeIn({ mine: '10', kept: '20' }), 0);
  assert.equal(takeIn({ kept: '20' }), 1);
  // What the base changed of the same endpoint is no own change.
  assert.equal(takeIn({ mine: '10', kept: '20', theirs: { [CALLED]: ['return deep();', 'return deep() + 1;'] } }), 0);
});

test('it counts only when the merge kept the row of the base', () => {
  // The own older row, one between the two and one older than both.
  for (const kept of ['10', '05']) assert.equal(takeIn({ mine: '10', kept }), 1, kept);
  assert.equal(takeIn({ mine: '10', duration: '6.0', kept: '15' }), 1);
  // The row of the base put back in the place of the own newer one.
  assert.equal(takeIn({ mine: '10', kept: '01', isLinear: true }), 1);
});

test('a measurement in an entry counts like one in the list, also after a newer entry of the base came in', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  const commit = (files) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    git('add', '.');
    git('commit', '-q', '-m', 'state');
  };
  const entry = (day, duration = '5.0') => ({
    [`docs/response-times/202601${day}T000000Z-000000${day}.csv`]: `000000${day},2026-01-${day}T00:00:00.000Z,${duration},,GET /v1/status\n`,
  });
  const handler = (step) => ({ [HANDLER]: FILES[HANDLER].replace('this.cache.get()', `this.cache.get(${step})`) });
  const check = () => {
    const lines = [];
    const code = main(['--root', root, '--base', 'base'], { log: (line) => lines.push(line) });
    return { code, text: lines.join('\n') };
  };

  git('init', '-q', '-b', 'base');
  commit({ ...FILES, ...entry('05') });
  git('checkout', '-q', '-b', 'change');
  commit(handler(2));
  assert.match(check().text, /- GET \/v1\/status: not renewed/);
  commit(entry('10', '750.0'));
  assert.equal(check().code, 0);
  assert.match(check().text, /- GET \/v1\/status: 750\.0 ms/);

  // One nobody can read stops the check only while it is there.
  const broken = 'docs/response-times/20260111T000000Z-00000011.csv';
  commit({ [broken]: 'x\n' });
  assert.match(check().text, /^not judged: [^]*20260111T000000Z-00000011\.csv is no entry/);
  git('rm', '-q', broken);
  git('commit', '-q', '-m', 'state');
  assert.equal(check().code, 0);

  git('checkout', '-q', 'base');
  commit(entry('20'));
  git('checkout', '-q', 'change');
  git('merge', '-q', '--no-edit', 'base');
  assert.equal(check().code, 0);
  assert.match(check().text, /- GET \/v1\/status: 750\.0 ms/);
  commit(handler(3));
  assert.equal(check().code, 1);

  // The entry of the base alone renews nothing.
  git('checkout', '-q', '-b', 'other', 'base');
  commit(handler(2));
  assert.equal(check().code, 1);
});

test('a measurement of the future neither hides a slow one nor takes the place of the one that renewed the row', () => {
  const now = Date.parse('2026-01-25T00:00:00Z');
  assert.equal(takeIn({ mine: '10', future: '4.0', kept: '20', now }), 0);
  assert.equal(takeIn({ mine: '10', duration: '6.0', future: '750.0', kept: '20', now }), 0);
});

test('a history that is cut after the first commit of the branch is not judged', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'response-times-'));
  const [whole, cut] = ['whole', 'cut'].map((name) => path.join(directory, name));
  const env = { ...process.env, GIT_COMMITTER_DATE: '2026-01-10T00:00:00Z' };
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { env, stdio: 'pipe' });
  const commit = () => git('-C', whole, 'add', '.') && git('-C', whole, 'commit', '-q', '--allow-empty', '-m', 'state');
  const judged = () => {
    const lines = [];
    const now = Date.parse('2026-01-25T00:00:00Z');
    const code = main(['--root', cut, '--base', 'origin/base'], { log: (line) => lines.push(line), now });
    return { code, text: lines.join('\n') };
  };
  const measure = (day) => {
    const file = path.join(whole, 'docs/response-times.csv');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${HEADER}${ROOT_ROW}GET /v1/status,5.0,2026-01-${day}T00:00:00.000Z${OWN}\n${REST}`);
  };
  try {
    git('init', '-q', '-b', 'base', whole);
    for (const [file, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(whole, file)), { recursive: true });
      fs.writeFileSync(path.join(whole, file), text);
    }
    // The clone holds two commits of the base, and the first of them hides its parent.
    commit();
    commit();
    measure('01');
    commit();
    git('-C', whole, 'checkout', '-q', '-b', 'change');
    measure('10');
    commit();
    git('clone', '-q', '--depth=2', '--no-single-branch', `file://${whole}`, cut);
    const { code, text } = judged();
    assert.equal(code, 2);
    assert.match(text, /git fetch --unshallow/);
    git('-C', cut, 'fetch', '-q', '--unshallow');
    assert.equal(judged().code, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a measurement nobody can read does not count', () => {
  for (const duration of ['0', 'x', '']) assert.equal(takeIn({ mine: '10', duration, kept: '20' }), 1, duration);
});

test('a conflict in the list of controllers that was resolved is no error', () => {
  const end = 'module.exports = { listEndpoints };';
  const [ours, theirs] = ['ours', 'theirs'].map((side) => ({ [ROUTES]: [end, `// ${side}\n${end}`] }));
  const resolved = { [ROUTES]: FILES[ROUTES].replace(end, `// ours\n// theirs\n${end}`) };
  // With the row of the base, and with the own newer one.
  assert.equal(takeIn({ mine: '10', kept: '20', ours, theirs, resolved }), 0);
  assert.equal(takeIn({ mine: '30', kept: '30', ours, theirs, resolved }), 0);
});

test('it counts only while the branch changes the endpoint no more', () => {
  for (const isCommitted of [true, false]) {
    for (const after of [{ [HANDLER]: ['this.cache.get(1)', 'this.cache.get(3)'] }, { [CALLED]: ['return deep();', 'return deep() + 1;'] }]) {
      assert.equal(takeIn({ mine: '10', kept: '20', after, isCommitted }), 1);
    }
    const note = { [CALLED]: ['return deep();', '// a note\nreturn deep();'] };
    assert.equal(takeIn({ mine: '10', kept: '20', after: note, isCommitted }), 0);
  }
  // What a conflict was resolved to by hand is an own change as well.
  const resolved = { [HANDLER]: FILES[HANDLER].replace('this.cache.get()', 'this.cache.get(3)') };
  const theirs = { [HANDLER]: ['this.cache.get()', 'this.cache.get() + 1'] };
  assert.equal(takeIn({ mine: '10', kept: '20', theirs, resolved }), 1);
});

test('a merge git cannot make is an error, one with a conflict is none', () => {
  const failing = (status, stdout) => () => {
    throw Object.assign(new Error(`exit code ${status}`), { status, stdout });
  };
  const tree = 'a'.repeat(40);
  assert.equal(mergedTree(failing(1, `${tree}\nCONFLICT\n`), 'ours', 'theirs'), tree);
  assert.throws(() => mergedTree(failing(128, `${tree}\n`), 'ours', 'theirs'), /exit code 128/);
  assert.throws(() => mergedTree(failing(1, 'no tree\n'), 'ours', 'theirs'), /exit code 1/);
});

test('further steps, other functions, comments and layout touch nothing', () => {
  for (const edits of [
    { 'src/listed-route/deep.ts': ['return 2', 'return 4'] },
    { 'src/listed-route/cache.ts': ['return 3', 'return 4'] },
    { 'src/listed-route/cache.ts': ['return deep();', '// a note\n\n  return deep();'] },
  ]) {
    assert.deepEqual(change(edits), { code: 0, text: change({}).text, due: [] });
  }
});

test('names a changed shared file as a note and is not red for it', () => {
  const { code, text, due } = change({ 'src/http/send.ts': ['=> n', '=> n + 1'], 'package-lock.json': ['{}', '{ }'] });
  assert.equal(code, 0);
  assert.deepEqual(due, []);
  assert.match(text, /- package-lock\.json\n- src\/http\/send\.ts\n/);
});

test('is red until the change renews the time of what it touches', () => {
  const cache = ['return deep();', 'return deep() + 1;'];
  const red = change({ 'src/listed-route/cache.ts': cache });
  assert.equal(red.code, 1);
  assert.match(red.text, /^1 of 1 touched endpoints due \(1 not renewed\); 0 over maximum; 0 ignored\n/);

  const row = ['5.0,2026-01-01T00:00:00.000Z', '6.0,2026-01-01T00:00:00.001Z'];
  assert.equal(change({ 'src/listed-route/cache.ts': cache, 'docs/response-times.csv': row }).code, 0);
});

test('is red for a wrong maximum of an endpoint the change does not touch', () => {
  const list = 'docs/response-times.csv';
  const root = `GET /,0,0${OWN}`;
  const none = change({ [list]: [root, 'GET /,0,0,,,'] });
  assert.equal(none.code, 1);
  assert.match(none.text, /^0 of 0 touched endpoints due; 0 over maximum; 1 with a wrong maximum; 0 ignored\n/);
  assert.match(none.text, /- GET \/: no maximum response time \(max_ms\)/);

  const higher = [root, 'GET /,0,0,,800,waits by its nature'];
  assert.match(change({ [list]: higher }).text, /- GET \/: a maximum of 800 ms, but the process keeps to \d+ ms/);
  const table = (ms) => ['Record<string, number> = {}', `Record<string, number> = {\n  'GET /': ${ms},\n}`];
  assert.equal(change({ [list]: higher, [SOURCE]: table(800) }).code, 0);
  assert.equal(change({ [list]: higher, [SOURCE]: table(900) }).code, 1);

  // A row of an endpoint the code does not have, and an endpoint that lost its row.
  const unknown = change({ [list]: [root, `${root}\nGET /gone,0,0,,800,`] });
  assert.equal(unknown.code, 1);
  assert.match(unknown.text, /- GET \/gone: a maximum of 800 ms, above the default of \d+ ms, without a reason/);
  const missing = change({ [list]: [`${root}\n`, ''] });
  assert.equal(missing.code, 1);
  assert.match(missing.text, /^0 of 0 touched endpoints due; 0 over maximum; 1 with a wrong maximum; 0 ignored\n/);
  assert.match(missing.text, /- GET \/: no row, so no maximum response time \(max_ms\)/);
});

test('reads the base with its own list of controllers', () => {
  const version = 'src/version/version.controller.ts';
  const base = {
    ...FILES,
    [version]: "export class Version {\n  @Get('old')\n  answerVersion() { return 1; }\n}",
    [ROUTES]: FILES[ROUTES].replace("@Get('version')", "@Get('old')"),
  };
  assert.notEqual(base[ROUTES], FILES[ROUTES]);
  assert.deepEqual(change({ [version]: ["@Get('old')", "@Get('version')"] }, true, base).due, ['GET /version']);
});

test('finds the handler of every endpoint of this process', () => {
  for (const [endpoint, code] of codeByEndpoint(ROOT)) assert.ok(code, endpoint);
});
