'use strict';

/**
 * `claude-switch usage [label|email] [--json] [--no-measure] [--refresh]`
 *
 * One block per account: email, plan, its logins and their state, then one
 * line per window with percent, reset (local date and hour) and the origin of
 * the number with its age in words. Default: measure what is stale and can be
 * measured without a refresh or a probe, then print. Output is Hebrew where it
 * reaches the owner; ids, paths and model names stay as they are.
 */

const accounts = require('./accounts');

const STATE_HE = {
  ok: 'תקין',
  expired: 'הטוקן פג',
  no_login: 'אין כניסה',
  invalid: 'כניסה מתה',
  unreachable: 'לא נגיש',
  unknown: 'לא ידוע',
};

const PROV_HE = { measured: 'נמדד', sample: 'דגימה מסשן חי', estimate: 'הערכה', unknown: 'לא ידוע' };

const UNITS = {
  s: { one: 'שנייה', two: 'שתי שניות', many: 'שניות' },
  m: { one: 'דקה', two: 'שתי דקות', many: 'דקות' },
  h: { one: 'שעה', two: 'שעתיים', many: 'שעות' },
  d: { one: 'יום', two: 'יומיים', many: 'ימים' },
};

function unitWords(n, u) {
  const w = UNITS[u];
  if (n === 1) return w.one;
  if (n === 2) return w.two;
  return `${n} ${w.many}`;
}

/** "and" before a part: "ו-12 שעות", "ושעה", "ושעתיים". */
function andPart(text) {
  return /^\d/.test(text) ? `ו-${text}` : `ו${text}`;
}

/**
 * A duration in Hebrew words, one or two units: "דקה", "שעתיים",
 * "3 ימים ו-4 שעות", "יום ושעה". The one function behind every age and
 * every "in ..." the CLI prints.
 */
function heDuration(ms, { parts = 1 } = {}) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return unitWords(Math.max(1, s), 's');
  const mTotal = Math.round(s / 60);
  if (mTotal < 60) return unitWords(mTotal, 'm');
  if (parts === 1) {
    const h = Math.round(mTotal / 60);
    if (h < 24) return unitWords(h, 'h');
    return unitWords(Math.round(h / 24), 'd');
  }
  const hTotal = Math.floor(mTotal / 60);
  if (hTotal < 24) {
    const rest = mTotal % 60;
    return rest ? `${unitWords(hTotal, 'h')} ${andPart(unitWords(rest, 'm'))}` : unitWords(hTotal, 'h');
  }
  const days = Math.floor(hTotal / 24);
  const rest = hTotal % 24;
  return rest ? `${unitWords(days, 'd')} ${andPart(unitWords(rest, 'h'))}` : unitWords(days, 'd');
}

function ageWords(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'גיל לא ידוע';
  if (ms < 1000) return 'עכשיו';
  return `לפני ${heDuration(ms)}`;
}

function inWords(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms <= 0) return 'עבר';
  return `בעוד ${heDuration(ms, { parts: 2 })}`;
}

function pct(p) {
  if (p == null) return '  ?  ';
  const s = Number.isInteger(p) ? String(p) : p.toFixed(1);
  return `${s}%`.padStart(6);
}

function parseArgs(argv) {
  const o = { json: false, measure: true, refresh: false, retryDead: false, filter: null };
  for (const a of argv || []) {
    if (a === '--json') o.json = true;
    else if (a === '--no-measure') o.measure = false;
    else if (a === '--refresh') o.refresh = true;
    else if (a === '--retry-dead') o.retryDead = true;
    else if (a === 'usage') continue;
    else if (!a.startsWith('--') && o.filter == null) o.filter = a;
  }
  return o;
}

function matches(acc, f) {
  if (!f) return true;
  const q = f.toLowerCase();
  if (acc.key.toLowerCase() === q || acc.key.toLowerCase().startsWith(q)) return true;
  if (acc.email && acc.email.toLowerCase().includes(q)) return true;
  return acc.logins.some((l) => l.id.toLowerCase() === q || l.label.toLowerCase() === q);
}

const LOGIN_WARN_MS = 14 * 24 * 3600 * 1000;

function loginLine(l, now = Date.now()) {
  let s = `${l.id}`;
  if (l.kind === 'shared') s += ` (${l.label}, הכניסה המשותפת)`;
  if (l.activeShared) s += ' (פעילה עכשיו כמשותפת)';
  if (l.users && l.users.length) s += ` של ${l.users.join(', ')}`;
  s += `: ${STATE_HE[l.state] || l.state}`;
  if (l.stateReason) s += ` - ${l.stateReason}`;
  if (typeof l.loginExpiresAt === 'number' && l.loginExpiresAt - now <= LOGIN_WARN_MS) {
    s += l.loginExpiresAt > now ? `; הכניסה עצמה פגה ב-${accounts.fmtLocal(l.loginExpiresAt)}` : `; הכניסה עצמה פגה ב-${accounts.fmtLocal(l.loginExpiresAt)} (לפי התאריך השמור)`;
  }
  if (l.sessionCount) s += `; ${l.sessionCount} סשנים`;
  return s;
}

function windowLine(w, now) {
  const label = w.label.padEnd(14);
  let value;
  if (w.expired) value = 'לא ידוע - החלון התאפס מאז';
  else value = pct(w.percent);
  const reset = w.resetsAt ? `מתאפס ${accounts.fmtLocal(w.resetsAt)}${w.expired ? '' : ` (${inWords(w.resetsAt - now)})`}` : 'זמן איפוס לא ידוע';
  const origin = `${PROV_HE[w.provenance] || w.provenance} ${ageWords(w.at == null ? null : now - w.at)} (${w.origin})`;
  return `    ${label} ${value}   ${reset}   ${origin}`;
}

function render(data, results, now) {
  const lines = [];
  if (!data.cofounder.available) lines.push(`COFOUNDER: לא זמין${data.cofounder.error ? ` (${data.cofounder.error})` : ''}; מדידה ישירה`);
  for (const a of data.accounts) {
    lines.push('');
    lines.push(`${a.email || a.key}${a.plan ? `  [${a.plan}]` : ''}${a.org && a.org !== a.email ? `  ${a.org}` : ''}${/^[0-9a-f]{8}-/i.test(a.key) ? `  (${a.key.slice(0, 8)})` : ''}`);
    for (const l of a.logins) lines.push(`  ${loginLine(l, now)}`);
    if (!a.windows.length) lines.push('    אין קריאה לחשבון הזה');
    for (const w of a.windows) lines.push(windowLine(w, now));
    const lm = a.lastMeasure;
    if (lm && lm.at) lines.push(`    מדידה אחרונה ${ageWords(now - lm.at)} דרך ${lm.via || '?'}: ${lm.state || '?'}`);
    const r = (results || []).find((x) => x.key === a.key);
    if (r) {
      let s = `    מדידה עכשיו דרך ${r.via}: ${STATE_HE[r.state] || r.state}`;
      if (r.stateReason) s += ` - ${r.stateReason}`;
      if (r.identity && r.identity.matches === false) s += ` (זהות לא תואמת: ${r.identity.email || r.identity.accountUuid})`;
      if (r.refreshedToken) s += ' (הטוקן רוענן)';
      lines.push(s);
    } else if (a.measure.how !== 'cofounder' && a.measure.how !== 'keychain' && a.measure.how !== 'vault' && a.measure.note) {
      lines.push(`    ${a.measure.note}`);
    }
  }
  return lines.join('\n') + '\n';
}

async function run(argv, { deps, out = process.stdout } = {}) {
  const o = parseArgs(argv);
  let results = [];
  const pre = await accounts.collect({ deps });
  const only = pre.accounts.filter((a) => matches(a, o.filter)).map((a) => a.key);
  if (o.filter && !only.length) {
    out.write(`אין חשבון שמתאים ל-"${o.filter}"\n`);
    process.exitCode = 1;
    return { accounts: [], results: [] };
  }
  if (o.measure) {
    const r = await accounts.autoMeasure({ deps, only });
    results = r.results || [];
    if (o.refresh) {
      // A login dead only by its stored date is retried only on --retry-dead.
      const need = pre.accounts
        .filter((a) => only.includes(a.key) && a.measure.how === 'vault_refresh' && (!a.measure.retryDead || o.retryDead))
        .map((a) => a.key);
      if (need.length) {
        // One account per call: measure("all") never refreshes.
        for (const key of need) {
          const r2 = await accounts.measure(key, { allowRefresh: true, retryDead: o.retryDead, deps });
          results = results.concat(r2.results || []);
        }
      }
    }
  }
  const now = Date.now();
  const data = await accounts.collect({ now, deps });
  data.accounts = data.accounts.filter((a) => only.includes(a.key) || matches(a, o.filter));
  if (o.json) {
    out.write(JSON.stringify(Object.assign({}, data, { results }), null, 2) + '\n');
  } else {
    out.write(render(data, results, now));
  }
  return Object.assign({}, data, { results });
}

module.exports = { run, render, parseArgs, ageWords, inWords, heDuration, loginLine };
