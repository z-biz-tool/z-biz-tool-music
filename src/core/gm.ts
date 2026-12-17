/**
 * General MIDI 音色表：128 个 program + 16 个家族。
 *
 * 「支持所有乐器」的落地方式：乐谱里的每条轨道都带一个 GM program（0-127），
 * 导出 MIDI 时原样写出，任何 DAW / 硬件音源都认；本机合成时按家族
 * 取 12 个合成/采样族之一近似发声（familyInstrument）。
 * 采样音色的覆盖面有限，但没有 program 的乐谱格式谈不上"全量"。
 */

import type { InstrumentId } from "./model.ts";

export interface GmFamily {
  /** 家族序号 0-15（= floor(program / 8)） */
  id: number;
  zh: string;
  en: string;
}

export const GM_FAMILIES: GmFamily[] = [
  { id: 0, zh: "钢琴", en: "Piano" },
  { id: 1, zh: "半音打击", en: "Chromatic Percussion" },
  { id: 2, zh: "风琴", en: "Organ" },
  { id: 3, zh: "吉他", en: "Guitar" },
  { id: 4, zh: "贝司", en: "Bass" },
  { id: 5, zh: "弦乐", en: "Strings" },
  { id: 6, zh: "合奏", en: "Ensemble" },
  { id: 7, zh: "铜管", en: "Brass" },
  { id: 8, zh: "簧片", en: "Reed" },
  { id: 9, zh: "笛管", en: "Pipe" },
  { id: 10, zh: "合成主音", en: "Synth Lead" },
  { id: 11, zh: "合成铺底", en: "Synth Pad" },
  { id: 12, zh: "合成效果", en: "Synth Effects" },
  { id: 13, zh: "民族乐器", en: "Ethnic" },
  { id: 14, zh: "打击乐", en: "Percussive" },
  { id: 15, zh: "音效", en: "Sound Effects" },
];

export interface GmInstrument {
  /** GM program 0-127 */
  program: number;
  zh: string;
  en: string;
  family: number;
}

const RAW: [string, string][] = [
  // 0 钢琴
  ["大钢琴", "Acoustic Grand Piano"], ["明亮钢琴", "Bright Acoustic Piano"], ["电钢大琴", "Electric Grand Piano"], ["酒吧钢琴", "Honky-tonk Piano"],
  ["电钢琴 1", "Electric Piano 1"], ["电钢琴 2", "Electric Piano 2"], ["拨弦古钢琴", "Harpsichord"], ["电子琴键", "Clavinet"],
  // 1 半音打击
  ["钢片琴", "Celesta"], ["钟琴", "Glockenspiel"], ["八音盒", "Music Box"], ["颤音琴", "Vibraphone"],
  ["马林巴", "Marimba"], ["木琴", "Xylophone"], ["管钟", "Tubular Bells"], ["扬琴", "Dulcimer"],
  // 2 风琴
  ["拉杆风琴", "Drawbar Organ"], ["敲击风琴", "Percussive Organ"], ["摇滚风琴", "Rock Organ"], ["教堂风琴", "Church Organ"],
  ["簧片风琴", "Reed Organ"], ["手风琴", "Accordion"], ["口琴", "Harmonica"], ["探戈手风琴", "Tango Accordion"],
  // 3 吉他
  ["尼龙弦吉他", "Nylon Guitar"], ["钢弦吉他", "Steel Guitar"], ["爵士吉他", "Jazz Guitar"], ["清音吉他", "Clean Guitar"],
  ["弱音吉他", "Muted Guitar"], ["过载吉他", "Overdriven Guitar"], ["失真吉他", "Distortion Guitar"], ["吉他和声", "Guitar Harmonics"],
  // 4 贝司
  ["原声贝司", "Acoustic Bass"], ["指弹贝司", "Finger Bass"], ["拨片贝司", "Pick Bass"], ["无品贝司", "Fretless Bass"],
  ["击勾贝司", "Slap Bass"], ["击勾贝司 2", "Slap Bass 2"], ["合成贝司 1", "Synth Bass 1"], ["合成贝司 2", "Synth Bass 2"],
  // 5 弦乐
  ["小提琴", "Violin"], ["中提琴", "Viola"], ["大提琴", "Cello"], ["低音提琴", "Contrabass"],
  ["颤音弦乐", "Tremolo Strings"], ["弹拨弦乐", "Pizzicato Strings"], ["竖琴", "Harp"], ["定音鼓", "Timpani"],
  // 6 合奏
  ["弦乐合奏 1", "String Ensemble 1"], ["弦乐合奏 2", "String Ensemble 2"], ["合成弦乐 1", "Synth Strings 1"], ["合成弦乐 2", "Synth Strings 2"],
  ["人声合唱", "Choir Aahs"], ["人声哼鸣", "Voice Oohs"], ["合成人声", "Synth Choir"], ["乐队强奏", "Orchestra Hit"],
  // 7 铜管
  ["小号", "Trumpet"], ["长号", "Trombone"], ["大号", "Tuba"], ["弱音小号", "Muted Trumpet"],
  ["圆号", "French Horn"], ["铜管组", "Brass Section"], ["合成铜管 1", "Synth Brass 1"], ["合成铜管 2", "Synth Brass 2"],
  // 8 簧片
  ["高音萨克斯", "Soprano Sax"], ["中音萨克斯", "Alto Sax"], ["次中音萨克斯", "Tenor Sax"], ["上低音萨克斯", "Baritone Sax"],
  ["双簧管", "Oboe"], ["英国管", "English Horn"], ["大管", "Bassoon"], ["单簧管", "Clarinet"],
  // 9 笛管
  ["短笛", "Piccolo"], ["长笛", "Flute"], ["竖笛", "Recorder"], ["排箫", "Pan Flute"],
  ["吹瓶", "Blown Bottle"], ["尺八", "Shakuhachi"], ["口哨", "Whistle"], ["陶笛", "Ocarina"],
  // 10 合成主音
  ["方波主音", "Square Lead"], ["锯齿主音", "Sawtooth Lead"], ["汽笛风琴", "Calliope Lead"], ["气声主音", "Chiff Lead"],
  ["五度主音", "Charang Lead"], ["人声主音", "Voice Lead"], ["五度群主音", "Fifths Lead"], ["贝司主音", "Bass Lead"],
  // 11 合成铺底
  ["新世纪铺底", "New Age Pad"], ["温暖铺底", "Warm Pad"], ["多合成铺底", "Polysynth Pad"], ["合唱铺底", "Choir Pad"],
  ["弓弦铺底", "Bowed Pad"], ["金属铺底", "Metallic Pad"], ["光环铺底", "Halo Pad"], ["扫掠铺底", "Sweep Pad"],
  // 12 合成效果
  ["雨声", "Rain"], ["音轨", "Soundtrack"], ["水晶", "Crystal"], ["大气", "Atmosphere"],
  ["明亮", "Brightness"], ["水滴", "Drops"], ["回声", "Echoes"], ["科幻", "Sci-Fi"],
  // 13 民族乐器
  ["西塔琴", "Sitar"], ["班卓琴", "Banjo"], ["三味线", "Shamisen"], ["筝", "Koto"],
  ["卡林巴", "Kalimba"], ["风笛", "Bagpipe"], ["古提琴", "Fiddle"], ["唢呐", "Shanai"],
  // 14 打击乐
  ["铃铛", "Tinkle Bell"], ["阿哥哥铃", "Agogo"], ["钢鼓", "Steel Drums"], ["木鱼", "Woodblock"],
  ["太鼓", "Taiko Drum"], ["旋律鼓", "Melodic Tom"], ["合成鼓", "Synth Drum"], ["反镲", "Reverse Cymbal"],
  // 15 音效
  ["吉他换把", "Guitar Fret Noise"], ["呼吸声", "Breath Noise"], ["海浪", "Seashore"], ["鸟鸣", "Bird Tweet"],
  ["电话铃", "Telephone Ring"], ["直升机", "Helicopter"], ["掌声", "Applause"], ["枪声", "Gunshot"],
];

export const GM_INSTRUMENTS: GmInstrument[] = RAW.map(([zh, en], i) => ({
  program: i,
  zh,
  en,
  family: Math.floor(i / 8),
}));

export function gmInstrument(program: number): GmInstrument {
  return GM_INSTRUMENTS[Math.max(0, Math.min(127, Math.round(program)))];
}

export function gmLabel(program: number): string {
  return gmInstrument(program).zh;
}

/**
 * GM 家族 → 本机合成族。
 *
 * 映射原则：听感最近的合成/采样族优先。半音打击归电钢（钟琴类的泛音结构
 * 和电钢近似）；民族乐器归笛管（多数是吹奏类）；音效归铺底（它们是氛围，
 * 不是旋律）。定音鼓在 GM 里属于弦乐家族，按鼓组兜底。
 */
const FAMILY_TO_INSTRUMENT: InstrumentId[] = [
  "piano", // 0 钢琴
  "epiano", // 1 半音打击
  "organ", // 2 风琴
  "guitar", // 3 吉他
  "bass", // 4 贝司
  "strings", // 5 弦乐
  "strings", // 6 合奏
  "brass", // 7 铜管
  "reed", // 8 簧片
  "pipe", // 9 笛管
  "synth", // 10 合成主音
  "pad", // 11 合成铺底
  "pad", // 12 合成效果
  "pipe", // 13 民族乐器
  "drums", // 14 打击乐
  "pad", // 15 音效
];

export function familyInstrument(program: number): InstrumentId {
  const fam = gmInstrument(program).family;
  return FAMILY_TO_INSTRUMENT[fam] ?? "piano";
}

/** 特例：GM 47 定音鼓家族归弦乐，但发声按鼓组兜底更像那么回事 */
export function isPercussionProgram(program: number): boolean {
  return program >= 112 && program <= 119;
}

/** 轨道选择器的分组选项（antd Select 的 options 结构） */
export function gmSelectOptions(): { label: string; options: { value: number; label: string }[] }[] {
  return GM_FAMILIES.map((f) => ({
    label: `${f.zh} ${f.en}`,
    options: GM_INSTRUMENTS.filter((i) => i.family === f.id).map((i) => ({
      value: i.program,
      label: `${i.program} · ${i.zh}`,
    })),
  }));
}
