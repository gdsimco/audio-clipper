import * as ops from './audio-ops.mjs';
import { sniffSampleRate, encodeWav, encodeMp3 } from './codecs.mjs';
import { Strip, formatTime, neededHeight } from './strip.mjs';

const api = window.api;
const $ = (id) => document.getElementById(id);
const isMac = api.platform === 'darwin';
const FADE_MS = 3; // tiny fade at cut points so joins don't click

// ---------------- state ----------------
// The project is one or more tracks on a shared timeline. Each track is an opened file
// (never modified) plus its clips: { id, name, base, dir, source, peaks, tiles, offset }.
// Track objects are immutable – every edit makes new ones, so undo is just keeping old arrays.
const S = {
  tracks: null,
  rate: 44100, // timeline sample rate (the first file's own rate; later files are decoded to it)
  cur: 0, // selected track
  sel: 0, // selected clip within that track
  savedTracks: null, // tracks at last export (for the unsaved dot)
  history: [],
  future: [],
  mix: null, // every track mixed down, for playback and export
  playhead: 0, // timeline position (samples)
  playing: null,
  trimInfo: null, // set while a handle is being dragged
  moveInfo: null, // set while a track is being slid
  fadeInfo: null, // set while a fade knob is being dragged
};

let audioCtx = null;
let audioBuffer = null;
let nextId = 1;

const strip = new Strip($('strip'), S, {
  select: (i, j) => {
    S.cur = i;
    S.sel = j;
    strip.redraw();
    updateUI();
  },
  seek: (t) => seek(t),
  trimming: (info) => {
    S.trimInfo = info;
    updateTime();
  },
  trimmed: (i, tiles, edge) => {
    const tr = S.tracks[i];
    let offset = tr.offset;
    // Trimming the front of a track keeps the rest of its audio where it is in time.
    if (edge === 'start' && S.sel === 0) offset += tiles[0].s - tr.tiles[0].s;
    commit(replaceTrack(i, { ...tr, tiles, offset }));
    // park the playhead at the edge you just dragged, so you can hear it
    const t = S.tracks[i];
    const at = t.offset + ops.tileOffset(t.tiles, S.sel);
    const len = t.tiles[S.sel].e - t.tiles[S.sel].s;
    seek(edge === 'start' ? at : Math.max(at, at + len - Math.round(S.rate * 0.5)));
  },
  moving: (info) => {
    S.moveInfo = info;
    updateTime();
  },
  moved: (i, offset) => commit(replaceTrack(i, { ...S.tracks[i], offset })),
  fading: (info) => {
    S.fadeInfo = info;
    updateTime();
  },
  faded: (i, tiles, edge) => {
    commit(replaceTrack(i, { ...S.tracks[i], tiles }));
    // park the playhead just before the fade, so pressing play lets you hear it
    const t = S.tracks[i];
    const at = t.offset + ops.tileOffset(t.tiles, S.sel);
    const c = t.tiles[S.sel];
    seek(edge === 'in' ? at : Math.max(at, at + (c.e - c.s) - (c.fo || 0) - Math.round(S.rate * 0.5)));
  },
});

window.audioClipper = { S, strip }; // handy in DevTools

const replaceTrack = (i, tr) => S.tracks.map((x, j) => (j === i ? tr : x));
const curTrack = () => S.tracks[S.cur];

// ---------------- loading ----------------
async function decode({ data, name, path }, rate) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  rate = rate || sniffSampleRate(bytes) || 44100;
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  // Decoding with an OfflineAudioContext at a set rate gives us that rate: the file's own
  // for the first track (no resampling), the project's for tracks added later.
  const decoded = await new OfflineAudioContext(1, 1, rate).decodeAudioData(ab);
  if (!decoded.length) throw new Error('empty');
  const channels = [];
  for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c).slice());
  const source = ops.makeClip(decoded.sampleRate, channels);
  const dot = name.lastIndexOf('.');
  const dir = path ? path.slice(0, Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))) : null;
  return {
    id: nextId++,
    name,
    base: dot > 0 ? name.slice(0, dot) : name,
    dir,
    source,
    peaks: ops.computePeaks(source),
    tiles: ops.makeTiles(source.length),
    offset: 0,
  };
}

/** Open a file as a new project (replacing what's open). */
async function loadFile(f) {
  if (isDirty() && !confirm(`Discard your edits to “${S.tracks[0].name}” and open “${f.name}”?`)) return false;
  stop();
  busy(`Opening ${f.name}…`);
  try {
    const track = await decode(f);
    S.rate = track.source.sampleRate;
    S.tracks = [track];
    S.savedTracks = S.tracks;
    S.cur = 0;
    S.sel = 0;
    S.history = [];
    S.future = [];
    S.playhead = 0;
    rebuild();
    $('empty').hidden = true;
    $('editor').hidden = false;
    strip.resize();
    strip.invalidate();
    updateUI();
    return true;
  } catch (err) {
    console.error(err);
    toast(`Couldn’t open “${f.name}”`, { error: true });
    return false;
  } finally {
    busy(null);
  }
}

/** Add files as new tracks, starting at the beginning of the timeline. */
async function addTracks(files) {
  if (!S.tracks) {
    const [first, ...rest] = files;
    if (!first || !(await loadFile(first))) return;
    if (rest.length) await addTracks(rest);
    else fitWindow();
    return;
  }
  stop();
  const added = [];
  for (const f of files) {
    busy(`Adding ${f.name}…`);
    try {
      added.push(await decode(f, S.rate));
    } catch (err) {
      console.error(err);
      toast(`Couldn’t open “${f.name}”`, { error: true });
    }
  }
  busy(null);
  if (!added.length) return;
  commit([...S.tracks, ...added], S.tracks.length, 0);
  fitWindow();
  toast(
    added.length > 1
      ? `Added ${added.length} tracks — drag a clip to slide its track`
      : `Added “${added[0].name}” — drag it to slide it in time`,
  );
}

/** Grow the window if the tracks don't fit comfortably. */
function fitWindow() {
  requestAnimationFrame(() => {
    const have = $('strip').getBoundingClientRect().height;
    const need = neededHeight(S.tracks.length);
    if (have < need) api.growTo?.(Math.ceil(window.innerHeight + need - have));
  });
}

async function openViaDialog() {
  const f = await api.openDialog();
  if (f) loadFile(f);
}

async function addViaDialog() {
  const f = await api.openDialog();
  if (f) addTracks([f]);
}

async function openPath(p) {
  try {
    loadFile(await api.readFile(p));
  } catch {
    toast('Couldn’t read that file', { error: true });
  }
}

/** Files dropped on the window: open the first if nothing is open, add the rest as tracks. */
async function dropFiles(files) {
  if (files.length) addTracks(files);
}

async function dropPaths(paths) {
  const files = [];
  for (const p of paths) {
    try {
      files.push(await api.readFile(p));
    } catch {
      toast('Couldn’t read that file', { error: true });
    }
  }
  dropFiles(files);
}

// ---------------- editing ----------------
const isDirty = () => !!S.tracks && S.tracks !== S.savedTracks;
const minLen = () => Math.round(S.rate * 0.05);

const flatCache = new WeakMap(); // tiles -> that track's kept audio
function flatTrack(tr) {
  let c = flatCache.get(tr.tiles);
  if (!c) {
    c = ops.flattenTiles(tr.source, tr.tiles, Math.round((S.rate * FADE_MS) / 1000));
    flatCache.set(tr.tiles, c);
  }
  return c;
}

function rebuild() {
  stop();
  const parts = S.tracks.map((tr) => ({ clip: flatTrack(tr), at: tr.offset }));
  S.mix = parts.length === 1 && parts[0].at === 0 ? parts[0].clip : ops.mixClips(parts, S.rate);
  audioBuffer = null;
  S.cur = Math.max(0, Math.min(S.cur, S.tracks.length - 1));
  S.sel = Math.max(0, Math.min(S.sel, curTrack().tiles.length - 1));
  S.playhead = Math.max(0, Math.min(S.playhead, S.mix.length));
}

function commit(tracks, cur = S.cur, sel = S.sel) {
  S.history.push({ tracks: S.tracks, cur: S.cur, sel: S.sel });
  if (S.history.length > 300) S.history.shift();
  S.future = [];
  const n = ops.normalizeOffsets(tracks);
  S.tracks = n.tracks;
  S.playhead -= n.shift; // keep the playhead on the same audio
  S.cur = cur;
  S.sel = sel;
  rebuild();
  strip.invalidate();
  updateUI();
}

function restore(from, to) {
  if (!from.length) return;
  to.push({ tracks: S.tracks, cur: S.cur, sel: S.sel });
  ({ tracks: S.tracks, cur: S.cur, sel: S.sel } = from.pop());
  rebuild();
  strip.invalidate();
  updateUI();
}

const undo = () => restore(S.history, S.future);
const redo = () => restore(S.future, S.history);

function splitTarget() {
  const tr = curTrack();
  const local = S.playhead - tr.offset;
  if (local <= 0 || local >= ops.trackLength(tr.tiles)) return null;
  const { index, src } = ops.keptToTile(tr.tiles, local);
  return ops.splitTile(tr.tiles, index, src, minLen()) ? { index, src } : null;
}

function split() {
  const target = splitTarget();
  if (!target) {
    toast(S.tracks.length > 1 ? 'Move the playhead inside a clip of the selected track to split it' : 'Move the playhead inside a clip to split it');
    return;
  }
  const keep = S.playhead;
  const tr = curTrack();
  commit(replaceTrack(S.cur, { ...tr, tiles: ops.splitTile(tr.tiles, target.index, target.src, minLen()) }), S.cur, target.index + 1);
  S.playhead = keep;
  updateUI();
}

function deleteClip() {
  const tr = curTrack();
  if (tr.tiles.length < 2) {
    if (S.tracks.length > 1) return removeTrack();
    toast('Drag the yellow handles to trim — split first to remove a middle part');
    return;
  }
  const i = S.sel;
  const at = tr.offset + ops.tileOffset(tr.tiles, i);
  // Deleting a track's first clip leaves the rest of it where it is in time.
  const offset = i === 0 ? tr.offset + (tr.tiles[0].e - tr.tiles[0].s) : tr.offset;
  commit(replaceTrack(S.cur, { ...tr, tiles: ops.deleteTile(tr.tiles, i), offset }), S.cur, Math.min(i, tr.tiles.length - 2));
  S.playhead = Math.max(0, Math.min(at, S.mix.length));
  updateUI();
}

function removeTrack() {
  const name = curTrack().name;
  commit(
    S.tracks.filter((_, j) => j !== S.cur),
    Math.min(S.cur, S.tracks.length - 2),
    0,
  );
  toast(`Removed track “${name}”`, { action: 'Undo', onAction: undo });
}

function selectClip(delta) {
  if (!S.tracks) return;
  const tr = curTrack();
  S.sel = (S.sel + delta + tr.tiles.length) % tr.tiles.length;
  seek(tr.offset + ops.tileOffset(tr.tiles, S.sel));
}

function selectTrack(delta) {
  if (!S.tracks || S.tracks.length < 2) return;
  S.cur = Math.max(0, Math.min(S.tracks.length - 1, S.cur + delta));
  const tr = curTrack();
  const local = S.playhead - tr.offset;
  S.sel = local >= 0 && local < ops.trackLength(tr.tiles) ? ops.keptToTile(tr.tiles, local).index : 0;
  strip.redraw();
  updateUI();
}

// ---------------- playback ----------------
function ensureAudio() {
  if (!audioCtx) audioCtx = new AudioContext();
  if (!audioBuffer) {
    const c = S.mix;
    audioBuffer = audioCtx.createBuffer(c.channels.length, Math.max(1, c.length), c.sampleRate);
    c.channels.forEach((ch, i) => audioBuffer.copyToChannel(ch, i));
  }
}

function play() {
  if (!S.mix?.length) return;
  ensureAudio();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const from = S.playhead >= S.mix.length - 1 ? 0 : S.playhead;
  startNode(from);
}

function startNode(from) {
  stopNode();
  const sr = S.mix.sampleRate;
  const node = audioCtx.createBufferSource();
  node.buffer = audioBuffer;
  node.connect(audioCtx.destination);
  const playing = { node, from, t0: audioCtx.currentTime };
  node.onended = () => {
    if (S.playing !== playing) return;
    S.playing = null;
    S.playhead = 0; // back to the start, ready to play again
    strip.redraw();
    updateUI();
  };
  node.start(0, from / sr);
  S.playing = playing;
  updateUI();
  requestAnimationFrame(tick);
}

function stopNode() {
  const p = S.playing;
  if (!p) return;
  S.playing = null;
  try {
    p.node.stop();
  } catch {
    /* already stopped */
  }
}

function stop() {
  if (!S.playing) return;
  stopNode();
  updateUI();
}

const togglePlay = () => (S.playing ? stop() : play());

function tick() {
  const p = S.playing;
  if (!p) return;
  S.playhead = Math.min(S.mix.length, Math.round(p.from + (audioCtx.currentTime - p.t0) * S.mix.sampleRate));
  strip.redraw();
  updateTime();
  requestAnimationFrame(tick);
}

function seek(k) {
  S.playhead = Math.max(0, Math.min(S.mix.length, Math.round(k)));
  // keep the selection on the selected track's clip under the playhead
  const tr = curTrack();
  const local = S.playhead - tr.offset;
  const off = ops.tileOffset(tr.tiles, S.sel);
  const t = tr.tiles[S.sel];
  if ((local < off || local > off + (t.e - t.s)) && local >= 0 && local <= ops.trackLength(tr.tiles)) {
    S.sel = ops.keptToTile(tr.tiles, local).index;
  }
  if (S.playing) {
    if (S.playhead < S.mix.length - 1) startNode(S.playhead);
    else stop();
  }
  strip.redraw();
  updateUI();
}

const nudge = (sec) => S.mix && seek(S.playhead + sec * S.mix.sampleRate);

// ---------------- export ----------------
async function exportAudio() {
  if (!S.mix) return;
  stop();
  const single = S.tracks.length === 1 ? S.tracks[0] : null;
  // One track with several clips: separate files or joined. Several tracks: one mixed-down file.
  const multi = !!single && single.tiles.length > 1;
  const choice = await api.exportMenu({ multi, count: single?.tiles.length ?? 1 });
  if (!choice) return;
  const [format, mode] = choice.split(':');
  const separate = mode === 'separate';
  const first = S.tracks[0];
  const target = await api.saveDialog({
    defaultName: `${first.base}${separate ? '' : single ? ' (edited)' : ' (mix)'}.${format}`,
    defaultDir: first.dir,
    ext: format,
    multi: separate,
  });
  if (!target) return;
  const fade = Math.round((S.rate * FADE_MS) / 1000);
  const pieces = separate
    ? single.tiles.map((t) =>
        ops.applyTileFades(ops.fadeEdges(ops.flatten(single.source, [[t.s, t.e]]), fade, t.s > 0, t.e < single.source.length), t),
      )
    : [S.mix];
  try {
    const files = [];
    for (let i = 0; i < pieces.length; i++) {
      busy(pieces.length > 1 ? `Exporting ${i + 1} of ${pieces.length}…` : 'Exporting…');
      await new Promise((r) => setTimeout(r, 30)); // let the overlay paint
      files.push(format === 'mp3' ? await encodeMp3(pieces[i]) : encodeWav(pieces[i]));
    }
    const written = await api.writeExport({ target, files });
    S.savedTracks = S.tracks;
    updateUI();
    toast(written.length > 1 ? `Saved ${written.length} clips` : 'Saved', {
      action: isMac ? 'Show in Finder' : 'Show in folder',
      onAction: () => api.reveal(written[0]),
    });
  } catch (err) {
    console.error(err);
    toast(`Export failed: ${err.message || err}`, { error: true });
  } finally {
    busy(null);
  }
}

// ---------------- UI ----------------
function updateTime() {
  if (!S.mix) return;
  const sr = S.rate;
  const el = $('time');
  const info = S.trimInfo;
  if (info) {
    const t = info.tiles[S.sel];
    const len = ops.trackLength(info.tiles);
    const what = S.tracks.length > 1 ? 'track' : 'total';
    el.innerHTML = `<span class="hl">${info.edge === 'start' ? 'Start' : 'End'} ${formatTime(info.src / sr)}</span> · ${formatTime((t.e - t.s) / sr)} clip · ${formatTime(len / sr)} ${what}`;
    return;
  }
  const fd = S.fadeInfo;
  if (fd) {
    const what = fd.edge === 'in' ? 'Fade in' : 'Fade out';
    el.innerHTML = `<span class="hl">${fd.n ? `${what} ${(fd.n / sr).toFixed(2)} s` : `No ${what.toLowerCase()}`}</span>`;
    return;
  }
  const mv = S.moveInfo;
  if (mv) {
    el.innerHTML = `<span class="hl">Starts at ${formatTime(mv.offset / sr)}</span>`;
    return;
  }
  el.innerHTML = `<b>${formatTime(S.playhead / sr)}</b> / ${formatTime(S.mix.length / sr)}`;
}

function updateUI() {
  if (!S.mix) return;
  updateTime();
  const tr = curTrack();
  const n = S.tracks.length;
  $('play-icon').setAttribute('href', S.playing ? '#i-pause' : '#i-play');
  $('btn-play').setAttribute('aria-label', S.playing ? 'Pause' : 'Play');
  $('btn-undo').disabled = !S.history.length;
  $('btn-split').disabled = !splitTarget();
  const removesTrack = tr.tiles.length < 2 && n > 1;
  $('btn-delete').disabled = tr.tiles.length < 2 && n < 2;
  $('btn-delete').title = removesTrack ? 'Remove selected track (Delete)' : 'Delete selected clip (Delete)';
  $('btn-delete').setAttribute('aria-label', removesTrack ? 'Remove track' : 'Delete clip');
  const clips = n === 1 ? tr.tiles.length : 1;
  $('btn-export').textContent = clips > 1 ? `Export ${clips}` : 'Export';

  const first = S.tracks[0];
  const t = $('file-title');
  t.replaceChildren();
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = first.name;
  t.append(name);
  if (n > 1) {
    const more = document.createElement('span');
    more.className = 'more';
    more.textContent = `+ ${n - 1} more track${n > 2 ? 's' : ''}`;
    t.append(more);
  }
  if (isDirty()) {
    const dot = document.createElement('span');
    dot.className = 'dirty';
    dot.title = 'Edited — not exported yet';
    t.append(dot);
  }
  document.title = `${first.name}${n > 1 ? ` + ${n - 1}` : ''} — Audio Clipper`;
  api.setDirty(isDirty());
}

let toastTimer = null;
function toast(text, { error = false, action, onAction } = {}) {
  const el = $('toast');
  $('toast-text').textContent = text;
  el.classList.toggle('error', error);
  const btn = $('toast-action');
  btn.hidden = !action;
  if (action) {
    btn.textContent = action;
    btn.onclick = () => {
      onAction();
      el.classList.remove('show');
    };
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), action ? 6000 : 2800);
}

function busy(text) {
  $('busy').hidden = !text;
  if (text) $('busy-text').textContent = text;
}

// ---------------- wiring ----------------
const actions = { open: openViaDialog, addTrack: addViaDialog, export: exportAudio, undo, redo, split, delete: deleteClip };

$('empty').addEventListener('click', openViaDialog);
$('btn-play').addEventListener('click', togglePlay);
$('btn-undo').addEventListener('click', undo);
$('btn-split').addEventListener('click', split);
$('btn-delete').addEventListener('click', deleteClip);
$('btn-export').addEventListener('click', exportAudio);

// Buttons shouldn't hold focus after a click, so Space always means play/pause.
document.addEventListener('mouseup', () => {
  if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur();
});

api.onMenu((cmd) => actions[cmd]?.());
api.onOpenPath(openPath);
api.onDropPaths?.(dropPaths);

document.addEventListener('keydown', (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const k = e.key.toLowerCase();
  if (mod && k === 'o') return e.preventDefault(), e.shiftKey ? addViaDialog() : openViaDialog();
  if (!S.mix) return;
  if (mod && (k === 's' || k === 'e')) return e.preventDefault(), exportAudio();
  if (mod && k === 'z') return e.preventDefault(), e.shiftKey ? redo() : undo();
  if (mod && k === 'y') return e.preventDefault(), redo();
  if (mod || e.altKey) return;
  switch (e.key) {
    case ' ':
      e.preventDefault();
      if (!e.repeat) togglePlay();
      break;
    case 's':
    case 'S':
      e.preventDefault(); // handled here; on macOS this stops the Split menu item firing too
      split();
      break;
    case 'Delete':
    case 'Backspace':
      e.preventDefault();
      deleteClip();
      break;
    case 'ArrowLeft':
      e.preventDefault();
      nudge(e.shiftKey ? -1 : -0.1);
      break;
    case 'ArrowRight':
      e.preventDefault();
      nudge(e.shiftKey ? 1 : 0.1);
      break;
    case 'ArrowUp':
      e.preventDefault();
      selectTrack(-1);
      break;
    case 'ArrowDown':
      e.preventDefault();
      selectTrack(1);
      break;
    case 'Tab':
      e.preventDefault();
      selectClip(e.shiftKey ? -1 : 1);
      break;
    case 'Home':
      seek(0);
      break;
    case 'End':
      seek(S.mix.length);
      break;
  }
});

// drag & drop anywhere in the window: opens a file, or adds it as a track when one is open
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  dragDepth++;
  $('drop-overlay').textContent = S.tracks ? 'Drop to add as a new track' : 'Drop to open';
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove('dragging');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const list = [...(e.dataTransfer?.files || [])];
  if (!list.length) return; // on macOS the native shell reads the files (see onDropPaths)
  const files = [];
  for (const file of list) {
    files.push({ data: new Uint8Array(await file.arrayBuffer()), name: file.name, path: api.pathForFile(file) });
  }
  dropFiles(files);
});

document.body.classList.add(`platform-${api.platform}`);
api.initialFile().then((p) => p && openPath(p));
