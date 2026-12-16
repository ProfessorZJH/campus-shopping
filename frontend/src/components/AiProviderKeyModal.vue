<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AiProviderLogo from './AiProviderLogo.vue';
import type {
  AiKeyStatus,
  AiProviderKeyResponseDTO,
  AiProviderResponseDTO,
  CreateAiProviderKeyRequestDTO,
  UpdateAiProviderKeyRequestDTO,
} from '../services/ai-provider-api';
import {
  formatKeyMaskDisplay,
  parseBatchKeyLines,
  resolveKeyStatusMeta,
} from '../services/ai-provider-helpers';

const props = withDefaults(
  defineProps<{
    provider: AiProviderResponseDTO;
    editingKey: AiProviderKeyResponseDTO | null;
    initialMode?: 'single' | 'batch';
    saving: boolean;
  }>(),
  {
    initialMode: 'single',
  },
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'submit-create', providerId: string, payload: CreateAiProviderKeyRequestDTO): void;
  (e: 'submit-batch', providerId: string, items: CreateAiProviderKeyRequestDTO[]): void;
  (
    e: 'submit-update',
    providerId: string,
    keyId: string,
    payload: UpdateAiProviderKeyRequestDTO,
  ): void;
}>();

const isEdit = computed(() => Boolean(props.editingKey?.keyId));
const createMode = ref<'single' | 'batch'>('single');

const label = ref('备用密钥');
const apiKeyDraft = ref('');
const showSecret = ref(false);
const weight = ref(100);
const status = ref<AiKeyStatus>('ACTIVE');

const batchRawText = ref('');
const batchLabelPrefix = ref('备用号');
const batchDefaultWeight = ref(100);

const formError = ref('');

function clearSecret() {
  apiKeyDraft.value = '';
  batchRawText.value = '';
  showSecret.value = false;
}

function syncFromProps() {
  clearSecret();
  formError.value = '';
  createMode.value = props.editingKey ? 'single' : props.initialMode || 'single';
  if (props.editingKey) {
    label.value = props.editingKey.label || '主账号';
    weight.value = Number(props.editingKey.weight || 100);
    status.value = props.editingKey.status || 'ACTIVE';
  } else {
    const nextIdx = (props.provider?.keys?.length || 0) + 1;
    label.value = nextIdx === 1 ? '主账号' : `备用号 #${nextIdx}`;
    weight.value = 100;
    status.value = 'ACTIVE';
    batchLabelPrefix.value = '备用号';
    batchDefaultWeight.value = 100;
  }
}

watch(
  () => [props.provider?.providerId, props.editingKey?.keyId, props.initialMode],
  syncFromProps,
  { immediate: true },
);

onBeforeUnmount(() => {
  clearSecret();
});

const currentKeyMask = computed(() =>
  props.editingKey ? formatKeyMaskDisplay(props.editingKey.keyMask, props.editingKey.hasKey) : '',
);

const currentStatusMeta = computed(() =>
  props.editingKey ? resolveKeyStatusMeta(props.editingKey.status) : null,
);

const parsedBatch = computed(() =>
  parseBatchKeyLines(batchRawText.value, batchLabelPrefix.value, batchDefaultWeight.value),
);

function handleClose() {
  if (props.saving) return;
  clearSecret();
  emit('close');
}

function handleSubmit() {
  if (props.saving) return;
  formError.value = '';

  if (!isEdit.value && createMode.value === 'batch') {
    if (!parsedBatch.value.items.length) {
      formError.value =
        parsedBatch.value.invalidLines[0]?.reason || '请至少粘贴 1 把合法 API Key（每行一把）';
      return;
    }
    if (parsedBatch.value.invalidLines.length > 0) {
      const firstErr = parsedBatch.value.invalidLines[0];
      formError.value = `第 ${firstErr.lineNumber} 行格式有误：${firstErr.reason}`;
      return;
    }
    if (parsedBatch.value.items.length > 50) {
      formError.value = `单次批量导入最多支持 50 把密钥（当前已识别 ${parsedBatch.value.items.length} 把）`;
      return;
    }
    const itemsToSubmit = parsedBatch.value.items.map((item) => ({ ...item }));
    clearSecret();
    emit('submit-batch', props.provider.providerId, itemsToSubmit);
    return;
  }

  const cleanLabel = label.value.trim();
  if (!cleanLabel) {
    formError.value = '请输入密钥标签（如主账号 / 备用号 #2）';
    return;
  }
  const cleanSecret = apiKeyDraft.value.trim();
  const normalizedWeight = Math.max(1, Math.min(1000, Math.round(Number(weight.value || 100))));

  if (isEdit.value && props.editingKey) {
    const nextStatus: AiKeyStatus =
      cleanSecret && status.value === 'EXHAUSTED' ? 'ACTIVE' : status.value;
    const payload: UpdateAiProviderKeyRequestDTO = {
      label: cleanLabel,
      apiKey: cleanSecret,
      weight: normalizedWeight,
      status: nextStatus,
    };
    clearSecret();
    emit('submit-update', props.provider.providerId, props.editingKey.keyId, payload);
    return;
  }

  if (!cleanSecret) {
    formError.value = '请输入有效的 API Key';
    return;
  }
  const payload: CreateAiProviderKeyRequestDTO = {
    label: cleanLabel,
    apiKey: cleanSecret,
    weight: normalizedWeight,
    status: status.value === 'DISABLED' ? 'DISABLED' : 'ACTIVE',
  };
  clearSecret();
  emit('submit-create', props.provider.providerId, payload);
}
</script>

<template>
  <div v-modal="handleClose" class="ui-overlay" @click.self="handleClose">
    <form
      class="merchant-modal ai-provider-key-modal"
      :class="{ 'is-batch': !isEdit && createMode === 'batch' }"
      role="dialog"
      aria-modal="true"
      :aria-label="isEdit ? '轮换或编辑 API Key' : '追加密钥'"
      novalidate
      @submit.prevent="handleSubmit"
    >
      <div class="ai-modal-header">
        <div class="ai-modal-header-brand">
          <AiProviderLogo :preset-code="provider.presetCode" :size="32" />
          <div>
            <h2>{{ isEdit ? '轮换 / 编辑 API Key' : '追加备用 API Key' }}</h2>
            <p class="ai-provider-modal-sub">{{ provider.name }}</p>
          </div>
        </div>
        <button
          type="button"
          class="ai-icon-btn"
          aria-label="关闭弹窗"
          :disabled="saving"
          @click="handleClose"
        >
          <Icon name="x" :size="16" />
        </button>
      </div>

      <div class="ai-modal-body">
        <!-- 新增模式：单条添加 | 批量导入 分段切换 -->
        <div v-if="!isEdit" class="ai-key-mode-tabs" role="tablist" aria-label="密钥录入方式">
          <button
            type="button"
            role="tab"
            class="ai-key-mode-tab"
            :class="{ active: createMode === 'single' }"
            :aria-selected="createMode === 'single'"
            @click="
              createMode = 'single';
              formError = '';
            "
          >
            单条添加
          </button>
          <button
            type="button"
            role="tab"
            class="ai-key-mode-tab"
            :class="{ active: createMode === 'batch' }"
            :aria-selected="createMode === 'batch'"
            @click="
              createMode = 'batch';
              formError = '';
            "
          >
            批量导入
          </button>
        </div>

        <div v-if="isEdit && editingKey" class="ai-provider-current-mask-box">
          <div>
            <span class="ai-provider-mask-caption">当前密钥掩码</span>
            <code class="ai-provider-key-mask">{{ currentKeyMask }}</code>
          </div>
          <span
            v-if="currentStatusMeta"
            class="status-tag compact"
            :class="currentStatusMeta.badgeClass"
          >
            {{ currentStatusMeta.label }}
          </span>
        </div>

        <!-- 批量导入模式 -->
        <template v-if="!isEdit && createMode === 'batch'">
          <div class="ai-provider-form-grid">
            <label class="ai-provider-field">
              <span>自动标签前缀</span>
              <input
                v-model="batchLabelPrefix"
                type="text"
                class="admin-input"
                maxlength="40"
                placeholder="备用号"
              />
            </label>

            <label class="ai-provider-field">
              <span>默认池内权重</span>
              <input
                v-model.number="batchDefaultWeight"
                type="number"
                min="1"
                max="1000"
                class="admin-input"
              />
            </label>

            <div class="ai-provider-field is-full">
              <div class="ai-field-head-row">
                <label for="ai-provider-batch-keys">批量密钥列表 <em>*</em></label>
                <span class="ai-field-inline-hint">单次最多 50 把，同事务加密落库并一次热同步</span>
              </div>
              <textarea
                id="ai-provider-batch-keys"
                v-model="batchRawText"
                rows="6"
                class="admin-input ai-provider-mono-input ai-batch-key-textarea"
                spellcheck="false"
                placeholder="每行一把 Key，支持「sk-xxx」、「标签, sk-xxx, 权重」或「sk-xxx # 标签」"
              ></textarea>
            </div>
          </div>

          <div class="ai-batch-preview-strip" role="status">
            <div class="ai-batch-preview-counts">
              <Icon name="lock" :size="14" />
              <span>
                已识别 <strong>{{ parsedBatch.items.length }}</strong> 把
                <template v-if="parsedBatch.duplicateCount > 0">
                  · 自动去重 <strong>{{ parsedBatch.duplicateCount }}</strong> 条
                </template>
              </span>
            </div>
            <span
              v-if="parsedBatch.invalidLines.length > 0"
              class="ai-provider-key-health tone-danger"
            >
              {{ parsedBatch.invalidLines.length }} 行待修正
            </span>
            <span v-else-if="parsedBatch.items.length > 0" class="ai-provider-key-health tone-ok">
              校验通过
            </span>
          </div>
        </template>

        <!-- 单条添加 / 轮换编辑模式 -->
        <div v-else class="ai-provider-form-grid">
          <label class="ai-provider-field">
            <span>密钥标签 <em>*</em></span>
            <input
              v-model="label"
              type="text"
              class="admin-input"
              maxlength="64"
              placeholder="如主账号 / 备用号 #2"
              required
            />
          </label>

          <label class="ai-provider-field">
            <span>池内权重</span>
            <input v-model.number="weight" type="number" min="1" max="1000" class="admin-input" />
          </label>

          <div class="ai-provider-field is-full">
            <label for="ai-provider-pool-secret">
              {{ isEdit ? '新 API Key（替换原密钥）' : 'API Key' }}
              <em v-if="!isEdit">*</em>
            </label>
            <div class="ai-secret-input-wrap">
              <input
                v-if="!showSecret"
                id="ai-provider-pool-secret"
                v-model="apiKeyDraft"
                type="password"
                class="admin-input ai-provider-mono-input"
                autocomplete="new-password"
                spellcheck="false"
                :placeholder="isEdit ? '留空则保持当前密钥不变' : 'sk-...'"
              />
              <input
                v-else
                id="ai-provider-pool-secret"
                v-model="apiKeyDraft"
                type="text"
                class="admin-input ai-provider-mono-input"
                autocomplete="off"
                spellcheck="false"
                :placeholder="isEdit ? '留空则保持当前密钥不变' : 'sk-...'"
              />
              <button
                type="button"
                class="ai-secret-eye-btn"
                :aria-label="showSecret ? '隐藏密钥草稿' : '临时显示未保存密钥草稿'"
                @click="showSecret = !showSecret"
              >
                <Icon :name="showSecret ? 'eyeOff' : 'eye'" :size="15" />
              </button>
            </div>
            <small class="ai-provider-field-hint">
              {{
                isEdit
                  ? '填写新密钥将加密轮换并自动解除耗尽冷却；留空仅修改标签、权重或状态。'
                  : '保存后将加密存储，界面与审计日志仅展示脱敏掩码。'
              }}
            </small>
          </div>

          <label class="ai-provider-field is-full">
            <span>状态</span>
            <select v-model="status" class="admin-input">
              <option value="ACTIVE">启用（参与选路）</option>
              <option value="DISABLED">停用（手动隔离）</option>
              <option v-if="isEdit" value="EXHAUSTED">额度耗尽（改选启用可手动复位）</option>
            </select>
          </label>
        </div>

        <div v-if="formError" class="governance-inline-warn ai-provider-form-error" role="alert">
          <Icon name="alert" :size="15" />
          <span>{{ formError }}</span>
        </div>
      </div>

      <div class="ai-modal-footer is-end">
        <button type="button" class="outline-button" :disabled="saving" @click="handleClose">
          取消
        </button>
        <button type="submit" class="teal-button" :disabled="saving">
          {{
            saving
              ? '保存中…'
              : isEdit
                ? '保存更改'
                : createMode === 'batch'
                  ? `批量导入 (${parsedBatch.items.length})`
                  : '添加密钥'
          }}
        </button>
      </div>
    </form>
  </div>
</template>
