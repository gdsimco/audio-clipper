// The timeline: one lane per track, on a shared time axis. Clips are drawn as rounded
// waveform tiles, the selected clip gets a yellow frame with drag handles, and a white
// playhead runs across every lane. With several tracks, dragging a clip slides its whole
// track in time (snapping to other tracks' edges and the playhead), and a time ruler on
// top scrubs. The selected clip also has two fade knobs at its top corners: drag one
// inward to fade the clip in or out.

import { peakAmplitude, trimTile, trackLength, fadeTile, tileGain } from './audio-ops.mjs';

const HW = 14; // handle width (also the side margin, so handles fit at the edges)
const PAD_Y = 5; // room above/below tiles for the playhead
const RADIUS = 7;
const BORDER = 3;
const RULER = 18; // time ruler height (several tracks only)
const ROW_GAP = 6;
const ROW_MIN = 46; // smallest comfortable lane height
const SNAP_PX = 8;
const KNOB_R = 5; // fade knob radius
const KNOB_IN = 9; // knob centre, in from the clip's top corner

const C = {
  lane: '#242426',
  tile: '#2c2c2e',
  bars: '#a1a1aa',
  yellow: '#ffd60a',
  chevron: '#4a3b00',
  playhead: '#ffffff',
  label: 'rgba(242, 242, 247, 0.78)',
  curve: 'rgba(242, 242, 247, 0.55)',
  ruler: '#6e6e73',
};

export function formatTime(sec, decimals = 2) {
  if (!isFinite(sec)) sec = 0;
  const sign = sec < 0 ? '−' : '';
  sec = Math.abs(sec);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${sign}${m}:${s.toFixed(decimals).padStart(decimals ? decimals + 3 : 2, '0')}`;
}

/** Canvas height needed to show n tracks comfortably. */
export function neededHeight(n) {
  return 2 * PAD_Y + (n > 1 ? RULER : 0) + n * ROW_MIN + (n - 1) * ROW_GAP;
}

/** Clips of a track laid out back to back from its offset: [{ t, at, len }]. */
function layout(tiles, offset) {
  let at = offset;
  return tiles.map((t) => {
    const it = { t, at, len: t.e - t.s };
    at += it.len;
    return it;
  });
}

export class Strip {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} S app state: tracks, cur, sel, mix, playhead (timeline samples)
   * @param {object} cb { select(track, clip), seek(t), trimming(info|null), trimmed(track, tiles, edge),
   *                      moving(info|null), moved(track, offset), fading(info|null), faded(track, tiles, edge) }
   */
  constructor(canvas, S, cb) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.S = S;
    this.cb = cb;
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.drag = null;
    this.preview = null; // { track, tiles?, edge?, offset?, guide? } while dragging
    this.frozen = null; // time scale held still during a drag
    this.needsDraw = true;

    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    canvas.addEventListener('pointercancel', () => this.cancelDrag());

    const loop = () => {
      if (this.needsDraw) {
        this.needsDraw = false;
        this.draw();
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (r.width === this.w && r.height === this.h && dpr === this.dpr) return;
    this.w = r.width;
    this.h = r.height;
    this.dpr = dpr;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.redraw();
  }

  invalidate() {
    this.redraw();
  }

  redraw() {
    this.needsDraw = true;
  }

  // ---------- geometry ----------
  get multi() {
    return this.S.tracks.length > 1;
  }

  get total() {
    return this.frozen ?? Math.max(1, this.S.mix.length);
  }

  get spp() {
    return this.total / Math.max(1, this.w - 2 * HW); // samples per pixel
  }

  tx(t) {
    return HW + t / this.spp;
  }

  xt(x) {
    return (x - HW) * this.spp;
  }

  get top() {
    return PAD_Y + (this.multi ? RULER : 0);
  }

  get rowH() {
    const n = this.S.tracks.length;
    return Math.max(8, (this.h - this.top - PAD_Y - ROW_GAP * (n - 1)) / n);
  }

  rowY(i) {
    return this.top + i * (this.rowH + ROW_GAP);
  }

  rowAt(y) {
    const i = Math.floor((y - this.top + ROW_GAP / 2) / (this.rowH + ROW_GAP));
    return Math.max(0, Math.min(this.S.tracks.length - 1, i));
  }

  /** A track's clips as currently shown, with any drag preview applied. */
  items(i) {
    const tr = this.S.tracks[i];
    const p = this.preview?.track === i ? this.preview : null;
    if (!p) return layout(tr.tiles, tr.offset);
    if (p.offset != null) return layout(tr.tiles, p.offset);
    if (p.edge !== 'start') return layout(p.tiles, tr.offset); // end handle, fades
    // Dragging a start handle: the clip's audio stays where it is and its left edge follows
    // the mouse. Everything else stays put until the drop.
    return layout(tr.tiles, tr.offset).map((it, j) => {
      const t = p.tiles[j];
      return t === it.t ? it : { t, at: it.at + (t.s - it.t.s), len: t.e - t.s };
    });
  }

  clipAt(items, t) {
    return items.findIndex((it) => t >= it.at && t < it.at + it.len);
  }

  nearestClip(items, t) {
    let best = 0;
    let bestD = Infinity;
    items.forEach((it, j) => {
      const d = t < it.at ? it.at - t : t > it.at + it.len ? t - it.at - it.len : 0;
      if (d < bestD) {
        bestD = d;
        best = j;
      }
    });
    return best;
  }

  // ---------- drawing ----------
  draw() {
    const { ctx } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.S.tracks || !this.w) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    const { S } = this;
    const rh = this.rowH;
    if (this.multi) this.drawRuler();

    S.tracks.forEach((tr, i) => {
      const y = this.rowY(i);
      if (this.multi) {
        ctx.fillStyle = C.lane;
        ctx.beginPath();
        ctx.roundRect(0, y, this.w, rh, RADIUS);
        ctx.fill();
      }
      ctx.globalAlpha = this.multi && i !== S.cur ? 0.62 : 1;
      const items = this.items(i);
      const gain = tr.peaks.overall > 0 ? Math.min(4, 0.92 / tr.peaks.overall) : 1;
      items.forEach((it, j) => {
        const x0 = this.tx(it.at) + (j > 0 ? 1 : 0);
        const x1 = Math.max(x0 + 3, this.tx(it.at + it.len) - (j < items.length - 1 ? 1 : 0));
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x0, y, x1 - x0, rh, Math.min(RADIUS, (x1 - x0) / 2));
        ctx.fillStyle = C.tile;
        ctx.fill();
        ctx.clip();
        ctx.fillStyle = C.bars;
        const mid = y + rh / 2;
        const spp = this.spp;
        const from = Math.max(x0 + 2, 0);
        const to = Math.min(x1 - 2, this.w);
        for (let x = from; x < to; x += 3) {
          const k = this.xt(x) - it.at;
          const s0 = it.t.s + k;
          const a = Math.min(1, peakAmplitude(tr.source, tr.peaks, s0, s0 + 3 * spp) * gain * tileGain(it.t, k + spp));
          const bh = Math.max(2, a * (rh - Math.min(14, rh / 3)));
          ctx.beginPath();
          ctx.roundRect(x, mid - bh / 2, 2, bh, 1);
          ctx.fill();
        }
        if (it.t.fi || it.t.fo) this.drawFades(it, x0, x1, y, rh, i === S.cur && j === S.sel);
        if (this.multi && j === 0) {
          ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
          ctx.fillStyle = C.label;
          ctx.shadowColor = 'rgba(0,0,0,0.9)';
          ctx.shadowBlur = 3;
          ctx.fillText(tr.name, x0 + 7, y + 12);
          ctx.shadowBlur = 0;
        }
        ctx.restore();
      });
      ctx.globalAlpha = 1;
    });

    // snap guide while sliding a track
    if (this.preview?.guide != null) {
      ctx.fillStyle = C.yellow;
      ctx.fillRect(Math.round(this.tx(this.preview.guide)) - 0.5, this.top - 2, 1, this.h - this.top - PAD_Y + 4);
    }

    // yellow frame + handles on the selected clip
    const it = this.items(S.cur)[S.sel];
    if (it && this.drag?.type !== 'move') {
      const y = this.rowY(S.cur);
      const xs = this.tx(it.at);
      const xe = this.tx(it.at + it.len);
      ctx.fillStyle = C.yellow;
      ctx.fillRect(xs, y, xe - xs, BORDER);
      ctx.fillRect(xs, y + rh - BORDER, xe - xs, BORDER);
      ctx.beginPath();
      ctx.roundRect(xs - HW, y, HW, rh, [RADIUS, 0, 0, RADIUS]);
      ctx.roundRect(xe, y, HW, rh, [0, RADIUS, RADIUS, 0]);
      ctx.fill();
      this.chevron(xs - HW / 2, y + rh / 2, -1, rh);
      this.chevron(xe + HW / 2, y + rh / 2, 1, rh);
      if (this.drag?.type !== 'handle') {
        for (const edge of ['in', 'out']) {
          const k = this.knob(edge);
          ctx.beginPath();
          ctx.arc(k.x, k.y, KNOB_R, 0, Math.PI * 2);
          ctx.fillStyle = C.yellow;
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = C.chevron;
          ctx.stroke();
        }
      }
    }

    // playhead
    if (this.drag?.type !== 'handle') {
      const x = Math.round(this.tx(S.playhead));
      ctx.shadowColor = 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 4;
      ctx.fillStyle = C.playhead;
      ctx.beginPath();
      ctx.roundRect(x - 1.5, 1, 3, this.h - 2, 1.5);
      ctx.fill();
      ctx.shadowBlur = 0;
    }
  }

  /** The fade curve over a clip: the outline of its volume, from silent to full. */
  drawFades(it, x0, x1, y, rh, selected) {
    const { ctx } = this;
    const bottom = y + rh - 2;
    const top = y + BORDER + 1;
    const segment = (from, to) => {
      ctx.beginPath();
      for (let x = from; x <= to + 0.5; x += 2) {
        const g = tileGain(it.t, this.xt(Math.min(x, to)) - it.at);
        const py = bottom - g * (bottom - top);
        if (x === from) ctx.moveTo(x, py);
        else ctx.lineTo(x, py);
      }
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = selected ? C.yellow : C.curve;
      ctx.stroke();
      // shade the part the fade removes
      ctx.lineTo(to, top - 2);
      ctx.lineTo(from, top - 2);
      ctx.closePath();
      ctx.fillStyle = 'rgba(16, 16, 18, 0.35)';
      ctx.fill();
    };
    if (it.t.fi) segment(x0, Math.min(x1, this.tx(it.at + it.t.fi)));
    if (it.t.fo) segment(Math.max(x0, this.tx(it.at + it.len - it.t.fo)), x1);
  }

  /** Where the selected clip's fade knob is: x for its true fade length, and where it's drawn. */
  knob(edge) {
    const { cur, sel } = this.S;
    const it = this.items(cur)[sel];
    const y = this.rowY(cur) + KNOB_IN;
    const xs = this.tx(it.at);
    const xe = this.tx(it.at + it.len);
    if (edge === 'in') {
      const at = this.tx(it.at + (it.t.fi || 0));
      return { at, x: Math.min(Math.max(at, xs + KNOB_IN), (xs + xe) / 2), y };
    }
    const at = this.tx(it.at + it.len - (it.t.fo || 0));
    return { at, x: Math.max(Math.min(at, xe - KNOB_IN), (xs + xe) / 2), y };
  }

  hitFade(x, y) {
    if (!this.items(this.S.cur)[this.S.sel]) return null;
    let best = null;
    let bestD = KNOB_R + 4;
    for (const edge of ['in', 'out']) {
      const k = this.knob(edge);
      const d = Math.hypot(x - k.x, y - k.y);
      if (d <= bestD) {
        bestD = d;
        best = edge;
      }
    }
    return best;
  }

  drawRuler() {
    const { ctx } = this;
    const sr = this.S.rate;
    const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const step = steps.find((s) => (s * sr) / this.spp >= 56) ?? 1200;
    const end = this.xt(this.w) / sr;
    ctx.font = '10px -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = C.ruler;
    ctx.textBaseline = 'middle';
    const y = PAD_Y + RULER / 2 - 2;
    for (let s = 0; s <= end + 1e-9; s += step) {
      const x = Math.round(this.tx(s * sr));
      ctx.fillRect(x, y + 5, 1, 4);
      if (x < this.w - 30) ctx.fillText(formatTime(s, step < 1 ? 1 : 0), x + 3, y);
    }
    ctx.textBaseline = 'alphabetic';
  }

  chevron(cx, cy, dir, rh) {
    const { ctx } = this;
    const k = Math.min(6, rh / 4);
    ctx.save();
    ctx.strokeStyle = C.chevron;
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(cx - 2 * dir, cy - k);
    ctx.lineTo(cx + 2 * dir, cy);
    ctx.lineTo(cx - 2 * dir, cy + k);
    ctx.stroke();
    ctx.restore();
  }

  // ---------- interaction ----------
  pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  hitHandle(x, y) {
    const { cur, sel } = this.S;
    const ry = this.rowY(cur);
    if (this.multi && (y < ry - 3 || y > ry + this.rowH + 3)) return null;
    const it = this.items(cur)[sel];
    if (!it) return null;
    const xs = this.tx(it.at);
    const xe = this.tx(it.at + it.len);
    if (x >= xs - HW - 4 && x <= xs + 3) return 'start';
    if (x >= xe - 3 && x <= xe + HW + 4) return 'end';
    return null;
  }

  onDown(e) {
    if (!this.S.tracks || e.button !== 0) return;
    const { x, y } = this.pos(e);
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already gone */
    }
    const fade = this.hitFade(x, y);
    if (fade) {
      const { cur, sel } = this.S;
      this.frozen = this.total;
      this.drag = { type: 'fade', edge: fade, item: this.items(cur)[sel], grab: x - this.knob(fade).at };
      this.preview = { track: cur, tiles: this.S.tracks[cur].tiles, edge: 'fade' };
      this.updateFade(x);
      return;
    }
    const edge = this.hitHandle(x, y);
    if (edge) {
      const { cur, sel } = this.S;
      const it = this.items(cur)[sel];
      this.frozen = this.total;
      this.drag = { type: 'handle', edge, item: it, grab: x - this.tx(edge === 'start' ? it.at : it.at + it.len) };
      this.preview = { track: cur, tiles: this.S.tracks[cur].tiles, edge };
      this.updateHandle(x);
      return;
    }
    if (this.multi && y < this.top - 2) {
      this.drag = { type: 'scrub' };
      this.cb.seek(this.xt(x));
      return;
    }
    const i = this.rowAt(y);
    const t = this.xt(x);
    const items = this.items(i);
    const j = this.clipAt(items, t);
    if (this.multi && j >= 0) {
      // Press on a clip: select it; drag to slide the track, or release to move the playhead here.
      this.cb.select(i, j);
      this.drag = { type: 'grab', track: i, x0: x, t, offset0: this.S.tracks[i].offset };
      return;
    }
    this.cb.select(i, j >= 0 ? j : this.nearestClip(items, t));
    this.drag = { type: 'scrub' };
    this.cb.seek(t);
  }

  updateHandle(x) {
    const { cur, sel, tracks, rate } = this.S;
    const { item, edge, grab } = this.drag;
    const src = item.t.s + (this.xt(x - grab) - item.at);
    const tiles = trimTile(tracks[cur].tiles, sel, edge, src, Math.round(rate * 0.05));
    this.preview = { track: cur, tiles, edge };
    const t = tiles[sel];
    this.cb.trimming({ edge, src: edge === 'start' ? t.s : t.e, tiles });
    this.redraw();
  }

  updateFade(x) {
    const { cur, sel, tracks } = this.S;
    const { item, edge, grab } = this.drag;
    const px = edge === 'in' ? x - grab - this.tx(item.at) : this.tx(item.at + item.len) - (x - grab);
    const n = px < 3 ? 0 : px * this.spp; // a few pixels from the corner means no fade
    const tiles = fadeTile(tracks[cur].tiles, sel, edge, n);
    this.preview = { track: cur, tiles, edge: 'fade' };
    const t = tiles[sel];
    this.cb.fading({ edge, n: (edge === 'in' ? t.fi : t.fo) || 0 });
    this.redraw();
  }

  updateMove(x) {
    const d = this.drag;
    const { tracks, playhead } = this.S;
    const len = trackLength(tracks[d.track].tiles);
    let off = d.offset0 + (x - d.x0) * this.spp;
    // snap the track's start or end to the timeline start, the playhead, or another track's edges
    const targets = [0, playhead];
    tracks.forEach((tr, k) => k !== d.track && targets.push(tr.offset, tr.offset + trackLength(tr.tiles)));
    let best = SNAP_PX * this.spp;
    let guide = null;
    let snapped = off;
    for (const target of targets) {
      for (const edge of [off, off + len]) {
        const dist = Math.abs(target - edge);
        if (dist < best) {
          best = dist;
          guide = target;
          snapped = off + (target - edge);
        }
      }
    }
    off = Math.round(snapped);
    this.preview = { track: d.track, offset: off, guide };
    this.cb.moving({ track: d.track, offset: off });
    this.redraw();
  }

  onMove(e) {
    if (!this.S.tracks) return;
    const { x, y } = this.pos(e);
    const d = this.drag;
    if (!d) {
      let cursor = 'pointer';
      if (this.hitFade(x, y)) cursor = 'col-resize';
      else if (this.hitHandle(x, y)) cursor = 'ew-resize';
      else if (this.multi && y >= this.top - 2 && this.clipAt(this.items(this.rowAt(y)), this.xt(x)) >= 0) cursor = 'grab';
      this.canvas.style.cursor = cursor;
      return;
    }
    if (d.type === 'handle') this.updateHandle(x);
    else if (d.type === 'fade') this.updateFade(x);
    else if (d.type === 'scrub') this.cb.seek(this.xt(x));
    else {
      if (d.type === 'grab') {
        if (Math.abs(x - d.x0) < 3) return;
        d.type = 'move';
        this.frozen = this.total;
        this.canvas.style.cursor = 'grabbing';
      }
      this.updateMove(x);
    }
  }

  onUp() {
    const d = this.drag;
    const p = this.preview;
    this.drag = null;
    this.preview = null;
    this.frozen = null;
    if (d?.type === 'handle') {
      this.cb.trimming(null);
      if (p.tiles !== this.S.tracks[p.track].tiles) this.cb.trimmed(p.track, p.tiles, d.edge);
    } else if (d?.type === 'fade') {
      this.cb.fading(null);
      if (p.tiles !== this.S.tracks[p.track].tiles) this.cb.faded(p.track, p.tiles, d.edge);
    } else if (d?.type === 'move') {
      this.cb.moving(null);
      this.canvas.style.cursor = 'grab';
      if (p.offset !== d.offset0) this.cb.moved(d.track, p.offset);
    } else if (d?.type === 'grab') {
      this.cb.seek(d.t);
    }
    this.redraw();
  }

  cancelDrag() {
    const d = this.drag;
    this.drag = null;
    this.preview = null;
    this.frozen = null;
    if (d?.type === 'handle') this.cb.trimming(null);
    if (d?.type === 'fade') this.cb.fading(null);
    if (d?.type === 'move') this.cb.moving(null);
    this.redraw();
  }
}
