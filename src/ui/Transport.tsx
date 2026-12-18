/**
 * 走带条：播放 / 停止 / 定位 / 速度 / 节拍器 / 循环。
 *
 * 这里只有"按钮 → 回调"，不碰引擎内部：引擎实例在 App 里持，
 * 这样换视图、开面板都不会重建音频上下文。
 */

import { Button, InputNumber, Slider, Switch, Tooltip } from "antd";
import {
  BorderOutlined,
  CaretRightOutlined,
  PauseOutlined,
  StepBackwardOutlined,
  StepForwardOutlined,
} from "@ant-design/icons";
import { beatToBarBeat, beatsPerMeasure, measureCount, scoreEnd, type Score } from "../core/model.ts";

export interface TransportProps {
  score: Score;
  beat: number;
  playing: boolean;
  metronome: boolean;
  loop: boolean;
  onPlayPause: () => void;
  onStop: () => void;
  onSeek: (beat: number) => void;
  onTempo: (bpm: number) => void;
  onMetronome: (on: boolean) => void;
  onLoop: (on: boolean) => void;
  /**
   * 课程视图下禁用。
   *
   * 理由：课程练习曲是临时载入引擎的，走带条操作的却是主工程的 score。
   * 让它可点会制造两种「播放」并存，学生一点就播错谱、改速度改的也是主工程。
   * 与其做一个只在某些视图有效的控件，不如明确禁掉。
   */
  disabled?: boolean;
  disabledHint?: string;
}

export default function Transport({
  score,
  beat,
  playing,
  metronome,
  loop,
  onPlayPause,
  onStop,
  onSeek,
  onTempo,
  onMetronome,
  onLoop,
  disabled = false,
  disabledHint,
}: TransportProps) {
  const totalBeats = Math.max(beatsPerMeasure(score), scoreEnd(score));
  const pos = beatToBarBeat(score, Math.min(beat, totalBeats - 0.001));
  const empty = score.tracks.every((t) => t.notes.every((n) => n.pitch < 0));

  if (disabled) {
    return (
      <div className="mu-transport" data-disabled="true">
        <span style={{ fontSize: 13, color: "var(--mu-muted)" }}>{disabledHint ?? "走带条在当前视图不可用"}</span>
      </div>
    );
  }

  const jumpMeasure = (dir: -1 | 1) => {
    const bpm = beatsPerMeasure(score);
    const maxBar = measureCount(score) - 1;
    const bar = Math.floor(beat / bpm) + dir;
    onSeek(Math.max(0, Math.min(maxBar, bar)) * bpm);
  };

  return (
    <div className="mu-transport">
      <div className="mu-transport-btns">
        <Tooltip title="上一小节">
          <Button
            type="text"
            shape="circle"
            icon={<StepBackwardOutlined />}
            onClick={() => jumpMeasure(-1)}
            aria-label="上一小节"
          />
        </Tooltip>
        <Tooltip title={empty ? "当前工程没有音符，先加几个音再播放" : playing ? "暂停（空格）" : "播放（空格）"}>
          <Button
            className="mu-play-btn"
            type="primary"
            shape="circle"
            disabled={empty}
            icon={playing ? <PauseOutlined /> : <CaretRightOutlined />}
            onClick={onPlayPause}
            aria-label={playing ? "暂停" : "播放"}
          />
        </Tooltip>
        <Tooltip title="停止并回到开头">
          <Button
            type="text"
            shape="circle"
            icon={<BorderOutlined />}
            onClick={onStop}
            disabled={empty}
            aria-label="停止"
          />
        </Tooltip>
        <Tooltip title="下一小节">
          <Button
            type="text"
            shape="circle"
            icon={<StepForwardOutlined />}
            onClick={() => jumpMeasure(1)}
            aria-label="下一小节"
          />
        </Tooltip>
      </div>

      <div className="mu-pos" aria-label="当前位置">
        <span className="mu-pos-main">
          第 <b>{pos.bar}</b> 小节
        </span>
        <span className="mu-pos-sub">
          第 {pos.beat.toFixed(1)} 拍 · 全曲 {measureCount(score)} 小节
        </span>
      </div>

      <Slider
        style={{ flex: 1, minWidth: 140, margin: "0 4px" }}
        min={0}
        max={Math.round(totalBeats * 100) / 100}
        step={0.25}
        value={Math.min(beat, totalBeats)}
        onChange={onSeek}
        tooltip={{ formatter: (v) => `第 ${beatToBarBeat(score, v ?? 0).bar} 小节` }}
        aria-label="播放位置"
      />

      <div className="mu-tempo">
        <span className="mu-unit">♩ =</span>
        <InputNumber
          size="small"
          style={{ width: 64 }}
          min={20}
          max={300}
          value={score.tempo}
          onChange={(v) => v && onTempo(v)}
          aria-label="速度"
        />
        <span className="mu-unit">BPM</span>
      </div>

      <div className="mu-transport-toggles">
        <Tooltip title="每拍一下木鱼声，跟节拍用">
          <label className="mu-switch-lbl">
            <Switch size="small" checked={metronome} onChange={onMetronome} aria-label="节拍器" />
            <span>节拍器</span>
          </label>
        </Tooltip>
        <Tooltip title="整曲循环">
          <label className="mu-switch-lbl">
            <Switch size="small" checked={loop} onChange={onLoop} aria-label="循环" />
            <span>循环</span>
          </label>
        </Tooltip>
      </div>
    </div>
  );
}
