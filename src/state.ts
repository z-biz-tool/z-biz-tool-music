/**
 * 全局状态（zustand）。
 *
 * 一条规矩：score 是唯一真源，任何编辑都走 commit()（不可变替换），
 * 于是撤销/重做、脏标记、自动落盘三件事都只写一遍。
 * 界面组件不许直接改 score 里的字段。
 */

import { create } from "zustand";
import {
  MusicError,
  beatsPerMeasure,
  cloneScore,
  emptyScore,
  measureTable,
  newNote,
  newTrack,
  parseScore,
  serializeScore,
  sortNotes,
  trackColor,
  uid,
  type Bar,
  type ChordMark,
  type Clef,
  type InstrumentId,
  type Jump,
  type JumpKind,
  type KeySig,
  type Marker,
  type MarkerKind,
  type Note,
  type RepeatRange,
  type Score,
  type SigChange,
  type TempoChange,
  type Track,
  type VoltaRange,
} from "./core/model.ts";
import { familyInstrument, gmLabel } from "./core/gm.ts";
import { DEFAULT_PROVIDER, type AiProvider } from "./core/ai.ts";
import { instrumentSpec } from "./core/theory.ts";
import { demoScore } from "./core/demo.ts";

export type ViewMode = "staff" | "jianpu" | "roll" | "mixer" | "lesson";

export interface Settings {
  dark: boolean;
  metronome: boolean;
  /** 吸附粒度（拍）：0.25 = 十六分音符 */
  snap: number;
  /** 循环区间（拍），null = 全曲 */
  loop: { from: number; to: number } | null;
  /** 卷帘显示的音域偏移 */
  rollOctaves: number;
}

interface HistoryEntry {
  score: Score;
  label: string;
}

interface Store {
  score: Score;
  projectName: string;
  dirty: boolean;
  view: ViewMode;
  trackId: string;
  selected: string[];
  playing: boolean;
  beat: number;
  settings: Settings;
  provider: AiProvider;
  past: HistoryEntry[];
  future: HistoryEntry[];
  hint: { kind: "ok" | "err" | "info"; text: string } | null;

  commit: (next: Score, label: string) => void;
  loadScore: (score: Score, label: string, projectName?: string) => void;
  newProject: () => void;
  undo: () => void;
  redo: () => void;
  markSaved: () => void;
  say: (text: string, kind?: "ok" | "err" | "info") => void;
  clearHint: () => void;

  setView: (v: ViewMode) => void;
  setTrack: (id: string) => void;
  select: (ids: string[]) => void;
  setSettings: (patch: Partial<Settings>) => void;
  setProvider: (patch: Partial<AiProvider>) => void;
  setPlaying: (playing: boolean) => void;
  setBeat: (beat: number) => void;

  setTitle: (title: string) => void;
  setTempo: (bpm: number) => void;
  setKey: (key: KeySig) => void;
  setTime: (time: [number, number]) => void;

  addTrack: (instrument: InstrumentId) => string;
  removeTrack: (id: string) => void;
  updateTrack: (id: string, patch: Partial<Omit<Track, "notes" | "id">>) => void;
  /** 选 GM 乐器：program 原样写入（导出 MIDI 用），instrument 走家族近似（合成用） */
  setTrackProgram: (id: string, program: number) => void;

  addNote: (trackId: string, start: number, pitch: number, dur: number) => string;
  updateNote: (trackId: string, noteId: string, patch: Partial<Note>) => void;
  /** 把一个音符展开成 n 连音组（等分原时值，各音带连音比例标记） */
  expandTuplet: (trackId: string, noteId: string, ratio: [number, number]) => void;
  /** 给音符与紧随其后的下一个音打圆滑线；已有圆滑线则整组移除 */
  toggleSlur: (trackId: string, noteId: string) => void;
  deleteSelected: () => void;
  transpose: (semis: number) => void;
  quantize: (grid: number) => void;
  clearTrack: () => void;

  /* ---- v2 构建器动作（全部走 commit，可撤销） ---- */
  /** 在某拍加/改变速点；bpm 与当前一致时等于删除该点 */
  setTempoAt: (beat: number, bpm: number) => void;
  /** 删除某个变速点 */
  removeTempoAt: (beat: number) => void;
  /** 在某拍加/改变拍或转调；两项都空等于删除该点 */
  setSigAt: (beat: number, patch: { time?: [number, number]; key?: KeySig }) => void;
  /** 在某拍位置前插入 n 个空小节（后续音符与事件整体后移） */
  insertBars: (atBeat: number, count: number) => void;
  /** 删除一整个小节（小节内音符删除，其后内容前移） */
  deleteBar: (bar: number) => void;
  addRepeat: (r: RepeatRange) => void;
  removeRepeat: (index: number) => void;
  addVolta: (v: VoltaRange) => void;
  removeVolta: (index: number) => void;
  addJump: (bar: number, kind: JumpKind) => void;
  removeJump: (index: number) => void;
  addMarker: (bar: number, kind: MarkerKind) => void;
  removeMarker: (index: number) => void;
  addChordMark: (beat: number, name: string) => void;
  removeChordMark: (index: number) => void;
}

const SESSION_KEY = "z-biz-tool-music-session";
const SETTINGS_KEY = "z-biz-tool-music-settings";
const AI_KEY = "z-biz-tool-music-ai";

const DEFAULT_SETTINGS: Settings = { dark: true, metronome: false, snap: 0.25, loop: null, rollOctaves: 0 };

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const o = JSON.parse(raw) as Partial<Settings>;
    return { ...DEFAULT_SETTINGS, ...o };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function loadProvider(): AiProvider {
  try {
    const raw = localStorage.getItem(AI_KEY);
    if (!raw) return DEFAULT_PROVIDER;
    const o = JSON.parse(raw) as Partial<AiProvider>;
    return { ...DEFAULT_PROVIDER, ...o };
  } catch {
    return DEFAULT_PROVIDER;
  }
}

interface Session {
  score: Score;
  projectName: string;
  dirty: boolean;
}

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as { score?: unknown; projectName?: string; dirty?: boolean };
    return { score: parseScore(o.score), projectName: o.projectName ?? "未命名工程", dirty: o.dirty === true };
  } catch {
    // 上一次会话坏了就当没有：这只是"上次没关完"的便利，不是数据来源
    return null;
  }
}

function persist(score: Score, projectName: string, dirty: boolean): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ score, projectName, dirty }));
  } catch {
    /* 存不下（配额满）不影响当前编辑，只是下次打开回不到这里 */
  }
}

const initial = loadSession();
const initialScore = initial?.score ?? demoScore();

/** ?view=jianpu 这类深链：方便截图核对，也方便把某个视图发给别人 */
function initialView(): ViewMode {
  try {
    const v = new URLSearchParams(window.location.search).get("view");
    if (v === "staff" || v === "jianpu" || v === "roll" || v === "mixer" || v === "lesson") return v;
  } catch {
    /* 非浏览器环境（自检脚本）直接走默认 */
  }
  return "staff";
}

export const useStore = create<Store>()((set, get) => ({
  score: initialScore,
  projectName: initial?.projectName ?? initialScore.title,
  dirty: initial?.dirty ?? false,
  view: initialView(),
  trackId: initialScore.tracks[0]?.id ?? "",
  selected: [],
  playing: false,
  beat: 0,
  settings: loadSettings(),
  provider: loadProvider(),
  past: [],
  future: [],
  hint: null,

  commit: (next, label) => {
    const cur = get().score;
    const past = [...get().past, { score: cur, label }].slice(-60);
    set({ score: next, past, future: [], dirty: true, hint: { kind: "ok", text: label } });
    persist(next, get().projectName, true);
  },

  loadScore: (score, label, projectName) => {
    const name = projectName ?? score.title;
    set({
      score,
      projectName: name,
      trackId: score.tracks[0]?.id ?? "",
      selected: [],
      beat: 0,
      past: [],
      future: [],
      dirty: false,
      hint: { kind: "ok", text: label },
    });
    persist(score, name, false);
  },

  newProject: () => {
    get().loadScore(emptyScore("未命名工程"), "已新建空白工程", "未命名工程");
  },

  undo: () => {
    const past = get().past;
    if (past.length === 0) {
      set({ hint: { kind: "info", text: "没有可撤销的操作" } });
      return;
    }
    const last = past[past.length - 1];
    set({
      score: last.score,
      past: past.slice(0, -1),
      future: [{ score: get().score, label: last.label }, ...get().future].slice(0, 60),
      dirty: true,
      selected: [],
      hint: { kind: "info", text: `已撤销：${last.label}` },
    });
    persist(last.score, get().projectName, true);
  },

  redo: () => {
    const future = get().future;
    if (future.length === 0) {
      set({ hint: { kind: "info", text: "没有可重做的操作" } });
      return;
    }
    const next = future[0];
    set({
      score: next.score,
      future: future.slice(1),
      past: [...get().past, { score: get().score, label: next.label }],
      dirty: true,
      selected: [],
      hint: { kind: "info", text: `已重做：${next.label}` },
    });
    persist(next.score, get().projectName, true);
  },

  markSaved: () => {
    set({ dirty: false });
    persist(get().score, get().projectName, false);
  },

  say: (text, kind = "ok") => set({ hint: { kind, text } }),
  clearHint: () => set({ hint: null }),

  setView: (view) => set({ view }),
  setTrack: (trackId) => set({ trackId, selected: [] }),
  select: (selected) => set({ selected }),
  setSettings: (patch) => {
    const settings = { ...get().settings, ...patch };
    set({ settings });
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      /* 偏好存不下不影响使用 */
    }
  },
  setProvider: (patch) => {
    const provider = { ...get().provider, ...patch };
    set({ provider });
    try {
      localStorage.setItem(AI_KEY, JSON.stringify(provider));
    } catch {
      /* 同上 */
    }
  },
  setPlaying: (playing) => set({ playing }),
  setBeat: (beat) => set({ beat }),

  setTitle: (title) => get().commit({ ...get().score, title }, `重命名为「${title}」`),
  setTempo: (bpm) => {
    const tempo = Math.min(300, Math.max(20, Math.round(bpm)));
    get().commit({ ...get().score, tempo }, `速度改为 ${tempo} BPM`);
  },
  setKey: (key) => get().commit({ ...get().score, key }, "已改变调号"),
  setTime: (time) => get().commit({ ...get().score, time }, `拍号改为 ${time[0]}/${time[1]}`),

  addTrack: (instrument) => {
    const score = get().score;
    const spec = instrumentSpec(instrument);
    const track = newTrack({
      name: spec.label,
      instrument,
      program: spec.program,
      clef: spec.clef,
      color: trackColor(score.tracks.length),
      notes: [],
    });
    get().commit({ ...score, tracks: [...score.tracks, track] }, `已添加轨道「${spec.label}」`);
    set({ trackId: track.id });
    return track.id;
  },

  removeTrack: (id) => {
    const score = get().score;
    if (score.tracks.length <= 1) {
      set({ hint: { kind: "err", text: "至少要保留一条轨道" } });
      return;
    }
    const t = score.tracks.find((x) => x.id === id);
    const tracks = score.tracks.filter((x) => x.id !== id);
    get().commit({ ...score, tracks }, `已删除轨道「${t?.name ?? id}」及其 ${t?.notes.length ?? 0} 个音符`);
    set({ trackId: tracks[0].id, selected: [] });
  },

  updateTrack: (id, patch) => {
    const score = get().score;
    const tracks = score.tracks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    // 混音参数变化非常频繁（拖推子），不写历史，否则撤销栈会被推子塞满
    set({ score: { ...score, tracks }, dirty: true });
    persist({ ...score, tracks }, get().projectName, true);
  },

  setTrackProgram: (id, program) => {
    const score = get().score;
    const inst = familyInstrument(program);
    const tracks = score.tracks.map((t) =>
      t.id === id
        ? {
            ...t,
            program,
            instrument: inst,
            // 换成贝司类乐器时谱号跟着换，五线谱不会拿高音谱号画低音
            clef: inst === "bass" ? ("bass" as Clef) : t.clef === "bass" ? ("treble" as Clef) : t.clef,
            ...(t.name === "" || /^(钢琴|新轨道|轨道 \d+|声部 \d+)$/.test(t.name) ? { name: gmLabel(program) } : {}),
          }
        : t,
    );
    get().commit({ ...score, tracks }, `乐器改为 GM ${program} · ${gmLabel(program)}`);
  },

  addNote: (trackId, start, pitch, dur) => {
    const score = get().score;
    const note = newNote({ start: Math.max(0, start), dur: Math.max(0.0625, dur), pitch, vel: 88 });
    const tracks = score.tracks.map((t) =>
      t.id === trackId ? { ...t, notes: sortNotes([...t.notes.filter((n) => !(Math.abs(n.start - note.start) < 1e-6 && n.pitch === note.pitch)), note]) } : t,
    );
    get().commit({ ...score, tracks }, `在 ${(start + 1).toFixed(2)} 拍加了 ${pitch}`);
    return note.id;
  },

  updateNote: (trackId, noteId, patch) => {
    const score = get().score;
    const tracks = score.tracks.map((t) =>
      t.id === trackId
        ? {
            ...t,
            notes: sortNotes(
              t.notes.map((n) =>
                n.id === noteId
                  ? {
                      ...n,
                      ...patch,
                      start: patch.start === undefined ? n.start : Math.max(0, patch.start),
                      dur: patch.dur === undefined ? n.dur : Math.max(0.0625, patch.dur),
                      pitch: patch.pitch === undefined ? n.pitch : Math.max(-1, Math.min(127, patch.pitch)),
                    }
                  : n,
              ),
            ),
          }
        : t,
    );
    get().commit({ ...score, tracks }, "已修改音符");
  },

  expandTuplet: (trackId, noteId, ratio) => {
    const score = get().score;
    const [n] = ratio;
    const tracks = score.tracks.map((t) => {
      if (t.id !== trackId) return t;
      const target = t.notes.find((x) => x.id === noteId);
      if (!target || n < 2) return t;
      const step = target.dur / n;
      const group: Note[] = Array.from({ length: n }, (_, i) =>
        newNote({
          start: Math.round((target.start + i * step) * 1000) / 1000,
          dur: Math.round(step * 1000) / 1000,
          pitch: target.pitch,
          vel: target.vel,
          lyric: i === 0 ? target.lyric : undefined,
        }),
      );
      for (const g of group) g.tuplet = [ratio[0], ratio[1]];
      return { ...t, notes: sortNotes([...t.notes.filter((x) => x.id !== noteId), ...group]) };
    });
    get().commit({ ...score, tracks }, `展开成 ${n} 连音`);
  },

  toggleSlur: (trackId, noteId) => {
    const score = get().score;
    const tracks = score.tracks.map((t) => {
      if (t.id !== trackId) return t;
      const sorted = sortNotes(t.notes.filter((n) => n.pitch >= 0));
      const idx = sorted.findIndex((x) => x.id === noteId);
      if (idx < 0 || idx >= sorted.length - 1) return t;
      const cur = sorted[idx];
      const next = sorted[idx + 1];
      const notes = t.notes.map((n) => ({ ...n }));
      if (cur.slur && next.slur && cur.slur === next.slur) {
        // 同组就整组拆掉（一个 id 至少覆盖这两个音）
        const id = cur.slur;
        return { ...t, notes: notes.map((n) => (n.slur === id ? { ...n, slur: undefined } : n)) };
      }
      const id = uid("s");
      for (const n of notes) {
        if (n.id === cur.id || n.id === next.id) n.slur = id;
      }
      return { ...t, notes };
    });
    get().commit({ ...score, tracks }, "已切换圆滑线");
  },

  deleteSelected: () => {
    const score = get().score;
    const ids = new Set(get().selected);
    if (ids.size === 0) {
      set({ hint: { kind: "info", text: "没有选中任何音符" } });
      return;
    }
    const tracks = score.tracks.map((t) => ({ ...t, notes: t.notes.filter((n) => !ids.has(n.id)) }));
    get().commit({ ...score, tracks }, `已删除 ${ids.size} 个音符`);
    set({ selected: [] });
  },

  transpose: (semis) => {
    const score = get().score;
    const ids = get().selected.length > 0 ? new Set(get().selected) : null;
    const tracks = score.tracks.map((t) => ({
      ...t,
      notes: t.notes.map((n) =>
        n.pitch >= 0 && (!ids || ids.has(n.id)) ? { ...n, pitch: Math.max(0, Math.min(127, n.pitch + semis)) } : n,
      ),
    }));
    get().commit({ ...score, tracks }, `已移调 ${semis > 0 ? "+" : ""}${semis} 个半音`);
    // 移调只动音高，调号跟着走一遍更符合直觉（C 大调写的东西整体上移就成了 D 大调）
    if (!ids) get().setKey({ tonic: (score.key.tonic + semis + 120) % 12, mode: score.key.mode });
  },

  quantize: (grid) => {
    const score = get().score;
    const g = Math.max(0.0625, grid);
    const tracks = score.tracks.map((t) => ({
      ...t,
      notes: sortNotes(
        t.notes.map((n) => ({ ...n, start: Math.round(n.start / g) * g, dur: Math.max(g, Math.round(n.dur / g) * g) })),
      ),
    }));
    get().commit({ ...score, tracks }, `已按 1/${Math.round(4 / g)} 音符量化`);
  },

  clearTrack: () => {
    const score = get().score;
    const id = get().trackId;
    const t = score.tracks.find((x) => x.id === id);
    if (!t) return;
    const tracks = score.tracks.map((x) => (x.id === id ? { ...x, notes: [] } : x));
    get().commit({ ...score, tracks }, `已清空轨道「${t.name}」`);
    set({ selected: [] });
  },

  /* ------------------------------------------------ v2 构建器动作 */

  setTempoAt: (beat, bpm) => {
    const score = get().score;
    const b = Math.max(0, Math.round(beat * 1000) / 1000);
    if (b <= 1e-9) {
      // 第 0 拍的速度就是 score.tempo 本体，不进 tempoMap
      get().commit({ ...score, tempo: Math.min(300, Math.max(20, Math.round(bpm))) }, `速度改为 ${Math.round(bpm)} BPM`);
      return;
    }
    const next = [...(score.tempoMap ?? []).filter((c) => Math.abs(c.beat - b) > 1e-6), { beat: b, bpm }].sort(
      (a, z) => a.beat - z.beat,
    );
    get().commit({ ...score, tempoMap: next }, `${barLabel(score, b)}起速度改为 ${Math.round(bpm)} BPM`);
  },

  removeTempoAt: (beat) => {
    const score = get().score;
    const b = Math.round(beat * 1000) / 1000;
    const rest = (score.tempoMap ?? []).filter((c) => Math.abs(c.beat - b) > 1e-6);
    get().commit({ ...score, tempoMap: rest.length > 0 ? rest : undefined }, `${barLabel(score, b)}移除变速点`);
  },

  setSigAt: (beat, patch) => {
    const score = get().score;
    const b = Math.max(0, Math.round(beat * 1000) / 1000);
    const prev = (score.sigChanges ?? []).find((c) => Math.abs(c.beat - b) <= 1e-6);
    const rest = (score.sigChanges ?? []).filter((c) => Math.abs(c.beat - b) > 1e-6);
    const merged: SigChange = { beat: b };
    const time = patch.time ?? prev?.time;
    const key = patch.key ?? prev?.key;
    if (time) merged.time = time;
    if (key) merged.key = key;
    if (!merged.time && !merged.key) {
      get().commit({ ...score, sigChanges: rest.length > 0 ? rest : undefined }, `${barLabel(score, b)}移除变拍/变调点`);
      return;
    }
    const next = [...rest, merged].sort((a, z) => a.beat - z.beat);
    const what = [merged.time ? `拍号 ${merged.time[0]}/${merged.time[1]}` : null, merged.key ? "转调" : null]
      .filter(Boolean)
      .join(" + ");
    get().commit({ ...score, sigChanges: next }, `${barLabel(score, b)}${what}`);
  },

  insertBars: (atBeat, count) => {
    const score = get().score;
    const bars = measureTable(score);
    const idx = bars.findIndex((m) => atBeat >= m.start - 1e-9 && atBeat < m.end - 1e-9);
    const barIdx = idx >= 0 ? idx : bars.length - 1;
    const len = (bars[barIdx].end - bars[barIdx].start) * Math.max(1, count);
    const shift = (beat: number): number => (beat >= bars[barIdx].start - 1e-9 ? beat + len : beat);
    const shiftBar = (bar: Bar): Bar => (bar >= barIdx ? bar + count : bar);
    const tracks = score.tracks.map((t) => ({
      ...t,
      notes: t.notes.map((n) => ({ ...n, start: shift(n.start) })),
    }));
    get().commit(
      {
        ...score,
        tracks,
        tempoMap: score.tempoMap?.map((c) => ({ ...c, beat: shift(c.beat) })),
        sigChanges: score.sigChanges?.map((c) => ({ ...c, beat: shift(c.beat) })),
        chords: score.chords?.map((c) => ({ ...c, beat: shift(c.beat) })),
        repeats: score.repeats?.map((r) => ({ ...r, startBar: shiftBar(r.startBar), endBar: shiftBar(r.endBar) })),
        voltas: score.voltas?.map((r) => ({ ...r, startBar: shiftBar(r.startBar), endBar: shiftBar(r.endBar) })),
        jumps: score.jumps?.map((r) => ({ ...r, bar: shiftBar(r.bar) })),
        markers: score.markers?.map((r) => ({ ...r, bar: shiftBar(r.bar) })),
      },
      `在第 ${barIdx + 1} 小节前插入 ${count} 个小节`,
    );
  },

  deleteBar: (bar) => {
    const score = get().score;
    const bars = measureTable(score);
    if (bar < 0 || bar >= bars.length) return;
    const span = bars[bar];
    const len = span.end - span.start;
    const tracks = score.tracks.map((t) => ({
      ...t,
      notes: t.notes
        .filter((n) => n.start < span.start - 1e-9 || n.start >= span.end - 1e-9)
        .map((n) => (n.start >= span.end - 1e-9 ? { ...n, start: n.start - len } : n)),
    }));
    const inRange = (b: number): boolean => b >= span.start - 1e-9 && b < span.end - 1e-9;
    const shiftBeat = (b: number): number => (b >= span.end - 1e-9 ? b - len : b);
    const shiftBar = (x: Bar): Bar => (x > bar ? x - 1 : x);
    get().commit(
      {
        ...score,
        tracks,
        tempoMap: score.tempoMap?.filter((c) => !inRange(c.beat)).map((c) => ({ ...c, beat: shiftBeat(c.beat) })),
        sigChanges: score.sigChanges?.filter((c) => !inRange(c.beat)).map((c) => ({ ...c, beat: shiftBeat(c.beat) })),
        chords: score.chords?.filter((c) => !inRange(c.beat)).map((c) => ({ ...c, beat: shiftBeat(c.beat) })),
        repeats: score.repeats
          ?.map((r) => ({ ...r, startBar: shiftBar(r.startBar), endBar: shiftBar(r.endBar) }))
          .filter((r) => r.endBar >= r.startBar),
        voltas: score.voltas
          ?.map((r) => ({ ...r, startBar: shiftBar(r.startBar), endBar: shiftBar(r.endBar) }))
          .filter((r) => r.endBar >= r.startBar),
        jumps: score.jumps?.filter((r) => r.bar !== bar).map((r) => ({ ...r, bar: shiftBar(r.bar) })),
        markers: score.markers?.filter((r) => r.bar !== bar).map((r) => ({ ...r, bar: shiftBar(r.bar) })),
      },
      `已删除第 ${bar + 1} 小节`,
    );
  },

  addRepeat: (r) => {
    const score = get().score;
    get().commit(
      { ...score, repeats: [...(score.repeats ?? []), r] },
      `第 ${r.startBar + 1}-${r.endBar + 1} 小节反复 ${r.count} 遍`,
    );
  },
  removeRepeat: (index) => {
    const score = get().score;
    const arr = [...(score.repeats ?? [])];
    const [gone] = arr.splice(index, 1);
    if (!gone) return;
    get().commit({ ...score, repeats: arr.length > 0 ? arr : undefined }, `移除反复：${gone.startBar + 1}-${gone.endBar + 1} 小节`);
  },

  addVolta: (v) => {
    const score = get().score;
    get().commit(
      { ...score, voltas: [...(score.voltas ?? []), v] },
      `加跳房子：第 ${v.startBar + 1}-${v.endBar + 1} 小节（${v.numbers.join("/")} 号房）`,
    );
  },
  removeVolta: (index) => {
    const score = get().score;
    const arr = [...(score.voltas ?? [])];
    const [gone] = arr.splice(index, 1);
    if (!gone) return;
    get().commit({ ...score, voltas: arr.length > 0 ? arr : undefined }, `移除跳房子（${gone.numbers.join("/")} 号房）`);
  },

  addJump: (bar, kind) => {
    const score = get().score;
    const label = { dc: "D.C. 从头反复", dcCoda: "D.C. al Coda", ds: "D.S. 跳到 Segno", dsCoda: "D.S. al Coda", fine: "Fine 结束记号" }[kind];
    get().commit(
      { ...score, jumps: [...(score.jumps ?? []), { bar, kind }] },
      `在第 ${bar + 1} 小节后加「${label}」`,
    );
  },
  removeJump: (index) => {
    const score = get().score;
    const arr = [...(score.jumps ?? [])];
    const [gone] = arr.splice(index, 1);
    if (!gone) return;
    get().commit({ ...score, jumps: arr.length > 0 ? arr : undefined }, `移除曲式记号（${gone.kind}）`);
  },

  addMarker: (bar, kind) => {
    const score = get().score;
    const label = { segno: "Segno", coda: "Coda", toCoda: "To Coda" }[kind];
    get().commit({ ...score, markers: [...(score.markers ?? []), { bar, kind }] }, `在第 ${bar + 1} 小节加「${label}」`);
  },
  removeMarker: (index) => {
    const score = get().score;
    const arr = [...(score.markers ?? [])];
    const [gone] = arr.splice(index, 1);
    if (!gone) return;
    get().commit({ ...score, markers: arr.length > 0 ? arr : undefined }, `移除记号（${gone.kind}）`);
  },

  addChordMark: (beat, name) => {
    const score = get().score;
    const b = Math.max(0, Math.round(beat * 1000) / 1000);
    const chords: ChordMark[] = [...(score.chords ?? []).filter((c) => Math.abs(c.beat - b) > 1e-6), { beat: b, name }].sort(
      (a, z) => a.beat - z.beat,
    );
    get().commit({ ...score, chords }, `${barLabel(score, b)}加和弦记号 ${name}`);
  },
  removeChordMark: (index) => {
    const score = get().score;
    const arr = [...(score.chords ?? [])];
    const [gone] = arr.splice(index, 1);
    if (!gone) return;
    get().commit({ ...score, chords: arr.length > 0 ? arr : undefined }, `移除和弦记号 ${gone.name}`);
  },
}));

/** 人类可读的小节位置（构建器的回执文案用） */
function barLabel(score: Score, beat: number): string {
  const bars = measureTable(score);
  for (const m of bars) {
    if (beat >= m.start - 1e-9 && beat < m.end - 1e-9) return `第 ${m.index + 1} 小节`;
  }
  return `第 ${Math.max(1, bars.length)} 小节`;
}

/* ------------------------------------------------------------ 选择器工具 */

export function currentTrack(s: Store): Track | undefined {
  return s.score.tracks.find((t) => t.id === s.trackId) ?? s.score.tracks[0];
}

export function scoreFacts(score: Score): { bars: number; beats: number; notes: number; duration: string } {
  const bars = measureTable(score);
  const beats = bars.length > 0 ? bars[bars.length - 1].end : 4;
  const notes = score.tracks.reduce((a, t) => a + t.notes.filter((n) => n.pitch >= 0).length, 0);
  // 时长估算：恒速段用初始速度；有变速表时按末段速度粗估
  const endTempo = score.tempoMap?.length ? score.tempoMap[score.tempoMap.length - 1].bpm : score.tempo;
  const sec = (beats * 60) / endTempo;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return { bars: bars.length, beats, notes, duration: m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒` };
}

/** 导出工程文件（.zmusic） */
export function projectJson(score: Score): string {
  return serializeScore(score);
}

/** 从工程文件恢复；失败抛 MusicError，界面负责显示原因 */
export function projectFromJson(text: string): Score {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new MusicError("不是有效的 JSON 文件");
  }
  return cloneScore(parseScore(raw));
}

export { uid, beatsPerMeasure };
export { nextMeasureStart } from "./core/model.ts";
export type { Clef, Jump, JumpKind, Marker, MarkerKind, RepeatRange, TempoChange, SigChange, VoltaRange, Bar, ChordMark };
