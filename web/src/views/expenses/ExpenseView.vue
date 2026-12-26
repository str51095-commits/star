<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import OrderFiles from '../../components/OrderFiles.vue';
import PageHeader from '../../components/PageHeader.vue';
import ReasonDialog from '../../components/ReasonDialog.vue';
import { api, ApiError, errorMessage } from '../../api';
import { expenseTag, fmtTime } from '../../format';
import { comma, fenText, toScaled } from '../../money';
import type { ExpenseDetail } from '../../types';

/** 费用单：申请人看进度、报销，总经理审批，财务登记付款 */
const route = useRoute();
const id = computed(() => Number(route.params.id));
const d = ref<ExpenseDetail | null>(null);
const error = ref('');
async function load() {
  error.value = '';
  try {
    d.value = await api.get<ExpenseDetail>(`/expenses/${id.value}`);
  } catch (err) {
    error.value = errorMessage(err);
  }
}
onMounted(load);

const busy = ref('');
async function act(path: string, done: string, body: object = {}): Promise<boolean> {
  if (busy.value) return false;
  busy.value = path;
  try {
    await api.post(`/expenses/${id.value}/${path}`, { version: d.value!.version, ...body });
    showToast({ message: done, type: 'success' });
    await load();
    return true;
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 4000 });
    if (err instanceof ApiError && err.status === 409) await load();
    return false;
  } finally {
    busy.value = '';
  }
}
const ask = (title: string, message: string, confirmButtonText: string) =>
  showConfirmDialog({ title, message, confirmButtonText }).then(
    () => true,
    () => false,
  );

const settling = computed(() => d.value?.status === 'settling');
const noFiles = computed(() => !!d.value && d.value.filesEnabled && !d.value.files.length && (settling.value || (d.value.status === 'pending' && d.value.type === 'reimburse')));
async function approve() {
  const e = d.value!;
  const text = settling.value ? `实际花了 ${comma(e.actualAmount!)} 元` : `${e.typeLabel} ${comma(e.amount)} 元`;
  if (await ask('批准？', `${text}${noFiles.value ? '\n没有上传票据' : ''}`, '批准')) await act('approve', '已批准');
}
const rejectOpen = ref(false);
const voidOpen = ref(false);
const voidPayOpen = ref(false);

/** 登记付款、补付、收回 */
const collect = computed(() => d.value?.status === 'to_balance' && d.value.balance?.kind === 'refund');
const payOpen = ref(false);
const pay = reactive({ date: [] as string[] });
const maxDate = new Date();
const minDate = new Date(maxDate.getFullYear() - 1, 0, 1);
function openPay() {
  pay.date = d.value!.today.split('-');
  payOpen.value = true;
}
async function doPay() {
  payOpen.value = false;
  const e = d.value!;
  const title = collect.value ? `已经收回 ${comma(e.due!)} 元？` : `已经付了 ${comma(e.due!)} 元？`;
  if (await ask(title, `${collect.value ? '付款' : '收款'}人：${e.creator}\n日期：${pay.date.join('-')}\n系统只做登记，不会转账。`, '登记')) await act('pay', '已登记', { paidOn: pay.date.join('-') });
}

/** 报销：填实际花了多少 */
const settleOpen = ref(false);
const settle = reactive({ amount: '', note: '' });
function openSettle() {
  Object.assign(settle, { amount: d.value!.actualAmount?.replace(/\.00$/, '') ?? '', note: d.value!.settleNote ?? '' });
  settleOpen.value = true;
}
const settleHint = computed(() => {
  const a = toScaled(settle.amount, 2);
  if (a === null || !d.value) return '一分没花就填 0。';
  const diff = a - toScaled(d.value.amount, 2)!;
  return diff === 0n ? '正好花完，不用退也不用补。' : diff < 0n ? `批准后要退回 ${fenText(-diff)} 元。` : `批准后公司补给你 ${fenText(diff)} 元。`;
});
async function beforeSettle(a: string) {
  if (a !== 'confirm') return true;
  if (!settle.amount.trim()) {
    showToast('请填写实际花了多少');
    return false;
  }
  return act('settle', '已提交报销', { amount: settle.amount.trim(), note: settle.note });
}
const bar = computed(() => !!d.value && (d.value.can.approve || d.value.can.pay || d.value.can.settle));
</script>

<template>
  <div class="page" :class="{ 'with-bar': bar }">
    <PageHeader :title="d ? `${d.typeLabel}${d.type === 'reimburse' ? '报销' : '申请'}` : '费用单'" />
    <van-empty v-if="error" image="error" :description="error" />
    <div v-else-if="!d" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="card">
        <div class="line">
          <span class="muted">{{ d.docNo }}</span>
          <van-tag :type="expenseTag[d.status]" size="large">{{ d.statusLabel }}</van-tag>
        </div>
        <div class="money">{{ comma(d.amount) }} <small>元</small></div>
        <div v-if="d.actualAmount" class="actual">
          实际花了 <b>{{ comma(d.actualAmount) }} 元</b><template v-if="d.balance">，{{ d.balance.kind === 'refund' ? '退回' : '补付' }} {{ comma(d.balance.amount) }} 元</template>
        </div>
        <div v-if="d.rejectReason" class="note">驳回原因：{{ d.rejectReason }}</div>
        <div v-if="d.status === 'voided'" class="note">{{ d.voidedBy }} 作废：{{ d.voidReason }}</div>
        <div v-if="noFiles" class="note">没有上传票据</div>
        <dl>
          <dt>事由</dt>
          <dd>{{ d.reason }}</dd>
          <template v-if="d.occurredOn">
            <dt>{{ d.type === 'entertain' ? '哪天应酬' : '哪天花的' }}</dt>
            <dd>{{ d.occurredOn }}</dd>
          </template>
          <template v-if="d.settleNote">
            <dt>报销说明</dt>
            <dd>{{ d.settleNote }}</dd>
          </template>
          <template v-if="d.project">
            <dt>项目</dt>
            <dd>{{ d.project.name }}</dd>
          </template>
          <dt>申请人</dt>
          <dd>{{ d.creator }}</dd>
          <dt>提交时间</dt>
          <dd>{{ fmtTime(d.submittedAt) }}</dd>
        </dl>
      </div>
      <div v-if="d.can.settle && d.status === 'to_settle'" class="hint">花完以后，先在下面传票据照片，再点"填实际花费"。</div>

      <OrderFiles v-if="d.files.length || d.can.files" title="票据" base="expenses" :files="d.files" :enabled="d.filesEnabled" :can-edit="d.can.files" :ensure-id="async () => id" @change="d.files = $event" />

      <template v-if="d.payments.length">
        <div class="section-title">付款</div>
        <van-cell-group inset>
          <van-cell v-for="p in d.payments" :key="p.id" :title="p.kindLabel" :label="`${p.paidOn} · ${p.by} 登记${p.voided ? `\n已作废：${p.voidReason}` : ''}`" :value="`${comma(p.amount)} 元`" class="pay" :class="{ off: p.voided }" />
        </van-cell-group>
        <OrderFiles v-if="d.receipts.length || d.can.receipts" title="付款回单" base="expenses" path="receipts" :files="d.receipts" :enabled="d.filesEnabled" :can-edit="d.can.receipts" :ensure-id="async () => id" @change="d.receipts = $event" />
      </template>

      <div class="section-title">操作记录</div>
      <van-cell-group inset>
        <van-cell v-for="l in d.logs" :key="l.id" :title="`${l.by ?? '系统'} ${l.label}`" :label="[fmtTime(l.at), l.reason && `原因：${l.reason}`].filter(Boolean).join('\n')" class="log" />
      </van-cell-group>
      <div class="actions">
        <van-button v-if="d.can.edit" block round plain type="primary" :to="`/expenses/${d.id}/edit`">{{ d.status === 'rejected' ? '修改后重新提交' : '修改' }}</van-button>
        <van-button v-if="d.can.void" block round plain type="danger" @click="voidOpen = true">作废</van-button>
        <van-button v-if="d.can.voidPayment && !(d.status === 'done' && d.type !== 'reimburse' && !d.balance)" block round plain type="danger" @click="voidPayOpen = true">付款登记错了，作废重来</van-button>
      </div>

      <div v-if="bar" class="bottom-bar">
        <template v-if="d.can.approve">
          <van-button round plain type="danger" :disabled="!!busy" @click="rejectOpen = true">驳回</van-button>
          <van-button round type="primary" :loading="busy === 'approve'" @click="approve">批准</van-button>
        </template>
        <van-button v-else-if="d.can.pay" round type="primary" :loading="busy === 'pay'" @click="openPay">{{ collect ? '登记收回' : '登记付款' }} {{ comma(d.due!) }} 元</van-button>
        <van-button v-else round type="primary" :plain="settling" @click="openSettle">{{ settling ? '修改实际花费' : '填实际花费' }}</van-button>
      </div>
    </template>

    <ReasonDialog v-model:show="rejectOpen" title="驳回" hint="申请人能看到原因。" confirm-text="驳回" :action="(reason) => act('reject', '已驳回', { reason })" />
    <ReasonDialog v-model:show="voidOpen" title="作废这张单" hint="作废后不能恢复，记录会保留。" confirm-text="作废" :action="(reason) => act('void', '已作废', { reason })" />
    <ReasonDialog v-model:show="voidPayOpen" title="作废最近一次付款登记" hint="作废后重新登记，记录会保留。" confirm-text="作废" :action="(reason) => act('payment/void', '已作废', { reason })" />
    <van-popup v-model:show="payOpen" position="bottom" round>
      <van-date-picker v-model="pay.date" :title="collect ? '哪天收回的' : '哪天付的'" :min-date="minDate" :max-date="maxDate" @confirm="doPay" @cancel="payOpen = false" />
    </van-popup>
    <van-dialog v-model:show="settleOpen" title="实际花了多少" show-cancel-button confirm-button-text="提交报销" :before-close="beforeSettle">
      <van-field v-model="settle.amount" label="实际花费" inputmode="decimal" maxlength="12" autocomplete="off" placeholder="按票据填"><template #right-icon>元</template></van-field>
      <van-field v-model="settle.note" label="说明" type="textarea" rows="2" autosize maxlength="500" placeholder="可以不填" />
      <div class="hint">{{ settleHint }}</div>
    </van-dialog>
  </div>
</template>

<style scoped>
.line {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.money {
  margin-top: 6px;
  font-size: 28px;
  font-weight: 700;
}
.money small {
  font-size: 15px;
  font-weight: 400;
}
.actual {
  margin-top: 4px;
  font-size: 15px;
}
.note {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 14px;
  word-break: break-all;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px 16px;
  margin: 14px 0 0;
  font-size: 15px;
}
dt {
  color: var(--xh-text-3);
}
dd {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-all;
}
.log :deep(.van-cell__label),
.pay :deep(.van-cell__label) {
  white-space: pre-wrap;
}
.pay :deep(.van-cell__title) {
  flex: 1.5;
}
.off {
  opacity: 0.55;
}
.off :deep(.van-cell__value) {
  text-decoration: line-through;
}
</style>
