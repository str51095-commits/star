<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showToast } from 'vant';
import OrderFiles from '../../components/OrderFiles.vue';
import PageHeader from '../../components/PageHeader.vue';
import ProjectPicker from '../../components/ProjectPicker.vue';
import { api, errorMessage } from '../../api';
import { newKey } from '../../drafts';
import { shrinkPhoto } from '../../photo';
import type { ExpenseDetail, ExpenseType, OrderFile } from '../../types';

/** 新的费用申请；带编号的是修改后重新提交 */
const route = useRoute();
const router = useRouter();
const id = computed(() => Number(route.params.id) || null);
const TYPES: Array<{ value: ExpenseType; label: string; hint: string }> = [
  { value: 'advance', label: '预支', hint: '先拿钱再办事。花完了回来报销，多退少补。' },
  { value: 'reimburse', label: '垫付', hint: '自己已经花了的钱，批准后财务付给你。' },
  { value: 'entertain', label: '应酬', hint: '请客吃饭要提前报备。批准后先拿备用金，吃完回来报销，多退少补。' },
];
const form = reactive({ type: 'advance' as ExpenseType, amount: '', reason: '', occurredOn: '', project: null as { id: number; name: string } | null });
const cur = computed(() => TYPES.find((t) => t.value === form.type)!);
const old = ref<ExpenseDetail | null>(null);
const oldFiles = ref<OrderFile[]>([]);
const error = ref('');
const clientKey = newKey();

onMounted(async () => {
  if (!id.value) return;
  try {
    const e = await api.get<ExpenseDetail>(`/expenses/${id.value}`);
    if (!e.can.edit) {
      await router.replace(`/expenses/${id.value}`);
      return;
    }
    old.value = e;
    oldFiles.value = e.files;
    Object.assign(form, { type: e.type, amount: e.amount.replace(/\.00$/, ''), reason: e.reason, occurredOn: e.occurredOn ?? '', project: e.project });
  } catch (err) {
    error.value = errorMessage(err);
  }
});

const projectOpen = ref(false);
const dateOpen = ref(false);
const datePick = ref<string[]>([]);
/** 北京时间的今天 */
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const now = new Date();
const minDate = computed(() => (form.type === 'entertain' && !old.value ? now : new Date(now.getFullYear() - 1, 0, 1)));
const maxDate = computed(() => (form.type === 'reimburse' ? now : new Date(now.getFullYear() + 1, 11, 31)));
function openDate() {
  datePick.value = (form.occurredOn || today).split('-');
  dateOpen.value = true;
}

const picked = ref<File[]>([]);
function pick(e: Event) {
  const input = e.target as HTMLInputElement;
  picked.value.push(...(input.files ?? []));
  input.value = '';
}

const saving = ref(false);
async function submit() {
  const missing = !form.amount.trim() ? '请填写金额' : form.type !== 'advance' && !form.occurredOn ? '请选择日期' : !form.reason.trim() ? '请填写事由' : '';
  if (missing) {
    showToast(missing);
    return;
  }
  if (saving.value) return;
  saving.value = true;
  try {
    const body = { type: form.type, amount: form.amount.trim(), reason: form.reason, occurredOn: form.type === 'advance' ? null : form.occurredOn, projectId: form.project?.id ?? null };
    let target = id.value;
    if (old.value) await api.put(`/expenses/${target}`, { ...body, version: old.value.version });
    else target = (await api.post<{ id: number }>('/expenses', { ...body, clientKey })).id;
    let failed = '';
    for (const file of picked.value) {
      try {
        const blob = await shrinkPhoto(file);
        const name = blob === file ? file.name : file.name.replace(/\.\w+$/, '') + '.jpg';
        await api.upload(`/expenses/${target}/files?name=${encodeURIComponent(name)}`, blob);
      } catch (err) {
        failed = errorMessage(err);
      }
    }
    showToast(failed ? { message: `申请已提交，但票据没传上去（${failed}），请在单子里补传`, duration: 5000 } : { message: '已提交', type: 'success' });
    await router.replace(`/expenses/${target}`);
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3500 });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="page with-bar">
    <PageHeader :title="id ? '修改费用单' : '费用申请'" />
    <van-empty v-if="error" image="error" :description="error" />
    <div v-else-if="id && !old" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="types">
        <button v-for="t in TYPES" :key="t.value" type="button" :class="{ on: form.type === t.value }" @click="form.type = t.value">{{ t.label }}</button>
      </div>
      <div class="hint">{{ cur.hint }}</div>
      <div v-if="old?.rejectReason" class="card danger-text">驳回原因：{{ old.rejectReason }}</div>
      <van-cell-group inset>
        <van-field v-model="form.amount" :label="form.type === 'entertain' ? '备用金' : '金额'" inputmode="decimal" maxlength="12" autocomplete="off" :placeholder="form.type === 'reimburse' ? '实际花了多少' : '要多少钱'">
          <template #right-icon>元</template>
        </van-field>
        <van-cell v-if="form.type !== 'advance'" :title="form.type === 'entertain' ? '哪天应酬' : '哪天花的'" :value="form.occurredOn || '请选择'" is-link @click="openDate" />
        <van-field v-model="form.reason" label="事由" type="textarea" rows="2" autosize maxlength="500" :placeholder="form.type === 'entertain' ? '请谁、几个人、为了什么事' : form.type === 'advance' ? '要办什么事' : '买了什么、做什么用'" />
        <van-cell title="项目" :value="form.project?.name ?? '可以不选'" is-link @click="projectOpen = true" />
        <van-cell v-if="form.project" clickable @click="form.project = null"><span class="nav-link">不算在项目里</span></van-cell>
      </van-cell-group>

      <OrderFiles v-if="old" title="票据照片" base="expenses" :files="oldFiles" :enabled="old.filesEnabled" can-edit :ensure-id="async () => id" @change="oldFiles = $event" />
      <template v-else-if="form.type === 'reimburse'">
        <div class="section-title">票据照片</div>
        <van-cell-group inset>
          <van-cell v-for="(p, n) in picked" :key="n" :title="p.name">
            <template #right-icon><button type="button" class="nav-link plain muted" @click="picked.splice(n, 1)">去掉</button></template>
          </van-cell>
          <van-cell clickable>
            <label class="nav-link pick"><van-icon name="photograph" /> 拍发票或收据<input type="file" accept="image/*,application/pdf" multiple hidden @change="pick" /></label>
          </van-cell>
        </van-cell-group>
      </template>
      <div class="hint">这张单只有你自己、总经理、管理员和财务能看到。</div>

      <div class="bottom-bar"><van-button round type="primary" :loading="saving" @click="submit">提交审批</van-button></div>
    </template>
    <ProjectPicker v-model:show="projectOpen" :current="form.project?.id ?? null" @pick="form.project = $event" />
    <van-popup v-model:show="dateOpen" position="bottom" round>
      <van-date-picker v-model="datePick" title="选择日期" :min-date="minDate" :max-date="maxDate" @confirm="((form.occurredOn = datePick.join('-')), (dateOpen = false))" @cancel="dateOpen = false" />
    </van-popup>
  </div>
</template>

<style scoped>
.types {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  padding: 12px 12px 0;
}
.types button {
  height: 48px;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  background: #fff;
  color: var(--xh-text-2);
  font: inherit;
  font-size: 17px;
}
.types .on {
  border-color: var(--xh-primary);
  background: #e8f2ff;
  color: #0958d9;
  font-weight: 600;
}
.pick {
  display: block;
  text-align: left;
  cursor: pointer;
}
</style>
