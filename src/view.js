'use strict';

/**
 * Statusline view-mode state: compact → detail → full → compact.
 *
 * A single tiny JSON file (~/.claude-switch/view.json) shared by the click
 * server (which cycles it) and the statusline relay (which renders by it).
 */

const cfg = require('./config');
const { readJsonOrNull, writeJsonLocked, ensureSwitchHome } = require('./util');

const MODES = ['compact', 'detail', 'full'];
const DEFAULT_MODE = 'detail';

function readMode() {
  try {
    const v = readJsonOrNull(cfg.viewFile);
    if (v && MODES.includes(v.mode)) return v.mode;
  } catch (_) {
    /* malformed file → default */
  }
  return DEFAULT_MODE;
}

function setMode(mode) {
  if (!MODES.includes(mode)) throw new Error(`Unknown view mode: ${mode}`);
  ensureSwitchHome();
  writeJsonLocked(cfg.viewFile, { mode });
  return mode;
}

function cycleMode() {
  const cur = readMode();
  const next = MODES[(MODES.indexOf(cur) + 1) % MODES.length];
  return setMode(next);
}

module.exports = { MODES, DEFAULT_MODE, readMode, setMode, cycleMode };
