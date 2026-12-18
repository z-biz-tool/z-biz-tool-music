/**
 * 「编曲」面板：在操作面板上直接构建全量曲谱的所有形式。
 *
 * 分工：这里只收集意图（选乐器、定位置、点按钮），所有乐谱变换都走 store
 * 的 v2 动作（可撤销），展开预览走 arrange.expandForPlayback（纯函数）。
 *
 * 位置锚点统一用走带的播放头（store.beat）：面板上的一切「在这里加」
 * 都指它，所以用户先在卷帘/走带上定位，再来点按钮，心智是连续的。
 */

import { useMemo, useState } from "react";
import { Button, InputNumber, Select, Tag, Tooltip } from "antd";
import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";
import { beatToBarBeat, measureOfBeat, measureTable, type JumpKind, type MarkerKind } from "../core/model.ts";
import { expandForPlayback } from "../core/arrange.ts";
import { gmLabel, gmSelectOptions, isPercussionProgram } from "../core/gm.ts";
import { keyLabel } from "../core/theory.ts";
import { scoreFacts, useStore } from "../state.ts";

const METERS = ["4/4", "3/4", "2/4", "6/8", "12/8", "3/8", "9/8", "5/4", "7/8", "2/2"].map((t) => ({ value: t, label: t }));

const KEYS: { label: string; value: string }[] = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"].flatMap(
  (n, i) => [
    { label: `${n} 大调`, value: `${i}:major` },
    { label: `${n} 小调`, value: `${i}:minor` },
  ],
);

const JUMP_ITEMS: { kind: JumpKind; label: string; hint: string }[] = [
  { kind: "dc", label: "D.C.", hint: "从头再奏一遍（Da Capo）" },
  { kind: "dcCoda", label: "D.C. al Coda", hint: "从头再奏，到 To Coda 处跳去 Coda" },
  { kind: "ds", label: "D.S.", hint: "回到 Segno 记号处再奏（Dal Segno）" },
  { kind: "dsCoda", label: "D.S. al Coda", hint: "回到 Segno 处再奏，到 To Coda 处跳去 Coda" },
  { kind: "fine", label: "Fine", hint: "反复走到这里就结束" },
];

const MARKER_ITEMS: { kind: MarkerKind; label: string; hint: string }[] = [
  { kind: "segno", label: "§ Segno", hint: "反复的起点记号" },
  { kind: "toCoda", label: "To Coda", hint: "奏到这里时跳去 Coda" },
  { kind: "coda", label: "𝄌 Coda", hint: "尾声段落的起点" },
];

const CHORD_QUALITIES = [
  { value: "", label: "大三和弦" },
  { value: "m", label: "小三和弦 (m)" },
  { value: "7", label: "属七 (7)" },
  { value: "maj7", label: "大七 (maj7)" },
  { value: "m7", label: "小七 (m7)" },
  { value: "dim", label: "减三 (dim)" },
  { value: "aug", label: "增三 (aug)" },
  { value: "sus2", label: "挂二 (sus2)" },
  { value: "sus4", label: "挂四 (sus4)" },
  { value: "6", label: "六 (6)" },
  { value: "m6", label: "小六 (m6)" },
  { value: "m7b5", label: "半减七 (m7b5)" },
  { value: "dim7", label: "减七 (dim7)" },
  { value: "add9", label: "加九 (add9)" },
  { value: "9", label: "九 (9)" },
];

export function BuilderPanel() {
  const score = useStore((s) => s.score);
  const trackId = useStore((s) => s.trackId);
  const beat = useStore((s) => s.beat);
  const store = useStore();

  const [insertCount, setInsertCount] = useState(1);
  const [meter, setMeter] = useState("3/4");
  const [keySel, setKeySel] = useState("0:major");
  const [tempoBpm, setTempoBpm] = useState(96);
  const [repFrom, setRepFrom] = useState(1);
  const [repTo, setRepTo] = useState(4);
  const [repCount, setRepCount] = useState(2);
  const [voltaFrom, setVoltaFrom] = useState(1);
  const [voltaTo, setVoltaTo] = useState(1);
  const [voltaNum, setVoltaNum] = useState(1);
  const [chordRoot, setChordRoot] = useState("C");
  const [chordQuality, setChordQuality] = useState("");

  const bars = measureTable(score);
  const facts = scoreFacts(score);
  const pos = beatToBarBeat(score, beat);
  const track = score.tracks.find((t) => t.id === trackId);

  /** 播放顺序预览：曲式展开后的实际小节序列 */
  const orderPreview = useMemo(() => {
    if ((score.repeats?.length ?? 0) + (score.jumps?.length ?? 0) + (score.voltas?.length ?? 0) === 0) return null;
    const view = expandForPlayback(score);
    const seq = view.playedBars.map((b) => b + 1);
    const maxShow = 40;
    const body = seq.length > maxShow ? `${seq.slice(0, maxShow).join(" → ")} → …` : seq.join(" → ");
    return `演奏顺序（${seq.length} 小节）：${body}`;
  }, [score]);

  return (
    <div className="mu-panel-body mu-builder">
      <div className="mu-builder-pos">
        <span className="mu-builder-pos-dot" aria-hidden />
        <div>
          <div className="mu-builder-pos-main">
            播放头在 <b>第 {pos.bar} 小节</b>
          </div>
          <div className="mu-builder-pos-sub">
            全曲 {facts.bars} 小节 · {facts.notes} 个音。在走带条或卷帘上换个位置，下面的操作就跟着换。
          </div>
        </div>
      </div>

      <section className="mu-sec">
        <div className="mu-sec-head">
          <span className="mu-sec-title">音色</span>
          <span className="mu-sec-sub">{track ? `当前轨道「${track.name}」` : "先在左侧选一条轨道"}</span>
        </div>
        <Select
          style={{ width: "100%" }}
          showSearch
          optionFilterProp="label"
          placeholder={track ? `当前：GM ${track.program} · ${gmLabel(track.program)}` : "先选一条轨道"}
          value={track ? track.program : undefined}
          onChange={(v) => track && store.setTrackProgram(track.id, v)}
          options={gmSelectOptions()}
          disabled={!track}
        />
        {track && (
          <div className="mu-hint">
            GM {track.program} · {gmLabel(track.program)}
            {isPercussionProgram(track.program) ? "（打击乐组）" : ""}。导出 MIDI 时写入这个音色编号。
          </div>
        )}
      </section>

      <section className="mu-sec">
        <div className="mu-sec-head">
          <span className="mu-sec-title">曲式</span>
          <span className="mu-sec-sub">反复、跳房子、跳转记号</span>
        </div>

        <div className="mu-sub">反复段</div>
        <div className="mu-row">
          <span className="mu-lbl">第</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={1}
            max={bars.length}
            value={repFrom}
            onChange={(v) => setRepFrom(v ?? 1)}
            aria-label="反复起始小节"
          />
          <span className="mu-lbl">到</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={1}
            max={bars.length}
            value={repTo}
            onChange={(v) => setRepTo(v ?? 4)}
            aria-label="反复结束小节"
          />
          <span className="mu-lbl">小节，奏</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={2}
            max={8}
            value={repCount}
            onChange={(v) => setRepCount(v ?? 2)}
            aria-label="反复次数"
          />
          <span className="mu-lbl">遍</span>
          <Button
            size="small"
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() => {
              const a = Math.min(repFrom, repTo) - 1;
              const b = Math.max(repFrom, repTo) - 1;
              store.addRepeat({ startBar: a, endBar: b, count: repCount });
            }}
          >
            添加
          </Button>
        </div>

        <div className="mu-sub">跳房子（不同遍数走不同结尾）</div>
        <div className="mu-row">
          <span className="mu-lbl">第</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={1}
            max={bars.length}
            value={voltaFrom}
            onChange={(v) => setVoltaFrom(v ?? 1)}
            aria-label="跳房子起始小节"
          />
          <span className="mu-lbl">到</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={1}
            max={bars.length}
            value={voltaTo}
            onChange={(v) => setVoltaTo(v ?? 1)}
            aria-label="跳房子结束小节"
          />
          <span className="mu-lbl">小节，只在第</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={1}
            max={8}
            value={voltaNum}
            onChange={(v) => setVoltaNum(v ?? 1)}
            aria-label="第几遍演奏"
          />
          <span className="mu-lbl">遍演奏</span>
          <Button
            size="small"
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() => {
              const a = Math.min(voltaFrom, voltaTo) - 1;
              const b = Math.max(voltaFrom, voltaTo) - 1;
              store.addVolta({ startBar: a, endBar: b, numbers: [voltaNum] });
            }}
          >
            添加
          </Button>
        </div>

        <div className="mu-sub">跳转与位置记号 · 加在第 {pos.bar} 小节</div>
        <div className="mu-btn-row">
          {JUMP_ITEMS.map((j) => (
            <Tooltip key={j.kind} title={j.hint}>
              <Button size="small" onClick={() => store.addJump(pos.bar - 1, j.kind)}>
                {j.label}
              </Button>
            </Tooltip>
          ))}
          {MARKER_ITEMS.map((m) => (
            <Tooltip key={m.kind} title={m.hint}>
              <Button size="small" onClick={() => store.addMarker(pos.bar - 1, m.kind)}>
                {m.label}
              </Button>
            </Tooltip>
          ))}
        </div>

        <StructureList />
        {orderPreview && <div className="mu-order">{orderPreview}</div>}
      </section>

      <section className="mu-sec">
        <div className="mu-sec-head">
          <span className="mu-sec-title">小节 · 拍号 · 调号</span>
          <span className="mu-sec-sub">改的都是播放头所在小节</span>
        </div>
        <div className="mu-row">
          <span className="mu-lbl">在这一小节前插入</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={1}
            max={64}
            value={insertCount}
            onChange={(v) => setInsertCount(v ?? 1)}
            aria-label="插入小节数"
          />
          <span className="mu-lbl">小节</span>
          <Button size="small" onClick={() => store.insertBars(beat, insertCount)}>
            插入
          </Button>
          <Button size="small" danger onClick={() => store.deleteBar(pos.bar - 1)}>
            删除本小节
          </Button>
        </div>
        <div className="mu-row">
          <span className="mu-lbl">本小节起，拍号改为</span>
          <Select size="small" style={{ width: 84 }} value={meter} onChange={setMeter} options={METERS} />
          <Button
            size="small"
            onClick={() => {
              const [a, b] = meter.split("/").map(Number);
              store.setSigAt(bars[pos.bar - 1].start, { time: [a, b] });
            }}
          >
            设拍号
          </Button>
        </div>
        <div className="mu-row">
          <span className="mu-lbl">本小节起，转调到</span>
          <Select
            size="small"
            style={{ width: 112 }}
            showSearch
            optionFilterProp="label"
            value={keySel}
            onChange={setKeySel}
            options={KEYS}
          />
          <Button
            size="small"
            onClick={() => {
              const [t, m] = keySel.split(":");
              store.setSigAt(bars[pos.bar - 1].start, { key: { tonic: Number(t), mode: m === "minor" ? "minor" : "major" } });
            }}
          >
            转调
          </Button>
        </div>
        <div className="mu-hint">
          当前调：{keyLabel(score.key)}
          {(score.sigChanges?.length ?? 0) > 0 &&
            `；另有 ${score.sigChanges!.length} 个变拍/变调点（${score.sigChanges!
              .map((c) => `第${measureOfBeat(score, c.beat) + 1}小节`)
              .join("、")}）`}
        </div>
      </section>

      <section className="mu-sec">
        <div className="mu-sec-head">
          <span className="mu-sec-title">速度变化</span>
          <span className="mu-sec-sub">播放与导出 WAV 都会跟着变</span>
        </div>
        <div className="mu-row">
          <span className="mu-lbl">第 {pos.bar} 小节起</span>
          <InputNumber
            size="small"
            className="mu-num"
            min={20}
            max={300}
            value={tempoBpm}
            onChange={(v) => setTempoBpm(v ?? 96)}
            aria-label="变速点速度"
          />
          <span className="mu-lbl">BPM</span>
          <Button
            size="small"
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() => store.setTempoAt(bars[pos.bar - 1].start, tempoBpm)}
          >
            加变速点
          </Button>
          <Tooltip title="把全曲开头改成这个速度">
            <Button size="small" onClick={() => store.setTempoAt(0, tempoBpm)}>
              设为起始速度
            </Button>
          </Tooltip>
        </div>
        <TempoList />
      </section>

      <section className="mu-sec">
        <div className="mu-sec-head">
          <span className="mu-sec-title">和弦记号</span>
          <span className="mu-sec-sub">会显示在五线谱上方</span>
        </div>
        <div className="mu-row">
          <Select
            size="small"
            style={{ width: 76 }}
            value={chordRoot}
            onChange={setChordRoot}
            options={["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"].map((n) => ({
              value: n,
              label: n,
            }))}
          />
          <Select
            size="small"
            style={{ width: 136 }}
            value={chordQuality}
            onChange={setChordQuality}
            options={CHORD_QUALITIES}
          />
          <Button
            size="small"
            type="dashed"
            icon={<PlusOutlined />}
            onClick={() => store.addChordMark(bars[pos.bar - 1].start, `${chordRoot}${chordQuality}`)}
          >
            加到第 {pos.bar} 小节
          </Button>
        </div>
        <ChordList />
      </section>
    </div>
  );
}

function StructureList() {
  const score = useStore((s) => s.score);
  const store = useStore();
  const rows: { text: string; onDelete: () => void }[] = [
    ...(score.repeats ?? []).map((r, i) => ({
      text: `反复 ${r.startBar + 1}–${r.endBar + 1} × ${r.count}`,
      onDelete: () => store.removeRepeat(i),
    })),
    ...(score.voltas ?? []).map((v, i) => ({
      text: `跳房子 ${v.startBar + 1}–${v.endBar + 1}（第 ${v.numbers.join("/")} 遍）`,
      onDelete: () => store.removeVolta(i),
    })),
    ...(score.jumps ?? []).map((j, i) => ({
      text: `第 ${j.bar + 1} 小节后 ${j.kind.toUpperCase()}`,
      onDelete: () => store.removeJump(i),
    })),
    ...(score.markers ?? []).map((m, i) => ({
      text: `第 ${m.bar + 1} 小节 ${m.kind}`,
      onDelete: () => store.removeMarker(i),
    })),
  ];
  if (rows.length === 0) return <div className="mu-hint">还没有曲式记号。</div>;
  return (
    <div className="mu-chips">
      {rows.map((r, i) => (
        <Tag
          key={i}
          color="geekblue"
          closable
          onClose={(e) => {
            e.preventDefault();
            r.onDelete();
          }}
          icon={<DeleteOutlined />}
        >
          {r.text}
        </Tag>
      ))}
    </div>
  );
}

function TempoList() {
  const score = useStore((s) => s.score);
  const store = useStore();
  const items = score.tempoMap ?? [];
  if (items.length === 0) {
    return <div className="mu-hint">全曲恒速 {score.tempo} BPM。</div>;
  }
  const bars = measureTable(score);
  return (
    <div className="mu-chips">
      <Tag color="purple">起始 {score.tempo} BPM</Tag>
      {items.map((c, i) => {
        const bar = bars.findIndex((b) => c.beat >= b.start - 1e-9 && c.beat < b.end - 1e-9);
        return (
          <Tag
            key={i}
            color="purple"
            closable
            onClose={(e) => {
              e.preventDefault();
              store.removeTempoAt(c.beat);
            }}
          >
            第 {bar + 1} 小节 → {c.bpm}
          </Tag>
        );
      })}
    </div>
  );
}

function ChordList() {
  const score = useStore((s) => s.score);
  const store = useStore();
  const items = score.chords ?? [];
  if (items.length === 0) return <div className="mu-hint">还没有和弦记号。</div>;
  const bars = measureTable(score);
  return (
    <div className="mu-chips">
      {items.map((c, i) => {
        const bar = bars.findIndex((b) => c.beat >= b.start - 1e-9 && c.beat < b.end - 1e-9);
        return (
          <Tag
            key={i}
            color="gold"
            closable
            onClose={(e) => {
              e.preventDefault();
              store.removeChordMark(i);
            }}
          >
            第 {bar + 1} 小节 · {c.name}
          </Tag>
        );
      })}
    </div>
  );
}
