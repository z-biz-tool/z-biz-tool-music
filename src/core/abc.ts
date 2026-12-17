/**
 * ABC 记谱法的「严格子集」读写。
 *
 * 为什么用 ABC 而不是 MusicXML 当 AI 的中间语言：
 *   - 一首 32 小节的小品，ABC 约 400 token，MusicXML 要 6000+；
 *   - LLM 对 ABC 的语法准确率明显高于对嵌套 XML 的准确率；
 *   - 人能读，出错时能直接指着说"第 3 小节那个记号不对"。
 *
 * 所以解析器只认一个明确定义的子集，**不认识的记号报错或告警并指出小节**。
 * 静默忽略是最坏的选择：AI 的错会变成用户看到的错，而且没人知道是哪一步丢的。
 *
 * v1 子集：
 *   头: X T C M L Q K V   （`%%score` 等其余头行忽略）
 *   音: `_ ^ =` 升降 + A-Ga-g + `, '` 八度 + 时值数字/斜杠
 *   和弦: `[CEG]` + 共享时值；休止 `z` / `x`；连音线 `-`；断奏 `.`
 *   小节线: `|` `||` `|]` `[|`
 * v2 新增（全量协议的 ABC 通道）：
 *   行内字段: `[M:6/8]` `[K:G]` `[Q:1/4=90]`（变拍/转调/变速）
 *   反复: `|:` `:|` `::`；跳房子: `[1` `[2`
 *   连音: `(3` `(5:4`（时值写常规长度，实际时长按比例压缩）
 *   倚音: `{c}`（不占时长）；装饰音: `!trill!` `!mordent!` `!turn!`
 *   和弦记号: `"Am7"`；曲式文字: `"D.C."` `"D.S. al Coda"` `"Fine"` `"Segno"` `"Coda"` `"To Coda"`
 * 不支持（会报错而不是忽略）：破碎节奏 `>` `<`、多声部连接 `&`。
 */

import {
  MusicError,
  measureTable,
  newNote,
  newTrack,
  sortNotes,
  trackColor,
  type KeySig,
  type MeasureSpan,
  type Note,
  type Score,
  type Track,
} from "./model.ts";
import { abcKeyName, accidentalCount, keyAlterOf, spellPitch } from "./theory.ts";

const LETTERS = "CDEFGAB";
const NATURAL_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SHARP_ORDER = ["F", "C", "G", "D", "A", "E", "B"];
const FLAT_ORDER = ["B", "E", "A", "D", "G", "C", "F"];

/** ABC 曲式文字 ↔ IR 的映射（两边共用一张表，改一边必须改另一边） */
const STRUCTURE_WORDS: { re: RegExp; jump?: string; marker?: string }[] = [
  { re: /^D\.?C\.? al Coda$/i, jump: "dcCoda" },
  { re: /^D\.?S\.? al Coda$/i, jump: "dsCoda" },
  { re: /^D\.?C\.?$/i, jump: "dc" },
  { re: /^D\.?S\.?$/i, jump: "ds" },
  { re: /^Fine$/i, jump: "fine" },
  { re: /^Segno$/i, marker: "segno" },
  { re: /^To Coda$/i, marker: "toCoda" },
  { re: /^Coda$/i, marker: "coda" },
];

function structureWord(text: string): { jump?: "dc" | "dcCoda" | "ds" | "dsCoda" | "fine"; marker?: "segno" | "coda" | "toCoda" } | null {
  const hit = STRUCTURE_WORDS.find((w) => w.re.test(text.trim()));
  if (!hit) return null;
  return { jump: hit.jump as never, marker: hit.marker as never };
}

/* ================================================================ 写 ABC */

/** 音高 → ABC 记号（拼法统一由 theory.spellPitch 决定，避免两个模块各拼一套） */
export function abcPitchOf(pitch: number, keyTonic: number, mode: "major" | "minor"): string {
  if (pitch < 0) return "z";
  return accidentalPrefix(pitch, keyTonic, mode, undefined) + pitchBody(pitch, keyTonic, mode);
}

function pitchBody(pitch: number, keyTonic: number, mode: "major" | "minor"): string {
  const sp = spellPitch(pitch, { tonic: keyTonic, mode });
  return sp.octave >= 5
    ? sp.step.toLowerCase() + "'".repeat(sp.octave - 5)
    : sp.step.toUpperCase() + ",".repeat(Math.max(0, 4 - sp.octave));
}

/**
 * 升降号前缀。
 *
 * 这里必须记住「本小节这个字母已经出现过什么升降」，因为 ABC（和所有五线谱）
 * 的临时升降号在同小节内是会沿用的：如果第 1 拍写了 ^D，第 3 拍的 D 还原音
 * 就不能只写 "D"，必须写 "=D" 把它取消掉，否则回读会被理解成 D#。
 * 这个 bug 不会报错，只会静默改掉音高——所以由 roundTripCheck + verify 看住。
 */
function accidentalPrefix(
  pitch: number,
  keyTonic: number,
  mode: "major" | "minor",
  state: Map<string, number> | undefined,
): string {
  const sp = spellPitch(pitch, { tonic: keyTonic, mode });
  const implied = keyAlterOf(sp.step, { tonic: keyTonic, mode });
  const current = state?.has(sp.step) ? (state.get(sp.step) as number) : implied;
  state?.set(sp.step, sp.alter);
  if (sp.alter === current) return "";
  if (sp.alter === 0) return "=";
  return sp.alter > 0 ? "^".repeat(sp.alter) : "_".repeat(-sp.alter);
}

/** 时值（拍） → ABC 时值后缀；以 1/4 拍（16 分音符）为最小单位 */
export function abcLengthOf(dur: number): string {
  const n = Math.max(1, Math.round(dur * 4));
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(n, 4);
  const p = n / g;
  const den = 4 / g;
  if (den === 1) return p === 1 ? "" : String(p);
  return p === 1 ? `/${den}` : `${p}/${den}`;
}

/** 同一起点的音并成和弦组；时值不同的拆成不同组（谱面上一根符干只挂同时值的音） */
export function chordGroups(notes: Note[]): Note[][] {
  const sorted = sortNotes(notes);
  const groups: Note[][] = [];
  let i = 0;
  while (i < sorted.length) {
    const head = sorted[i];
    const same: Note[] = [head];
    let j = i + 1;
    while (j < sorted.length && Math.abs(sorted[j].start - head.start) < 1e-6) {
      same.push(sorted[j]);
      j++;
    }
    const byDur = new Map<string, Note[]>();
    for (const n of same) {
      const k = n.dur.toFixed(4);
      const arr = byDur.get(k);
      if (arr) arr.push(n);
      else byDur.set(k, [n]);
    }
    for (const arr of byDur.values()) groups.push(arr);
    i = j;
  }
  return groups.sort((a, b) => a[0].start - b[0].start);
}

export interface Segment {
  start: number;
  dur: number;
  notes: Note[];
}

/**
 * 把音符切成不跨小节线的段（跨了就切两段并标连音线）。
 * 排版必须这么做：五线谱不能画一根跨小节的符干，简谱也不能。
 * barEdges 是每小节起始拍（首项必须为 0）；倚音要在调用前剔除（不占时值）。
 */
export function splitAtBarlines(notes: Note[], barEdges: number[]): Segment[] {
  const out: Segment[] = [];
  for (const group of chordGroups(notes)) {
    const head = group[0];
    let start = head.start;
    let remaining = head.dur;
    let first = true;
    let guard = 0;
    while (remaining > 1e-6 && guard++ < 64) {
      let barIdx = 0;
      for (let i = 0; i < barEdges.length; i++) {
        if (start >= barEdges[i] - 1e-9) barIdx = i;
        else break;
      }
      const barEnd = barIdx + 1 < barEdges.length ? barEdges[barIdx + 1] : barEdges[barIdx] + 4;
      const conn = Math.min(remaining, barEnd - start);
      out.push({
        start,
        dur: conn,
        notes: group.map((n) => ({ ...n, start, dur: conn, ...(first ? {} : { tie: true }) })),
      });
      start += conn;
      remaining -= conn;
      first = false;
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 锚在某个小节里的全谱事件 → 该小节开头的 ABC 文字（行内字段 + 引号记号） */
function eventsAtBar(score: Score, bar: MeasureSpan): string {
  const pieces: string[] = [];
  for (const c of score.sigChanges ?? []) {
    if (Math.abs(c.beat - bar.start) < 1e-6) {
      if (c.time) pieces.push(`[M:${c.time[0]}/${c.time[1]}]`);
      if (c.key) pieces.push(`[K:${abcKeyName(c.key)}]`);
    }
  }
  for (const t of score.tempoMap ?? []) {
    if (Math.abs(t.beat - bar.start) < 1e-6) pieces.push(`[Q:1/4=${t.bpm}]`);
  }
  for (const j of score.jumps ?? []) {
    if (j.bar === bar.index) {
      const word = { dc: "D.C.", dcCoda: "D.C. al Coda", ds: "D.S.", dsCoda: "D.S. al Coda", fine: "Fine" }[j.kind];
      pieces.push(`"${word}"`);
    }
  }
  for (const m of score.markers ?? []) {
    if (m.bar === bar.index) {
      const word = { segno: "Segno", coda: "Coda", toCoda: "To Coda" }[m.kind];
      pieces.push(`"${word}"`);
    }
  }
  for (const c of score.chords ?? []) {
    if (c.beat >= bar.start - 1e-6 && c.beat < bar.end - 1e-6) pieces.push(`"${c.name}"`);
  }
  return pieces.join("");
}

function renderVoice(notes: Note[], score: Score, bars: MeasureSpan[]): string {
  const sounding = notes.filter((n) => !n.grace);
  const graces = notes.filter((n) => n.grace && n.pitch >= 0).sort((a, b) => a.start - b.start);
  const segs = splitAtBarlines(sounding, bars.map((b) => b.start));
  const lines: string[] = [];
  const repeatStarts = new Set((score.repeats ?? []).map((r) => r.startBar));
  const repeatEnds = new Set((score.repeats ?? []).map((r) => r.endBar));
  const voltaStarts = new Map<number, number[]>();
  for (const v of score.voltas ?? []) {
    const prev = voltaStarts.get(v.startBar);
    voltaStarts.set(v.startBar, prev ? [...new Set([...prev, ...v.numbers])] : v.numbers);
  }

  for (let bi = 0; bi < bars.length; bi++) {
    const bar = bars[bi];
    const barAcc = new Map<string, number>();
    const at = (pitch: number) =>
      accidentalPrefix(pitch, bar.key.tonic, bar.key.mode, barAcc) +
      pitchBody(pitch, bar.key.tonic, bar.key.mode);
    const inBar = segs.filter((s) => s.start >= bar.start - 1e-6 && s.start < bar.end - 1e-6);
    let line = eventsAtBar(score, bar);

    const volta = voltaStarts.get(bi);
    if (volta) line += `[${volta.join(",")}`;

    let cursor = bar.start;
    let tupletRatio: [number, number] | null = null;
    let tupletLeft = 0;
    // 本小节的倚音用指针顺序消费：发射点只看「段起点之前到齐的倚音」，
    // 与补空休止无关（游标会被 padding 前移，拿它做过滤会漏发或重发）。
    // 区间左闭右开：压在小节线上的倚音只属于后一小节（它挂在后面的音上）
    const barGraces = graces.filter((g) => g.start >= bar.start - 1e-6 && g.start < bar.end - 1e-6);
    let gi = 0;
    for (const seg of inBar) {
      const due: Note[] = [];
      while (gi < barGraces.length && barGraces[gi].start <= seg.start + 1e-6) {
        due.push(barGraces[gi]);
        gi += 1;
      }
      // 倚音先写（锚在自己的拍位上，回读位置才精确），再补空、再主音
      if (due.length > 0) {
        line += `{${due.map((g) => at(g.pitch)).join("")}}`;
      }
      if (seg.start > cursor + 1e-6) {
        line += `z${abcLengthOf(seg.start - cursor)}`;
        cursor = seg.start;
      }
      // 连音组：同比例连续段打一个 (p:q；比例变了或断了就开新组。
      // 组内段数不足 p（跨小节被切）时写 (p:q:r，r = 本组实际段数，
      // 否则解析会把后面的音/补空休止吞进连音组里。
      const tp = seg.notes[0]?.tuplet;
      if (tp && (!tupletRatio || tupletRatio[0] !== tp[0] || tupletRatio[1] !== tp[1])) {
        tupletRatio = [tp[0], tp[1]];
        let chunk = 0;
        for (const s2 of inBar.slice(inBar.indexOf(seg))) {
          const t2 = s2.notes[0]?.tuplet;
          if (t2 && t2[0] === tp[0] && t2[1] === tp[1]) chunk += 1;
          else break;
        }
        tupletLeft = chunk;
        line += `(${tp[0]}:${tp[1]}${chunk !== tp[0] ? `:${chunk}` : ""}`;
      } else if (!tp && tupletRatio) {
        tupletRatio = null;
        tupletLeft = 0;
      }
      const pitches = seg.notes.filter((n) => n.pitch >= 0);
      const orn = seg.notes.find((n) => n.orn)?.orn;
      if (orn) line += `!${orn}!`;
      // 连音段按常规长度写（读回时 × q/p 还原实际时长）
      const ratio = seg.notes[0]?.tuplet;
      const durStr = abcLengthOf(ratio ? seg.dur * (ratio[0] / ratio[1]) : seg.dur);
      const tieStr = pitches.some((n) => n.tie) ? "-" : "";
      if (pitches.length === 0) {
        line += `z${durStr}`;
      } else if (pitches.length === 1) {
        line += at(pitches[0].pitch) + durStr + tieStr;
      } else {
        const inner = pitches.map((n) => at(n.pitch)).join("");
        line += `[${inner}]${durStr}${tieStr}`;
      }
      if (tupletRatio) {
        tupletLeft -= 1;
        if (tupletLeft <= 0) {
          tupletRatio = null;
          tupletLeft = 0;
        }
      }
      cursor = seg.start + seg.dur;
    }
    // 小节末尾悬空的倚音 + 补空
    const trailing: Note[] = [];
    while (gi < barGraces.length) {
      trailing.push(barGraces[gi]);
      gi += 1;
    }
    if (trailing.length > 0) line += `{${trailing.map((g) => at(g.pitch)).join("")}}`;
    if (cursor < bar.end - 1e-6) line += `z${abcLengthOf(bar.end - cursor)}`;

    // 小节线：反复起点/终点、结尾
    const isLast = bi === bars.length - 1;
    const startsNext = !isLast && repeatStarts.has(bi + 1);
    const endsHere = repeatEnds.has(bi);
    const endsMax = endsHere ? Math.max(...(score.repeats ?? []).filter((r) => r.endBar === bi).map((r) => r.count)) : 2;
    if (endsHere && startsNext) line += endsMax > 2 ? ` :|${endsMax} |:` : " ::";
    else if (endsHere) line += endsMax > 2 ? ` :|${endsMax}` : " :|";
    else if (startsNext) line += " |:";
    else if (isLast) line += " |]";
    else line += " |";
    lines.push(line);
  }
  return lines.join("\n");
}

export interface AbcOptions {
  /** 是否附带和弦记号（v2 起 `"Am"` 一并输出） */
  chordSymbols?: boolean;
}

/** Score → ABC 文本。单轨不写 V:，多轨每轨一段（abcjs 按 %%score 并成大谱表） */
export function toAbc(score: Score, _opts: AbcOptions = {}): string {
  const bars = measureTable(score);
  const [num, den] = bars[0].time;
  const head: string[] = ["X:1", `T:${(score.title || "未命名").replace(/\n/g, " ")}`];
  if (score.composer) head.push(`C:${score.composer.replace(/\n/g, " ")}`);
  head.push(`M:${num}/${den}`, `L:1/${den}`, `Q:1/4=${Math.round(score.tempo)}`);
  // 花括号 = 大谱表连写：多轨竖着并成一个系统，左侧画一条括号（abcjs 的语法）
  if (score.tracks.length > 1) head.push(`%%score {${score.tracks.map((_, i) => i + 1).join(" ")}}`);
  head.push(`K:${abcKeyName(bars[0].key)}`);
  if (score.tracks.length === 1) {
    return `${head.join("\n")}\n${renderVoice(score.tracks[0].notes, score, bars)}\n`;
  }
  const parts: string[] = [];
  score.tracks.forEach((t, i) => {
    parts.push(`V:${i + 1} name="${t.name.replace(/"/g, "'")}" clef=${t.clef === "bass" ? "bass" : "treble"}`);
    parts.push(renderVoice(t.notes, score, bars));
  });
  return `${head.join("\n")}\n${parts.join("\n")}\n`;
}

/* ============================================================== 读 ABC */

interface VoiceBuf {
  id: string;
  name: string;
  clef: "treble" | "bass";
  notes: Note[];
}

interface Head {
  title: string;
  composer: string;
  time: [number, number];
  defaultLen: number;
  tempo: number;
  key: { tonic: number; mode: "major" | "minor" };
}

/** 解析期间收集的全谱事件（v2） */
interface V2Buf {
  tempoMap: { beat: number; bpm: number }[];
  sigChanges: { beat: number; time?: [number, number]; key?: KeySig }[];
  chords: { beat: number; name: string }[];
  repeats: { startBar: number; endBar: number; count: number }[];
  voltas: { startBar: number; endBar: number; numbers: number[] }[];
  jumps: { bar: number; kind: "dc" | "dcCoda" | "ds" | "dsCoda" | "fine" }[];
  markers: { bar: number; kind: "segno" | "coda" | "toCoda" }[];
}

function keySignatureAccidental(letter: string, key: Head["key"]): number {
  const n = accidentalCount(key);
  if (n > 0 && SHARP_ORDER.slice(0, n).includes(letter)) return 1;
  if (n < 0 && FLAT_ORDER.slice(0, -n).includes(letter)) return -1;
  return 0;
}

function parseKeyField(v: string): { tonic: number; mode: "major" | "minor" } {
  const s = v.trim();
  const m = /^([A-Ga-g])([#b]{0,2})\s*(m|min|minor|maj|major|dor|dorian|phr|phrygian|lyd|lydian|mix|mixolydian|aeo|aeolian|loc|locrian|ion|ionian)?/.exec(s);
  if (!m) throw new MusicError(`调号 K:${v} 读不出来（本版支持大调/小调与常见调式）`);
  const base = NATURAL_PC[m[1].toUpperCase()];
  let acc = 0;
  for (const ch of m[2] ?? "") acc += ch === "#" ? 1 : -1;
  const mod = (m[3] ?? "").toLowerCase();
  // 除大/小调外的调式按最近的关系大小调记（记谱近似，音高不受影响）
  const isMinor = /^(m|min|minor|aeo|aeolian|dor|dorian|phr|phrygian|loc|locrian)$/.test(mod);
  return { tonic: (((base + acc) % 12) + 12) % 12, mode: isMinor ? "minor" : "major" };
}

function parseMeter(v: string): [number, number] {
  const s = v.trim();
  if (s === "C") return [4, 4];
  if (s === "C|") return [2, 2];
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(s);
  if (!m) throw new MusicError(`拍号 M:${v} 读不出来`);
  return [Number(m[1]), Number(m[2])];
}

/** 解析时值后缀（"2" / "/2" / "3/2" / "/" / "//"），返回相对默认时值的倍数 */
function lengthMultiplier(mod: string): number {
  if (!mod) return 1;
  if (mod === "/") return 0.5;
  if (mod === "//") return 0.25;
  const m = /^(\d*)\/(\d*)$/.exec(mod);
  if (m) {
    const num = m[1] === "" ? 1 : Number(m[1]);
    const den = m[2] === "" ? 2 : Number(m[2]);
    return den === 0 ? num : num / den;
  }
  const digits = /^(\d+)$/.exec(mod);
  return digits ? Number(digits[1]) : 1;
}

function readLengthMod(s: string, i: number): { mod: string; next: number } {
  let j = i;
  let mod = "";
  while (j < s.length && /\d/.test(s[j])) mod += s[j++];
  if (s[j] === "/") {
    mod += "/";
    j++;
    while (j < s.length && /\d/.test(s[j])) mod += s[j++];
  }
  return { mod, next: j };
}

/** 读一个音（含升降号与八度记号）；读不出返回 null */
function readPitch(
  s: string,
  i: number,
  ctx: { key: Head["key"]; barAcc: Map<string, number> },
): { midi: number; next: number } | null {
  let j = i;
  let acc = 0;
  let explicit = false;
  while (j < s.length && (s[j] === "^" || s[j] === "_" || s[j] === "=")) {
    if (s[j] === "^") acc += 1;
    else if (s[j] === "_") acc -= 1;
    else acc = 0;
    explicit = true;
    j++;
  }
  if (j >= s.length) return null;
  const raw = s[j];
  const letter = raw.toUpperCase();
  if (!LETTERS.includes(letter)) return null;
  const isLower = raw === raw.toLowerCase();
  j++;
  let octave = isLower ? 5 : 4;
  while (j < s.length && (s[j] === "," || s[j] === "'")) {
    octave += s[j] === "," ? -1 : 1;
    j++;
  }
  let semis: number;
  if (explicit) {
    semis = acc;
    // 同小节内临时升降号沿用（ABC 规范）
    ctx.barAcc.set(letter, acc);
  } else if (ctx.barAcc.has(letter)) {
    semis = ctx.barAcc.get(letter) ?? 0;
  } else {
    semis = keySignatureAccidental(letter, ctx.key);
  }
  const midi = (octave + 1) * 12 + NATURAL_PC[letter] + semis;
  if (midi < 0 || midi > 127) return null;
  return { midi, next: j };
}

/**
 * ABC → Score。
 * 报错带小节号；warnings 是"能读但按我们的规矩改了"的地方，界面会显示出来，
 * 不让用户以为一切都照原样。
 */
export function parseAbc(text: string, fallbackTitle = "导入的 ABC"): { score: Score; warnings: string[] } {
  const warnings: string[] = [];
  const head: Head = {
    title: fallbackTitle,
    composer: "",
    time: [4, 4],
    defaultLen: 1,
    tempo: 88,
    key: { tonic: 0, mode: "major" },
  };
  const v2: V2Buf = {
    tempoMap: [],
    sigChanges: [],
    chords: [],
    repeats: [],
    voltas: [],
    jumps: [],
    markers: [],
  };
  const voices = new Map<string, VoiceBuf>();
  let curVoice = "1";
  let sawK = false;

  const ensureVoice = (id: string): VoiceBuf => {
    let v = voices.get(id);
    if (!v) {
      v = { id, name: voices.size === 0 ? "主旋律" : `声部 ${id}`, clef: "treble", notes: [] };
      voices.set(id, v);
    }
    return v;
  };
  ensureVoice(curVoice);

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("%")) continue; // %%score / %%MIDI 等排版指令
    const headMatch = /^([A-Za-z]):\s*(.*)$/.exec(line);
    if (headMatch) {
      const f = headMatch[1];
      const v = headMatch[2];
      if (f === "X") continue;
      if (f === "T") {
        if (head.title === fallbackTitle && v.trim()) head.title = v.trim();
        continue;
      }
      if (f === "C") {
        head.composer = v.trim();
        continue;
      }
      if (f === "M") {
        head.time = parseMeter(v);
        continue;
      }
      if (f === "L") {
        const m = /^(\d+)\s*\/\s*(\d+)$/.exec(v.trim());
        if (!m) throw new MusicError(`默认时值 L:${v} 读不出来`);
        head.defaultLen = (4 * Number(m[1])) / Number(m[2]);
        continue;
      }
      if (f === "Q") {
        const m = /(?:1\/\d+=)?(\d+)/.exec(v);
        if (m) head.tempo = Number(m[1]);
        continue;
      }
      if (f === "K") {
        head.key = parseKeyField(v);
        sawK = true;
        continue;
      }
      if (f === "V") {
        const idm = /^(\S+)/.exec(v);
        const id = idm ? idm[1].split(";")[0] : "1";
        const nameM = /name\s*=\s*"([^"]*)"/.exec(v);
        const clefM = /clef\s*=\s*(\w+)/.exec(v);
        const nv = ensureVoice(id);
        if (nameM) nv.name = nameM[1];
        if (clefM) nv.clef = clefM[1].toLowerCase() === "bass" ? "bass" : "treble";
        curVoice = id;
        continue;
      }
      continue; // w: / W: / R: / Z: / S: 等非乐谱字段
    }
    if (!sawK) {
      warnings.push("ABC 缺少 K: 调号字段，已按 C 大调处理");
      sawK = true;
    }
    parseBodyLine(line, ensureVoice(curVoice), head, v2, warnings);
  }

  const tracks: Track[] = [];
  let ti = 0;
  for (const v of voices.values()) {
    const notes = v.notes.filter((n) => n.dur > 0);
    if (notes.length === 0) continue;
    tracks.push(
      newTrack({
        name: v.name,
        instrument: tracks.length === 0 ? "piano" : "strings",
        clef: v.clef === "bass" ? "bass" : tracks.length === 0 ? "grand" : "treble",
        color: trackColor(ti++),
        notes,
      }),
    );
  }
  if (tracks.length === 0) throw new MusicError("ABC 解析完成但没有产生任何音符");

  return {
    score: {
      v: 2,
      title: head.title || fallbackTitle,
      ...(head.composer ? { composer: head.composer } : {}),
      key: head.key,
      time: head.time,
      tempo: Math.min(300, Math.max(20, Math.round(head.tempo))),
      tracks,
      ...(v2.tempoMap.length > 0 ? { tempoMap: v2.tempoMap } : {}),
      ...(v2.sigChanges.length > 0 ? { sigChanges: v2.sigChanges } : {}),
      ...(v2.chords.length > 0 ? { chords: v2.chords } : {}),
      ...(v2.repeats.length > 0 ? { repeats: v2.repeats } : {}),
      ...(v2.voltas.length > 0 ? { voltas: v2.voltas } : {}),
      ...(v2.jumps.length > 0 ? { jumps: v2.jumps } : {}),
      ...(v2.markers.length > 0 ? { markers: v2.markers } : {}),
      meta: { origin: "import" },
    },
    warnings,
  };
}

interface TupletState {
  left: number;
  ratio: [number, number];
}

/**
 * 从已记录的变拍表推出「某拍所在小节」的位置信息。
 *
 * 导出是每小节一行的，行解析器每行都要重新对齐小节——拍号绝不能从
 * head.time 重算（那是曲头的），必须沿 sigChanges 时间线走出来的表。
 * 否则 [M:3/4] 只在写它的那一行生效，下一行又变回 4/4，整条时间轴错位。
 */
function barPosition(v2: V2Buf, head: Head, cursor: number): { start: number; bar: number; time: [number, number] } {
  const changes = v2.sigChanges.filter((c) => c.time).sort((a, b) => a.beat - b.beat);
  let beat = 0;
  let bar = 0;
  let time = head.time;
  let ci = 0;
  for (let guard = 0; guard < 100000; guard++) {
    while (ci < changes.length && changes[ci].beat <= beat + 1e-9) {
      time = changes[ci].time!;
      ci++;
    }
    const len = (time[0] * 4) / time[1];
    if (cursor < beat + len - 1e-9) return { start: beat, bar, time };
    beat += len;
    bar += 1;
  }
  return { start: beat, bar, time };
}

function parseBodyLine(line: string, voice: VoiceBuf, head: Head, v2: V2Buf, warnings: string[]): void {
  // 倚音不占时值：游标恢复不能把它的 dur 算进去，否则整行往后漂 1/16 拍
  let cursor = voice.notes.reduce((acc, n) => Math.max(acc, n.grace ? n.start : n.start + n.dur), 0);
  const pos = barPosition(v2, head, cursor);
  let barStart = pos.start;
  let bar = pos.bar;
  let bpm = (pos.time[0] * 4) / pos.time[1];
  const barAcc = new Map<string, number>();
  const tuplet: TupletState = { left: 0, ratio: [3, 2] };
  let pendingOrn: "trill" | "mordent" | "turn" | null = null;
  let openRepeatStart: number | null = null;
  let pendingVolta: { start: number; numbers: number[] } | null = null;
  let i = 0;

  const barEnd = (): number => barStart + bpm;
  const where = () => `第 ${bar + 1} 小节`;
  const applyTuplet = (note: Note): void => {
    if (tuplet.left > 0) note.tuplet = [tuplet.ratio[0], tuplet.ratio[1]];
  };
  const pushRest = (dur: number) => {
    if (dur <= 0) return;
    const note = newNote({ start: cursor, dur, pitch: -1, vel: 1 });
    applyTuplet(note);
    voice.notes.push(note);
    cursor += dur;
  };

  while (i < line.length) {
    const ch = line[i];
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    /* ---- 行内字段 [M:]/[K:]/[Q:]（[K:G] 这种写法区别于和弦 [CEG]） ---- */
    if (ch === "[" && /^[A-Z]:/.test(line.slice(i + 1, i + 3))) {
      const close = line.indexOf("]", i);
      if (close < 0) throw new MusicError(`${where()} 的行内字段缺少收尾 ]`);
      const field = line.slice(i + 1, close);
      const fm = /^([A-Z]):\s*(.*)$/.exec(field);
      if (!fm) throw new MusicError(`${where()} 的行内字段 "${field}" 读不出来`);
      const [f, fv] = [fm[1], fm[2].trim()];
      const atBeat = Math.round(cursor * 1000) / 1000;
      if (f === "M") {
        const t = parseMeter(fv);
        v2.sigChanges.push({ beat: atBeat, time: t });
        bpm = (t[0] * 4) / t[1];
      } else if (f === "K") {
        const k = parseKeyField(fv);
        head.key = k;
        v2.sigChanges.push({ beat: atBeat, key: { tonic: k.tonic, mode: k.mode } });
      } else if (f === "Q") {
        const qm = /(?:1\/\d+=)?(\d+)/.exec(fv);
        if (qm) {
          const b = Number(qm[1]);
          if (b >= 20 && b <= 300) v2.tempoMap.push({ beat: atBeat, bpm: b });
        }
      } else {
        warnings.push(`${where()} 忽略行内字段 [${field}]`);
      }
      i = close + 1;
      continue;
    }
    /* ---- 小节线（含反复方向与跳房子收口） ---- */
    if (ch === "|" || ch === ":") {
      let run = "";
      while (i < line.length && /[|\]:]/.test(line[i])) run += line[i++];
      // 方向看记号本体：|: 只向前，:| 只向后，:: 两头都算
      const forward = /\|:/.test(run) || run === "::";
      const backward = /:\|/.test(run) || run === "::";
      // :| 后可带次数（:|3 = 反复段共奏 3 遍）；不带就是标准的两遍
      let repeatCount = 2;
      if (backward) {
        const cnt = /^\d{1,2}/.exec(line.slice(i));
        if (cnt) {
          repeatCount = Math.max(2, Math.min(8, Number(cnt[0])));
          i += cnt[0].length;
        }
      }
      const barEndV = barEnd();
      // 行首/紧邻上一条小节线的记号是「开口」语义：它修饰即将开始的小节，
      // 不关闭任何东西（`|: A B :|` 的 |: 不该把 A 推到下一小节去）
      const opening = cursor <= barStart + 1e-6;
      const closedBar = bar;
      if (!opening) {
        if (cursor < barEndV - 1e-6) pushRest(barEndV - cursor);
        if (pendingVolta) {
          v2.voltas.push({ startBar: pendingVolta.start, endBar: closedBar, numbers: pendingVolta.numbers });
          pendingVolta = null;
        }
        if (backward) {
          v2.repeats.push({ startBar: openRepeatStart ?? 0, endBar: closedBar, count: repeatCount });
          openRepeatStart = null;
        }
        if (forward) openRepeatStart = closedBar + 1;
        barStart = barEndV;
        bar += 1;
        barAcc.clear();
        tuplet.left = 0;
      } else {
        if (pendingVolta) {
          // 上一小节线已收口过跳房子的情况不会再走到这；保险起见照常收
          v2.voltas.push({ startBar: pendingVolta.start, endBar: Math.max(0, closedBar - 1), numbers: pendingVolta.numbers });
          pendingVolta = null;
        }
        if (backward) {
          v2.repeats.push({ startBar: openRepeatStart ?? 0, endBar: Math.max(0, closedBar - 1), count: repeatCount });
          openRepeatStart = null;
        }
        if (forward) openRepeatStart = closedBar;
      }
      continue;
    }
    /* ---- 跳房子 [1 [2（后面是数字；和弦 [CEG] 后面是字母） ---- */
    if (ch === "[" && /\d/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      const nums: number[] = [];
      while (j < line.length && /[\d,]/.test(line[j])) {
        if (/\d/.test(line[j])) nums.push(Number(line[j]));
        j++;
      }
      if (nums.length > 0) {
        pendingVolta = { start: bar, numbers: nums };
        i = j;
        continue;
      }
      throw new MusicError(`${where()} 的跳房子记号 [ 读不出序号`);
    }
    /* ---- 和弦记号 / 曲式文字 ---- */
    if (ch === '"') {
      const close = line.indexOf('"', i + 1);
      if (close < 0) throw new MusicError(`${where()} 的和弦标记缺少收尾引号`);
      const text = line.slice(i + 1, close);
      const sw = structureWord(text);
      if (sw?.jump) v2.jumps.push({ bar, kind: sw.jump });
      else if (sw?.marker) v2.markers.push({ bar, kind: sw.marker });
      else v2.chords.push({ beat: Math.round(cursor * 1000) / 1000, name: text.slice(0, 16) });
      i = close + 1;
      continue;
    }
    /* ---- 装饰记号 ---- */
    if (ch === "!") {
      const close = line.indexOf("!", i + 1);
      if (close < 0) throw new MusicError(`${where()} 的装饰记号缺少收尾 !`);
      const name = line.slice(i + 1, close).trim();
      if (name === "trill" || name === "mordent" || name === "turn") pendingOrn = name;
      else if (structureWord(name)) {
        const sw = structureWord(name)!;
        if (sw.jump) v2.jumps.push({ bar, kind: sw.jump });
        if (sw.marker) v2.markers.push({ bar, kind: sw.marker });
      } else warnings.push(`${where()} 跳过装饰记号 !${name}!`);
      i = close + 1;
      continue;
    }
    /* ---- 倚音 {cd}：不占时值 ---- */
    if (ch === "{") {
      const close = line.indexOf("}", i + 1);
      if (close < 0) throw new MusicError(`${where()} 的倚音缺少收尾 }`);
      let j = i + 1;
      while (j < close) {
        const res = readPitch(line, j, { key: head.key, barAcc });
        if (!res) throw new MusicError(`${where()} 的倚音里有读不出的音`);
        voice.notes.push(newNote({ start: cursor, dur: 0.25, pitch: res.midi, vel: 64, grace: true }));
        j = res.next;
      }
      i = close + 1;
      continue;
    }
    /* ---- 连音组 (3 / (5:4 / (3:2:3 ---- */
    if (ch === "(" && /\d/.test(line[i + 1] ?? "")) {
      const m = /^\((\d+)(?::(\d+))?(?::(\d+))?/.exec(line.slice(i));
      if (!m) throw new MusicError(`${where()} 的连音记号 ( 读不出来`);
      const p = Number(m[1]);
      const q = m[2] ? Number(m[2]) : 2;
      const r = m[3] ? Number(m[3]) : p;
      if (p < 2 || p > 9 || q < 1 || q > 9) throw new MusicError(`${where()} 的连音比例 ${p}:${q} 越界`);
      tuplet.left = r;
      tuplet.ratio = [p, q];
      i += m[0].length;
      continue;
    }
    if (ch === "&") throw new MusicError(`${where()} 用了多声部连接符 &，本版不支持（请用 V: 分声部）`);
    if (ch === ">" || ch === "<") throw new MusicError(`${where()} 用了破碎节奏 ${ch}，本版不支持`);
    if (ch === "-") {
      const last = voice.notes[voice.notes.length - 1];
      if (last && last.pitch >= 0) last.tie = true;
      i++;
      continue;
    }
    if (ch === "]") {
      i++;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      const pitches: number[] = [];
      while (j < line.length && line[j] !== "]") {
        const res = readPitch(line, j, { key: head.key, barAcc });
        if (!res) throw new MusicError(`${where()} 的和弦里有读不出的音（位置 ${j + 1}）`);
        pitches.push(res.midi);
        j = res.next;
      }
      if (line[j] !== "]") throw new MusicError(`${where()} 的和弦缺少收尾 ]`);
      const lenRes = readLengthMod(line, j + 1);
      let dur = head.defaultLen * lengthMultiplier(lenRes.mod);
      if (tuplet.left > 0) dur *= tuplet.ratio[1] / tuplet.ratio[0];
      for (const p of pitches) {
        const note = newNote({ start: cursor, dur, pitch: p, ...(pendingOrn ? { orn: pendingOrn } : {}) });
        applyTuplet(note);
        voice.notes.push(note);
      }
      if (tuplet.left > 0) tuplet.left -= 1;
      pendingOrn = null;
      cursor += dur;
      i = lenRes.next;
      continue;
    }
    if (ch === "z" || ch === "x") {
      const lenRes = readLengthMod(line, i + 1);
      let dur = head.defaultLen * lengthMultiplier(lenRes.mod);
      if (tuplet.left > 0) dur *= tuplet.ratio[1] / tuplet.ratio[0];
      pushRest(dur);
      if (tuplet.left > 0) tuplet.left -= 1;
      i = lenRes.next;
      continue;
    }
    if (ch === ".") {
      const last = voice.notes[voice.notes.length - 1];
      if (last) last.art = "staccato";
      i++;
      continue;
    }
    const res = readPitch(line, i, { key: head.key, barAcc });
    if (res) {
      const lenRes = readLengthMod(line, res.next);
      let dur = head.defaultLen * lengthMultiplier(lenRes.mod);
      if (tuplet.left > 0) dur *= tuplet.ratio[1] / tuplet.ratio[0];
      if (dur <= 0) throw new MusicError(`${where()} 的音符时值为 0`);
      const note = newNote({ start: cursor, dur, pitch: res.midi, ...(pendingOrn ? { orn: pendingOrn } : {}) });
      applyTuplet(note);
      voice.notes.push(note);
      if (tuplet.left > 0) tuplet.left -= 1;
      pendingOrn = null;
      cursor += dur;
      i = lenRes.next;
      continue;
    }
    throw new MusicError(`${where()} 出现了不认识的记号 "${ch}"（位置 ${i + 1}）`);
  }
  const barEndV = barEnd();
  if (cursor > barEndV + 1e-6) {
    warnings.push(`${where()} 时值超出拍号（多 ${(cursor - barEndV).toFixed(2)} 拍），已按原样保留`);
  }
}

/** 便捷：ABC 文本 → Score */
export function abcToScore(text: string, title?: string): Score {
  return parseAbc(text, title).score;
}

/** 导出前自检：Score → ABC → 回读，切分归一后的段表一致才允许导出 */
export function roundTripCheck(score: Score): { ok: boolean; error?: string } {
  try {
    const abc = toAbc(score);
    const back = parseAbc(abc, score.title).score;
    // 比较口径（两边同一次归一）：
    //   1. 过 splitAtBarlines——变拍后按旧拍号对齐的长音会跨新小节线，
    //      导出必然切成带连音线的段，直接比原始表会把这种切分误判为丢失；
    //   2. 空隙显式化——ABC 谱面必须填满，导出会把空隙写成休止，
    //      源谱里的「隐式空隙」也要先补成休止才能对上。
    const segsOf = (s: Score): string[] =>
      s.tracks.map((t) => {
        const bars = measureTable(s);
        const edges = bars.map((b) => b.start);
        const segs = splitAtBarlines(
          t.notes.filter((n) => !n.grace),
          edges,
        );
        const parts: string[] = [];
        let cur = 0;
        for (const seg of segs) {
          if (seg.start > cur + 1e-6) {
            parts.push(`${cur.toFixed(2)}:${(seg.start - cur).toFixed(2)}:z`);
          }
          const pitches = seg.notes.filter((n) => n.pitch >= 0).map((n) => n.pitch).join("+");
          parts.push(`${seg.start.toFixed(2)}:${seg.dur.toFixed(2)}:${pitches || "z"}`);
          cur = seg.start + seg.dur;
        }
        const totalEnd = bars[bars.length - 1].end;
        if (totalEnd > cur + 1e-6) {
          parts.push(`${cur.toFixed(2)}:${(totalEnd - cur).toFixed(2)}:z`);
        }
        return parts.join(",");
      });
    const a = segsOf(score);
    const b = segsOf(back);
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      return { ok: false, error: "回读段表不一致（切分/休止/音高有出入）" };
    }
    // 倚音不占时值、不参与切分，单独按（起点,音高）比对
    const gracesOf = (s: Score): string =>
      s.tracks
        .map((t) => t.notes.filter((n) => n.grace && n.pitch >= 0).map((n) => `${n.start.toFixed(2)}:${n.pitch}`).join(","))
        .join("|");
    if (gracesOf(score) !== gracesOf(back)) {
      return { ok: false, error: "倚音回读不一致" };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
