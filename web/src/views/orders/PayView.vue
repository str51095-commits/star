<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import { api, ApiError, errorMessage } from '../../api';
import { comma } from '../../money';
import { shrinkPhoto } from '../../photo';
import type { PaymentForm } from '../../types';

/** 财务登记付款。金额固定是批准的总金额，这里只显示。 */
const route = useRoute();
const router = useRouter();
const id = computed(() => Number(route.params.id));
const f = ref<PaymentForm | null>(null);
const error = ref('');
const form = reactive({ holder: '', bank: '', account: '', paidOn: '' });
const spaced = (v: string) => v.replace(/\s/g, '').replace(/(.{4})(?=.)/g, '$1 ');

onMounted(async () => {
  try {
    const r = await api.get<PaymentForm>(`/orders/${id.value}/payment-form`);
    f.value = r;
    Object.assign(form, { holder: r.last?.holder ?? '', bank: r.last?.bank ?? '', account: spaced(r.last?.account ?? ''), paidOn: r.today });
  } catch (err) {
    error.value = errorMessage(err);
  }
});

const dateOpen = ref(false);
const datePick = ref<string[]>([]);
const maxDate = new Date();
const minDate = new Date(maxDate.getFullYear() - 1, 0, 1);
function openDate() {
  datePick.value = form.paidOn.split('-');
  dateOpen.value = true;
}

const receipts = ref<File[]>([]);
function pick(e: Event) {
  const input = e.target as HTMLInputElement;
  receipts.value.push(...(input.files ?? []));
  input.value = '';
}

const saving = ref(false);
const ask = (o: { title: string; message: string; confirmButtonText: string; messageAlign?: 'left' }) =>
  showConfirmDialog(o).then(
    () => true,
    () => false,
  );

/** 账户有变化时后端会退回来，核实过再带着确认提交 */
async function register(confirmed: string[]): Promise<boolean> {
  try {
    await api.post(`/orders/${id.value}/pay`, { version: f.value!.version, ...form, confirmed });
    return true;
  } catch (err) {
    const warnings = err instanceof ApiError ? (err.data.warnings as Array<{ code: string; text: string }> | undefined) : undefined;
    if (!warnings) throw err;
    const ok = await ask({
      title: '请先打电话核实账户',
      message: `${warnings.map((w) => w.text).join('\n\n')}\n\n请用以前存的电话联系供应商核实，不要打对方新发来的号码。`,
      confirmButtonText: '已核实，继续',
      messageAlign: 'left',
    });
    return ok ? register(warnings.map((w) => w.code)) : false;
  }
}

async function submit() {
  const missing = !form.holder.trim() ? '收款户名' : !form.bank.trim() ? '开户行' : !form.account.trim() ? '账号' : '';
  if (missing) {
    showToast(`请填写${missing}`);
    return;
  }
  if (saving.value) return;
  saving.value = true;
  try {
    if (!(await ask({ title: `已经付了 ${comma(f.value!.amount)} 元？`, message: `${f.value!.noContract ? '这张单没有上传合同，请先核对。\n\n' : ''}系统只做登记，不会转账。请在银行付完款以后再登记。`, confirmButtonText: '已付款，登记' }))) return;
    if (!(await register([]))) return;
    let failed = 0;
    for (const file of receipts.value) {
      try {
        const blob = await shrinkPhoto(file);
        const name = blob === file ? file.name : file.name.replace(/\.\w+$/, '') + '.jpg';
        await api.upload(`/orders/${id.value}/payment/files?name=${encodeURIComponent(name)}`, blob);
      } catch {
        failed++;
      }
    }
    showToast(failed ? { message: '付款已登记，但回单没传上去，请在单据里补传', duration: 4000 } : { message: '已登记', type: 'success' });
    await router.replace(`/o/${f.value!.orderNo}`);
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3500 });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="page with-bar">
    <PageHeader title="登记付款" />
    <van-empty v-if="error" image="error" :description="error" />
    <div v-else-if="!f" class="center-loading"><van-loading /></div>
    <template v-else>
      <div class="card">
        <div class="muted">{{ f.orderNo }}<b v-if="f.urgent" class="danger-text"> · 加急</b></div>
        <div class="money">{{ comma(f.amount) }} <small>元</small></div>
        <div class="muted">批准的总金额，一次付清，不能改</div>
        <div class="sup">{{ f.supplier }}</div>
        <div class="muted">{{ f.summary }}</div>
      </div>

      <van-notice-bar v-if="f.noContract" left-icon="warning-o" wrapable :scrollable="false">这张单没有上传合同，付款前请先问清楚。不影响付款。</van-notice-bar>

      <div class="section-title">收款账户</div>
      <van-cell-group inset>
        <van-field v-model="form.holder" label="收款户名" maxlength="100" type="textarea" rows="1" autosize placeholder="一般和供应商名称一样" />
        <van-field v-model="form.bank" label="开户行" maxlength="100" type="textarea" rows="1" autosize placeholder="例如：工商银行银川西夏支行" />
        <van-field v-model="form.account" label="账号" maxlength="60" type="textarea" rows="1" autosize autocomplete="off" placeholder="收款账号" :formatter="spaced" />
      </van-cell-group>
      <div class="hint">{{ f.last ? `已带出上次付款（${f.last.paidOn}）用的账户，请和合同核对，不对可以改。` : '第一次给这家付款，请照合同填写，填完会自动保存，下次带出来。' }}</div>

      <div class="section-title">付款情况</div>
      <van-cell-group inset>
        <van-cell title="付款日期" :value="form.paidOn" is-link @click="openDate" />
        <template v-if="f.filesEnabled">
          <van-cell v-for="(r, n) in receipts" :key="n" :title="r.name">
            <template #right-icon><button type="button" class="nav-link plain muted" @click="receipts.splice(n, 1)">去掉</button></template>
          </van-cell>
          <van-cell clickable>
            <label class="nav-link pick"><van-icon name="photograph" /> 拍照或选择回单<input type="file" accept="image/*,application/pdf" multiple hidden @change="pick" /></label>
          </van-cell>
        </template>
        <van-cell v-else title="回单" label="开通腾讯云 COS 以后，可以在单据里补传" />
      </van-cell-group>

      <div class="bottom-bar">
        <van-button round type="primary" :loading="saving" @click="submit">登记付款</van-button>
      </div>
    </template>
    <van-popup v-model:show="dateOpen" position="bottom" round>
      <van-date-picker v-model="datePick" title="付款日期" :min-date="minDate" :max-date="maxDate" @confirm="((form.paidOn = datePick.join('-')), (dateOpen = false))" @cancel="dateOpen = false" />
    </van-popup>
  </div>
</template>

<style scoped>
.money {
  margin-top: 8px;
  font-size: 28px;
  font-weight: 700;
}
.money small {
  font-size: 15px;
  font-weight: 400;
}
.sup {
  margin-top: 12px;
  font-size: 17px;
  font-weight: 600;
}
.pick {
  display: block;
  text-align: left;
  cursor: pointer;
}
</style>
