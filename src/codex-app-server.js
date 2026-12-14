'use strict';

// Live Codex CLI (ChatGPT) usage reader via the local `codex app-server`.
//
// Queries `codex app-server` over stdio using newline-delimited JSON-RPC
// (`initialize`, `initialized`, `account/rateLimits/read` — read-only, never
// calling any mutating method) and maps the response onto the same
// codex_five_hour / codex_seven_day / codex_reset_credits shapes produced by
// src/codex-usage.js, so main.js and the renderer treat live and fallback
// session-file data identically.

const { spawn, execFile } = require('child_process');
const {
  assignWindowSlots,
  normalizeCodexWindow,
  normalizeCodexResetCredits,
} = require('./codex-usage');

const APP_SERVER_TIMEOUT_MS = 30 * 1000;
const EXIT_GRACE_MS = 5 * 1000;
const CACHE_FRESH_MS = 4 * 60 * 1000;
const CACHE_STALE_MAX_MS = 30 * 60 * 1000;

const PROTOCOL_MESSAGES = [
  JSON.stringify({
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'claude-usage-widget', version: '1' } },
  }),
  JSON.stringify({ method: 'initialized' }),
  JSON.stringify({ id: 2, method: 'account/rateLimits/read', params: {} }),
];

let lastGoodResult = null;
let lastGoodAt = 0;
let inFlightPromise = null;

function toSnakeWindow(win) {
  if (!win || typeof win !== 'object') return null;
  return {
    used_percent: typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent)
      ? win.usedPercent
      : null,
    window_minutes: typeof win.windowDurationMins === 'number' && Number.isFinite(win.windowDurationMins)
      ? win.windowDurationMins
      : undefined,
    resets_at: typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt)
      ? win.resetsAt
      : null,
  };
}

function toSnakeResetCredits(resetCreditsData) {
  if (!resetCreditsData || typeof resetCreditsData !== 'object') return null;

  let nextExpiresAt = null;
  let nextTitle = null;

  if (Array.isArray(resetCreditsData.credits)) {
    for (const credit of resetCreditsData.credits) {
      if (!credit || typeof credit !== 'object' || credit.status !== 'available') continue;
      if (typeof credit.expiresAt !== 'number' || !Number.isFinite(credit.expiresAt)) continue;
      if (nextExpiresAt === null || credit.expiresAt < nextExpiresAt) {
        nextExpiresAt = credit.expiresAt;
        nextTitle = typeof credit.title === 'string' ? credit.title : null;
      }
    }
  }

  return {
    available_count: resetCreditsData.availableCount,
    next_expires_at: nextExpiresAt,
    title: nextTitle,
  };
}

/**
 * Map a `codex app-server` `account/rateLimits/read` result onto the widget's
 * Codex payload shape.
 *
 * @param {Object} result JSON-RPC `result` object from `account/rateLimits/read`
 * @returns {Object} {} for unusable input, otherwise any subset of
 *   { codex_five_hour, codex_seven_day, codex_reset_credits }.
 */
function mapAppServerRateLimits(result) {
  if (!result || typeof result !== 'object') return {};

  const nowMs = Date.now();
  const mapped = {};

  if (result.rateLimits && typeof result.rateLimits === 'object') {
    const slots = assignWindowSlots({
      primary: toSnakeWindow(result.rateLimits.primary),
      secondary: toSnakeWindow(result.rateLimits.secondary),
    });
    const five = normalizeCodexWindow(slots.codex_five_hour, nowMs);
    const seven = normalizeCodexWindow(slots.codex_seven_day, nowMs);
    if (five) mapped.codex_five_hour = five;
    if (seven) mapped.codex_seven_day = seven;
  }

  if (result.rateLimitResetCredits && typeof result.rateLimitResetCredits === 'object') {
    const resetCredits = normalizeCodexResetCredits(toSnakeResetCredits(result.rateLimitResetCredits));
    if (resetCredits) mapped.codex_reset_credits = resetCredits;
  }

  return mapped;
}

function getStaleFallback(nowMs) {
  if (lastGoodResult && (nowMs - lastGoodAt) < CACHE_STALE_MAX_MS) {
    return lastGoodResult;
  }
  return {};
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      child.kill();
    }
  } catch {
    // Process may already have exited.
  }
}

function queryCodexAppServer() {
  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let exited = false;
    let shuttingDown = false;
    let overallTimer = null;
    let killTimer = null;
    let stdoutBuffer = '';

    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const shutdownChild = () => {
      if (shuttingDown || !child) return;
      shuttingDown = true;

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // Ignore errors closing stdin on an already-closed stream.
      }

      if (!exited && child.pid) {
        killTimer = setTimeout(() => {
          killTimer = null;
          if (!exited) killProcessTree(child);
        }, EXIT_GRACE_MS);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      shutdownChild();
      resolve(value && typeof value === 'object' ? value : {});
    };

    const handleLine = (rawLine) => {
      if (settled) return;
      const line = rawLine.trim();
      if (!line) return;

      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }

      if (msg && typeof msg === 'object' && msg.id === 2) {
        finish(mapAppServerRateLimits(msg.result));
      }
    };

    try {
      child = spawn('codex', ['app-server'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: process.platform === 'win32',
        windowsHide: true,
      });
    } catch {
      finish({});
      return;
    }

    overallTimer = setTimeout(() => {
      finish({});
    }, APP_SERVER_TIMEOUT_MS);

    child.once('error', () => {
      exited = true;
      clearKillTimer();
      finish({});
    });

    child.once('exit', () => {
      exited = true;
      clearKillTimer();
    });

    child.once('close', () => {
      exited = true;
      clearKillTimer();
      if (stdoutBuffer) {
        handleLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      finish({});
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when the child exits before stdin writes complete.
      });
    }

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        stdoutBuffer += chunk;
        let newlineIndex = stdoutBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = stdoutBuffer.slice(0, newlineIndex);
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
          handleLine(line);
          if (settled) return;
          newlineIndex = stdoutBuffer.indexOf('\n');
        }
      });
      child.stdout.on('error', () => {
        finish({});
      });
    }

    try {
      child.stdin.write(`${PROTOCOL_MESSAGES.join('\n')}\n`);
    } catch {
      finish({});
    }
  });
}

/**
 * Fetch live Codex rate limits and reset credits from the local `codex app-server`
 * with in-memory caching and in-flight deduplication.
 * Never rejects, never throws; degrades to a recent cached result (<30 min) or {}.
 *
 * @returns {Promise<Object>}
 */
async function readCodexLive() {
  const now = Date.now();
  if (lastGoodResult && (now - lastGoodAt) < CACHE_FRESH_MS) {
    return lastGoodResult;
  }

  if (inFlightPromise) {
    return inFlightPromise;
  }

  const promise = queryCodexAppServer()
    .then((mapped) => {
      const finishedAt = Date.now();
      if (mapped && Object.keys(mapped).length > 0) {
        lastGoodResult = mapped;
        lastGoodAt = finishedAt;
        return mapped;
      }
      return getStaleFallback(finishedAt);
    })
    .catch(() => getStaleFallback(Date.now()))
    .then((result) => {
      if (inFlightPromise === promise) inFlightPromise = null;
      return result;
    });

  inFlightPromise = promise;
  return promise;
}

module.exports = { mapAppServerRateLimits, readCodexLive };
