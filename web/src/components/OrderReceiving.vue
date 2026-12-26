<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { showConfirmDialog, showImagePreview, showToast } from 'vant';
import OrderFiles from './OrderFiles.vue';
import ReasonDialog from './ReasonDialog.vue';
import UploadPicker from './UploadPicker.vue';
import { api, errorMessage } from '../api';
import { fmtTime } from '../format';
import { comma, fromScaled, toScaled } from '../money';
import type { ExceptionMethod, OrderDetail, OrderException } from '../types';

/** 单据页里付款以后的几块：到货、异常、退款、发票、评分 */
const props = defineProps<{ d: OrderDetail }>();
const emit = defineEmits<{ change: [] }>();
const r = computed(() => props.d.receiving!);
const can = computed(() => props.d.can);
const base = computed(() => `/orders/${props.d.order.id}`);
const ensureId = async () => props.d.order.id;

const busy = ref('');
async function act(name: string, fn: () => Promise<unknown>, ok: string): Promise<boolean> {
  if (busy.value) return false;
  busy.value = name;
  try {
    await fn();
    showToast({ message: ok, type: 'success' });
    return true;
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3500 });
    return false;
  } finally {
    busy.value = '';
    // 没成功多半是状态已经变了，也显示最新的
    emit('change');
  }
}
const ask = (o: { title: string; message: string; confirmButtonText: string }) =>
  showConfirmDialog(o).then(
    () => true,
    () => false,
  );

// ---- 作废一批验收、作废退款登记 ----
const voiding = ref<{ kind: 'deliveries' | 'refunds'; id: number } | null>(null);
const voidOpen = computed({ get: () => voiding.value !== null, set: (v) => !v && (voiding.value = null) });
const doVoid = (reason: string) => act('void', () => api.post(`${base.value}/${voiding.value!.kind}/${voiding.value!.id}/void`, { reason }), '已作废');

// ---- 数量不足 ----
const shortOpen = ref(false);
const short = reactive<{ lines: Array<{ itemId: number; name: string; unit: string; max: string; quantity: string }>; note: string; method: 'resend' | 'refund' | '' }>({ lines: [], note: '', method: '' });
const canShort = computed(() => can.value.exceptions && r.value.items.some((i) => i.canShort !== '0'));
function openShort() {
  short.lines = r.value.items.filter((i) => i.canShort !== '0').map((i) => ({ itemId: i.id, name: [i.name, i.spec].filter(Boolean).join(' '), unit: i.unit, max: i.canShort, quantity: i.canShort }));
  short.note = '';
  short.method = '';
  shortOpen.value = true;
}
async function saveShort() {
  const items = short.lines.filter((l) => toScaled(l.quantity || '0', 3) !== 0n).map((l) => ({ itemId: l.itemId, quantity: l.quantity }));
  if (!items.length) return showToast('请填写缺多少');
  if (await act('short', () => api.post(`${base.value}/shortages`, { items, note: short.note, method: short.method || null }), '已登记')) shortOpen.value = false;
}

// ---- 选处理方式 ----
const METHODS: Array<{ value: ExceptionMethod; name: string; hint: string }> = [
  { value: 'resend', name: '补货', hint: '供应商补发，到了再验收一次' },
  { value: 'exchange', name: '换货', hint: '退回去换，换来的再验收一次' },
  { value: 'refund', name: '退款', hint: '供应商退钱，到账后由财务登记' },
];
const picking = ref<OrderException | null>(null);
const methodOpen = computed({ get: () => picking.value !== null, set: (v) => !v && (picking.value = null) });
const methodActions = computed(() =>
  METHODS.filter((m) => m.value !== picking.value?.method && (picking.value?.type !== 'short' || m.value !== 'exchange')).map((m) => ({ name: m.name, subname: m.hint, value: m.value })),
);
async function choose(a: { value?: ExceptionMethod }) {
  const x = picking.value!;
  picking.value = null;
  await act('method', () => api.post(`${base.value}/exceptions/${x.id}/method`, { method: a.value }), '已登记');
}
function state(x: OrderException): string {
  if (x.closed) return x.method === 'refund' ? (x.free ? '赠送的，不用退钱' : '已退款') : `${x.methodLabel}已到，处理完了`;
  if (!x.method) return '还没定怎么处理';
  if (x.method === 'refund') return '退款，等到账后财务登记';
  return x.left === x.quantity ? `${x.methodLabel}，等对方发来再验收` : `${x.methodLabel}，还差 ${x.left} ${x.unit}`;
}

function progress(i: { id: number; quantity: string; accepted: string; awaiting: string }): { ok: boolean; text: string } {
  if (i.awaiting !== '0') return { ok: false, text: `还没到 ${i.awaiting}` };
  if (r.value.exceptions.some((x) => x.itemId === i.id && !x.closed)) return { ok: false, text: '等异常处理完' };
  return { ok: true, text: i.accepted === i.quantity ? '已到齐' : '剩下的已退款或不要了' };
}

// ---- 登记退款 ----
const due = computed(() => r.value.exceptions.filter((x) => x.refundDue));
const refundOpen = ref(false);
const refund = reactive<{ ids: number[]; amount: string; on: string; files: number[] }>({ ids: [], amount: '', on: '', files: [] });
const refundPicker = ref<InstanceType<typeof UploadPicker>>();
const expected = computed(() => fromScaled(due.value.filter((x) => refund.ids.includes(x.id)).reduce((a, x) => a + toScaled(x.amount, 2)!, 0n), 2, 2));
function openRefund() {
  Object.assign(refund, { ids: due.value.map((x) => x.id), on: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10), files: [] });
  refund.amount = expected.value;
  refundOpen.value = true;
}
/** 改了选哪几项，金额跟着重新带出来 */
function pickDue(ids: number[]) {
  refund.ids = ids;
  refund.amount = expected.value;
}
const dateOpen = ref(false);
const datePick = ref<string[]>([]);
const maxDate = new Date();
const minDate = new Date(maxDate.getFullYear() - 1, 0, 1);
function openDate() {
  datePick.value = refund.on.split('-');
  dateOpen.value = true;
}
async function saveRefund() {
  if (!refund.ids.length) return showToast('请选择这笔退款对应哪些物资');
  if (refundPicker.value?.busy) return showToast('凭证还在上传，请稍等');
  if (!refund.files.length) return showToast('请上传退款凭证');
  const differ = refund.amount && toScaled(refund.amount, 2) !== toScaled(expected.value, 2);
  if (!(await ask({ title: `${comma(refund.amount || '0')} 元已经到账？`, message: `${differ ? `按数量 × 单价算是 ${comma(expected.value)} 元，你填的不一样，请确认。` : ''}请看到银行到账以后再登记。`, confirmButtonText: '已到账，登记' }))) return;
  if (await act('refund', () => api.post(`${base.value}/refunds`, { exceptionIds: refund.ids, amount: refund.amount, refundedOn: refund.on, fileIds: refund.files }), '已登记')) refundOpen.value = false;
}

// ---- 发票 ----
async function setComplete(complete: boolean) {
  if (complete && !(await ask({ title: '发票都传齐了？', message: '确认以后不再提醒传发票；货也到齐的话，这张单就完成了。', confirmButtonText: '都传齐了' }))) return;
  await act('invoice', () => api.post(`${base.value}/invoices/complete`, { complete }), complete ? '已确认' : '已改回没传齐');
}

// ---- 评分 ----
const rating = reactive({ stars: 0, comment: '' });
const rate = () => (rating.stars ? act('rate', () => api.post(`${base.value}/rating`, rating), '谢谢评分') : showToast('请点星打分'));

const preview = (photos: Array<{ id: number }>, n: number) => showImagePreview({ images: photos.map((p) => `/api/attachments/${p.id}`), startPosition: n });
</script>

<template>
  <div class="section-title">到货</div>
  <van-cell-group inset>
    <van-cell v-for="i in r.items" :key="i.id" :title="i.name" :label="i.spec || undefined" class="prog">
      <template #value>
        <div>合格 {{ i.accepted }} / {{ i.quantity }} {{ i.unit }}</div>
        <div :class="progress(i).ok ? 'ok' : 'wait'">{{ progress(i).text }}</div>
      </template>
    </van-cell>
    <van-cell v-if="canShort" title="剩下的供应商不发了？登记数量不足" is-link class="blue" @click="openShort" />
  </van-cell-group>

  <div v-for="b in r.deliveries" :key="b.id" class="card batch" :class="{ gone: b.voided }">
    <div class="line">
      <b>第 {{ b.batchNo }} 批 · {{ b.on }}</b>
      <span v-if="b.voided" class="muted">已作废</span>
      <button v-else-if="can.voidDelivery" type="button" class="nav-link plain muted" @click="voiding = { kind: 'deliveries', id: b.id }">作废</button>
    </div>
    <div v-for="(i, n) in b.items" :key="n" class="got">
      {{ i.name }}：实收 {{ i.received }} {{ i.unit }}，合格 {{ i.accepted }}
      <div v-if="i.reason" class="danger-text">不合格原因：{{ i.reason }}</div>
    </div>
    <div v-if="b.remark" class="muted">备注：{{ b.remark }}</div>
    <div v-if="b.photos.length" class="thumbs">
      <img v-for="(p, n) in b.photos" :key="p.id" :src="`/api/attachments/${p.id}`" loading="lazy" :alt="`第 ${b.batchNo} 批照片 ${n + 1}`" @click="preview(b.photos, n)" />
    </div>
    <div class="muted small">{{ b.by }} 验收 · {{ fmtTime(b.at) }}</div>
    <div v-if="b.docs.length" class="muted small">{{ b.type === 'site' && b.docs.length > 1 ? '入库并出库到项目' : '入库单' }}：{{ b.docs.map((k) => k.no).join('、') }}</div>
    <div v-if="b.voided" class="small">作废原因：{{ b.voided.reason }}（{{ b.voided.by }} · {{ fmtTime(b.voided.at) }}）</div>
  </div>

  <template v-if="r.exceptions.length">
    <div class="section-title">到货异常</div>
    <div v-for="x in r.exceptions" :key="x.id" class="card batch">
      <div class="line">
        <b>{{ x.typeLabel }}：{{ x.name }} {{ x.quantity }} {{ x.unit }}</b>
        <van-tag :type="x.closed ? 'success' : x.method ? 'primary' : 'danger'" size="medium" class="stat">{{ x.closed ? '已处理' : x.method ? '处理中' : '待处理' }}</van-tag>
      </div>
      <div v-if="x.note" class="got">{{ x.note }}</div>
      <div class="got">{{ state(x) }}</div>
      <van-button v-if="can.exceptions && x.canChange" size="small" round :plain="!!x.method" type="primary" class="btn" @click="picking = x">{{ x.method ? '改处理方式' : '选怎么处理' }}</van-button>
    </div>
  </template>
  <div v-if="can.refund && due.length" class="fill"><van-button block round type="primary" @click="openRefund">登记退款到账</van-button></div>

  <template v-if="r.refunds.length">
    <div class="section-title">退款</div>
    <div v-for="k in r.refunds" :key="k.id" class="card batch" :class="{ gone: k.voided }">
      <div class="line">
        <b>{{ comma(k.amount) }} 元 · {{ k.on }} 到账</b>
        <span v-if="k.voided" class="muted">已作废</span>
        <button v-else-if="can.refund" type="button" class="nav-link plain muted" @click="voiding = { kind: 'refunds', id: k.id }">作废</button>
      </div>
      <div class="muted small">{{ k.by }} 登记 · {{ fmtTime(k.at) }}</div>
      <template v-if="k.files"><a v-for="f in k.files" :key="f.id" :href="`/api/attachments/${f.id}`" target="_blank" class="nav-link file">{{ f.name }}</a></template>
      <div v-else class="muted small">退款凭证 {{ k.fileCount }} 份</div>
      <div v-if="k.voided" class="small">作废原因：{{ k.voided.reason }}（{{ k.voided.by }} · {{ fmtTime(k.voided.at) }}）</div>
    </div>
  </template>

  <OrderFiles v-if="r.invoices" title="发票" path="invoices" :files="r.invoices" :enabled="d.filesEnabled" :can-edit="can.invoices" :ensure-id="ensureId" @change="emit('change')" />
  <template v-else>
    <div class="section-title">发票</div>
    <van-cell-group inset><van-cell :title="r.invoiceCount ? `已上传 ${r.invoiceCount} 份` : '还没上传'" /></van-cell-group>
  </template>
  <van-cell-group v-if="r.invoiceDone || (can.invoices && r.invoiceCount)" inset class="after">
    <van-cell center :title="r.invoiceDone ? '发票已全部上传' : '发票都传齐了吗？'" :label="r.invoiceDone ? `${r.invoiceDone.by} 确认 · ${fmtTime(r.invoiceDone.at)}` : '传齐了点右边，不再提醒'">
      <template v-if="can.invoices" #right-icon>
        <button v-if="r.invoiceDone" type="button" class="nav-link plain muted" @click="setComplete(false)">还没传齐</button>
        <van-button v-else size="small" round type="primary" :loading="busy === 'invoice'" @click="setComplete(true)">都传齐了</van-button>
      </template>
    </van-cell>
  </van-cell-group>

  <template v-if="can.rate || r.rating">
    <div class="section-title">供应商评分</div>
    <div class="card batch">
      <template v-if="r.rating">
        <van-rate :model-value="r.rating.stars" readonly />
        <div v-if="r.rating.comment" class="got">{{ r.rating.comment }}</div>
      </template>
      <template v-else>
        <div class="got">这次买得怎么样？点星打分，每张单只能评一次。</div>
        <van-rate v-model="rating.stars" :size="34" />
        <van-field v-model="rating.comment" type="textarea" rows="1" autosize maxlength="200" placeholder="写一句评价（可以不填）" class="comment" />
        <van-button block round type="primary" :loading="busy === 'rate'" @click="rate">提交评分</van-button>
      </template>
    </div>
  </template>

  <ReasonDialog
    v-model:show="voidOpen"
    :title="voiding?.kind === 'refunds' ? '作废这笔退款登记' : '作废这一批验收'"
    confirm-text="作废"
    :hint="voiding?.kind === 'refunds' ? '只用于登记填错的情况，作废后可以重新登记，记录会保留。' : '只用于填错的情况。作废后入库的数量会退出来，可以重新验收，记录会保留。'"
    :action="doVoid"
  />
  <van-action-sheet v-model:show="methodOpen" :actions="methodActions" title="怎么处理？" cancel-text="取消" @select="choose" />

  <van-popup v-model:show="shortOpen" position="bottom" round closeable class="sheet">
    <div class="sheet-title">登记数量不足</div>
    <div class="hint">只在供应商确定不再发的时候登记。只是分几批到的，不用登记，等下一批到了再验收。</div>
    <van-field v-for="l in short.lines" :key="l.itemId" v-model="l.quantity" :label="l.name" type="number" inputmode="decimal" label-width="55%" input-align="right" placeholder="不缺就空着">
      <template #extra>{{ l.unit }}</template>
    </van-field>
    <van-cell title="怎么处理">
      <template #label>
      <van-radio-group v-model="short.method" direction="horizontal" class="radios">
        <van-radio name="resend">补货</van-radio>
        <van-radio name="refund">退款</van-radio>
        <van-radio name="">还没定</van-radio>
      </van-radio-group>
      </template>
    </van-cell>
    <van-field v-model="short.note" label="说明" maxlength="200" placeholder="可以不填，如：厂家停产" />
    <div class="actions"><van-button block round type="primary" :loading="busy === 'short'" @click="saveShort">登记</van-button></div>
  </van-popup>

  <van-popup v-model:show="refundOpen" position="bottom" round closeable class="sheet">
    <div class="sheet-title">登记退款到账</div>
    <van-checkbox-group v-if="due.length > 1" :model-value="refund.ids" @update:model-value="pickDue($event as number[])">
      <van-cell v-for="x in due" :key="x.id" :title="`${x.name} ${x.quantity} ${x.unit}`" :label="`${x.typeLabel} · ${comma(x.amount)} 元`">
        <template #right-icon><van-checkbox :name="x.id" /></template>
      </van-cell>
    </van-checkbox-group>
    <van-cell v-else-if="due[0]" :title="`${due[0].name} ${due[0].quantity} ${due[0].unit}`" :label="due[0].typeLabel" />
    <van-field v-model="refund.amount" label="到账金额" type="number" inputmode="decimal" input-align="right" placeholder="实际到账多少">
      <template #extra>元</template>
    </van-field>
    <div class="hint">按数量 × 单价算是 {{ comma(expected) }} 元{{ Number(d.order.discount) ? '（已按比例减掉优惠）' : '' }}，和实际到账不一样可以改。</div>
    <van-cell title="到账日期" :value="refund.on" is-link @click="openDate" />
    <van-cell title="退款凭证" label="银行到账截图或回单，必须上传" />
    <div class="picks"><UploadPicker v-if="refundOpen" ref="refundPicker" v-model="refund.files" :path="`${base}/refund-files`" label="拍照或选文件" /></div>
    <div class="actions"><van-button block round type="primary" :loading="busy === 'refund'" @click="saveRefund">登记</van-button></div>
  </van-popup>
  <van-popup v-model:show="dateOpen" position="bottom" round>
    <van-date-picker v-model="datePick" title="到账日期" :min-date="minDate" :max-date="maxDate" @confirm="((refund.on = datePick.join('-')), (dateOpen = false))" @cancel="dateOpen = false" />
  </van-popup>
</template>

<style scoped>
.prog :deep(.van-cell__value) {
  flex: 1.2;
  color: var(--xh-text);
}
.ok {
  color: var(--xh-success);
}
.wait {
  color: #d97706;
}
.blue {
  color: var(--xh-primary);
}
.batch {
  margin-top: 0;
  font-size: 15px;
  line-height: 1.7;
}
.van-cell-group + .batch {
  margin-top: 12px;
}
.gone {
  background: #f3f4f6;
  color: var(--xh-text-3);
}
.gone b {
  text-decoration: line-through;
}
.line {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.line .nav-link,
.stat {
  flex: none;
}
.small {
  font-size: 13px;
}
.btn {
  margin-top: 8px;
}
.thumbs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 8px 0;
}
.thumbs img {
  width: 72px;
  height: 72px;
  border-radius: 8px;
  object-fit: cover;
  background: #e5e7eb;
}
.file {
  display: block;
  word-break: break-all;
}
.fill {
  padding: 0 12px;
}
.after {
  margin-top: 8px;
}
.after :deep(.van-cell__title) {
  flex: 1.6;
}
.comment {
  margin: 10px 0 14px;
  padding: 10px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
}
.sheet {
  max-height: 90%;
}
.radios {
  margin-top: 6px;
  font-size: 15px;
}
.sheet :deep(.van-field__extra) {
  margin-left: 6px;
}
.picks {
  padding: 4px 16px 0;
}
.sheet :deep(.van-cell__title) {
  flex: 1.2;
}
</style>
