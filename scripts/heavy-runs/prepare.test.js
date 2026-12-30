'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { addHost, cleanUp, hold, prepare } = require('./prepare');

const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// Prepares `need` with a stand-in for every program; `fail` names a word of the command that fails.
async function make(need, { fail, failures = Infinity } = {}) {
  const calls = [];
  const undo = [];
  const exec = (command, args, { env } = {}) => {
    const line = [command, ...args].join(' ');
    calls.push({ line, env });
    if (fail && line.includes(fail) && failures-- > 0) throw new Error(`${fail} failed`);
    return line.includes(' port ') ? '127.0.0.1:40123\n' : '';
  };
  const made = await prepare(need, undo, { root: '/repo', exec, log: () => undefined, wait: 0 }).catch(
    (error) => error,
  );
  return { calls, lines: () => calls.map((call) => call.line), made, undo };
}

test('gives a run a database of its own on a free port and removes it with its volume', async () => {
  const need = { postgres: 'postgres:16', env: { URL: 'at:{port}', PATH: null } };
  const { lines, made, undo } = await make(need, { fail: 'pg_isready', failures: 2 });
  const [run, ...rest] = lines();
  const [, name] = /^docker run -d --name (\S+) .* -p 127\.0\.0\.1::5432 postgres:16$/.exec(run);

  assert.equal(rest.filter((line) => line.startsWith(`docker exec ${name} pg_isready`)).length, 3);
  assert.equal(made.env.URL, 'at:40123');
  assert.ok(!('PATH' in made.env));
  await cleanUp(undo);
  assert.equal(lines().at(-1), `docker rm -f -v ${name}`);
});

test('no two runs share a name, a folder or a compose project', async () => {
  const need = { compose: { profile: 'p', up: ['one', 'two'] }, env: { DIR: '{dir}' } };
  const [one, two] = [await make(need), await make(need)];

  assert.deepEqual(one.lines(), ['docker compose --profile p up -d one two']);
  assert.notEqual(one.made.env.DIR, two.made.env.DIR);
  assert.notEqual(one.made.env.COMPOSE_PROJECT_NAME, two.made.env.COMPOSE_PROJECT_NAME);
  assert.ok(fs.existsSync(one.made.env.DIR));
  assert.equal(one.made.env.TMPDIR, one.made.env.DIR);
  await cleanUp(one.undo);
  await cleanUp(two.undo);
  assert.equal(one.lines().at(-1), 'docker compose --profile p down -v');
  assert.equal(one.calls.at(-1).env.COMPOSE_PROJECT_NAME, one.made.env.COMPOSE_PROJECT_NAME);
  assert.ok(!fs.existsSync(one.made.env.DIR));
});

test('removes what was made when a later step fails', async () => {
  const need = { postgres: 'postgres:16', compose: { profile: 'p', up: [] }, prepare: 'build {dir}' };
  const { lines, made, undo } = await make(need, { fail: 'build' });

  assert.match(made.message, /build failed/);
  await cleanUp(undo);
  assert.deepEqual(
    lines()
      .slice(-2)
      .map((line) => line.split(' ').slice(0, 3).join(' ')),
    ['docker compose --profile', 'docker rm -f'],
  );
});

test('a stop lets docker make the container, which is then removed', async () => {
  const stop = new AbortController();
  const undo = [];
  const calls = [];
  const exec = async (command, args, options) => {
    calls.push([args[0], options.stop]);
    if (args[0] === 'run') stop.abort();
    options.stop?.throwIfAborted();
    return '';
  };
  const options = { root: '/', exec, wait: 0, stop: stop.signal };
  await assert.rejects(prepare({ postgres: 'postgres:16' }, undo, options), /aborted/);
  await cleanUp(undo, assert.fail);
  assert.deepEqual(calls[0], ['run', undefined]);
  assert.deepEqual(calls[1], ['exec', stop.signal]);
  assert.deepEqual(calls.at(-1), ['rm', undefined]);
});

test('a stop ends the step it meets, with everything that step started', async () => {
  const stop = new AbortController();
  const undo = [];
  // The background part leaves a mark when it runs to its end. An unstopped
  // `sleep 30` would succeed, so the rejection proves the stop, and a missing
  // mark proves that the stop did not wait for what the step started; how long
  // it took is no part of the test.
  const markDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-stop-'));
  const mark = path.join(markDir, 'ran');
  setTimeout(() => stop.abort(), 100);
  try {
    await assert.rejects(prepare({ prepare: `(sleep 30; touch '${mark}') & sleep 30` }, undo, { root: '/', stop: stop.signal }), /failed/);
    assert.equal(fs.existsSync(mark), false, 'the stop must not wait for what the step started');
  } finally {
    fs.rmSync(markDir, { recursive: true, force: true });
  }
  await assert.rejects(prepare({ prepare: 'true' }, undo, { root: '/', stop: stop.signal }), /aborted/);
  await cleanUp(undo, assert.fail);
});

test('a removal that fails is named and does not keep the others from running', async () => {
  const done = [];
  const lines = [];
  const broken = () => {
    throw new Error('broken');
  };
  await cleanUp([() => done.push(1), broken, () => done.push(3)], (line) => lines.push(line));
  assert.deepEqual([done, lines], [[3, 1], ['not removed: broken']]);
});

test('a second start waits until the first one frees what exists once', async () => {
  const port = await freePort();
  const lines = [];
  const free = await hold(port, assert.fail, 1);
  let isHeld = false;
  const second = hold(port, (line) => lines.push(line), 1).then((release) => {
    isHeld = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(isHeld, false);
  assert.equal(lines.length, 1);
  const stop = new AbortController();
  const stopped = assert.rejects(
    hold(port, () => undefined, 60_000, stop.signal),
    /aborted/,
  );
  setTimeout(() => stop.abort(), 20);
  await stopped;
  await free();
  await (
    await second
  )();
});

test('adds a host line once, removes only its own and says when it may not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-runs-'));
  const file = path.join(dir, 'hosts');
  try {
    for (const before of ['127.0.0.1 localhost\n', '127.0.0.1 localhost']) {
      fs.writeFileSync(file, before);
      const remove = addHost('a.example', file);
      assert.match(fs.readFileSync(file, 'utf8'), /^127\.0\.0\.1 localhost\n127\.0\.0\.1 a\.example #/);
      addHost('a.example', file)();
      assert.match(fs.readFileSync(file, 'utf8'), /a\.example/);
      remove();
      assert.equal(fs.readFileSync(file, 'utf8'), '127.0.0.1 localhost\n');
    }
    fs.writeFileSync(file, '10.0.0.1 b.example a.example\n');
    assert.throws(() => addHost('a.example', file), /leads a\.example to 10\.0\.0\.1/);
    assert.throws(() => addHost('a.example', dir), /EISDIR/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
