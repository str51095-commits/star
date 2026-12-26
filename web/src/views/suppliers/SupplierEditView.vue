<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, ApiError, errorMessage } from '../../api';
import { hasRole } from '../../session';
import type { SupplierDetail } from '../../types';

const route = useRoute();
const router = useRouter();
/** embedded：在填单页的弹窗里当场新增，只填全称、联系人和电话 */
const props = defineProps<{ embedded?: boolean; initialName?: string; initialContact?: string; initialPhone?: string }>();
const emit = defineEmits<{ created: [id: number]; close: [] }>();
const id = props.embedded ? 0 : Number(route.params.id) || 0;
const full = !props.embedded && hasRole('buyer', 'admin');
const form = reactive({ name: props.initialName ?? '', contact: props.initialContact ?? '', phone: props.initialPhone ?? '', creditCode: '', address: '', mainProducts: '', invoiceInfo: '' });
const loading = ref(!!id);
const saving = ref(false);
const loadError = ref('');
const error = ref('');

onMounted(async () => {
  if (!id) return;
  try {
    const s = (await api.get<SupplierDetail>(`/suppliers/${id}`)).supplier;
    for (const k of Object.keys(form) as Array<keyof typeof form>) form[k] = s[k] ?? '';
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
});

async function save() {
  error.value = '';
  if (!form.name.trim()) error.value = '请填写公司全称';
  else if (!form.contact.trim()) error.value = '请填写联系人';
  else if (!form.phone.trim()) error.value = '请填写电话';
  if (error.value) return;
  saving.value = true;
  try {
    const body = full ? { ...form } : { name: form.name, contact: form.contact, phone: form.phone };
    if (id) {
      await api.put(`/suppliers/${id}`, body);
      showToast({ message: '已保存', type: 'success' });
      router.back();
    } else {
      const r = await api.post<{ id: number }>('/suppliers', body);
      showToast({ message: '已新增', type: 'success' });
      if (props.embedded) emit('created', r.id);
      else await router.replace(`/suppliers/${r.id}`);
    }
  } catch (err) {
    error.value = errorMessage(err);
    const existing = err instanceof ApiError ? Number(err.data.existingId) || 0 : 0;
    if (existing) {
      try {
        await showConfirmDialog({ title: '已经有了', message: error.value, confirmButtonText: props.embedded ? '就用它' : '去看看', cancelButtonText: '留在这里' });
        if (props.embedded) emit('created', existing);
        else await router.replace(`/suppliers/${existing}`);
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
      新增供应商<button type="button" class="nav-link plain" @click="emit('close')">返回搜索</button>
    </div>
    <PageHeader v-else :title="id ? '编辑供应商' : '新增供应商'" />
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="loadError" image="error" :description="loadError" />
    <form v-else @submit.prevent="save">
      <van-cell-group inset class="group">
        <van-field v-model="form.name" label="公司全称" placeholder="和营业执照一致" maxlength="100" required type="textarea" rows="1" autosize />
        <van-field v-model="form.contact" label="联系人" placeholder="姓名" maxlength="50" required />
        <van-field v-model="form.phone" label="电话" placeholder="手机或座机" maxlength="50" required inputmode="tel" />
      </van-cell-group>
      <template v-if="full">
        <div class="section-title">其他资料（可以以后再补）</div>
        <van-cell-group inset>
          <van-field v-model="form.creditCode" label="信用代码" placeholder="18 位统一社会信用代码" maxlength="24" autocapitalize="characters" />
          <van-field v-model="form.address" label="地址" maxlength="200" type="textarea" rows="1" autosize />
          <van-field v-model="form.mainProducts" label="主营物资" placeholder="如：电缆、桥架" maxlength="300" type="textarea" rows="1" autosize />
          <van-field v-model="form.invoiceInfo" label="开票信息" placeholder="不要填银行账号" maxlength="500" type="textarea" rows="2" autosize />
        </van-cell-group>
      </template>
      <div class="hint">供应商资料所有员工都能看到，不要填银行账号。收款账户以后由财务付款时填写。</div>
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
</style>
