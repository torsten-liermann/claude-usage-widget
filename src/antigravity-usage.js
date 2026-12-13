'use strict';

// Google Antigravity usage reader.
//
// Queries the remote `agy` CLI over SSH and maps its tab-separated quota lines
// onto the same { utilization, resets_at } field layout the Claude and Codex
// windows use, so the renderer's extra-row, timer, history and chart code
// handle Antigravity windows identically.
//
// Expected remote output (4 tab-separated columns: group, label, remaining %,
// reset timestamp ISO-8601 UTC or empty):
//   Gemini Models\tWeekly Limit Remaining\t93%\t2026-12-19T10:52:26Z
//   Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-13T13:36:34Z
//   Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-12-17T09:20:15Z
//   Claude and GPT models\tFive Hour Limit Remaining\t100%\t

const { execFile } = require('child_process');

const DEFAULT_SSH_TARGET = 'torsten@192.168.100.107';
const REMOTE_COMMAND = '~/.local/bin/agy --mode auto -p /usage --log-file /dev/null';
const SSH_TIMEOUT_MS = 20000;
const CACHE_FRESH_MS = 4 * 60 * 1000;
const CACHE_STALE_MAX_MS = 30 * 60 * 1000;

let lastGoodResult = null;
let lastGoodAt = 0;

/**
 * Parse tab-separated `agy /usage` output into widget usage windows.
 *
 * @param {string} text raw stdout from `agy --mode auto -p /usage`
 * @returns {Object} any subset of { antigravity_gemini_five_hour,
 *   antigravity_gemini_seven_day, antigravity_other_five_hour,
 *   antigravity_other_seven_day }, each { utilization, resets_at }.
 */
function parseAntigravityUsage(text) {
  if (typeof text !== 'string' || !text) return {};

  const result = {};
  const lines = text.split(/\r?\n/);

  for (const line of lines) {
    if (!line.trim()) continue;

    const parts = line.split('\t');
    if (parts.length < 3) continue;

    const group = parts[0].trim();
    const label = parts[1].trim();
    const remainingRaw = parts[2].trim();
    const resetsRaw = (parts[3] || '').trim();
    if (!group || !label || !remainingRaw) continue;

    let windowKey = null;
    if (/weekly/i.test(label)) windowKey = 'seven_day';
    else if (/five hour/i.test(label)) windowKey = 'five_hour';
    else continue;

    const pctMatch = remainingRaw.match(/^(\d+(?:\.\d+)?)%$/);
    if (!pctMatch) continue;

    const remaining = Number(pctMatch[1]);
    if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;

    const groupKey = /gemini/i.test(group) ? 'gemini' : 'other';
    const utilization = Math.round((100 - remaining) * 100) / 100;
    const resetsAt = resetsRaw && !Number.isNaN(Date.parse(resetsRaw)) ? resetsRaw : null;

    result[`antigravity_${groupKey}_${windowKey}`] = {
      utilization,
      resets_at: resetsAt,
    };
  }

  return result;
}

function getStaleFallback(nowMs) {
  if (lastGoodResult && (nowMs - lastGoodAt) < CACHE_STALE_MAX_MS) {
    return lastGoodResult;
  }
  return {};
}

/**
 * Fetch Antigravity usage windows over SSH with in-memory caching.
 * Never throws; degrades to a recent cached result (<30 min) or {}.
 *
 * @returns {Promise<Object>}
 */
function readAntigravityUsage() {
  const now = Date.now();
  if (lastGoodResult && (now - lastGoodAt) < CACHE_FRESH_MS) {
    return Promise.resolve(lastGoodResult);
  }

  const target = process.env.ANTIGRAVITY_USAGE_SSH_TARGET || DEFAULT_SSH_TARGET;
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', target, REMOTE_COMMAND];

  return new Promise((resolve) => {
    try {
      execFile('ssh', args, { timeout: SSH_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
        const finishedAt = Date.now();
        if (!err) {
          const parsed = parseAntigravityUsage(stdout);
          if (Object.keys(parsed).length > 0) {
            lastGoodResult = parsed;
            lastGoodAt = finishedAt;
            resolve(parsed);
            return;
          }
        }
        resolve(getStaleFallback(finishedAt));
      });
    } catch (error) {
      resolve(getStaleFallback(Date.now()));
    }
  });
}

module.exports = { parseAntigravityUsage, readAntigravityUsage };
