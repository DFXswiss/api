'use strict';

const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const GRACE_MS = 30_000;
const POLL_MS = 50;

/**
 * Runs a command in a process group of its own and resolves with its exit code, and with its output when it is `quiet`.
 * `stop` (an AbortSignal) ends the whole group, and the promise waits until nothing of it is left: what does not end
 * within `grace` milliseconds is killed. Without `stop` a signal to the start does not reach the command.
 */
function runCommand(command, args, { cwd, env, quiet, shell, stop, grace = GRACE_MS } = {}) {
  return new Promise((resolve, reject) => {
    stop?.throwIfAborted();
    const output = quiet ? 'pipe' : 'inherit';
    const child = spawn(command, args, { cwd, detached: true, env, shell, stdio: ['ignore', output, output] });
    const texts = { stdout: '', stderr: '' };
    for (const name of Object.keys(texts)) child[name]?.setEncoding('utf8').on('data', (text) => (texts[name] += text));
    // False when nothing of the group is left.
    const signal = (name) => {
      try {
        return process.kill(-child.pid, name);
      } catch {
        return false;
      }
    };
    const waitForEnd = async (ms) => {
      for (const until = Date.now() + ms; signal(0) && Date.now() < until;) await sleep(POLL_MS);
    };
    const endGroup = async () => {
      signal('SIGTERM');
      await waitForEnd(grace);
      if (signal('SIGKILL')) await waitForEnd(1000);
    };
    let ending;
    const end = () => (ending = endGroup());
    stop?.addEventListener('abort', end);
    const settle = async (act, value) => {
      stop?.removeEventListener('abort', end);
      await ending;
      act(value);
    };
    child.on('error', (error) => settle(reject, error));
    child.on('close', (code) => settle(resolve, { code: code ?? 1, ...texts }));
  });
}

module.exports = { runCommand };
