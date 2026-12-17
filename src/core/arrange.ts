/**
 * 播放层展开：把 v2 全量协议（变速 / 曲式 / 装饰）折算成一条线性时间轴。
 *
 * 设计立场：IR 里的乐谱是「怎么记」，播放是「怎么响」，两者不必是同一份数据。
 * 记谱里反复只写一遍；播放前由 expandForPlayback 复制成实际演奏顺序——
 * 这正是 MIDI 的哲学（MIDI 文件里反复也是逐音复制的），所以展开结果
 * 可以直接喂给引擎、离线渲染和 MIDI 导出，三处共享同一条路。
 *
 * 为什么不做成"播放中跳转"：Tone.js 的 Transport 循环只有一对起止点，
 * 嵌套反复 + 跳房子 + D.C. 用跳转实现会把状态机搅进实时回调里，
 * 而展开是一次性的纯函数，可以单测，错了也好指着序列说哪一步跳错了。
 */

import {
  measureTable,
  type Note,
  type Score,
  type TempoChange,
  type Track,
} from "./model.ts";

/* ------------------------------------------------------------ 变速时间轴 */

export interface TempoSeg {
  startBeat: number;
  bpm: number;
  /** 该段起始的绝对秒 */
  startSec: number;
}

/** 按 tempoMap 把全曲切成速度段；恒速曲返回单段 */
export function tempoSegments(score: Pick<Score, "tempo" | "tempoMap">): TempoSeg[] {
  const changes = [...(score.tempoMap ?? [])].sort((a, b) => a.beat - b.beat);
  const segs: TempoSeg[] = [];
  let beat = 0;
  let bpm = score.tempo;
  let sec = 0;
  for (const c of changes) {
    if (c.beat <= beat + 1e-9) {
      bpm = c.bpm;
      continue;
    }
    segs.push({ startBeat: beat, bpm, startSec: sec });
    sec += ((c.beat - beat) * 60) / bpm;
    beat = c.beat;
    bpm = c.bpm;
  }
  segs.push({ startBeat: beat, bpm, startSec: sec });
  return segs;
}

/** 拍 → 秒（按速度段折算） */
export function beatToSecFn(segs: TempoSeg[]): (beat: number) => number {
  return (beat: number): number => {
    if (beat <= 0) return 0;
    for (let i = 0; i < segs.length; i++) {
      const cur = segs[i];
      const nextBeat = i + 1 < segs.length ? segs[i + 1].startBeat : Infinity;
      if (beat <= nextBeat + 1e-9) {
        return cur.startSec + ((beat - cur.startBeat) * 60) / cur.bpm;
      }
    }
    const last = segs[segs.length - 1];
    return last.startSec + ((beat - last.startBeat) * 60) / last.bpm;
  };
}

/** 秒 → 拍（播放头回读用） */
export function secToBeatFn(segs: TempoSeg[]): (sec: number) => number {
  return (sec: number): number => {
    if (sec <= 0) return 0;
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i].startSec <= sec + 1e-9) {
        return segs[i].startBeat + ((sec - segs[i].startSec) * segs[i].bpm) / 60;
      }
    }
    return 0;
  };
}

/* ------------------------------------------------------------- 曲式展开 */

export interface PlaybackView {
  /** 展开后的轨道（音符已按演奏顺序平移复制） */
  tracks: Track[];
  /** 展开后的变速表 */
  tempoMap: TempoChange[];
  /** 展开后的总长（拍） */
  endBeat: number;
  /** 实际演奏的小节序列（0 基，可诊断展开对不对） */
  playedBars: number[];
}

/**
 * 反复 / 跳房子 / D.C. / D.S. / Coda / Fine → 实际演奏顺序。
 *
 * 状态只有三个：dcUsed、dsUsed、pendingCoda。规矩按通行的记谱约定：
 *   - 反复段奏 count 遍，跳房子按所在反复段的遍数过滤；
 *   - D.C. / D.S. 全曲只生效一次，跳回后反复段按新一遍重新计数；
 *   - "al Coda" 要等演奏到 To Coda 记号才跳，跳到 Coda 记号处；
 *   - Fine 只在跳回途中生效（第一次正着弹到 Fine 不结束）。
 */
export function expandForPlayback(score: Score): PlaybackView {
  const bars = measureTable(score);
  const totalBars = bars.length;
  const barStart = (b: number): number => bars[Math.min(totalBars - 1, Math.max(0, b))].start;

  const repeats = score.repeats ?? [];
  const voltas = score.voltas ?? [];
  const jumps = score.jumps ?? [];
  const markers = score.markers ?? [];
  const markerBar = (kind: "segno" | "coda" | "toCoda"): number | null =>
    markers.find((m) => m.kind === kind)?.bar ?? null;

  // ---- 1. 生成演奏的小节序列
  const seq: number[] = [];
  const dcUsed = { v: false };
  const dsUsed = { v: false };
  const pendingCoda = { v: false };
  const passes = new Map<string, number>();
  const maxSteps = totalBars * 16 + 512;
  let bar = 0;
  let guard = 0;
  while (bar < totalBars && guard++ < maxSteps) {
    // 跳房子：不在本遍序号里的整段跳过
    const volta = voltas.find((v) => bar >= v.startBar && bar <= v.endBar);
    if (volta) {
      const regionPass = currentPass(repeats, passes, volta);
      if (!volta.numbers.includes(regionPass)) {
        bar = volta.endBar + 1;
        continue;
      }
    }
    seq.push(bar);
    if (seq.length >= maxSteps) break;

    // Fine：跳回途中到这就收（fine 与跳转记号可以在同一小节，各查各的）
    if (jumps.some((j) => j.bar === bar && j.kind === "fine") && (dcUsed.v || dsUsed.v)) break;

    // To Coda：等到了才跳
    if (pendingCoda.v && markerBar("toCoda") === bar) {
      const coda = markerBar("coda");
      if (coda !== null) {
        pendingCoda.v = false;
        bar = coda;
        continue;
      }
    }

    // D.C. / D.S.：只跳一次
    const jump = jumps.find((j) => j.bar === bar && j.kind !== "fine");
    if ((jump?.kind === "dc" || jump?.kind === "dcCoda") && !dcUsed.v) {
      dcUsed.v = true;
      if (jump.kind === "dcCoda") pendingCoda.v = true;
      resetPasses(passes);
      bar = 0;
      continue;
    }
    if ((jump?.kind === "ds" || jump?.kind === "dsCoda") && !dsUsed.v) {
      dsUsed.v = true;
      if (jump.kind === "dsCoda") pendingCoda.v = true;
      resetPasses(passes);
      const segno = markerBar("segno");
      bar = segno ?? 0;
      continue;
    }

    // 反复段结束：数遍数，没到 count 就跳回去（取最内层/最近起始的匹配段）
    const rp = [...repeats]
      .filter((r) => r.endBar === bar && r.startBar <= bar)
      .sort((a, b) => b.startBar - a.startBar)[0];
    if (rp) {
      const key = `${rp.startBar}-${rp.endBar}`;
      const done = (passes.get(key) ?? 0) + 1;
      passes.set(key, done);
      if (done < rp.count) {
        bar = rp.startBar;
        continue;
      }
    }

    bar += 1;
  }

  // ---- 2. 小节序列 → 拍偏移映射
  const offsets = seq.map((b, i) => ({
    src: barStart(b),
    dst: barStart(seq[0]) + sumBarLens(bars, seq, i),
  }));
  const endBeat = barStart(seq[0]) + sumBarLens(bars, seq, seq.length);

  // ---- 3. 复制音符
  const tracks: Track[] = score.tracks.map((t) => {
    const notes: Note[] = [];
    for (const o of offsets) {
      const len = bars[barIndexOf(bars, o.src)].end - o.src;
      for (const n of t.notes) {
        if (n.start >= o.src - 1e-9 && n.start < o.src + len - 1e-9) {
          notes.push({ ...n, start: round6(n.start + (o.dst - o.src)) });
        }
      }
    }
    return { ...t, notes };
  });

  // ---- 4. 变速表跟着小节序列展开：变速点在每个出现的重复段里都会响
  const tempoMap: TempoChange[] = [];
  for (const o of offsets) {
    const len = bars[barIndexOf(bars, o.src)].end - o.src;
    for (const c of score.tempoMap ?? []) {
      if (c.beat >= o.src - 1e-9 && c.beat < o.src + len - 1e-9) {
        tempoMap.push({ beat: round6(c.beat + (o.dst - o.src)), bpm: c.bpm });
      }
    }
  }
  tempoMap.sort((a, b) => a.beat - b.beat);

  return { tracks, tempoMap, endBeat: round6(endBeat), playedBars: seq };
}

function resetPasses(passes: Map<string, number>): void {
  passes.clear();
}

/**
 * 跳房子属于第几遍：优先取包含它的小节段所属反复段；
 * 反复段后面紧邻的跳房子（|: A B [1 C :| [2 D 的 2 房）没有包含关系，
 * 按最近的前一个反复段取遍数。
 */
function currentPass(
  repeats: { startBar: number; endBar: number }[],
  passes: Map<string, number>,
  volta: { startBar: number; endBar: number },
): number {
  const enclosing = repeats
    .filter((r) => r.startBar <= volta.startBar && r.endBar >= volta.endBar)
    .sort((a, b) => b.startBar - a.startBar)[0];
  if (enclosing) return (passes.get(`${enclosing.startBar}-${enclosing.endBar}`) ?? 0) + 1;
  const preceding = repeats
    .filter((r) => r.startBar <= volta.startBar && r.endBar < volta.startBar)
    .sort((a, b) => b.endBar - a.endBar)[0];
  if (preceding) return (passes.get(`${preceding.startBar}-${preceding.endBar}`) ?? 0) + 1;
  return 1;
}

function barIndexOf(bars: { start: number }[], start: number): number {
  return bars.findIndex((m) => Math.abs(m.start - start) < 1e-9);
}

/** seq 前 i+1 个小节的拍数总和 */
function sumBarLens(bars: { start: number; end: number }[], seq: number[], upto: number): number {
  let total = 0;
  for (let i = 0; i < upto; i++) {
    const m = bars[Math.min(bars.length - 1, Math.max(0, seq[i]))];
    total += m.end - m.start;
  }
  return total;
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

/* --------------------------------------------------------- 音符 → 播放事件 */

export interface PlayEvent {
  beat: number;
  /** 播放时长（拍）；倚音是被压缩的短时值 */
  dur: number;
  pitch: number;
  vel: number;
}

const GRACE_DUR = 0.125;

/**
 * 音符表 → 实际发声事件。装饰音在这里展开成真的一串音：
 *   trill   主音与上方大二度交替（最后落回主音）
 *   mordent 主音-下方半音-主音
 *   turn    上方-主音-下方-主音
 * tuplet 不在这里动：start/dur 已是压缩后的绝对拍，播放天然正确。
 * slur 只影响记谱（legato 由音色包络自然带出），播放不额外处理。
 */
export function playableEvents(notes: Note[]): PlayEvent[] {
  const out: PlayEvent[] = [];
  for (const n of [...notes].sort((a, b) => a.start - b.start)) {
    if (n.pitch < 0 || n.dur <= 0) continue;
    if (n.grace) {
      out.push({ beat: n.start, dur: Math.min(GRACE_DUR, n.dur), pitch: n.pitch, vel: Math.max(24, Math.round(n.vel * 0.8)) });
      continue;
    }
    if (n.orn === "trill") {
      const step = Math.max(0.125, Math.min(0.5, n.dur / 6));
      let k = 0;
      for (let b = n.start; b < n.start + n.dur - 1e-9; b += step) {
        const d = Math.min(step, n.start + n.dur - b);
        const up = k % 2 === 1;
        const last = b + d >= n.start + n.dur - 1e-9;
        out.push({ beat: round6(b), dur: round6(d), pitch: up && !last ? n.pitch + 2 : n.pitch, vel: n.vel });
        k++;
      }
      continue;
    }
    if (n.orn === "mordent" && n.dur >= 0.375) {
      const q = n.dur / 4;
      out.push({ beat: n.start, dur: round6(q), pitch: n.pitch, vel: n.vel });
      out.push({ beat: round6(n.start + q), dur: round6(q), pitch: n.pitch - 1, vel: n.vel });
      out.push({ beat: round6(n.start + 2 * q), dur: round6(n.dur - 2 * q), pitch: n.pitch, vel: n.vel });
      continue;
    }
    if (n.orn === "turn" && n.dur >= 0.5) {
      const q = n.dur / 4;
      const seqp = [n.pitch + 2, n.pitch, n.pitch - 1, n.pitch];
      seqp.forEach((p, i) => {
        out.push({ beat: round6(n.start + i * q), dur: round6(q), pitch: p, vel: n.vel });
      });
      continue;
    }
    out.push({ beat: n.start, dur: n.dur, pitch: n.pitch, vel: n.vel });
  }
  return out.sort((a, b) => a.beat - b.beat);
}

/** 播放/导出共用的入口：展开曲式 + 按展开结果切速度段 */
export function playbackPipeline(score: Score): { view: PlaybackView; segs: TempoSeg[] } {
  const view = expandForPlayback(score);
  const expanded: Score = { ...score, tracks: view.tracks, tempoMap: view.tempoMap.length > 0 ? view.tempoMap : undefined };
  return { view, segs: tempoSegments(expanded) };
}
