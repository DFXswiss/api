'use strict';

/*
 * What a heavy test run needs, made for this one run and removed after it. test/heavy-runs.json names it per run:
 *
 *   lock      a port of 127.0.0.1 this start holds while the run lasts, because the run uses something that exists once on
 *             the machine; a second start waits. The system frees the port also when the start is killed
 *   postgres  the image of a database server of its own, on a free port
 *   compose   the profile and services of docker-compose.yml, as a project of its own with its own volumes
 *   host      a name that must lead to 127.0.0.1: a line of /etc/hosts, unless it is there already
 *   prepare   a command that runs before the test
 *   env       the environment of the commands; null removes a variable of the caller
 *
 * `{dir}` is a temporary folder of the run, which its commands also get as TMPDIR, and `{port}` the port of its
 * database.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleepFor } = require('node:timers/promises');
const { runCommand } = require('./command');

const WAIT_MS = 1000;
const DATABASE_TRIES = 60;
const sleep = (ms, stop) => sleepFor(ms, undefined, { signal: stop });

async function execute(command, args, options) {
  const { code, stdout, stderr } = await runCommand(command, args, options);
  if (code !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${stderr || code}`);
  return stdout;
}

// Holds the port; waits while another start does.
async function hold(port, log, wait = WAIT_MS, stop) {
  for (let isTold = false; ; await sleep(wait, stop)) {
    const server = net.createServer();
    const error = await new Promise((resolve) => {
      server.once('error', resolve);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(undefined));
    });
    if (!error) return () => new Promise((resolve) => server.close(resolve));
    if (error.code !== 'EADDRINUSE') throw error;
    if (!isTold) log(`waiting: another run holds what this one needs (port ${port})`);
    isTold = true;
  }
}

async function startDatabase(image, name, { exec, make, wait, stop }) {
  const settings = ['USER', 'PASSWORD', 'DB'].flatMap((key) => ['-e', `POSTGRES_${key}=wallet`]);
  // Without the stop: the daemon could make the container after its removal.
  await exec('docker', ['run', '-d', '--name', name, ...settings, '-p', '127.0.0.1::5432', image], { quiet: true });
  for (let left = DATABASE_TRIES; ; await sleep(wait, stop)) {
    try {
      // Over TCP: the server that only sets the database up does not listen there.
      await make('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'wallet'], { quiet: true });
      break;
    } catch (error) {
      if (!--left) throw error;
    }
  }
  return (await make('docker', ['port', name, '5432/tcp'], { quiet: true })).trim().split(':').pop();
}

// Adds the line for `host` when none is there, and returns what removes it.
function addHost(host, file) {
  const line = `127.0.0.1 ${host} # heavy test run`;
  const lines = () => fs.readFileSync(file, 'utf8').split('\n');
  const there = lines()
    .map((entry) => entry.split('#')[0].trim().split(/\s+/))
    .find(([, ...names]) => names.includes(host));
  if (there && there[0] !== '127.0.0.1') throw new Error(`${file} leads ${host} to ${there[0]}, not to 127.0.0.1`);
  if (there) return () => undefined;
  try {
    fs.appendFileSync(file, `${lines().at(-1) ? '\n' : ''}${line}\n`);
  } catch (error) {
    throw new Error(`add "127.0.0.1 ${host}" to ${file} first, this start may not: ${error.message}`);
  }
  return () =>
    fs.writeFileSync(
      file,
      lines()
        .filter((entry) => entry !== line)
        .join('\n'),
    );
}

/**
 * Makes what `need` names. Every step registers its removal in `undo` before or as it is made, so the caller can clean
 * up after a failure halfway. `stop` (an AbortSignal) ends the step it meets, but never a removal or
 * `docker run`, which has to end before the container can be removed.
 * Returns the environment of the commands and `fill` for the placeholders.
 */
async function prepare(need, undo, options = {}) {
  const { root, log = console.log, exec = execute, hostsFile = '/etc/hosts', wait = WAIT_MS, stop } = options;
  const make = (command, args, settings) => exec(command, args, { ...settings, stop });
  const id = `heavy-run-${crypto.randomBytes(4).toString('hex')}`;
  if (need.lock) undo.push(await hold(need.lock, log, wait, stop));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${id}-`));
  undo.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  let port = '';
  if (need.postgres) {
    undo.push(() => exec('docker', ['rm', '-f', '-v', id], { quiet: true }));
    port = await startDatabase(need.postgres, id, { exec, make, wait, stop });
  }

  const fill = (text) => text.replaceAll('{dir}', dir).replaceAll('{port}', port);
  const env = { ...process.env, TMPDIR: dir };
  if (need.compose) env.COMPOSE_PROJECT_NAME = id;
  for (const [name, value] of Object.entries(need.env ?? {})) {
    if (value === null) delete env[name];
    else env[name] = fill(value);
  }
  if (need.host) undo.push(addHost(need.host, hostsFile));
  if (need.compose) {
    const compose = ['compose', '--profile', need.compose.profile];
    undo.push(() => exec('docker', [...compose, 'down', '-v'], { cwd: root, env, quiet: true }));
    await make('docker', [...compose, 'up', '-d', ...need.compose.up], { cwd: root, env });
  }
  if (need.prepare) await make('/bin/sh', ['-c', fill(need.prepare)], { cwd: root, env });
  return { env, fill };
}

// Runs every removal, the last one first, also when one fails.
async function cleanUp(undo, log = console.error) {
  while (undo.length) {
    try {
      await undo.pop()();
    } catch (error) {
      log(`not removed: ${error.message}`);
    }
  }
}

module.exports = { addHost, cleanUp, hold, prepare };
