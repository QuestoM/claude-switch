'use strict';

/**
 * The switching policy's decision (SPEC 12.3, docs/policy-contract.md 2-3).
 *
 * Pure: no clock, no file, no network. `decide` gets readings the caller
 * already filtered (measured, fresh, not past their reset) and still defends
 * itself: a reading older than `freshMs`, or whose reset instant is not after
 * `now`, is unknown. Unknown is never 0% and never available.
 *
 *   main  = among main candidates, the weekly window that resets soonest
 *           (ties: the fuller one first, then the home name; no reset last)
 *   fable = main when main is Fable-eligible, else the Fable-eligible home
 *           whose Fable window resets soonest (same ties)
 *   no main candidate: the previous main stays, `stayed`, an alert
 */

const H = 3600 * 1000;
const MIN = 60 * 1000;

const DEFAULTS = { floorPct: 1, freshMs: 30 * MIN, loginMarginMs: 8 * H };

// --- formatting --------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}
function hhmm(ms) {
  if (ms == null) return '?';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function ddmm(ms) {
  if (ms == null) return '?';
  const d = new Date(ms);
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)} ${hhmm(ms)}`;
}
function pct(p) {
  if (typeof p !== 'number') return '?';
  return `${Math.round(p * 10) / 10}%`;
}
function heAge(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'זמן לא ידוע';
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 1) return 'פחות מדקה';
  if (m === 1) return 'דקה';
  if (m < 60) return `${m} דקות`;
  const h = Math.round(m / 6) / 10;
  return h === 1 ? 'שעה' : `${h} שעות`;
}
function enAge(ms) {
  if (ms == null || !Number.isFinite(ms)) return 'at an unknown time';
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 6) / 10} h ago`;
}
function heHours(ms) {
  const h = Math.floor(Math.max(0, ms) / H);
  if (h < 1) return 'פחות משעה';
  if (h === 1) return 'שעה';
  if (h === 2) return 'שעתיים';
  return `${h} שעות`;
}

// --- readings ----------------------------------------------------------------

/** A reading that counts at `now`, or null. */
const FUTURE_SLACK_MS = 60 * 1000;

function usable(r, now, freshMs) {
  if (!r || typeof r !== 'object' || typeof r.percent !== 'number' || !Number.isFinite(r.percent)) return null;
  if (r.percent < 0 || r.percent > 100) return null;
  if (typeof r.at !== 'number' || !Number.isFinite(r.at) || now - r.at > freshMs) return null;
  // A reading dated in the future would otherwise stay fresh for ever.
  if (r.at > now + FUTURE_SLACK_MS) return null;
  if (r.resetsAt != null && !(r.resetsAt > now)) return null;
  return { percent: r.percent, resetsAt: typeof r.resetsAt === 'number' ? r.resetsAt : null, at: r.at };
}

/**
 * Why a home has no usable weekly reading, saying only what is true, e.g.
 * "לא נמדד ב-30 הדקות האחרונות (קריאה אחרונה לפני 41 דקות; הקריאה מה-Keychain נכשלה ב-01:16, ניסיון הבא 01:18)".
 */
function unknownWhy(h, now, freshMs) {
  const w = h.weekly || h.lastWeekly || null;
  if (w && typeof w.resetsAt === 'number' && w.resetsAt <= now) return `לא נמדד מאז שהחלון התאפס ב-${ddmm(w.resetsAt)}`;
  const bits = [];
  if (w && typeof w.at === 'number') bits.push(w.at > now ? 'הקריאה האחרונה מתוארכת לעתיד' : `קריאה אחרונה לפני ${heAge(now - w.at)}`);
  else bits.push('אין קריאה מדודה');
  const ms = h.measure && h.measure.state;
  const MS = { unreachable: 'שרת השימוש לא נגיש', rate_limited: 'השרת הגביל את הקריאה', invalid: 'השרת דחה את הטוקן', expired: 'הטוקן פג' };
  if (ms && ms !== 'ok') bits.push(`המדידה האחרונה: ${MS[ms] || ms}`);
  if (h.loginState === 'expired') bits.push('הטוקן פג (נמדד שוב רק אחרי שה-CLI של הבית מחדש אותו)');
  if (h.readError && typeof h.readError.at === 'number') {
    bits.push(`הקריאה מה-Keychain נכשלה ב-${hhmm(h.readError.at)}${typeof h.retryAt === 'number' ? `, ניסיון הבא ${hhmm(h.retryAt)}` : ''}`);
  } else if (h.loginState === 'unknown') bits.push('מצב הכניסה עוד לא נקרא');
  const mins = Math.round(freshMs / MIN);
  return `לא נמדד ב-${mins} הדקות האחרונות (${bits.join('; ')})`;
}

// --- eligibility ---------------------------------------------------------------

function verdict(reason, reasonText) {
  return { eligible: !reason, reason: reason || null, reasonText: reason ? reasonText : null };
}

/**
 * Login tests shared by main and Fable. Only definite knowledge excludes: a
 * cached "invalid" or "no_login" from a read that succeeded, a measurement
 * that came back 401/403 (and is not older than the reading), or a login end
 * inside the margin. A failed read ("unknown") or an expired access token
 * excludes nothing: a fresh measurement proves the login worked then.
 */
function loginTests(h, now, c, weekly) {
  if (h.loginState === 'no_login') return verdict('no_login', 'אין כניסה');
  if (h.loginState === 'invalid') return verdict('login_dead', 'כניסה מתה');
  const m = h.measure;
  if (m && m.state === 'invalid' && typeof m.at === 'number' && (!weekly || m.at >= weekly.at)) return verdict('login_dead', `כניסה מתה: השרת דחה את הטוקן (401/403) ב-${ddmm(m.at)}`);
  if (typeof h.loginExpiresAt === 'number') {
    if (h.loginExpiresAt <= now) return verdict('login_dead', `כניסה מתה (פגה ב-${ddmm(h.loginExpiresAt)})`);
    if (h.loginExpiresAt - now <= c.loginMarginMs) return verdict('login_ending', `הכניסה פגה בעוד ${heHours(h.loginExpiresAt - now)}`);
  }
  return null;
}

function weeklyTests(h, weekly, now, c) {
  if (!weekly) return verdict('not_measured', unknownWhy(h, now, c.freshMs));
  if (!(100 - weekly.percent > c.floorPct)) return verdict('floor', `נשאר אחוז או פחות (${pct(weekly.percent)})`);
  return null;
}

function fiveHourTest(fiveHour) {
  if (fiveHour && fiveHour.percent >= 100) return verdict('five_hour', `מוגבל ל-5 שעות עד ${hhmm(fiveHour.resetsAt)}`);
  return null;
}

function evaluate(h, now, c) {
  const weekly = usable(h.weekly, now, c.freshMs);
  const fableWindow = usable(h.fableWindow, now, c.freshMs);
  const fiveHour = usable(h.fiveHour, now, c.freshMs);
  const roles = { main: !h.roles || h.roles.main !== false, fable: !h.roles || h.roles.fable !== false };
  const common = loginTests(h, now, c, weekly) || weeklyTests(h, weekly, now, c);
  const five = fiveHourTest(fiveHour);

  let main;
  if (!roles.main) main = verdict('role', roles.fable ? 'מחוץ לסבב הכללי; משתתף רק כיעד לעבודה שצריכה Fable' : 'מחוץ לסבב הכללי');
  else main = common || five || verdict(null);

  let fable;
  if (!roles.fable) fable = verdict('role', 'מחוץ לסבב של Fable');
  else if (common) fable = common;
  else if (!fableWindow) fable = verdict('no_fable_reading', h.fableWindow && h.fableWindow.resetsAt != null && h.fableWindow.resetsAt <= now ? `אין קריאת Fable: החלון התאפס ב-${ddmm(h.fableWindow.resetsAt)}` : 'אין קריאת Fable מדודה');
  else if (!(100 - fableWindow.percent > c.floorPct)) fable = verdict('fable_floor', `נשאר מ-Fable אחוז או פחות (${pct(fableWindow.percent)})`);
  else fable = five || verdict(null);

  return {
    home: h.home,
    dir: h.home === 'shared' ? null : h.dir || null,
    accountKey: h.accountKey || null,
    email: h.email || null,
    roles,
    loginState: h.loginState || 'unknown',
    loginExpiresAt: typeof h.loginExpiresAt === 'number' ? h.loginExpiresAt : null,
    weekly,
    fableWindow,
    fiveHour,
    main,
    fable,
  };
}

/** Soonest reset first; ties: higher percent, then home name; a null reset last. */
function byReset(pick) {
  return (a, b) => {
    const ra = pick(a).resetsAt;
    const rb = pick(b).resetsAt;
    if (ra == null && rb != null) return 1;
    if (rb == null && ra != null) return -1;
    if (ra != null && rb != null && ra !== rb) return ra - rb;
    const pa = pick(a).percent;
    const pb = pick(b).percent;
    if (pa !== pb) return pb - pa;
    return a.home < b.home ? -1 : a.home > b.home ? 1 : 0;
  };
}

function choice(cand, rule, since) {
  return {
    home: cand.home,
    dir: cand.dir,
    accountKey: cand.accountKey,
    email: cand.email,
    rule,
    weekly: cand.weekly,
    fableWindow: cand.fableWindow,
    since,
  };
}

function stayChoice(prevChoice, cands, since) {
  const cur = cands.find((x) => x.home === prevChoice.home);
  return {
    home: prevChoice.home,
    dir: prevChoice.dir != null ? prevChoice.dir : cur ? cur.dir : null,
    accountKey: cur ? cur.accountKey : prevChoice.accountKey || null,
    email: cur ? cur.email : prevChoice.email || null,
    rule: 'stay',
    weekly: cur ? cur.weekly : null,
    fableWindow: cur ? cur.fableWindow : null,
    since,
  };
}

const FABLE_NONE = 'אין כרגע חשבון עם Fable; עבודה כזו מתחילה על החשבון הכללי';
const ALIVE = (c) => !!c && (c.loginState === 'ok' || c.loginState === 'expired');

function label(x) {
  if (!x) return 'none';
  return x.home === 'shared' && x.email ? `shared(${x.email})` : x.home;
}

function alertText(what, cands) {
  const parts = cands.map((c) => `${label(c)}: ${c.main.reasonText || 'מועמד'}`);
  return `claude-switch: אין חשבון שאפשר להתחיל עליו עבודה חדשה; ${what}. ${parts.join('; ')}`;
}

/**
 * No main candidate. Stay on the previous main only while its login is alive
 * (ok or expired); else the shared home when its login is alive; else none.
 * -> {main, what}  `what` (Hebrew) says what was done, for the alert.
 */
function stayMain(pm, cands, sinceOf) {
  const cur = pm ? cands.find((x) => x.home === pm.home) : null;
  if (pm && ALIVE(cur)) return { main: stayChoice(pm, cands, sinceOf(pm, pm.home)), what: `נשארים על ${label(pm)}` };
  const gone = pm ? `${label(pm)}: ${cur ? cur.main.reasonText || 'הכניסה לא חיה' : 'כבר לא בית'}, לכן לא נשארים עליו` : 'אין מסלול קודם';
  const sh = cands.find((x) => x.home === 'shared');
  if (ALIVE(sh)) {
    return { main: stayChoice({ home: 'shared', dir: null, email: sh.email, accountKey: sh.accountKey }, cands, sinceOf(pm, 'shared')), what: `${gone}; עבודה חדשה מתחילה בתיקייה המשותפת (${label(sh)})` };
  }
  return { main: null, what: `${gone}; גם לתיקייה המשותפת אין כניסה חיה, אין חשבון לעבודה חדשה` };
}

/**
 * One home per account (homes without an accountKey stand alone). Among the
 * homes of one account, those whose login passes (and that may be main) are
 * preferred; of them: the home that is main in the previous route, else the
 * one whose login ends latest, else the shared home, else the first by name.
 * -> [{home, same: [names of the other homes of that account]}], in home order.
 */
function representatives(sorted, { now, c, prevMainHome }) {
  const groups = new Map();
  for (const h of sorted) {
    const k = h.accountKey ? `acct:${h.accountKey}` : `home:${h.home}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(h);
  }
  const out = [];
  for (const list of groups.values()) {
    if (list.length === 1) {
      out.push({ home: list[0], same: [] });
      continue;
    }
    const loginOk = (h) => !loginTests(h, now, c, usable(h.weekly, now, c.freshMs));
    const mainOk = (h) => loginOk(h) && !(h.roles && h.roles.main === false);
    const pool = list.filter(mainOk).length ? list.filter(mainOk) : list.filter(loginOk).length ? list.filter(loginOk) : list;
    const ends = pool.filter((h) => typeof h.loginExpiresAt === 'number');
    const latest = ends.length ? ends.slice().sort((a, b) => b.loginExpiresAt - a.loginExpiresAt)[0] : null;
    const rep = pool.find((h) => h.home === prevMainHome) || latest || pool.find((h) => h.home === 'shared') || pool[0];
    out.push({ home: rep, same: list.filter((h) => h !== rep).map((h) => h.home) });
  }
  return out.sort((a, b) => (a.home.home < b.home.home ? -1 : a.home.home > b.home.home ? 1 : 0));
}

/**
 * -> Route without tickAt (the tick adds it).
 *   homes:  [{home, dir, accountKey, email, roles, loginState, loginExpiresAt, weekly, fableWindow, fiveHour,
 *             lastWeekly?, measure?: {state, at}}]   (the last two only sharpen the reason text)
 *   parked: copied into the route as given (the inputs module computes it)
 */
function decide({ homes = [], now, prev = null, config = {}, parked = [] } = {}) {
  const c = Object.assign({}, DEFAULTS, pickDefined(config));
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new Error('decide: now is required');
  const sorted = (homes || []).filter((h) => h && h.home).slice().sort((a, b) => (a.home < b.home ? -1 : a.home > b.home ? 1 : 0));
  const prevMainHome = prev && prev.main ? prev.main.home : null;
  // Candidates are accounts: the homes that hold one account are one candidate.
  const reps = representatives(sorted, { now, c, prevMainHome });
  const cands = reps.map((r) => Object.assign(evaluate(r.home, now, c), { sameAccount: r.same }));

  const mainPool = cands.filter((x) => x.main.eligible).sort(byReset((x) => x.weekly));
  const fablePool = cands.filter((x) => x.fable.eligible).sort(byReset((x) => x.fableWindow));
  const pm = prev && prev.main ? prev.main : null;
  const pf = prev && prev.fable ? prev.fable : null;
  const sinceOf = (p, home) => (p && p.home === home && typeof p.since === 'number' ? p.since : now);

  let main = null;
  let fable = null;
  let stayed = false;
  let alert = null;
  if (mainPool.length) {
    main = choice(mainPool[0], 'soonest_reset', sinceOf(pm, mainPool[0].home));
  } else {
    stayed = true;
    const st = stayMain(pm, cands, sinceOf);
    main = st.main;
    const pa = prev && prev.alert ? prev.alert : null;
    alert = { since: pa && typeof pa.since === 'number' ? pa.since : now, text: alertText(st.what, cands), notifiedAt: pa ? pa.notifiedAt || null : null };
  }
  const mainCand = main && !stayed ? cands.find((x) => x.home === main.home) : null;
  if (mainCand && mainCand.fable.eligible) fable = choice(mainCand, 'main_has_fable', sinceOf(pf, mainCand.home));
  else if (fablePool.length) fable = choice(fablePool[0], 'soonest_fable_reset', sinceOf(pf, fablePool[0].home));
  else if (stayed && pf && ALIVE(cands.find((x) => x.home === pf.home))) fable = stayChoice(pf, cands, sinceOf(pf, pf.home));

  // next: when main's window resets it sorts to the back; who is first then, by today's readings.
  let next = null;
  if (!stayed && main && main.weekly && main.weekly.resetsAt != null) {
    const at = main.weekly.resetsAt;
    const later = Object.assign({}, c, { freshMs: Infinity });
    const today = (h) =>
      Object.assign({}, h, { weekly: usable(h.weekly, now, c.freshMs), fableWindow: usable(h.fableWindow, now, c.freshMs), fiveHour: usable(h.fiveHour, now, c.freshMs) });
    const pool = reps
      .map((r) => evaluate(today(r.home), at, later))
      .filter((x) => x.main.eligible && x.home !== main.home && !(main.accountKey && x.accountKey === main.accountKey))
      .sort(byReset((x) => x.weekly));
    next = { at, reason: 'main_resets', then: pool.length ? { home: pool[0].home, email: pool[0].email } : null };
  }

  const same = (a, b) => (a ? a.home : null) === (b ? b.home : null);
  const decidedAt = prev && typeof prev.decidedAt === 'number' && same(pm, main) && same(pf, fable) ? prev.decidedAt : now;

  return {
    v: 1,
    decidedAt,
    main,
    fable,
    next,
    candidates: cands,
    parked: Array.isArray(parked) ? parked.slice() : [],
    alert,
    stayed,
    // fable null: Fable work starts on main (one rule for explain, resolve and the route).
    fableNote: !fable && main ? FABLE_NONE : null,
  };
}

function pickDefined(o) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) if (o && typeof o[k] === 'number' && Number.isFinite(o[k])) out[k] = o[k];
  return out;
}

// --- explain -------------------------------------------------------------------

const RULE_HE = {
  soonest_reset: 'החלון השבועי שמתאפס ראשון',
  main_has_fable: 'לחשבון הראשי יש Fable',
  soonest_fable_reset: 'חלון ה-Fable שמתאפס ראשון',
  stay: 'אין מועמד, נשארים על הקודם',
};

function readingHe(name, r, ref) {
  if (!r) return `${name} לא ידוע`;
  return `${name} ${pct(r.percent)}${r.resetsAt != null ? `, מתאפס ${ddmm(r.resetsAt)}` : ', בלי מועד איפוס'}, נמדד לפני ${heAge(ref - r.at)}`;
}

function choiceHe(title, ch, ref) {
  if (!ch) return null;
  const bits = [readingHe('שבועי', ch.weekly, ref), readingHe('Fable', ch.fableWindow, ref)];
  return `${title}: ${label(ch)}${ch.email && ch.home !== 'shared' ? ` (${ch.email})` : ''} - ${bits.join('; ')}. כלל: ${RULE_HE[ch.rule] || ch.rule}. נבחר לפני ${heAge(ref - ch.since)}`;
}

/** Hebrew lines for the CLI and the panel. Ages are counted from the tick that wrote the route. */
function explain(route) {
  if (!route) return ['אין מסלול: המדיניות עוד לא רצה. עבודה חדשה מתחילה בתיקייה המשותפת.'];
  const ref = typeof route.tickAt === 'number' ? route.tickAt : route.decidedAt;
  const out = [];
  if (route.main) out.push(choiceHe('ראשי', route.main, ref));
  else out.push('ראשי: אין. עבודה חדשה מתחילה בתיקייה המשותפת.');
  if (route.fable) out.push(choiceHe('Fable', route.fable, ref));
  else if (route.main) out.push(`Fable: ${FABLE_NONE} (${label(route.main)}).`);
  else out.push('Fable: אין.');
  if (route.next) {
    out.push(`המעבר הבא המתוכנן: ${ddmm(route.next.at)}, כשהחלון של ${label(route.main)} מתאפס; אז ראשון בתור: ${route.next.then ? label(route.next.then) : 'אף אחד לפי הקריאות של היום'} (תוכנית, מחושבת מחדש בכל ריצה)`);
  } else {
    out.push('המעבר הבא: אין מועד ידוע.');
  }
  if (route.alert) out.push(`התראה מאז ${ddmm(route.alert.since)}${route.alert.notifiedAt ? ` (נשלחה ב-${ddmm(route.alert.notifiedAt)})` : ''}: ${route.alert.text}`);
  out.push('מועמדים:');
  for (const c of route.candidates || []) {
    const m = c.main.eligible ? 'מועמד' : c.main.reasonText;
    const f = c.fable.eligible ? 'מועמד' : c.fable.reasonText;
    const same = (c.sameAccount || []).length ? ` (אותו חשבון גם ב: ${c.sameAccount.join(', ')})` : '';
    out.push(`  ${label(c)}${c.email && c.home !== 'shared' ? ` (${c.email})` : ''}${same}: ראשי - ${m}; Fable - ${f}. ${readingHe('שבועי', c.weekly, ref)}; ${readingHe('Fable', c.fableWindow, ref)}${c.fiveHour ? `; ${readingHe('5 שעות', c.fiveHour, ref)}` : ''}`);
  }
  if ((route.parked || []).length) {
    out.push('חשבונות בכספת בלי בית (לא נבחרים):');
    for (const p of route.parked) out.push(`  ${p.vaultId}${p.email ? ` (${p.email})` : ''}: ${p.reasonText ? `${p.reasonText}; ` : ''}${p.why}${p.renewCommand ? `; לחידוש, בטרמינל: ${p.renewCommand}` : ''}`);
  }
  return out;
}

// --- log line --------------------------------------------------------------------

function readingEn(name, r, ref) {
  if (!r) return `${name} unknown`;
  return `${name} ${pct(r.percent)} measured ${enAge(ref - r.at)}${r.resetsAt != null ? `, resets ${ddmm(r.resetsAt)}` : ', no reset instant'}`;
}

function leftWhy(prevChoice, route, which, ref) {
  if (!prevChoice) return null;
  const c = (route.candidates || []).find((x) => x.home === prevChoice.home);
  const old = which === 'main' ? prevChoice.weekly : prevChoice.fableWindow;
  const lbl = label(prevChoice);
  if (!c) return `${lbl} is no longer a home`;
  const v = which === 'main' ? c.main : c.fable;
  if (old && old.resetsAt != null && old.resetsAt <= ref) {
    const cur = which === 'main' ? c.weekly : c.fableWindow;
    return `${lbl} reset passed ${hhmm(old.resetsAt)}${cur && cur.resetsAt != null ? ` (new reset ${ddmm(cur.resetsAt)})` : ' (not measured since)'}`;
  }
  if (!v.eligible) return `${lbl} ${v.reason}${which === 'main' ? (c.weekly ? ` (weekly ${pct(c.weekly.percent)})` : '') : c.fableWindow ? ` (fable ${pct(c.fableWindow.percent)})` : ''}`;
  return readingEn(`${lbl} ${which === 'main' ? 'weekly' : 'fable'}`, which === 'main' ? c.weekly : c.fableWindow, ref);
}

/** One English line when main or fable changed (or an alert episode began), else null. */
function logLine(prev, route) {
  if (!route) return null;
  const ref = typeof route.tickAt === 'number' ? route.tickAt : route.decidedAt;
  const pm = prev && prev.main ? prev.main : null;
  const pf = prev && prev.fable ? prev.fable : null;
  const home = (x) => (x ? x.home : null);
  const segs = [];
  if (home(pm) !== home(route.main)) {
    const parts = [`main ${label(pm)} -> ${label(route.main)}`, `rule ${String(route.main ? route.main.rule : 'none').replace(/_/g, '-')}`];
    const why = leftWhy(pm, route, 'main', ref);
    if (why) parts.push(why);
    if (route.main) parts.push(readingEn(`${label(route.main)} weekly`, route.main.weekly, ref));
    segs.push(parts.join(' | '));
  }
  if (home(pf) !== home(route.fable)) {
    const parts = [`fable ${label(pf)} -> ${label(route.fable)}`, `rule ${String(route.fable ? route.fable.rule : 'none').replace(/_/g, '-')}`];
    const why = leftWhy(pf, route, 'fable', ref);
    if (why) parts.push(why);
    if (route.fable) parts.push(readingEn(`${label(route.fable)} fable`, route.fable.fableWindow, ref));
    else parts.push('no home has Fable left: Fable work starts on main');
    segs.push(parts.join(' | '));
  }
  const newAlert = route.alert && !(prev && prev.alert);
  if (newAlert) {
    const reasons = (route.candidates || []).map((c) => `${label(c)} ${c.main.reason || 'ok'}`).join(', ');
    segs.push(`no candidate: stay on ${label(route.main)} | rule stay | ${reasons || 'no homes'}`);
  }
  if (prev && prev.alert && !route.alert) segs.push(`alert cleared: ${label(route.main)} is a candidate again`);
  if (!segs.length) return null;
  return `policy: ${segs.join(' ; ')}`;
}

module.exports = { decide, explain, logLine, DEFAULTS, FABLE_NONE, usable, ddmm, hhmm, heAge, label, representatives };
