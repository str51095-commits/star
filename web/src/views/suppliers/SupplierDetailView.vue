<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, errorMessage } from '../../api';
import { accountText, fmtTime, supplierTag } from '../../format';
import { comma } from '../../money';
import { shrinkPhoto } from '../../photo';
import type { Qualification, SupplierDetail } from '../../types';

const route = useRoute();
const id = computed(() => Number(route.params.id));
const data = ref<SupplierDetail | null>(null);
const loading = ref(true);
const error = ref('');
const s = computed(() => data.value?.supplier);
const st = computed(() => data.value?.stats);
const blocked = computed(() => s.value?.status === 'paused' || s.value?.status === 'blacklisted');

async function load() {
  error.value = '';
  try {
    data.value = await api.get<SupplierDetail>(`/suppliers/${id.value}`);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);
watch(id, (v) => {
  if (!v) return;
  loading.value = true;
  void load();
});

const rows = computed(() => {
  const x = s.value;
  if (!x) return [];
  return [
    ['联系人', x.contact],
    ['电话', x.phone],
    ['信用代码', x.creditCode],
    ['地址', x.address],
    ['主营物资', x.mainProducts],
    ['开票信息', x.invoiceInfo],
  ] as Array<[string, string | null]>;
});
const telLink = computed(() => {
  const first = s.value?.phone?.match(/[\d-]{7,}/)?.[0];
  return first ? `tel:${first}` : '';
});

async function act(fn: () => Promise<unknown>, ok: string): Promise<boolean> {
  try {
    await fn();
    showToast({ message: ok, type: 'success' });
    await load();
    return true;
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3500 });
    return false;
  }
}

// ---- 暂停 / 黑名单 / 恢复（总经理、管理员）----
type Target = 'normal' | 'paused' | 'blacklisted';
const statusDialog = reactive<{ show: boolean; to: Target; reason: string }>({ show: false, to: 'paused', reason: '' });
const statusText: Record<Target, string> = { normal: '恢复使用', paused: '暂停合作', blacklisted: '加入黑名单' };
function askStatus(to: Target) {
  Object.assign(statusDialog, { show: true, to, reason: '' });
}
async function confirmStatus(action: string) {
  if (action !== 'confirm') return true;
  if (!statusDialog.reason.trim()) {
    showToast('请写明原因');
    return false;
  }
  return act(() => api.post(`/suppliers/${id.value}/status`, { status: statusDialog.to, reason: statusDialog.reason }), '已保存');
}

// ---- 资质 ----
const qualOpen = ref(false);
const dateOpen = ref(false);
const saving = ref(false);
const thisYear = new Date().getFullYear();
const emptyQual = () => ({ type: 'license' as 'license' | 'cert', name: '营业执照', forever: true, date: [String(thisYear + 1), '01', '01'] });
const qual = reactive(emptyQual());
function openQual() {
  Object.assign(qual, emptyQual());
  qualOpen.value = true;
}
watch(
  () => qual.type,
  (t) => {
    if (t === 'license' && !qual.name) qual.name = '营业执照';
    if (t === 'cert' && qual.name === '营业执照') qual.name = '';
  },
);
async function saveQual() {
  if (!qual.name.trim()) {
    showToast('请填写名称');
    return;
  }
  saving.value = true;
  const body = { type: qual.type, name: qual.name, expiresOn: qual.forever ? null : qual.date.join('-') };
  if (await act(() => api.post(`/suppliers/${id.value}/qualifications`, body), '已添加')) qualOpen.value = false;
  saving.value = false;
}
async function voidQual(q: Qualification) {
  try {
    await showConfirmDialog({ title: '作废这份资质？', message: `"${q.name}"作废后不再显示和提醒，记录会保留。`, confirmButtonText: '作废', confirmButtonColor: '#dc2626' });
  } catch {
    return;
  }
  await act(() => api.post(`/suppliers/${id.value}/qualifications/${q.id}/void`), '已作废');
}
function expireText(q: Qualification) {
  if (!q.expiresOn || q.daysLeft === null) return '长期有效';
  if (q.daysLeft < 0) return `${q.expiresOn} 已过期`;
  return `有效期到 ${q.expiresOn}${q.daysLeft <= 30 ? `（还有 ${q.daysLeft} 天）` : ''}`;
}

const uploading = ref(0);
async function upload(q: Qualification, e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  uploading.value = q.id;
  const blob = await shrinkPhoto(file);
  if (blob.size > 20 * 1024 * 1024) showToast('文件太大，最多 20MB');
  else {
    const name = blob === file ? file.name : file.name.replace(/\.\w+$/, '') + '.jpg';
    await act(() => api.upload(`/suppliers/${id.value}/qualifications/${q.id}/files?name=${encodeURIComponent(name)}`, blob), '已上传');
  }
  uploading.value = 0;
}
</script>

<template>
  <div class="page">
    <PageHeader title="供应商详情" />
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="error || !data || !s" image="error" :description="error" />
    <template v-else>
      <div class="card">
        <div class="name">{{ s.name }}</div>
        <van-tag :type="supplierTag[s.status]">{{ s.statusLabel }}</van-tag>
        <div v-if="s.statusReason" class="reason" :class="{ bad: blocked }">
          {{ blocked ? '不能用于新的采购。原因' : '最近一次恢复原因' }}：{{ s.statusReason }}
          <div class="muted">{{ s.statusBy }} · {{ fmtTime(s.statusAt) }}</div>
        </div>
        <dl>
          <template v-for="[label, v] in rows" :key="label">
            <dt>{{ label }}</dt>
            <dd :class="{ muted: !v }">
              {{ v || '没填' }}
              <a v-if="label === '电话' && telLink" :href="telLink" class="nav-link tel">拨打</a>
            </dd>
          </template>
        </dl>
      </div>

      <template v-if="st">
        <div class="section-title">合作统计</div>
        <van-cell-group v-if="!st.orders" inset><van-cell title="还没有合作过" /></van-cell-group>
        <div v-else class="card">
          <div class="nums">
            <div><span>合作次数</span><b>{{ st.orders }} 次</b></div>
            <div v-if="st.amount !== null"><span>累计金额（元）</span><b>{{ comma(st.amount) }}</b></div>
            <div v-if="st.unreceived !== null"><span>已付款未到货（元）</span><b>{{ comma(st.unreceived) }}</b></div>
            <div v-if="st.refund !== null && st.refund !== '0.00'"><span>退款（元）</span><b>{{ comma(st.refund) }}</b></div>
            <div><span>准时到货率</span><b>{{ st.onTime.rate === null ? '—' : `${st.onTime.rate}%` }}</b></div>
            <div><span>验收合格率</span><b>{{ st.quality === null ? '—' : `${st.quality}%` }}</b></div>
            <div><span>平均评分</span><b>{{ st.rating.average === null ? '—' : `${st.rating.average} 星` }}</b><i v-if="st.rating.count">{{ st.rating.count }} 次评分</i></div>
          </div>
          <div class="muted how">准时：最后一批不晚于预计到货日；过了日子没到齐的也算不准时。合格率按金额算。</div>
        </div>
        <van-cell-group v-if="st.comments.length" inset>
          <van-cell v-for="c in st.comments" :key="c.id" :to="`/o/${c.orderNo}`" is-link>
            <template #title>
              <van-rate :model-value="c.stars" readonly size="15" color="#f59e0b" void-color="#d1d5db" />
              <div v-if="c.comment" class="comment">{{ c.comment }}</div>
            </template>
            <template #label>{{ c.user }} · {{ fmtTime(c.createdAt).slice(0, 10) }} · {{ c.orderNo }}</template>
          </van-cell>
        </van-cell-group>
      </template>

      <div class="section-title">营业执照和资质</div>
      <van-cell-group inset>
        <van-cell v-for="q in data.qualifications" :key="q.id">
          <template #title>{{ q.name }}</template>
          <template #label>
            <span :class="{ 'danger-text': q.daysLeft !== null && q.daysLeft <= 30 }">{{ expireText(q) }}</span>
            <div v-for="f in q.files" :key="f.id">
              <a :href="`/api/attachments/${f.id}`" target="_blank" class="nav-link file">{{ f.name }}</a>
            </div>
          </template>
          <template v-if="data.can.edit" #right-icon>
            <div class="qual-actions">
              <label v-if="data.filesEnabled" class="nav-link">
                {{ uploading === q.id ? '上传中…' : '传文件' }}
                <input type="file" accept="image/*,application/pdf" hidden :disabled="!!uploading" @change="upload(q, $event)" />
              </label>
              <button type="button" class="link-btn" @click="voidQual(q)">作废</button>
            </div>
          </template>
        </van-cell>
        <van-cell v-if="!data.qualifications.length" title="还没有登记" />
        <van-cell v-if="data.can.edit" title="登记营业执照或资质" icon="plus" is-link class="add" @click="openQual" />
      </van-cell-group>
      <div v-if="data.can.edit && !data.filesEnabled" class="hint">现在可以登记名称和到期日。照片和 PDF 要开通腾讯云 COS 后才能上传。</div>

      <template v-if="data.accounts?.length">
        <div class="section-title">收款账户（付过款的）</div>
        <van-cell-group inset>
          <van-cell v-for="a in data.accounts" :key="a.id" :title="a.holder" :label="`${a.bank}\n${accountText(a)}\n最近付款 ${a.lastPaidOn}`" class="account" />
        </van-cell-group>
      </template>

      <template v-if="data.prices">
        <div class="section-title">历史成交价（含税，最近 200 条）</div>
        <van-cell-group inset>
          <van-cell v-for="p in data.prices" :key="p.key" center is-link :to="`/materials/${p.materialId}`">
            <template #title>{{ p.material }}</template>
            <template #label>
              {{ p.date }}<template v-if="p.quantity"> · {{ p.quantity }} {{ p.priceUnit }}</template>
              <div v-if="p.project">{{ p.project }}</div>
            </template>
            <template #value>
              <span class="p">{{ p.unitPrice }}</span> 元/{{ p.priceUnit }}
            </template>
          </van-cell>
          <van-cell v-if="!data.prices.length" title="还没有成交记录" />
        </van-cell-group>
      </template>

      <div v-if="data.can.edit || data.can.setStatus" class="actions">
        <van-button v-if="data.can.edit" type="primary" block round :to="`/suppliers/${s.id}/edit`">编辑资料</van-button>
        <template v-if="data.can.setStatus">
          <van-button v-if="blocked" block round plain type="success" @click="askStatus('normal')">恢复使用</van-button>
          <van-button v-if="s.status !== 'paused'" block round plain type="warning" @click="askStatus('paused')">
            {{ s.status === 'blacklisted' ? '改为暂停' : '暂停合作' }}
          </van-button>
          <van-button v-if="s.status !== 'blacklisted'" block round plain type="danger" @click="askStatus('blacklisted')">加入黑名单</van-button>
        </template>
      </div>
    </template>

    <van-dialog v-model:show="statusDialog.show" :title="statusText[statusDialog.to]" show-cancel-button :before-close="confirmStatus">
      <div class="dialog-body">
        <div class="muted">{{ statusDialog.to === 'normal' ? '恢复后可以继续向这家采购。' : '以后填采购单时不能选这家供应商，以前的记录都保留。' }}</div>
        <van-field v-model="statusDialog.reason" placeholder="原因（必填）" maxlength="200" type="textarea" rows="2" autosize class="reason-field" />
      </div>
    </van-dialog>

    <van-popup v-model:show="qualOpen" position="bottom" round closeable>
      <div class="pop-title">登记营业执照或资质</div>
      <div class="chips">
        <button type="button" class="chip" :class="{ on: qual.type === 'license' }" @click="qual.type = 'license'">营业执照</button>
        <button type="button" class="chip" :class="{ on: qual.type === 'cert' }" @click="qual.type = 'cert'">资质证书</button>
      </div>
      <van-field v-model="qual.name" label="名称" placeholder="如：生产许可证" maxlength="100" />
      <van-cell title="长期有效" clickable @click="qual.forever = !qual.forever">
        <template #right-icon><van-checkbox :model-value="qual.forever" shape="square" /></template>
      </van-cell>
      <van-cell v-if="!qual.forever" title="到期日" :value="qual.date.join('-')" is-link @click="dateOpen = true" />
      <div class="actions"><van-button type="primary" block round :loading="saving" @click="saveQual">保存</van-button></div>
    </van-popup>
    <van-popup v-model:show="dateOpen" position="bottom" round>
      <van-date-picker
        v-model="qual.date"
        title="到期日"
        :min-date="new Date(thisYear - 5, 0, 1)"
        :max-date="new Date(thisYear + 30, 11, 31)"
        @confirm="dateOpen = false"
        @cancel="dateOpen = false"
      />
    </van-popup>
  </div>
</template>

<style scoped>
.name {
  margin-bottom: 8px;
  font-size: 19px;
  font-weight: 600;
}
.reason {
  margin-top: 10px;
  padding: 10px;
  border-radius: 8px;
  background: #f5f6f8;
  font-size: 14px;
  line-height: 1.6;
}
.reason.bad {
  background: #fef2f2;
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 8px 16px;
  margin: 14px 0 0;
  font-size: 14px;
}
dt {
  color: var(--xh-text-3);
}
dd {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-all;
}
.nums {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px 12px;
}
.nums span,
.nums i {
  display: block;
  font-size: 13px;
  font-style: normal;
  color: var(--xh-text-3);
}
.nums b {
  font-size: 18px;
  word-break: break-all;
}
.how {
  margin-top: 12px;
  font-size: 13px;
  line-height: 1.6;
}
.comment {
  word-break: break-all;
}
.tel {
  margin-left: 8px;
  font-size: 14px;
}
.file {
  font-size: 14px;
  word-break: break-all;
}
.qual-actions {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  flex: none;
  margin-left: 8px;
}
.link-btn {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 15px;
  color: var(--xh-text-3);
}
.add {
  color: var(--xh-primary);
}
.p {
  font-size: 16px;
  font-weight: 600;
  color: var(--xh-text);
}
.dialog-body {
  padding: 12px 20px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 14px;
}
.reason-field {
  border: 1px solid #e5e7eb;
  border-radius: 8px;
}
.pop-title {
  padding: 16px 16px 4px;
  font-size: 16px;
  font-weight: 600;
}
.account :deep(.van-cell__label) {
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
