<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { showConfirmDialog, showToast } from 'vant';
import PageHeader from '../../components/PageHeader.vue';
import PushSettings from '../../components/PushSettings.vue';
import { api, errorMessage } from '../../api';
import { describeDevice, fmtRelative, fmtTime } from '../../format';
import { loadMe, session } from '../../session';
import type { Role, UserDetail } from '../../types';

const route = useRoute();
const id = Number(route.params.id);
const data = ref<UserDetail | null>(null);
const loading = ref(true);
const error = ref('');
const busy = ref(false);
const roles = ref<Role[]>([]);

const u = computed(() => data.value?.user);
const isSelf = computed(() => session.me?.id === id);
const rolesChanged = computed(() => {
  const a = [...roles.value].sort().join(',');
  const b = [...(u.value?.roles ?? [])].sort().join(',');
  return a !== b;
});

async function load() {
  error.value = '';
  try {
    data.value = await api.get<UserDetail>(`/admin/users/${id}`);
    roles.value = [...data.value.user.roles];
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function run(fn: () => Promise<unknown>, okMsg: string) {
  busy.value = true;
  try {
    await fn();
    showToast({ message: okMsg, type: 'success' });
    await load();
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
  } finally {
    busy.value = false;
  }
}

function toggleRole(r: Role) {
  if (u.value?.status === 'disabled') return;
  roles.value = roles.value.includes(r) ? roles.value.filter((x) => x !== r) : [...roles.value, r];
}

async function approve() {
  if (!roles.value.length) {
    showToast('请至少选一个角色');
    return;
  }
  await run(() => api.post(`/admin/users/${id}/approve`, { roles: roles.value }), '已通过，他现在可以登录了');
}

const rename = ref({ show: false, name: '' });
function openRename() {
  rename.value = { show: true, name: u.value!.name };
}
async function beforeRename(action: string) {
  if (action !== 'confirm') return true;
  const name = rename.value.name.trim();
  if (!name) {
    showToast('请填写姓名');
    return false;
  }
  try {
    await api.put(`/admin/users/${id}/name`, { name });
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
    return false;
  }
  showToast({ message: '已改名', type: 'success' });
  // 只换名字，不重新读整页，免得冲掉没保存的角色勾选
  data.value!.user.name = name;
  if (isSelf.value) await loadMe();
  return true;
}
/** 改姓名写清楚从什么改成什么 */
function logTitle(l: UserDetail['logs'][number]) {
  const d = l.detail as { from?: string; to?: string } | null;
  return l.action === 'rename' && d ? `${l.actionLabel}：${d.from} → ${d.to}` : l.actionLabel;
}

async function saveRoles() {
  if (!roles.value.length) {
    try {
      await showConfirmDialog({ title: '一个角色都不选？', message: '没有角色的人能登录，但什么都做不了。确定这样保存吗？' });
    } catch {
      return;
    }
  }
  await run(() => api.put(`/admin/users/${id}/roles`, { roles: roles.value }), '角色已保存');
  // 改的是自己的角色时，刷新一下自己的信息
  if (isSelf.value) await loadMe();
}

// 填原因的弹窗（拒绝、停用共用）
const reasonDialog = ref<{ show: boolean; kind: 'reject' | 'disable'; text: string }>({
  show: false,
  kind: 'reject',
  text: '',
});
async function askReason(kind: 'reject' | 'disable') {
  // 停用前看最新的没办完的事
  if (kind === 'disable') await load();
  if (error.value) return;
  reasonDialog.value = { show: true, kind, text: '' };
}
async function onReasonConfirm(action: string) {
  if (action !== 'confirm') return true;
  const { kind, text } = reasonDialog.value;
  const msg = kind === 'reject' ? '已拒绝' : '已停用，他的所有登录都已退出';
  await run(() => api.post(`/admin/users/${id}/${kind}`, { reason: text.trim() || undefined }), msg);
  // 没办完的事列在最上面
  if (kind === 'disable') window.scrollTo(0, 0);
  return true;
}

async function enable() {
  await run(() => api.post(`/admin/users/${id}/enable`), '已恢复使用');
}

const tempPw = ref<{ show: boolean; value: string }>({ show: false, value: '' });
async function resetPassword() {
  try {
    await showConfirmDialog({
      title: '重置密码',
      message: `给 ${u.value?.name} 生成一个临时密码。他在所有设备上的登录都会退出，用临时密码登录后必须马上改成自己的密码。确定吗？`,
    });
  } catch {
    return;
  }
  busy.value = true;
  try {
    const r = await api.post<{ tempPassword: string }>(`/admin/users/${id}/reset-password`);
    tempPw.value = { show: true, value: r.tempPassword };
    await load();
  } catch (err) {
    showToast({ message: errorMessage(err), duration: 3000 });
  } finally {
    busy.value = false;
  }
}
async function copyTempPw() {
  try {
    await navigator.clipboard.writeText(tempPw.value.value);
    showToast({ message: '已复制', type: 'success' });
  } catch {
    showToast('复制没成功，请照着抄一下');
  }
}
</script>

<template>
  <div class="page">
    <PageHeader title="员工详情" />
    <div v-if="loading" class="center-loading"><van-loading /></div>
    <van-empty v-else-if="error || !u" image="error" :description="error" />
    <template v-else>
      <div class="card head">
        <div class="name">
          {{ u.name }}
          <van-tag v-if="isSelf" type="primary" plain>我自己</van-tag>
          <button type="button" class="nav-link plain rename" @click="openRename">改姓名</button>
        </div>
        <div class="muted">{{ u.phone }}</div>
        <div class="tags status-row">
          <van-tag
            :type="u.status === 'active' ? 'success' : u.status === 'pending' ? 'warning' : u.status === 'rejected' ? 'danger' : 'default'"
            >{{ u.statusLabel }}</van-tag
          >
          <van-tag v-if="u.locked" type="danger" plain>密码输错太多次，锁定到 {{ fmtTime(u.lockedUntil) }}</van-tag>
          <van-tag v-if="u.mustChangePassword" type="warning" plain>等他用临时密码登录后改密码</van-tag>
        </div>
        <div class="meta">
          <div>注册时间：{{ fmtTime(u.createdAt) }}</div>
          <div v-if="u.approvedAt">通过时间：{{ fmtTime(u.approvedAt) }}</div>
          <div v-if="u.status === 'rejected'">拒绝原因：{{ u.rejectReason || '没填' }}</div>
          <div v-if="u.status === 'disabled'">停用时间：{{ fmtTime(u.disabledAt) }}；原因：{{ u.disableReason || '没填' }}</div>
        </div>
      </div>

      <template v-if="u.status === 'disabled' && data!.unfinished.length">
        <div class="section-title">他没办完的事（{{ data!.unfinished.length }} 件）</div>
        <van-cell-group inset>
          <van-cell v-for="x in data!.unfinished" :key="x.link" :title="x.title" :label="x.detail" is-link :to="x.link" />
        </van-cell-group>
        <div class="hint">点进去接着办。总经理和管理员可以代他验收、传发票、报销、修改或作废。</div>
      </template>

      <div class="section-title">角色（可以多选）</div>
      <van-cell-group inset>
        <van-checkbox-group v-model="roles" :disabled="u.status === 'disabled'">
          <van-cell v-for="o in data!.roleOptions" :key="o.value" :title="o.label" clickable @click="toggleRole(o.value)">
            <template #right-icon>
              <van-checkbox :name="o.value" shape="square" @click.stop />
            </template>
          </van-cell>
        </van-checkbox-group>
      </van-cell-group>
      <div class="hint">
        总经理和管理员：权限一样，审批、管员工和系统，能看到全部；采购员：补价格、选供应商；财务：付款登记；仓管：验收入库、库存；项目经理：上传自己项目的用料清单、领用，在项目页里指定。
      </div>

      <div class="actions">
        <template v-if="u.status === 'pending' || u.status === 'rejected'">
          <van-button type="primary" block round :loading="busy" @click="approve">
            {{ u.status === 'pending' ? '通过注册' : '改为通过' }}
          </van-button>
          <van-button v-if="u.status === 'pending'" block round plain type="danger" :disabled="busy" @click="askReason('reject')">
            拒绝
          </van-button>
        </template>
        <template v-else-if="u.status === 'active'">
          <van-button type="primary" block round :disabled="!rolesChanged" :loading="busy" @click="saveRoles">保存角色</van-button>
          <template v-if="!isSelf">
            <van-button block round plain :disabled="busy" @click="resetPassword">重置密码</van-button>
            <van-button block round plain type="danger" :disabled="busy" @click="askReason('disable')">停用账号</van-button>
          </template>
          <div v-else class="hint">自己的密码请在「我的 → 修改密码」里改；不能停用自己。</div>
        </template>
        <template v-else-if="u.status === 'disabled'">
          <van-button type="primary" block round :loading="busy" @click="enable">恢复使用</van-button>
        </template>
      </div>

      <PushSettings v-if="u.status === 'active'" :user-id="u.id" :mode="u.pushMode" :token-tail="u.pushTokenTail" @saved="load" />

      <template v-if="data!.devices.length">
        <div class="section-title">正在登录的设备</div>
        <van-cell-group inset>
          <van-cell
            v-for="d in data!.devices"
            :key="d.id"
            :title="describeDevice(d.userAgent)"
            :label="`登录于 ${fmtTime(d.createdAt)}${d.ip ? ' · IP ' + d.ip : ''}`"
            :value="fmtRelative(d.lastActiveAt)"
          />
        </van-cell-group>
      </template>

      <div class="section-title">操作记录（最近 50 条）</div>
      <van-cell-group inset>
        <van-cell
          v-for="l in data!.logs"
          :key="l.id"
          :title="logTitle(l)"
          :label="l.operator ? `操作人：${l.operator}` : undefined"
          :value="fmtTime(l.createdAt)"
        />
        <van-cell v-if="!data!.logs.length" title="还没有记录" />
      </van-cell-group>
    </template>

    <van-dialog
      v-model:show="reasonDialog.show"
      :title="reasonDialog.kind === 'reject' ? '拒绝注册' : '停用账号'"
      show-cancel-button
      :confirm-button-text="reasonDialog.kind === 'reject' ? '确定拒绝' : '确定停用'"
      confirm-button-color="#dc2626"
      :before-close="onReasonConfirm"
    >
      <div class="dialog-body">
        <div class="muted small">
          {{ reasonDialog.kind === 'reject' ? '拒绝后他不能登录。以后需要的话还可以改为通过。' : '停用后他马上被退出，不能再登录；他提交过的单据都保留。以后可以恢复。' }}
        </div>
        <div v-if="reasonDialog.kind === 'disable' && data?.unfinished.length" class="left">
          <b>他还有 {{ data.unfinished.length }} 件事没办完：</b>
          <ul>
            <li v-for="x in data.unfinished" :key="x.link">{{ x.title }}<div class="muted small">{{ x.detail }}</div></li>
          </ul>
        </div>
        <div v-if="reasonDialog.kind === 'disable' && data?.unfinished.length" class="muted small">停用后，这些会出现在总经理和管理员的待办里，由你们接着办。</div>
        <van-field v-model="reasonDialog.text" placeholder="原因（可以不填）" maxlength="200" class="reason" />
      </div>
    </van-dialog>

    <van-dialog v-model:show="rename.show" title="改姓名" show-cancel-button confirm-button-text="保存" :before-close="beforeRename">
      <van-field v-model="rename.name" maxlength="20" autocomplete="off" placeholder="姓名" aria-label="姓名" />
      <div class="hint">以前的单据也会跟着显示新名字。登录用的手机号不变。</div>
    </van-dialog>

    <van-dialog v-model:show="tempPw.show" title="临时密码" confirm-button-text="我记下了">
      <div class="dialog-body">
        <div class="temp-pw">{{ tempPw.value }}</div>
        <van-button size="small" round plain type="primary" @click="copyTempPw">复制</van-button>
        <div class="muted small">
          请把临时密码告诉 {{ u?.name }} 本人（当面或打电话最稳妥）。这个密码<b>只显示这一次</b>，关掉就看不到了；他登录后会被要求马上改成自己的密码。
        </div>
      </div>
    </van-dialog>
  </div>
</template>

<style scoped>
.head .name {
  font-size: 20px;
  font-weight: 600;
  margin-bottom: 4px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.rename {
  flex: none;
  margin-left: auto;
  font-size: 15px;
  font-weight: 400;
}
.status-row {
  margin: 10px 0;
}
.meta {
  font-size: 13px;
  color: var(--xh-text-3);
  line-height: 1.8;
}
.left {
  width: 100%;
  max-height: 34vh;
  overflow-y: auto;
  font-size: 15px;
}
.left ul {
  margin: 6px 0 8px;
  padding-left: 18px;
  line-height: 1.5;
  word-break: break-all;
}
.left li + li {
  margin-top: 6px;
}
.dialog-body {
  padding: 12px 20px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: center;
}
.small {
  font-size: 13px;
  line-height: 1.6;
}
.reason {
  border: 1px solid #e5e7eb;
  border-radius: 8px;
}
.temp-pw {
  font-family: ui-monospace, Menlo, Consolas, monospace;
  font-size: 28px;
  letter-spacing: 3px;
  font-weight: 600;
  padding: 8px 0;
  user-select: all;
}
</style>
