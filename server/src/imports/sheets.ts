import ExcelJS from 'exceljs';
import { validDate } from '../lib/dates.js';
import { AppError, badRequest } from '../lib/errors.js';
import { cleanText } from '../lib/text.js';

export type SheetType = 'suppliers' | 'materials' | 'prices';
export const SHEET_NAMES: Record<SheetType, string> = { suppliers: '供应商', materials: '物资', prices: '历史价格' };
export const SHEET_ORDER: SheetType[] = ['suppliers', 'materials', 'prices'];
export const MAX_ROWS = 5000;

export interface Column {
  key: string;
  title: string;
  required?: boolean;
  /** 别的常见叫法，方便直接用你们现有的表 */
  also?: string[];
  width: number;
  note: string;
  example: string;
}

export const COLUMNS: Record<SheetType, Column[]> = {
  suppliers: [
    { key: 'name', title: '公司全称', required: true, also: ['供应商', '供应商名称', '供应商全称', '公司名称', '单位名称'], width: 32, note: '和营业执照一致', example: '银川某某电缆有限公司' },
    { key: 'contact', title: '联系人', also: ['联系人姓名'], width: 12, note: '可以先空着', example: '王经理' },
    { key: 'phone', title: '电话', also: ['联系电话', '手机', '手机号', '联系方式'], width: 18, note: '可以先空着', example: '13900000000' },
    { key: 'creditCode', title: '统一社会信用代码', also: ['信用代码', '税号', '纳税人识别号'], width: 24, note: '18 位，可以先空着', example: '' },
    { key: 'address', title: '地址', also: ['公司地址', '联系地址'], width: 30, note: '可以先空着', example: '银川市金凤区某某路 1 号' },
    { key: 'mainProducts', title: '主营物资', also: ['主营', '主营产品', '经营范围', '供应物资'], width: 24, note: '可以先空着', example: '电缆、桥架' },
    { key: 'invoiceInfo', title: '开票信息', width: 30, note: '可以先空着。不要填银行账号', example: '' },
  ],
  materials: [
    { key: 'name', title: '物资名称', required: true, also: ['名称', '品名', '材料名称', '产品名称', '物料名称'], width: 20, note: '', example: '单晶组件' },
    { key: 'spec', title: '规格型号', also: ['规格', '型号', '规格/型号'], width: 24, note: '规格不同就分开写成两行', example: '550W' },
    { key: 'category', title: '分类', also: ['类别', '物资分类'], width: 12, note: '组件、逆变器、电缆、并网柜、支架、其他', example: '组件' },
    { key: 'priceUnit', title: '计价单位', required: true, also: ['单位', '单价单位'], width: 12, note: '单价按什么算，如 W、米、台', example: 'W' },
    { key: 'stockUnit', title: '库存单位', width: 12, note: '仓库里按什么数，如 块。和计价单位一样就空着', example: '块' },
    { key: 'unitsPerStock', title: '换算', also: ['换算关系', '换算系数'], width: 14, note: '1 个库存单位等于多少计价单位，如 1 块 = 550 W 就填 550', example: '550' },
    { key: 'aliases', title: '别名', also: ['别称', '俗称'], width: 24, note: '平时的叫法，几个之间用顿号隔开', example: '光伏板、太阳能板' },
    { key: 'lowStock', title: '低库存线', also: ['最低库存', '安全库存'], width: 12, note: '库存少于多少时提醒，按库存单位；不提醒就空着', example: '20' },
  ],
  prices: [
    { key: 'date', title: '采购日期', required: true, also: ['日期', '购买日期', '下单日期', '时间'], width: 14, note: '如 2026-03-15', example: '2026-03-15' },
    { key: 'supplier', title: '供应商', required: true, also: ['供应商名称', '供应商全称', '公司全称', '供货单位'], width: 32, note: '写公司全称', example: '银川某某电缆有限公司' },
    { key: 'name', title: '物资名称', required: true, also: ['名称', '品名', '物资', '材料名称', '产品名称', '物料名称'], width: 20, note: '', example: '电力电缆' },
    { key: 'spec', title: '规格型号', also: ['规格', '型号', '规格/型号'], width: 24, note: '', example: 'YJV22-3×95' },
    { key: 'priceUnit', title: '计价单位', also: ['单位', '单价单位'], width: 12, note: '库里已经有的物资可以空着；新物资必须填', example: '米' },
    { key: 'price', title: '含税单价', required: true, also: ['单价', '价格', '含税价', '单价(元)'], width: 14, note: '元，最多 6 位小数', example: '55.9' },
    { key: 'quantity', title: '数量', also: ['采购数量'], width: 12, note: '按计价单位算（组件填多少 W），可以空着', example: '500' },
    { key: 'project', title: '项目', also: ['所属项目', '项目名称', '工程名称'], width: 24, note: '可以空着', example: '某某屋顶光伏项目' },
  ],
};

/** 列名比较时忽略空格、星号和括号里的说明 */
function headerKey(v: string): string {
  return cleanText(v).normalize('NFKC').replace(/\(.*?\)/g, '').replace(/[\s*:：]/g, '').toLowerCase();
}

export interface SheetRow {
  row: number;
  cells: Record<string, CellValue>;
}
export type CellValue = string | number | Date | null;
export interface ParsedSheet {
  type: SheetType;
  sheetName: string;
  rows: SheetRow[];
}

/** 公式取结果，富文本、超链接取文字 */
function plain(v: ExcelJS.CellValue): CellValue {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'string' || v instanceof Date) return v;
  if (typeof v === 'boolean') return v ? '是' : '否';
  if ('error' in v) return `${v.error}`;
  if ('richText' in v) return v.richText.map((r) => r.text).join('');
  if ('result' in v || 'formula' in v || 'sharedFormula' in v) return plain((v as { result?: ExcelJS.CellValue }).result ?? null);
  if ('text' in v) return plain(v.text as ExcelJS.CellValue);
  return null;
}

export function cellText(v: CellValue): string {
  if (v === null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number') return numberText(v);
  return cleanText(v);
}

/** Excel 里的数字是浮点数（55.9 可能存成 55.900000000000006），统一取 6 位小数 */
function numberText(n: number): string {
  if (!Number.isFinite(n)) return '';
  return Number.isInteger(n) ? n.toLocaleString('en-US', { useGrouping: false }) : n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

/** 采购日期：Excel 日期格子，或"2026-3-15""2026/3/15""2026年3月15日""20260315"这样的文字 */
export function cellDate(v: CellValue): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = cellText(v).replace(/\s.*$/, '');
  const m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(s) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  return m ? validDate(Number(m[1]), Number(m[2]), Number(m[3])) : null;
}

function matchHeader(values: Map<number, string>, type: SheetType): Map<string, number> | null {
  const found = new Map<string, number>();
  const used = new Set<number>();
  // 先找完全一致的列名，再找别的叫法，免得"名称"抢了"供应商名称"的位置
  for (const pass of ['title', 'also'] as const) {
    for (const col of COLUMNS[type]) {
      if (found.has(col.key)) continue;
      const names = (pass === 'title' ? [col.title] : (col.also ?? [])).map(headerKey);
      for (const name of names) {
        const hit = [...values].find(([i, v]) => v === name && !used.has(i));
        if (hit) {
          found.set(col.key, hit[0]);
          used.add(hit[0]);
          break;
        }
      }
    }
  }
  return COLUMNS[type].every((c) => !c.required || found.has(c.key)) ? found : null;
}

function guessType(sheetName: string): SheetType[] {
  if (/说明/.test(sheetName)) return [];
  if (/价格|单价|采购/.test(sheetName)) return ['prices'];
  if (/供应商/.test(sheetName)) return ['suppliers'];
  if (/物资|材料|物料/.test(sheetName)) return ['materials'];
  // 看不出来就按列名判断，要求多的先试
  return ['prices', 'materials', 'suppliers'];
}

export async function readWorkbook(buf: Buffer): Promise<ParsedSheet[]> {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0) {
    throw badRequest('这是旧格式的 Excel（.xls）或加了密码的文件。请用 Excel 或 WPS 打开，另存为 .xlsx 格式（不加密码）再上传');
  }
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    throw badRequest('这个文件打不开，请确认是 .xlsx 格式的 Excel 文件');
  }
  const out: ParsedSheet[] = [];
  for (const ws of wb.worksheets) {
    if (ws.state !== 'visible' || !ws.actualRowCount) continue;
    const types = guessType(ws.name);
    let matched: { type: SheetType; columns: Map<string, number>; headerRow: number } | null = null;
    // 前 10 行里找列名那一行（上面可能有大标题）
    for (let r = 1; r <= Math.min(10, ws.rowCount) && !matched; r++) {
      const values = new Map<number, string>();
      ws.getRow(r).eachCell((cell, i) => {
        const t = headerKey(cellText(plain(cell.value)));
        if (t) values.set(i, t);
      });
      for (const type of types) {
        const columns = matchHeader(values, type);
        if (columns) {
          matched = { type, columns, headerRow: r };
          break;
        }
      }
    }
    if (!matched) {
      if (types.length === 1) {
        const need = COLUMNS[types[0]!].filter((c) => c.required).map((c) => c.title);
        throw badRequest(`"${ws.name}"表里找不到需要的列。必须有：${need.join('、')}`);
      }
      continue;
    }
    if (out.some((s) => s.type === matched.type)) {
      throw badRequest(`文件里有两张"${SHEET_NAMES[matched.type]}"表，请合成一张再上传`);
    }
    const rows: SheetRow[] = [];
    ws.eachRow({ includeEmpty: false }, (row, n) => {
      if (n <= matched.headerRow) return;
      const cells: Record<string, CellValue> = {};
      let any = false;
      for (const [key, col] of matched.columns) {
        const v = plain(row.getCell(col).value);
        cells[key] = v;
        if (cellText(v)) any = true;
      }
      if (any) rows.push({ row: n, cells });
    });
    if (rows.length > MAX_ROWS) throw badRequest(`"${ws.name}"表超过 ${MAX_ROWS} 行，请分成几个文件导入`);
    if (rows.length) out.push({ type: matched.type, sheetName: ws.name, rows });
  }
  if (!out.length) throw badRequest('文件里没有找到可以导入的内容。请用下载的模板填写，列名不要改');
  return out.sort((a, b) => SHEET_ORDER.indexOf(a.type) - SHEET_ORDER.indexOf(b.type));
}

export async function buildTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const help = wb.addWorksheet('填写说明');
  help.columns = [{ width: 14 }, { width: 20 }, { width: 10 }, { width: 58 }, { width: 28 }];
  help.addRow(['采购系统 Excel 导入模板']).font = { bold: true, size: 16 };
  for (const line of [
    '1. 后面有三张表：供应商、物资、历史价格。用不到的表空着就行，不用删。',
    '2. 只有历史价格的，只填"历史价格"一张表也可以，系统会自动把里面的供应商和物资加进库里。',
    '3. 组件这类"按 W 计价、按块入库"的物资，请在"物资"表里也写一行，填好换算。',
    '4. 库里已经有的会自动跳过，同一个文件重复导入也不会重复增加。',
    '5. 不要填银行账号。收款账户以后由财务付款时填写。',
    '6. 上传后会先检查，告诉你哪一行有问题；你点确认才会真正导入。',
  ]) {
    help.addRow([line]);
  }
  help.addRow([]);
  const head = help.addRow(['表', '列名', '必填', '怎么填', '例子']);
  head.font = { bold: true };
  for (const type of SHEET_ORDER) {
    for (const c of COLUMNS[type]) help.addRow([SHEET_NAMES[type], c.title, c.required ? '必填' : '', c.note, c.example]);
  }
  for (const type of SHEET_ORDER) {
    const ws = wb.addWorksheet(SHEET_NAMES[type], { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = COLUMNS[type].map((c) => ({
      header: c.title + (c.required ? '*' : ''),
      key: c.key,
      width: c.width,
      // 电话、信用代码、规格按文字存，Excel 不会改成科学计数
      style: ['phone', 'creditCode', 'spec', 'name', 'date'].includes(c.key) ? { numFmt: '@' } : {},
    }));
    const row = ws.getRow(1);
    row.font = { bold: true };
    row.eachCell((cell, i) => {
      const c = COLUMNS[type][i - 1]!;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c.required ? 'FFFFE7BA' : 'FFE6F4FF' } };
      if (c.note) cell.note = c.note;
    });
  }
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}

export function tooLarge(): AppError {
  return new AppError(413, '文件太大（最多 2MB）。请只保留文字和数字，去掉图片');
}
