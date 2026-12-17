/**
 * 乐谱 IR —— 全产品唯一真源。
 *
 * 两条硬约定，改动前先读：
 * 1) 时间是「绝对拍」，四分音符 = 1。start 与 dur 都用这个单位，不做小节内相对坐标。
 *    理由：移调、量化、增删小节、AI 拼接都是对整条时间轴做变换，一旦引入"相对小节"，
 *    每个变换都要跨小节搬运。扁平表让这些操作退化成一次 map。
 * 2) 音符表用 pitch = -1 表示休止。休止也要占位（start/dur 有值），
 *    否则排版要反推空隙、导入会丢拍。
 *
 * v2 全量协议（在 v1 的绝对拍骨架上加表达力，不改时间轴模型）：
 *   - 变速 tempoMap / 变拍变调 sigChanges / 曲式 repeats voltas jumps markers，
 *     全部是「锚在绝对拍上的事件表」；播放前由 arrange.expandForPlayback 展开成单一线性时间轴。
 *   - 音符级新表达：voice 声部、tuplet 连音（start/dur 已是压缩后的绝对拍，
 *     tuplet 只是记谱比例）、grace 倚音（不占时长）、slur 圆滑线组、orn 装饰音（播放时展开）。
 *   - 乐器表达力由 track.program（GM 0-127）承担，instrument 仍是 12 合成族之一，
 *     作为 program 的近似音色（合成回退用）。映射表见 core/gm.ts。
 */

export type Mode = "major" | "minor";
export type Clef = "treble" | "bass" | "grand" | "alto";

/** 音色族：混音台与合成器都按这个分，program 只是给 MIDI 导出用的 GM 号 */
export type InstrumentId =
  | "piano"
  | "epiano"
  | "organ"
  | "guitar"
  | "bass"
  | "strings"
  | "brass"
  | "reed"
  | "pipe"
  | "synth"
  | "pad"
  | "drums";

export type Articulation = "staccato" | "accent" | "tenuto" | "fermata";
export type Dynamic = "pp" | "p" | "mp" | "mf" | "f" | "ff";
/** 装饰音：播放时展开成一串音（见 arrange.ornamentEvents），记谱只存记号 */
export type Ornament = "trill" | "mordent" | "turn";

export interface KeySig {
  /** 主音，0=C 1=C#/Db … 11=B */
  tonic: number;
  mode: Mode;
}

export interface Note {
  id: string;
  /** 起始拍（绝对，四分音符=1） */
  start: number;
  /** 时值（拍）。tuplet 音符存的是压缩后的实际时长 */
  dur: number;
  /** MIDI 音高；-1 = 休止 */
  pitch: number;
  /** 力度 1-127 */
  vel: number;
  /** 与下一枚同音高音符相连（画连音线、播放不重触发） */
  tie?: boolean;
  /** 附点个数，只影响记谱，不改 dur */
  dot?: 1 | 2;
  art?: Articulation;
  dyn?: Dynamic;
  lyric?: string;
  /** 声部号 0-3；同轨多声部各自成行（缺省 0） */
  voice?: number;
  /** 连音比例 [实际数, 常规数]，如 [3,2] 三连音；只影响记谱，dur 已压缩 */
  tuplet?: [number, number];
  /** 倚音：播放时占用固定短时值，不推进时间轴 */
  grace?: boolean;
  /** 圆滑线组 id：同 id 且同轨相邻的音画一条弧，播放处理成 legato */
  slur?: string;
  /** 装饰音记号：trill 颤音 / mordent 波音 / turn 回音 */
  orn?: Ornament;
}

/* ------------------------------------------------- v2 曲式与全谱事件表 */

/** 变速点：从 beat 起用 bpm；beat=0 的初始速度就是 Score.tempo，不入表 */
export interface TempoChange {
  beat: number;
  bpm: number;
}

/** 变拍/变调点：锚在某个拍上（必须在整小节边界上才合法，校验时不强求） */
export interface SigChange {
  beat: number;
  time?: [number, number];
  key?: KeySig;
}

/** 和弦记号（纯标记，不发声）：如 "Am7"、"F#dim" */
export interface ChordMark {
  beat: number;
  name: string;
}

/** 反复段：startBar..endBar（0 基，闭区间）奏 count 遍 */
export interface RepeatRange {
  startBar: number;
  endBar: number;
  count: number;
}

/** 跳房子：该小节段只在第 numbers 遍演奏（1 基），如 1 房 / 2 房 */
export interface VoltaRange {
  startBar: number;
  endBar: Bar;
  numbers: number[];
}

/** 小节序号（0 基）——给上面两个字段一个可读的类型名 */
export type Bar = number;

export type JumpKind = "dc" | "dcCoda" | "ds" | "dsCoda" | "fine";

/**
 * 曲式跳转：在第 bar 小节【结束后】生效。
 *   dc      = D.C.（从头反复）
 *   dcCoda  = D.C. al Coda（从头反复，到 To Coda 记号跳到 Coda）
 *   ds      = D.S.（跳到 Segno 处反复）
 *   dsCoda  = D.S. al Coda
 *   fine    = Fine（D.C./D.S. 途经此处且已跳过时结束）
 */
export interface Jump {
  bar: Bar;
  kind: JumpKind;
}

export type MarkerKind = "segno" | "coda" | "toCoda";

/** 曲式位置记号：segno § / coda 𝄌 / toCoda 𝄌（To Coda 跳入点） */
export interface Marker {
  bar: Bar;
  kind: MarkerKind;
}

export interface Track {
  id: string;
  name: string;
  instrument: InstrumentId;
  /** GM program 0-127，仅导出 MIDI 时使用 */
  program: number;
  /** 0-1 */
  volume: number;
  /** -1 左 .. 1 右 */
  pan: number;
  mute: boolean;
  solo: boolean;
  clef: Clef;
  color: string;
  notes: Note[];
}

export interface ScoreMeta {
  /** 来源标记：ai / local / manual / import */
  origin?: "ai" | "local" | "manual" | "import";
  /** AI 生成时用的模型名，便于复现 */
  model?: string;
  /** 生成时说的一句话，留在工程里作为"来路" */
  brief?: string;
  created?: string;
  updated?: string;
}

export interface Score {
  /** 工程格式版本，不是应用版本 */
  v: 2;
  title: string;
  subtitle?: string;
  composer?: string;
  key: KeySig;
  /** [分子, 分母]，如 [4, 4]；是「第 1 小节」的拍号，后续变化写在 sigChanges */
  time: [number, number];
  /** 每分钟四分音符数；是「第 1 拍」的速度，后续变化写在 tempoMap */
  tempo: number;
  tracks: Track[];
  /** 变速表（beat>0，升序；beat=0 用 tempo） */
  tempoMap?: TempoChange[];
  /** 变拍/变调表（beat 升序；beat=0 用 key/time） */
  sigChanges?: SigChange[];
  /** 和弦记号 */
  chords?: ChordMark[];
  /** 反复段 */
  repeats?: RepeatRange[];
  /** 跳房子 */
  voltas?: VoltaRange[];
  /** D.C. / D.S. / Fine */
  jumps?: Jump[];
  /** Segno / Coda / To Coda 记号 */
  markers?: Marker[];
  meta?: ScoreMeta;
}

/** 解析/校验失败一律抛这个，界面只展示 message，不打栈 */
export class MusicError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MusicError";
  }
}

const TRACK_COLORS = [
  "#FF6B6B",
  "#34E8D2",
  "#FFC94D",
  "#7B9BFF",
  "#B388FF",
  "#5AD67D",
  "#FF8FD0",
  "#63C7FF",
];

let seq = 0;
/** 只在单进程内唯一即可：工程文件里 id 的作用是选中与 diff，不承担跨设备标识 */
export function uid(prefix: string): string {
  seq += 1;
  return `${prefix}${seq.toString(36)}`;
}

/** 供 verify/测试复盘 id 生成（跨用例只比结构，不比 id） */
export function resetUid(): void {
  seq = 0;
}

export const DEFAULT_SAMPLE_RATE = 48000;

export function beatsPerMeasure(score: Pick<Score, "time">): number {
  const [num, den] = score.time;
  if (num <= 0 || den <= 0) return 4;
  return (num * 4) / den;
}

/** 一小节在时间轴上的一段：起止拍 + 当时的拍号与调号 */
export interface MeasureSpan {
  index: number;
  start: number;
  end: number;
  time: [number, number];
  key: KeySig;
}

/**
 * 逐小节展开 sigChanges，给出每小节的起止与当时的拍号/调号。
 *
 * 这是变拍/变调的唯一事实源：排版（ABC/简谱/MusicXML）、卷帘网格、
 * 节拍器、曲式展开全都按它走。表至少有一小节；音符超过最后边界时
 * 按最后一小节的拍号往下补，保证「谱面永远能盖住所有音」。
 */
export function measureTable(score: Score): MeasureSpan[] {
  const changes = [...(score.sigChanges ?? [])]
    .filter((c) => Number.isFinite(c.beat) && c.beat > 1e-9)
    .sort((a, b) => a.beat - b.beat);
  const end = scoreEnd(score);
  const spanLen = (t: [number, number]): number => {
    const [n, d] = t;
    return n > 0 && d > 0 ? (n * 4) / d : 4;
  };
  const out: MeasureSpan[] = [];
  let start = 0;
  let time: [number, number] = [score.time[0], score.time[1]];
  let key: KeySig = { tonic: score.key.tonic, mode: score.key.mode };
  let ci = 0;
  while (out.length < 10000) {
    // 落在本小节边界上的变化在此生效；落在小节中间的变化自动顺延到下一边界
    while (ci < changes.length && changes[ci].beat <= start + 1e-9) {
      if (changes[ci].time) time = [changes[ci].time![0], changes[ci].time![1]];
      if (changes[ci].key) key = { ...changes[ci].key! };
      ci++;
    }
    const len = spanLen(time);
    const fin = start + len;
    out.push({ index: out.length, start, end: fin, time: [time[0], time[1]], key: { ...key } });
    start = fin;
    if (fin >= end - 1e-9 && ci >= changes.length) break;
  }
  return out;
}

/** 每小节起始拍（barStarts[0] = 0），排版切小节线用 */
export function barStarts(score: Score): number[] {
  return measureTable(score).map((m) => m.start);
}

export function timeAtBar(score: Score, bar: number): [number, number] {
  const t = measureTable(score);
  const m = t[Math.max(0, Math.min(t.length - 1, bar))];
  return m ? m.time : [score.time[0], score.time[1]];
}

export function keyAtBar(score: Score, bar: number): KeySig {
  const t = measureTable(score);
  const m = t[Math.max(0, Math.min(t.length - 1, bar))];
  return m ? m.key : score.key;
}

/** 一小节多少拍（给排版与卷帘共用） */
export function measureCount(score: Score): number {
  return measureTable(score).length;
}

/** 最后一个音符的结束拍；空谱返回 0 */
export function scoreEnd(score: Score): number {
  let end = 0;
  for (const t of score.tracks) {
    for (const n of t.notes) {
      const e = n.start + Math.max(n.dur, 0);
      if (e > end) end = e;
    }
  }
  return end;
}

/** 拍到小节序号（0 基） */
export function measureOfBeat(score: Score, beat: number): number {
  const bars = measureTable(score);
  for (let i = bars.length - 1; i >= 0; i--) {
    if (beat >= bars[i].start - 1e-9) return i;
  }
  return 0;
}

/** 拍 → "小节.拍" 人类可读位置（1 基，方便对着谱面说位置） */
export function beatToBarBeat(score: Score, beat: number): { bar: number; beat: number } {
  const bars = measureTable(score);
  const bar = measureOfBeat(score, beat) + 1;
  const within = beat - bars[bar - 1].start;
  return { bar, beat: Math.round(within * 1000) / 1000 + 1 };
}

/** 某拍之后最近的整小节边界（写谱时跳到下一小节用） */
export function nextMeasureStart(score: Score, beat: number): number {
  const bars = measureTable(score);
  for (const m of bars) {
    if (m.start > beat + 1e-9) return m.start;
    if (m.end > beat + 1e-9) return m.end;
  }
  const last = bars[bars.length - 1];
  return last ? last.end + (last.end - last.start) : beat + 4;
}

export function newNote(p: Partial<Note> & { start: number; dur: number; pitch: number }): Note {
  return {
    id: p.id ?? uid("n"),
    start: p.start,
    dur: p.dur,
    pitch: p.pitch,
    vel: p.vel ?? 88,
    ...(p.tie === undefined ? {} : { tie: p.tie }),
    ...(p.dot === undefined ? {} : { dot: p.dot }),
    ...(p.art === undefined ? {} : { art: p.art }),
    ...(p.dyn === undefined ? {} : { dyn: p.dyn }),
    ...(p.lyric === undefined ? {} : { lyric: p.lyric }),
    ...(p.voice === undefined || p.voice === 0 ? {} : { voice: p.voice }),
    ...(p.tuplet === undefined ? {} : { tuplet: p.tuplet }),
    ...(p.grace === undefined ? {} : { grace: p.grace }),
    ...(p.slur === undefined ? {} : { slur: p.slur }),
    ...(p.orn === undefined ? {} : { orn: p.orn }),
  };
}

export function newTrack(p: Partial<Track> = {}): Track {
  return {
    id: p.id ?? uid("t"),
    name: p.name ?? "新轨道",
    instrument: p.instrument ?? "piano",
    program: p.program ?? 0,
    volume: p.volume ?? 0.8,
    pan: p.pan ?? 0,
    mute: p.mute ?? false,
    solo: p.solo ?? false,
    clef: p.clef ?? "treble",
    color: p.color ?? TRACK_COLORS[0],
    notes: p.notes ?? [],
  };
}

export function trackColor(i: number): string {
  return TRACK_COLORS[i % TRACK_COLORS.length];
}

export function emptyScore(title = "未命名工程"): Score {
  return {
    v: 2,
    title,
    composer: "",
    key: { tonic: 0, mode: "major" },
    time: [4, 4],
    tempo: 88,
    tracks: [newTrack({ name: "钢琴", instrument: "piano", clef: "grand", color: TRACK_COLORS[0] })],
  };
}

export function cloneScore(s: Score): Score {
  return {
    ...s,
    key: { ...s.key },
    time: [s.time[0], s.time[1]],
    tracks: s.tracks.map((t) => ({ ...t, notes: t.notes.map((n) => ({ ...n })) })),
    ...(s.tempoMap ? { tempoMap: s.tempoMap.map((c) => ({ ...c })) } : {}),
    ...(s.sigChanges
      ? {
          sigChanges: s.sigChanges.map((c) => ({
            beat: c.beat,
            ...(c.time ? { time: [c.time[0], c.time[1]] as [number, number] } : {}),
            ...(c.key ? { key: { ...c.key } } : {}),
          })),
        }
      : {}),
    ...(s.chords ? { chords: s.chords.map((c) => ({ ...c })) } : {}),
    ...(s.repeats ? { repeats: s.repeats.map((c) => ({ ...c })) } : {}),
    ...(s.voltas ? { voltas: s.voltas.map((c) => ({ ...c, numbers: [...c.numbers] })) } : {}),
    ...(s.jumps ? { jumps: s.jumps.map((c) => ({ ...c })) } : {}),
    ...(s.markers ? { markers: s.markers.map((c) => ({ ...c })) } : {}),
    ...(s.meta ? { meta: { ...s.meta } } : {}),
  };
}

/** 同轨按时间排序；同起始按音高升序（和弦内稳定） */
export function sortNotes(notes: Note[]): Note[] {
  return [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}

export function sortScore(s: Score): Score {
  return { ...s, tracks: s.tracks.map((t) => ({ ...t, notes: sortNotes(t.notes) })) };
}

/** 把一条轨按小节切开，长度固定为 measureCount，空小节给空数组 */
export function splitByMeasure(score: Score, track: Track): Note[][] {
  const bars = measureTable(score);
  const out: Note[][] = Array.from({ length: bars.length }, () => []);
  for (const note of track.notes) {
    const idx = measureOfBeat(score, note.start);
    out[Math.min(out.length - 1, Math.max(0, idx))].push(note);
  }
  return out;
}

/* ------------------------------------------------------------------ 音高 */

const SHARP_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

export function pitchName(midi: number, flats = false): string {
  if (midi < 0) return "休止";
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${(flats ? FLAT_NAMES : SHARP_NAMES)[pc]}${oct}`;
}

export function pitchClass(midi: number): number {
  return ((midi % 12) + 12) % 12;
}

const NAME_TO_PC: Record<string, number> = {
  C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
};

/** "C4" / "F#3" / "Bb5" → MIDI；无法解析返回 null（调用方决定报错还是跳过） */
export function midiOf(name: string): number | null {
  const m = /^([A-Ga-g])([#b]{0,2})(-?\d)$/.exec(name.trim());
  if (!m) return null;
  const base = NAME_TO_PC[m[1].toUpperCase()];
  if (base === undefined) return null;
  let acc = 0;
  for (const ch of m[2]) acc += ch === "#" ? 1 : -1;
  const oct = Number(m[3]);
  const midi = (oct + 1) * 12 + base + acc;
  if (midi < 0 || midi > 127) return null;
  return midi;
}

/* ------------------------------------------------------------- 结构校验 */

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * 从任意 JSON 还原成 Score。工程文件、AI 返回、导入结果都必须过这里。
 * 报错要能指到具体位置：只说"格式错误"等于让用户自己猜。
 * v1 工程直接升级成 v2（新字段全部空缺），不要求用户迁移。
 */
export function parseScore(raw: unknown): Score {
  if (!raw || typeof raw !== "object") throw new MusicError("工程内容不是一个对象");
  const o = raw as Record<string, unknown>;
  if (o.v !== 1 && o.v !== 2) throw new MusicError(`工程格式版本不支持：${String(o.v)}（本版只认 v:1 / v:2）`);
  const time = Array.isArray(o.time) ? o.time : null;
  if (!time || time.length !== 2 || !isNum(time[0]) || !isNum(time[1]) || time[0] <= 0 || time[1] <= 0) {
    throw new MusicError("拍号 time 必须形如 [4, 4]");
  }
  const keyRaw = (o.key ?? {}) as Record<string, unknown>;
  const tonic = isNum(keyRaw.tonic) ? keyRaw.tonic : 0;
  if (tonic < 0 || tonic > 11) throw new MusicError(`调号主音 tonic 越界：${tonic}`);
  const mode = keyRaw.mode === "minor" ? "minor" : "major";
  const tempo = isNum(o.tempo) ? o.tempo : 88;
  if (tempo < 20 || tempo > 300) throw new MusicError(`速度 tempo 越界：${tempo}（允许 20-300）`);
  const tracksRaw = o.tracks;
  if (!Array.isArray(tracksRaw) || tracksRaw.length === 0) throw new MusicError("工程至少需要一条轨道");
  const tracks: Track[] = tracksRaw.map((tr, ti) => {
    if (!tr || typeof tr !== "object") throw new MusicError(`第 ${ti + 1} 条轨道格式不对`);
    const t = tr as Record<string, unknown>;
    const notesRaw = Array.isArray(t.notes) ? t.notes : [];
    const notes: Note[] = notesRaw.map((nr, ni) => {
      if (!nr || typeof nr !== "object") throw new MusicError(`第 ${ti + 1} 轨第 ${ni + 1} 个音符格式不对`);
      const n = nr as Record<string, unknown>;
      const start = isNum(n.start) ? n.start : NaN;
      const dur = isNum(n.dur) ? n.dur : NaN;
      const pitch = isNum(n.pitch) ? n.pitch : NaN;
      if (!Number.isFinite(start) || start < 0) throw new MusicError(`第 ${ti + 1} 轨第 ${ni + 1} 个音符 start 非法`);
      if (!Number.isFinite(dur) || dur <= 0) throw new MusicError(`第 ${ti + 1} 轨第 ${ni + 1} 个音符 dur 非法`);
      if (!Number.isFinite(pitch) || pitch < -1 || pitch > 127) {
        throw new MusicError(`第 ${ti + 1} 轨第 ${ni + 1} 个音符 pitch 非法（-1 或 0-127）`);
      }
      const note: Note = {
        id: typeof n.id === "string" && n.id ? n.id : uid("n"),
        start,
        dur,
        pitch,
        vel: isNum(n.vel) ? Math.min(127, Math.max(1, Math.round(n.vel))) : 88,
      };
      if (n.tie === true) note.tie = true;
      if (n.dot === 1 || n.dot === 2) note.dot = n.dot;
      if (typeof n.art === "string") note.art = n.art as Articulation;
      if (typeof n.dyn === "string") note.dyn = n.dyn as Dynamic;
      if (typeof n.lyric === "string" && n.lyric) note.lyric = n.lyric;
      // ---- v2 音符级字段
      if (isNum(n.voice) && n.voice >= 1 && n.voice <= 4) note.voice = Math.round(n.voice);
      if (
        Array.isArray(n.tuplet) &&
        n.tuplet.length === 2 &&
        isNum(n.tuplet[0]) &&
        isNum(n.tuplet[1]) &&
        n.tuplet[0] >= 2 &&
        n.tuplet[0] <= 9 &&
        n.tuplet[1] >= 1 &&
        n.tuplet[1] <= 9
      ) {
        note.tuplet = [Math.round(n.tuplet[0]), Math.round(n.tuplet[1])];
      }
      if (n.grace === true) note.grace = true;
      if (typeof n.slur === "string" && n.slur) note.slur = n.slur;
      if (n.orn === "trill" || n.orn === "mordent" || n.orn === "turn") note.orn = n.orn;
      return note;
    });
    return newTrack({
      id: typeof t.id === "string" && t.id ? t.id : uid("t"),
      name: typeof t.name === "string" ? t.name : `轨道 ${ti + 1}`,
      instrument: (typeof t.instrument === "string" ? t.instrument : "piano") as InstrumentId,
      program: isNum(t.program) ? Math.min(127, Math.max(0, Math.round(t.program))) : 0,
      volume: isNum(t.volume) ? Math.min(1, Math.max(0, t.volume)) : 0.8,
      pan: isNum(t.pan) ? Math.min(1, Math.max(-1, t.pan)) : 0,
      mute: t.mute === true,
      solo: t.solo === true,
      clef: (typeof t.clef === "string" ? t.clef : "treble") as Clef,
      color: typeof t.color === "string" ? t.color : trackColor(ti),
      notes,
    });
  });

  const tempoMap = parseTempoMap(o.tempoMap, tempo);
  const sigChanges = parseSigChanges(o.sigChanges);
  const chords = parseChordMarks(o.chords);
  const repeats = parseRepeats(o.repeats);
  const voltas = parseVoltas(o.voltas);
  const jumps = parseJumps(o.jumps);
  const markers = parseMarkers(o.markers);
  const metaRaw = (o.meta ?? {}) as Record<string, unknown>;
  return {
    v: 2,
    title: typeof o.title === "string" && o.title.trim() ? o.title : "未命名工程",
    ...(typeof o.subtitle === "string" ? { subtitle: o.subtitle } : {}),
    ...(typeof o.composer === "string" ? { composer: o.composer } : {}),
    key: { tonic, mode },
    time: [Math.round(time[0]), Math.round(time[1])],
    tempo: Math.round(tempo),
    tracks,
    ...(tempoMap.length > 0 ? { tempoMap } : {}),
    ...(sigChanges.length > 0 ? { sigChanges } : {}),
    ...(chords.length > 0 ? { chords } : {}),
    ...(repeats.length > 0 ? { repeats } : {}),
    ...(voltas.length > 0 ? { voltas } : {}),
    ...(jumps.length > 0 ? { jumps } : {}),
    ...(markers.length > 0 ? { markers } : {}),
    ...(o.meta && typeof o.meta === "object"
      ? {
          meta: {
            ...(typeof metaRaw.origin === "string" ? { origin: metaRaw.origin as ScoreMeta["origin"] } : {}),
            ...(typeof metaRaw.model === "string" ? { model: metaRaw.model } : {}),
            ...(typeof metaRaw.brief === "string" ? { brief: metaRaw.brief } : {}),
            ...(typeof metaRaw.created === "string" ? { created: metaRaw.created } : {}),
            ...(typeof metaRaw.updated === "string" ? { updated: metaRaw.updated } : {}),
          },
        }
      : {}),
  };
}

/* -- v2 事件表的宽松解析：坏条目丢弃并尽量保留其余（这些是辅助数据，不该让整份工程打不开） -- */

function parseTempoMap(raw: unknown, initial: number): TempoChange[] {
  if (!Array.isArray(raw)) return [];
  const out: { beat: number; bpm: number }[] = [];
  for (const item of raw) {
    const c = item as Record<string, unknown>;
    if (isNum(c?.beat) && isNum(c?.bpm) && c.beat > 1e-9 && c.bpm >= 20 && c.bpm <= 300) {
      out.push({ beat: Math.round(c.beat * 1000) / 1000, bpm: Math.round(c.bpm) });
    }
  }
  const dedup = new Map<number, number>();
  for (const c of out) dedup.set(c.beat, c.bpm);
  return [...dedup.entries()]
    .filter(([beat, bpm]) => bpm !== initial || beat > 1e-9)
    .map(([beat, bpm]) => ({ beat, bpm }))
    .sort((a, b) => a.beat - b.beat);
}

function parseSigChanges(raw: unknown): SigChange[] {
  if (!Array.isArray(raw)) return [];
  const out: SigChange[] = [];
  for (const item of raw) {
    const c = item as Record<string, unknown>;
    if (!isNum(c?.beat) || c.beat <= 0) continue;
    const entry: SigChange = { beat: Math.round(c.beat * 1000) / 1000 };
    const t = c.time;
    if (Array.isArray(t) && t.length === 2 && isNum(t[0]) && isNum(t[1]) && t[0] > 0 && t[1] > 0) {
      entry.time = [Math.round(t[0]), Math.round(t[1])];
    }
    const k = c.key as Record<string, unknown> | undefined;
    if (k && isNum(k.tonic) && k.tonic >= 0 && k.tonic <= 11) {
      entry.key = { tonic: Math.round(k.tonic), mode: k.mode === "minor" ? "minor" : "major" };
    }
    if (entry.time || entry.key) out.push(entry);
  }
  return out.sort((a, b) => a.beat - b.beat);
}

function parseChordMarks(raw: unknown): ChordMark[] {
  if (!Array.isArray(raw)) return [];
  const out: ChordMark[] = [];
  for (const item of raw) {
    const c = item as Record<string, unknown>;
    if (isNum(c?.beat) && c.beat >= 0 && typeof c?.name === "string" && c.name.trim()) {
      out.push({ beat: Math.round(c.beat * 1000) / 1000, name: c.name.trim().slice(0, 16) });
    }
  }
  return out.sort((a, b) => a.beat - b.beat);
}

function parseRepeats(raw: unknown): RepeatRange[] {
  if (!Array.isArray(raw)) return [];
  const out: RepeatRange[] = [];
  for (const item of raw) {
    const r = item as Record<string, unknown>;
    if (
      isNum(r?.startBar) &&
      isNum(r?.endBar) &&
      isNum(r?.count) &&
      r.startBar >= 0 &&
      r.endBar >= r.startBar &&
      r.count >= 2 &&
      r.count <= 8
    ) {
      out.push({ startBar: Math.round(r.startBar), endBar: Math.round(r.endBar), count: Math.round(r.count) });
    }
  }
  return out;
}

function parseVoltas(raw: unknown): VoltaRange[] {
  if (!Array.isArray(raw)) return [];
  const out: VoltaRange[] = [];
  for (const item of raw) {
    const r = item as Record<string, unknown>;
    if (
      isNum(r?.startBar) &&
      isNum(r?.endBar) &&
      r.startBar >= 0 &&
      r.endBar >= r.startBar &&
      Array.isArray(r?.numbers)
    ) {
      const nums = [...new Set(r.numbers.filter((n): n is number => isNum(n) && n >= 1 && n <= 8).map((n) => Math.round(n)))];
      if (nums.length > 0) out.push({ startBar: Math.round(r.startBar), endBar: Math.round(r.endBar), numbers: nums.sort() });
    }
  }
  return out;
}

const JUMP_KINDS: JumpKind[] = ["dc", "dcCoda", "ds", "dsCoda", "fine"];

function parseJumps(raw: unknown): Jump[] {
  if (!Array.isArray(raw)) return [];
  const out: Jump[] = [];
  for (const item of raw) {
    const j = item as Record<string, unknown>;
    if (isNum(j?.bar) && j.bar >= 0 && typeof j?.kind === "string" && JUMP_KINDS.includes(j.kind as JumpKind)) {
      out.push({ bar: Math.round(j.bar), kind: j.kind as JumpKind });
    }
  }
  return out;
}

const MARKER_KINDS: MarkerKind[] = ["segno", "coda", "toCoda"];

function parseMarkers(raw: unknown): Marker[] {
  if (!Array.isArray(raw)) return [];
  const out: Marker[] = [];
  for (const item of raw) {
    const m = item as Record<string, unknown>;
    if (isNum(m?.bar) && m.bar >= 0 && typeof m?.kind === "string" && MARKER_KINDS.includes(m.kind as MarkerKind)) {
      out.push({ bar: Math.round(m.bar), kind: m.kind as MarkerKind });
    }
  }
  return out;
}

/** 序列化成工程文件（稳定字段顺序，便于 git diff 与肉眼比对） */
export function serializeScore(s: Score): string {
  return JSON.stringify(
    {
      v: 2,
      title: s.title,
      ...(s.subtitle ? { subtitle: s.subtitle } : {}),
      ...(s.composer ? { composer: s.composer } : {}),
      key: { tonic: s.key.tonic, mode: s.key.mode },
      time: [s.time[0], s.time[1]],
      tempo: s.tempo,
      ...(s.tempoMap && s.tempoMap.length > 0
        ? { tempoMap: s.tempoMap.map((c) => ({ beat: round3(c.beat), bpm: c.bpm })) }
        : {}),
      ...(s.sigChanges && s.sigChanges.length > 0
        ? {
            sigChanges: s.sigChanges.map((c) => ({
              beat: round3(c.beat),
              ...(c.time ? { time: [c.time[0], c.time[1]] } : {}),
              ...(c.key ? { key: { tonic: c.key.tonic, mode: c.key.mode } } : {}),
            })),
          }
        : {}),
      ...(s.chords && s.chords.length > 0 ? { chords: s.chords.map((c) => ({ beat: round3(c.beat), name: c.name })) } : {}),
      ...(s.repeats && s.repeats.length > 0 ? { repeats: s.repeats.map((r) => ({ ...r })) } : {}),
      ...(s.voltas && s.voltas.length > 0 ? { voltas: s.voltas.map((r) => ({ ...r })) } : {}),
      ...(s.jumps && s.jumps.length > 0 ? { jumps: s.jumps.map((r) => ({ ...r })) } : {}),
      ...(s.markers && s.markers.length > 0 ? { markers: s.markers.map((r) => ({ ...r })) } : {}),
      tracks: s.tracks.map((t) => ({
        id: t.id,
        name: t.name,
        instrument: t.instrument,
        program: t.program,
        volume: t.volume,
        pan: t.pan,
        mute: t.mute,
        solo: t.solo,
        clef: t.clef,
        color: t.color,
        notes: sortNotes(t.notes).map((n) => ({
          id: n.id,
          start: round3(n.start),
          dur: round3(n.dur),
          pitch: n.pitch,
          vel: n.vel,
          ...(n.tie ? { tie: true } : {}),
          ...(n.dot ? { dot: n.dot } : {}),
          ...(n.art ? { art: n.art } : {}),
          ...(n.dyn ? { dyn: n.dyn } : {}),
          ...(n.lyric ? { lyric: n.lyric } : {}),
          ...(n.voice ? { voice: n.voice } : {}),
          ...(n.tuplet ? { tuplet: n.tuplet } : {}),
          ...(n.grace ? { grace: true } : {}),
          ...(n.slur ? { slur: n.slur } : {}),
          ...(n.orn ? { orn: n.orn } : {}),
        })),
      })),
      ...(s.meta ? { meta: s.meta } : {}),
    },
    null,
    2,
  );
}

export function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** 该轨是否真的会发声（考虑 solo 语义：有 solo 时只有 solo 轨响） */
export function audibleTracks(score: Score): Track[] {
  const solos = score.tracks.filter((t) => t.solo);
  const pool = solos.length > 0 ? solos : score.tracks;
  return pool.filter((t) => !t.mute);
}

/** 轨内可用音域，给卷帘定纵轴范围 */
export function pitchRange(score: Score): { lo: number; hi: number } {
  let lo = 127;
  let hi = 0;
  for (const t of score.tracks) {
    for (const n of t.notes) {
      if (n.pitch < 0) continue;
      if (n.pitch < lo) lo = n.pitch;
      if (n.pitch > hi) hi = n.pitch;
    }
  }
  if (lo > hi) return { lo: 48, hi: 84 };
  return { lo: Math.max(0, lo - 2), hi: Math.min(127, hi + 2) };
}
