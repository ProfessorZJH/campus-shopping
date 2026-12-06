<script lang="ts">
export interface PlatformMerchantRow {
  merchantId: string;
  name: string;
  category?: string;
  storeName?: string;
  location?: string;
  status: string;
}

export interface MerchantDialogApi {
  prompt: (message: string, defaultValue?: string) => string | null;
  confirm: (message: string) => boolean;
}

export type MerchantStateDecision =
  | { confirmed: true; active: boolean; reason: string }
  | { confirmed: false; validationError?: string };

export function validateMerchantSuspensionReason(raw: unknown): {
  valid: boolean;
  reason: string;
  error: string;
} {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.length > 500) {
    return { valid: false, reason: trimmed, error: '停用原因须为1~500字' };
  }
  return { valid: true, reason: trimmed, error: '' };
}

export function requestMerchantStateChange(
  merchant: PlatformMerchantRow,
  initialReason = '',
  dialogs?: MerchantDialogApi,
): MerchantStateDecision {
  const io: MerchantDialogApi = dialogs || {
    prompt: (msg, defVal) => window.prompt(msg, defVal),
    confirm: (msg) => window.confirm(msg),
  };

  const nextActive = merchant.status !== 'ACTIVE';
  let comment = String(initialReason ?? '').trim();

  if (!nextActive) {
    const prompted = io.prompt('请输入停用商户“' + merchant.name + '”的原因', comment);
    if (prompted === null) {
      return { confirmed: false };
    }
    const validation = validateMerchantSuspensionReason(prompted);
    if (!validation.valid) {
      return { confirmed: false, validationError: validation.error };
    }
    comment = validation.reason;
  }

  const confirmed = io.confirm(
    '确定' + (nextActive ? '启用' : '停用') + '商户“' + merchant.name + '”？',
  );
  if (!confirmed) {
    return { confirmed: false };
  }

  return {
    confirmed: true,
    active: nextActive,
    reason: comment || '平台管理操作',
  };
}
</script>

<script setup lang="ts">
import { merchantStatusLabel } from '../services/page-utils.js';

const props = withDefaults(
  defineProps<{
    merchants: PlatformMerchantRow[];
    totalCount: number;
    search: string;
    disabled?: boolean;
    initialReason?: string;
  }>(),
  {
    disabled: false,
    initialReason: '',
  },
);

const emit = defineEmits<{
  'update:search': [value: string];
  'change-state': [payload: { merchantId: string; active: boolean; reason: string }];
  'validation-error': [message: string];
}>();

function onSearchInput(event: Event) {
  emit('update:search', (event.target as HTMLInputElement).value);
}

function handleStateToggle(merchant: PlatformMerchantRow) {
  if (props.disabled) return;
  const decision = requestMerchantStateChange(merchant, props.initialReason);
  if (!decision.confirmed) {
    if (decision.validationError) {
      emit('validation-error', decision.validationError);
    }
    return;
  }
  emit('change-state', {
    merchantId: merchant.merchantId,
    active: decision.active,
    reason: decision.reason,
  });
}
</script>

<template>
  <section class="ops-card">
    <div class="ops-card-header">
      <h2>商户列表</h2>
      <span>{{ totalCount }} 家</span>
    </div>
    <label class="ops-search">
      <Icon name="search" :size="17" />
      <input :value="search" placeholder="搜索经营名称" @input="onSearchInput" />
    </label>
    <div class="ops-table-wrap">
      <table class="ops-table">
        <thead>
          <tr>
            <th>商户</th>
            <th>品类</th>
            <th>门店名称</th>
            <th>自提位置</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in merchants" :key="m.merchantId">
            <td>
              <strong>{{ m.name }}</strong>
            </td>
            <td>{{ m.category }}</td>
            <td>{{ m.storeName }}</td>
            <td>{{ m.location }}</td>
            <td>
              <span class="status-tag" :class="m.status === 'ACTIVE' ? 'published' : 'tone-danger'">
                {{ merchantStatusLabel(m.status) }}
              </span>
            </td>
            <td>
              <button
                type="button"
                class="row-link"
                :disabled="disabled"
                @click="handleStateToggle(m)"
              >
                {{ m.status === 'ACTIVE' ? '停用' : '恢复' }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="!merchants.length" class="admin-empty">暂无符合条件的商户</div>
  </section>
</template>
