/**
 * 四个视图：五线谱 / 简谱 / 钢琴卷帘 / 混音台。
 *
 * 它们读的是同一份 Score，所以"改一个音四处同步"不是靠事件广播，
 * 而是靠 state 里只有一个 score。任何一个视图的编辑都走 store.commit()。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Empty, Select, Slider, Space, Switch, Tag, Tooltip } from "antd";
import { DeleteOutlined, PauseCircleOutlined, PlayCircleOutlined, PlusOutlined } from "@ant-design/icons";
import {
  beatsPerMeasure,
  measureCount,
  measureTable,
  pitchName,
  scoreEnd,
  type InstrumentId,
  type Score,
  type Track,
} from "../core/model.ts";
import { buildJianpu, chordWidth, type JianpuChord, type JianpuMeasure } from "../core/jianpu.ts";
import { toAbc } from "../core/abc.ts";
import { gmLabel } from "../core/gm.ts";
import { INSTRUMENTS } from "../core/theory.ts";

/* ============================================================== 五线谱 */

/**
 * abcjs 的 `Tune.setTiming()` 返回的事件表 —— 每一项对应一个已经排好版的元素，
 * 带它在 SVG 里的真实坐标（left/top/height）和它落在第几行（line）。
 *
 * 这是「播放头能不能对住声音」的关键：之前拿不到它就退而求其次按整块宽度百分比画，
 * 一旦谱面折行成两行，百分比就和音符的真实位置脱钩了。
 */
type TimingEvent = {
  type?: string;
  milliseconds: number;
  /** 该元素左边界；连音线的后半段没有可视元素，left 为 null */
  left?: number | null;
  /** 该元素右边界（本行行尾，或同一行内下一个元素的左边界） */
  endX?: number;
  top?: number;
  height?: number;
  /** 折行后第几行，0 基 */
  line?: number;
};

type Abcjs = {
  renderAbc: (
    target: HTMLElement,
    abc: string,
    params?: Record<string, unknown>,
  ) => unknown;
};

type Tune = {
  setTiming?: (bpm?: number, measuresOfDelay?: number) => TimingEvent[];
};

let abcjsPromise: Promise<Abcjs> | null = null;
function loadAbcjs(): Promise<Abcjs> {
  if (!abcjsPromise) {
    abcjsPromise = import("abcjs").then((mod) => {
      const m = mod as unknown as { default?: Abcjs } & Abcjs;
      return (m.default ?? m) as Abcjs;
    });
  }
  return abcjsPromise;
}

/** 播放头相对谱面 SVG 的落点（都是 CSS px） */
type HeadBox = { left: number; top: number; height: number };

/**
 * abcjs 的 `scale` 选项不是「渲染时把坐标乘进去」，而是给 `<svg>` 挂了一个
 * CSS `transform: matrix(1.2, …)`：元素自身的布局盒仍是 716×693，但画出来的
 * 内容被放大到 859×832。`setTiming()` 给的 left/top 是**布局盒坐标系**下的值，
 * 所以播放头必须过一遍同一个变换，否则会一路偏左——8 小节能偏出小半行。
 *
 * 这里从计算样式里读实际矩阵，而不是把 1.2 写死：改 scale 时不用同步改两处。
 */
type SvgXform = { a: number; d: number; e: number; f: number };

function svgXform(svg: Element | null): SvgXform {
  const identity: SvgXform = { a: 1, d: 1, e: 0, f: 0 };
  if (!svg) return identity;
  const raw = getComputedStyle(svg).transform;
  if (!raw || raw === "none") return identity;
  try {
    const m = new DOMMatrixReadOnly(raw);
    return { a: m.a || 1, d: m.d || 1, e: m.e, f: m.f };
  } catch {
    return identity;
  }
}

type StaffLayout = {
  /** 时间轴上可用的锚点（有横坐标的那种），按时间升序 */
  anchors: TimingEvent[];
  /** 每一行谱的纵向区间；播放头只画在当前这一行上，不再一根竖线贯穿全谱 */
  bands: Map<number, { top: number; bottom: number }>;
  /** 拍 → 毫秒 */
  msPerBeat: number;
  /** 从 abcjs 布局坐标到屏幕像素的变换 */
  xf: SvgXform;
};

/**
 * 把 abcjs 的事件表整理成「拍位 → 屏幕上哪儿」的映射。
 *
 * `msPerBeat` 是用**整曲时长除以总拍数**反推的，而不是 `60000 / tempo`：
 * abcjs 在 `Q:1/4=x` 与 `L:1/8` 之下会按 `warp` 折算一份自己的节拍长度，
 * 复合拍号（6/8 等）时两者并不相等。用整曲比例反推天然与它自己的坐标自洽。
 */
function buildLayout(
  raw: TimingEvent[],
  totalBeats: number,
  xf: SvgXform,
): StaffLayout | null {
  const anchors = raw.filter(
    (t) => typeof t.left === "number" && Number.isFinite(t.milliseconds),
  );
  if (anchors.length < 2) return null;

  const bands = new Map<number, { top: number; bottom: number }>();
  for (const t of raw) {
    if (
      typeof t.line !== "number" ||
      typeof t.top !== "number" ||
      typeof t.height !== "number"
    ) {
      continue;
    }
    const bottom = t.top + t.height;
    const band = bands.get(t.line);
    if (!band) bands.set(t.line, { top: t.top, bottom });
    else
      bands.set(t.line, {
        top: Math.min(band.top, t.top),
        bottom: Math.max(band.bottom, bottom),
      });
  }

  const endMs = raw[raw.length - 1]?.milliseconds ?? 0;
  const msPerBeat = totalBeats > 0 && endMs > 0 ? endMs / totalBeats : 0;
  return { anchors, bands, msPerBeat, xf };
}

function headAt(layout: StaffLayout, beat: number): HeadBox | null {
  const { anchors, bands, msPerBeat, xf } = layout;
  if (!msPerBeat) return null;

  const ms = Math.max(0, beat) * msPerBeat;

  // 二分：找最后一个「起点不晚于 ms」的锚点
  let lo = 0;
  let hi = anchors.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (anchors[mid].milliseconds <= ms) lo = mid;
    else hi = mid - 1;
  }

  const ev = anchors[lo];
  const next = anchors[lo + 1];
  const from = ev.left as number;
  // endX 是 abcjs 算好的「本元素右边界」：同一行内是下一个音符的位置，
  // 行末则是本行宽度 —— 于是播放头会在行末走到最右，再跳回下一行行首。
  const to = typeof ev.endX === "number" ? ev.endX : next ? (next.left as number) : from;

  let frac = 0;
  if (next && next.milliseconds > ev.milliseconds) {
    frac = (ms - ev.milliseconds) / (next.milliseconds - ev.milliseconds);
    frac = Math.min(1, Math.max(0, frac));
  }

  const band = bands.get(ev.line ?? 0);
  const top = band ? band.top : (ev.top ?? 0);
  const bottom = band ? band.bottom : top + (ev.height ?? 0);

  return {
    left: xf.a * (from + (to - from) * frac) + xf.e,
    top: xf.d * top + xf.f,
    height: Math.max(16, (bottom - top) * xf.d),
  };
}

export function StaffView({ score, beat }: { score: Score; beat: number }) {
  const paperRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const [layout, setLayout] = useState<StaffLayout | null>(null);
  const abc = useMemo(() => toAbc(score), [score]);
  const total = Math.max(1, scoreEnd(score));

  // 谱面宽度跟着容器走：固定 staffwidth 会让 abcjs 把整份谱缩到容器里，符头小到看不清
  useEffect(() => {
    const el = paperRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setWidth(Math.floor(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!width) return;
    const host = hostRef.current;
    if (!host) return;
    void (async () => {
      try {
        const abcjs = await loadAbcjs();
        if (cancelled || !hostRef.current) return;
        hostRef.current.innerHTML = "";
        const drawn = abcjs.renderAbc(hostRef.current, abc, {
          add_classes: true,
          staffwidth: Math.max(320, width - 40),
          scale: 1.2,
          paddingtop: 4,
          paddingbottom: 4,
          paddingleft: 0,
          paddingright: 0,
          wrap: { preferredMeasuresPerLine: 4, minSpacing: 1.7, maxSpacing: 2.6 },
          foregroundColor: "currentColor",
        });
        if (cancelled) return;

        /**
         * 向 abcjs 要一份「哪个时刻对应屏幕上哪个坐标」的表。
         *
         * 必须排在 renderAbc 之后：setTiming 读的是 engraver.staffgroups，
         * 谱还没画出来时它只会返回空数组。整段都兜住异常 —— 万一以后换版本
         * 这个内部接口变了，播放头退回按比例定位，但谱面不能因此不显示。
         */
        const tune = Array.isArray(drawn) ? (drawn[0] as Tune | undefined) : undefined;
        let raw: TimingEvent[] = [];
        try {
          raw = tune?.setTiming?.(score.tempo, 0) ?? [];
        } catch {
          raw = [];
        }
        // 乐谱写到 ABC 里已经补齐到整小节，所以整曲长度按小节算，而不是最后一个音符
        const totalBeats = Math.max(1, measureCount(score) * beatsPerMeasure(score));
        const svg = hostRef.current.querySelector("svg");
        setLayout(buildLayout(raw, totalBeats, svgXform(svg)));
        setError(null);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [abc, width, score]);

  const head = layout ? headAt(layout, beat) : null;

  return (
    <div className="mu-paper" ref={paperRef}>
      {error ? (
        <div className="mu-empty">
          五线谱渲染失败：{error}
          <br />
          {/fetch|dynamically imported|Load failed|died|network/i.test(error)
            ? "排版引擎模块没加载出来——多半是 dev server 重启过或页面停在旧会话上，刷新一次就好；简谱与卷帘不受影响。"
            : "这份乐谱可能是从 ABC 导入的，里面有排版引擎不认识的写法；简谱与卷帘不受影响。"}
        </div>
      ) : (
        // 播放头必须和 abcjs 的 SVG 同处一个定位容器：abcjs 会清空自己的
        // innerHTML，所以播放头不能放进 .mu-staff 里面
        <div className="mu-staff-wrap">
          <div className="mu-staff" ref={hostRef} />
          {head ? (
            <div
              className="mu-playhead"
              style={{ left: head.left, top: head.top, height: head.height }}
            />
          ) : (
            // 拿不到元素级时序时的退路：按拍位比例画一根贯穿的线
            <div
              className="mu-playhead"
              style={{ left: `${Math.min(100, (beat / total) * 100)}%`, top: 0, bottom: 0 }}
            />
          )}
        </div>
      )}
    </div>
  );
}

/* ================================================================ 简谱 */

const JP_FONT = 20;
const JP_ROW_H = 78;
/** 每行最少留多宽给一小节，用来决定一行放几小节 */
const JP_MIN_MEASURE = 96;

function measureWidth(m: JianpuMeasure): number {
  const content = m.chords.reduce((a, c) => a + chordWidth(c, JP_FONT) + 6, 0);
  return Math.max(JP_MIN_MEASURE, content + 18);
}

export function JianpuView({ score, trackIndex, beat }: { score: Score; trackIndex: number; beat: number }) {
  const track = score.tracks[trackIndex];
  const paperRef = useRef<HTMLDivElement | null>(null);
  const [avail, setAvail] = useState(0);
  const [availH, setAvailH] = useState(0);
  const layout = useMemo(() => {
    try {
      return buildJianpu(score, trackIndex);
    } catch {
      return null;
    }
  }, [score, trackIndex]);

  // 一行放几小节按容器宽度定：写死 4 小节会让窄窗口挤、宽窗口空
  useEffect(() => {
    const el = paperRef.current;
    if (!el) return;
    // 高度取父容器的：纸本身会被撑到父高，量自己就成了循环依赖
    const parent = el.parentElement;
    const ro = new ResizeObserver(() => {
      // clientWidth 含 padding/border，而排版要的是净宽：减掉纸的 16×2 + 边框 1×2
      setAvail(Math.max(0, Math.floor((el.clientWidth || 0) - 34)));
      // 减掉 .mu-stage 的上下 padding（18 + 28）
      setAvailH(Math.max(0, Math.floor((parent?.clientHeight ?? 0) - 46)));
    });
    ro.observe(el);
    if (parent) ro.observe(parent);
    return () => ro.disconnect();
  }, []);

  if (!layout || !track) {
    return <div className="mu-empty">当前没有可显示的轨道，请先在左侧选择一条轨道。</div>;
  }

  const usable = Math.max(320, avail - 36);
  // 先按宽度算上限，再把行数摊匀：8 小节在宽窗口下不该排成 7+1
  const cap = Math.max(1, Math.min(8, Math.floor(usable / JP_MIN_MEASURE)));
  const rowCount = Math.max(1, Math.ceil(layout.measures.length / cap));
  const perRow = Math.max(1, Math.ceil(layout.measures.length / rowCount));
  const rows: JianpuMeasure[][] = [];
  for (let i = 0; i < layout.measures.length; i += perRow) {
    rows.push(layout.measures.slice(i, i + perRow));
  }
  const width = usable;
  const height = rows.length * JP_ROW_H + 16;

  return (
    <div
      className="mu-paper"
      ref={paperRef}
      // 8 小节只排两行时纸会空出大半屏：把谱面放到纸张视觉中心，
      // 而不是顶着上沿、下面一片黑——谱子看起来才像"一页"。
      style={{ minHeight: availH > 0 ? availH : undefined, display: "flex", flexDirection: "column" }}
    >
      <div className="mu-paper-head">
        <span className="mu-score-title">
          {score.title} <Tag color="blue">{track.name}</Tag>
        </span>
        <span>1 = {keyDigitLabel(score)} · {score.time[0]}/{score.time[1]} · {score.tempo} BPM</span>
      </div>
      <div style={{ flex: 1, display: "flex", alignItems: "center", minHeight: 0 }}>
        <svg className="mu-jianpu" width="100%" viewBox={`0 0 ${width} ${height}`} style={{ display: "block" }}>
          {rows.map((row, ri) => {
            const y0 = ri * JP_ROW_H + 16;
            const baseline = y0 + 32;
            // 把剩余的横向空间平均摊给本行各小节，整行正好铺满，字距不变形
            const natural = row.reduce((a, m) => a + measureWidth(m), 0);
            const pad = Math.max(0, (width - natural) / Math.max(1, row.length));
            let x = 0;
            return (
              <g key={ri}>
                {row.map((measure) => {
                  const mw = measureWidth(measure) + pad;
                  const startX = x;
                  x += mw;
                  let cx = startX + 8;
                  return (
                    <g key={measure.index}>
                      <text x={startX + 4} y={y0 - 4} fontSize={9} opacity={0.45}>
                        {measure.index + 1}
                      </text>
                      {measure.chords.length === 0 && (
                        <text x={cx} y={baseline} fontSize={JP_FONT} opacity={0.35}>
                          0
                        </text>
                      )}
                      {measure.chords.map((chord, ci) => {
                        const w = chordWidth(chord, JP_FONT);
                        const active = beat >= chord.start - 1e-6 && beat < chord.start + chord.dur - 1e-6;
                        const el = (
                          <JianpuChordGlyph
                            key={ci}
                            chord={chord}
                            x={cx}
                            baseline={baseline}
                            width={w}
                            active={active}
                          />
                        );
                        cx += w + 6;
                        return el;
                      })}
                      <line
                        className="mu-jp-bar"
                        x1={startX + mw - 4}
                        y1={y0 + 8}
                        x2={startX + mw - 4}
                        y2={baseline + 14}
                        strokeWidth={1.2}
                      />
                    </g>
                  );
                })}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="mu-hint" style={{ marginTop: 8 }}>
        简谱按首调唱名排（1 = 调式主音）；八度点上加下减，时值用减时线/增时线表示。
        {layout.beatsPerMeasure > 0 ? ` 每小节 ${layout.beatsPerMeasure} 拍。` : ""}
      </div>
    </div>
  );
}

function keyDigitLabel(score: Score): string {
  const names = ["C", "D♭", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
  return names[((score.key.tonic % 12) + 12) % 12];
}

function JianpuChordGlyph({
  chord,
  x,
  baseline,
  width,
  active,
}: {
  chord: JianpuChord;
  x: number;
  baseline: number;
  width: number;
  active: boolean;
}) {
  const tokens = chord.tokens;
  const lowest = tokens[0];
  const highest = tokens[tokens.length - 1];
  const maxDashes = Math.max(...tokens.map((t) => t.dashes));
  const baseY = baseline;

  return (
    <g>
      {tokens.map((tok, i) => {
        const y = baseY - i * (JP_FONT * 0.82);
        const digit = tok.digit === 0 ? "0" : String(tok.digit);
        const acc = tok.accidental === 1 ? "♯" : tok.accidental === -1 ? "♭" : "";
        return (
          <g key={i}>
            {acc && (
              <text
                className={active ? "mu-jp-active" : undefined}
                x={x - 1}
                y={y - JP_FONT * 0.42}
                fontSize={JP_FONT * 0.62}
                textAnchor="middle"
              >
                {acc}
              </text>
            )}
            <text
              className={`mu-jp-num${active ? " mu-jp-active" : ""}`}
              x={x + JP_FONT * 0.31}
              y={y}
              fontSize={JP_FONT}
              textAnchor="middle"
            >
              {digit}
            </text>
            {/* 八度点：上方为正，下方为负 */}
            {Array.from({ length: Math.max(0, tok.octaveDots) }).map((_, k) => (
              <circle
                key={`ua${k}`}
                cx={x + JP_FONT * 0.31}
                cy={y - JP_FONT * 0.92 - k * 4.5}
                r={1.7}
                fill="currentColor"
              />
            ))}
            {Array.from({ length: Math.max(0, -tok.octaveDots) }).map((_, k) => (
              <circle
                key={`da${k}`}
                cx={x + JP_FONT * 0.31}
                cy={y + 6 + k * 4.5}
                r={1.7}
                fill="currentColor"
              />
            ))}
          </g>
        );
      })}

      {/* 减时线：画在整叠数字下方 */}
      {Array.from({ length: lowest.underlines }).map((_, k) => {
        const y = baseY + 5 + k * 4;
        const w = Math.max(JP_FONT * 0.7, width - 2);
        return (
          <line
            key={`u${k}`}
            x1={x - 1}
            y1={y}
            x2={x - 1 + w}
            y2={y}
            strokeWidth={1.4}
            className={active ? "mu-jp-active" : undefined}
          />
        );
      })}

      {/* 增时线 */}
      {Array.from({ length: maxDashes }).map((_, k) => (
        <text
          key={`d${k}`}
          className={active ? "mu-jp-active" : undefined}
          x={x + JP_FONT * 0.72 + k * JP_FONT * 0.72}
          y={baseY}
          fontSize={JP_FONT}
          textAnchor="middle"
          opacity={0.85}
        >
          —
        </text>
      ))}

      {/* 附点 */}
      <circle
        cx={x + JP_FONT * 0.72 + maxDashes * JP_FONT * 0.72 + 4}
        cy={baseY - JP_FONT * 0.22}
        r={2.1}
        fill="currentColor"
        opacity={lowest.dots > 0 ? 1 : 0}
      />
      {highest.tie && (
        <path
          d={`M ${x + 2} ${baseY + 9} Q ${x + JP_FONT * 0.5} ${baseY + 15} ${x + JP_FONT} ${baseY + 9}`}
          fill="none"
          strokeWidth={1}
          opacity={0.7}
        />
      )}
    </g>
  );
}

/* ============================================================ 钢琴卷帘 */

const ROLL_ROW = 13;
const KEY_GUTTER = 52;
const RULER_H = 22;

interface RollProps {
  score: Score;
  trackId: string;
  selected: string[];
  beat: number;
  snap: number;
  onSelect: (ids: string[]) => void;
  onAddNote: (start: number, pitch: number) => void;
  onMoveNote: (noteId: string, start: number, pitch: number) => void;
}

export function PianoRoll({ score, trackId, selected, beat, snap, onSelect, onAddNote, onMoveNote }: RollProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const fittedRef = useRef(0);
  const [zoom, setZoom] = useState(48);
  const [draft, setDraft] = useState<{ id: string; start: number; pitch: number } | null>(null);
  const dragRef = useRef<{ id: string; grabBeat: number; originStart: number; originPitch: number; moved: boolean } | null>(
    null,
  );

  const barSpans = useMemo(() => measureTable(score), [score]);
  const totalBeats = Math.max(barSpans[barSpans.length - 1].end, 4);

  const { lo, hi } = useMemo(() => {
    let l = 127;
    let h = 0;
    for (const t of score.tracks) {
      for (const n of t.notes) {
        if (n.pitch < 0) continue;
        l = Math.min(l, n.pitch);
        h = Math.max(h, n.pitch);
      }
    }
    if (l > h) return { lo: 48, hi: 84 };
    // 留出上下各 3 个半音，方便往上往下加音
    return { lo: Math.max(21, l - 3), hi: Math.min(108, h + 3) };
  }, [score]);

  const rows = hi - lo + 1;
  const width = KEY_GUTTER + totalBeats * zoom;
  const height = RULER_H + rows * ROLL_ROW;
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  // 打开就把整曲塞进可视宽度；曲长变了才重新贴合（用户手动缩放过就不动）
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    if (fittedRef.current === totalBeats) return;
    const w = el.clientWidth - KEY_GUTTER - 16;
    if (w <= 0) return;
    setZoom(Math.max(14, Math.min(160, Math.floor(w / totalBeats))));
    fittedRef.current = totalBeats;
  }, [totalBeats]);

  const beatAt = useCallback((px: number) => Math.max(0, (px - KEY_GUTTER) / zoom), [zoom]);
  const pitchAt = useCallback((py: number) => hi - Math.floor((py - RULER_H) / ROLL_ROW), [hi]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const dark = document.querySelector(".mu-root")?.getAttribute("data-dark") !== "false";
    const bg = dark ? "#12152a" : "#ffffff";
    const gridFine = dark ? "rgba(102,126,234,0.10)" : "rgba(102,126,234,0.14)";
    const gridBeat = dark ? "rgba(102,126,234,0.20)" : "rgba(102,126,234,0.26)";
    const gridBar = dark ? "rgba(102,126,234,0.45)" : "rgba(102,126,234,0.5)";
    const blackKey = dark ? "rgba(0,0,0,0.28)" : "rgba(15,25,60,0.06)";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    // 黑键行底色
    for (let p = lo; p <= hi; p++) {
      const pc = ((p % 12) + 12) % 12;
      if ([1, 3, 6, 8, 10].includes(pc)) {
        const y = RULER_H + (hi - p) * ROLL_ROW;
        ctx.fillStyle = blackKey;
        ctx.fillRect(KEY_GUTTER, y, width - KEY_GUTTER, ROLL_ROW);
      }
    }

    // 纵向网格：按小节表画，变拍号的小节自然变宽
    for (let bi = 0; bi < barSpans.length; bi++) {
      const bar = barSpans[bi];
      for (let b = bar.start; b < bar.end - 1e-6; b += 0.25) {
        const x = KEY_GUTTER + b * zoom;
        const within = b - bar.start;
        const isBar = Math.abs(within) < 1e-6;
        const isBeat = Math.abs(within % 1) < 1e-6;
        ctx.strokeStyle = isBar ? gridBar : isBeat ? gridBeat : gridFine;
        ctx.lineWidth = isBar ? 1.4 : 1;
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
    }
    {
      const x = KEY_GUTTER + totalBeats * zoom;
      ctx.strokeStyle = gridBar;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(x, RULER_H);
      ctx.lineTo(x, height);
      ctx.stroke();
    }

    // 小节号 + 拍号/变速/反复/跳房子/和弦标记
    ctx.fillStyle = dark ? "#8f97c0" : "#5d6486";
    ctx.font = "10px system-ui";
    for (const bar of barSpans) {
      ctx.fillText(String(bar.index + 1), KEY_GUTTER + bar.start * zoom + 3, 14);
    }
    ctx.font = "10px system-ui";
    for (const bar of barSpans) {
      const x = KEY_GUTTER + bar.start * zoom;
      // 拍号变化（非初始拍号才标）
      if (bar.index > 0 && (bar.time[0] !== barSpans[0].time[0] || bar.time[1] !== barSpans[0].time[1])) {
        ctx.fillStyle = "#7b9bff";
        ctx.fillText(`${bar.time[0]}/${bar.time[1]}`, x + 1, 32);
      }
      if (bar.index > 0 && (bar.key.tonic !== barSpans[0].key.tonic || bar.key.mode !== barSpans[0].key.mode)) {
        ctx.fillStyle = "#b388ff";
        ctx.fillText("K", x + 22, 32);
      }
    }
    for (const t of score.tempoMap ?? []) {
      const x = KEY_GUTTER + t.beat * zoom;
      ctx.fillStyle = "#ffc94d";
      ctx.fillText(`♩=${t.bpm}`, x + 1, 32);
    }
    ctx.fillStyle = "#34e8d2";
    for (const r of score.repeats ?? []) {
      const sx = KEY_GUTTER + barSpans[Math.min(barSpans.length - 1, r.startBar)].start * zoom;
      const ex = KEY_GUTTER + (barSpans[Math.min(barSpans.length - 1, r.endBar)].end * zoom - 2);
      ctx.fillText("|:", sx - 12, 14);
      ctx.fillText(`:|×${r.count}`, ex - 24, 14);
    }
    for (const v of score.voltas ?? []) {
      const sx = KEY_GUTTER + barSpans[Math.min(barSpans.length - 1, v.startBar)].start * zoom;
      ctx.fillText(`[${v.numbers.join(",")}`, sx + 1, 45);
    }
    for (const c of score.chords ?? []) {
      const x = KEY_GUTTER + c.beat * zoom;
      ctx.fillStyle = "#ff8fd0";
      ctx.fillText(c.name, x + 1, 45);
      ctx.fillStyle = dark ? "#8f97c0" : "#5d6486";
    }
    for (const m of score.markers ?? []) {
      const sx = KEY_GUTTER + barSpans[Math.min(barSpans.length - 1, m.bar)].start * zoom;
      ctx.fillStyle = "#5ad67d";
      ctx.fillText({ segno: "§", coda: "𝄌", toCoda: "To𝄌" }[m.kind], sx + 1, 14);
    }

    // 键盘侧栏
    ctx.fillStyle = dark ? "#191d33" : "#f1f2f8";
    ctx.fillRect(0, 0, KEY_GUTTER, height);
    ctx.font = "9px system-ui";
    for (let p = lo; p <= hi; p++) {
      const y = RULER_H + (hi - p) * ROLL_ROW;
      const pc = ((p % 12) + 12) % 12;
      if (pc === 0) {
        ctx.fillStyle = dark ? "#c9cff0" : "#3b4160";
        ctx.fillText(pitchName(p), 3, y + ROLL_ROW - 3);
      }
    }

    // 音符：倚音画成细条，装饰音上方加记号
    score.tracks.forEach((track) => {
      const isActive = track.id === trackId;
      for (const n of track.notes) {
        if (n.pitch < 0) continue;
        if (n.pitch < lo || n.pitch > hi) continue;
        const d = draft && draft.id === n.id ? { ...n, start: draft.start, pitch: draft.pitch } : n;
        const x = KEY_GUTTER + d.start * zoom;
        const y = RULER_H + (hi - d.pitch) * ROLL_ROW;
        const w = n.grace ? 5 : Math.max(3, d.dur * zoom - 1);
        ctx.globalAlpha = isActive ? (n.grace ? 0.75 : 1) : 0.32;
        ctx.fillStyle = track.color;
        ctx.beginPath();
        const r = 2.5;
        ctx.roundRect(x, y + 1, w, ROLL_ROW - 2, r);
        ctx.fill();
        if (n.orn) {
          ctx.fillStyle = dark ? "#ffd9a0" : "#b06a00";
          ctx.font = "9px system-ui";
          ctx.fillText({ trill: "tr", mordent: "〜", turn: "↷" }[n.orn], x, y - 1);
        }
        if (selectedSet.has(n.id)) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    });
    ctx.globalAlpha = 1;

    // 播放头
    const px = KEY_GUTTER + beat * zoom;
    ctx.strokeStyle = "#34e8d2";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(px, RULER_H);
    ctx.lineTo(px, height);
    ctx.stroke();
  }, [score, trackId, selectedSet, beat, zoom, lo, hi, width, height, rows, totalBeats, barSpans, draft]);

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (py < RULER_H || px < KEY_GUTTER) return;
    const b = beatAt(px);
    const p = pitchAt(py);
    // 先做命中测试（倒序 = 后画的在上层）
    const track = score.tracks.find((t) => t.id === trackId);
    let hit: { id: string; start: number; pitch: number } | null = null;
    for (const n of track?.notes ?? []) {
      if (n.pitch < 0) continue;
      const x = KEY_GUTTER + n.start * zoom;
      const y = RULER_H + (hi - n.pitch) * ROLL_ROW;
      if (px >= x && px <= x + Math.max(3, n.dur * zoom - 1) && py >= y && py <= y + ROLL_ROW) {
        hit = { id: n.id, start: n.start, pitch: n.pitch };
      }
    }
    if (hit) {
      onSelect([hit.id]);
      dragRef.current = { id: hit.id, grabBeat: b, originStart: hit.start, originPitch: hit.pitch, moved: false };
      e.currentTarget.setPointerCapture(e.pointerId);
    } else {
      const snapped = Math.round(b / snap) * snap;
      onAddNote(snapped, p);
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const b = beatAt(e.clientX - rect.left);
    const p = pitchAt(e.clientY - rect.top);
    const deltaBeats = b - drag.grabBeat;
    const newStart = Math.max(0, Math.round((drag.originStart + deltaBeats) / snap) * snap);
    if (Math.abs(newStart - drag.originStart) > 1e-6 || p !== drag.originPitch) drag.moved = true;
    setDraft({ id: drag.id, start: newStart, pitch: Math.max(lo, Math.min(hi, p)) });
  };

  const onPointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    const d = draft;
    setDraft(null);
    if (!drag || !d || !drag.moved) return;
    onMoveNote(drag.id, d.start, d.pitch);
  };

  const track = score.tracks.find((t) => t.id === trackId);

  return (
    <div>
      <div className="mu-paper-head" style={{ marginBottom: 8 }}>
        <Space size={8}>
          <Tag color="geekblue">{track?.name ?? "未选轨道"}</Tag>
          <span style={{ fontSize: 12, opacity: 0.7 }}>
            在空白处点击加音，拖动音符改音高/位置（吸附 {snap === 0.25 ? "1/16" : `1/${Math.round(4 / snap)}`} 音符）
          </span>
        </Space>
        <Space size={6}>
          <span style={{ fontSize: 11, opacity: 0.6 }}>缩放</span>
          <Slider
            style={{ width: 120 }}
            min={28}
            max={160}
            value={zoom}
            onChange={setZoom}
            tooltip={{ formatter: (v) => `${v}px/拍` }}
          />
        </Space>
      </div>
      <div className="mu-roll-scroll" ref={wrapRef}>
        <canvas
          ref={canvasRef}
          style={{ display: "block", cursor: "crosshair" }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          aria-label="钢琴卷帘编辑器"
        />
      </div>
    </div>
  );
}

/* ============================================================== 混音台 */

export function MixerView({
  score,
  activeTrackId,
  onSelect,
  onUpdateTrack,
  onAddTrack,
  onRemoveTrack,
  playing,
  onTogglePlay,
}: {
  score: Score;
  activeTrackId: string;
  onSelect: (id: string) => void;
  onUpdateTrack: (id: string, patch: Partial<Omit<Track, "notes" | "id">>) => void;
  onAddTrack: (i: InstrumentId) => void;
  onRemoveTrack: (id: string) => void;
  playing: boolean;
  onTogglePlay: () => void;
}) {
  const [pendingRemove, setPendingRemove] = useState<string | null>(null);

  return (
    <div className="mu-paper">
      <div className="mu-paper-head">
        <span className="mu-score-title">混音台</span>
        <Space>
          <Select
            size="small"
            placeholder="添加轨道"
            style={{ width: 140 }}
            value={null}
            onChange={(v) => onAddTrack(String(v) as InstrumentId)}
            options={INSTRUMENTS.map((i) => ({ value: i.id, label: i.label }))}
          />
          <Button
            size="small"
            type={playing ? "default" : "primary"}
            icon={playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
            onClick={onTogglePlay}
          >
            {playing ? "暂停" : "试听"}
          </Button>
        </Space>
      </div>
      {score.tracks.length === 0 ? (
        <Empty description="还没有轨道" />
      ) : (
        score.tracks.map((t) => {
          const confirming = pendingRemove === t.id;
          return (
            <div
              key={t.id}
              className="mu-track"
              data-active={t.id === activeTrackId}
              style={{ cursor: "default", padding: "10px 12px" }}
              onClick={() => onSelect(t.id)}
            >
              <div className="mu-track-row" style={{ marginBottom: 6 }}>
                <span className="mu-dot" style={{ background: t.color }} />
                <span className="mu-track-name">{t.name}</span>
                <Tag style={{ marginInlineEnd: 0 }} color={t.mute ? "default" : "blue"}>
                  {gmLabel(t.program)}
                </Tag>
                <Tooltip title={t.solo ? "取消独奏" : "独奏"}>
                  <Button
                    size="small"
                    type={t.solo ? "primary" : "text"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateTrack(t.id, { solo: !t.solo });
                    }}
                    aria-label={`独奏 ${t.name}`}
                  >
                    S
                  </Button>
                </Tooltip>
                <Tooltip title={t.mute ? "取消静音" : "静音"}>
                  <Button
                    size="small"
                    type={t.mute ? "primary" : "text"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateTrack(t.id, { mute: !t.mute });
                    }}
                    aria-label={`静音 ${t.name}`}
                  >
                    M
                  </Button>
                </Tooltip>
                <Tooltip title={confirming ? "再点一次确认删除" : "删除轨道"}>
                  <Button
                    size="small"
                    danger
                    type={confirming ? "primary" : "text"}
                    icon={<DeleteOutlined />}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (confirming) {
                        onRemoveTrack(t.id);
                        setPendingRemove(null);
                      } else {
                        setPendingRemove(t.id);
                      }
                    }}
                    aria-label={`删除轨道 ${t.name}`}
                  />
                </Tooltip>
              </div>
              <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                <span style={{ fontSize: 11, color: "var(--mu-muted)", width: 34 }}>音量</span>
                <Slider
                  style={{ flex: 1, margin: 0 }}
                  min={0}
                  max={100}
                  value={Math.round(t.volume * 100)}
                  onChange={(v) => onUpdateTrack(t.id, { volume: v / 100 })}
                  tooltip={{ formatter: (v) => `${v}%` }}
                />
              </div>
              <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
                <span style={{ fontSize: 11, color: "var(--mu-muted)", width: 34 }}>声像</span>
                <Slider
                  style={{ flex: 1, margin: 0 }}
                  min={-100}
                  max={100}
                  value={Math.round(t.pan * 100)}
                  onChange={(v) => onUpdateTrack(t.id, { pan: v / 100 })}
                  tooltip={{ formatter: (v) => { const x = v ?? 0; return x === 0 ? "居中" : x < 0 ? `左 ${-x}%` : `右 ${x}%`; } }}
                />
              </div>
              {confirming && (
                <div style={{ fontSize: 11, color: "var(--mu-warm)", marginTop: 4 }}>
                  删除「{t.name}」会连同它的 {t.notes.length} 个音符一起消失，不能恢复（可撤销）。
                </div>
              )}
            </div>
          );
        })
      )}
      <div className="mu-hint" style={{ marginTop: 10 }}>
        有轨道独奏时其余轨道自动静音；删除是可撤销的，但推子与静音状态不进撤销栈。
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ 轨道列表 */

export function TrackList({
  score,
  activeTrackId,
  onSelect,
  onAdd,
}: {
  score: Score;
  activeTrackId: string;
  onSelect: (id: string) => void;
  onAdd: (i: InstrumentId) => void;
}) {
  const [adding, setAdding] = useState(false);
  const addRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!adding) return;
    const onDown = (e: MouseEvent) => {
      if (!addRef.current?.contains(e.target as Node)) setAdding(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAdding(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [adding]);

  return (
    <>
      <div className="mu-pane-head">
        <span className="mu-pane-title">轨道</span>
        <span className="mu-pane-count">{score.tracks.length} 轨</span>
      </div>
      <div className="mu-track-list">
        {score.tracks.map((t) => (
          <div
            key={t.id}
            className="mu-track"
            data-active={t.id === activeTrackId}
            onClick={() => onSelect(t.id)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") onSelect(t.id);
            }}
          >
            <div className="mu-track-row">
              <span className="mu-dot" style={{ background: t.color }} />
              <span className="mu-track-name">{t.name}</span>
              {t.mute && <Tag color="default">静音</Tag>}
              {t.solo && <Tag color="blue">独奏</Tag>}
            </div>
            <div className="mu-track-meta">
              {gmLabel(t.program)} · {t.notes.filter((n) => n.pitch >= 0).length} 音
            </div>
          </div>
        ))}
      </div>
      <div className="mu-add-wrap" ref={addRef}>
        {adding && (
          <div className="mu-add-pop" role="menu" aria-label="添加乐器">
            <div className="mu-add-pop-head">添加乐器</div>
            <div className="mu-add-pop-list">
              {INSTRUMENTS.map((i) => (
                <button
                  key={i.id}
                  type="button"
                  role="menuitem"
                  className="mu-add-item"
                  onClick={() => {
                    onAdd(i.id);
                    setAdding(false);
                  }}
                >
                  <span>{i.label}</span>
                  <PlusOutlined />
                </button>
              ))}
            </div>
          </div>
        )}
        <button
          type="button"
          className="mu-add-btn"
          aria-haspopup="menu"
          aria-expanded={adding}
          onClick={() => setAdding((v) => !v)}
        >
          <PlusOutlined />
          <span>添加乐器</span>
        </button>
      </div>
    </>
  );
}

/** 轨道混音小控件（左栏用） */
export function TrackMiniMix({ track, onChange }: { track: Track; onChange: (p: Partial<Track>) => void }) {
  return (
    <Space size={4} style={{ marginTop: 4 }}>
      <Switch size="small" checked={!track.mute} onChange={(v) => onChange({ mute: !v })} checkedChildren="响" unCheckedChildren="静" />
      <span style={{ fontSize: 11, color: "var(--mu-muted)" }}>{Math.round(track.volume * 100)}%</span>
    </Space>
  );
}
