(function (C) {
  'use strict';
  const { at, dayOf, dateOf, dow, fmtWhen, fmtDur, norm, clip, subtract } = C;
  const S = C.store.state, MIN_PIECE = 30;
  const isTbd = it => typeof C.isTbd === 'function' && C.isTbd(it);

  // end of the plan-ahead period (glossary: Plan-ahead period)
  function horizon() {
    const { today, weekEnd } = C.clock, p = S.settings.planAhead;
    return p === 'week' ? at(weekEnd + 1, 0) : p === 'nextweek' ? at(weekEnd + 8, 0) : p === 'month' ? at(today + 31, 0) : at(weekEnd + 15, 0);
  }
  // free-standing time of a category between a and b, from its linked time spaces
  function spaceOf(catId, a, b) {
    const cat = C.store.cat(catId); if (!cat || !(b > a)) return [];
    const out = [];
    for (let d = dayOf(a); d <= dayOf(b - 1); d++) for (const sid of cat.spaces) {
      const sp = C.store.space(sid); if (!sp) continue;
      for (const [w, s, e] of sp.ranges) if (w === dow(d)) out.push([at(d, 0) + s, at(d, 0) + e]);
    }
    return clip(norm(out), a, b);
  }
  const contiguous = (ivs, d) => { for (const [s, e] of ivs) if (e - s >= d) return [[s, s + d]]; return null; };
  const fill = (ivs, d) => { const pieces = []; let rem = d; for (const [s, e] of ivs) { const len = e - s; if (len < MIN_PIECE) continue; let take = Math.min(len, rem); if (rem - take > 0 && rem - take < MIN_PIECE) take = rem - MIN_PIECE; if (take < MIN_PIECE) continue; pieces.push([s, s + take]); rem -= take; if (!rem) break; } return { pieces, rem }; };

  // one list of everything the screens show
  function items() {
    const out = [];
    for (const b of S.fixed) out.push({ key: b.id, ref: b, kind: 'fixed', s: b.s, e: b.e, title: b.title, cat: b.cat, done: !!b.done, part: null, pr: b.pr ?? C.DEF_PR, dl: null, net: null });
    for (const b of S.locked) out.push({ key: b.id, ref: b, kind: 'flex', s: b.s, e: b.e, title: b.title, cat: b.cat, done: !!b.done, part: b.part || null, pr: b.pr ?? C.DEF_PR, dl: b.dl ?? null, net: b.net ?? null });
    for (const t of S.tasks) { const p = S.placement[t.id]; if (!p) continue; p.pieces.forEach(([s, e], j) => out.push({ key: p.keys[j], ref: t, kind: 'flex', s, e, title: t.title, cat: t.cat, done: false, part: p.labels ? p.labels[j] : null, pr: t.pr, dl: t.dl, net: t.net })); }
    for (const b of C.series.blocks()) out.push({ key: b.id, ref: b.ref, kind: 'fixed', s: b.s, e: b.e, title: b.title, cat: b.cat, done: b.done, part: null, occ: { sid: b.sid, day: b.day }, pr: b.pr ?? C.DEF_PR, dl: null, net: null });
    return out;
  }

  // Design doc "Freezing started work": a started piece stays where it was planned
  function freeze() {
    const now = C.clock.now; let n = 0;
    for (const t of [...S.tasks]) {
      const p = S.placement[t.id]; if (!p) continue;
      for (let j = p.pieces.length - 1; j >= 0; j--) {
        const [s, e] = p.pieces[j]; if (s > now) continue;
        S.locked.push({ id: p.keys[j], title: t.title, cat: t.cat, s, e, done: false, part: p.labels ? p.labels[j] : null, pr: t.pr, dl: t.dl, net: t.net });
        p.pieces.splice(j, 1); p.keys.splice(j, 1); if (p.labels) p.labels.splice(j, 1);
        t.dur -= e - s; n++;
      }
      if (t.dur <= 0) { S.tasks = S.tasks.filter(x => x !== t); delete S.placement[t.id]; }
    }
    return n;
  }

  // tasks the last adjust() could not place within their constraints: task id -> why, for a message
  let failed = new Map();

  // Design doc "Solver stand-in": re-plan all flexible future work; returns how many tasks moved
  function adjust() {
    const H = horizon(), now = Math.ceil(C.clock.now / 15) * 15, before = S.placement;
    const occ = [...S.fixed, ...S.locked].filter(b => !isTbd(b)).map(b => [b.s, b.e]).concat(C.series.blocks().filter(b => !isTbd(b)).map(b => [b.s, b.e]));
    const order = S.tasks.filter(t => !isTbd(t)).map((t, i) => ({ t, i }))
      .sort((x, y) => x.t.pr - y.t.pr || (x.t.dl ?? Infinity) - (y.t.dl ?? Infinity) || (x.t.order ?? x.i) - (y.t.order ?? y.i)).map(x => x.t);
    const res = {}, used = new Set([...S.fixed, ...S.locked].map(b => String(b.id))), fail = new Map();
    for (const t of order) {
      const old = before[t.id], keep = old ? old.pieces.filter(([s]) => s >= H) : [];
      const need = t.dur - keep.reduce((a, [s, e]) => a + e - s, 0);
      let pieces = [];
      const cat = C.store.cat(t.cat);
      if (need > 0 && (!cat || !cat.spaces.length)) fail.set(t.id, 'has no time spaces in its category');
      else if (need > 0) {
        const from = Math.max(now, t.net ?? -Infinity);
        // work that may not start before the plan-ahead period ends is placed right after its start, without warnings
        const end = from >= H ? from + 31 * C.D : H, until = Math.min(t.dl ?? end, end);
        const free = to => subtract(spaceOf(t.cat, from, to), norm(occ));
        // glossary: Prefer focused work. Off ("Deadlines first"): the earliest free time, in pieces if needed.
        // On ("Focus first"): the earliest slot that fits the whole task, then pieces only if none does.
        let pc = null;
        if (S.settings.split && !S.settings.focused) { const r = fill(free(until), need); if (!r.rem) pc = r.pieces; }
        else {
          pc = contiguous(free(until), need);
          if (!pc && S.settings.split) { const r = fill(free(until), need); if (!r.rem) pc = r.pieces; }
        }
        // Design doc "Solver stand-in": a save that leads here is rejected; a settings change still places it as close as possible
        if (!pc) {
          const fits = ivs => S.settings.split ? !fill(ivs, need).rem : !!contiguous(ivs, need);
          fail.set(t.id, t.dl != null && t.dl < end && fits(free(end)) ? `doesn\u2019t finish by its deadline (${fmtWhen(t.dl)})`
            : t.net != null && t.net > now && fits(subtract(spaceOf(t.cat, now, until), norm(occ))) ? `doesn\u2019t fit after its \u201cNot earlier than\u201d (${fmtWhen(t.net)})`
            : S.settings.split ? `doesn\u2019t fit: its time spaces have less than ${fmtDur(need)} free in the plan-ahead period`
            : `has no free ${fmtDur(need)} in one piece in the plan-ahead period`);
          pc = S.settings.split ? fill(free(end), need).pieces : contiguous(free(end), need) || [];
        }
        pieces = pc;
      }
      pieces = [...pieces, ...keep].sort((a, b) => a[0] - b[0]);
      for (const p of pieces) occ.push(p);
      res[t.id] = { pieces, keys: pieces.map((_, j) => { let k = `${t.id}-${j}`, n = 0; while (used.has(k)) k = `${t.id}-${j}x${++n}`; used.add(k); return k; }), labels: pieces.length > 1 ? pieces.map((_, j) => `${j + 1}/${pieces.length}`) : null };
    }
    for (const t of S.tasks) if (isTbd(t) && before[t.id]) res[t.id] = before[t.id];
    let moved = 0; for (const id in res) if (before[id] && JSON.stringify(before[id].pieces) !== JSON.stringify(res[id].pieces)) moved++;
    S.placement = res; failed = fail;
    return moved;
  }
  // settings the last schedule adjustment used; settings saved later take effect at the next adjustment
  const configOf = () => ({ planAhead: S.settings.planAhead, split: S.settings.split, focused: !!S.settings.focused, spaces: S.spaces.map(sp => ({ id: sp.id, ranges: sp.ranges })), links: Object.fromEntries(S.cats.map(c => [c.id, c.spaces])) });
  function useConfig(cfg) {
    S.settings.planAhead = cfg.planAhead; S.settings.split = cfg.split; S.settings.focused = !!cfg.focused;
    for (const sp of S.spaces) { const was = cfg.spaces.find(x => x.id === sp.id); if (was) sp.ranges = JSON.parse(JSON.stringify(was.ranges)); }
    for (const sp of cfg.spaces) if (!S.spaces.some(x => x.id === sp.id)) S.spaces.push(JSON.parse(JSON.stringify(sp)));
    for (const c of S.cats) if (cfg.links[c.id]) c.spaces = [...cfg.links[c.id]];
  }
  const settingsChanged = () => !!S.applied && JSON.stringify(S.applied) !== JSON.stringify(configOf());
  // other modules (early access counts re-plans) subscribe here instead of wrapping a function:
  // commit() calls replan() directly, so a wrapped C.solver.replan never sees saves (ALM-129)
  const replanned = [];
  const onReplan = fn => { replanned.push(fn); };
  function replan() {
    freeze(); const moved = adjust(); S.applied = configOf(); C.store.save();
    replanned.forEach(fn => { try { fn(moved); } catch (e) { console.error(e); } });
    return moved;
  }

  // scheduling-engine.feature "Reject saving work that cannot be fully scheduled" and "Apply changed settings at
  // the next schedule adjustment": a change is kept only if no flexible work that fit in the last saved schedule,
  // with the settings of the last adjustment, stops fitting now with the current settings. Work that already
  // didn't fit, because time passed, doesn't block other saves.
  function check() {
    const cur = C.store.snapshot(), changed = settingsChanged();
    C.store.restore(C.store.lastSaved()); if (S.applied) useConfig(S.applied); freeze(); adjust(); const base = failed;
    C.store.restore(cur); freeze(); adjust(); const after = failed;
    C.store.restore(cur);
    for (const [id, why] of after) if (!base.has(id)) { const t = S.tasks.find(x => x.id === id); return `Can\u2019t save: \u201c${t ? t.title : 'A time block'}\u201d ${why}${changed ? ' with the changed settings' : ''}. Try another category, more hours in its time spaces, or a longer plan-ahead period.`; }
    return null;
  }
  // re-plan after a change, or go back to the last saved schedule and say why (text: plain, msg: HTML)
  function commit() {
    const why = check();
    if (why) { C.store.restore(C.store.lastSaved()); return { ok: false, text: why, msg: C.esc(why) }; }
    return { ok: true, moved: replan() };
  }

  // review queue: not done, ended before now, within max review period; newest first
  function reviewFrom() {
    const { now, today, weekStart } = C.clock, p = S.settings.review.period;
    return p === 'thisweek' ? at(weekStart, 0) : p === 'lastweek' ? at(weekStart - 7, 0) : p === '2w' ? at(weekStart - 14, 0) : p === 'thismonth' ? at(today - dateOf(today).getDate() + 1, 0) : now - 30 * C.D;
  }
  const reviewQueue = () => { const from = reviewFrom(), now = C.clock.now; return items().filter(it => !it.done && it.e <= now && it.s >= from && !isTbd(it)).sort((a, b) => b.s - a.s); };


  C.solver = { items, freeze, adjust, replan, onReplan, check, commit, horizon, spaceOf, reviewFrom, reviewQueue, MIN_PIECE };
})(window.Chrona = window.Chrona || {});
