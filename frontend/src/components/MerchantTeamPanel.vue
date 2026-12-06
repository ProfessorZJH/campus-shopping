<script lang="ts">
export interface MerchantMemberRow {
  merchantId?: string;
  userId: string;
  displayName?: string;
  role: string;
  status: string;
}

export interface MerchantRoleOption {
  code: string;
  name: string;
  builtin?: boolean;
  permissions?: string[];
}

export interface MemberRoleChangeDecision {
  allowed: boolean;
  restoreRole: string;
  targetRoleCode: string;
}

export function canManageMemberRow(member: MerchantMemberRow | null | undefined): boolean {
  return Boolean(member && member.role !== 'OWNER' && member.status === 'ACTIVE');
}

export function filterAssignableRoles(
  roles: MerchantRoleOption[] | null | undefined,
): MerchantRoleOption[] {
  if (!Array.isArray(roles)) return [];
  return roles.filter((role) => Boolean(role?.code) && role.code !== 'OWNER');
}

export function resolveMemberRoleChange(params: {
  canOwner: boolean;
  canAct: boolean;
  member: MerchantMemberRow | null | undefined;
  nextRoleCode: unknown;
}): MemberRoleChangeDecision {
  const restoreRole = String(params.member?.role || '');
  const targetRoleCode = String(params.nextRoleCode ?? '').trim();
  const allowed =
    Boolean(params.canOwner) &&
    Boolean(params.canAct) &&
    canManageMemberRow(params.member) &&
    Boolean(targetRoleCode) &&
    targetRoleCode !== 'OWNER' &&
    targetRoleCode !== restoreRole;
  return {
    allowed,
    restoreRole,
    targetRoleCode,
  };
}

export function validateInviteUsername(raw: unknown): {
  valid: boolean;
  username: string;
  error: string;
} {
  const username = String(raw ?? '').trim();
  if (!username) {
    return { valid: false, username: '', error: '请输入要邀请的用户名' };
  }
  if (username.length > 32) {
    return { valid: false, username, error: '用户名长度不能超过32位' };
  }
  return { valid: true, username, error: '' };
}

export function formatMemberDisplayTitle(member: MerchantMemberRow): string {
  return member.displayName ? `${member.displayName} (${member.userId})` : member.userId;
}

export function resolveRoleDisplayName(
  roleCode: string,
  roles: MerchantRoleOption[] | null | undefined,
): string {
  return roles?.find((r) => r.code === roleCode)?.name || roleCode;
}
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api } from '../services/api.js';
import { membershipStatusLabel, pathId } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { go, notify, store } from '../services/store.js';

const props = withDefaults(
  defineProps<{
    merchantId: string;
    members: MerchantMemberRow[];
    roles: MerchantRoleOption[];
    canOwner: boolean;
    canAct: boolean;
    busy?: boolean;
  }>(),
  {
    busy: false,
  },
);

const emit = defineEmits<{
  'update:busy': [value: boolean];
  updated: [];
}>();

const scope = requestScope();
const inviteUser = ref('');
let mutationEpoch = 0;

watch([() => props.merchantId, () => store.identityVersion], () => {
  ++mutationEpoch;
  inviteUser.value = '';
});

const assignableRoles = computed(() => filterAssignableRoles(props.roles));

async function runOwnerMutation(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body?: Record<string, unknown>,
): Promise<boolean> {
  if (!props.canOwner || !props.canAct || props.busy || !props.merchantId) return false;
  const targetMerchantId = props.merchantId;
  const epoch = mutationEpoch;
  const current = scope.capture();
  emit('update:busy', true);
  try {
    await api(url, { method, body });
    if (epoch !== mutationEpoch || !current() || props.merchantId !== targetMerchantId) {
      return false;
    }
    notify('操作成功');
    emit('updated');
    return true;
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (epoch === mutationEpoch && current() && props.merchantId === targetMerchantId) {
      notify(e?.message || '操作失败');
    }
    return false;
  } finally {
    if (epoch === mutationEpoch && current() && props.merchantId === targetMerchantId) {
      emit('update:busy', false);
    }
  }
}

async function submitInvite() {
  if (!props.canOwner) return;
  const check = validateInviteUsername(inviteUser.value);
  if (!check.valid) return;
  const ok = await runOwnerMutation(
    '/merchants/' + pathId(props.merchantId) + '/invitations',
    'POST',
    { username: check.username },
  );
  if (ok) inviteUser.value = '';
}

async function handleRevoke(member: MerchantMemberRow) {
  if (!props.canOwner || !canManageMemberRow(member)) return;
  if (!window.confirm('确定撤销该成员的商户权限？')) return;
  await runOwnerMutation(
    '/merchants/' + pathId(props.merchantId) + '/members/' + pathId(member.userId),
    'DELETE',
  );
}

async function handleRoleChange(member: MerchantMemberRow, event: Event) {
  const selectEl = event.target as HTMLSelectElement;
  const decision = resolveMemberRoleChange({
    canOwner: props.canOwner,
    canAct: props.canAct,
    member,
    nextRoleCode: selectEl.value,
  });
  // 先恢复为服务端角色，确保请求被拒绝时下拉值与服务端持久化角色严格一致。
  selectEl.value = decision.restoreRole;
  if (!decision.allowed) return;
  const ok = await runOwnerMutation(
    '/merchants/' + pathId(props.merchantId) + '/rbac/members/' + pathId(member.userId) + '/role',
    'PUT',
    { roleCode: decision.targetRoleCode },
  );
  if (!ok && selectEl.isConnected) {
    selectEl.value = member.role;
  }
}
</script>

<template>
  <div class="ops-grid">
    <section class="ops-card">
      <div class="ops-card-header">
        <h2>成员</h2>
        <span>{{ members.length }} 人</span>
      </div>
      <div v-for="m in members" :key="m.userId" class="ops-list-line">
        <span class="mini-icon"><Icon name="user" /></span>
        <div>
          <strong>{{ formatMemberDisplayTitle(m) }}</strong>
          <small>
            {{ resolveRoleDisplayName(m.role, roles) }} · {{ membershipStatusLabel(m.status) }}
          </small>
        </div>
        <select
          v-if="canManageMemberRow(m)"
          class="admin-input compact-select"
          :value="m.role"
          :disabled="!canAct || !canOwner"
          @change="handleRoleChange(m, $event)"
        >
          <option v-for="r in assignableRoles" :key="r.code" :value="r.code">{{ r.name }}</option>
        </select>
        <button
          v-if="canManageMemberRow(m)"
          type="button"
          class="outline-button small"
          :disabled="!canAct || !canOwner"
          @click="handleRevoke(m)"
        >
          撤销
        </button>
      </div>
    </section>

    <section class="ops-card ops-sideform">
      <h2>邀请店员</h2>
      <form @submit.prevent="submitInvite">
        <label class="field-label" for="merchantops-field-4">已注册用户名</label>
        <input
          id="merchantops-field-4"
          v-model="inviteUser"
          class="admin-input"
          :disabled="!canAct || !canOwner"
          required
          maxlength="32"
          placeholder="用户名"
        />
        <button type="submit" class="teal-button" :disabled="!canAct || !canOwner">发送邀请</button>
      </form>
      <button
        v-if="canOwner"
        type="button"
        class="outline-button small"
        @click="go('/merchant/roles')"
      >
        管理角色和权限
      </button>
    </section>
  </div>
</template>
