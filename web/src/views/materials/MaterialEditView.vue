<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, ApiError, errorMessage } from '../../api';
import type { MaterialDetail } from '../../types';

const route = useRoute();
const router = useRouter();
/** embedded：在填单页的弹窗里当场新增，建好后交回给填单页 */
const props = defineProps<{ embedded?: boolean; initialName?: string; initialSpec?: string; initialUnit?: string; initialStock?: { unit: string; per: string } | null }>();
const emit = defineEmits<{ created: [id: number]; close: [] }>();
const id = props.embedded ? 0 : Number(route.params.id) || 0;
const form = reactive({ name: props.initialName ?? '', spec: props.initialSpec ?? '', category: '', priceUnit: props.initialUnit ?? '', stockUnit: props.initialStock?.unit ?? '', unitsPerStock: props.initialStock?.per ?? '', lowStock: '', aliases: '' });
const sameUnit = ref(!props.initialStock);
const locked = ref(false);
const categories = ref<string[]>([]);
const loading = ref(!!id);
const saving = ref(false);
const loadError = ref('');
const error = ref('');

const COMMON_UNITS = ['W', '米', '台', '套', '根', '块', '个', '千克', '吨'];
const STOCK_UNITS = ['块', '根', '卷', '箱', '个'];
const needFactor = computed(() => !sameUnit.value && form.stockUnit.trim() !== '' && form.stockUnit.trim() !== form.priceUnit.trim());

onMounted(async () => {
  try {
    categories.value = (await api.get<{ categories: string[] }>('/materials/categories')).categories;
  } catch {
    // 不影响填写
  }
  if (!id) return;
  try {
    const r = await api.get<MaterialDetail>(`/materials/${id}`);
    if (r.mergedInto) {
      await router.replace(`/materials/${r.mergedInto}`);
      return;
    }
    const m = r.material;
    Object.assign(form, {
      name: m.name,
      spec: m.spec,
      category: m.category,
      priceUnit: m.priceUnit,
      stockUnit: m.stockUnit,
      unitsPerStock: m.unitsPerStock,
      lowStock: m.lowStock ?? '',
      aliases: m.aliases.join('、'),
    });
    sameUnit.value = m.stockUnit === m.priceUnit;
    locked.value = m.priceUnitLocked;
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
});

/** 选了"组件"，直接带出按 W 计价、按块入库 */
function pickCategory(c: string) {
  form.category = c;
  if (c === '组件' && !form.priceUnit) {
    form.priceUnit = 'W';
    form.stockUnit = '块';
    sameUnit.value = false;
  }
}

async function save() {
  error.value = '';
  if (!form.name.trim()) error.value = '请填写物资名称';
  else if (!form.priceUnit.trim()) error.value = '请选择计价单位';
  else if (!sameUnit.value && !form.stockUnit.trim()) error.value = '请选择库存单位';
  if (error.value) return;
  saving.value = true;
  const body = {
    name: form.name,
    spec: form.spec,
    category: form.category,
    priceUnit: form.priceUnit,
    ...(sameUnit.value ? {} : { stockUnit: form.stockUnit, unitsPerStock: String(form.unitsPerStock) }),
    ...(id ? { lowStock: String(form.lowStock).trim() || null, aliases: form.aliases.split(/[、,，;；]/).map((s) => s.trim()).filter(Boolean) } : {}),
  };
  try {
    if (id) {
      await api.put(`/materials/${id}`, body);
      showToast({ message: '已保存', type: 'success' });
      router.back();
    } else {
      const r = await api.post<{ id: number }>('/materials', body);
      showToast({ message: '已新增', type: 'success' });
      if (props.embedded) emit('created', r.id);
      else await router.replace(`/materials/${r.id}`);
    }
  } catch (err) {
    error.value = errorMessage(err);
    const existing = err instanceof ApiError ? Number(err.data.existingId) || 0 : 0;
    if (existing && existing !== id) {
      try {
        await showConfirmDialog({ title: '已经有了', message: error.value, confirmButtonText: props.embedded ? '就用它' : '去看看', cancelButtonText: '留在这里' });
        if (props.embedded) emit('created', existing);
        else await router.replace(`/materials/${existing}`);
      } catch {
        // 留在这里继续改
      }
    }
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="page">
    <div v-if="embedded" class="sheet-title">
      新增物资<button type="button" class="nav-link plain" @click="emit('close')">返回搜索</button>
    </div>
    <PageHeader v-else :title="id ? '编辑物资' : '新增物资'" />
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="loadError" image="error" :description="loadError" />
    <form v-else @submit.prevent="save">
      <van-cell-group inset class="group">
        <van-field v-model="form.name" label="物资名称" placeholder="如：电力电缆" maxlength="100" required />
        <van-field v-model="form.spec" label="规格型号" placeholder="如：YJV22-3×95" maxlength="150" />
      </van-cell-group>
      <div class="hint">规格不同的要分开建，价格才能对得上。</div>

      <div class="section-title">分类</div>
      <div class="chips wrap">
        <button v-for="c in categories" :key="c" type="button" class="chip" :class="{ on: form.category === c }" @click="pickCategory(c)">{{ c }}</button>
      </div>

      <div class="section-title">计价单位（单价按什么算）</div>
      <van-cell-group inset>
        <van-field v-model="form.priceUnit" label="元 /" placeholder="点下面选，或自己填" maxlength="10" :disabled="locked" />
      </van-cell-group>
      <div v-if="locked" class="hint">已经有历史价格，计价单位不能再改。</div>
      <div v-else class="chips wrap">
        <button v-for="u in COMMON_UNITS" :key="u" type="button" class="chip" :class="{ on: form.priceUnit === u }" @click="form.priceUnit = u">{{ u }}</button>
      </div>

      <div class="section-title">库存单位（仓库里按什么数）</div>
      <van-cell-group inset>
        <van-radio-group v-model="sameUnit">
          <van-cell title="和计价单位一样" clickable @click="sameUnit = true">
            <template #right-icon><van-radio :name="true" /></template>
          </van-cell>
          <van-cell title="不一样（如组件：按 W 计价，按块数）" clickable @click="sameUnit = false">
            <template #right-icon><van-radio :name="false" /></template>
          </van-cell>
        </van-radio-group>
        <template v-if="!sameUnit">
          <van-field v-model="form.stockUnit" label="库存单位" placeholder="如：块" maxlength="10" />
          <van-field v-if="needFactor" v-model="form.unitsPerStock" type="number" inputmode="decimal" :label="`1 ${form.stockUnit} =`" placeholder="如：550">
            <template #extra>{{ form.priceUnit }}</template>
          </van-field>
        </template>
      </van-cell-group>
      <div v-if="!sameUnit" class="chips wrap">
        <button v-for="u in STOCK_UNITS" :key="u" type="button" class="chip" :class="{ on: form.stockUnit === u }" @click="form.stockUnit = u">{{ u }}</button>
      </div>

      <template v-if="id">
        <div class="section-title">其他</div>
        <van-cell-group inset>
          <van-field v-model="form.aliases" label="别名" type="textarea" rows="1" autosize placeholder="平时的叫法，用顿号隔开" />
          <van-field v-model="form.lowStock" label="低库存线" type="number" inputmode="decimal" placeholder="不提醒就空着">
            <template #extra>{{ sameUnit ? form.priceUnit : form.stockUnit }}</template>
          </van-field>
        </van-cell-group>
      </template>

      <div v-if="error" class="hint danger-text">{{ error }}</div>
      <div class="actions">
        <van-button type="primary" block round native-type="submit" :loading="saving">{{ id ? '保存' : '新增' }}</van-button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.group {
  margin-top: 12px;
}
.wrap {
  flex-wrap: wrap;
}
.section-title + .wrap {
  padding-top: 0;
}
</style>
