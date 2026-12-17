/**
 * v2 全量协议专项测试：变速/变拍/曲式展开/装饰音/GM 表/导入导出通道。
 *
 * 与 core.test.ts 的分工：那边盯 v1 基础语义没被改坏，这边盯 v2 新增的
 * 表达力——每一项都是"写进 IR → 展开或导出 → 读回，值还在"的闭环断言。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  measureTable,
  newNote,
  newTrack,
  parseScore,
  serializeScore,
  type Note,
  type Score,
} from "../src/core/model.ts";
import { beatToSecFn, expandForPlayback, playbackPipeline, playableEvents, secToBeatFn } from "../src/core/arrange.ts";
import { GM_INSTRUMENTS, familyInstrument, gmLabel, gmSelectOptions, isPercussionProgram } from "../src/core/gm.ts";
import { fromMusicXml, toMusicXml } from "../src/core/musicxml.ts";
import { fromMidiBytes, toMidiBytes } from "../src/core/midi.ts";
import { parseAbc, toAbc } from "../src/core/abc.ts";

function mkScore(patch: Partial<Score> = {}): Score {
  const pitches = [60, 62, 64, 65, 67, 69, 71, 72, 74, 76, 77, 79, 81, 79, 77, 76];
  return {
    v: 2,
    title: "v2 测试",
    key: { tonic: 0, mode: "major" },
    time: [4, 4],
    tempo: 100,
    tracks: [
      newTrack({
        name: "主旋律",
        notes: pitches.map((p, i) => newNote({ start: i, dur: 1, pitch: p })),
      }),
    ],
    ...patch,
  };
}

test("v2：measureTable 按变拍点展开小节", () => {
  const s = mkScore({ sigChanges: [{ beat: 4, time: [3, 4] }] });
  const bars = measureTable(s);
  assert.deepEqual(
    bars.map((b) => [b.start, b.end]),
    [
      [0, 4],
      [4, 7],
      [7, 10],
      [10, 13],
      [13, 16],
    ],
    "4/4 一小节 + 3/4 四小节（scoreEnd=16）",
  );
  assert.equal(bars[1].time[0], 3, "第 2 小节起是 3/4");
  assert.equal(bars[0].time[0], 4, "第 1 小节仍是 4/4");
});

test("v2：measureTable 越过曲末的变拍点也生成小节", () => {
  const s = mkScore({ sigChanges: [{ beat: 12, time: [6, 8] }] });
  const bars = measureTable(s);
  assert.ok(bars.length >= 4, `变拍点在 12 拍处，表应有 4 小节以上（实际 ${bars.length}）`);
  const hit = bars.find((b) => b.start === 12);
  assert.ok(hit, "变拍小节存在");
  assert.deepEqual(hit?.time, [6, 8]);
});

test("v2：序列化 roundtrip 不丢任何 v2 字段", () => {
  const s = mkScore({
    tempoMap: [{ beat: 4, bpm: 140 }],
    sigChanges: [{ beat: 4, time: [3, 4], key: { tonic: 2, mode: "minor" } }],
    chords: [{ beat: 0, name: "C" }],
    repeats: [{ startBar: 0, endBar: 1, count: 3 }],
    voltas: [{ startBar: 1, endBar: 1, numbers: [2] }],
    jumps: [{ bar: 3, kind: "dcCoda" }],
    markers: [{ bar: 0, kind: "segno" }],
    tracks: [
      newTrack({
        name: "全记号",
        notes: [
          { ...newNote({ start: 0, dur: 0.25, pitch: 60 }), grace: true, voice: 2 },
          { ...newNote({ start: 1, dur: 1 / 3, pitch: 62 }), tuplet: [3, 2], orn: "trill", slur: "s1" },
        ],
      }),
    ],
  });
  const back = parseScore(JSON.parse(serializeScore(s)));
  assert.deepEqual(back.tempoMap, s.tempoMap);
  assert.deepEqual(back.sigChanges, s.sigChanges);
  assert.deepEqual(back.chords, s.chords);
  assert.deepEqual(back.repeats, s.repeats);
  assert.deepEqual(back.voltas, s.voltas);
  assert.deepEqual(back.jumps, s.jumps);
  assert.deepEqual(back.markers, s.markers);
  const n0 = back.tracks[0].notes[0];
  const n1 = back.tracks[0].notes[1];
  assert.equal(n0.grace, true);
  assert.equal(n0.voice, 2);
  assert.deepEqual(n1.tuplet, [3, 2]);
  assert.equal(n1.orn, "trill");
  assert.equal(n1.slur, "s1");
});

test("v2：反复展开（1-4 小节 ×2 → 演奏 12 小节，音符复制平移）", () => {
  const s = mkScore({ repeats: [{ startBar: 0, endBar: 3, count: 2 }] });
  const view = expandForPlayback(s);
  assert.deepEqual(view.playedBars, [0, 1, 2, 3, 0, 1, 2, 3]);
  assert.equal(view.endBeat, 32);
  // 第 5 小节（第二遍的第 1 小节）应有同样的 C 音，start 平移到 16
  const t2 = view.tracks[0];
  const shifted = t2.notes.filter((n) => n.start >= 16 && n.start < 20);
  assert.equal(shifted.filter((n) => n.pitch === 60).length, 1, "第二遍开头的 C 已复制");
  const g0 = s.tracks[0].notes.filter((n) => n.start === 0).length;
  assert.equal(s.tracks[0].notes.length, 16, "原谱不被展开修改");
  assert.equal(g0, 1);
});

test("v2：跳房子——1 房只在第一遍弹，2 房只在第二遍弹", () => {
  const s = mkScore({
    repeats: [{ startBar: 0, endBar: 2, count: 2 }],
    voltas: [
      { startBar: 2, endBar: 2, numbers: [1] },
      { startBar: 3, endBar: 3, numbers: [2] },
    ],
  });
  const view = expandForPlayback(s);
  // 第一遍 0 1 2（1 房），第二遍 0 1 3（跳过 1 房，进 2 房）
  assert.deepEqual(view.playedBars, [0, 1, 2, 0, 1, 3]);
});

test("v2：D.C. al Coda 展开顺序（第二遍经过 To Coda 时跳进 Coda，跳过 1 小节）", () => {
  const s = mkScore({
    jumps: [{ bar: 3, kind: "dcCoda" }],
    markers: [
      { bar: 0, kind: "toCoda" },
      { bar: 2, kind: "coda" },
    ],
  });
  const view = expandForPlayback(s);
  // 0 1 2 3（D.C. al Coda）→ 0（To Coda 起效）→ 跳到 Coda=2 → 2 3 → 终
  assert.deepEqual(view.playedBars, [0, 1, 2, 3, 0, 2, 3]);
});

test("v2：D.S. 跳到 Segno，Fine 收束", () => {
  const s = mkScore({
    markers: [{ bar: 2, kind: "segno" }],
    jumps: [
      { bar: 3, kind: "ds" },
      { bar: 3, kind: "fine" },
    ],
  });
  const view = expandForPlayback(s);
  assert.deepEqual(view.playedBars, [0, 1, 2, 3, 2, 3]);
});

test("v2：变速折算（中段 200BPM 时前 8 拍比后 8 拍短）", () => {
  const s = mkScore({ tempoMap: [{ beat: 8, bpm: 200 }] });
  const { segs } = playbackPipeline(s);
  assert.equal(segs.length, 2);
  const toSec = beatToSecFn(segs);
  const toBeat = secToBeatFn(segs);
  const firstHalf = toSec(8);
  const secondHalf = toSec(16) - toSec(8);
  assert.ok(
    firstHalf > secondHalf * 1.9 && firstHalf < secondHalf * 2.1,
    `100BPM 的 8 拍（${firstHalf.toFixed(2)}s）应约为 200BPM 的 8 拍（${secondHalf.toFixed(2)}s）的两倍`,
  );
  assert.ok(Math.abs(firstHalf - 4.8) < 1e-6, "100BPM 8 拍 = 4.8 秒");
  assert.ok(Math.abs(secondHalf - 2.4) < 1e-6, "200BPM 8 拍 = 2.4 秒");
  // 反函数闭环
  for (const b of [0, 3.5, 8, 12, 15.9]) {
    assert.ok(Math.abs(toBeat(toSec(b)) - b) < 1e-6, `beat ${b} 往返`);
  }
});

test("v2：变速点在反复段里随展开复制", () => {
  const s = mkScore({
    tempoMap: [{ beat: 2, bpm: 180 }],
    repeats: [{ startBar: 0, endBar: 1, count: 2 }],
  });
  const view = expandForPlayback(s);
  const beats = view.tempoMap.map((c) => c.beat).sort((a, b) => a - b);
  assert.deepEqual(beats, [2, 10], "两遍各有一个变速点");
});

test("v2：装饰音播放展开（颤音/波音/回音/倚音）", () => {
  const notes: Note[] = [
    { ...newNote({ start: 0, dur: 2, pitch: 60, vel: 90 }), orn: "trill" },
    { ...newNote({ start: 2, dur: 1, pitch: 64 }), orn: "mordent" },
    { ...newNote({ start: 3, dur: 1, pitch: 67 }), orn: "turn" },
    { ...newNote({ start: 4, dur: 0.5, pitch: 72, vel: 70 }), grace: true },
    newNote({ start: 4.5, dur: 1, pitch: 74 }),
  ];
  const ev = playableEvents(notes);
  // 颤音：步长 = clamp(2/6, 0.125..0.5) = 0.333…，交替主音/上方大二度，最后落主音
  const trill = ev.filter((e) => e.beat < 2);
  assert.ok(trill.length >= 4, `颤音应展开成多枚事件（实际 ${trill.length}）`);
  assert.ok(trill.every((e) => e.pitch === 60 || e.pitch === 62));
  assert.equal(trill[trill.length - 1].pitch, 60, "颤音末尾落回主音");
  const mord = ev.filter((e) => e.beat >= 2 && e.beat < 3);
  assert.deepEqual(mord.map((e) => e.pitch), [64, 63, 64], "波音：本-下-本");
  const turn = ev.filter((e) => e.beat >= 3 && e.beat < 4);
  assert.deepEqual(turn.map((e) => e.pitch), [69, 67, 66, 67], "回音：上-本-下-本");
  const grace = ev.find((e) => e.pitch === 72);
  assert.ok(grace && grace.dur < 0.2 && grace.vel < 70, "倚音压成短促轻音");
});

test("v2：GM 表完整（128 音色 / 16 家族 / 映射与中文名）", () => {
  assert.equal(GM_INSTRUMENTS.length, 128);
  for (let p = 0; p < 128; p++) {
    assert.equal(GM_INSTRUMENTS[p].program, p);
    assert.ok(gmLabel(p).length > 0, `program ${p} 有中文名`);
    assert.ok(familyInstrument(p), `program ${p} 有合成族映射`);
  }
  assert.equal(familyInstrument(0), "piano");
  assert.equal(familyInstrument(33), "bass");
  assert.equal(familyInstrument(73), "pipe");
  assert.equal(familyInstrument(61), "brass");
  assert.ok(isPercussionProgram(116));
  assert.ok(!isPercussionProgram(60));
  const opts = gmSelectOptions();
  assert.equal(opts.length, 16);
  assert.equal(opts.reduce((a, g) => a + g.options.length, 0), 128);
});

test("v2：MusicXML 变拍/转调/变速/曲式往返", () => {
  const s = mkScore({
    tempoMap: [{ beat: 4, bpm: 132 }],
    sigChanges: [{ beat: 4, time: [3, 4] }],
    chords: [{ beat: 0, name: "Am7" }],
    repeats: [{ startBar: 0, endBar: 1, count: 3 }],
    voltas: [{ startBar: 1, endBar: 1, numbers: [1] }],
    jumps: [
      { bar: 2, kind: "dc" },
      { bar: 3, kind: "fine" },
    ],
    markers: [{ bar: 0, kind: "segno" }],
  });
  const xml = toMusicXml(s);
  assert.match(xml, /<repeat direction="forward"\/>/);
  assert.match(xml, /<repeat direction="backward" times="3"\/>/);
  assert.match(xml, /<ending number="1" type="start"\/>/);
  assert.match(xml, /dacapo="yes"/);
  assert.match(xml, /<harmony>/);
  assert.match(xml, /<time><beats>3<\/beats><beat-type>4<\/beat-type><\/time>/);
  const back = fromMusicXml(xml);
  assert.deepEqual(back.score.repeats, s.repeats, "反复带回");
  assert.ok(back.score.voltas?.length === 1, "跳房子带回");
  assert.ok(back.score.chords?.some((c) => c.name === "Am7"), "和弦记号带回");
  assert.ok(back.score.sigChanges?.some((c) => c.time && c.time[0] === 3), "变拍点带回");
  assert.ok(back.score.tempoMap?.some((c) => c.bpm === 132), "变速点带回");
  assert.ok(back.score.jumps?.some((j) => j.kind === "fine"), "Fine 带回");
  assert.ok(back.score.markers?.some((m) => m.kind === "segno"), "Segno 带回");
});

test("v2：MusicXML 连音/倚音/装饰音/圆滑线往返", () => {
  const s = mkScore({
    tracks: [
      newTrack({
        name: "全记号",
        notes: [
          { ...newNote({ start: 0, dur: 0.25, pitch: 60, vel: 64 }), grace: true },
          { ...newNote({ start: 0, dur: 1, pitch: 62 }), orn: "trill", lyric: "啦" },
          { ...newNote({ start: 1, dur: 1 / 3, pitch: 64 }), tuplet: [3, 2] },
          { ...newNote({ start: 1 + 1 / 3, dur: 1 / 3, pitch: 65 }), tuplet: [3, 2] },
          { ...newNote({ start: 1 + 2 / 3, dur: 1 / 3, pitch: 67 }), tuplet: [3, 2], slur: "s9" },
          { ...newNote({ start: 2, dur: 1, pitch: 69 }), slur: "s9" },
        ],
      }),
    ],
  });
  const xml = toMusicXml(s);
  assert.match(xml, /<grace slash="yes"\/>/);
  assert.match(xml, /<trill-mark\/>/);
  assert.match(xml, /<time-modification><actual-notes>3<\/actual-notes><normal-notes>2<\/normal-notes><\/time-modification>/);
  assert.match(xml, /<tuplet type="start" number="1" bracket="yes"\/>/);
  assert.match(xml, /<slur type="start" number="1"\/>/);
  assert.match(xml, /<lyric><syllabic>single<\/syllabic><text>啦<\/text><\/lyric>/);
  const back = fromMusicXml(xml);
  const notes = back.score.tracks[0].notes;
  assert.equal(notes.filter((n) => n.grace).length, 1, "倚音带回");
  assert.equal(notes.filter((n) => n.orn === "trill").length, 1, "装饰音带回");
  assert.equal(notes.filter((n) => n.tuplet).length, 3, "连音带回");
  const slurs = notes.filter((n) => n.slur);
  assert.equal(slurs.length, 2, "圆滑线两端带回");
  assert.equal(new Set(slurs.map((n) => n.slur)).size, 1, "两端同一个组");
  assert.equal(notes.find((n) => n.lyric)?.lyric, "啦");
  const tup = notes.filter((n) => n.tuplet).map((n) => n.dur);
  for (const d of tup) assert.ok(Math.abs(d - 1 / 3) < 1e-3, `连音音时值回到 1/3 拍（实际 ${d}）`);
});

test("v2：MIDI 写出变速/变拍表，且导出的是展开后的轨迹", () => {
  const s = mkScore({
    tempoMap: [{ beat: 4, bpm: 150 }],
    sigChanges: [{ beat: 8, time: [3, 4] }],
    repeats: [{ startBar: 0, endBar: 1, count: 2 }],
  });
  const bytes = toMidiBytes(s);
  const back = fromMidiBytes(bytes);
  assert.ok(back.score.tempoMap?.some((c) => c.bpm === 150), "变速点带回");
  assert.ok(back.score.sigChanges?.some((c) => c.time && c.time[0] === 3), "变拍点带回");
  const view = expandForPlayback(s);
  const viewNoteEnd = Math.max(...view.tracks[0].notes.map((n) => n.start + n.dur));
  const total = back.score.tracks[0].notes.reduce((a, n) => Math.max(a, n.start + n.dur), 0);
  assert.ok(Math.abs(total - viewNoteEnd) < 0.2, `导出音符末尾≈展开音符末尾（${total} vs ${viewNoteEnd}）`);
  assert.ok(total > 16, "反复展开后比原 16 拍长");
});

test("v2：MIDI 的 program 与打击乐通道", () => {
  const s = mkScore({
    tracks: [
      newTrack({ name: "萨克斯", instrument: "reed", program: 65, notes: [newNote({ start: 0, dur: 1, pitch: 64 })] }),
      newTrack({ name: "鼓", instrument: "drums", program: 0, notes: [newNote({ start: 0, dur: 1, pitch: 38 })] }),
    ],
  });
  const back = fromMidiBytes(toMidiBytes(s));
  const sax = back.score.tracks.find((t) => t.program === 65);
  const drums = back.score.tracks.find((t) => t.instrument === "drums");
  assert.ok(sax, "65 号萨克斯带回");
  assert.equal(sax?.instrument, "reed", "program 65 → 簧片族");
  assert.ok(drums, "打击乐轨带回");
});

test("v2：abc 通道的曲式往返（反复/跳房子/曲式文字）", () => {
  const s = mkScore({
    repeats: [{ startBar: 0, endBar: 1, count: 3 }],
    voltas: [{ startBar: 1, endBar: 1, numbers: [1] }],
    jumps: [{ bar: 2, kind: "dc" }],
    markers: [{ bar: 1, kind: "segno" }],
    chords: [{ beat: 0, name: "C" }],
  });
  const back = parseAbc(toAbc(s), s.title).score;
  assert.deepEqual(back.repeats, s.repeats, `反复带回（次数 3）`);
  assert.equal(back.voltas?.length, 1);
  assert.ok(back.jumps?.some((j) => j.kind === "dc"));
  assert.ok(back.markers?.some((m) => m.kind === "segno"));
  assert.ok(back.chords?.some((c) => c.name === "C"));
});
