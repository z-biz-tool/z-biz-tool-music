/**
 * 「构建」面板：在操作面板上直接构建全量曲谱的所有形式。
 *
 * 分工：这里只收集意图（选乐器、定位置、点按钮），所有乐谱变换都走 store
 * 的 v2 动作（可撤销），展开预览走 arrange.expandForPlayback（纯函数）。
 *
 * 位置锚点统一用走带的播放头（store.beat）：面板上的一切「在这里加」
 * 都指它，所以用户先在卷帘/走带上定位，再来点按钮，心智是连续的。
 */

import { useMemo, useState } from "react";
import { Button, Collapse, Empty, InputNumber, Select, Space, Tag, Tooltip } from "antd";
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
  { kind: "dc", label: "D.C.", hint: "从头反复" },
  { kind: "dcCoda", label: "D.C.→𝄌", hint: "从头反复，到 To Coda 跳去 Coda" },
  { kind: "ds", label: "D.S.", hint: "跳到 Segno 处反复" },
  { kind: "dsCoda", label: "D.S.→𝄌", hint: "跳到 Segno 反复，到 To Coda 跳去 Coda" },
  { kind: "fine", label: "Fine", hint: "反复途经此处时结束" },
];

const MARKER_ITEMS: { kind: MarkerKind; label: string }[] = [
  { kind: "segno", label: "§ Segno" },
  { kind: "toCoda", label: "To Coda" },
  { kind: "coda", label: "𝄌 Coda" },
];

const CHORD_QUALITIES = [
  { value: "", label: "" },
  { value: "m", label: "m" },
  { value: "7", label: "7" },
  { value: "maj7", label: "maj7" },
  { value: "m7", label: "m7" },
  { value: "dim", label: "dim" },
  { value: "aug", label: "aug" },
  { value: "sus2", label: "sus2" },
  { value: "sus4", label: "sus4" },
  { value: "6", label: "6" },
  { value: "m6", label: "m6" },
  { value: "m7b5", label: "m7b5" },
  { value: "dim7", label: "dim7" },
  { value: "add9", label: "add9" },
  { value: "9", label: "9" },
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
    return `演奏 ${seq.length} 小节：${body}`;
  }, [score]);

  return (
    <div className="mu-panel-body">
      <div className="mu-hint" style={{ marginBottom: 10 }}>
        播放头在第 {pos.bar} 小节第 {pos.beat} 拍 · 全曲 {facts.bars} 小节 / {facts.notes} 音。
        下面所有「加上」都落在播放头处。
      </div>

      <Collapse
        size="small"
        defaultActiveKey={["instrument", "structure"]}
        items={[
          {
            key: "instrument",
            label: "乐器（GM 128 音色）",
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={8}>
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
                    {isPercussionProgram(track.program) ? "（打击乐组走鼓机通道）" : ""}
                    ；合成回退按「{track.instrument}」族发声，导出 MIDI 写原始 program。
                  </div>
                )}
              </Space>
            ),
          },
          {
            key: "structure",
            label: "曲式（反复 / 跳房子 / 跳转）",
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={10}>
                <div>
                  <div className="mu-hint" style={{ marginBottom: 4 }}>反复段（起 / 止小节 / 次数）</div>
                  <Space size={6}>
                    <InputNumber size="small" min={1} max={bars.length} value={repFrom} onChange={(v) => setRepFrom(v ?? 1)} />
                    <span style={{ color: "var(--mu-muted)" }}>–</span>
                    <InputNumber size="small" min={1} max={bars.length} value={repTo} onChange={(v) => setRepTo(v ?? 4)} />
                    <span style={{ color: "var(--mu-muted)" }}>× </span>
                    <InputNumber size="small" min={2} max={8} value={repCount} onChange={(v) => setRepCount(v ?? 2)} />
                    <Button
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        const a = Math.min(repFrom, repTo) - 1;
                        const b = Math.max(repFrom, repTo) - 1;
                        store.addRepeat({ startBar: a, endBar: b, count: repCount });
                      }}
                    >
                      加反复
                    </Button>
                  </Space>
                </div>
                <div>
                  <div className="mu-hint" style={{ marginBottom: 4 }}>跳房子（起 / 止小节 · 第几遍演奏）</div>
                  <Space size={6}>
                    <InputNumber size="small" min={1} max={bars.length} value={voltaFrom} onChange={(v) => setVoltaFrom(v ?? 1)} />
                    <span style={{ color: "var(--mu-muted)" }}>–</span>
                    <InputNumber size="small" min={1} max={bars.length} value={voltaTo} onChange={(v) => setVoltaTo(v ?? 1)} />
                    <span style={{ color: "var(--mu-muted)" }}>第</span>
                    <InputNumber size="small" min={1} max={8} value={voltaNum} onChange={(v) => setVoltaNum(v ?? 1)} />
                    <span style={{ color: "var(--mu-muted)" }}>遍</span>
                    <Button
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => {
                        const a = Math.min(voltaFrom, voltaTo) - 1;
                        const b = Math.max(voltaFrom, voltaTo) - 1;
                        store.addVolta({ startBar: a, endBar: b, numbers: [voltaNum] });
                      }}
                    >
                      加跳房子
                    </Button>
                  </Space>
                </div>
                <div>
                  <div className="mu-hint" style={{ marginBottom: 4 }}>曲式记号（加在第 {pos.bar} 小节）</div>
                  <Space wrap size={4}>
                    {JUMP_ITEMS.map((j) => (
                      <Tooltip key={j.kind} title={j.hint}>
                        <Button size="small" onClick={() => store.addJump(pos.bar - 1, j.kind)}>
                          {j.label}
                        </Button>
                      </Tooltip>
                    ))}
                    {MARKER_ITEMS.map((m) => (
                      <Button key={m.kind} size="small" onClick={() => store.addMarker(pos.bar - 1, m.kind)}>
                        {m.label}
                      </Button>
                    ))}
                  </Space>
                </div>
                <StructureList />
                {orderPreview && (
                  <div className="mu-hint" style={{ fontFamily: "ui-monospace, monospace", fontSize: 11 }}>{orderPreview}</div>
                )}
              </Space>
            ),
          },
          {
            key: "meter",
            label: "小节 / 拍号 / 转调",
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={10}>
                <Space size={6} wrap>
                  <span style={{ fontSize: 12, color: "var(--mu-muted)" }}>插入</span>
                  <InputNumber size="small" min={1} max={64} value={insertCount} onChange={(v) => setInsertCount(v ?? 1)} />
                  <span style={{ fontSize: 12, color: "var(--mu-muted)" }}>小节（第 {pos.bar} 小节前）</span>
                  <Button size="small" onClick={() => store.insertBars(beat, insertCount)}>
                    插入
                  </Button>
                  <Button size="small" danger onClick={() => store.deleteBar(pos.bar - 1)}>
                    删除第 {pos.bar} 小节
                  </Button>
                </Space>
                <Space size={6} wrap>
                  <span style={{ fontSize: 12, color: "var(--mu-muted)" }}>本小节起拍号</span>
                  <Select size="small" style={{ width: 84 }} value={meter} onChange={setMeter} options={METERS} />
                  <Button
                    size="small"
                    onClick={() => {
                      const [a, b] = meter.split("/").map(Number);
                      store.setSigAt(bars[pos.bar - 1].start, { time: [a, b] });
                    }}
                  >
                    变拍
                  </Button>
                  <Select
                    size="small"
                    style={{ width: 110 }}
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
                </Space>
                <div className="mu-hint">
                  当前调：{keyLabel(score.key)}
                  {(score.sigChanges?.length ?? 0) > 0 &&
                    `；另有 ${score.sigChanges!.length} 个变拍/变调点（${score.sigChanges!
                      .map((c) => `第${measureOfBeat(score, c.beat) + 1}小节`)
                      .join("、")}）`}
                </div>
              </Space>
            ),
          },
          {
            key: "tempo",
            label: "变速（速度表）",
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={10}>
                <Space size={6}>
                  <span style={{ fontSize: 12, color: "var(--mu-muted)" }}>第 {pos.bar} 小节起</span>
                  <InputNumber size="small" min={20} max={300} value={tempoBpm} onChange={(v) => setTempoBpm(v ?? 96)} />
                  <span style={{ fontSize: 12, color: "var(--mu-muted)" }}>BPM</span>
                  <Button size="small" onClick={() => store.setTempoAt(bars[pos.bar - 1].start, tempoBpm)}>
                    加变速点
                  </Button>
                  <Button size="small" onClick={() => store.setTempoAt(0, tempoBpm)}>
                    设为全曲起始速度
                  </Button>
                </Space>
                <TempoList />
              </Space>
            ),
          },
          {
            key: "chords",
            label: "和弦记号",
            children: (
              <Space orientation="vertical" style={{ width: "100%" }} size={10}>
                <Space size={6}>
                  <Select
                    size="small"
                    style={{ width: 78 }}
                    value={chordRoot}
                    onChange={setChordRoot}
                    options={["C", "C#", "Db", "D", "D#", "Eb", "E", "F", "F#", "Gb", "G", "G#", "Ab", "A", "A#", "Bb", "B"].map((n) => ({
                      value: n,
                      label: n,
                    }))}
                  />
                  <Select
                    size="small"
                    style={{ width: 84 }}
                    value={chordQuality}
                    onChange={setChordQuality}
                    options={CHORD_QUALITIES}
                  />
                  <Button size="small" onClick={() => store.addChordMark(bars[pos.bar - 1].start, `${chordRoot}${chordQuality}`)}>
                    加到第 {pos.bar} 小节
                  </Button>
                </Space>
                <ChordList />
              </Space>
            ),
          },
        ]}
      />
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
  if (rows.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有曲式记号" />;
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
    return <div className="mu-hint">全曲恒速 {score.tempo} BPM。加变速点后，播放与 WAV 导出都会跟着变。</div>;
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
  if (items.length === 0) return <div className="mu-hint">还没有和弦记号。它们会写进五线谱上方与 MusicXML 的 harmony。</div>;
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
