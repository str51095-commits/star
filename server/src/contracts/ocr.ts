import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createCanvas, type Canvas, type Image } from '@napi-rs/canvas';
import * as ort from 'onnxruntime-node';

/**
 * 从图片里认字。全部在本机运行，图片不会传到别处。
 * 用的是开源的 PP-OCRv4 模型：先找出哪里有字，再一行一行地认。
 */

export interface Box {
  /** 中心点、宽、高，单位都是像素；angle 是这行字倾斜的弧度 */
  cx: number;
  cy: number;
  w: number;
  h: number;
  angle: number;
}
export interface Word extends Box {
  text: string;
}

const MODELS = path.join(path.dirname(createRequire(import.meta.url).resolve('@gutenye/ocr-models/node')), 'assets');
// 识字时少占内存：用完就还，不预留；只用一个 CPU，不拖慢服务器上的其他程序
const OPTIONS: ort.InferenceSession.SessionOptions = { enableCpuMemArena: false, enableMemPattern: false, intraOpNumThreads: 1, interOpNumThreads: 1 };

/** 找字时把长边缩到这么大：太大占内存，太小会漏掉单个的字 */
const DETECT_SIDE = 1600;
const PIXEL_ON = 0.3;
const BOX_SCORE = 0.5;
const UNCLIP = 1.6;
const LINE_HEIGHT = 48;
const TEXT_SCORE = 0.5;
/** 模型没学会"檩"，总是在这几个字之间拿不准。后面跟着"条""托"时就是檩条、檩托 */
const PURLIN = ['標', '檸', '檀', '棕', '擦'];

export class Ocr {
  private constructor(
    private readonly det: ort.InferenceSession,
    private readonly rec: ort.InferenceSession,
    private readonly keys: string[],
  ) {}

  static async create(): Promise<Ocr> {
    const det = await ort.InferenceSession.create(path.join(MODELS, 'ch_PP-OCRv4_det_infer.onnx'), OPTIONS);
    const rec = await ort.InferenceSession.create(path.join(MODELS, 'ch_PP-OCRv4_rec_infer.onnx'), OPTIONS);
    const keys = readFileSync(path.join(MODELS, 'ppocr_keys_v1.txt'), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    return new Ocr(det, rec, ['', ...keys, ' ']);
  }

  async read(img: Canvas): Promise<Word[]> {
    fadeStamps(img);
    const words: Word[] = [];
    for (const b of await this.detect(img)) {
      const { text, score } = await this.recognize(img, b);
      if (text.trim() && score >= TEXT_SCORE) words.push({ ...b, text: text.trim() });
    }
    return words;
  }

  private async detect(img: Canvas): Promise<Box[]> {
    const k = Math.min(1, DETECT_SIDE / Math.max(img.width, img.height));
    const w = Math.max(32, Math.round((img.width * k) / 32) * 32);
    const h = Math.max(32, Math.round((img.height * k) / 32) * 32);
    const c = createCanvas(w, h);
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, w, h);
    const input = toTensor(g.getImageData(0, 0, w, h).data, w, h, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]);
    const out = await this.det.run({ [this.det.inputNames[0]!]: input });
    const map = out[this.det.outputNames[0]!]!.data as Float32Array;
    const sx = img.width / w;
    const sy = img.height / h;
    return textBoxes(map, w, h).map((b) => ({ cx: b.cx * sx, cy: b.cy * sy, w: b.w * sx, h: b.h * sy, angle: b.angle }));
  }

  private async recognize(img: Canvas, b: Box): Promise<{ text: string; score: number }> {
    // 竖着的细长框当成竖排的字，转过来再认
    const turn = b.h > b.w * 1.5;
    const [bw, bh] = turn ? [b.h, b.w] : [b.w, b.h];
    const w = Math.min(3200, Math.max(16, Math.round((bw / bh) * LINE_HEIGHT)));
    const c = createCanvas(w, LINE_HEIGHT);
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.fillStyle = '#fff';
    g.fillRect(0, 0, w, LINE_HEIGHT);
    g.translate(w / 2, LINE_HEIGHT / 2);
    g.scale(w / bw, LINE_HEIGHT / bh);
    g.rotate(-(b.angle + (turn ? Math.PI / 2 : 0)));
    g.translate(-b.cx, -b.cy);
    g.drawImage(img, 0, 0);
    const input = toTensor(g.getImageData(0, 0, w, LINE_HEIGHT).data, w, LINE_HEIGHT, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]);
    const out = (await this.rec.run({ [this.rec.inputNames[0]!]: input }))[this.rec.outputNames[0]!]!;
    const [, steps, classes] = out.dims as [number, number, number];
    const p = out.data as Float32Array;
    let text = '';
    let sum = 0;
    let n = 0;
    let prev = 0;
    let purlin = 0;
    for (let t = 0; t < steps; t++) {
      let best = 0;
      for (let i = 1; i < classes; i++) if (p[t * classes + i]! > p[t * classes + best]!) best = i;
      purlin = Math.max(purlin, PURLIN.reduce((a, k) => a + p[t * classes + this.keys.indexOf(k)]!, 0));
      if (best && best !== prev) {
        const ch = this.keys[best] ?? '';
        if (PURLIN.includes(text.at(-1) ?? '') && /[条托]/.test(ch)) text = text.slice(0, -1) + '檩';
        else if (purlin > 0.35 && /[条托]/.test(ch)) text += '檩';
        if (!PURLIN.includes(ch)) purlin = 0;
        text += ch;
        sum += p[t * classes + best]!;
        n++;
      }
      prev = best;
    }
    return { text, score: n ? sum / n : 0 };
  }
}

/** 红色的公章常压在字上。只留红色那一层：红章变得和白纸差不多，黑字还是黑的 */
function fadeStamps(img: Canvas): void {
  const g = img.getContext('2d');
  // 一段一段地处理，少占内存
  for (let y = 0; y < img.height; y += 200) {
    const part = g.getImageData(0, y, img.width, Math.min(200, img.height - y));
    const d = part.data;
    let hit = false;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i]!;
      if (r < 90 || r - Math.max(d[i + 1]!, d[i + 2]!) < 25) continue;
      d[i + 1] = d[i + 2] = r;
      hit = true;
    }
    if (hit) g.putImageData(part, 0, y);
  }
}

/** 图片变成模型要的格式：按蓝、绿、红三层排开并归一化 */
function toTensor(rgba: Uint8ClampedArray, w: number, h: number, mean: number[], std: number[]): ort.Tensor {
  const n = w * h;
  const d = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) {
    const from = 2 - c;
    for (let i = 0; i < n; i++) d[c * n + i] = (rgba[i * 4 + from]! / 255 - mean[c]!) / std[c]!;
  }
  return new ort.Tensor('float32', d, [1, 3, h, w]);
}

/** 从"这里有没有字"的概率图里，把连在一起的区域变成一个个（可以倾斜的）框 */
function textBoxes(map: Float32Array, w: number, h: number): Box[] {
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  const boxes: Box[] = [];
  for (let s = 0; s < map.length; s++) {
    if (seen[s] || map[s]! <= PIXEL_ON) continue;
    seen[s] = 1;
    stack.push(s);
    const edge: Array<[number, number]> = [];
    let sum = 0;
    let n = 0;
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w;
      const y = (i - x) / w;
      sum += map[i]!;
      n++;
      let inner = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (map[j]! <= PIXEL_ON) continue;
          inner++;
          if (!seen[j]) {
            seen[j] = 1;
            stack.push(j);
          }
        }
      }
      if (inner < 9) edge.push([x, y]);
    }
    if (n < 12 || sum / n < BOX_SCORE) continue;
    const r = minRect(edge);
    if (Math.min(r.w, r.h) < 3) continue;
    // 模型给的区域比字小一圈，按比例放大回来
    const grow = ((r.w * r.h * UNCLIP) / (2 * (r.w + r.h))) * 2;
    boxes.push({ ...r, w: r.w + grow, h: r.h + grow });
  }
  return boxes;
}

/** 能包住这些点的最小矩形；宽的一边算"横"，倾斜不超过 45 度 */
function minRect(points: Array<[number, number]>): Box {
  const hull = convexHull(points);
  let best: Box | null = null;
  for (let i = 0; i < hull.length; i++) {
    const [x1, y1] = hull[i]!;
    const [x2, y2] = hull[(i + 1) % hull.length]!;
    let a = Math.atan2(y2 - y1, x2 - x1) % (Math.PI / 2);
    if (a > Math.PI / 4) a -= Math.PI / 2;
    if (a < -Math.PI / 4) a += Math.PI / 2;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    let [u0, u1, v0, v1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const [x, y] of hull) {
      const u = x * cos + y * sin;
      const v = y * cos - x * sin;
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    const bw = u1 - u0 + 1;
    const bh = v1 - v0 + 1;
    if (best && bw * bh >= best.w * best.h) continue;
    const u = (u0 + u1) / 2;
    const v = (v0 + v1) / 2;
    best = { cx: u * cos - v * sin, cy: u * sin + v * cos, w: bw, h: bh, angle: a };
  }
  return best ?? { cx: points[0]![0], cy: points[0]![1], w: 1, h: 1, angle: 0 };
}

function convexHull(points: Array<[number, number]>): Array<[number, number]> {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const half = (list: Array<[number, number]>) => {
    const out: Array<[number, number]> = [];
    for (const q of list) {
      while (out.length > 1) {
        const [a, b] = [out[out.length - 2]!, out[out.length - 1]!];
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break;
        out.pop();
      }
      out.push(q);
    }
    out.pop();
    return out;
  };
  return [...half(p), ...half(p.reverse())];
}

/** 图片太大时先缩小，太小时放大一点，字才认得准 */
export function fitCanvas(img: Image | Canvas, side = 2400): Canvas {
  const long = Math.max(img.width, img.height);
  const k = Math.min(side / long, long < 1400 ? 1.6 : 1);
  const c = createCanvas(Math.max(1, Math.round(img.width * k)), Math.max(1, Math.round(img.height * k)));
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return c;
}
