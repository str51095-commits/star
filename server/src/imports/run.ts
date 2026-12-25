import type { Transaction } from 'kysely';
import type { Database } from '../db/schema.js';
import { todayCN } from '../lib/dates.js';
import { fromScaled, toScaled, trimDecimal } from '../lib/decimal.js';
import { materialKey, normalizeUnit, supplierKey } from '../lib/text.js';
import { applyAliases, insertMaterial, refreshSearch } from '../materials/service.js';
import {
  BANK_ACCOUNT_MESSAGE,
  insertSupplier,
  isCreditCode,
  isPhoneLike,
  looksLikeBankAccount,
  normalizeCreditCode,
  type SupplierInput,
} from '../suppliers/service.js';
import { cellDate, cellText, SHEET_NAMES, type CellValue, type ParsedSheet, type SheetRow } from './sheets.js';

export interface SheetResult {
  type: ParsedSheet['type'];
  sheetName: string;
  total: number;
  /** 会导入（或已导入）的行数 */
  success: number;
  /** 库里已经有、跳过的行数 */
  skipped: number;
  errors: Array<{ row: number; message: string }>;
}

export interface ImportResult {
  sheets: SheetResult[];
  /** 历史价格表里带出来的新供应商、新物资 */
  autoSuppliers: string[];
  autoMaterials: string[];
}

/** 一行有问题时抛出，记进出错明细，不影响别的行 */
class RowError extends Error {}
const fail = (msg: string): never => {
  throw new RowError(msg);
};

interface MaterialRef {
  id: number;
  priceUnit: string;
}

function text(cells: Record<string, CellValue>, key: string, label: string, max: number, required = false): string {
  const v = cellText(cells[key] ?? null);
  if (!v && required) fail(`${label}没有填`);
  if (/^#(REF|N\/A|VALUE|NAME|DIV\/0|NUM|NULL)/.test(v)) fail(`${label}是 Excel 的错误值 ${v}`);
  if (v.length > max) fail(`${label}太长了，最多 ${max} 个字`);
  return v;
}

function unitOf(cells: Record<string, CellValue>, key: string, label: string, required = false): string {
  const u = normalizeUnit(text(cells, key, label, 20, required));
  if (u.length > 10) fail(`${label}最多 10 个字`);
  return u;
}

function decimalOf(v: string, scale: number, label: string): string {
  const n = toScaled(v.replace(/^[¥￥]/, '').replace(/元$/, ''), scale);
  if (n === null) return fail(`${label}"${v}"不是正确的数字（最多 ${scale} 位小数）`);
  return fromScaled(n, scale);
}

/** 数量：Excel 算出来的可能有很多位小数，取 3 位 */
function quantityOf(cells: Record<string, CellValue>): string | null {
  const raw = cells.quantity ?? null;
  const v = typeof raw === 'number' && !Number.isInteger(raw) ? raw.toFixed(3) : text(cells, 'quantity', '数量', 30);
  if (!v) return null;
  const q = decimalOf(v, 3, '数量');
  return q === '0' ? fail('数量要大于 0') : q;
}

/**
 * 在一个事务里执行导入。只检查时也走同样的代码，最后由调用方回滚，
 * 所以"检查"和"真正导入"的结果一定一致。
 */
export async function runImport(
  trx: Transaction<Database>,
  sheets: ParsedSheet[],
  userId: number,
  fileName: string,
): Promise<ImportResult> {
  const result: ImportResult = { sheets: [], autoSuppliers: [], autoMaterials: [] };

  // 现有的供应商、物资先全部读出来，后面不用一行行查
  const suppliers = new Map<string, number>();
  const creditCodes = new Map<string, string>();
  for (const s of await trx.selectFrom('suppliers').select(['id', 'name', 'name_key', 'credit_code']).execute()) {
    suppliers.set(s.name_key, s.id);
    if (s.credit_code) creditCodes.set(s.credit_code, s.name);
  }
  const materials = new Map<string, MaterialRef>();
  const mKey = (name: string, spec: string) => `${materialKey(name)}\n${materialKey(spec)}`;
  const all = await trx.selectFrom('materials').select(['id', 'name_key', 'spec_key', 'price_unit', 'merged_into']).execute();
  const byId = new Map(all.map((m) => [m.id, m]));
  for (const m of all) {
    // 已经合并的，直接算到保留的那条上
    const target = m.merged_into ? (byId.get(m.merged_into) ?? m) : m;
    materials.set(`${m.name_key}\n${m.spec_key}`, { id: target.id, priceUnit: target.price_unit });
  }

  // 供应商表、物资表里有问题的那几行：价格表里再提到它们时不自动新增，
  // 否则会建出一条缺资料的，改好后再导入又被当成"已经有了"跳过
  const badSuppliers = new Set<string>();
  const badMaterials = new Set<string>();

  async function importSupplier({ cells }: SheetRow): Promise<boolean> {
    const name = text(cells, 'name', '公司全称', 100, true);
    if (suppliers.has(supplierKey(name))) return false;
    const rawCode = cells.creditCode ?? null;
    if (typeof rawCode === 'number') fail('统一社会信用代码被 Excel 当成了数字，后几位可能已经变成 0。请把这一格改成文本格式，重新填一次');
    const creditCode = normalizeCreditCode(text(cells, 'creditCode', '统一社会信用代码', 40)) || null;
    if (creditCode && !isCreditCode(creditCode)) fail('统一社会信用代码应该是 18 位数字和大写字母');
    if (creditCode && creditCodes.has(creditCode)) fail(`统一社会信用代码和"${creditCodes.get(creditCode)}"一样，可能是同一家公司`);
    const phone = text(cells, 'phone', '电话', 50) || null;
    if (phone && !isPhoneLike(phone)) fail(`电话"${phone}"格式不对`);
    const s: SupplierInput = {
      name,
      creditCode,
      contact: text(cells, 'contact', '联系人', 50) || null,
      phone,
      address: text(cells, 'address', '地址', 200) || null,
      mainProducts: text(cells, 'mainProducts', '主营物资', 300) || null,
      invoiceInfo: text(cells, 'invoiceInfo', '开票信息', 500) || null,
    };
    for (const [label, v] of [['开票信息', s.invoiceInfo], ['主营物资', s.mainProducts], ['地址', s.address]] as const) {
      if (v && looksLikeBankAccount(v, creditCode)) fail(label + BANK_ACCOUNT_MESSAGE);
    }
    suppliers.set(supplierKey(name), await insertSupplier(trx, s, userId, { approved: true }));
    if (creditCode) creditCodes.set(creditCode, name);
    return true;
  }

  async function importMaterial({ cells }: SheetRow): Promise<boolean> {
    const name = text(cells, 'name', '物资名称', 100, true);
    const spec = text(cells, 'spec', '规格型号', 150);
    const priceUnit = unitOf(cells, 'priceUnit', '计价单位', true);
    const exists = materials.get(mKey(name, spec));
    if (exists) {
      if (exists.priceUnit !== priceUnit) fail(`库里已经有这种物资，计价单位是"${exists.priceUnit}"，这里写的是"${priceUnit}"`);
      return false;
    }
    const stockUnit = unitOf(cells, 'stockUnit', '库存单位') || priceUnit;
    let factor = '1';
    if (stockUnit !== priceUnit) {
      const v = text(cells, 'unitsPerStock', '换算', 30);
      if (!v) fail(`换算没有填：1 ${stockUnit}等于多少 ${priceUnit}？`);
      factor = decimalOf(v, 6, '换算');
      if (factor === '0') fail('换算要大于 0');
    }
    const lowText = text(cells, 'lowStock', '低库存线', 30);
    const lowStock = lowText ? decimalOf(lowText, 3, '低库存线') : null;
    const aliases = text(cells, 'aliases', '别名', 1000)
      .split(/[、,，;；/|]/)
      .map((a) => a.trim())
      .filter(Boolean);
    if (aliases.length > 20) fail('别名最多 20 个');
    if (aliases.some((a) => a.length > 100)) fail('一个别名最多 100 个字');
    const category = text(cells, 'category', '分类', 30) || '其他';
    const id = await insertMaterial(trx, { name, spec, category, priceUnit, stockUnit, unitsPerStock: factor }, userId);
    if (lowStock !== null) await trx.updateTable('materials').set({ low_stock: lowStock }).where('id', '=', id).execute();
    if (aliases.length) {
      await applyAliases(trx, id, aliases, userId);
      await refreshSearch(trx, id);
    }
    materials.set(mKey(name, spec), { id, priceUnit });
    return true;
  }

  // ---- 历史价格 ----
  interface PriceRow {
    material_id: number;
    supplier_id: number;
    project_name: string | null;
    purchased_on: string;
    unit_price: string;
    quantity: string | null;
  }
  const newPrices: PriceRow[] = [];
  const priceKey = (p: PriceRow) =>
    [p.material_id, p.supplier_id, p.purchased_on, trimDecimal(p.unit_price), p.quantity === null ? '' : trimDecimal(p.quantity), p.project_name ?? ''].join('|');
  /** 库里已经有几条一模一样的：重复导入同一个文件时用来跳过 */
  const existing = new Map<string, number>();
  if (sheets.some((s) => s.type === 'prices')) {
    const rows = await trx
      .selectFrom('imported_prices')
      .select(['material_id', 'supplier_id', 'project_name', 'purchased_on', 'unit_price', 'quantity'])
      .where('voided_at', 'is', null)
      .execute();
    for (const r of rows) existing.set(priceKey(r), (existing.get(priceKey(r)) ?? 0) + 1);
  }
  const today = todayCN();

  async function importPrice({ cells }: SheetRow): Promise<boolean> {
    // 先把整行检查完再新增供应商、物资，出错的行不会留下半截数据
    if (!cellText(cells.date ?? null)) fail('采购日期没有填');
    const date = cellDate(cells.date ?? null);
    if (!date) return fail(`采购日期"${cellText(cells.date ?? null)}"看不懂，请写成 2026-03-15 这样`);
    if (date > today) fail(`采购日期 ${date} 还没到`);
    if (date < '2000-01-01') fail(`采购日期 ${date} 太早了，请核对`);
    const supplier = text(cells, 'supplier', '供应商', 100, true);
    const name = text(cells, 'name', '物资名称', 100, true);
    const spec = text(cells, 'spec', '规格型号', 150);
    const price = decimalOf(text(cells, 'price', '含税单价', 30, true), 6, '含税单价');
    if (price === '0') fail('含税单价要大于 0');
    const quantity = quantityOf(cells);
    const project = text(cells, 'project', '项目', 100) || null;
    const unit = unitOf(cells, 'priceUnit', '计价单位');
    let material = materials.get(mKey(name, spec));
    if (material && unit && unit !== material.priceUnit) {
      fail(`计价单位写的是"${unit}"，库里这种物资按"${material.priceUnit}"计价，单价没法比`);
    }
    if (!material && !unit) fail('这是新物资，请填计价单位');

    let supplierId = suppliers.get(supplierKey(supplier));
    if (!supplierId && badSuppliers.has(supplierKey(supplier))) fail(`"供应商"表里"${supplier}"那一行有问题，请先改好`);
    if (!material && badMaterials.has(mKey(name, spec))) fail(`"物资"表里"${[name, spec].filter(Boolean).join(' ')}"那一行有问题，请先改好`);
    if (!supplierId) {
      supplierId = await insertSupplier(
        trx,
        { name: supplier, creditCode: null, contact: null, phone: null, address: null, mainProducts: null, invoiceInfo: null },
        userId,
        { approved: true },
      );
      suppliers.set(supplierKey(supplier), supplierId);
      result.autoSuppliers.push(supplier);
    }
    if (!material) {
      const id = await insertMaterial(trx, { name, spec, category: '其他', priceUnit: unit, stockUnit: unit, unitsPerStock: '1' }, userId);
      material = { id, priceUnit: unit };
      materials.set(mKey(name, spec), material);
      result.autoMaterials.push([name, spec].filter(Boolean).join(' ') + `（按${unit}计价）`);
    }
    const p: PriceRow = { material_id: material.id, supplier_id: supplierId, project_name: project, purchased_on: date, unit_price: price, quantity };
    const left = existing.get(priceKey(p)) ?? 0;
    if (left > 0) {
      existing.set(priceKey(p), left - 1);
      return false;
    }
    newPrices.push(p);
    return true;
  }

  const handlers = { suppliers: importSupplier, materials: importMaterial, prices: importPrice };
  for (const sheet of sheets) {
    const r: SheetResult = { type: sheet.type, sheetName: SHEET_NAMES[sheet.type], total: sheet.rows.length, success: 0, skipped: 0, errors: [] };
    for (const row of sheet.rows) {
      try {
        if (await handlers[sheet.type](row)) r.success++;
        else r.skipped++;
      } catch (err) {
        if (!(err instanceof RowError)) throw err;
        r.errors.push({ row: row.row, message: err.message });
        const name = cellText(row.cells.name ?? null);
        if (sheet.type === 'suppliers') badSuppliers.add(supplierKey(name));
        if (sheet.type === 'materials') badMaterials.add(mKey(name, cellText(row.cells.spec ?? null)));
      }
    }
    const batch = await trx
      .insertInto('import_batches')
      .values({
        type: r.type,
        file_name: fileName,
        total_rows: r.total,
        success_rows: r.success,
        skipped_rows: r.skipped,
        failed_rows: r.errors.length,
        errors: r.errors.length ? JSON.stringify(r.errors) : null,
        imported_by: userId,
      })
      .executeTakeFirstOrThrow();
    if (sheet.type === 'prices') {
      const batchId = Number(batch.insertId);
      for (let i = 0; i < newPrices.length; i += 500) {
        await trx
          .insertInto('imported_prices')
          .values(newPrices.slice(i, i + 500).map((p) => ({ ...p, batch_id: batchId })))
          .execute();
      }
    }
    result.sheets.push(r);
  }
  return result;
}
