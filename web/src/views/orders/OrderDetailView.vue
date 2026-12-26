<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import CompareLine from '../../components/CompareLine.vue';
import OrderFiles from '../../components/OrderFiles.vue';
import OrderReceiving from '../../components/OrderReceiving.vue';
import PriceHistory from '../../components/PriceHistory.vue';
import ReasonDialog from '../../components/ReasonDialog.vue';
import { api, errorMessage } from '../../api';
import { newKey } from '../../drafts';
import { accountText, fmtTime, orderTag } from '../../format';
import { comma, priceQuantity } from '../../money';
import type { DeliveryType, OrderDetail } from '../../types';

const route = useRoute();
const router = useRouter();
const no = computed(() => String(route.params.no));
const d = ref<OrderDetail | null>(null);
const o = computed(() => d.value!.order);
const loading = ref(true);
const error = ref('');
const historyId = ref(0);

async function load() {
  error.value = '';
  try {
    d.value = await api.get<OrderDetail>(`/orders/${encodeURIComponent(no.value)}`);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
watch(
  no,
  (v) => {
    if (!v) return;
    loading.value = true;
    void load();
  },
  { immediate: true },
);

// 进度条：填单 → 审批 → 付款 → 到货 → 完成
const STEPS = ['填单', '审批', '付款', '到货', '完成'];
const step = computed(() => ({ draft: 0, to_fill: 0, rejected: 0, revising: 0, pending: 1, to_pay: 2, to_receive: 3, partial: 3, to_invoice: 4, done: 5, voided: -1 })[o.value.status]);

const busy = ref('');
async function act(name: string, fn: () => Promise<unknown>, ok: string): Promise<boolean> {
  if (busy.value) return false;
  busy.value = name;
  try {
    await fn();
    showToast({ message: ok, type: 'success' });
    await load();
    return true;
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3500 });
    // 多半是状态已经变了，顺便显示最新的
    await load();
    return false;
  } finally {
    busy.value = '';
  }
}
/** 从待审批列表点进来的，批完自动回到列表 */
function backToList() {
  if (String(window.history.state?.back ?? '').startsWith('/approvals')) router.back();
}

async function approve() {
  const f = d.value!.flags;
  const notes = [f.newSupplier && '这是新供应商，批准后就算通过。', f.overRise && '有物资比上次涨价超过 10%。'].filter(Boolean).join('');
  try {
    await showConfirmDialog({ title: `批准付款 ${comma(o.value.total)} 元？`, message: `${notes}批准后直接到财务付款，供应商、物资、单价和数量不能再改。`, confirmButtonText: '批准' });
  } catch {
    return;
  }
  if (await act('approve', () => api.post(`/orders/${o.value.id}/approve`, { version: o.value.version }), '已批准')) backToList();
}
const rejectOpen = ref(false);
const voidOpen = ref(false);
async function reject(reason: string) {
  const ok = await act('reject', () => api.post(`/orders/${o.value.id}/reject`, { version: o.value.version, reason }), '已驳回');
  if (ok) backToList();
  return ok;
}
const voidPayOpen = ref(false);
const voidPayment = (reason: string) => act('voidPay', () => api.post(`/orders/${o.value.id}/payment/void`, { reason }), '已作废，可以重新登记');
const doVoid = (reason: string) => act('void', () => api.post(`/orders/${o.value.id}/void`, { reason }), '已作废');
async function revise() {
  try {
    const pending = o.value.status === 'pending';
    await showConfirmDialog({
      title: pending ? '撤回这张单？' : '撤回修改？',
      message: pending ? '还没审批。撤回后可以修改，改完要重新提交。' : '改完以后要重新提交，再审批一次。',
      confirmButtonText: pending ? '撤回' : '撤回修改',
    });
  } catch {
    return;
  }
  if (await act('revise', () => api.post(`/orders/${o.value.id}/revise`), '已撤回，请修改')) await router.push(`/orders/${o.value.id}/edit`);
}
async function copy() {
  busy.value = 'copy';
  try {
    const r = await api.post<{ id: number }>(`/orders/${o.value.id}/copy`, { clientKey: newKey() });
    await router.push(`/orders/${r.id}/edit`);
  } catch (err) {
    showToast(errorMessage(err));
  } finally {
    busy.value = '';
  }
}

// ---- 改到货信息 ----
const deliveryOpen = ref(false);
const dateOpen = ref(false);
const datePick = ref<string[]>([]);
const minDate = new Date();
const maxDate = new Date(minDate.getFullYear() + 2, 11, 31);
const dv = reactive<{ expectedOn: string | null; deliveryType: DeliveryType; address: string; receiver: string }>({ expectedOn: null, deliveryType: 'warehouse', address: '', receiver: '' });
function openDelivery() {
  Object.assign(dv, { expectedOn: o.value.expectedOn, deliveryType: o.value.deliveryType, address: o.value.address ?? '', receiver: o.value.receiver ?? '' });
  deliveryOpen.value = true;
}
function openDate() {
  datePick.value = (dv.expectedOn ?? '').split('-');
  dateOpen.value = true;
}
async function saveDelivery() {
  if (await act('delivery', () => api.put(`/orders/${o.value.id}/delivery`, dv), '已保存')) deliveryOpen.value = false;
}

const FIELD: Record<string, string> = { expected_on: '预计到货日', delivery_type: '收货方式', address: '收货地点', receiver: '收货人' };
const show = (v: unknown) => (v === 'warehouse' ? '仓库' : v === 'site' ? '项目现场' : v || '空');
function logDetail(l: OrderDetail['logs'][number]): string {
  const x = l.detail ?? {};
  const names = (x.items as string[] | undefined)?.join('、') ?? '';
  if (l.action === 'receive') return `第 ${String(x.batchNo)} 批：${(x.items as Array<Record<string, string>>).map((i) => `${i.name} 实收 ${i.received} ${i.unit}，合格 ${i.accepted}`).join('；')}`;
  if (l.action === 'void_delivery') return `第 ${String(x.batchNo)} 批\n原因：${String(x.reason)}`;
  if (l.action === 'shortage') return [names, x.method ? `处理方式：${String(x.method)}` : '还没定怎么处理', x.note].filter(Boolean).join('\n');
  if (l.action === 'exception_method') return `${names}：${x.from ? `${String(x.from)} → ` : ''}${String(x.method)}`;
  if (l.action === 'refund') return `${comma(String(x.amount))} 元，${String(x.refundedOn)} 到账${x.expected !== x.amount ? `（按单价算 ${comma(String(x.expected))} 元）` : ''}\n${names}`;
  if (l.action === 'void_refund') return `${comma(String(x.amount))} 元\n原因：${String(x.reason)}`;
  if (l.action === 'rate') return `${String(x.stars)} 星`;
  if (typeof x.reason === 'string') return `原因：${x.reason}`;
  if (l.action === 'pay') {
    const w = (x.warnings as string[] | undefined) ?? [];
    const notes = [w.includes('account_changed') && '账户和上次不同', w.includes('holder_mismatch') && '户名和供应商名称不一致'].filter(Boolean);
    return `${comma(String(x.amount))} 元，付款日期 ${String(x.paidOn)}${notes.length ? `\n${notes.join('，')}，已确认核实` : ''}`;
  }
  if (x.changes) return Object.entries(x.changes as Record<string, [unknown, unknown]>).map(([k, [a, b]]) => `${FIELD[k] ?? k}：${show(a)} → ${show(b)}`).join('；');
  if (l.action === 'submit') return `${comma(String(x.total))} 元，${String(x.supplier)}`;
  return '';
}
const ensureId = async () => o.value.id;
</script>

<template>
  <div class="page with-bar">
    <PageHeader :title="d?.can.approve ? '审批' : '采购单'" />
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="error || !d" image="error" :description="error" />
    <template v-else>
      <div class="card">
        <div class="line">
          <span class="muted">{{ o.orderNo }}</span>
          <van-tag :type="orderTag[o.status]" size="large">{{ o.statusLabel }}</van-tag>
        </div>
        <div class="money">{{ comma(o.total) }} <small>元</small></div>
        <div class="muted">含运费 {{ comma(o.freight) }}<template v-if="Number(o.discount)">，已减优惠 {{ comma(o.discount) }}</template></div>
        <div v-if="o.urgent" class="note bad"><b>加急</b>：{{ o.urgentReason }}</div>
        <div v-if="d.receiving?.overdueDays" class="note bad"><b>到货超期</b>：过了预计到货日 {{ d.receiving.overdueDays }} 天</div>
        <div v-if="d.receiving?.exceptions.some((x) => !x.closed)" class="note bad"><b>有异常</b>：有缺货或不合格的还没处理完</div>
        <div v-if="o.status === 'to_invoice'" class="note">货已经处理完了，<b>发票传齐</b>就完成</div>
        <div v-if="o.rejectReason" class="note bad"><b>驳回原因</b>：{{ o.rejectReason }}</div>
        <div v-if="o.voidReason" class="note"><b>作废原因</b>：{{ o.voidReason }}<br /><span class="muted">{{ o.voidedBy }} · {{ fmtTime(o.voidedAt) }}</span></div>
        <dl>
          <dt>项目</dt>
          <dd>{{ o.project?.name ?? '没选' }}</dd>
          <dt>供应商</dt>
          <dd>
            <router-link v-if="o.supplier" :to="`/suppliers/${o.supplier.id}`" class="nav-link sup">{{ o.supplier.name }}</router-link>
            <template v-else>没选</template>
            <van-tag v-if="d.flags.newSupplier && o.status !== 'voided'" type="primary" size="medium" class="tag">新供应商</van-tag>
            <div v-if="d.flags.newSupplier && d.can.approve" class="muted">第一次合作，批准本单就算通过</div>
          </dd>
          <dt>提交人</dt>
          <dd>{{ o.creator }}<template v-if="o.submitter && o.submitter !== o.creator">（{{ o.submitter }} 补充）</template></dd>
          <template v-if="o.submittedAt">
            <dt>提交时间</dt>
            <dd>{{ fmtTime(o.submittedAt) }}</dd>
          </template>
          <template v-if="o.approver">
            <dt>批准</dt>
            <dd>{{ o.approver }} · {{ fmtTime(o.approvedAt) }}</dd>
          </template>
          <template v-if="o.remark">
            <dt>备注</dt>
            <dd>{{ o.remark }}</dd>
          </template>
        </dl>
        <ol v-if="step >= 0" class="steps">
          <li v-for="(s, n) in STEPS" :key="s" :class="{ past: n < step, now: n === step }">{{ s }}</li>
        </ol>
      </div>

      <div class="section-title">物资（{{ d.items.length }} 种）</div>
      <div v-for="(i, n) in d.items" :key="n" class="card item">
        <div class="mname">{{ i.name }}</div>
        <div class="muted">{{ i.spec || '没填规格' }}</div>
        <div class="calc">
          <span>{{ i.unitPrice || '—' }} 元/{{ i.priceUnit }} × {{ i.quantity || '—' }} {{ i.stockUnit }}<template v-if="i.priceUnit !== i.stockUnit && priceQuantity(i.quantity, i.unitsPerStock)">（{{ comma(priceQuantity(i.quantity, i.unitsPerStock)!) }} {{ i.priceUnit }}）</template></span>
          <b>{{ i.amount === null ? '—' : comma(i.amount) }}</b>
        </div>
        <CompareLine v-if="o.status !== 'voided'" :price="i.unitPrice" :compare="i.compare" @history="historyId = i.materialId" />
        <div v-if="i.stock !== null" class="stock">仓库还有 {{ i.stock }} {{ i.stockUnit }}</div>
        <div v-if="i.list" class="muted small">{{ i.list.inList ? `项目清单要 ${comma(i.list.need!)} ${i.stockUnit}，已有 ${comma(i.list.have!)}` : '项目清单里没有这种' }}</div>
        <van-tag v-if="i.list?.over" type="danger" plain size="medium">超出清单 {{ comma(i.list.over) }} {{ i.stockUnit }}</van-tag>
        <van-tag v-if="i.unitPrice && !Number(i.unitPrice)" type="warning" plain size="medium">单价为 0（赠送）</van-tag>
        <van-tag v-if="i.change?.over && o.status !== 'voided'" type="danger" plain size="medium">涨价超过 10%</van-tag>
      </div>

      <OrderFiles v-if="d.files" :files="d.files" :enabled="d.filesEnabled" :can-edit="d.can.files" :ensure-id="ensureId" @change="load" />

      <template v-if="d.payment">
        <div class="section-title">付款</div>
        <van-cell-group inset>
          <van-cell title="付款金额" :value="`${comma(d.payment.amount)} 元`" />
          <van-cell title="付款日期" :value="d.payment.paidOn" />
          <template v-if="d.payment.account">
            <van-cell title="收款户名" :value="d.payment.account.holder" />
            <van-cell title="开户行" :value="d.payment.account.bank" />
            <van-cell title="账号" :value="accountText(d.payment.account)" />
          </template>
          <van-cell title="登记人" :value="`${d.payment.by} · ${fmtTime(d.payment.at)}`" />
          <van-cell v-if="!d.payment.receipts" title="回单" :value="d.payment.receiptCount ? `已上传 ${d.payment.receiptCount} 份` : '还没上传'" />
          <van-cell v-if="d.can.voidPayment" title="登记错了？作废重新登记" is-link class="blue" @click="voidPayOpen = true" />
        </van-cell-group>
        <OrderFiles v-if="d.payment.receipts" title="付款回单" path="payment/files" :files="d.payment.receipts" :enabled="d.filesEnabled" :can-edit="d.can.receipts" :ensure-id="ensureId" @change="load" />
      </template>

      <OrderReceiving v-if="d.receiving" :d="d" @change="load" />

      <div class="section-title">收货信息</div>
      <van-cell-group inset>
        <van-cell title="预计到货日" :value="o.expectedOn ?? '没填'" />
        <van-cell title="收货地点" :value="o.deliveryType === 'site' ? `项目现场：${o.address ?? '没填'}` : ['仓库', o.address].filter(Boolean).join('：')" />
        <van-cell title="收货人" :value="o.receiver ?? '没填'" />
        <van-cell v-if="d.can.delivery" title="修改到货信息（不用重新审批）" is-link class="blue" @click="openDelivery" />
      </van-cell-group>

      <div class="section-title">操作记录</div>
      <van-cell-group inset>
        <van-cell v-for="l in d.logs" :key="l.id" :title="`${l.by ?? '系统'} ${l.label}`" :label="[fmtTime(l.at), logDetail(l)].filter(Boolean).join('\n')" class="log" />
      </van-cell-group>

      <div class="actions">
        <van-button v-if="d.can.revise" block round plain type="primary" :loading="busy === 'revise'" @click="revise">{{ o.status === 'pending' ? '撤回修改' : '撤回修改（要重新审批）' }}</van-button>
        <van-button v-if="d.can.copy" block round plain type="primary" icon="replay" :loading="busy === 'copy'" @click="copy">再来一单</van-button>
        <van-button v-if="d.can.void" block round plain type="danger" @click="voidOpen = true">作废这张单</van-button>
      </div>

      <div v-if="d.can.approve" class="bottom-bar">
        <van-button round plain type="danger" :disabled="!!busy" @click="rejectOpen = true">驳回</van-button>
        <van-button round type="primary" :loading="busy === 'approve'" @click="approve">批准</van-button>
      </div>
      <div v-else-if="d.can.pay" class="bottom-bar">
        <van-button round type="primary" :to="`/orders/${o.id}/pay`">登记付款</van-button>
      </div>
      <div v-else-if="d.can.receive" class="bottom-bar">
        <van-button round type="primary" :to="`/orders/${o.id}/receive`">货到了，验收</van-button>
      </div>
      <div v-else-if="d.can.edit" class="bottom-bar">
        <van-button round type="primary" :to="`/orders/${o.id}/edit`">{{ o.status === 'to_fill' ? '补充供应商和价格' : '修改后重新提交' }}</van-button>
      </div>
    </template>

    <PriceHistory v-model="historyId" />
    <ReasonDialog v-model:show="rejectOpen" title="驳回这张单" confirm-text="驳回" hint="提交人会看到原因，改好后可以重新提交。" :action="reject" />
    <ReasonDialog v-model:show="voidOpen" title="作废这张单" confirm-text="作废" hint="作废后不能恢复，记录会保留。" :action="doVoid" />
    <ReasonDialog v-model:show="voidPayOpen" title="作废这次付款登记" confirm-text="作废" hint="只用于登记填错的情况，作废后回到待付款，记录会保留。钱付错了要找供应商处理，不要只在这里作废。" :action="voidPayment" />
    <van-popup v-model:show="deliveryOpen" position="bottom" round closeable>
      <div class="sheet-title">修改到货信息</div>
      <van-cell title="预计到货日" is-link :value="dv.expectedOn ?? '请选择'" @click="openDate" />
      <van-cell title="收货地点">
        <van-radio-group v-model="dv.deliveryType" direction="horizontal" class="radios">
          <van-radio name="warehouse">仓库</van-radio>
          <van-radio name="site">项目现场</van-radio>
        </van-radio-group>
      </van-cell>
      <van-field v-if="dv.deliveryType === 'site'" v-model="dv.address" label="现场地址" maxlength="200" />
      <van-field v-model="dv.receiver" label="收货人" maxlength="50" />
      <div class="actions"><van-button block round type="primary" :loading="busy === 'delivery'" @click="saveDelivery">保存</van-button></div>
    </van-popup>
    <van-popup v-model:show="dateOpen" position="bottom" round>
      <van-date-picker v-model="datePick" title="预计到货日" :min-date="minDate" :max-date="maxDate" @confirm="((dv.expectedOn = datePick.join('-')), (dateOpen = false))" @cancel="dateOpen = false" />
    </van-popup>
  </div>
</template>

<style scoped>
.line {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.money {
  margin-top: 8px;
  font-size: 28px;
  font-weight: 700;
}
.money small {
  font-size: 15px;
  font-weight: 400;
}
.note {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #f3f4f6;
  font-size: 14px;
  line-height: 1.6;
}
.note.bad {
  background: #fef2f2;
  color: #b91c1c;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 10px 16px;
  margin: 14px 0 0;
  font-size: 15px;
}
dt {
  color: var(--xh-text-3);
}
dd {
  margin: 0;
  word-break: break-all;
}
.tag {
  margin-left: 6px;
}
.steps {
  display: flex;
  margin: 18px 0 0;
  padding: 0;
  list-style: none;
  font-size: 12px;
  color: #9ca3af;
}
.steps li {
  flex: 1;
  padding-top: 8px;
  border-top: 4px solid #e5e7eb;
  text-align: center;
}
.steps li + li {
  margin-left: 4px;
}
.steps .past {
  border-color: #93c5fd;
  color: var(--xh-text-3);
}
.steps .now {
  border-color: var(--xh-primary);
  color: var(--xh-primary);
  font-weight: 600;
}
.item {
  margin-top: 0;
}
.mname {
  font-size: 17px;
  font-weight: 600;
}
.item .van-tag {
  margin: 6px 6px 0 0;
}
.small {
  margin-top: 4px;
  font-size: 14px;
}
.stock {
  margin-top: 4px;
  font-size: 14px;
  color: #15803d;
}
.calc {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin: 8px 0;
  font-size: 15px;
}
.calc b {
  flex: none;
  font-size: 17px;
}
.blue {
  color: var(--xh-primary);
}
.log :deep(.van-cell__label) {
  white-space: pre-wrap;
  word-break: break-all;
}
:deep(.van-cell__value) {
  flex: 1.8;
  color: var(--xh-text);
}
.radios {
  justify-content: flex-end;
}
</style>
