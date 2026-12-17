/**
 * MusicXML 4.0（partwise）导出与导入。
 *
 * MusicXML 是这一行的通用语：导出去 MuseScore / Sibelius / Dorico 都能开，
 * 所以「能在别处接着改」这件事不用自己实现，交给格式互操作。
 * v2 全量协议在 XML 侧的对应物：
 *   变拍/转调 → attributes（逐小节）    变速 → direction/sound tempo
 *   反复 → barline/repeat              跳房子 → barline/ending
 *   曲式 → sound dacapo/dalsegno/tocoda/fine + words
 *   连音 → time-modification + notations/tuplet
 *   倚音 → grace                        装饰 → notations/ornaments
 *   圆滑线 → notations/slur             声部 → voice
 *   和弦记号 → harmony
 *
 * divisions = 12（四分音符 = 12）：16 分音符是 3、三连音是 4，两个都能整除，
 * 用 4 或 480 也能过，但 12 是能同时表示这两类的最小数。
 */

import {
  MusicError,
  measureTable,
  newNote,
  newTrack,
  trackColor,
  type ChordMark,
  type KeySig,
  type MeasureSpan,
  type Note,
  type Score,
  type Track,
} from "./model.ts";
import { splitAtBarlines, type Segment } from "./abc.ts";
import { instrumentSpec, spellPitch, type ChordQuality } from "./theory.ts";
import { child, children, escapeXml, find, numOf, parseXml, textOf } from "./xml.ts";

const DIVISIONS = 12;
const STEPS = ["C", "D", "E", "F", "G", "A", "B"];
const NATURAL_PC = [0, 2, 4, 5, 7, 9, 11];

/** 时值 → MusicXML 的 type 与附点 */
export function musicXmlType(dur: number): { type: string; dots: number } {
  const bases: [number, string][] = [
    [4, "whole"],
    [2, "half"],
    [1, "quarter"],
    [0.5, "eighth"],
    [0.25, "16th"],
    [0.125, "32nd"],
  ];
  for (const [base, type] of bases) {
    for (const dots of [0, 1, 2]) {
      const value = base * (2 - Math.pow(0.5, dots));
      if (Math.abs(value - dur) < 1e-6) return { type, dots };
    }
  }
  let best = { type: "quarter", diff: Infinity };
  for (const [base, type] of bases) {
    const diff = Math.abs(base - dur);
    if (diff < best.diff) best = { type, diff };
  }
  return { type: best.type, dots: 0 };
}

/** 和弦记号名 → (step, alter, kind)——kind 用 MusicXML 的受控词表 */
const KIND_TO_XML: Record<ChordQuality, string> = {
  maj: "major",
  min: "minor",
  dim: "diminished",
  aug: "augmented",
  sus2: "suspended-second",
  sus4: "suspended-fourth",
  "7": "dominant",
  maj7: "major-seventh",
  min7: "minor-seventh",
  m7b5: "half-diminished",
  dim7: "diminished-seventh",
  "6": "major-sixth",
  m6: "minor-sixth",
  add9: "major",
  "9": "dominant",
};
const XML_TO_KIND: Record<string, string> = {};
for (const [q, xml] of Object.entries(KIND_TO_XML)) {
  if (!(xml in XML_TO_KIND)) XML_TO_KIND[xml] = q;
}

export function parseChordName(name: string): { step: string; alter: number; quality: ChordQuality; suffix: string } | null {
  const m = /^([A-G])([#b]?)(.*)$/.exec(name.trim());
  if (!m) return null;
  const suffix = m[3];
  const QUALITIES: [string, ChordQuality][] = [
    ["maj7", "maj7"],
    ["min7", "min7"],
    ["m7", "min7"],
    ["m7b5", "m7b5"],
    ["dim7", "dim7"],
    ["sus2", "sus2"],
    ["sus4", "sus4"],
    ["add9", "add9"],
    ["min", "min"],
    ["maj", "maj"],
    ["m", "min"],
    ["dim", "dim"],
    ["aug", "aug"],
    ["6", "6"],
    ["m6", "m6"],
    ["9", "9"],
    ["7", "7"],
    ["", "maj"],
  ];
  const q = QUALITIES.find(([s]) => suffix === s);
  if (!q) return null;
  return { step: m[1], alter: m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0, quality: q[1], suffix };
}

function clefXml(clef: Track["clef"], staffNumber?: number): string {
  const inner =
    clef === "bass"
      ? "<sign>F</sign><line>4</line>"
      : clef === "alto"
        ? "<sign>C</sign><line>3</line>"
        : "<sign>G</sign><line>2</line>";
  return `<clef${staffNumber ? ` number="${staffNumber}"` : ""}>${inner}</clef>`;
}

function graceXml(notes: Note[], key: KeySig, voice: number): string {
  const out: string[] = [];
  for (const n of notes) {
    const sp = spellPitch(n.pitch, key);
    out.push(
      [
        '<note><grace slash="yes"/>',
        `<pitch><step>${sp.step}</step>${sp.alter !== 0 ? `<alter>${sp.alter}</alter>` : ""}<octave>${sp.octave}</octave></pitch>`,
        `<voice>${voice}</voice>`,
        "</note>",
      ].join(""),
    );
  }
  return out.join("");
}

function notationsXml(n: Note, tuplet: "start" | "stop" | null, slurMark: "start" | "stop" | "both" | undefined): string {
  const parts: string[] = [];
  if (n.slur && slurMark) {
    const marks = slurMark === "both" ? ["start", "stop"] : [slurMark];
    for (const m of marks) parts.push(`<slur type="${m}" number="1"/>`);
  }
  if (tuplet) parts.push(`<tuplet type="${tuplet}" number="1" bracket="yes"/>`);
  if (n.orn) {
    const om: Record<string, string> = { trill: "trill-mark", mordent: "mordent", turn: "turn" };
    parts.push(`<ornaments><${om[n.orn]}/></ornaments>`);
  }
  if (n.art) {
    const artMap: Record<string, string> = {
      staccato: "staccato",
      accent: "accent",
      tenuto: "tenuto",
      fermata: "fermata",
    };
    parts.push(`<articulations><${artMap[n.art]}/></articulations>`);
  }
  return parts.length > 0 ? `<notations>${parts.join("")}</notations>` : "";
}

function noteXml(
  notes: Note[],
  opts: {
    staff?: number;
    voice: number;
    key: KeySig;
    tuplet: "start" | "stop" | null;
    slurMark: "start" | "stop" | "both" | undefined;
    isChordHead: boolean;
  },
): string {
  const head = notes[0];
  const { type, dots } = musicXmlType(head.dur);
  const durs = Math.max(1, Math.round(head.dur * DIVISIONS));
  const body: string[] = [];
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const parts: string[] = [];
    if (i > 0) parts.push("<chord/>");
    const sp = spellPitch(n.pitch, opts.key);
    parts.push(
      `<pitch><step>${sp.step}</step>${sp.alter !== 0 ? `<alter>${sp.alter}</alter>` : ""}<octave>${sp.octave}</octave></pitch>`,
    );
    parts.push(`<duration>${durs}</duration>`);
    if (n.tie) {
      parts.push('<tie type="start"/>');
    }
    parts.push(`<voice>${opts.voice}</voice>`);
    parts.push(`<type>${type}</type>`);
    for (let d = 0; d < dots; d++) parts.push("<dot/>");
    if (n.tuplet) {
      parts.push(
        `<time-modification><actual-notes>${n.tuplet[0]}</actual-notes><normal-notes>${n.tuplet[1]}</normal-notes></time-modification>`,
      );
    }
    if (opts.staff) parts.push(`<staff>${opts.staff}</staff>`);
    const nots = i === 0 ? notationsXml(n, opts.tuplet, opts.slurMark) : "";
    if (nots) parts.push(nots);
    if (n.lyric) parts.push(`<lyric><syllabic>single</syllabic><text>${escapeXml(n.lyric)}</text></lyric>`);
    body.push(`<note>${parts.join("")}</note>`);
  }
  void opts.isChordHead;
  return body.join("");
}

function restXml(dur: number, voice: number, staff?: number): string {
  const { type, dots } = musicXmlType(dur);
  const durs = Math.max(1, Math.round(dur * DIVISIONS));
  const parts = [
    "<rest/>",
    `<duration>${durs}</duration>`,
    `<voice>${voice}</voice>`,
    `<type>${type}</type>`,
    ...Array.from({ length: dots }, () => "<dot/>"),
    ...(staff ? [`<staff>${staff}</staff>`] : []),
  ];
  return `<note>${parts.join("")}</note>`;
}

/** 单条「时间线」的小节内容：按自己的音符走，空隙补休止 */
function staffMeasureXml(
  segs: Segment[],
  graces: Note[],
  harmonies: ChordMark[],
  bar: MeasureSpan,
  voice: number,
  staff: number | undefined,
  tupletMarks: Map<Segment, "start" | "stop" | null>,
  slurMarkOf: (n: Note | undefined) => "start" | "stop" | "both" | undefined,
): string {
  const out: string[] = [];
  let cursor = bar.start;
  const emitGraces = (until: number): void => {
    const pending = graces.filter((g) => g.start >= cursor - 1e-6 && g.start <= until + 1e-6);
    if (pending.length > 0) out.push(graceXml(pending, bar.key, voice));
  };
  const emitHarmonies = (until: number): void => {
    for (const c of harmonies) {
      if (c.beat >= cursor - 1e-6 && c.beat <= until + 1e-6) {
        const parsed = parseChordName(c.name);
        if (parsed) {
          out.push(
            [
              "<harmony>",
              `<root><root-step>${parsed.step}</root-step>${parsed.alter !== 0 ? `<root-alter>${parsed.alter}</root-alter>` : ""}</root>`,
              `<kind text="${escapeXml(c.name)}">${KIND_TO_XML[parsed.quality]}</kind>`,
              "</harmony>",
            ].join(""),
          );
        }
      }
    }
  };
  for (const seg of segs) {
    if (seg.start > cursor + 1e-6) {
      emitGraces(seg.start);
      emitHarmonies(seg.start);
      out.push(restXml(seg.start - cursor, voice, staff));
      cursor = seg.start;
    } else {
      emitGraces(seg.start);
      emitHarmonies(seg.start);
    }
    const sounding = seg.notes.filter((n) => n.pitch >= 0);
    if (sounding.length === 0) {
      out.push(restXml(seg.dur, voice, staff));
    } else {
      out.push(
        noteXml(sounding, {
          staff,
          voice,
          key: bar.key,
          tuplet: tupletMarks.get(seg) ?? null,
          slurMark: slurMarkOf(sounding[0]),
          isChordHead: true,
        }),
      );
    }
    cursor = seg.start + seg.dur;
  }
  emitGraces(bar.end);
  if (cursor < bar.end - 1e-6) out.push(restXml(bar.end - cursor, voice, staff));
  return out.join("");
}

/** 连音组标注：同比例连续段的头尾标 start/stop（abcjs/MuseScore 都按这个画括号） */
function tupletMarksFor(segs: Segment[]): Map<Segment, "start" | "stop" | null> {
  const marks = new Map<Segment, "start" | "stop" | null>();
  let i = 0;
  while (i < segs.length) {
    const tp = segs[i].notes[0]?.tuplet;
    if (!tp) {
      marks.set(segs[i], null);
      i++;
      continue;
    }
    let j = i;
    while (j < segs.length) {
      const t = segs[j].notes[0]?.tuplet;
      if (!t || t[0] !== tp[0] || t[1] !== tp[1]) break;
      j++;
    }
    for (let k = i; k < j; k++) {
      marks.set(segs[k], k === i ? "start" : k === j - 1 ? "stop" : null);
    }
    i = j;
  }
  return marks;
}

function partXml(score: Score, track: Track, index: number): string {
  const bars = measureTable(score);
  const grand = track.clef === "grand";
  const sounding = track.notes.filter((n) => !n.grace);
  const graces = track.notes.filter((n) => n.grace && n.pitch >= 0);
  const segs = splitAtBarlines(sounding, bars.map((b) => b.start));
  // 圆滑线 start/stop：同 id 按时间排序，首尾打标（按 note.id 查，切小节后的副本也要能查到）
  const slurMarksById = new Map<string, "start" | "stop" | "both">();
  const bySlur = new Map<string, Note[]>();
  for (const n of [...track.notes].filter((n) => n.slur).sort((a, b) => a.start - b.start || a.pitch - b.pitch)) {
    const arr = bySlur.get(n.slur!) ?? [];
    arr.push(n);
    bySlur.set(n.slur!, arr);
  }
  for (const arr of bySlur.values()) {
    if (arr.length < 2) continue;
    const first = arr[0];
    const last = arr[arr.length - 1];
    slurMarksById.set(first.id, "start");
    slurMarksById.set(last.id, first === last ? "both" : slurMarksById.has(last.id) ? "both" : "stop");
  }
  const slurMarkOf = (n: Note | undefined): "start" | "stop" | "both" | undefined =>
    n ? slurMarksById.get(n.id) : undefined;
  const measures: string[] = [];
  for (const bar of bars) {
    const inBar = segs.filter((s) => s.start >= bar.start - 1e-6 && s.start < bar.end - 1e-6);
    const barGraces = graces.filter((g) => g.start >= bar.start - 1e-6 && g.start < bar.end - 1e-6);
    const barChords = (score.chords ?? []).filter((c) => c.beat >= bar.start - 1e-6 && c.beat < bar.end - 1e-6);
    const tupletMarks = tupletMarksFor(inBar);
    const pieces: string[] = [];
    const firstBar = bar.index === 0;
    const keyChange = (score.sigChanges ?? []).find((c) => Math.abs(c.beat - bar.start) < 1e-6 && c.key);
    const timeChange = (score.sigChanges ?? []).find((c) => Math.abs(c.beat - bar.start) < 1e-6 && c.time);
    if (firstBar || keyChange || timeChange) {
      const keyXml = keyChange?.key ?? (firstBar ? score.key : null);
      const timeXml = timeChange?.time ?? (firstBar ? score.time : null);
      pieces.push(
        [
          "<attributes>",
          ...(firstBar ? [`<divisions>${DIVISIONS}</divisions>`] : []),
          ...(keyXml
            ? [`<key><fifths>${fifthsOf(keyXml)}</fifths><mode>${keyXml.mode}</mode></key>`]
            : []),
          ...(timeXml ? [`<time><beats>${timeXml[0]}</beats><beat-type>${timeXml[1]}</beat-type></time>`] : []),
          ...(firstBar && grand ? ["<staves>2</staves>"] : []),
          ...(firstBar
            ? grand
              ? clefXml("treble", 1) + clefXml("bass", 2)
              : clefXml(track.clef)
            : []),
          "</attributes>",
        ].join(""),
      );
    }
    for (const t of score.tempoMap ?? []) {
      if (Math.abs(t.beat - bar.start) < 1e-6) {
        pieces.push(
          `<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${t.bpm}</per-minute></metronome></direction-type><sound tempo="${t.bpm}"/></direction>`,
        );
      }
    }
    // 曲式记号（只在第一件乐器上写一遍，多 part 重复会变成 MuseScore 里的重复记号）
    if (index === 0) {
      for (const j of score.jumps ?? []) {
        if (j.bar !== bar.index) continue;
        const map: Record<string, [string, string]> = {
          dc: ["D.C.", '<sound dacapo="yes"/>'],
          dcCoda: ["D.C. al Coda", '<sound dacapo="yes" tocoda="Coda"/>'],
          ds: ["D.S.", '<sound dalsegno="yes"/>'],
          dsCoda: ["D.S. al Coda", '<sound dalsegno="yes" tocoda="Coda"/>'],
          fine: ["Fine", '<sound fine="Fine"/>'],
        };
        const [word, sound] = map[j.kind];
        pieces.push(
          `<direction placement="above"><direction-type><words>${word}</words></direction-type>${sound}</direction>`,
        );
      }
      for (const m of score.markers ?? []) {
        if (m.bar !== bar.index) continue;
        const word = { segno: "Segno", coda: "Coda", toCoda: "To Coda" }[m.kind];
        const sound =
          m.kind === "segno" ? '<sound segno="Segno"/>' : m.kind === "toCoda" ? '<sound tocoda="Coda"/>' : '<sound coda="Coda"/>';
        pieces.push(
          `<direction placement="above"><direction-type><words>${word}</words></direction-type>${sound}</direction>`,
        );
      }
    }
    if (firstBar) {
      pieces.push(
        `<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${Math.round(
          score.tempo,
        )}</per-minute></metronome></direction-type><sound tempo="${Math.round(score.tempo)}"/></direction>`,
      );
    }
    if (grand) {
      const upper = inBar.filter((s) => avgPitch(s) >= 60);
      const lower = inBar.filter((s) => avgPitch(s) < 60);
      const upperMarks = tupletMarksFor(upper);
      const lowerMarks = tupletMarksFor(lower);
      pieces.push(staffMeasureXml(upper, barGraces.filter((g) => g.pitch >= 60), barChords, bar, 1, 1, upperMarks, slurMarkOf));
      pieces.push(`<backup><duration>${Math.round((bar.end - bar.start) * DIVISIONS)}</duration></backup>`);
      pieces.push(staffMeasureXml(lower, barGraces.filter((g) => g.pitch < 60), [], bar, 2, 2, lowerMarks, slurMarkOf));
    } else {
      pieces.push(staffMeasureXml(inBar, barGraces, index === 0 ? barChords : [], bar, 1, undefined, tupletMarks, slurMarkOf));
    }
    // 小节线：反复与跳房子（也是只写在第一件乐器上）
    let barline = "";
    if (index === 0) {
      const starts = (score.repeats ?? []).some((r) => r.startBar === bar.index + (bar.index === 0 ? 0 : 1));
      const ends = (score.repeats ?? []).filter((r) => r.endBar === bar.index);
      const voltaStart = (score.voltas ?? []).find((v) => v.startBar === bar.index);
      const voltaEnd = (score.voltas ?? []).find((v) => v.endBar === bar.index);
      if (starts) barline += `<barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>`;
      if (voltaStart) {
        barline += `<barline location="left"><ending number="${voltaStart.numbers.join(",")}" type="start"/></barline>`;
      }
      if (voltaEnd) {
        barline += `<barline location="right"><ending number="${voltaEnd.numbers.join(",")}" type="stop"/></barline>`;
      }
      if (ends.length > 0) {
        const maxTimes = Math.max(...ends.map((r) => r.count));
        barline += `<barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward" times="${maxTimes}"/></barline>`;
      } else if (bar.index === bars.length - 1) {
        barline += `<barline location="right"><bar-style>light-heavy</bar-style></barline>`;
      }
    } else if (bar.index === bars.length - 1) {
      barline += `<barline location="right"><bar-style>light-heavy</bar-style></barline>`;
    }
    measures.push(`<measure number="${bar.index + 1}">${pieces.join("")}${barline}</measure>`);
  }
  return [`<part id="P${index + 1}">`, measures.join(""), "</part>"].join("");
}

function avgPitch(seg: Segment): number {
  const p = seg.notes.filter((n) => n.pitch >= 0);
  if (p.length === 0) return 60;
  return p.reduce((a, n) => a + n.pitch, 0) / p.length;
}

const FIFTHS_BY_TONIC_MAJOR: Record<number, number> = {
  0: 0,
  7: 1,
  2: 2,
  9: 3,
  4: 4,
  11: 5,
  6: 6,
  1: -5,
  5: -1,
  10: -2,
  3: -3,
  8: -4,
};

function fifthsOf(key: KeySig): number {
  const majorTonic = key.mode === "major" ? key.tonic : (key.tonic + 3) % 12;
  return FIFTHS_BY_TONIC_MAJOR[majorTonic] ?? 0;
}

/** Score → MusicXML 文本 */
export function toMusicXml(score: Score): string {
  const partList = score.tracks
    .map((t, i) => {
      const spec = instrumentSpec(t.instrument);
      const channel = t.instrument === "drums" ? 10 : (i % 15) + 1 + (i % 15 >= 9 ? 1 : 0);
      return [
        `<score-part id="P${i + 1}">`,
        `<part-name>${escapeXml(t.name)}</part-name>`,
        `<score-instrument id="P${i + 1}-I1"><instrument-name>${escapeXml(spec.label)}</instrument-name></score-instrument>`,
        `<midi-instrument id="P${i + 1}-I1"><midi-channel>${channel}</midi-channel><midi-program>${
          t.program + 1
        }</midi-program><volume>${Math.round(t.volume * 100)}</volume><pan>${
          Math.round(t.pan * 90)
        }</pan></midi-instrument>`,
        "</score-part>",
      ].join("");
    })
    .join("");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
    '<score-partwise version="4.0">',
    `<work><work-title>${escapeXml(score.title)}</work-title></work>`,
    `<identification><creator type="composer">${escapeXml(score.composer ?? "")}</creator><encoding><software>MuseLab</software><encoding-date>${new Date().toISOString().slice(
      0,
      10,
    )}</encoding-date></encoding></identification>`,
    `<part-list>${partList}</part-list>`,
    ...score.tracks.map((t, i) => partXml(score, t, i)),
    "</score-partwise>",
    "",
  ].join("\n");
}

/* ================================================================ 导入 */

const TONIC_BY_FIFTHS: Record<number, number> = {
  0: 0,
  1: 7,
  2: 2,
  3: 9,
  4: 4,
  5: 11,
  6: 6,
  7: 1,
  [-1]: 5,
  [-2]: 10,
  [-3]: 3,
  [-4]: 8,
  [-5]: 1,
  [-6]: 6,
  [-7]: 11,
};

interface ImportCtx {
  divisions: number;
  key: KeySig;
  time: [number, number];
  tempo: number;
}

/** MusicXML → Score（v2：含变拍/转调/变速/反复/跳房子/连音/倚音/装饰/圆滑线/和弦记号） */
export function fromMusicXml(text: string): { score: Score; warnings: string[] } {
  const warnings: string[] = [];
  const root = parseXml(text);
  const scoreEl = find(root, "score-partwise") ?? find(root, "score-timewise");
  if (!scoreEl) throw new MusicError("这不是 MusicXML 文件（找不到 score-partwise）");
  if (scoreEl.tag === "score-timewise") throw new MusicError("本版不支持 score-timewise，请另存为 partwise");

  const ctx: ImportCtx = { divisions: 1, key: { tonic: 0, mode: "major" }, time: [4, 4], tempo: 88 };
  const title =
    textOf(find(scoreEl, "work"), "work-title") ??
    textOf(scoreEl, "movement-title") ??
    "导入的 MusicXML";
  const composer = (() => {
    const id = find(scoreEl, "identification");
    const creators = children(id, "creator");
    const c = creators.find((x) => x.attrs.type === "composer") ?? creators[0];
    return c?.text.trim() ?? "";
  })();

  const partEls = children(scoreEl, "part");
  if (partEls.length === 0) throw new MusicError("MusicXML 里没有 part");
  const partNames = new Map<string, string>();
  const partList = find(scoreEl, "part-list");
  for (const sp of children(partList, "score-part")) {
    const id = sp.attrs.id;
    const name = textOf(sp, "part-name") ?? id;
    if (id) partNames.set(id, name);
  }
  const programs = new Map<string, number>();
  for (const sp of children(partList, "score-part")) {
    const id = sp.attrs.id;
    const prog = numOf(find(sp, "midi-instrument"), "midi-program");
    if (id && prog !== undefined) programs.set(id, prog - 1);
  }

  const tracks: Track[] = [];
  const v2 = {
    tempoMap: [] as { beat: number; bpm: number }[],
    sigChanges: [] as { beat: number; time?: [number, number]; key?: KeySig }[],
    chords: [] as { beat: number; name: string }[],
    repeats: [] as { startBar: number; endBar: number; count: number }[],
    voltas: [] as { startBar: number; endBar: number; numbers: number[] }[],
    jumps: [] as { bar: number; kind: "dc" | "dcCoda" | "ds" | "dsCoda" | "fine" }[],
    markers: [] as { bar: number; kind: "segno" | "coda" | "toCoda" }[],
  };
  let initialKey: KeySig | null = null;
  let initialTime: [number, number] | null = null;

  partEls.forEach((partEl, pi) => {
    const isLead = pi === 0;
    const notes: Note[] = [];
    let cursor = 0;
    let barStartBeat = 0;
    let barIndex = 0;
    let lastStart = 0;
    const slurOpen = new Map<number, { id: string; note: Note }>();
    let slurSeq = 0;
    const barLen = (): number => (ctx.time[0] * 4) / ctx.time[1];
    let voltaOpen: { startBar: number; numbers: number[] } | null = null;
    let repeatOpen: number | null = null;

    for (const measureEl of children(partEl, "measure")) {
      cursor = barStartBeat;
      const measureBeat = barStartBeat;
      let barDuration = barLen();
      for (const el of measureEl.children) {
        if (el.tag === "attributes") {
          const div = numOf(el, "divisions");
          if (div && div > 0) ctx.divisions = div;
          const keyEl = child(el, "key");
          const fifths = numOf(keyEl, "fifths");
          if (fifths !== undefined) {
            const mode = textOf(keyEl, "mode") === "minor" ? "minor" : "major";
            const tonic = TONIC_BY_FIFTHS[fifths] ?? 0;
            const k: KeySig = { tonic: mode === "minor" ? (tonic + 9) % 12 : tonic, mode };
            if (isLead) {
              if (initialKey === null) initialKey = k;
              else v2.sigChanges.push({ beat: Math.round(measureBeat * 1000) / 1000, key: k });
            }
            ctx.key = k;
          }
          const timeEl = child(el, "time");
          const beats = numOf(timeEl, "beats");
          const beatType = numOf(timeEl, "beat-type");
          if (beats && beatType) {
            const t: [number, number] = [beats, beatType];
            if (isLead) {
              if (initialTime === null) initialTime = t;
              else v2.sigChanges.push({ beat: Math.round(measureBeat * 1000) / 1000, time: t });
            }
            ctx.time = t;
            barDuration = (t[0] * 4) / t[1];
          }
          continue;
        }
        if (el.tag === "direction") {
          const sound = el.children.find((c) => c.tag === "sound") ?? find(el, "sound");
          const t = sound ? Number(sound.attrs.tempo) : NaN;
          if (Number.isFinite(t) && t > 0) {
            if (isLead) {
              if (measureBeat === 0 && cursor === 0 && v2.tempoMap.length === 0) ctx.tempo = t;
              else v2.tempoMap.push({ beat: Math.round(cursor * 1000) / 1000, bpm: t });
            }
            ctx.tempo = t;
          }
          const perMinute = numOf(el, "per-minute");
          if (perMinute && perMinute > 0) {
            if (isLead) {
              if (measureBeat === 0 && cursor === 0 && v2.tempoMap.length === 0) ctx.tempo = perMinute;
              else v2.tempoMap.push({ beat: Math.round(cursor * 1000) / 1000, bpm: perMinute });
            }
          }
          if (isLead && sound) {
            const a = sound.attrs;
            const hasTocoda = "tocoda" in a;
            if (a.dacapo) v2.jumps.push({ bar: barIndex, kind: hasTocoda ? "dcCoda" : "dc" });
            if (a.dalsegno) v2.jumps.push({ bar: barIndex, kind: hasTocoda ? "dsCoda" : "ds" });
            if (a.fine) v2.jumps.push({ bar: barIndex, kind: "fine" });
            if (a.segno) v2.markers.push({ bar: barIndex, kind: "segno" });
            if (a.coda) v2.markers.push({ bar: barIndex, kind: "coda" });
            if (hasTocoda && !a.dacapo && !a.dalsegno) v2.markers.push({ bar: barIndex, kind: "toCoda" });
          }
          continue;
        }
        if (el.tag === "harmony") {
          if (isLead) {
            const step = textOf(find(el, "root"), "root-step");
            const alter = numOf(find(el, "root"), "root-alter") ?? 0;
            const kind = textOf(el, "kind") ?? "major";
            if (step) {
              const q = XML_TO_KIND[kind] ?? "maj";
              const suffix =
                { maj: "", min: "m", dim: "dim", aug: "aug", sus2: "sus2", sus4: "sus4", "7": "7", maj7: "maj7", min7: "m7", m7b5: "m7b5", dim7: "dim7", "6": "6", m6: "m6", add9: "add9", "9": "9" }[q] ?? "";
              v2.chords.push({
                beat: Math.round(cursor * 1000) / 1000,
                name: `${step}${alter === 1 ? "#" : alter === -1 ? "b" : ""}${suffix}`.slice(0, 16),
              });
            }
          }
          continue;
        }
        if (el.tag === "barline") {
          if (!isLead) continue;
          const repeat = child(el, "repeat");
          const ending = child(el, "ending");
          const location = el.attrs.location ?? "";
          if (repeat && location === "left" && repeat.attrs.direction === "forward") {
            repeatOpen = barIndex;
          }
          if (repeat && location === "right" && repeat.attrs.direction === "backward") {
            const count = Math.max(2, Math.min(8, Number(repeat.attrs.times ?? "2") || 2));
            v2.repeats.push({ startBar: repeatOpen ?? 0, endBar: barIndex, count });
            repeatOpen = null;
          }
          if (ending) {
            const type = ending.attrs.type;
            const numbers = (ending.attrs.number ?? "1")
              .split(",")
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n) && n >= 1);
            if (type === "start") voltaOpen = { startBar: barIndex, numbers };
            else if (voltaOpen) {
              v2.voltas.push({ startBar: voltaOpen.startBar, endBar: barIndex, numbers: voltaOpen.numbers });
              voltaOpen = null;
            }
          }
          continue;
        }
        if (el.tag === "backup") {
          const d = numOf(el, "duration") ?? 0;
          cursor = Math.max(barStartBeat, cursor - d / ctx.divisions);
          continue;
        }
        if (el.tag === "forward") {
          const d = numOf(el, "duration") ?? 0;
          cursor += d / ctx.divisions;
          continue;
        }
        if (el.tag !== "note") continue;
        const voiceNum = numOf(el, "voice");
        const timeMod = child(el, "time-modification");
        const tuplet: [number, number] | undefined = timeMod
          ? [numOf(timeMod, "actual-notes") ?? 3, numOf(timeMod, "normal-notes") ?? 2]
          : undefined;
        const nots = child(el, "notations");
        const ornEl = nots
          ? (child(nots, "ornaments")?.children.find((c) => c.tag === "trill-mark") ? "trill" : undefined) ??
            (child(nots, "ornaments")?.children.some((c) => c.tag === "mordent") ? "mordent" : undefined) ??
            (child(nots, "ornaments")?.children.some((c) => c.tag === "turn") ? "turn" : undefined)
          : undefined;
        const slurEl = nots?.children.find((c) => c.tag === "slur");

        if (child(el, "grace")) {
          const pitchEl = child(el, "pitch");
          if (pitchEl) {
            const step = textOf(pitchEl, "step") ?? "C";
            const alter = numOf(pitchEl, "alter") ?? 0;
            const octave = numOf(pitchEl, "octave") ?? 4;
            const pitch = (octave + 1) * 12 + (NATURAL_PC[Math.max(0, STEPS.indexOf(step))] ?? 0) + alter;
            notes.push(newNote({ start: cursor, dur: 0.25, pitch: Math.max(0, Math.min(127, pitch)), vel: 64, grace: true }));
          }
          continue;
        }
        const durDiv = numOf(el, "duration") ?? 0;
        const dur = durDiv / ctx.divisions;
        const isChord = child(el, "chord") !== undefined;
        const start = isChord ? lastStart : cursor;
        if (!isChord) lastStart = start;
        const rest = child(el, "rest") !== undefined;
        const pitchEl = child(el, "pitch");
        if (rest || !pitchEl) {
          if (!isChord) {
            const rn = newNote({ start, dur: Math.max(dur, 1 / 16), pitch: -1, vel: 1 });
            if (tuplet) rn.tuplet = tuplet;
            if (voiceNum && voiceNum >= 1 && voiceNum <= 4) rn.voice = voiceNum;
            notes.push(rn);
            cursor = start + dur;
          }
          continue;
        }
        const step = textOf(pitchEl, "step") ?? "C";
        const alter = numOf(pitchEl, "alter") ?? 0;
        const octave = numOf(pitchEl, "octave") ?? 4;
        const base = NATURAL_PC[Math.max(0, STEPS.indexOf(step))] ?? 0;
        const pitch = (octave + 1) * 12 + base + alter;
        const vel = numOf(el, "velocity") ?? 88;
        const note = newNote({
          start,
          dur: Math.max(dur, 1 / 16),
          pitch: Math.max(0, Math.min(127, pitch)),
          vel: Math.max(1, Math.min(127, Math.round(vel))),
          ...(tuplet ? { tuplet } : {}),
          ...(ornEl ? { orn: ornEl } : {}),
        });
        if (voiceNum && voiceNum >= 1 && voiceNum <= 4) note.voice = voiceNum;
        if (el.children.some((c) => c.tag === "tie" && c.attrs.type === "start")) note.tie = true;
        if (slurEl) {
          const type = slurEl.attrs.type;
          const n = Number(slurEl.attrs.number ?? "1");
          if (type === "start") {
            const id = `s${slurSeq++}`;
            note.slur = id;
            slurOpen.set(n, { id, note });
          } else if (type === "stop") {
            const open = slurOpen.get(n);
            if (open) {
              if (open.note !== note) {
                open.note.slur = open.id;
                note.slur = open.id;
              } else {
                delete note.slur;
              }
              slurOpen.delete(n);
            }
          }
        }
        const lyricText = find(el, "text")?.text.trim();
        if (lyricText) note.lyric = lyricText;
        notes.push(note);
        if (!isChord) cursor = start + dur;
      }
      barStartBeat += barDuration;
      barIndex += 1;
    }
    const id = partEl.attrs.id ?? `P${pi + 1}`;
    const program = programs.get(id) ?? 0;
    const guess = guessFamily(program);
    tracks.push(
      newTrack({
        name: partNames.get(id) ?? `声部 ${pi + 1}`,
        instrument: guess,
        program,
        clef: pi === 0 ? "grand" : guess === "bass" ? "bass" : "treble",
        color: trackColor(pi),
        notes,
      }),
    );
  });

  const nonEmpty = tracks.filter((t) => t.notes.some((n) => n.pitch >= 0));
  if (nonEmpty.length === 0) throw new MusicError("MusicXML 里没有可读的音符");

  return {
    score: {
      v: 2,
      title,
      ...(composer ? { composer } : {}),
      key: initialKey ?? ctx.key,
      time: initialTime ?? ctx.time,
      tempo: Math.min(300, Math.max(20, Math.round(ctx.tempo))),
      tracks: nonEmpty,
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

/** program → 合成族（与 midi.ts 的 guessInstrument 同一套边界） */
function guessFamily(program: number): Track["instrument"] {
  if (program <= 3) return "piano";
  if (program <= 7) return "epiano";
  if (program <= 15) return "epiano";
  if (program <= 23) return "organ";
  if (program <= 31) return "guitar";
  if (program <= 39) return "bass";
  if (program <= 47) return "strings";
  if (program <= 55) return "strings";
  if (program <= 63) return "brass";
  if (program <= 79) return "reed";
  if (program <= 87) return "synth";
  return "pad";
}
