<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { showConfirmDialog, showDialog, showToast } from 'vant';
import PageHeader from '../components/PageHeader.vue';
import { api, errorMessage } from '../api';
import { fmtTime, isWeChat } from '../format';
import type { ImportBatch, ImportResult } from '../types';

const file = ref<File | null>(null);
const result = ref<ImportResult | null>(null);
const busy = ref(false);
const error = ref('');
const history = ref<ImportBatch[]>([]);

const toImport = computed(() => result.value?.sheets.reduce((n, s) => n + s.success, 0) ?? 0);
const failed = computed(() => result.value?.sheets.reduce((n, s) => n + s.errors.length, 0) ?? 0);

async function loadHistory() {
  try {
    history.value = (await api.get<{ items: ImportBatch[] }>('/imports')).items;
  } catch {
    // 记录加载不出来不影响导入
  }
}
onMounted(loadHistory);

async function send(mode: 'check' | 'commit') {
  if (!file.value) return;
  busy.value = true;
  error.value = '';
  try {
    result.value = await api.upload<ImportResult>(`/imports?mode=${mode}&name=${encodeURIComponent(file.value.name)}`, file.value);
    if (mode === 'commit') {
      showToast({ message: '导入完成', type: 'success' });
      await loadHistory();
    }
  } catch (err) {
    error.value = errorMessage(err);
    if (mode === 'check') result.value = null;
  } finally {
    busy.value = false;
  }
}

async function choose(e: Event) {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  if (!f) return;
  result.value = null;
  error.value = '';
  if (f.size > 2 * 1024 * 1024) {
    file.value = null;
    error.value = '文件太大（最多 2MB）。请只保留文字和数字，去掉图片';
  } else {
    // 先把内容读出来：之后在 Excel 里改了原文件，也不会影响这次导入
    file.value = new File([await f.arrayBuffer()], f.name);
    void send('check');
  }
  input.value = '';
}

async function showErrors(b: ImportBatch) {
  if (!b.failed) return;
  try {
    const r = await api.get<{ errors: Array<{ row: number; message: string }> }>(`/imports/${b.id}/errors`);
    await showDialog({ title: `没导入的 ${b.failed} 行`, message: r.errors.map((x) => `第 ${x.row} 行：${x.message}`).join('\n'), messageAlign: 'left' });
  } catch (err) {
    showToast(errorMessage(err));
  }
}

async function voidBatch(b: ImportBatch) {
  try {
    await showConfirmDialog({
      title: '作废这次导入？',
      message: `"${b.fileName}"导入的 ${b.success} 条历史价格不再参与对比，导入记录会保留。\n\n同时新增的供应商和物资不受影响。作废后不能恢复，但可以改好 Excel 重新导入。`,
      confirmButtonText: '确定作废',
      confirmButtonColor: '#dc2626',
    });
  } catch {
    return;
  }
  try {
    const r = await api.post<{ count: number }>(`/imports/${b.id}/void`);
    showToast({ message: `已作废 ${r.count} 条价格`, type: 'success' });
    // 刚才的检查结果已经不准了，要重新选文件
    result.value = null;
    file.value = null;
  } catch (err) {
    showToast(errorMessage(err));
  }
  await loadHistory();
}
</script>

<template>
  <div class="page">
    <PageHeader title="Excel 导入" back="/" />
    <van-notice-bar v-if="isWeChat()" wrapable :scrollable="false" left-icon="info-o">在电脑浏览器上操作更方便。微信里下载不了模板的话，请用电脑打开本系统。</van-notice-bar>

    <div class="card">
      <div class="step">第 1 步：下载模板，填好</div>
      <div class="muted text">可以导入以前的供应商、物资和采购价格。只有价格的，只填"历史价格"一张表就行。</div>
      <a href="/api/imports/template" class="btn">下载模板</a>
    </div>

    <div class="card">
      <div class="step">第 2 步：选择填好的文件</div>
      <div class="muted text">先检查，不会马上导入。只支持 .xlsx 文件。</div>
      <label class="btn" :class="{ off: busy }">
        {{ file ? '换一个文件' : '选择文件' }}
        <input type="file" accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden :disabled="busy" @change="choose" />
      </label>
      <div v-if="file" class="text file">{{ file.name }}</div>
      <div v-if="busy" class="text"><van-loading size="18" /></div>
      <div v-if="error" class="text danger-text">{{ error }}</div>
    </div>

    <div v-if="result" class="card">
      <div class="step">{{ result.committed ? '导入完成' : '第 3 步：看检查结果，确认导入' }}</div>
      <table>
        <thead>
          <tr>
            <th>表</th>
            <th>{{ result.committed ? '已导入' : '可以导入' }}</th>
            <th>已有，跳过</th>
            <th>有问题</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="s in result.sheets" :key="s.type">
            <td>{{ s.sheetName }}</td>
            <td>{{ s.success }}</td>
            <td>{{ s.skipped }}</td>
            <td :class="{ 'danger-text': s.errors.length }">{{ s.errors.length }}</td>
          </tr>
        </tbody>
      </table>
      <div v-if="result.autoSuppliers.length" class="text">
        价格表里{{ result.committed ? '新增了' : '会新增' }} {{ result.autoSuppliers.length }} 家供应商：{{ result.autoSuppliers.slice(0, 20).join('、') }}{{ result.autoSuppliers.length > 20 ? '……' : '' }}
      </div>
      <div v-if="result.autoMaterials.length" class="text">
        价格表里{{ result.committed ? '新增了' : '会新增' }} {{ result.autoMaterials.length }} 种物资：{{ result.autoMaterials.slice(0, 20).join('、') }}{{ result.autoMaterials.length > 20 ? '……' : '' }}
        <div class="muted">名字写法不一样会被当成不同的物资，请看看有没有重复。组件这类按块入库的，导入后要在物资库里改库存单位。</div>
      </div>
      <template v-for="s in result.sheets" :key="s.type">
        <div v-if="s.errors.length" class="errors">
          <b>"{{ s.sheetName }}"表里有问题的行（{{ result.committed ? '没有导入' : '不会导入' }}）</b>
          <div v-for="e in s.errors.slice(0, 100)" :key="e.row">第 {{ e.row }} 行：{{ e.message }}</div>
          <div v-if="s.errors.length > 100">还有 {{ s.errors.length - 100 }} 行……</div>
        </div>
      </template>
      <template v-if="!result.committed">
        <van-button v-if="toImport" type="primary" block round :loading="busy" class="commit" @click="send('commit')">
          {{ failed ? `先导入没问题的 ${toImport} 行` : `导入 ${toImport} 行` }}
        </van-button>
        <div v-else class="text">没有可以导入的新内容。</div>
        <div v-if="failed" class="muted text">也可以在 Excel 里改好有问题的行，再重新选择文件。先导入了也没关系，改好后把整个文件再导一次，已经导入的会自动跳过。</div>
      </template>
    </div>

    <template v-if="history.length">
      <div class="section-title">导入记录</div>
      <van-cell-group inset>
        <van-cell
          v-for="b in history"
          :key="b.id"
          :title="`${b.typeLabel}：导入 ${b.success} 行`"
          :label="`${b.fileName}\n${b.by} · ${fmtTime(b.createdAt)}${b.voidedAt ? `\n${b.voidedBy} 于 ${fmtTime(b.voidedAt)} 作废` : ''}`"
          class="history"
          :class="{ voided: b.voidedAt }"
        >
          <template #value>
            <span v-if="b.failed" class="link" @click="showErrors(b)">{{ b.failed }} 行有问题</span>
            <span v-else-if="b.skipped">跳过 {{ b.skipped }} 行</span>
            <van-tag v-if="b.voidedAt" type="default" plain>已作废</van-tag>
            <van-button v-if="b.canVoid" size="small" round plain type="danger" @click="voidBatch(b)">作废</van-button>
          </template>
        </van-cell>
      </van-cell-group>
    </template>
  </div>
</template>

<style scoped>
.step {
  font-size: 16px;
  font-weight: 600;
}
.text {
  margin-top: 8px;
  font-size: 14px;
  line-height: 1.6;
}
.file {
  word-break: break-all;
}
.btn {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 44px;
  margin-top: 12px;
  border: 1px solid var(--xh-primary);
  border-radius: 22px;
  color: var(--xh-primary);
  font-size: 16px;
  text-decoration: none;
  cursor: pointer;
}
.btn.off {
  opacity: 0.5;
}
table {
  width: 100%;
  margin-top: 10px;
  border-collapse: collapse;
  font-size: 14px;
}
th,
td {
  padding: 8px 4px;
  border-bottom: 1px solid #eceef1;
  text-align: right;
}
th {
  font-weight: 400;
  color: var(--xh-text-3);
}
th:first-child,
td:first-child {
  text-align: left;
}
.errors {
  margin-top: 12px;
  padding: 10px 12px;
  max-height: 320px;
  overflow-y: auto;
  border-radius: 8px;
  background: #fef2f2;
  font-size: 13px;
  line-height: 1.8;
}
.commit {
  margin-top: 16px;
}
.history :deep(.van-cell__title) {
  flex: 2;
}
.history :deep(.van-cell__value) {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}
.link {
  color: var(--xh-primary);
}
.voided :deep(.van-cell__title) {
  color: var(--xh-text-3);
}
.history :deep(.van-cell__label) {
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
