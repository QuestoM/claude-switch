'use strict';

/*
 * Claude Switch panel. Plain DOM, no framework, nothing from the network but
 * this server. The token arrives as ?t= and is kept in memory only; it is
 * removed from the address bar at once.
 *
 * Rendering builds a fresh tree for the visible screen and morphs it into the
 * live one (keyed by data-key), so a poll never loses scroll position, focus,
 * an open dialog, a sort order or a marked checkbox.
 */
(() => {
  const SCREENS = ['accounts', 'sessions', 'machine', 'free'];
  const SECTIONS_OF = { accounts: ['accounts', 'policy'], sessions: ['sessions'], machine: ['machine', 'disk'], free: ['free'] };
  const POLL_VISIBLE_MS = 5000;
  const POLL_HIDDEN_MS = 30000;
  const MEASURED_FRESH_MS = 30 * 60 * 1000;
  const SAMPLE_FRESH_MS = 10 * 60 * 1000;

  const params = new URLSearchParams(location.search);
  const TOKEN = params.get('t') || '';
  let screen = SCREENS.includes(params.get('screen')) ? params.get('screen') : 'accounts';
  function syncUrl() {
    history.replaceState(null, '', `${location.pathname}?screen=${screen}`);
  }
  syncUrl();

  let state = null;
  let fetchError = null;
  let lastOkAt = 0;
  let pollTimer = null;
  let readySent = false;

  const ui = {
    sort: { key: 'cpu', dir: 'desc' },
    expanded: new Set(),
    showAll: new Set(),
    marks: new Set(),
    seenItems: new Set(),
    measuring: {}, // key -> {startedAt, mode}
    measuringAll: null,
    strips: {}, // key -> {result} | {error}
    confirmRefresh: {}, // key -> mode
    busy: new Set(),
    errors: {}, // action key -> Hebrew message
    notes: {}, // screen -> transient message
    freeResult: null,
    plan: null,
    closeTarget: null,
  };

  // ---------------------------------------------------------------- DOM
  const SVGNS = 'http://www.w3.org/2000/svg';
  function h(tag, attrs, ...kids) {
    const svg = tag.startsWith('svg:');
    const el = svg ? document.createElementNS(SVGNS, tag.slice(4)) : document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v == null || v === false) continue;
        if (k === 'class') {
          const c = Array.isArray(v) ? v.filter(Boolean).join(' ') : v;
          if (c) el.setAttribute('class', c);
        } else if (k === 'style') {
          for (const p of Object.keys(v)) el.style.setProperty(p, v[p]);
        } else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, kids);
    return el;
  }
  function append(el, kids) {
    for (const k of kids) {
      if (k == null || k === false || k === '') continue;
      if (Array.isArray(k)) append(el, k);
      else if (typeof k === 'string' || typeof k === 'number') el.appendChild(document.createTextNode(String(k)));
      else el.appendChild(k);
    }
  }
  /** Left-to-right island inside the RTL flow: ids, paths, numbers, emails, models. */
  const ltr = (text, cls) => h('bdi', { dir: 'ltr', class: cls }, text == null ? '—' : String(text));
  const num = (text, cls) => ltr(text, ['num', cls].filter(Boolean).join(' '));
  /** A command as ONE left-to-right monospace element, selected and copied whole (never split by mixed()). */
  const cmdEl = (text) => h('code', { dir: 'ltr', class: 'mono cmd', 'data-key': 'cmd' }, String(text));
  /**
   * Hebrew text from the collectors with English, ids, paths or numbers inside:
   * every Latin/number run becomes its own LTR island, so "(400 invalid_grant)"
   * or "דרך quds2" never scramble around the punctuation.
   */
  const RUN = /\.?[A-Za-z0-9~/$][\w.:/@%+\-~$]*(?:[ ,]+-*\.?[A-Za-z0-9~/$][\w.:/@%+\-~$]*)*/g;
  function mixed(text) {
    if (text == null) return '';
    const str = String(text);
    if (!/[\u0590-\u05ff]/.test(str)) return h('bdi', { dir: 'ltr' }, str);
    const out = [];
    let last = 0;
    for (const m of str.matchAll(RUN)) {
      if (!/[A-Za-z0-9]/.test(m[0])) continue;
      if (m.index > last) out.push(str.slice(last, m.index));
      out.push(h('bdi', { dir: 'ltr' }, m[0]));
      last = m.index + m[0].length;
    }
    if (last < str.length) out.push(str.slice(last));
    return h('bdi', null, out);
  }

  function morph(oldEl, newEl) {
    if (oldEl.nodeType === 3) {
      if (oldEl.nodeValue !== newEl.nodeValue) oldEl.nodeValue = newEl.nodeValue;
      return;
    }
    for (const a of Array.from(oldEl.attributes)) {
      if (a.name !== 'style' && !newEl.hasAttribute(a.name)) oldEl.removeAttribute(a.name);
    }
    for (const a of Array.from(newEl.attributes)) {
      if (a.name !== 'style' && oldEl.getAttribute(a.name) !== a.value) oldEl.setAttribute(a.name, a.value);
    }
    if (oldEl.style && newEl.style) {
      const want = {};
      for (let i = 0; i < newEl.style.length; i++) want[newEl.style[i]] = newEl.style.getPropertyValue(newEl.style[i]);
      for (let i = oldEl.style.length - 1; i >= 0; i--) if (!(oldEl.style[i] in want)) oldEl.style.removeProperty(oldEl.style[i]);
      for (const p of Object.keys(want)) if (oldEl.style.getPropertyValue(p) !== want[p]) oldEl.style.setProperty(p, want[p]);
    }
    if (oldEl.tagName === 'INPUT') {
      oldEl.checked = newEl.hasAttribute('checked');
      oldEl.disabled = newEl.hasAttribute('disabled');
    }
    morphChildren(oldEl, newEl);
  }
  function keyOf(n) {
    return n.nodeType === 1 ? n.getAttribute('data-key') : null;
  }
  function morphChildren(oldP, newP) {
    const oldKids = Array.from(oldP.childNodes);
    const byKey = new Map();
    const unkeyed = [];
    for (const n of oldKids) {
      const k = keyOf(n);
      if (k != null) byKey.set(k, n);
      else unkeyed.push(n);
    }
    let u = 0;
    const result = [];
    for (const nn of Array.from(newP.childNodes)) {
      const k = keyOf(nn);
      let match = null;
      if (k != null) {
        match = byKey.get(k) || null;
        if (match) byKey.delete(k);
      } else if (u < unkeyed.length) {
        const cand = unkeyed[u];
        if (cand.nodeType === nn.nodeType && cand.nodeName === nn.nodeName) {
          match = cand;
          u++;
        }
      }
      if (match && match.nodeName === nn.nodeName) {
        morph(match, nn);
        result.push(match);
      } else result.push(nn);
    }
    const keep = new Set(result);
    for (const n of oldKids) if (!keep.has(n)) n.remove();
    result.forEach((n, i) => {
      if (oldP.childNodes[i] !== n) oldP.insertBefore(n, oldP.childNodes[i] || null);
    });
  }
  function patch(el, ...kids) {
    const fresh = h(el.tagName.toLowerCase(), null, ...kids);
    morphChildren(el, fresh);
  }

  // ---------------------------------------------------------------- formatting
  const nf1 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const nf2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dtf = new Intl.DateTimeFormat('he-IL', { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  const df = new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' });

  const pct = (p) => (p == null ? '—' : `${nf1.format(p)}%`);
  function bytes(b) {
    if (b == null || !isFinite(b)) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = b;
    while (v >= 999.5 && i < u.length - 1) {
      v /= 1000;
      i++;
    }
    return `${i === 0 ? nf0.format(v) : v >= 100 ? nf0.format(v) : nf1.format(v)} ${u[i]}`;
  }
  function tokens(n) {
    if (n == null) return '—';
    if (n >= 1e6) return `${nf1.format(n / 1e6)}M`;
    if (n >= 1e3) return `${nf0.format(n / 1e3)}K`;
    return nf0.format(n);
  }
  // heDuration:start (ported from src/ui/cli-usage.js; test/ui-server.js checks they agree)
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
  function andPart(text) {
    return /^\d/.test(text) ? `ו-${text}` : `ו${text}`;
  }
  function heDuration(ms, { parts = 1 } = {}) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return unitWords(Math.max(1, s), 's');
    const mTotal = Math.round(s / 60);
    if (mTotal < 60) return unitWords(mTotal, 'm');
    if (parts === 1) {
      const hr = Math.round(mTotal / 60);
      if (hr < 24) return unitWords(hr, 'h');
      return unitWords(Math.round(hr / 24), 'd');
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
  // heDuration:end
  /** A span of time (a session's age, a countdown): up to two units. */
  const span = (ms) => heDuration(ms, { parts: 2 });
  function ago(at) {
    if (at == null) return 'מועד לא ידוע';
    const ms = Date.now() - at;
    if (ms < 10000) return 'עכשיו';
    return `לפני ${heDuration(ms)}`;
  }
  const until = (at) => (at - Date.now() <= 0 ? 'עבר' : `בעוד ${span(at - Date.now())}`);
  const when = (at) => (at == null ? '—' : dtf.format(new Date(at)));
  const date = (at) => (at == null ? '—' : df.format(new Date(at)));
  const level = (p) => (p == null ? 'none' : p >= 90 ? 'crit' : p >= 70 ? 'warn' : 'ok');

  // ---------------------------------------------------------------- API
  function httpMessage(status) {
    if (status === 401) return 'האסימון לא תקף. פתח את הפאנל מחדש דרך claude-switch ui';
    if (status === 403) return 'השרת סירב לבקשה';
    if (status === 404) return 'לא נמצא';
    if (status === 413) return 'הבקשה גדולה מדי';
    return `השרת החזיר ${status}`;
  }
  async function api(method, path, body) {
    let res;
    try {
      const headers = { 'x-cs-token': TOKEN };
      if (body !== undefined) headers['content-type'] = 'application/json';
      res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', credentials: 'omit' });
    } catch (_) {
      throw new Error('השרת לא עונה');
    }
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    if (!res.ok) throw new Error((data && data.error) || httpMessage(res.status));
    if (data && data.ok === false) throw new Error(data.error || 'הפעולה נכשלה');
    return data;
  }

  async function poll() {
    clearTimeout(pollTimer);
    if (!TOKEN) {
      fetchError = 'חסר אסימון בכתובת. פתח את הפאנל דרך claude-switch ui';
    } else {
      try {
        state = await api('GET', '/api/state');
        fetchError = null;
        lastOkAt = Date.now();
      } catch (e) {
        fetchError = e.message;
      }
    }
    render();
    pollTimer = setTimeout(poll, document.hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll();
  });

  const sec = (name) => (state && state.sections && state.sections[name]) || null;
  const data = (name) => (sec(name) && sec(name).data) || null;

  // ---------------------------------------------------------------- shared pieces
  /** A section that has never been collected and is being collected now. */
  const firstRun = (name) => {
    const s = sec(name);
    return !!(s && s.collectedAt == null && !s.data && (s.refreshing || !s.error));
  };
  function firstRunNote(key) {
    return h('p', { class: 'empty first-run', 'data-key': key, role: 'status' },
      h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', null, 'אוסף נתונים בפעם הראשונה...'));
  }
  function sectionStatus(names) {
    const parts = [];
    for (const n of names) {
      const s = sec(n);
      if (!s) continue;
      const label = names.length > 1 ? { disk: 'גדלים ', machine: 'תהליכים ', policy: 'מדיניות ', accounts: 'חשבונות ' }[n] || '' : '';
      if (s.refreshing && !s.collectedAt) parts.push(`${label}אוסף נתונים בפעם הראשונה...`);
      else if (s.error) parts.push(`${label}לא התעדכן · ${s.collectedAt ? ago(s.collectedAt) : 'אין נתונים'}`);
      else if (!s.collectedAt) parts.push(`${label}עוד לא נאסף`);
      else parts.push(`${label}עודכן ${ago(s.collectedAt)}${s.refreshing ? ' · מתעדכן…' : ''}`);
    }
    return parts.join(' · ');
  }

  /** In-screen notice for sections that failed: their error and the age of what is shown. */
  function sectionNotices(names) {
    const out = [];
    for (const n of names) {
      const s = sec(n);
      if (!s || !s.error) continue;
      if (n === 'disk' && s.data && s.data.scanning) {
        out.push(h('div', { class: 'notice info', 'data-key': 'notice-disk', role: 'status' }, h('strong', null, 'הדיסק נסרק ברקע. '), h('span', { class: 'muted' }, mixed(s.error))));
        continue;
      }
      const what = { accounts: 'החשבונות', sessions: 'הסשנים', machine: 'התהליכים', disk: 'הדיסק', free: 'רשימת הפינוי' }[n];
      out.push(
        h('div', { class: 'notice warn', 'data-key': `notice-${n}`, role: 'status' },
          h('strong', null, `${what}: לא התעדכן. `),
          h('span', null, mixed(s.error)),
          h('span', { class: 'muted' }, s.data ? ` · מוצגים נתונים מ${s.collectedAt ? ago(s.collectedAt) : 'מועד לא ידוע'}` : ' · אין נתונים קודמים'))
      );
    }
    return out;
  }

  function errorLine(key) {
    return ui.errors[key] ? h('p', { class: 'inline-error', role: 'alert' }, ui.errors[key]) : null;
  }

  /** Effective provenance now: the page re-applies the age rules as time passes. */
  function effective(w) {
    const t = Date.now();
    if (w.percent == null || w.expired || (w.resetsAt != null && w.resetsAt <= t)) {
      return { prov: 'unknown', expired: !!(w.expired || (w.resetsAt != null && w.resetsAt <= t)) };
    }
    let prov = w.provenance;
    if (prov === 'measured' && w.at != null && t - w.at > MEASURED_FRESH_MS) prov = 'estimate';
    if (prov === 'sample' && w.at != null && t - w.at > SAMPLE_FRESH_MS) prov = 'estimate';
    if (prov !== 'measured' && prov !== 'sample' && prov !== 'estimate') prov = 'unknown';
    return { prov, expired: false };
  }

  function bar(p, { prov = 'measured', cls, label } = {}) {
    const lv = prov === 'estimate' ? 'est' : level(p);
    const w = Math.max(0, Math.min(100, p));
    return h('div', { class: ['bar', `lv-${lv}`, cls], role: 'img', 'aria-label': label || `${pct(p)} בשימוש` },
      h('div', { class: 'fill', style: { '--p': `${w}%` } }));
  }

  /** One window: label, percent, bar (or "לא ידוע"), origin and age, reset. */
  function windowRow(w) {
    const e = effective(w);
    const head = h('div', { class: 'w-head' },
      h('span', { class: 'w-label' }, w.label || w.kind),
      e.prov === 'estimate' ? h('span', { class: 'chip est' }, `הערכה · ${ago(w.at)}`) : null,
      e.prov === 'sample' ? h('span', { class: 'chip sample' }, 'דגימה מסשן חי') : null,
      h('span', { class: 'w-pct' }, e.prov === 'unknown' ? h('span', { class: 'unknown' }, 'לא ידוע') : num(pct(w.percent))));
    let body;
    if (e.prov === 'unknown') {
      body = h('div', { class: 'w-unknown' }, e.expired ? 'לא ידוע - החלון התאפס מאז הקריאה האחרונה' : 'לא ידוע - אין קריאה תקפה');
    } else {
      body = bar(w.percent, { prov: e.prov, label: `${w.label}: ${pct(w.percent)} ${e.prov === 'estimate' ? 'הערכה' : ''}` });
    }
    const src = mixed;
    let origin;
    if (e.prov === 'measured') origin = [`נמדד ${ago(w.at)} · `, src(w.origin || 'שרת השימוש')];
    else if (e.prov === 'sample') origin = [`דגימה מסשן חי, ${ago(w.at)} · `, src(w.origin || 'סשן חי')];
    else if (e.prov === 'estimate') origin = [src(w.origin || 'הערכה'), w.at ? ` · קריאה ${ago(w.at)}` : ''];
    else origin = w.at ? [`קריאה אחרונה ${ago(w.at)}`, w.percent != null ? [': ', num(pct(w.percent))] : '', ' · ', src(w.origin || 'מקור לא ידוע')] : src(w.origin || '');
    const reset = w.resetsAt == null ? 'מועד איפוס לא ידוע' : e.expired ? `התאפס ${when(w.resetsAt)}` : `מתאפס ${when(w.resetsAt)} · ${until(w.resetsAt)}`;
    return h('div', { class: ['window', `prov-${e.prov}`], 'data-key': `w-${w.kind}` },
      head, body,
      h('div', { class: 'w-foot' }, h('span', { class: 'origin' }, origin), h('span', { class: 'reset' }, reset)));
  }

  // ---------------------------------------------------------------- top bar
  function renderTop() {
    const m = data('machine');
    const host = document.getElementById('host');
    const items = [];
    if (m && m.host) {
      const H = m.host;
      const ratio = H.cores ? H.load[0] / H.cores : null;
      items.push(h('div', { class: 'stat', 'data-key': 'load', title: `עומס ממוצע 1/5/15 דק׳: ${H.load.map((x) => nf1.format(x)).join(' / ')}` },
        h('span', { class: 'stat-label' }, 'עומס'),
        h('span', { class: 'stat-val seq' }, num(nf0.format(H.load[0])), h('span', { class: 'muted' }, 'בתור למעבד ·'), num(H.cores), h('span', { class: 'muted' }, 'ליבות')),
        ratio == null ? null : h('div', { class: ['mini', `lv-${ratio >= 1 ? 'crit' : ratio >= 0.75 ? 'warn' : 'ok'}`], 'aria-hidden': 'true' }, h('div', { class: 'fill', style: { '--p': `${Math.min(100, ratio * 100)}%` } }))));
      const pw = { normal: 'תקין', warn: 'מוגבר', critical: 'קריטי', unknown: 'לא ידוע' }[H.memPressure] || 'לא ידוע';
      items.push(h('div', { class: 'stat', 'data-key': 'mem' },
        h('span', { class: 'stat-label' }, 'לחץ זיכרון'),
        h('span', { class: 'stat-val seq' }, h('span', { class: ['dot', `st-${H.memPressure}`], 'aria-hidden': 'true' }), h('span', null, pw), h('span', { class: 'muted' }, '·'), num(`${bytes(H.memUsedBytes)} / ${bytes(H.memTotalBytes)}`))));
      if (H.disk) {
        items.push(h('div', { class: 'stat', 'data-key': 'disk' },
          h('span', { class: 'stat-label' }, 'דיסק פנוי'),
          h('span', { class: 'stat-val seq' }, num(bytes(H.disk.freeBytes)), h('span', { class: 'muted' }, 'מתוך'), num(bytes(H.disk.totalBytes)))));
      }
    } else if (firstRun('machine')) {
      items.push(h('div', { class: 'stat muted first-run', 'data-key': 'none' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', null, 'אוסף נתונים בפעם הראשונה...')));
    } else items.push(h('div', { class: 'stat muted', 'data-key': 'none' }, state ? 'אין נתוני מחשב' : ''));
    patch(host, items);

    const upd = document.getElementById('updated');
    patch(upd,
      state && state.demo ? h('span', { class: 'chip demo', 'data-key': 'demo' }, 'הדגמה') : null,
      h('span', { 'data-key': 'txt' }, state ? sectionStatus(SECTIONS_OF[screen]) : fetchError ? '' : 'טוען…'),
      h('button', { type: 'button', class: 'btn ghost small', 'data-action': 'refresh-screen', 'data-key': 'r', 'aria-label': 'רענן את המסך', title: 'רענן (Cmd+R)', disabled: ui.busy.has('refresh-screen') || !state }, refreshIcon()));

    for (const el of document.querySelectorAll('[data-count]')) {
      const n = el.getAttribute('data-count');
      let c = null;
      if (n === 'accounts' && data('accounts')) c = data('accounts').accounts.length;
      if (n === 'sessions' && data('sessions')) c = data('sessions').sessions.length;
      if (n === 'free' && data('free')) c = data('free').items.length;
      el.textContent = c == null ? '' : String(c);
    }
    for (const t of document.querySelectorAll('[role="tab"]')) {
      const on = t.getAttribute('data-screen') === screen;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
    }
    const banner = document.getElementById('banner');
    if (fetchError) {
      banner.hidden = false;
      banner.textContent = `${fetchError}${lastOkAt ? ` · הנתונים המוצגים מ${ago(lastOkAt)}` : ''}`;
    } else banner.hidden = true;
  }

  function refreshIcon() {
    return h('svg:svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true', class: 'icon' },
      h('svg:path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }),
      h('svg:path', { d: 'M12.5 1.8v3.1H9.4', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  }
  function chevron(open) {
    return h('svg:svg', { viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': 'true', class: ['icon', 'chev', open ? 'open' : null] },
      h('svg:path', { d: 'M10 3.5 5.5 8l4.5 4.5', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  }

  // ---------------------------------------------------------------- accounts
  const LOGIN_STATE = {
    ok: 'תקין',
    expired: 'הטוקן פג',
    no_login: 'אין כניסה',
    invalid: 'כניסה מתה',
    unreachable: 'לא נבדק - השרת לא ענה',
    unknown: 'לא ידוע',
  };
  function loginState(l) {
    if (l.state === 'invalid') return [`כניסה מתה מאז ${date(l.invalidSince)}`, l.stateReason ? [' · ', mixed(l.stateReason)] : ''];
    return LOGIN_STATE[l.state] || l.state;
  }
  function loginKind(l) {
    if (l.kind === 'shared') return 'הכניסה המשותפת';
    if (l.kind === 'env') return 'סביבה';
    return 'כספת';
  }

  function refreshModeFor(acc, strip) {
    const how = acc.measure && acc.measure.how;
    if (how === 'probe') return 'probe';
    if (how === 'vault_refresh') return acc.measure.retryDead ? 'retry' : 'refresh';
    if (strip && strip.result && strip.result.state === 'expired') {
      const kinds = acc.logins.filter((l) => l.state === 'expired').map((l) => l.kind);
      if (kinds.includes('vault') && !kinds.some((k) => k !== 'vault')) return 'refresh';
      return 'probe';
    }
    return null;
  }
  const REFRESH_TEXT = {
    probe: 'מריץ תור קצר אחד של Haiku בתיקיית הכניסה הזו, כדי שה-CLI שמחזיק בה ירענן את הטוקן שלו בעצמו, ואז מודד. התור נספר במכסה של החשבון הזה.',
    refresh: 'מרענן את הטוקן השמור בכספת דרך שרת ההתחברות של Anthropic, ואז מודד. לא מריץ מודל ולא נוגע בכניסה המשותפת.',
    retry: 'הכניסה הזו סומנה מתה. מנסה רענון אחד בלבד מול שרת ההתחברות של Anthropic; אם יידחה שוב, נדרש login. לא מריץ מודל ולא נוגע בכניסה המשותפת.',
  };
  const REFRESH_GO = { probe: 'הרץ את תור ה-Haiku ומדוד', refresh: 'רענן ומדוד', retry: 'נסה רענון אחד ומדוד' };
  const REFRESH_HINT = { probe: 'תור Haiku אחד על החשבון הזה, רק בלחיצה', refresh: 'רענון טוקן מהכספת, רק בלחיצה', retry: 'ניסיון רענון אחד לכניסה שסומנה מתה, רק בלחיצה' };
  const SOON_MS = 14 * 24 * 3600 * 1000;
  const shortDate = (at) => new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric' }).format(new Date(at));
  const dateTime = (at) => new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at)).replace(',', '');

  /** The login's own end (30 days from /login; a token refresh does not extend it). */
  function loginExpiry(l) {
    if (l.loginExpiresAt == null) return null;
    const left = l.loginExpiresAt - Date.now();
    if (left <= 0) return h('span', { class: 'chip exp-past' }, `הכניסה פגה ב-${dateTime(l.loginExpiresAt)}`);
    if (left <= SOON_MS) return h('span', { class: 'chip exp-soon' }, `הכניסה פגה ב-${dateTime(l.loginExpiresAt)} (${until(l.loginExpiresAt)}) - נדרש login מחדש עד אז`);
    return h('span', { class: 'muted small' }, `כניסה בתוקף עד ${shortDate(l.loginExpiresAt)}`);
  }

  /** Shared active login first, then lowest measured weekly-all percent, then the rest (stable). */
  function sortAccounts(list) {
    const holdsShared = (a) => a.logins.some((l) => l.kind === 'shared' || l.activeShared);
    const weekly = (a) => {
      const w = a.windows.find((x) => x.kind === 'weekly_all');
      if (!w || w.percent == null) return null;
      const e = effective(w);
      return e.prov === 'measured' || e.prov === 'sample' ? w.percent : null;
    };
    return list.map((a, i) => ({ a, i })).sort((x, y) => {
      const sx = holdsShared(x.a) ? 0 : 1;
      const sy = holdsShared(y.a) ? 0 : 1;
      if (sx !== sy) return sx - sy;
      const wx = weekly(x.a);
      const wy = weekly(y.a);
      if (wx != null && wy != null && wx !== wy) return wx - wy;
      if ((wx != null) !== (wy != null)) return wx != null ? -1 : 1;
      return x.i - y.i;
    }).map((x) => x.a);
  }

  function sessionsOn(acc) {
    const s = data('sessions');
    if (!s) return [];
    const ids = new Set(acc.logins.map((l) => l.id));
    return s.sessions.filter((x) => x.login && x.login.id && ids.has(x.login.id));
  }

  function strip(acc) {
    const st = ui.strips[acc.key];
    if (!st) return null;
    const dismiss = h('button', { type: 'button', class: 'btn ghost small', 'data-action': 'dismiss-strip', 'data-key-id': acc.key }, 'הסתר');
    if (st.error) {
      return h('div', { class: 'strip bad', 'data-key': 'strip', role: 'status' }, h('div', { class: 'strip-head' }, h('strong', null, 'המדידה נכשלה: '), st.error, dismiss));
    }
    const r = st.result;
    if (r.state !== 'ok') {
      return h('div', { class: 'strip bad', 'data-key': 'strip', role: 'status' },
        h('div', { class: 'strip-head' }, h('strong', null, 'לא נמדד: '), mixed(r.stateReason || LOGIN_STATE[r.state] || r.state), dismiss));
    }
    const rows = (r.after || []).map((a) => {
      const b = (r.before || []).find((x) => x.kind === a.kind);
      let beforeTxt = 'לפני: אין קריאה';
      if (b) {
        const e = effective(b);
        const how = b.provenance === 'measured' ? 'נמדד' : b.provenance === 'sample' ? 'דגימה' : 'הערכה';
        beforeTxt = e.prov === 'unknown' && b.percent == null ? `לפני: לא ידוע (${b.expired ? 'החלון התאפס' : 'אין קריאה'})` : null;
        if (!beforeTxt) beforeTxt = [`לפני: `, num(pct(b.percent)), ` (${how} ${ago(b.at)})`];
      }
      return h('li', { 'data-key': a.kind },
        h('span', { class: 'w-label' }, a.label || a.kind),
        h('span', { class: 'before' }, beforeTxt),
        h('span', { class: 'now' }, 'עכשיו: ', num(pct(a.percent), 'strong')));
    });
    const id = r.identity || {};
    const idLine = id.matches === false
      ? h('span', { class: 'warn-text' }, 'הטוקן שייך לחשבון אחר: ', ltr(id.email || id.accountUuid || 'לא ידוע'))
      : id.matches === true ? h('span', null, 'הזהות אומתה: ', ltr(id.email || id.accountUuid)) : h('span', { class: 'muted' }, 'הזהות לא נבדקה');
    return h('div', { class: 'strip good', 'data-key': 'strip', role: 'status' },
      h('div', { class: 'strip-head' },
        h('strong', null, 'נמדד עכשיו'),
        h('span', { class: 'muted' }, ' דרך ', ltr(r.via), ` · ${nf1.format((r.tookMs || 0) / 1000)} שנ׳`),
        r.refreshedToken ? h('span', { class: 'chip' }, 'הטוקן רוענן') : null,
        r.probed ? h('span', { class: 'chip' }, 'רץ תור Haiku אחד') : null,
        dismiss),
      h('ul', { class: 'cmp' }, rows.length ? rows : h('li', null, 'השרת לא החזיר חלונות')),
      h('div', { class: 'strip-id' }, idLine));
  }

  function accountCard(acc) {
    const measuring = ui.measuring[acc.key] || (ui.measuringAll ? { startedAt: ui.measuringAll, mode: null } : null);
    const st = ui.strips[acc.key];
    const mode = refreshModeFor(acc, st);
    const can = acc.measure && acc.measure.possible;
    const elapsed = measuring ? Math.round((Date.now() - measuring.startedAt) / 1000) : 0;
    const live = sessionsOn(acc);

    const measureBtn = h('button', {
      type: 'button', class: 'btn', 'data-action': 'measure', 'data-key-id': acc.key,
      disabled: !!measuring || !can || !!ui.measuringAll, 'aria-busy': measuring ? 'true' : null,
      title: !can && acc.measure && acc.measure.note ? acc.measure.note : null,
    }, measuring && !measuring.mode ? `מודד… ${elapsed} שנ׳` : 'מדוד עכשיו');

    const offer = mode && !(st && st.result && st.result.state === 'ok')
      ? ui.confirmRefresh[acc.key]
        ? h('div', { class: 'offer open', 'data-key': 'offer' },
            h('p', null, REFRESH_TEXT[mode]),
            h('div', { class: 'row-actions' },
              h('button', { type: 'button', class: 'btn primary', 'data-action': 'measure-refresh-go', 'data-key-id': acc.key, 'data-mode': mode, disabled: !!measuring },
                measuring && measuring.mode ? `מודד עם רענון… ${elapsed} שנ׳` : REFRESH_GO[mode]),
              h('button', { type: 'button', class: 'btn ghost', 'data-action': 'measure-refresh-cancel', 'data-key-id': acc.key, disabled: !!measuring }, 'ביטול')))
        : h('div', { class: 'offer', 'data-key': 'offer' },
            h('button', { type: 'button', class: 'btn', 'data-action': 'measure-refresh', 'data-key-id': acc.key, disabled: !!measuring || !!ui.measuringAll }, 'מדוד עם רענון'),
            h('span', { class: 'muted' }, REFRESH_HINT[mode]))
      : null;

    return h('article', { class: 'card', 'data-key': acc.key, 'aria-labelledby': `acc-${cssId(acc.key)}` },
      h('header', { class: 'card-head' },
        h('div', { class: 'who' },
          h('h2', { id: `acc-${cssId(acc.key)}` }, acc.email ? ltr(acc.email) : h('span', null, 'חשבון ללא זהות ', ltr(acc.key.replace(/^label:/, '')))),
          acc.plan ? h('span', { class: 'chip plan' }, ltr(acc.plan)) : null,
          acc.org ? h('span', { class: 'muted org' }, acc.org) : null),
        h('div', { class: 'card-actions' }, measureBtn)),
      h('ul', { class: 'logins' }, foldLogins(acc).map((l) =>
        h('li', { 'data-key': l.id },
          h('span', { class: ['dot', `ls-${l.state}`], 'aria-hidden': 'true' }),
          ltr(l.label, 'mono login-label'),
          h('span', { class: 'login-kind' }, loginKind(l),
            l.kind === 'shared' ? (l.vaultAlias ? '; רשומה בכספת בשם ' : ', פעילה עכשיו') : '',
            l.vaultAlias ? ltr(l.vaultAlias, 'mono') : '',
            l.activeShared ? ' · היא הכניסה המשותפת עכשיו' : '',
            l.users && l.users.length ? ` · של ${l.users.join(', ')}` : ''),
          h('span', { class: ['login-state', `ls-${l.state}`] }, loginState(l)),
          l.state !== 'invalid' && l.stateReason ? h('span', { class: 'muted reason' }, mixed(l.stateReason)) : null,
          loginExpiry(l),
          routeChips(l.id),
          h('span', { class: 'muted sess-count' }, l.sessionCount === 1 ? 'סשן אחד' : l.sessionCount ? `${l.sessionCount} סשנים` : ''),
          foreignSessionsText(l).map((t, i) => h('span', { class: 'warn-text small foreign-sessions', 'data-key': `fs-${i}` }, mixed(t)))))),
      h('div', { class: 'windows' }, acc.windows.length ? acc.windows.map(windowRow) : h('p', { class: 'empty' }, 'אין קריאות לחשבון הזה עדיין.')),
      !can && acc.measure && acc.measure.note ? h('p', { class: 'measure-note', 'data-key': 'note' }, mixed(acc.measure.note)) : null,
      offer,
      strip(acc),
      errorLine(`measure-${acc.key}`),
      h('footer', { class: 'card-foot' },
        h('span', null, live.length ? [live.length === 1 ? 'סשן חי אחד: ' : `${live.length} סשנים חיים: `, live.slice(0, 4).map((s, i) => [i ? ' · ' : '', ltr(s.id, 'mono'), s.name ? [' ', mixed(s.name)] : '']), live.length > 4 ? ` ועוד ${live.length - 4}` : ''] : 'אין סשנים חיים'),
        h('span', { class: 'muted' }, acc.lastMeasure && acc.lastMeasure.at ? ['מדידה אחרונה ', ago(acc.lastMeasure.at), acc.lastMeasure.via ? [' דרך ', ltr(acc.lastMeasure.via)] : ''] : 'לא נמדד מעולם')));
  }
  const cssId = (k) => k.replace(/[^a-zA-Z0-9_-]/g, '_');

  // policyLogic:start (pure; test/ui-server.js extracts and runs this block)
  function hasCandidate(r) {
    return !!(r && Array.isArray(r.candidates) && r.candidates.some((c) => c.main && c.main.eligible));
  }
  /**
   * What the policy card may claim. The route file is what the launcher follows; `computed` is the
   * decision made now from the same store the account cards read. Red only when both have nobody.
   */
  function policyFlags(p) {
    const file = (p && p.route) || null;
    const comp = (p && p.computed) || null;
    const red = !!file && !hasCandidate(file) && (comp ? !hasCandidate(comp) : true);
    const diffs = [];
    if (file && comp) {
      for (const kind of ['main', 'fable']) {
        const fh = file[kind] ? file[kind].home : null;
        const ch = comp[kind] ? comp[kind].home : null;
        if (ch && ch !== fh) diffs.push({ kind, choice: comp[kind] });
      }
    }
    const h = (p && p.health) || null;
    const health = h && h.consecutiveFailures > 0
      ? { stage: (h.lastError && h.lastError.stage) || null, at: (h.lastError && h.lastError.at) || h.lastAttemptAt || null, nextTryAt: h.nextTryAt || null, count: h.consecutiveFailures }
      : null;
    return { red, diffs, health, noFile: !file, computedMain: (comp && comp.main) || null };
  }
  /**
   * Logins ending within `soonMs`: one entry per account and login end. Ends within an hour of each
   * other are one end (the COFOUNDER feed gives whole seconds, a vault blob milliseconds); the entry is
   * named by a home login (shared or env) before a vault entry.
   */
  function expiringLogins(accounts, now, soonMs) {
    const HOUR = 3600 * 1000;
    const out = [];
    for (const a of accounts || []) {
      const ls = (a.logins || []).slice().sort((x, y) => Number(x.kind === 'vault') - Number(y.kind === 'vault'));
      const mine = [];
      for (const l of ls) {
        // only logins that are alive: never a slot marked dead, never a home with no login
        if (l.state === 'invalid' || l.state === 'no_login' || l.invalidSince) continue;
        if (l.loginExpiresAt == null || l.loginExpiresAt <= now || l.loginExpiresAt - now > soonMs) continue;
        if (mine.some((e) => Math.abs(e.at - l.loginExpiresAt) < HOUR)) continue;
        mine.push({ id: l.id, label: l.label, kind: l.kind, at: l.loginExpiresAt, account: a.key });
      }
      out.push(...mine);
    }
    return out.sort((x, y) => x.at - y.at);
  }
  // Identity is read from the credential, never from a label: the account a home holds is the
  // account (in the accounts section) whose logins include that home's login, at render time.
  const pad2 = (n) => String(n).padStart(2, '0');
  const dm = (ms) => { const d = new Date(ms); return `${d.getDate()}.${d.getMonth() + 1}`; };
  const dmhm = (ms) => { const d = new Date(ms); return `${d.getDate()}.${d.getMonth() + 1} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const loginIdOfHome = (home) => (home === 'shared' ? 'shared' : home ? `env:${home}` : null);
  function homeIdentity(accounts, home) {
    const id = loginIdOfHome(home);
    const a = (accounts || []).find((x) => (x.logins || []).some((l) => l.id === id));
    return a ? { key: a.key, email: a.email || null } : null;
  }
  /**
   * The policy card's first line: where new work starts (the route's main when the route is fresh,
   * else the shared home), named by the real identity of that home now. `recomputing` when the
   * route recorded another account for that home than the one it holds now.
   */
  function policyHeadline(p, accounts) {
    const route = (p && p.route) || null;
    const main = route && route.main ? route.main : null;
    const home = p && p.fresh && main ? main.home : 'shared';
    const recorded = main && main.home === home ? main : null;
    const real = homeIdentity(accounts, home);
    const recomputing = !!(real && recorded && recorded.accountKey && real.key !== recorded.accountKey);
    const email = real ? real.email : recorded ? recorded.email || null : null;
    return { home, email, key: real ? real.key : recorded ? recorded.accountKey || null : null, recomputing };
  }
  /** Does the account still have a login that may be alive (a home login that is there, or a vault copy not known dead)? */
  function hasLivingLogin(accounts, uuid) {
    const a = (accounts || []).find((x) => x.key === uuid);
    if (!a) return false;
    return (a.logins || []).some((l) => (l.kind === 'vault' ? l.state === 'ok' || l.state === 'expired' : l.state === 'ok' || l.state === 'expired' || l.state === 'unreachable'));
  }
  /**
   * The command that renews an account without a living login: a login in a home of its own (its
   * home when it has one, else one named by its vault slot), which stops no running session.
   */
  function renewCommand(accounts, who) {
    const a = (accounts || []).find((x) => x.key === who.accountUuid);
    const env = a && (a.logins || []).find((l) => l.kind === 'env');
    return `claude-switch login ${env ? env.id.slice(4) : who.slot || 'account'}`;
  }
  /** The lines shown for 24 h after a login made outside claude-switch (shared-login.json lastEvent). */
  function outsideLoginLines(sl, accounts, now) {
    const ev = sl && sl.lastEvent;
    if (!ev || typeof ev.at !== 'number' || now - ev.at > 24 * 3600 * 1000 || now < ev.at - 60000) return [];
    const to = ev.to || {};
    const from = ev.from || {};
    const until = ev.loginEndAfter != null ? `בתוקף עד ${dm(ev.loginEndAfter)}` : null;
    const out = [];
    if (ev.action === 'renewed') {
      out.push({ key: 'renewed', text: `הכניסה של ${to.email || to.slot || 'החשבון'} חודשה ב-login מהטרמינל${until ? `; ${until}` : ''}${ev.loginEndBefore != null ? ` (היה ${dm(ev.loginEndBefore)})` : ''}.` });
      return out;
    }
    if (ev.action !== 'followed-outside-login' && ev.action !== 'added-outside-login') return out;
    out.push({ key: 'outside-login', text: `ב-${dmhm(ev.at)} נעשה login מחוץ ל-claude-switch בתיקייה המשותפת: ${to.email || to.slot || 'חשבון לא מזוהה'}${from.email ? ` במקום ${from.email}` : ''}. הכניסה נקלטה${until ? `; ${until}` : ''}.` });
    if (from.accountUuid && from.accountUuid !== to.accountUuid && !hasLivingLogin(accounts, from.accountUuid)) {
      out.push({ key: 'no-live-login', text: `ל-${from.email || from.slot} אין כרגע כניסה חיה; נדרש login.`, renewCommand: renewCommand(accounts, from) });
    }
    return out;
  }
  /** One line on a home's row: its sessions that began on another account than the one it holds now. */
  function foreignSessionsText(l) {
    return ((l && l.foreignSessions) || []).filter((f) => f && f.count > 0).map((f) => {
      const who = f.email || 'חשבון אחר';
      return f.count === 1 ? `סשן אחד התחיל על ${who} ויבקש לבחור חשבון בהודעה הבאה` : `${f.count} סשנים התחילו על ${who} ויבקשו לבחור חשבון בהודעה הבאה`;
    });
  }
  /** The vault entry that is the live shared login is the shared login itself: one line, not two. */
  function foldLogins(acc) {
    const logins = (acc && acc.logins) || [];
    const shared = logins.find((l) => l.kind === 'shared');
    if (!shared) return logins;
    const alias = logins.filter((l) => l.kind === 'vault' && l.activeShared);
    if (!alias.length) return logins;
    return logins.filter((l) => !alias.includes(l)).map((l) => (l === shared ? Object.assign({}, l, { vaultAlias: alias.map((v) => v.label).join(', ') }) : l));
  }
  // policyLogic:end

  // ---------------------------------------------------------------- policy (SPEC 12)
  const RULE_TEXT = {
    soonest_reset: 'מתאפס ראשון מבין מי שנשאר לו יותר מאחוז',
    main_has_fable: 'לחשבון של העבודה החדשה יש גם Fable',
    soonest_fable_reset: 'מתאפס ראשון מבין מי שנשאר לו יותר מאחוז של Fable',
    stay: 'אין חשבון שמיש, ולכן נשארים על האחרון',
  };
  const homeOfLogin = (id) => (id === 'shared' ? 'shared' : id && id.startsWith('env:') ? id.slice(4) : null);
  const loginOfHome = (home) => (home === 'shared' ? 'shared' : home ? `env:${home}` : null);
  function policyRoute() {
    const p = data('policy');
    return p && p.route ? p : null;
  }
  function candidateOfLogin(loginId) {
    const p = policyRoute();
    const home = homeOfLogin(loginId);
    if (!p || !home) return null;
    return (p.route.candidates || []).find((c) => c.home === home) || null;
  }
  /**
   * Where new work really starts, as policy-tick.resolve decides it: the route when it is fresh,
   * else the shared dir; Fable work with no Fable route starts on main.
   */
  function effectiveHomes() {
    const p = policyRoute();
    if (!p || !p.fresh) return { main: 'shared', fable: 'shared', fallback: true };
    return { main: p.route.main ? p.route.main.home : 'shared', fable: p.route.fable ? p.route.fable.home : p.route.main ? p.route.main.home : 'shared', fallback: false };
  }
  function routeChips(loginId) {
    const eff = effectiveHomes();
    const home = homeOfLogin(loginId);
    if (!home || !data('policy')) return null;
    return [
      eff.main === home ? h('span', { class: 'chip route-main', 'data-key': 'rc-main' }, 'עבודה חדשה כאן') : null,
      eff.fable === home ? h('span', { class: 'chip route-fable', 'data-key': 'rc-fable' }, 'Fable כאן') : null,
    ];
  }
  const who = (c) => h('span', { class: 'seq' }, c.email ? ltr(c.email) : h('span', { class: 'muted' }, 'חשבון לא מזוהה'), h('span', { class: 'muted' }, '(', ltr(c.home, 'mono'), ')'));
  function readingWindow(r, kind, label) {
    if (!r) return null;
    return { kind, label, percent: r.percent, resetsAt: r.resetsAt, provenance: 'measured', origin: 'מדידה של המדיניות', at: r.at, expired: false };
  }
  const pctCell = (r) => (r ? h('div', null, num(pct(r.percent)), r.resetsAt ? h('div', { class: 'muted small' }, `מתאפס ${shortDate(r.resetsAt)}`) : null) : h('span', { class: 'muted' }, 'לא נמדד'));
  const reasonCell = (x, chosen) => (x && x.eligible ? h('span', { class: ['chip', chosen ? 'chosen' : 'cand'] }, chosen ? 'נבחר' : 'מועמד') : h('span', { class: 'muted small' }, mixed((x && x.reasonText) || 'לא מועמד')));

  /** Candidates as the policy sorts them: eligible first by weekly reset (fuller first on a tie, then name), then the rest. */
  function sortCandidates(list) {
    const el = list.filter((c) => c.main && c.main.eligible).sort((a, b) => {
      const ra = a.weekly && a.weekly.resetsAt != null ? a.weekly.resetsAt : Infinity;
      const rb = b.weekly && b.weekly.resetsAt != null ? b.weekly.resetsAt : Infinity;
      if (ra !== rb) return ra - rb;
      const pa = a.weekly ? a.weekly.percent : -1;
      const pb = b.weekly ? b.weekly.percent : -1;
      if (pa !== pb) return pb - pa;
      return collator.compare(a.home, b.home);
    });
    return el.concat(list.filter((c) => !(c.main && c.main.eligible)));
  }

  /** A home's readings in the decision made now (the same store as the cards), when there is one. */
  function computedCand(home) {
    const p = data('policy');
    const c = p && p.computed && p.computed.candidates;
    return (c && c.find((x) => x.home === home)) || null;
  }
  function readError(home) {
    const p = data('policy');
    const ph = p && p.health && p.health.perHome && p.health.perHome[home];
    if (!ph || !ph.lastReadError) return null;
    return `קריאה נכשלה ב-${dateTime(ph.lastReadError.at)}${ph.retryAt ? `, ניסיון הבא ${dateTime(ph.retryAt)}` : ''}`;
  }

  function policyCard() {
    const ps = sec('policy');
    const p = data('policy');
    if (!ps) return null;
    if (!p && firstRun('policy')) return h('section', { class: 'policy-card', 'data-key': 'policy' }, firstRunNote('policy-first'));
    const kids = [h('div', { class: 'pc-head' }, h('h2', null, 'המעבר האוטומטי'),
      p && p.route ? h('span', { class: 'muted small' }, `המדיניות חישבה ${ago(p.route.tickAt)}`) : null)];
    const route = p && p.route;
    const flags = policyFlags(p);
    const healthLine = () => (flags.health
      ? h('p', { class: 'muted small pc-quiet', 'data-key': 'health' },
          `הבדיקה האחרונה לא הצליחה לקרוא (${flags.health.stage || 'שלב לא ידוע'}, ${flags.health.at ? dateTime(flags.health.at) : 'מועד לא ידוע'}); ניסיון הבא ${flags.health.nextTryAt ? dateTime(flags.health.nextTryAt) : 'לא ידוע'}. ההחלטה נשענת על המדידות האחרונות.`)
      : null);
    if (!route) {
      kids.push(h('div', { class: 'band warn', role: 'status', 'data-key': 'nofile' },
        h('strong', null, 'אין מסלול כתוב: עבודה חדשה מתחילה על הכניסה המשותפת'),
        flags.computedMain ? h('div', { class: 'seq wrap' }, h('span', null, 'החישוב הנוכחי:'), who(flags.computedMain)) : null,
        h('div', { class: 'muted small' }, mixed((p && p.error) || (ps && ps.error) || 'route.json לא נקרא'))));
      kids.push(healthLine());
      if (p && p.mode !== 'route') kids.push(h('p', { class: 'muted small mode-line' }, 'מצב ישן: המדיניות מחשבת ומציגה, אבל המעבר האוטומטי עוד לא הופעל'));
      return h('section', { class: 'policy-card', 'data-key': 'policy' }, kids);
    }
    // Red only when the file and the decision made now both have nobody (01:16 lesson).
    if (flags.red) {
      kids.push(h('div', { class: 'band bad', role: 'alert', 'data-key': 'alert' },
        h('strong', null, 'אין חשבון שמיש כרגע. נשארים על ', route.main ? (route.main.email ? ltr(route.main.email) : ltr(route.main.home, 'mono')) : 'הכניסה המשותפת', '.'),
        route.alert ? h('div', null, mixed(route.alert.text)) : null,
        route.alert ? h('div', { class: 'small' }, `מאז ${dateTime(route.alert.since)} (${ago(route.alert.since)})`) : null));
    }
    for (const dfx of flags.diffs) {
      kids.push(h('div', { class: 'band warn', role: 'status', 'data-key': `diff-${dfx.kind}` },
        h('span', { class: 'seq wrap' },
          h('strong', null, dfx.kind === 'fable' ? 'Fable, החישוב הנוכחי:' : 'החישוב הנוכחי:'), h('span', null, who(dfx.choice), '.'),
          h('span', null, `הקובץ שלפיו נפתחת עבודה חדשה עוד לא התעדכן (חושב ${ago(route.tickAt)})`))));
    }
    kids.push(healthLine());
    // The launcher falls back to the shared dir whenever the route is not fresh (stayed or not).
    if (!p.fresh || !p.service.installed) {
      const last = p.service.lastTickAt || route.tickAt;
      kids.push(h('div', { class: 'band warn', role: 'status', 'data-key': 'stale' },
        h('strong', null, `המדיניות לא רצה מאז ${last ? dateTime(last) : 'מועד לא ידוע'}; עבודה חדשה מתחילה על הכניסה המשותפת`),
        !p.service.installed ? h('div', { class: 'small' }, 'שירות המדיניות לא מותקן (claude-switch policy install)') : null));
    }
    const main = route.main;
    const accs = (data('accounts') && data('accounts').accounts) || [];
    // The first line answers one question: which account new work starts on, read from the routed home's credential now.
    const head = policyHeadline(p, accs);
    const onMain = !!(main && head.home === main.home);
    kids.push(h('div', { class: 'pc-line', 'data-key': 'l1' },
      h('div', { class: 'pc-what' }, 'עבודה חדשה מתחילה על:'),
      h('div', { class: 'pc-body' },
        h('span', { class: 'seq' }, head.email ? ltr(head.email) : h('span', { class: 'muted' }, 'חשבון לא מזוהה'), h('span', { class: 'muted' }, '(', ltr(head.home, 'mono'), ')')),
        head.recomputing ? h('div', { class: 'muted small', 'data-key': 'recomputing' }, 'המסלול נכתב כשבתיקייה הזו הייתה כניסה של חשבון אחר; הוא מחושב מחדש בריצה הבאה') : null,
        onMain ? h('div', { class: 'muted small' }, 'הכלל: ', RULE_TEXT[main.rule] || main.rule) : null,
        onMain && main.weekly && !head.recomputing ? windowRow(readingWindow(main.weekly, 'weekly_all', 'שבועי (הכל)')) : null)));
    for (const x of outsideLoginLines(p.sharedLogin, accs, Date.now())) {
      kids.push(h('p', { class: x.key === 'no-live-login' ? 'notice warn' : 'pc-quiet', 'data-key': x.key, role: 'status' }, mixed(x.text),
        x.renewCommand ? [' לחידוש, בטרמינל: ', cmdEl(x.renewCommand)] : null));
    }
    const fable = route.fable;
    kids.push(h('div', { class: 'pc-line', 'data-key': 'l2' },
      h('div', { class: 'pc-what' }, 'עבודה שצריכה Fable:'),
      h('div', { class: 'pc-body' },
        !fable ? (route.fableNote ? h('span', null, mixed(route.fableNote)) : h('span', null, 'אין כרגע חשבון עם Fable'))
          : main && fable.home === main.home ? h('span', null, 'אותו חשבון')
          : [who(fable), h('div', { class: 'muted small' }, 'הכלל: ', RULE_TEXT[fable.rule] || fable.rule),
             fable.fableWindow ? windowRow(readingWindow(fable.fableWindow, 'weekly_scoped:fable', 'שבועי Fable')) : null])));
    const nx = route.next;
    // Sessions keep the account they began on; one quiet line says how many do so now.
    const sd = data('sessions');
    if (main && sd) {
      const elsewhere = sd.sessions.filter((x) => {
        const hm = homeOfLogin(x.login && x.login.id);
        return hm && hm !== main.home;
      }).length;
      if (elsewhere) kids.push(h('p', { class: 'muted small pc-quiet', 'data-key': 'elsewhere' }, elsewhere === 1 ? 'סשן אחד רץ וממשיך על החשבון שהתחיל בו' : `${elsewhere} סשנים רצים ממשיכים על החשבון שהתחילו בו`));
    }
    kids.push(h('div', { class: 'pc-line', 'data-key': 'l3' },
      h('div', { class: 'pc-what' }, 'המעבר הבא:'),
      h('div', { class: 'pc-body' }, !nx ? h('span', null, 'אין מעבר מתוכנן')
        : h('span', { class: 'seq wrap' },
            h('span', null, `${when(nx.at)} (${until(nx.at)}), כש-`),
            main ? (onMain && head.email ? ltr(head.email) : main.email ? ltr(main.email) : ltr(main.home, 'mono')) : h('span', null, 'החשבון הנוכחי'),
            h('span', null, 'מתאפס. הבא בתור:'),
            nx.then ? (nx.then.email ? ltr(nx.then.email) : ltr(nx.then.home, 'mono')) : h('span', null, 'לא ידוע'),
            nx.then ? h('span', { class: 'muted' }, '(', ltr(nx.then.home, 'mono'), ')') : null),
        nx ? h('div', { class: 'muted small' }, 'תוכנית, לא הבטחה: מחושבת מחדש בכל ריצה של המדיניות') : null)));
    if (p.mode !== 'route') kids.push(h('p', { class: 'muted small mode-line', 'data-key': 'mode' }, 'מצב ישן: המדיניות מחשבת ומציגה, אבל המעבר האוטומטי עוד לא הופעל'));

    const open = ui.expanded.has('policy-table');
    const cands = sortCandidates(route.candidates || []);
    kids.push(h('div', { class: 'pc-table', 'data-key': 'table' },
      h('button', { type: 'button', class: 'expander', 'data-action': 'expand', 'data-fam': 'policy-table', 'aria-expanded': open ? 'true' : 'false' },
        chevron(open), h('span', null, `כל החשבונות לפי הסדר (${cands.length + (route.parked || []).length})`)),
      open ? h('table', { class: 'grid' },
        h('thead', null, h('tr', null, ['בית', 'חשבון', 'שבועי', 'Fable', 'עבודה חדשה', 'Fable'].map((t, i) => h('th', { scope: 'col', 'data-key': String(i) }, t)))),
        h('tbody', null,
          cands.map((c) => {
            const now = computedCand(c.home) || c;
            const rerr = readError(c.home);
            return h('tr', { 'data-key': `pc-${c.home}`, class: main && c.home === main.home ? 'chosen-row' : null },
            h('td', null, ltr(c.home, 'mono'), rerr ? h('div', { class: 'muted small' }, rerr) : null),
            h('td', null, c.email ? ltr(c.email) : h('span', { class: 'muted' }, '—')),
            h('td', null, pctCell(now.weekly)),
            h('td', null, pctCell(now.fableWindow)),
            h('td', null, reasonCell(c.main, main && c.home === main.home)),
            h('td', null, reasonCell(c.fable, fable && c.home === fable.home)));
          }),
          (route.parked || []).map((x) => h('tr', { 'data-key': `pk-${x.vaultId}`, class: 'parked' },
            h('td', null, ltr(x.vaultId, 'mono')),
            h('td', null, x.email ? ltr(x.email) : h('span', { class: 'muted' }, '—')),
            h('td', { colspan: 4 }, h('span', { class: 'muted small' }, 'אין בית: רק בכספת'), x.reasonText ? h('span', { class: 'muted small' }, ' · ', x.reasonText) : null,
              x.why ? h('span', { class: 'muted small' }, ' · ', mixed(x.why)) : null,
              x.renewCommand ? h('span', { class: 'small' }, ' · לחידוש, בטרמינל: ', cmdEl(x.renewCommand)) : null))))) : null));
    return h('section', { class: ['policy-card', flags.red ? 'has-alert' : null], 'data-key': 'policy' }, kids);
  }

  function renderAccounts() {
    const d = data('accounts');
    const s = sec('accounts');
    const kids = [];
    const nLogins = d ? d.accounts.reduce((a, x) => a + x.logins.length, 0) : 0;
    kids.push(h('div', { class: 'toolbar', 'data-key': 'toolbar' },
      h('h1', null, 'חשבונות'),
      d ? h('span', { class: 'muted' }, `${d.accounts.length} חשבונות · ${nLogins} כניסות`) : null,
      d && d.cofounder ? h('span', { class: 'muted' }, d.cofounder.available ? 'מקור COFOUNDER זמין' : `מקור COFOUNDER לא זמין${d.cofounder.error ? `: ${d.cofounder.error}` : ''}`) : null,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', 'data-action': 'measure-all', disabled: !!ui.measuringAll || !d || !d.accounts.length || Object.keys(ui.measuring).length > 0, 'aria-busy': ui.measuringAll ? 'true' : null },
        ui.measuringAll ? `מודד הכל… ${Math.round((Date.now() - ui.measuringAll) / 1000)} שנ׳` : 'מדוד הכל')));
    kids.push(...sectionNotices(['accounts']));
    kids.push(policyCard());
    if (d) {
      const soon = expiringLogins(d.accounts, Date.now(), SOON_MS);
      if (soon.length) {
        kids.push(h('p', { class: 'notice warn seq wrap', 'data-key': 'expiring', role: 'status' },
          h('strong', null, soon.length === 1 ? 'כניסה אחת פגה בקרוב:' : `${soon.length} כניסות פגות בקרוב:`),
          soon.map((l, i) => h('span', { class: 'seq', 'data-key': l.id }, ltr(l.label, 'mono'), h('span', null, `ב-${shortDate(l.at)}${i < soon.length - 1 ? ',' : ''}`)))));
      }
    }
    if (ui.errors['measure-all']) kids.push(h('p', { class: 'inline-error', 'data-key': 'err-all', role: 'alert' }, ui.errors['measure-all']));
    if (!d) kids.push(firstRun('accounts') ? firstRunNote('empty') : h('p', { class: 'empty', 'data-key': 'empty' }, 'אין נתוני חשבונות.'));
    else if (!d.accounts.length) kids.push(h('p', { class: 'empty', 'data-key': 'empty' }, 'לא נמצאו חשבונות במחשב הזה.'));
    else kids.push(h('div', { class: 'cards', 'data-key': 'cards' }, sortAccounts(d.accounts).map(accountCard)));
    kids.push(h('p', { class: 'legend', 'data-key': 'legend' },
      h('span', { class: 'swatch solid', 'aria-hidden': 'true' }), 'נמדד או דגימה מסשן חי',
      h('span', { class: 'swatch hatched', 'aria-hidden': 'true' }), 'הערכה (קריאה ישנה, לא נמדד)',
      h('span', { class: 'muted' }, ' · כחול עד 70%, כתום עד 90%, אדום מעל. כל מספר מציין מאיפה הגיע ומתי.')));
    return kids;
  }

  // ---------------------------------------------------------------- sessions
  const STATUS = { working: 'עובד', idle: 'ממתין', done: 'סיים', blocked: 'חסום על שאלה', unknown: 'לא ידוע' };
  const STATUS_ORDER = { working: 0, blocked: 1, idle: 2, done: 3, unknown: 4 };
  const KIND = { herdr: null, headless: 'claude -p ברקע', desktop: 'אפליקציית Claude', other: 'מחוץ ל-herdr' };
  const collator = new Intl.Collator('he', { numeric: true, sensitivity: 'base' });
  const COLS = [
    { key: 'status', label: 'מצב', type: 'num', v: (s) => STATUS_ORDER[s.status] ?? 9 },
    { key: 'name', label: 'סשן', type: 'text', v: (s) => s.name || s.title || s.id },
    { key: 'login', label: 'כניסה ומודל', type: 'text', v: (s) => (s.login && s.login.label) || '' },
    { key: 'ctx', label: 'הקשר', type: 'num', v: (s) => (s.context && ctxAge(s.context) !== 'gone' ? s.context.tokens : -1) },
    { key: 'usd', label: 'עלות', type: 'num', v: (s) => (s.usd == null ? -1 : s.usd) },
    { key: 'cpu', label: 'מעבד', type: 'num', v: (s) => s.cpuPct || 0 },
    { key: 'mem', label: 'זיכרון', type: 'num', v: (s) => s.rssBytes || 0 },
    { key: 'procs', label: 'תהל׳', type: 'num', v: (s) => s.procCount || 0 },
    { key: 'age', label: 'גיל ופעילות', type: 'num', v: (s) => (s.startedAt ? Date.now() - s.startedAt : -1) },
    { key: 'holds', label: 'מחזיק' },
    { key: 'actions', label: 'פעולות' },
  ];

  function accountOfLogin(loginId) {
    const d = data('accounts');
    if (!d || !loginId) return null;
    return d.accounts.find((a) => a.logins.some((l) => l.id === loginId)) || null;
  }

  function holdsText(s) {
    const H = s.holds || {};
    const out = [];
    if (H.known === false) out.push('לא ידוע (נחשב תפוס)');
    if (H.team) out.push(`צוות של ${H.team}`);
    if (H.jobs) out.push(`${H.jobs} עבודות רקע`);
    if (H.limit) out.push(`ממתין לאיפוס מכסה`);
    return out;
  }

  /** A context reading: fresh, old (over 24 h, muted and marked) or gone (over 7 days, not shown as a number). */
  function ctxAge(c) {
    if (!c || c.at == null) return 'fresh';
    const age = Date.now() - c.at;
    if (age > 7 * 86400000) return 'gone';
    if (age > 86400000) return 'old';
    return 'fresh';
  }

  function resumeLine(sessionId) {
    const cmd = `claude --resume ${sessionId}`;
    return h('div', { class: 'resume' },
      h('code', { class: 'mono copyable', dir: 'ltr', 'data-key': 'cmd' }, cmd),
      h('button', { type: 'button', class: 'btn ghost small', 'data-action': 'copy', 'data-text': cmd }, ui.copied === cmd ? 'הועתק' : 'העתק'),
      h('span', { class: 'muted small' }, mixed("Claude Code ישאל על איזה חשבון להמשיך. הבחירה 'Copy to ... and continue' ממשיכה בעותק של השיחה על החשבון הפעיל.")));
  }

  function sessionRow(s, max) {
    const cand = candidateOfLogin(s.login && s.login.id);
    const spent = !!(cand && cand.main && cand.main.reason === 'floor');
    const acc = accountOfLogin(s.login && s.login.id);
    const busyClose = ui.busy.has(`close-${s.id}`);
    const holds = holdsText(s);
    return h('tr', { 'data-key': s.id, class: [s.self ? 'self' : null, s.protected ? 'protected' : null] },
      h('td', { class: 'c-status' },
        h('span', { class: ['sdot', `ss-${s.status}`], 'aria-hidden': 'true' }),
        h('span', null, STATUS[s.status] || s.status),
        KIND[s.kind] ? h('div', { class: 'muted small' }, mixed(KIND[s.kind])) : null),
      h('td', { class: 'c-name' }, h('div', { class: 'nm' },
        h('div', { class: 'line1', title: [s.name, s.title && s.title !== s.name ? s.title : null].filter(Boolean).join(' - ') || null },
          s.name ? h('strong', { class: 'clamp auto', dir: 'auto' }, s.name) : h('strong', { class: 'clamp' }, ltr(s.id, 'mono')),
          s.title && s.title !== s.name ? h('span', { class: 'title clamp auto', dir: 'auto' }, s.title) : null,
          s.protected ? h('span', { class: 'chip prot' }, 'מוגן') : null,
          s.self ? h('span', { class: 'chip' }, 'הפאנל נפתח מכאן') : null,
          s.agent && s.agent !== 'claude' ? h('span', { class: 'chip' }, ltr(s.agent)) : null,
          spent ? h('span', { class: 'chip spent' }, 'על חשבון שנגמר') : null),
        h('div', { class: 'line2', title: s.cwd || null },
          ltr(s.id, 'mono muted'),
          s.cwd ? h('span', { class: 'ell' }, ltr(s.cwd.replace(/^\/Users\/[^/]+/, '~'), 'mono muted')) : null),
        spent && s.sessionId ? resumeLine(s.sessionId) : null)),
      h('td', { class: 'c-login', title: acc && acc.email ? acc.email : null },
        h('div', null, s.login && s.login.label ? ltr(s.login.label, 'mono') : h('span', { class: 'muted' }, 'לא ידוע')),
        h('div', { class: 'muted small' }, s.model ? ltr(s.model, 'mono') : '—')),
      h('td', { class: ['c-ctx', s.context && ctxAge(s.context) === 'old' ? 'ctx-old' : null] },
        s.context && ctxAge(s.context) === 'gone'
          ? h('span', { class: 'muted small' }, `לא ידוע (קריאה אחרונה ${ago(s.context.at)})`)
          : s.context
          ? [h('div', null, num(`${tokens(s.context.tokens)} / ${s.context.window ? tokens(s.context.window) : '?'}`)),
             s.context.percent != null ? bar(s.context.percent, { cls: 'thin', label: `הקשר ${pct(s.context.percent)}` }) : null,
             h('div', { class: 'muted small' }, s.context.provenance === 'sensor' ? 'חיישן' : 'תמליל', ' · ', ago(s.context.at), ctxAge(s.context) === 'old' ? h('span', { class: 'chip old' }, 'ישן') : null)]
          : h('span', { class: 'muted' }, '—')),
      h('td', { class: 'c-num' }, s.usd == null ? h('span', { class: 'muted' }, '—') : num(`$${nf2.format(s.usd)}`)),
      h('td', { class: 'c-num c-meter' }, num(`${nf1.format(s.cpuPct || 0)}%`), h('div', { class: 'inline', 'aria-hidden': 'true' }, h('div', { class: 'fill', style: { '--p': `${max.cpu ? Math.min(100, (100 * (s.cpuPct || 0)) / max.cpu) : 0}%` } }))),
      h('td', { class: 'c-num c-meter' }, num(bytes(s.rssBytes)), h('div', { class: 'inline', 'aria-hidden': 'true' }, h('div', { class: 'fill', style: { '--p': `${max.mem ? Math.min(100, (100 * (s.rssBytes || 0)) / max.mem) : 0}%` } }))),
      h('td', { class: 'c-num' }, num(s.procCount)),
      h('td', { class: 'c-age' }, h('div', null, s.startedAt ? span(Date.now() - s.startedAt) : '—'), h('div', { class: 'muted small' }, s.lastActivityAt ? `פעיל ${ago(s.lastActivityAt)}` : 'פעילות לא ידועה')),
      h('td', { class: 'c-holds' }, holds.length ? holds.map((t, i) => h('div', { 'data-key': String(i) }, t)) : h('span', { class: 'muted' }, '—'),
        s.holds && s.holds.limit ? h('div', { class: 'muted small' }, mixed(s.holds.limit)) : null),
      h('td', { class: 'c-actions' },
        h('div', { class: 'row-actions' },
          s.kind === 'herdr' ? h('button', { type: 'button', class: 'btn small', 'data-action': 'focus', 'data-key-id': s.id, disabled: ui.busy.has(`focus-${s.id}`) }, 'קפוץ') : null,
          h('button', { type: 'button', class: 'btn small danger-outline', 'data-action': 'close', 'data-key-id': s.id, disabled: !s.close || !s.close.allowed || busyClose }, busyClose ? 'סוגר…' : 'סגור')),
        s.close && !s.close.allowed && s.close.reasons && s.close.reasons[0] ? h('div', { class: 'why-not' }, mixed(s.close.reasons[0])) : null,
        errorLine(`focus-${s.id}`)));
  }

  function renderSessions() {
    const d = data('sessions');
    const s = sec('sessions');
    const kids = [];
    kids.push(h('div', { class: 'toolbar', 'data-key': 'toolbar' },
      h('h1', null, 'סשנים'),
      d ? h('span', { class: 'muted' }, `${d.totals.count} סשנים · מעבד `, num(`${nf0.format(d.totals.cpuPct)}%`), ' · זיכרון ', num(bytes(d.totals.rssBytes))) : null,
      d && d.herdr ? h('span', { class: 'muted' }, d.herdr.available ? 'herdr זמין' : `herdr לא זמין${d.herdr.error ? `: ${d.herdr.error}` : ''}`) : null,
      h('span', { class: 'spacer' }),
      ui.notes.sessions ? h('span', { class: 'note', role: 'status' }, ui.notes.sessions) : null));
    kids.push(...sectionNotices(['sessions']));
    if (!d) {
      kids.push(firstRun('sessions') ? firstRunNote('empty') : h('p', { class: 'empty', 'data-key': 'empty' }, 'אין נתוני סשנים.'));
      return kids;
    }
    if (!d.sessions.length) {
      kids.push(h('p', { class: 'empty', 'data-key': 'empty' }, 'אין סשנים פתוחים.'));
      return kids;
    }
    const col = COLS.find((c) => c.key === ui.sort.key) || COLS[5];
    const f = ui.sort.dir === 'asc' ? 1 : -1;
    const rows = d.sessions.slice().sort((a, b) => {
      const va = col.v(a);
      const vb = col.v(b);
      const c = col.type === 'text' ? collator.compare(String(va), String(vb)) : va - vb;
      return f * c || collator.compare(a.id, b.id);
    });
    const max = { cpu: Math.max(0, ...d.sessions.map((x) => x.cpuPct || 0)), mem: Math.max(0, ...d.sessions.map((x) => x.rssBytes || 0)) };
    kids.push(h('div', { class: 'table-wrap', 'data-key': 'table', role: 'region', 'aria-labelledby': 'cap-sessions', tabindex: 0 },
      h('table', { class: 'grid sessions' },
        h('caption', { id: 'cap-sessions', class: 'sr-only' }, 'סשנים פתוחים'),
        h('thead', null, h('tr', null, COLS.map((c) =>
          h('th', { scope: 'col', class: `h-${c.key}`, 'aria-sort': c.key === ui.sort.key ? (ui.sort.dir === 'asc' ? 'ascending' : 'descending') : null, 'data-key': c.key },
            c.v ? h('button', { type: 'button', class: 'sort', 'data-action': 'sort', 'data-col': c.key, 'aria-description': 'ניתן למיון' }, c.label, h('span', { class: 'sort-ind', 'aria-hidden': 'true' })) : c.label)))),
        h('tbody', null, rows.map((r) => sessionRow(r, max))))));
    return kids;
  }

  /** First `n` rows, plus a toggle row when there are more (state kept per list). */
  function limited(key, rows, n, cols) {
    if (rows.length <= n) return rows;
    const all = ui.showAll.has(key);
    const shown = all ? rows : rows.slice(0, n);
    return shown.concat(h('tr', { 'data-key': `more-${key}`, class: 'more' },
      h('td', { colspan: cols }, h('button', { type: 'button', class: 'btn ghost small', 'data-action': 'show-all', 'data-list': key }, all ? 'הצג פחות' : `הצג את כל ${rows.length}`))));
  }

  /** One plain line naming the group behind the load, when the heaviest uses more than two cores. */
  function heaviestLine(groups, host) {
    const top = groups.slice().sort((a, b) => (b.cpuPct || 0) - (a.cpuPct || 0))[0];
    if (!top || !(top.cpuPct > 200)) return null;
    return h('p', { class: 'heavy seq wrap', 'data-key': 'heavy' },
      h('strong', null, 'הקבוצה הכבדה ביותר:'),
      h('span', { class: 'seq' }, ltr(top.paneId, 'mono'), h('span', null, ',')),
      h('span', null, `${nf0.format(top.count)} תהליכים,`),
      num(`${nf0.format(top.cpuPct)}%`), h('span', null, 'מעבד'),
      host && host.cores ? h('span', null, `(${host.cores} ליבות),`) : h('span', null, ','),
      num(bytes(top.rssBytes)),
      top.protected ? h('span', { class: 'chip prot' }, 'מוגן') : null);
  }

  /** MachineData.orphanGroups, or groups derived from the flat `orphans` list when only that arrives. */
  function orphanGroupsOf(m) {
    if (Array.isArray(m.orphanGroups)) return m.orphanGroups.slice().sort((a, b) => (b.rssBytes || 0) - (a.rssBytes || 0));
    const by = new Map();
    for (const o of m.orphans || []) {
      const g = by.get(o.paneId) || { paneId: o.paneId, count: 0, cpuPct: 0, rssBytes: 0, protected: false, cwds: [], top: [] };
      g.count++;
      g.cpuPct += o.cpuPct || 0;
      g.rssBytes += o.rssBytes || 0;
      if (o.cwd && !g.cwds.includes(o.cwd)) g.cwds.push(o.cwd);
      g.top.push({ pid: o.pid, cmd: o.cmd, cpuPct: o.cpuPct, rssBytes: o.rssBytes, startedAt: o.startedAt, cwd: o.cwd });
      by.set(o.paneId, g);
    }
    return [...by.values()].sort((a, b) => b.rssBytes - a.rssBytes);
  }

  // ---------------------------------------------------------------- machine and disk
  const TIER = { leftover: 'שאריות', cache: 'מטמון', review: 'לבדיקה', work: 'עבודה', protected: 'מוגן' };

  function openButtons(p, key) {
    return h('div', { class: 'row-actions' },
      h('button', { type: 'button', class: 'btn small', 'data-action': 'open', 'data-with': 'disktree', 'data-path': p, disabled: ui.busy.has(`open-${p}`) }, 'פתח ב-disktree'),
      h('button', { type: 'button', class: 'btn small', 'data-action': 'open', 'data-with': 'finder', 'data-path': p, disabled: ui.busy.has(`open-${p}`) }, 'הצג ב-Finder'),
      errorLine(`open-${key || p}`));
  }

  function renderMachine() {
    const m = data('machine');
    const dk = data('disk');
    const ds = sec('disk');
    const kids = [];
    kids.push(h('div', { class: 'toolbar', 'data-key': 'toolbar' }, h('h1', null, 'מחשב ודיסק'), h('span', { class: 'spacer' }), ui.notes.machine ? h('span', { class: 'note', role: 'status' }, ui.notes.machine) : null));
    kids.push(...sectionNotices(['machine', 'disk']));

    if (m && m.host) {
      const H = m.host;
      const memP = H.memTotalBytes ? (100 * H.memUsedBytes) / H.memTotalBytes : null;
      const diskUsed = H.disk ? (100 * (H.disk.totalBytes - H.disk.freeBytes)) / H.disk.totalBytes : null;
      kids.push(h('div', { class: 'tiles', 'data-key': 'tiles' },
        h('div', { class: 'tile', 'data-key': 't1' }, h('div', { class: 'tile-label' }, 'עומס (1 / 5 / 15 דק׳)'),
          h('div', { class: 'tile-val' }, num(H.load.map((x) => nf1.format(x)).join(' / '))), h('div', { class: 'muted small' }, `משימות שרצות או מחכות למעבד · ${H.cores} ליבות · ${nf1.format(H.load[0] / H.cores)} לכל ליבה`)),
        h('div', { class: 'tile', 'data-key': 't2' }, h('div', { class: 'tile-label' }, 'זיכרון'),
          h('div', { class: 'tile-val' }, num(`${bytes(H.memUsedBytes)} / ${bytes(H.memTotalBytes)}`)),
          memP != null ? bar(memP, { cls: 'thin', label: `זיכרון ${pct(memP)}` }) : null,
          h('div', { class: 'muted small' }, 'לחץ זיכרון: ', { normal: 'תקין', warn: 'מוגבר', critical: 'קריטי', unknown: 'לא ידוע' }[H.memPressure] || 'לא ידוע')),
        H.disk ? h('div', { class: 'tile', 'data-key': 't3' }, h('div', { class: 'tile-label' }, 'דיסק'),
          h('div', { class: 'tile-val seq' }, num(bytes(H.disk.freeBytes)), h('span', { class: 'muted small' }, 'פנוי')),
          bar(diskUsed, { cls: 'thin', label: `דיסק בשימוש ${pct(diskUsed)}` }),
          h('div', { class: 'muted small seq' }, h('span', null, 'מתוך'), num(bytes(H.disk.totalBytes)), h('span', null, '·'), ltr(H.disk.path, 'mono'))) : null));
    }

    if (!m) kids.push(firstRun('machine') ? firstRunNote('machine-first') : h('p', { class: 'empty', 'data-key': 'machine-none' }, 'אין נתוני תהליכים.'));
    // families
    if (m) {
      const fams = m.families.slice().sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes);
      const rows = [];
      for (const f of fams) {
        const open = ui.expanded.has(f.id);
        rows.push(h('tr', { 'data-key': `f-${f.id}`, class: ['fam', f.count ? null : 'idle'] },
          h('th', { scope: 'row' },
            f.top && f.top.length
              ? h('button', { type: 'button', class: 'expander', 'data-action': 'expand', 'data-fam': f.id, 'aria-expanded': open ? 'true' : 'false' }, chevron(open), f.label)
              : h('span', { class: 'expander-pad' }, f.label)),
          h('td', { class: 'c-num' }, f.count ? num(f.count) : h('span', { class: 'muted' }, 'לא רץ')),
          h('td', { class: 'c-num' }, num(`${nf1.format(f.cpuPct)}%`)),
          h('td', { class: 'c-num' }, num(bytes(f.rssBytes))),
          h('td', null)));
        if (open) {
          for (const p of f.top) {
            rows.push(h('tr', { 'data-key': `p-${f.id}-${p.pid}`, class: 'proc' },
              h('td', { class: 'proc-cmd', title: p.cmd }, h('div', { class: 'pc' }, h('span', { class: 'muted small' }, 'pid'), num(p.pid), ltr(p.cmd, 'mono cmd clamp'))),
              h('td', { class: 'c-num muted' }, `רץ ${span(p.elapsedMs)}`),
              h('td', { class: 'c-num' }, num(`${nf1.format(p.cpuPct)}%`)),
              h('td', { class: 'c-num' }, num(bytes(p.rssBytes))),
              h('td', null, p.cwd ? ltr(p.cwd.replace(/^\/Users\/[^/]+/, '~'), 'mono muted path') : null)));
          }
        }
      }
      kids.push(h('section', { class: 'block', 'data-key': 'families' },
        h('h2', null, 'AI במחשב, לפי משפחה'),
        h('table', { class: 'grid fams' },
          h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'משפחה'), h('th', { scope: 'col', class: 'c-num' }, 'תהליכים'), h('th', { scope: 'col', class: 'c-num' }, 'מעבד'), h('th', { scope: 'col', class: 'c-num' }, 'זיכרון'), h('th', { scope: 'col' }, 'תיקייה'))),
          h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colspan: 5, class: 'empty' }, 'לא נמצאו תהליכי AI.'))))));

      const groups = orphanGroupsOf(m);
      const orows = [];
      const allGroups = ui.showAll.has('orphan-groups');
      for (const g of allGroups ? groups : groups.slice(0, 12)) {
        const open = ui.expanded.has(`og-${g.paneId}`);
        const cwds = g.cwds || [];
        orows.push(h('tr', { 'data-key': `og-${g.paneId}`, class: ['fam', g.protected ? 'protected' : null] },
          h('th', { scope: 'row' },
            h('button', { type: 'button', class: 'expander', 'data-action': 'expand', 'data-fam': `og-${g.paneId}`, 'aria-expanded': open ? 'true' : 'false', disabled: !(g.top && g.top.length) },
              chevron(open), h('span', { class: 'seq' }, h('span', null, 'נשארו מחלונית'), ltr(g.paneId, 'mono'), h('span', null, 'שנסגרה'))),
            g.protected ? h('span', { class: 'chip prot og-prot' }, 'מוגן') : null),
          h('td', { class: 'c-num' }, num(g.count)),
          h('td', { class: 'c-num' }, num(`${nf1.format(g.cpuPct || 0)}%`)),
          h('td', { class: 'c-num' }, num(bytes(g.rssBytes))),
          h('td', { class: 'cwds' }, cwds.length
            ? h('span', { class: 'seq wrap' }, cwds.slice(0, 2).map((c) => ltr(c.replace(/^\/Users\/[^/]+/, '~'), 'mono muted path')), cwds.length > 2 ? h('span', { class: 'muted small' }, `ועוד ${cwds.length - 2}`) : null)
            : h('span', { class: 'muted' }, '—'))));
        if (open) {
          for (const p of g.top || []) {
            orows.push(h('tr', { 'data-key': `ogp-${g.paneId}-${p.pid}`, class: 'proc' },
              h('td', { class: 'proc-cmd', title: p.cmd }, h('div', { class: 'pc' }, h('span', { class: 'muted small' }, 'pid'), num(p.pid), ltr(p.cmd, 'mono cmd clamp'))),
              h('td', { class: 'c-num muted' }, p.startedAt ? `התחיל ${ago(p.startedAt)}` : '—'),
              h('td', { class: 'c-num' }, num(`${nf1.format(p.cpuPct || 0)}%`)),
              h('td', { class: 'c-num' }, num(bytes(p.rssBytes))),
              h('td', null, p.cwd ? ltr(p.cwd.replace(/^\/Users\/[^/]+/, '~'), 'mono muted path') : null)));
          }
        }
      }
      kids.push(h('section', { class: 'block', 'data-key': 'orphans' },
        h('h2', null, 'נשארו מחלוניות שנסגרו', groups.length ? h('span', { class: 'muted h-note' }, ` · ${groups.length} חלוניות, ${groups.reduce((a, g) => a + (g.count || 0), 0)} תהליכים`) : null),
        h('p', { class: 'explain' }, 'תהליכים שנשארו אחרי שהחלונית שלהם נסגרה. חלקם עבודה שהושארה לרוץ בכוונה, ולכן אין כאן כפתור עצירה.'),
        heaviestLine(groups, m.host),
        groups.length
          ? h('table', { class: 'grid fams' },
              h('thead', null, h('tr', null, ['חלונית', 'תהליכים', 'מעבד', 'זיכרון', 'תיקיות'].map((t, i) => h('th', { scope: 'col', 'data-key': String(i), class: i >= 1 && i <= 3 ? 'c-num' : null }, t)))),
              h('tbody', null, orows, groups.length > 12 ? h('tr', { 'data-key': 'more-orphan-groups', class: 'more' },
                h('td', { colspan: 5 }, h('button', { type: 'button', class: 'btn ghost small', 'data-action': 'show-all', 'data-list': 'orphan-groups' }, allGroups ? 'הצג פחות' : `הצג את כל ${groups.length}`))) : null))
          : h('p', { class: 'empty' }, 'אין תהליכים שנשארו מחלוניות שנסגרו.')));
    }

    // disk
    const scanning = (dk && dk.scanning) || (ds && ds.refreshing) || ui.busy.has('rescan');
    const measured = dk ? [...dk.locations, ...dk.projects].map((x) => x.measuredAt).filter(Boolean) : [];
    const oldest = measured.length ? Math.min(...measured) : null;
    const newest = measured.length ? Math.max(...measured) : null;
    kids.push(h('section', { class: 'block', 'data-key': 'disk' },
      h('div', { class: 'block-head' },
        h('h2', null, 'דיסק של כלי AI'),
        h('span', { class: 'muted' }, newest ? `גדלים נמדדו ${ago(newest)}${oldest && newest - oldest > 3600000 ? ` (הישן ביותר ${ago(oldest)})` : ''}` : 'הגדלים עוד לא נמדדו'),
        scanning ? h('span', { class: 'chip' }, 'סורק...') : null,
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn', 'data-action': 'rescan', disabled: !!scanning }, scanning ? 'סורק…' : 'סרוק גדלים מחדש')),
      errorLine('rescan'),
      dk && dk.locations.length
        ? h('table', { class: 'grid' },
            h('thead', null, h('tr', null, ['מיקום', 'גודל', 'מה זה', 'סוג', 'נמדד', ''].map((t, i) => h('th', { scope: 'col', 'data-key': String(i), class: i === 1 ? 'c-num' : null }, t)))),
            h('tbody', null, dk.locations.slice().sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)).map((l) => h('tr', { 'data-key': `l-${l.id}`, class: l.tier === 'protected' ? 'protected' : null },
              h('td', null, h('div', null, mixed(l.label)), h('div', null, ltr(l.path.replace(/^\/Users\/[^/]+/, '~'), 'mono muted path small'))),
              h('td', { class: 'c-num' }, l.tier === 'protected' ? h('span', { class: 'muted' }, 'לא נסרק') : num(bytes(l.bytes))),
              h('td', { class: 'what' }, mixed(l.what)),
              h('td', null, h('span', { class: ['tier', `t-${l.tier}`] }, TIER[l.tier] || l.tier)),
              h('td', { class: 'muted small' }, l.tier === 'protected' ? '—' : l.measuredAt ? ago(l.measuredAt) : 'לא נמדד'),
              h('td', { class: 'c-actions' }, l.tier === 'protected' ? h('span', { class: 'muted' }, 'מוגן - לא נסרק') : openButtons(l.path, `l-${l.id}`))))))
        : dk ? h('p', { class: 'empty' }, 'לא נמצאו מיקומים.') : firstRun('disk') ? firstRunNote('disk-first') : h('p', { class: 'empty' }, 'אין נתוני דיסק.')));

    if (dk) {
      kids.push(h('section', { class: 'block', 'data-key': 'projects' },
        h('h2', null, 'תיקיות פרויקטים', h('span', { class: 'muted h-note' }, ` · ${dk.projects.length}`)),
        dk.projects.length
          ? h('table', { class: 'grid' },
              h('thead', null, h('tr', null, ['פרויקט', 'גודל', 'שינוי אחרון', 'ענף', 'לא שמור', 'לא נדחף', 'סשנים', 'ניתן לפינוי', ''].map((t, i) => h('th', { scope: 'col', 'data-key': String(i), class: [1, 4, 5, 6].includes(i) ? 'c-num' : null }, t)))),
              h('tbody', null, limited('projects', dk.projects.slice().sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)).map((p) => {
                const rec = (p.reclaimable || []).reduce((a, r) => a + (r.bytes || 0), 0);
                return h('tr', { 'data-key': `pr-${p.path}`, class: p.protected ? 'protected' : null },
                  h('td', null, h('div', null, h('strong', null, ltr(p.name))), h('div', null, ltr(p.path.replace(/^\/Users\/[^/]+/, '~'), 'mono muted path small'))),
                  h('td', { class: 'c-num' }, p.protected ? h('span', { class: 'muted' }, 'לא נסרק') : num(bytes(p.bytes))),
                  h('td', null, p.lastChangeAt ? ago(p.lastChangeAt) : '—'),
                  h('td', null, p.git ? ltr(p.git.branch || '(detached)', 'mono') : h('span', { class: 'muted' }, p.protected ? '—' : 'לא git / לא ידוע')),
                  h('td', { class: 'c-num' }, p.git ? (p.git.dirty ? num(p.git.dirty, 'strong') : num(0, 'muted')) : '—'),
                  h('td', { class: 'c-num' }, p.git ? (p.git.hasRemote === false ? h('span', { class: 'muted small' }, 'אין remote') : p.git.unpushed ? num(p.git.unpushed, 'strong') : num(0, 'muted')) : '—'),
                  h('td', { class: 'c-num' }, p.sessionIds && p.sessionIds.length ? num(p.sessionIds.length) : num(0, 'muted')),
                  h('td', null, rec ? [num(bytes(rec)), h('div', { class: 'muted small' }, ltr(p.reclaimable.map((r) => r.kind).join(', ')))] : h('span', { class: 'muted' }, '—')),
                  h('td', { class: 'c-actions' }, p.protected ? h('span', { class: 'chip prot' }, 'מוגן - לא נסרק') : openButtons(p.path, `pr-${p.path}`)));
              }), 30, 9)))
          : h('p', { class: 'empty' }, 'לא נמצאו פרויקטים.')));

      if (dk.worktrees && dk.worktrees.length) {
        kids.push(h('section', { class: 'block', 'data-key': 'worktrees' },
          h('h2', null, 'worktrees', h('span', { class: 'muted h-note' }, ` · ${dk.worktrees.length} · ${dk.worktrees.filter((w) => w.clean === true).length} נקיים`)),
          h('table', { class: 'grid' },
            h('thead', null, h('tr', null, ['worktree', 'ענף', 'גודל', 'מצב', ''].map((t, i) => h('th', { scope: 'col', 'data-key': String(i), class: i === 2 ? 'c-num' : null }, t)))),
            h('tbody', null, limited('worktrees', dk.worktrees.slice().sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)).map((w) => h('tr', { 'data-key': `wt-${w.path}`, class: w.protected ? 'protected' : null },
              h('td', null, ltr(w.path.replace(/^\/Users\/[^/]+/, '~'), 'mono path')),
              h('td', null, ltr(w.branch, 'mono')),
              h('td', { class: 'c-num' }, num(bytes(w.bytes))),
              h('td', null, w.protected ? 'מוגן' : w.clean === true ? 'נקי - ניתן להסרה בפינוי' : w.clean === false ? 'יש שינויים - עבודה' : 'לא ידוע'),
              h('td', { class: 'c-actions' }, w.protected ? null : openButtons(w.path, `wt-${w.path}`)))), 15, 5)))));
      }
    }
    return kids;
  }

  // ---------------------------------------------------------------- free
  const GROUPS = [
    { id: 'leftover', label: 'שאריות', note: 'פסולת מעצם הגדרתה: נמחקת, ושום דבר לא אובד. מסומן מראש.' },
    { id: 'cache', label: 'מטמונים', note: 'נמחקים; הכלי שבעליהם מוריד שוב בשימוש הבא.' },
    { id: 'review', label: 'לבדיקה', note: 'עוברים לפח וניתנים לשחזור עד שתרוקן אותו. המקום חוזר רק אחרי ריקון הפח.' },
  ];
  const VERB = { delete: 'מחיקה', truncate: 'קיצוץ', trash: 'לפח' };
  const FREE_KIND = {
    leftover_tmp: { label: 'קבצים זמניים שנשארו', note: '' },
    log: { label: 'יומנים גדולים', note: '' },
    lock: { label: 'נעילות ישנות', note: '' },
    package_cache: { label: 'מטמוני חבילות', note: '' },
    model_cache: { label: 'מטמוני מודלים', note: 'משקלי מודלים שאפשר להוריד שוב' },
    scratch: { label: 'תיקיות scratch', note: 'קבצים זמניים של סשנים שאינם חיים' },
    ignored_dir: { label: 'תיקיות ש-git מתעלם מהן', note: 'git עצמו מדווח שהן מתעלמות; הן נבנות מחדש בבנייה או בהתקנה הבאה' },
    worktree: { label: 'worktrees נקיים', note: 'בלי שינויים, לא נגעו בהם 24 שעות; התיקייה לפח, הענף והקומיטים נשארים במאגר' },
  };
  const KIND_ORDER = ['model_cache', 'scratch', 'ignored_dir', 'worktree'];
  const FOLD_BY_PARENT = new Set(['ignored_dir', 'worktree']);
  const isImmediate = (it) => it.verb === 'delete' || it.verb === 'truncate';
  const home = (p) => (p ? p.replace(/^\/Users\/[^/]+/, '~') : p);
  const baseName = (p) => (p ? p.replace(/\/+$/, '').split('/').pop() : 'ללא פרויקט');

  /** Leftovers are pre-marked the first time they are seen; nothing else ever is. Marks are kept by id. */
  function syncMarks(items) {
    const ids = new Set(items.map((i) => i.id));
    for (const it of items) {
      if (!ui.seenItems.has(it.id)) {
        ui.seenItems.add(it.id);
        if (it.group === 'leftover' && it.preselected !== false) ui.marks.add(it.id);
      }
    }
    for (const id of Array.from(ui.marks)) if (!ids.has(id)) ui.marks.delete(id);
  }

  function sum(items) {
    let b = 0;
    let unsized = 0;
    for (const it of items) {
      if (it.bytes == null) unsized++;
      else b += it.bytes;
    }
    return { bytes: b, unsized };
  }

  function totals(items) {
    const marked = items.filter((i) => ui.marks.has(i.id));
    let now = 0;
    let trash = 0;
    let unsized = 0;
    for (const it of marked) {
      if (it.bytes == null) unsized++;
      else if (isImmediate(it)) now += it.bytes;
      else if (it.verb === 'trash') trash += it.bytes;
    }
    return { now, trash, unsized, count: marked.length };
  }

  /** Tri-state checkbox over a set of items; the set is looked up by key on change. */
  const sets = new Map();
  function triBox(key, items, label) {
    sets.set(key, items.map((i) => i.id));
    const n = items.filter((i) => ui.marks.has(i.id)).length;
    const st = n === 0 ? 'none' : n === items.length ? 'all' : 'mixed';
    return h('input', { type: 'checkbox', 'data-action': 'mark-set', 'data-set': key, 'data-tri': st, checked: st === 'all', 'aria-label': label });
  }
  function applyTri(root) {
    for (const el of root.querySelectorAll('input[data-tri]')) el.indeterminate = el.getAttribute('data-tri') === 'mixed';
  }

  function sizeCell(items) {
    const t = sum(items);
    return h('td', { class: 'c-num' },
      t.bytes || !t.unsized ? h('div', null, num(bytes(t.bytes))) : null,
      t.unsized ? h('div', { class: 'muted small' }, t.unsized === items.length ? 'טרם נמדד' : `${t.unsized} טרם נמדדו`) : null);
  }

  function itemRow(it, depth) {
    return h('tr', { 'data-key': it.id, class: [ui.marks.has(it.id) ? 'marked' : null, depth ? `d${depth}` : null] },
      h('td', { class: 'c-check' }, h('input', { type: 'checkbox', id: `m-${it.id}`, 'data-action': 'mark', 'data-id': it.id, checked: ui.marks.has(it.id), 'aria-label': `סמן: ${it.label}` })),
      h('td', { class: 'c-item' },
        h('label', { for: `m-${it.id}` }, h('strong', null, mixed(it.label))),
        it.detail ? h('div', { class: 'muted small' }, mixed(it.detail)) : null,
        it.path ? h('div', null, ltr(home(it.path), 'mono muted path small')) : null),
      h('td', null, h('span', { class: ['chip', 'verb', `v-${it.verb}`] }, VERB[it.verb] || it.verb), it.count > 1 ? h('div', { class: 'muted small' }, `${nf0.format(it.count)} קבצים`) : null),
      h('td', { class: 'c-num' }, it.bytes == null ? h('span', { class: 'muted small' }, 'טרם נמדד') : num(bytes(it.bytes))),
      h('td', { class: 'why' }, h('div', null, mixed(it.why)), h('div', { class: 'muted' }, mixed(it.consequence))));
  }

  /** A foldable block row: tri-state box, expander, name, count, size, note. */
  function blockRow(key, items, { label, sub, note, depth = 0 }) {
    const open = ui.expanded.has(key);
    return h('tr', { 'data-key': key, class: ['blk', depth ? `d${depth}` : null] },
      h('td', { class: 'c-check' }, triBox(key, items, `סמן את כל ${label}`)),
      h('td', { class: 'c-item', colspan: 2 },
        h('button', { type: 'button', class: 'expander', 'data-action': 'expand', 'data-fam': key, 'aria-expanded': open ? 'true' : 'false' },
          chevron(open), h('span', { class: 'seq' }, h('strong', null, mixed(label)), h('span', { class: 'muted' }, `${nf0.format(items.length)} פריטים`))),
        sub ? h('div', null, ltr(sub, 'mono muted path small')) : null),
      sizeCell(items),
      h('td', { class: 'why muted' }, note ? mixed(note) : null));
  }

  function groupRows(g, items) {
    if (g.id !== 'review') return items.map((it) => itemRow(it, 0));
    const rows = [];
    const kinds = [...new Set(items.map((i) => i.kind || 'other'))].sort((a, b) => {
      const ia = KIND_ORDER.indexOf(a);
      const ib = KIND_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    for (const k of kinds) {
      const kItems = items.filter((i) => (i.kind || 'other') === k);
      const kKey = `fk:${k}`;
      const meta = FREE_KIND[k] || { label: k, note: '' };
      rows.push(blockRow(kKey, kItems, { label: meta.label, note: meta.note }));
      if (!ui.expanded.has(kKey)) continue;
      if (FOLD_BY_PARENT.has(k)) {
        const parents = new Map();
        for (const it of kItems) {
          const pk = it.parent || '';
          if (!parents.has(pk)) parents.set(pk, []);
          parents.get(pk).push(it);
        }
        const ordered = [...parents.entries()].sort((a, b) => sum(b[1]).bytes - sum(a[1]).bytes || b[1].length - a[1].length);
        for (const [pk, pItems] of ordered) {
          const pKey = `fp:${k}:${pk}`;
          rows.push(blockRow(pKey, pItems, { label: baseName(pk), sub: pk ? home(pk) : null, depth: 1 }));
          if (ui.expanded.has(pKey)) {
            const sorted = pItems.slice().sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
            rows.push(...limited(pKey, sorted.map((it) => itemRow(it, 2)), 40, 5));
          }
        }
      } else {
        const sorted = kItems.slice().sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
        rows.push(...limited(kKey, sorted.map((it) => itemRow(it, 1)), 40, 5));
      }
    }
    return rows;
  }

  function freeMeter(items) {
    const m = data('machine');
    const H = m && m.host && m.host.disk;
    const t = totals(items);
    const unsizedNote = t.unsized ? h('div', { class: 'muted small', 'data-key': 'unsized' }, `${t.unsized} מהמסומנים טרם נמדדו ואינם נספרים כאן`) : null;
    if (!H) {
      return h('div', { class: 'meter-panel', 'data-key': 'meter' },
        h('p', { class: 'seq wrap' }, h('span', null, 'נפח הדיסק לא ידוע כרגע. מסומנים:'), num(bytes(t.now)), h('span', null, 'מיד ·'), num(bytes(t.trash)), h('span', null, 'אחרי ריקון הפח')), unsizedNote);
    }
    const T = H.totalBytes;
    const seg = (b) => `${Math.max(0, Math.min(100, (100 * b) / T))}%`;
    return h('div', { class: 'meter-panel', 'data-key': 'meter' },
      h('div', { class: 'meter-nums' },
        h('div', { class: 'mn' }, h('div', { class: 'tile-label' }, 'פנוי עכשיו'), h('div', { class: 'big' }, num(bytes(H.freeBytes)))),
        h('div', { class: 'mn' }, h('div', { class: 'tile-label' }, 'פנוי אחרי המסומנים'), h('div', { class: 'big' }, num(bytes(H.freeBytes + t.now))),
          h('div', { class: 'muted small' }, t.now ? h('span', { class: 'seq' }, num(`+${bytes(t.now)}`), h('span', null, 'מיד')) : 'אין מחיקה מיידית מסומנת')),
        h('div', { class: 'mn' }, h('div', { class: 'tile-label' }, 'יחזור אחרי ריקון הפח'), h('div', { class: 'big soft' }, num(bytes(t.trash))), h('div', { class: 'muted small' }, 'נשאר בפח עד שתרוקן אותו'))),
      h('div', { class: 'segbar', role: 'img', 'aria-label': `פנוי עכשיו ${bytes(H.freeBytes)}, אחרי המסומנים ${bytes(H.freeBytes + t.now)}, ועוד ${bytes(t.trash)} אחרי ריקון הפח, מתוך ${bytes(T)}` },
        h('div', { class: 'seg s-free', style: { '--w': seg(H.freeBytes) } }),
        t.now ? h('div', { class: 'seg s-now', style: { '--w': seg(t.now) } }) : null,
        t.trash ? h('div', { class: 'seg s-trash', style: { '--w': seg(t.trash) } }) : null),
      h('div', { class: 'seg-legend' },
        h('span', { class: 'seq' }, h('span', { class: 'swatch s-free', 'aria-hidden': 'true' }), h('span', null, 'פנוי עכשיו')),
        h('span', { class: 'seq' }, h('span', { class: 'swatch s-now', 'aria-hidden': 'true' }), h('span', null, 'יתפנה מיד (מחיקה וקיצוץ)')),
        h('span', { class: 'seq' }, h('span', { class: 'swatch s-trash', 'aria-hidden': 'true' }), h('span', null, 'לפח')),
        h('span', { class: 'seq muted' }, h('span', null, 'שאר הפס: תפוס, מתוך'), num(bytes(T)))),
      unsizedNote);
  }

  function freeResultPanel() {
    const r = ui.freeResult;
    if (!r) return null;
    const items = r.plan.items || [];
    const byId = new Map(items.map((i) => [i.id, i]));
    const res = r.result.results || [];
    const okN = res.filter((x) => x.ok).length;
    const all = ui.showAll.has('outcomes');
    const shown = all ? res : res.filter((x) => !x.ok).concat(res.filter((x) => x.ok)).slice(0, 30);
    return h('section', { class: 'result-panel', 'data-key': 'result', role: 'status' },
      h('div', { class: 'block-head' },
        h('h2', { class: 'seq' }, h('span', null, 'התפנה בפועל:'), num(bytes(r.result.volumeFreedBytes))),
        h('span', { class: 'muted' }, 'נמדד על הכרך לפני ואחרי'),
        r.result.trashedBytes ? h('span', { class: 'seq' }, h('span', null, '· הועבר לפח:'), num(bytes(r.result.trashedBytes)), h('span', { class: 'muted' }, '- יחזור אחרי ריקון הפח')) : null,
        h('span', { class: 'spacer' }),
        h('span', { class: 'muted' }, `${okN} מתוך ${res.length} הצליחו`),
        h('button', { type: 'button', class: 'btn ghost small', 'data-action': 'dismiss-result' }, 'הסתר')),
      h('ul', { class: 'outcomes' }, shown.map((x) => {
        const it = byId.get(x.id) || { label: x.id, verb: '' };
        return h('li', { 'data-key': x.id, class: x.ok ? 'ok' : 'bad' },
          h('span', { class: ['dot', x.ok ? 'ls-ok' : 'ls-invalid'], 'aria-hidden': 'true' }),
          h('span', { class: 'oc-word' }, x.ok ? 'בוצע' : 'נכשל'),
          h('span', { class: 'chip verb' }, VERB[it.verb] || it.verb),
          h('span', null, mixed(it.label)),
          x.bytes ? num(bytes(x.bytes), 'muted') : null,
          x.error ? h('span', { class: 'inline-error' }, mixed(x.error)) : null);
      })),
      res.length > 30 ? h('button', { type: 'button', class: 'btn ghost small', 'data-action': 'show-all', 'data-list': 'outcomes' }, all ? 'הצג פחות' : `הצג את כל ${res.length} התוצאות`) : null);
  }

  function renderFree() {
    const d = data('free');
    const s = sec('free');
    const kids = [];
    sets.clear();
    kids.push(h('div', { class: 'toolbar', 'data-key': 'toolbar' }, h('h1', null, 'פינוי'), h('span', { class: 'muted' }, 'סמן, סקור, בצע. שום דבר לא נמחק בלי שלב הסקירה.')));
    const sess = data('sessions');
    const closable = sess ? sess.sessions.filter((x) => x.close && x.close.allowed).length : 0;
    if (closable) {
      kids.push(h('p', { class: 'link-line', 'data-key': 'panes' },
        h('button', { type: 'button', class: 'linkish', 'data-action': 'show', 'data-screen': 'sessions' }, closable === 1 ? 'חלונית אחת פנויה לסגירה - במסך הסשנים' : `${closable} חלוניות פנויות לסגירה - במסך הסשנים`)));
    }
    kids.push(...sectionNotices(['free']));
    if (!d) {
      kids.push(firstRun('free') ? firstRunNote('empty') : h('p', { class: 'empty', 'data-key': 'empty' }, 'אין רשימת פינוי.'));
      return kids;
    }
    // Panes and processes are not freed here; anything with another verb is ignored.
    const itemsAll = (d.items || []).filter((i) => VERB[i.verb]);
    syncMarks(itemsAll);
    kids.push(freeResultPanel());
    kids.push(freeMeter(itemsAll));
    if (!itemsAll.length) kids.push(h('p', { class: 'empty', 'data-key': 'none' }, 'אין כרגע מה לפנות.'));
    for (const g of GROUPS) {
      const items = itemsAll.filter((i) => i.group === g.id);
      if (!items.length) continue;
      const marked = items.filter((i) => ui.marks.has(i.id));
      const t = sum(marked);
      kids.push(h('section', { class: ['block', 'group', `g-${g.id}`], 'data-key': `g-${g.id}` },
        h('div', { class: 'block-head' },
          h('h2', { class: 'seq group-check' }, triBox(`grp:${g.id}`, items, `סמן את כל ${g.label}`), h('span', null, g.label), h('span', { class: 'muted h-note' }, `${nf0.format(items.length)} פריטים`)),
          h('span', { class: 'muted' }, g.note),
          h('span', { class: 'spacer' }),
          h('span', { class: 'seq muted' }, h('span', null, `מסומנים ${marked.length}`), t.bytes ? num(bytes(t.bytes)) : null, t.unsized ? h('span', null, `(${t.unsized} טרם נמדדו)`) : null)),
        h('table', { class: 'grid items' },
          h('thead', null, h('tr', null, h('th', { scope: 'col', class: 'c-check' }, h('span', { class: 'sr-only' }, 'סימון')), h('th', { scope: 'col' }, 'פריט'), h('th', { scope: 'col' }, 'פעולה'), h('th', { scope: 'col', class: 'c-num' }, 'גודל'), h('th', { scope: 'col' }, 'למה זה בטוח, ומה יקרה'))),
          h('tbody', null, g.id === 'review' ? groupRows(g, items) : limited(`g-${g.id}`, items.slice().sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)).map((it) => itemRow(it, 0)), 25, 5)))));
    }
    const t = totals(itemsAll);
    if (itemsAll.length) kids.push(h('div', { class: 'actionbar', 'data-key': 'actionbar' },
      h('span', { class: 'seq wrap' },
        h('span', null, t.count === 1 ? 'פריט אחד מסומן' : `מסומנים ${nf0.format(t.count)} פריטים`),
        t.now ? [h('span', null, '· מיד'), num(bytes(t.now))] : null,
        t.trash ? [h('span', null, '· לפח'), num(bytes(t.trash))] : null,
        t.unsized ? h('span', { class: 'muted' }, `· ${t.unsized} טרם נמדדו`) : null),
      errorLine('preview'),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn primary', 'data-action': 'review', disabled: !t.count || ui.busy.has('preview') }, ui.busy.has('preview') ? 'מכין סקירה…' : 'סקירה')));
    return kids;
  }

  function renderReview() {
    const body = document.getElementById('dlg-review-body');
    const plan = ui.plan;
    if (!plan) return;
    const nowB = plan.items.filter(isImmediate).reduce((a, i) => a + (i.bytes || 0), 0);
    const trashB = plan.items.filter((i) => i.verb === 'trash').reduce((a, i) => a + (i.bytes || 0), 0);
    const unsized = plan.items.filter((i) => i.bytes == null).length;
    const all = (data('free') && data('free').items) || [];
    const sections = [];
    for (const v of Object.keys(VERB)) {
      const vItems = plan.items.filter((i) => i.verb === v);
      if (!vItems.length) continue;
      const kinds = [...new Set(vItems.map((i) => i.kind || 'other'))];
      sections.push(h('section', { class: 'review-group', 'data-key': `v-${v}` },
        h('h2', { class: 'seq' }, h('span', null, VERB[v]), h('span', { class: 'muted h-note' }, `${vItems.length} פריטים`), num(bytes(vItems.reduce((a, i) => a + (i.bytes || 0), 0)), 'muted h-note')),
        kinds.map((k) => {
          const kItems = vItems.filter((i) => (i.kind || 'other') === k).sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
          const sameWhy = kItems.every((i) => i.why === kItems[0].why && i.consequence === kItems[0].consequence);
          const meta = FREE_KIND[k] || { label: k };
          return h('details', { class: 'rv-kind', 'data-key': `k-${v}-${k}`, open: kItems.length <= 8 ? true : null },
            h('summary', null, h('span', { class: 'seq' }, h('strong', null, mixed(meta.label)), h('span', { class: 'muted' }, `${kItems.length} פריטים`), num(bytes(kItems.reduce((a, i) => a + (i.bytes || 0), 0))))),
            sameWhy ? h('div', { class: 'rv-why small' }, h('div', null, 'למה בטוח: ', mixed(kItems[0].why)), h('div', null, 'מה יקרה: ', mixed(kItems[0].consequence))) : null,
            h('ul', null, kItems.map((it) => h('li', { 'data-key': it.id },
              h('div', { class: 'rv-line' }, h('strong', null, mixed(it.label)), h('span', { class: 'spacer' }), it.bytes == null ? h('span', { class: 'muted small' }, 'טרם נמדד') : num(bytes(it.bytes))),
              it.path ? h('div', null, ltr(it.path, 'mono muted path small')) : it.detail ? h('div', { class: 'muted small' }, mixed(it.detail)) : null,
              sameWhy ? null : h('div', { class: 'small' }, 'למה בטוח: ', mixed(it.why)),
              sameWhy ? null : h('div', { class: 'small' }, 'מה יקרה: ', mixed(it.consequence))))));
        })));
    }
    patch(body,
      h('p', { class: 'review-sum seq wrap', 'data-key': 'sum' },
        h('span', null, `${plan.items.length} פריטים · יתפנה מיד:`), num(bytes(nowB)), h('span', null, '· יעבור לפח:'), num(bytes(trashB)), h('span', { class: 'muted' }, '(יחזור אחרי ריקון הפח)'),
        unsized ? h('span', { class: 'muted' }, `· ${unsized} טרם נמדדו; השרת מודד אותם ברגע הביצוע`) : null),
      sections,
      plan.refused && plan.refused.length
        ? h('section', { class: 'review-group refused', 'data-key': 'refused' },
            h('h2', null, `לא ייכללו (${plan.refused.length})`),
            h('ul', null, plan.refused.map((r) => {
              const it = all.find((x) => x.id === r.id);
              return h('li', { 'data-key': r.id }, h('strong', null, it ? mixed(it.label) : ltr(r.id, 'mono')), ' - ', mixed(r.reason));
            })))
        : null);
    document.getElementById('dlg-review-go').disabled = !plan.items.length || ui.busy.has('apply');
    document.getElementById('dlg-review-go').textContent = ui.busy.has('apply') ? 'מבצע…' : plan.items.length ? `בצע (${plan.items.length})` : 'אין מה לבצע';
  }

  // ---------------------------------------------------------------- render
  const RENDER = { accounts: renderAccounts, sessions: renderSessions, machine: renderMachine, free: renderFree };
  function render() {
    renderTop();
    for (const name of SCREENS) {
      const el = document.getElementById(`screen-${name}`);
      el.hidden = name !== screen;
    }
    const el = document.getElementById(`screen-${screen}`);
    if (state) patch(el, RENDER[screen]());
    else if (fetchError) patch(el, h('p', { class: 'empty', 'data-key': 'err' }, fetchError));
    applyTri(el);
    if (ui.plan && document.getElementById('dlg-review').open) renderReview();
    if (state && !readySent) {
      readySent = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window.__csReady = true;
      }));
    } else if (!state && fetchError && !readySent) {
      readySent = true;
      window.__csReady = true;
    }
  }

  function show(name) {
    if (!SCREENS.includes(name)) return;
    screen = name;
    syncUrl();
    render();
    document.getElementById('main').scrollTop = 0;
  }

  // ---------------------------------------------------------------- actions
  async function run(key, fn, after) {
    if (ui.busy.has(key)) return;
    ui.busy.add(key);
    delete ui.errors[key];
    render();
    try {
      await fn();
    } catch (e) {
      ui.errors[key] = e.message;
    } finally {
      ui.busy.delete(key);
      render();
      if (after) after();
    }
  }

  function note(scr, text) {
    ui.notes[scr] = text;
    render();
    setTimeout(() => {
      if (ui.notes[scr] === text) {
        delete ui.notes[scr];
        render();
      }
    }, 8000);
  }

  async function measure(key, mode) {
    ui.measuring[key] = { startedAt: Date.now(), mode };
    delete ui.strips[key];
    delete ui.errors[`measure-${key}`];
    render();
    try {
      const r = await api('POST', '/api/measure', { target: key, allowRefresh: mode === 'refresh' || mode === 'retry', probe: mode === 'probe', retryDead: mode === 'retry' });
      for (const res of r.results || []) ui.strips[res.key] = { result: res };
      if (!(r.results || []).length) ui.strips[key] = { error: 'לא חזרה תוצאה' };
    } catch (e) {
      ui.strips[key] = { error: e.message };
    }
    delete ui.measuring[key];
    delete ui.confirmRefresh[key];
    poll();
  }

  async function measureAll() {
    ui.measuringAll = Date.now();
    ui.strips = {};
    delete ui.errors['measure-all'];
    render();
    try {
      const r = await api('POST', '/api/measure', { target: 'all', allowRefresh: false, probe: false });
      for (const res of r.results || []) ui.strips[res.key] = { result: res };
    } catch (e) {
      ui.errors['measure-all'] = `מדידת הכל נכשלה: ${e.message}`;
    }
    ui.measuringAll = null;
    poll();
  }

  function openClose(id) {
    const s = (data('sessions') || { sessions: [] }).sessions.find((x) => x.id === id);
    if (!s || !s.close || !s.close.allowed) return;
    ui.closeTarget = s;
    const dlg = document.getElementById('dlg-close');
    const body = document.getElementById('dlg-close-body');
    document.getElementById('dlg-close-error').textContent = '';
    patch(body,
      h('dl', { class: 'facts' },
        h('dt', null, 'חלונית'), h('dd', null, ltr(s.id, 'mono')),
        h('dt', null, 'כותרת'), h('dd', null, s.name || s.title ? [s.name ? ltr(s.name) : null, s.name && s.title ? ' - ' : null, s.title || null] : '—'),
        h('dt', null, 'תיקייה'), h('dd', null, s.cwd ? ltr(s.cwd, 'mono') : '—'),
        h('dt', null, 'מצב'), h('dd', null, STATUS[s.status] || s.status)),
      h('p', { class: 'muted' }, 'הסגירה אינה הפיכה. השרת בודק שוב את כל התנאים ברגע הסגירה.'),
      s.close.needsLimitConfirm
        ? h('label', { class: 'confirm-line' },
            h('input', { type: 'checkbox', id: 'dlg-close-limit', 'data-action': 'limit-check' }),
            h('span', null, 'ידוע לי שהסשן הזה ממתין לאיפוס מכסה', s.holds && s.holds.limit ? ` (${s.holds.limit})` : '', ', ושסגירה תבטל את ההמתנה.'))
        : null);
    const go = document.getElementById('dlg-close-go');
    go.disabled = !!s.close.needsLimitConfirm;
    go.textContent = 'סגור את החלונית';
    dlg.returnValue = '';
    dlg.showModal();
  }

  async function confirmClose() {
    const s = ui.closeTarget;
    if (!s) return;
    const lim = document.getElementById('dlg-close-limit');
    const confirmLimit = !!(lim && lim.checked);
    if (s.close.needsLimitConfirm && !confirmLimit) return;
    const go = document.getElementById('dlg-close-go');
    const err = document.getElementById('dlg-close-error');
    go.disabled = true;
    go.textContent = 'סוגר…';
    err.textContent = '';
    ui.busy.add(`close-${s.id}`);
    try {
      const r = await api('POST', '/api/pane/close', { id: s.id, confirmLimit, expect: { cwd: s.cwd == null ? null : s.cwd, sessionId: s.sessionId == null ? null : s.sessionId } });
      document.getElementById('dlg-close').close();
      note('sessions', `החלונית ${s.id} נסגרה${r.workspaceClosed ? ' (יחד עם סביבת העבודה שלה)' : ''}${r.demo ? ' (הדגמה - שום דבר לא נסגר)' : ''}`);
      ui.closeTarget = null;
    } catch (e) {
      err.textContent = e.message;
      go.disabled = false;
      go.textContent = 'סגור את החלונית';
    } finally {
      ui.busy.delete(`close-${s.id}`);
      poll();
    }
  }

  async function review() {
    const ids = Array.from(ui.marks);
    if (!ids.length) return;
    await run('preview', async () => {
      const plan = await api('POST', '/api/free/preview', { ids });
      ui.plan = plan;
      document.getElementById('dlg-review-error').textContent = '';
      const dlg = document.getElementById('dlg-review');
      dlg.returnValue = '';
      dlg.showModal();
      renderReview();
    });
  }

  async function apply() {
    const plan = ui.plan;
    if (!plan || !plan.items.length) return;
    const err = document.getElementById('dlg-review-error');
    err.textContent = '';
    ui.busy.add('apply');
    renderReview();
    try {
      const result = await api('POST', '/api/free/apply', { planId: plan.planId });
      ui.freeResult = { plan, result };
      for (const r of result.results || []) if (r.ok) ui.marks.delete(r.id);
      document.getElementById('dlg-review').close();
      ui.plan = null;
    } catch (e) {
      err.textContent = e.message;
    } finally {
      ui.busy.delete('apply');
      if (ui.plan) renderReview();
      poll();
    }
  }

  function refreshScreen() {
    const names = screen === 'machine' ? ['machine'] : SECTIONS_OF[screen];
    run('refresh-screen', async () => {
      if (state && state.demo) return;
      await Promise.all(names.map((n) => api('POST', '/api/refresh', { section: n })));
    }, poll);
  }

  document.addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-action]');
    if (!t || t.disabled) return;
    const a = t.getAttribute('data-action');
    const keyId = t.getAttribute('data-key-id');
    switch (a) {
      case 'show':
        show(t.getAttribute('data-screen'));
        break;
      case 'refresh-screen':
        refreshScreen();
        break;
      case 'measure':
        measure(keyId, null);
        break;
      case 'measure-all':
        measureAll();
        break;
      case 'measure-refresh':
        ui.confirmRefresh[keyId] = true;
        render();
        break;
      case 'measure-refresh-cancel':
        delete ui.confirmRefresh[keyId];
        render();
        break;
      case 'measure-refresh-go':
        measure(keyId, t.getAttribute('data-mode'));
        break;
      case 'dismiss-strip':
        delete ui.strips[keyId];
        render();
        break;
      case 'sort': {
        const col = t.getAttribute('data-col');
        const c = COLS.find((x) => x.key === col);
        if (ui.sort.key === col) ui.sort.dir = ui.sort.dir === 'asc' ? 'desc' : 'asc';
        else ui.sort = { key: col, dir: c && c.type === 'text' ? 'asc' : 'desc' };
        render();
        break;
      }
      case 'focus':
        run(`focus-${keyId}`, async () => {
          const r = await api('POST', '/api/pane/focus', { id: keyId });
          note('sessions', `עברתי לחלונית ${keyId}${r.demo ? ' (הדגמה)' : ''}`);
        });
        break;
      case 'close':
        openClose(keyId);
        break;
      case 'close-confirm':
        confirmClose();
        break;
      case 'expand': {
        const f = t.getAttribute('data-fam');
        if (ui.expanded.has(f)) ui.expanded.delete(f);
        else ui.expanded.add(f);
        render();
        break;
      }
      case 'rescan':
        run('rescan', async () => {
          await api('POST', '/api/refresh', { section: 'disk' });
        }, poll);
        break;
      case 'open': {
        const p = t.getAttribute('data-path');
        const row = t.closest('tr');
        const key = row ? row.getAttribute('data-key') : p;
        ui.busy.add(`open-${p}`);
        delete ui.errors[`open-${key}`];
        render();
        api('POST', '/api/open', { path: p, with: t.getAttribute('data-with') })
          .catch((e) => {
            ui.errors[`open-${key}`] = e.message;
          })
          .finally(() => {
            ui.busy.delete(`open-${p}`);
            render();
          });
        break;
      }
      case 'show-all': {
        const k = t.getAttribute('data-list');
        if (ui.showAll.has(k)) ui.showAll.delete(k);
        else ui.showAll.add(k);
        render();
        break;
      }
      case 'review':
        review();
        break;
      case 'apply':
        apply();
        break;
      case 'copy': {
        const text = t.getAttribute('data-text');
        const done = () => {
          ui.copied = text;
          render();
          setTimeout(() => {
            if (ui.copied === text) {
              ui.copied = null;
              render();
            }
          }, 2500);
        };
        const select = () => {
          // no clipboard permission: select the command so Cmd+C copies it
          const code = t.parentNode.querySelector('code');
          const r = document.createRange();
          r.selectNodeContents(code);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, select);
        else select();
        break;
      }
      case 'dismiss-result':
        ui.freeResult = null;
        render();
        break;
      default:
        break;
    }
  });

  document.addEventListener('change', (ev) => {
    const t = ev.target;
    if (t.matches('input[data-action="mark-set"]')) {
      const ids = sets.get(t.getAttribute('data-set')) || [];
      const allMarked = ids.length && ids.every((id) => ui.marks.has(id));
      for (const id of ids) {
        if (allMarked) ui.marks.delete(id);
        else ui.marks.add(id);
      }
      render();
    } else if (t.matches('input[data-action="mark"]')) {
      const id = t.getAttribute('data-id');
      if (t.checked) ui.marks.add(id);
      else ui.marks.delete(id);
      render();
    } else if (t.id === 'dlg-close-limit') {
      document.getElementById('dlg-close-go').disabled = !t.checked;
    }
  });

  document.getElementById('dlg-close').addEventListener('close', () => {
    ui.closeTarget = null;
  });
  document.getElementById('dlg-review').addEventListener('close', () => {
    if (!ui.busy.has('apply')) ui.plan = null;
  });

  document.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && !ev.shiftKey && /^[1-4]$/.test(ev.key)) {
      ev.preventDefault();
      show(SCREENS[Number(ev.key) - 1]);
      return;
    }
    const tab = ev.target.closest && ev.target.closest('[role="tab"]');
    if (tab && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight' || ev.key === 'Home' || ev.key === 'End')) {
      ev.preventDefault();
      const i = SCREENS.indexOf(screen);
      // RTL: the next tab sits to the left.
      let n = i;
      if (ev.key === 'ArrowLeft') n = (i + 1) % SCREENS.length;
      if (ev.key === 'ArrowRight') n = (i - 1 + SCREENS.length) % SCREENS.length;
      if (ev.key === 'Home') n = 0;
      if (ev.key === 'End') n = SCREENS.length - 1;
      show(SCREENS[n]);
      document.getElementById(`tab-${SCREENS[n]}`).focus();
    }
  });

  // Live counters while something is measuring; ages otherwise move with the poll.
  setInterval(() => {
    if (ui.measuringAll || Object.keys(ui.measuring).length) render();
  }, 1000);

  window.csShow = show;
  window.csRefresh = () => {
    refreshScreen();
  };

  poll();
})();
