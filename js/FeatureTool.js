// FeatureTool.js — all pointer input on the pattern canvas.
//
// Adapted from SymmHub's OrbifoldUITool (lib/orbilib/OrbifoldUITool.js):
// hovering an edge with a length parameter highlights it, dragging changes the
// length (shift: the twist), the wheel nudges it, and while the parameter
// changes the view is corrected so the grabbed point of the edge stays under
// the pointer (OrbifoldUITool.setShift). Unlike the original, any copy of the
// fundamental domain can be grabbed (the reduction word carries the grab back
// to the domain), cone and corner points take clicks, Euclidean lattices have
// handles, and the empty pattern pans and zooms.

import { dist2, dot3, hypLerp, hypDist, Mob, C } from './geom.js';
import { unreduce } from './OrbifoldModel.js';
import { motifHit, applyWord, carry } from './Motif.js';
import { M3 } from './geom.js';
import { planeOfWorld, planeOfUV, uvOfPlane, inUV, toImageFrame, compose, identity } from './Orbits.js';

const isLen = n => n.endsWith('_l') || n === 'lattice_b', isTwist = n => n.endsWith('_t') || n === 'lattice_c';
const HIT_EDGE = 7, HIT_POINT = 10, HIT_HANDLE = 12, ALT_SLOP = 6, ADD_CLEAR = 24;
const LENGTH_DRAG_SPEED = 0.005, TWIST_DRAG_SPEED = 0.002;
const LENGTH_WHEEL_STEP = 0.03, TWIST_WHEEL_STEP = 0.01;

export class FeatureTool {
  /**
   * opts: view (PatternView), model, highlight, tip (DOM element),
   *       onOrder(tokenIndex, delta), onCommit(), canvas (event target)
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.drag = null;
    this.pointers = new Map();
    // momentum on a pan (user, 2026-12-08: "put momentum on drag"): cgsUI.momentum, no friction, no minimum speed;
    // the fling keeps sliding the view as at the point where the drag let go (this._momAt, css px)
    this._mom = window.cgsUI?.momentum({ move: (dx, dy) => {
      const a = this._momAt; if (!a || !this.model.geo) return false;
      this.view.interacting();
      this.view.pan(this.view.cssToScreen(a[0], a[1]), this.view.cssToScreen(a[0] + dx, a[1] + dy));
      this.onRecenter?.();
    } });
    const el = this.canvas;
    el.addEventListener('pointerdown', e => this._down(e));
    el.addEventListener('pointermove', e => this._move(e));
    el.addEventListener('pointerup', e => this._up(e));
    el.addEventListener('pointercancel', e => this._up(e));
    el.addEventListener('pointerleave', e => { if (!this.drag && e.pointerType === 'mouse') { this._setHover(null); if (this.view.cursor) { this.view.cursor = null; this.view.drawOverlay(); } } });
    el.addEventListener('wheel', e => this._wheel(e), { passive: false });
    el.addEventListener('contextmenu', e => e.preventDefault());
  }

  _xy(e) { const r = this.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }

  // ── hit testing ────────────────────────────────────────────────────────
  hitTest(x, y) {
    const g = this.model.geo;
    if (!g) return null;
    // lattice handles (home copy only)
    for (const h of g.handles || []) {
      if (h.fixed) continue;
      const s = this.view.worldToScreen(h.pos); if (!s) continue;
      const c = this.view.screenToCss(s);
      if (Math.hypot(c[0] - x, c[1] - y) < HIT_HANDLE) return { type: 'handle', handle: h, tokens: [] };
    }
    const pr = this.view.probe(x, y);
    if (!pr || !pr.ok) return null;
    const sph = g.mode === 'sph';
    let best = null;
    g.points.forEach((pt, i) => {
      const d = (sph ? Math.hypot(...pt.pos.map((v, k) => v - pr.p[k])) : Math.hypot(pt.pos[0] - pr.p[0], pt.pos[1] - pr.p[1])) * pr.scale;
      if (d < HIT_POINT && (!best || d < best.d)) best = { type: 'point', index: i, d, probe: pr, tokens: pt.tokens };
    });
    if (best) return best;
    const mw = this.scene && !this.scene.settings.showComma ? null : motifHit(g, g.comma, pr.p);
    if (mw) return { type: 'motif', word: [...pr.word, ...mw], probe: pr, tokens: [] };
    g.faces.forEach((f, i) => {
      const d = Math.abs(sph ? dot3(f.wall, pr.p) : dist2(f.wall, pr.p)) * pr.scale;
      if (d >= HIT_EDGE) return;
      if (!sph && !f.bounds.every(b => dist2(b, pr.p) > -1e-7)) return;
      if (!best || d < best.d) best = { type: 'face', index: i, d, probe: pr, tokens: f.tokens, params: f.params };
    });
    (g.inner || []).forEach((e, i) => {
      const d = Math.abs(dist2(e.wall, pr.p)) * pr.scale;
      if (d >= HIT_EDGE || !onSegment(e, pr.p)) return;
      if (!best || d < best.d - 1) best = { type: 'inner', index: i, d, probe: pr, tokens: [], params: e.params };
    });
    return best;
  }

  _highlightFor(hit) {
    if (!hit) return null;
    const g = this.model.geo;
    const h = { source: 'pattern', tokens: hit.tokens || [], faces: [], inner: [], points: [] };
    if (hit.type === 'face') {
      const f = g.faces[hit.index];
      h.faces = g.faces.map((x, i) => (i === hit.index || (f.pair !== undefined && x.pair === f.pair)) ? i : -1).filter(i => i >= 0);
    } else if (hit.type === 'inner') h.inner = [hit.index];
    else if (hit.type === 'point') {
      const p = g.points[hit.index];
      h.points = g.points.map((q, i) => (q.kind === p.kind && q.n === p.n) ? i : -1).filter(i => i >= 0);
    } else if (hit.type === 'handle') h.handle = hit.handle.id;
    return h;
  }

  _setHover(hit, x, y) {
    this.hoverHit = hit;
    this.view.hover = hit;
    this.highlight.set(this._highlightFor(hit));
    this._motifState(hit && hit.type === 'motif');
    this._cursor(hit);
    this._tip(hit, x, y);
    this.view.drawOverlay();
  }

  _motifState(hover) {
    const v = this.selected ? 2 : hover || (this.drag && this.drag.kind === 'motif') ? 1 : 0;
    if (v !== this.view.motifState) { this.view.motifState = v; this.view.requestRender(); }
  }
  select(on) { this.selected = !!on; this._motifState(this.hoverHit && this.hoverHit.type === 'motif'); }

  _cursor(hit) {
    const c = this.canvas;
    if (this.drag && this.drag.kind !== 'pan') { c.style.cursor = 'grabbing'; return; }
    if (!hit) { c.style.cursor = this.drag ? 'grabbing' : 'grab'; return; }
    if (hit.type === 'motif') { c.style.cursor = this.drag ? 'grabbing' : 'grab'; return; }
    if (hit.type === 'handle' || ((hit.type === 'face' || hit.type === 'inner') && hit.params?.length)) c.style.cursor = 'move';
    else if (hit.type === 'point') c.style.cursor = 'pointer';
    else c.style.cursor = 'help';
  }

  _describe(hit) {
    const g = this.model.geo, v = this.model.values;
    const num = n => (Math.round(v[n] * 100) / 100).toFixed(2);
    const lt = params => {
      const L = params.find(isLen), T = params.find(isTwist);
      const parts = [];
      if (L) parts.push(`length ${num(L)}`);
      if (T) parts.push(`twist ${num(T)}`);
      return parts.join(' · ');
    };
    if (hit.type === 'handle') return `${hit.handle.label} — drag to reshape`;
    if (hit.type === 'motif') return this.selected ? 'the comma (selected) — drag to move every copy; Esc deselects' : 'the comma — click to select, drag to move every copy';
    if (hit.type === 'point') {
      const p = g.points[hit.index];
      const alt = p.n === 2 ? 'alt-click removes it' : 'alt-click −1';
      return p.kind === 'cone' ? `gyration point ${p.n} — click +1, ${alt}` : `corner ${p.n}: ${p.n} mirrors meet — click +1, ${alt}`;
    }
    if (hit.type === 'inner') return `cut · ${lt(hit.params)} — drag${hit.params.length > 1 ? ', shift-drag twists' : ''}`;
    const f = g.faces[hit.index];
    const what = f.kind === 'mirror' ? 'mirror' : f.kind === 'fold' ? 'edge folded onto itself by a half-turn'
      : f.kind === 'glideself' ? 'crosscap edge: glued to itself by a glide' : f.kind === 'glide' ? 'edge glued by a glide' : 'edge glued to its twin';
    if (f.params && f.params.length) return `${what} · ${lt(f.params)} — drag${f.params.length > 1 ? ', shift-drag twists' : ''}`;
    return what;
  }

  _tip(hit, x, y) {
    const t = this.tip;
    if (!hit || x === undefined) { t.hidden = true; return; }
    t.textContent = this._describe(hit);
    t.hidden = false;
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    const tw = t.offsetWidth, th = t.offsetHeight;
    let tx = x + 16, ty = y + 18;
    if (tx + tw > W - 4) tx = x - tw - 16;
    if (ty + th > H - 4) ty = y - th - 18;
    t.style.transform = `translate(${Math.max(4, tx)}px, ${Math.max(4, ty)}px)`;
  }

  // ── pointer handling ───────────────────────────────────────────────────
  _down(e) {
    try { this.canvas.setPointerCapture(e.pointerId); } catch {}
    const [x, y] = this._xy(e);
    this.pointers.set(e.pointerId, [x, y]);
    this._mom?.grab(x, y);                       // any press stops a fling
    if (this.pointers.size === 2) { this._mom?.stop(); this._startPinch(); return; }
    if (e.button !== undefined && e.button !== 0) return;
    const tool = this.getTool ? this.getTool() : 'navigate';
    if (tool !== 'navigate' && this.scene?.img && !e.altKey) {
      if (tool === 'move') this.drag = { kind: 'place', last: this._plane(x, y), x, y, rotate: e.shiftKey };
      else { this.drag = { kind: 'brush', sign: tool === 'erase' ? -1 : 1, last: null }; this._brushAt(x, y); }
      this._setHover(null); this._cursor(null);
      e.preventDefault(); return;
    }
    let hit = this.hitTest(x, y);
    // a cone sitting on an edge with length / twist: shift-press slides the edge (the twist), not the cone
    const edge = hit && hit.type === 'point' ? this._paramEdgeAt(x, y) : null;
    if (edge && e.shiftKey) hit = edge;
    const touch = e.pointerType !== 'mouse';
    if (hit && hit.type === 'motif') {
      const g = this.model.geo;
      this.drag = { kind: 'motif', word: hit.word, qPrev: applyWord(g, hit.word, hit.probe.w), x, y, moved: false };
    } else if (hit && hit.type === 'handle') {
      const h = hit.handle;
      this.drag = { kind: 'handle', handle: h, start: { pos: [...h.pos], value: this.model.values.lattice_b } };
    } else if (hit && (hit.type === 'face' || hit.type === 'inner') && hit.params?.length && this.model.geo.mode === 'hyp') {
      this.drag = this._startParamDrag(hit, x, y, e);
    } else if (hit && hit.type === 'face' && hit.params?.includes('lattice_c')) {
      this.drag = this._startShear(hit, x, y);
    } else if (hit && hit.type === 'point') {
      this.drag = { kind: 'click', hit, x, y, alt: e.altKey || e.metaKey, edge, ev: e };
    } else {
      this.drag = { kind: 'pan', last: this.view.cssToScreen(x, y), x, y, moved: false, alt: e.altKey };
      if (touch) {
        clearTimeout(this._lp);
        this._lp = setTimeout(() => { if (this.drag && this.drag.kind === 'pan' && !this.drag.moved) { this.drag = null; this._setHover(this.hitTest(x, y), x, y); } }, 450);
      }
    }
    this._setHover(hit, x, y);
    e.preventDefault();
  }

  _startParamDrag(hit, x, y, e) {
    const g = this.model.geo;
    const seg = hit.type === 'face' ? g.faces[hit.index].ends : [g.inner[hit.index].A, g.inner[hit.index].B];
    const [A, B] = seg;
    const L = hypDist(A, B);
    let t = L > 1e-9 ? hypDist(A, hit.probe.p) / L : 0.5;
    t = Math.min(Math.max(t, 0.02), 0.98);
    const t1 = t < 0.5 ? t + 0.25 : t - 0.25;
    const word = hit.probe.word;
    const Vstash = this.view.view.V.map(z => [...z]);
    const P1 = unreduce(g, word, hypLerp(A, B, t1));
    const P0 = unreduce(g, word, hypLerp(A, B, t));
    const start = {};
    for (const n of hit.params) start[n] = this.model.values[n];
    return {
      kind: 'param', hit, t, t1, word, Vstash, x, y, start,
      target: Mob.apply(Vstash, P0), target1: Mob.apply(Vstash, P1),
    };
  }

  _applyParam(d, values) {
    const { hit } = d;
    this.model.setParams(values, { quick: true });
    // keep the grabbed point where it was on the screen
    const g = this.model.geo;
    const seg = hit.type === 'face' ? g.faces[hit.index].ends : [g.inner[hit.index].A, g.inner[hit.index].B];
    if (!seg || !seg[0]) return;
    const W = unreduce(g, d.word, hypLerp(seg[0], seg[1], d.t));
    const W1 = unreduce(g, d.word, hypLerp(seg[0], seg[1], d.t1));
    this.view.anchor(d.Vstash, W, W1, d.target, d.target1);
    this.view.requestRender();
  }

  _move(e) {
    const [x, y] = this._xy(e);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, [x, y]);
    if (this.pinch && this.pointers.size === 2) { this._pinchMove(); return; }
    const d = this.drag;
    const tool = this.getTool ? this.getTool() : 'navigate';
    this._ring(tool, x, y);
    if (!d) { this._setHover(tool === 'navigate' ? this.hitTest(x, y) : null, x, y); this._ring(tool, x, y); return; }
    if (d.kind !== 'click') this.view.interacting();
    if (d.kind === 'place') {
      const z = this._plane(x, y);
      if (z && d.last) {
        const sc = this.scene;
        if (d.rotate || e.shiftKey) {
          const c = sc.place.c, a0 = [d.last[0] - c[0], d.last[1] - c[1]], a1 = [z[0] - c[0], z[1] - c[1]];
          const t = Math.atan2(a1[1], a1[0]) - Math.atan2(a0[1], a0[0]);
          sc.turnPlaceRigid(t, c);
        } else sc.slidePlace(d.last, z);
      }
      d.last = this._plane(x, y);          // the frame may have moved with the image
      return;
    }
    if (d.kind === 'brush') { this._brushAt(x, y); return; }
    if (d.kind === 'pan') {
      const far = Math.hypot(x - d.x, y - d.y);
      if (d.alt && !d.moved && far <= ALT_SLOP) return;          // an alt-click wobbles a little: it is still a click
      if (far > 3) { d.moved = true; clearTimeout(this._lp); this._tip(null); }
      const u = this.view.cssToScreen(x, y);
      this.view.pan(d.last, u);
      d.last = u;
      this._mom?.track(x, y);
      this.onRecenter?.();                   // keep the placed image on the canvas as the pattern slides
      this.canvas.style.cursor = 'grabbing';
    } else if (d.kind === 'param') {
      const delta = (x - d.x) - (y - d.y);
      const tn = d.hit.params.find(n => n.endsWith('_t')), ln = d.hit.params.find(n => n.endsWith('_l'));
      const vals = {};
      if (e.shiftKey && tn) vals[tn] = d.start[tn] + delta * TWIST_DRAG_SPEED;
      else if (ln) vals[ln] = d.start[ln] + delta * LENGTH_DRAG_SPEED;
      if (e.shiftKey && tn && ln) vals[ln] = d.start[ln];
      if (!e.shiftKey && tn) vals[tn] = d.start[tn];
      this._applyParam(d, vals);
      this._tip(d.hit, x, y);
    } else if (d.kind === 'shear') {
      this._applyShear(d, x, y, e.shiftKey);
      this._tip(d.hit, x, y);
    } else if (d.kind === 'motif') {
      if (Math.hypot(x - d.x, y - d.y) > 2) d.moved = true;
      this._moveMotif(d, x, y);
      this._tip(null);
    } else if (d.kind === 'handle') {
      const w = this.view.screenToWorld(this.view.cssToScreen(x, y));
      if (w) this.model.dragHandle(d.handle, w, d.start);
      this.view.hover = { type: 'handle', handle: d.handle };
      this._tip({ type: 'handle', handle: d.handle }, x, y);
    } else if (d.kind === 'click') {
      if (Math.hypot(x - d.x, y - d.y) > 6) {
        // a drag that started on a cone: if the cone sits on an edge with a length, drag that edge;
        // otherwise slide the pattern
        if (d.edge) { this.drag = this._startEdgeDrag(d.edge, d.x, d.y, d.ev); this._move(e); }
        else this.drag = { kind: 'pan', last: this.view.cssToScreen(x, y), x, y, moved: true };
      }
    }
  }

  _up(e) {
    this.pointers.delete(e.pointerId);
    clearTimeout(this._lp);
    if (this.pinch) { if (this.pointers.size < 2) this.pinch = null; this.drag = null; return; }
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    const [x, y] = this._xy(e);
    if (d.kind === 'pan' && d.moved && e.type === 'pointerup') { this._momAt = [x, y]; this._mom?.release(); }
    if (d.kind === 'place') { this.onRecenter?.(); this.onCommit(); return; }
    if (d.kind === 'brush') { this.onCommit(); return; }
    if (d.kind === 'motif') {
      this.select(true);
      if (d.moved) this.onCommit();
    } else if (d.kind === 'pan' && !d.moved && e.type === 'pointerup' && d.alt) {
      this._addCone(d.x, d.y);                 // alt-click on open ground: a new gyration point there
      return;
    } else if (d.kind === 'pan' && !d.moved && e.type === 'pointerup' && this.selected) {
      this.select(false);
    }
    if (d.kind === 'click' && e.type === 'pointerup') {
      const p = this.model.geo.points[d.hit.index];
      const tk = (p.tokens || []).find(i => ['cone', 'corner'].includes(this.model.tokens[i]?.kind));
      if (tk !== undefined && d.alt && p.n === 2) {        // alt-click a 2-fold point: gone (the image stays put under the pointer)
        this._withImagePinned(d.x, d.y, () => this.onRemove?.(tk));
        this._setHover(this.hitTest(x, y), x, y);
      }
      else if (tk !== undefined) this._changeOrder(tk, d.alt ? -1 : 1, d.hit, d.x, d.y);
    } else if (d.kind === 'param' || d.kind === 'handle' || d.kind === 'shear') {
      this.model.refresh();
      this.onCommit();
    }
    if (e.pointerType === 'mouse') this._setHover(this.hitTest(x, y), x, y);
    else this._setHover(null);
  }

  // drag the comma: the pointer, carried into the grabbed copy's frame, moves the
  // motif's centre by the same amount; it is folded back into the domain as it goes.
  _moveMotif(d, x, y) {
    const g = this.model.geo, m = g.comma;
    const w = this.view.screenToWorld(this.view.cssToScreen(x, y));
    if (!w || !m) return;
    if (g.mode === 'hyp' && w[0] * w[0] + w[1] * w[1] > 0.999) return;
    const q = applyWord(g, d.word, w);
    let next;
    if (g.mode === 'sph') {
      const R = M3.fromTo(d.qPrev, q);
      next = { ...m, c: M3.apply(R, m.c), e1: M3.apply(R, m.e1), e2: M3.apply(R, m.e2) };
    } else {
      next = { ...m, c: [m.c[0] + q[0] - d.qPrev[0], m.c[1] + q[1] - d.qPrev[1]] };
    }
    const s = this.model.setMotif(next);
    if (!s) return;
    if (s.word.length) { d.word = [...d.word, ...s.word]; d.qPrev = applyWord(g, s.word, q); }
    else d.qPrev = q;
  }

  // image-plane point under CSS point (x, y)
  _plane(x, y) {
    const g = this.model.geo; if (!g) return null;
    const w = this.view.screenToWorld(this.view.cssToScreen(x, y));
    if (!w) return null;
    return this.scene.place ? planeOfWorld(g.mode, toImageFrame(g.mode, this.scene.place, w), this.scene.place.pole || 1) : null;
  }
  _uvAt(x, y) {
    const z = this._plane(x, y);
    return z ? uvOfPlane(this.scene.place, this.scene.img, z) : null;
  }
  _ring(tool, x, y) {
    const on = (tool === 'brush' || tool === 'erase') && this.scene?.img;
    const next = on && x !== undefined ? { x, y, r: this.scene.settings.brush / 2, sign: tool === 'erase' ? -1 : 1 } : null;
    if (JSON.stringify(next) !== JSON.stringify(this.view.cursor)) { this.view.cursor = next; this.view.drawOverlay(); }
    if (on) this.canvas.style.cursor = 'none';
    else if (tool === 'move') this.canvas.style.cursor = 'move';
  }
  // a stroke: dabs every quarter radius along the pointer's path, on the image under the pointer
  _brushAt(x, y) {
    const d = this.drag, sc = this.scene;
    const pts = [];
    if (d.last) {
      const n = Math.max(1, Math.ceil(Math.hypot(x - d.last[0], y - d.last[1]) / Math.max(2, sc.settings.brush / 4)));
      for (let i = 1; i <= n; i++) pts.push([d.last[0] + (x - d.last[0]) * i / n, d.last[1] + (y - d.last[1]) * i / n]);
    } else pts.push([x, y]);
    d.last = [x, y];
    const list = [];
    for (const [px, py] of pts) {
      const uv = this._uvAt(px, py), uv1 = this._uvAt(px + 2, py);
      if (!uv || !uv1 || !inUV(uv)) continue;
      const [mw, mh] = sc.maskDims();
      const maskPerCss = Math.hypot((uv1[0] - uv[0]) * mw, (uv1[1] - uv[1]) * mh) / 2;
      list.push({ uv, R: Math.max(1.5, sc.settings.brush / 2 * maskPerCss), s: sc.settings.strength * 0.5 });
    }
    sc.dabs(list, d.sign);          // the whole pointer move in one pass
  }

  // change a cone's or corner's order, keeping that point where it was on the screen (so it can
  // be clicked again and again). The clicked copy is followed through its reduction word when the
  // domain keeps its faces; otherwise the domain's own copy of the point is brought there.
  _changeOrder(tk, delta, hit, x, y) {
    const g0 = this.model.geo, pt0 = g0.points[hit.index];
    const at = this.view.worldToScreen(hit.probe.word.length ? unreduce(g0, hit.probe.word, pt0.pos) : pt0.pos);
    const [cx, cy] = at ? this.view.screenToCss(at) : [x, y];
    this.onOrder(tk, delta);
    const g = this.model.geo;
    if (!g || this.model.isBad()) return;
    const pt = g.points.find(p => (p.tokens || []).includes(tk));
    if (!pt) return;
    const same = g.mode === g0.mode && g.faces.length === g0.faces.length;
    let w = same && hit.probe.word.length ? unreduce(g, hit.probe.word, pt.pos) : pt.pos;
    if (g.mode === 'hyp' && w[0] * w[0] + w[1] * w[1] >= 0.999) w = pt.pos;
    this.view.placeAt(w, cx, cy);
    this._setHover(this.hitTest(cx, cy), cx, cy);
  }

  // a new 2-fold gyration point, placed under (x, y) — only on open ground: nothing of the
  // pattern's (point, edge) within reach
  _addCone(x, y) {
    const g0 = this.model.geo;
    if (!g0 || !this.onAddCone) return;
    const pr = this.view.probe(x, y);
    if (!pr || !pr.ok) return;
    const near = g0.points.some(pt => Math.hypot(...pt.pos.map((v, k) => v - pr.p[k])) * pr.scale < ADD_CLEAR);
    if (near || this.hitTest(x, y)) { this._say('Too close to a point or edge for a new gyration point', x, y); return; }
    this._withImagePinned(x, y, () => {
      const i = this.onAddCone();
      const g = this.model.geo;
      if (i === undefined || !g) return;
      const pt = g.points.find(p => (p.tokens || []).includes(i)) || g.points.find(p => p.kind === 'cone' && p.n === 2);
      if (pt) this.view.placeAt(pt.pos, x, y);
    });
    this._setHover(this.hitTest(x, y), x, y);
  }

  // Run change() (a signature change, maybe moving the view), keeping the image where it was on screen.
  // The whole thing is one undo step.
  // - Same geometry: the view moved by an isometry of the world (placeAt, recentring), so the image
  //   frame gets the same isometry: iso ← V_after⁻¹ ∘ V_before ∘ iso. Exact and rigid in the
  //   geometry's own metric; the whole image stays put on screen, whether or not the click was on it.
  // - New geometry (sphere ↔ plane ↔ disk): the image is refitted, then, only if the click was on the
  //   image, scaled and slid so that spot is under the pointer again at the same size on screen.
  // - Either way, an image left touching no copy of the domain is refitted.
  _withImagePinned(x, y, change) {
    const sc = this.scene, vw = this.view.view;
    const at = () => {                         // image-plane point under (x, y), and plane units per css px
      const z = this._plane(x, y), z1 = this._plane(x + 1, y);
      return z && z1 ? { z, k: Math.hypot(z1[0] - z[0], z1[1] - z[1]) } : null;
    };
    const mode0 = this.model.geo?.mode;
    const V0 = vw.V ? vw.V.map(c => [...c]) : null, R0 = vw.R ? [...vw.R] : null;
    const before = sc?.img && sc.place ? at() : null;
    const uv = before ? uvOfPlane(sc.place, sc.img, before.z) : null;
    const a0 = before ? [...sc.place.a] : null, flip0 = before ? sc.place.flip : false;
    const run = () => {
      change();
      const g = this.model.geo;
      if (!sc.place || !g) return;
      if (g.mode === mode0 && sc.place.mode === g.mode) {
        let E = null;
        if (g.mode === 'sph') { if (R0) E = { R: M3.mul(M3.transpose(vw.R), R0) }; }
        else if (V0) E = { M: Mob.normalize(Mob.mul(Mob.inv(vw.V), V0)), conj: false };
        if (E) {
          const iso = compose(g.mode, E, sc.place.iso || identity(g.mode));
          sc.setPlace({ iso: g.mode === 'sph' ? { R: iso.R } : { M: iso.M, conj: iso.conj } }, { silent: true });
        }
      } else {
        if (sc.place.mode !== g.mode) sc.elements();                    // a new geometry refits the image first
        const after = at();
        if (before && inUV(uv) && after && before.k > 0 && after.k > 0) {
          // same turn and flip as before, sized so the spot looks the same size; then slid into place
          sc.setPlace({ a: [a0[0] * after.k / before.k, a0[1] * after.k / before.k], flip: flip0 }, { silent: true });
          const was = planeOfUV(sc.place, sc.img, uv);
          sc.movePlace([after.z[0] - was[0], after.z[1] - was[1]]);
        }
      }
      if (sc.img && !sc.elements().list.length) sc.fit();
      this.onRecenter?.();                     // the copy of the image nearest the middle becomes the placed one
    };
    if (this.batch) this.batch(run); else run();
  }

  // the edge with parameters (length / twist) under (x, y), ignoring points — or null
  _paramEdgeAt(x, y) {
    const g = this.model.geo, pr = this.view.probe(x, y);
    if (!g || !pr || !pr.ok) return null;
    const sph = g.mode === 'sph';
    let best = null;
    g.faces.forEach((f, i) => {
      if (!f.params?.length) return;
      const d = Math.abs(sph ? dot3(f.wall, pr.p) : dist2(f.wall, pr.p)) * pr.scale;
      if (d >= HIT_EDGE + 4) return;
      if (!sph && !f.bounds.every(b => dist2(b, pr.p) > -1e-7)) return;
      if (!best || d < best.d) best = { type: 'face', index: i, d, probe: pr, tokens: f.tokens, params: f.params };
    });
    return best;
  }
  _startEdgeDrag(hit, x, y, e) {
    return hit.params.includes('lattice_c') ? this._startShear(hit, x, y) : this._startParamDrag(hit, x, y, e);
  }

  // ── 2222: drag a folded edge. Shift-drag slides the half-turn centres along it (lattice_c):
  //    a shear of the lattice, the flat pattern's twist. A plain drag changes the lattice
  //    height (lattice_b). The fundamental domain stays put in the world, so the cones on
  //    the grabbed copy of the edge follow the pointer.
  _startShear(hit, x, y) {
    const g = this.model.geo, f = g.faces[hit.index], word = hit.probe.word;
    const A = unreduce(g, word, f.ends[0]), B = unreduce(g, word, f.ends[1]);
    const l = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1;
    return { kind: 'shear', hit, x, y, w0: this.view.screenToWorld(this.view.cssToScreen(x, y)),
      dir: [(B[0] - A[0]) / l, (B[1] - A[1]) / l], start: { b: this.model.values.lattice_b, c: this.model.values.lattice_c } };
  }
  _clampTwist(c, b) { const lim = b / 2; return Math.max(-lim, Math.min(lim, c)); }
  _applyShear(d, x, y, shift) {
    const w = this.view.screenToWorld(this.view.cssToScreen(x, y));
    if (!w || !d.w0) return;
    if (shift) {
      const along = (w[0] - d.w0[0]) * d.dir[0] + (w[1] - d.w0[1]) * d.dir[1];
      // right edge: centre (1, c) runs up the edge; left edge: centre (0, −c) runs down its edge,
      // which is the left edge's own direction, so both are + along
      this.model.setParams({ lattice_b: d.start.b, lattice_c: this._clampTwist(d.start.c + along, d.start.b) }, { quick: true });
    } else {
      const b = Math.min(3, Math.max(0.3, d.start.b * Math.exp(((x - d.x) - (y - d.y)) * 0.004)));
      this.model.setParams({ lattice_b: b, lattice_c: this._clampTwist(d.start.c, b) }, { quick: true });
    }
    this.view.requestRender();
  }

  // a short message by the pointer
  _say(text, x, y) {
    const t = this.tip;
    t.textContent = text; t.hidden = false;
    t.style.transform = `translate(${Math.max(4, x + 16)}px, ${Math.max(4, y + 18)}px)`;
    clearTimeout(this._sayT);
    this._sayT = setTimeout(() => { t.hidden = true; }, 1600);
  }

  _startPinch() {
    const [a, b] = [...this.pointers.values()];
    this.drag = null;
    this.pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) };
  }
  _pinchMove() {
    this.view.interacting();
    const [a, b] = [...this.pointers.values()];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (this.pinch.d > 0) this.view.zoomAt(d / this.pinch.d, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    this.pinch.d = d;
  }

  _wheel(e) {
    e.preventDefault();
    this.view.interacting();
    const [x, y] = this._xy(e);
    const tool = this.getTool ? this.getTool() : 'navigate';
    if (tool === 'move' && this.scene?.img) {
      const z = this._plane(x, y);
      if (z) {
        this.scene.scalePlace(Math.exp(-e.deltaY * 0.0012), z);
        clearTimeout(this._wheelCommit); this._wheelCommit = setTimeout(() => { this.onRecenter?.(); this.onCommit(); }, 400);
      }
      return;
    }
    if (tool === 'brush' || tool === 'erase') {
      if (e.shiftKey) { this.onBrushSize?.(Math.exp(-e.deltaY * 0.002)); this._ring(tool, x, y); return; }
      this.view.zoomAt(Math.exp(-e.deltaY * 0.0015), x, y); return;
    }
    const hit = this.hitTest(x, y);
    const dir = -Math.sign(e.deltaY);
    if (hit && (hit.type === 'face' || hit.type === 'inner') && hit.params?.length && this.model.geo.mode === 'hyp') {
      const d = this._startParamDrag(hit, x, y, e);
      const tn = hit.params.find(n => n.endsWith('_t')), ln = hit.params.find(n => n.endsWith('_l'));
      const vals = {};
      if (e.shiftKey && tn) vals[tn] = d.start[tn] + dir * TWIST_WHEEL_STEP;
      else if (ln) vals[ln] = d.start[ln] + dir * LENGTH_WHEEL_STEP;
      this._applyParam(d, vals);
      this._tip(hit, x, y);
      clearTimeout(this._wheelCommit);
      this._wheelCommit = setTimeout(() => { this.model.refresh(); this.onCommit(); }, 350);
      return;
    }
    if (hit && hit.type === 'face' && hit.params?.includes('lattice_c')) {
      const v = this.model.values;
      if (e.shiftKey) this.model.setParams({ lattice_c: this._clampTwist(v.lattice_c + dir * 0.01 * v.lattice_b, v.lattice_b) }, { quick: true });
      else this.model.setParams({ lattice_b: v.lattice_b * Math.exp(dir * 0.03), lattice_c: this._clampTwist(v.lattice_c, v.lattice_b * Math.exp(dir * 0.03)) }, { quick: true });
      this._tip(hit, x, y);
      clearTimeout(this._wheelCommit);
      this._wheelCommit = setTimeout(() => { this.model.refresh(); this.onCommit(); }, 350);
      return;
    }
    if (hit && hit.type === 'point') {
      const now = performance.now();
      if (now - (this._lastOrderWheel || 0) < 180) return;
      this._lastOrderWheel = now;
      const p = this.model.geo.points[hit.index];
      const tk = (p.tokens || []).find(i => ['cone', 'corner'].includes(this.model.tokens[i]?.kind));
      if (tk !== undefined) this._changeOrder(tk, dir, hit, x, y);
      return;
    }
    if (hit && hit.type === 'handle' && this.model.geo.mode === 'euc') {
      const h = hit.handle;
      const f = Math.exp(dir * 0.05);
      this.model.dragHandle(h, [h.pos[0] * (h.id === 'lattice_xy' ? f : 1), h.pos[1] * f], { pos: [...h.pos], value: this.model.values.lattice_b });
      clearTimeout(this._wheelCommit);
      this._wheelCommit = setTimeout(() => { this.model.refresh(); this.onCommit(); }, 350);
      return;
    }
    this.view.zoomAt(Math.exp(-e.deltaY * 0.0015), x, y);
  }
}

function onSegment(e, p) {
  if (!e.A || !e.B) return true;
  const w = e.wall;
  if (w.type === 1) {
    const n = v => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };
    const qa = n([e.A[0] - w.c[0], e.A[1] - w.c[1]]), qb = n([e.B[0] - w.c[0], e.B[1] - w.c[1]]), q = n([p[0] - w.c[0], p[1] - w.c[1]]);
    const bis = n([qa[0] + qb[0], qa[1] + qb[1]]);
    return q[0] * bis[0] + q[1] * bis[1] >= qa[0] * bis[0] + qa[1] * bis[1] - 1e-6;
  }
  const d = [e.B[0] - e.A[0], e.B[1] - e.A[1]];
  const t = ((p[0] - e.A[0]) * d[0] + (p[1] - e.A[1]) * d[1]) / (d[0] * d[0] + d[1] * d[1] || 1);
  return t >= 0 && t <= 1;
}
