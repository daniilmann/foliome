'use strict';

const { spawn } = require('node:child_process');
const { realpathSync } = require('node:fs');
const { dirname } = require('node:path');

const outputLimit = 1024 * 1024;

function environment(home) {
  return {
    PATH: [dirname(realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(
      ':',
    ),
    HOME: home,
    TMPDIR: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function execute(program, args, { cwd, env, signal, capture = false }) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve({ reason: 'timeout' });
      return;
    }
    const child = spawn(program, args, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'],
    });
    let reason;
    let length = 0;
    const chunks = [];
    function stop(why) {
      reason ??= why;
      if (!child.pid) return;
      try {
        process.kill(-child.pid, 0);
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') reason = 'process-unavailable';
      }
    }
    const abort = () => stop('timeout');
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdout?.on('data', (chunk) => {
      length += chunk.length;
      if (length <= outputLimit) chunks.push(chunk);
      else stop('output-limit');
    });
    child.on('error', () => {
      reason ??= 'process-unavailable';
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort);
      resolve(reason ? { reason } : { code, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

module.exports = { execute, environment };
