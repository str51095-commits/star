<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import MaterialPicker from '../../components/MaterialPicker.vue';
import ProjectPicker from '../../components/ProjectPicker.vue';
import { api, ApiError, errorMessage } from '../../api';
import { newKey } from '../../drafts';
import { comma, fromScaled, toScaled } from '../../money';
import type { MaterialDetail, OrderForm, Project } from '../../types';

/** 领用、退库：选项目、选物资、填数量，等仓管确认 */
const route = useRoute();
const router = useRouter();
const issue = route.query.type !== 'return';
const word = issue ? '领用' : '退库';
interface Line {
  id: number;
  name: string;
  spec: string;
  unit: string;
  stock: string;
  quantity: string;
  /** 从项目清单勾选来的：清单要多少、领过多少（含等确认的） */
  list?: { need: string; issued: string };
}
const project = ref<{ id: number; name: string } | null>(null);
const lines = ref<Line[]>([]);
const remark = ref('');
// 一次填写只有一个编号：没网时多点几次也只算一张
const clientKey = newKey();

const projectOpen = ref(false);
function pickProject(p: Project) {
  // 换了项目，原来项目的清单数就不对了
  if (p.id !== project.value?.id) for (const l of lines.value) delete l.list;
  project.value = { id: p.id, name: p.name };
}
const materialOpen = ref(false);
function add(m: { id: number; name: string; spec: string; stockUnit: string; stock?: string }, quantity = '') {
  lines.value.push({ id: m.id, name: m.name, spec: m.spec, unit: m.stockUnit, stock: m.stock ?? '0', quantity });
}

const loading = ref(true);
onMounted(async () => {
  try {
    const want = Number(route.query.project) || 0;
    const mid = Number(route.query.material) || 0;
    const [ps, form, m] = await Promise.all([
      api.get<{ items: Project[] }>('/projects'),
      // 没指定项目的，用上次采购选的那个
      want ? null : api.get<OrderForm>('/orders/form'),
      mid ? api.get<MaterialDetail>(`/materials/${mid}`) : null,
    ]);
    const p = ps.items.find((x) => x.id === (want || form?.prefs?.project?.id) && !x.isStock);
    if (p) project.value = { id: p.id, name: p.name };
    if (m && !m.mergedInto) add(m.material, String(route.query.quantity ?? ''));
    if (p && issue && Array.isArray(history.state?.lines)) lines.value = (history.state.lines as Line[]).map((l) => ({ ...l, quantity: '' }));
  } catch (err) {
    showToast(errorMessage(err));
  } finally {
    loading.value = false;
  }
});

const left = (l: Line) => toScaled(l.list!.need, 3)! - toScaled(l.list!.issued, 3)!;
const beyond = (l: Line) => (l.list ? (toScaled(l.quantity, 3) ?? 0n) - (left(l) > 0n ? left(l) : 0n) : 0n);
const over = (l: Line) => issue && (toScaled(l.quantity, 3) ?? 0n) > toScaled(l.stock, 3)!;
/** 提交前先看一遍，服务器还会再核对一次 */
const problem = computed(() => {
  if (!project.value) return issue ? '请选择用在哪个项目' : '请选择从哪个项目退回来';
  if (!lines.value.length) return '请选择物资';
  for (const l of lines.value) {
    if (!l.quantity.trim()) return `"${l.name}"没有填数量`;
    const v = toScaled(l.quantity, 3);
    if (!v) return `"${l.name}"的数量请填大于 0 的数字，最多 3 位小数`;
    if (over(l)) return `"${l.name}"仓库里只有 ${l.stock} ${l.unit}`;
  }
  return '';
});
const saving = ref(false);
async function submit() {
  if (saving.value) return;
  if (problem.value) {
    showToast({ message: problem.value, duration: 3000 });
    return;
  }
  try {
    await showConfirmDialog({
      title: issue ? '提交领用？' : '提交退库？',
      message: `${project.value!.name}\n\n${lines.value.map((l) => `${[l.name, l.spec].filter(Boolean).join(' ')}：${l.quantity} ${l.unit}`).join('\n')}\n\n仓管确认后才${issue ? '出库' : '入库'}。`,
      messageAlign: 'left',
      confirmButtonText: '提交',
    });
  } catch {
    return;
  }
  saving.value = true;
  try {
    const r = await api.post<{ id: number }>('/stock/requests', {
      clientKey,
      type: issue ? 'issue' : 'return',
      projectId: project.value!.id,
      items: lines.value.map((l) => ({ materialId: l.id, quantity: l.quantity })),
      remark: remark.value,
    });
    showToast({ message: '已提交，等仓管确认', type: 'success' });
    await router.replace(`/stock/requests/${r.id}`);
  } catch (err) {
    showToast({ message: err instanceof ApiError && err.status === 0 ? '网络不稳，请稍等一下再点一次，不会重复提交' : errorMessage(err), duration: 4000 });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="page with-bar">
    <PageHeader :title="issue ? '领用物资' : '退回仓库'" />
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <template v-else>
      <van-cell-group inset class="group">
        <van-cell :title="issue ? '用在哪个项目' : '从哪个项目退'" is-link :value="project?.name ?? '请选择'" :class="{ blank: !project }" @click="projectOpen = true" />
      </van-cell-group>
      <div v-for="(l, n) in lines" :key="l.id" class="card">
        <div class="head">
          <div>
            <div class="mname">{{ l.name }}</div>
            <div class="muted">{{ l.spec || '没填规格' }}</div>
          </div>
          <button type="button" class="del" aria-label="去掉这种物资" @click="lines.splice(n, 1)"><van-icon name="cross" /></button>
        </div>
        <label class="num" :class="{ bad: over(l) }">
          <span>{{ issue ? '领多少' : '退多少' }}</span>
          <input v-model="l.quantity" inputmode="decimal" placeholder="0" maxlength="20" autocomplete="off" :aria-label="`${l.name} 数量`" />
          <i>{{ l.unit }}</i>
        </label>
        <div :class="over(l) ? 'danger-text' : 'muted'">仓库还有 {{ l.stock }} {{ l.unit }}{{ over(l) ? '，不够领' : '' }}</div>
        <div v-if="l.list" :class="beyond(l) > 0n ? 'danger-text' : 'muted'">清单要 {{ comma(l.list.need) }}，已领 {{ comma(l.list.issued) }}，{{ beyond(l) > 0n ? `这次会超出清单 ${comma(fromScaled(beyond(l), 3))} ${l.unit}` : left(l) > 0n ? `还差 ${comma(fromScaled(left(l), 3))} ${l.unit}` : '已经领够了' }}</div>
      </div>
      <div class="add"><van-button block round plain type="primary" icon="plus" @click="materialOpen = true">{{ lines.length ? '再加一种物资' : '选择物资' }}</van-button></div>
      <van-cell-group inset class="group">
        <van-field v-model="remark" label="备注" type="textarea" rows="1" autosize maxlength="500" placeholder="可以不填" />
      </van-cell-group>
      <div class="hint">{{ issue ? '提交后去找仓管拿货，仓管点了确认才算出库。' : '把货带到仓库，仓管点清后确认入库。坏的、不能再用的不要退进来。' }}</div>
      <div class="bottom-bar"><van-button round type="primary" :loading="saving" @click="submit">提交{{ word }}</van-button></div>
    </template>
    <ProjectPicker v-model:show="projectOpen" :current="project?.id ?? null" :ended="!issue" @pick="pickProject" />
    <MaterialPicker v-model:show="materialOpen" :mode="issue ? 'issue' : 'stock'" :frequent="[]" :used="lines.map((l) => l.id)" @pick="add($event)" />
  </div>
</template>

<style scoped>
.group {
  margin-top: 12px;
}
.van-cell :deep(.van-cell__title) {
  flex: none;
}
:deep(.van-cell__value) {
  flex: 1;
  color: var(--xh-text);
}
.van-cell.blank :deep(.van-cell__value) {
  color: #9ca3af;
}
.head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  word-break: break-all;
}
.mname {
  font-size: 17px;
  font-weight: 600;
}
.del {
  align-self: flex-start;
  padding: 6px;
  margin: -6px;
  border: 0;
  background: none;
  color: #9ca3af;
  font-size: 18px;
}
.num {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 48px;
  margin: 12px 0 8px;
  padding: 0 12px;
  border: 1px solid #d1d5db;
  border-radius: 8px;
}
.num:focus-within {
  border-color: var(--xh-primary);
}
.num.bad {
  border-color: var(--xh-danger);
}
.num span,
.num i {
  flex: none;
  color: var(--xh-text-3);
  font-style: normal;
}
.num input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: none;
  color: var(--xh-text);
  font: inherit;
  font-size: 20px;
  text-align: right;
}
.add {
  padding: 0 16px;
}
</style>
