<script lang="ts">
export interface KnowledgeDocumentRow {
  id: string;
  rootId: string;
  baseId: string;
  title: string;
  version: number;
  status: string;
  indexStatus: string;
  createdAt?: string;
  content?: string;
  error?: string | null;
}

export interface KnowledgeUploadDraft {
  uploading: boolean;
  versionRoot: string | null;
  versionBase: string;
  title: string;
}

export const MAX_KNOWLEDGE_FILE_BYTES = 2_000_000;
export const MAX_KNOWLEDGE_TITLE_LENGTH = 120;

export function resolveKnowledgeDocStatusTone(
  status?: string | null,
): 'published' | 'unpublished' | 'draft' {
  if (status === 'PUBLISHED') return 'published';
  if (status === 'WITHDRAWN') return 'unpublished';
  return 'draft';
}

export function resolveKnowledgeIndexStatusTone(
  indexStatus?: string | null,
): 'published' | 'unpublished' | 'draft' {
  if (indexStatus === 'READY') return 'published';
  if (indexStatus === 'FAILED') return 'unpublished';
  return 'draft';
}

export function canPublishKnowledgeDoc(
  doc?: Pick<KnowledgeDocumentRow, 'status' | 'indexStatus'> | null,
): boolean {
  return Boolean(doc && doc.indexStatus === 'READY' && doc.status !== 'PUBLISHED');
}

export function canWithdrawKnowledgeDoc(
  doc?: Pick<KnowledgeDocumentRow, 'status'> | null,
): boolean {
  return Boolean(doc && doc.status === 'PUBLISHED');
}

export function createEmptyKnowledgeUploadDraft(): KnowledgeUploadDraft {
  return {
    uploading: false,
    versionRoot: null,
    versionBase: '',
    title: '',
  };
}

export function createVersionKnowledgeUploadDraft(
  doc: Pick<KnowledgeDocumentRow, 'baseId' | 'rootId' | 'title'> | null | undefined,
  activeBaseId: string,
): KnowledgeUploadDraft | null {
  if (!doc || !activeBaseId || doc.baseId !== activeBaseId || !doc.rootId) {
    return null;
  }
  return {
    uploading: true,
    versionRoot: doc.rootId,
    versionBase: activeBaseId,
    title: doc.title || '',
  };
}

export function validateKnowledgeUploadFile(
  file?: { name: string; size: number; type?: string } | null,
): {
  valid: boolean;
  error: string;
  defaultTitle: string;
} {
  if (!file) {
    return { valid: false, error: '请选择要上传的文档', defaultTitle: '' };
  }
  if (file.size <= 0 || file.size > MAX_KNOWLEDGE_FILE_BYTES) {
    return { valid: false, error: '文件须为1~2,000,000字节', defaultTitle: '' };
  }
  if (file.name.length > MAX_KNOWLEDGE_TITLE_LENGTH) {
    return { valid: false, error: '文件名不能超过120字符', defaultTitle: '' };
  }
  if (!/\.(txt|md|pdf)$/i.test(file.name)) {
    return { valid: false, error: '仅支持 TXT、Markdown、文本 PDF', defaultTitle: '' };
  }
  return { valid: true, error: '', defaultTitle: file.name };
}

export function validateKnowledgeUploadTarget(params: {
  activeBaseId: string;
  versionRoot: string | null;
  versionBase: string;
  title: string;
  file: { name: string; type?: string } | null;
  docs: readonly Pick<KnowledgeDocumentRow, 'rootId' | 'baseId'>[];
}): {
  valid: boolean;
  error: string;
  title: string;
  contentType: string;
  rootId: string | null;
} {
  const { activeBaseId, versionRoot, versionBase, file, docs } = params;
  if (!activeBaseId || !file) {
    return {
      valid: false,
      error: '请选择知识库与上传文件',
      title: '',
      contentType: '',
      rootId: null,
    };
  }
  if (
    versionRoot &&
    (versionBase !== activeBaseId ||
      !docs.some((d) => d.rootId === versionRoot && d.baseId === activeBaseId))
  ) {
    return {
      valid: false,
      error: '版本所属知识库已变化，请重新选择文档',
      title: '',
      contentType: '',
      rootId: null,
    };
  }
  const resolvedTitle = String(params.title || '').trim() || file.name;
  if (
    resolvedTitle.length > MAX_KNOWLEDGE_TITLE_LENGTH ||
    file.name.length > MAX_KNOWLEDGE_TITLE_LENGTH
  ) {
    return {
      valid: false,
      error: '标题和文件名不能超过120字符',
      title: '',
      contentType: '',
      rootId: null,
    };
  }
  const contentType =
    file.type || (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'text/plain');
  return {
    valid: true,
    error: '',
    title: resolvedTitle,
    contentType,
    rootId: versionRoot || null,
  };
}

export function readKnowledgeFileBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || '');
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.onerror = () => reject(new Error('读取文档内容失败'));
    reader.readAsDataURL(file);
  });
}
</script>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import StatusPanel from './StatusPanel.vue';
import UiPagination from './UiPagination.vue';
import { api, query } from '../services/api.js';
import { DEMO_DOCS } from '../services/pages-demo.js';
import {
  dateTime,
  knowledgeIndexStatusLabel,
  knowledgeStatusLabel,
  pathId,
} from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { notify, store } from '../services/store.js';

const props = withDefaults(
  defineProps<{
    role: 'admin' | 'merchant';
    activeBaseId: string;
    baseName?: string;
    newBase?: boolean;
    uploading?: boolean;
    parentBusy?: boolean;
    canManage?: boolean;
    preview?: boolean;
  }>(),
  {
    baseName: '',
    newBase: false,
    uploading: false,
    parentBusy: false,
    canManage: false,
    preview: false,
  },
);

const emit = defineEmits<{
  'update:uploading': [open: boolean];
  'update:docBusy': [busy: boolean];
}>();

const scope = requestScope();
const docScope = requestScope();
const contentScope = requestScope();

const docs = ref<KnowledgeDocumentRow[]>([]);
const docPage = ref(1);
const docInfo = ref<{ total: number; hasNext: boolean }>({ total: 0, hasNext: false });
const docError = ref('');
const loadingDocs = ref(false);
const loadingContent = ref(false);
const selected = ref<KnowledgeDocumentRow | null>(null);
const text = ref('');
const localBusy = ref(false);
const versionRoot = ref<string | null>(null);
const versionBase = ref('');
const title = ref('');
const file = ref<File | null>(null);
const fileVersion = ref(0);

let docEpoch = 0;
let readEpoch = 0;
let mutationEpoch = 0;
let resettingPage = false;

const isBusy = computed(() => props.parentBusy || localBusy.value);

function setLocalBusy(next: boolean) {
  localBusy.value = next;
  emit('update:docBusy', next);
}

function sameContext(targetRole: string, targetMid: string, targetActor: string): boolean {
  const actor = (store.user as { userId?: string } | null)?.userId || '';
  return targetRole === props.role && targetMid === store.merchantId && targetActor === actor;
}

function resetUploadFields(closeForm = true) {
  const empty = createEmptyKnowledgeUploadDraft();
  versionRoot.value = empty.versionRoot;
  versionBase.value = empty.versionBase;
  title.value = empty.title;
  file.value = null;
  ++fileVersion.value;
  if (closeForm && props.uploading) {
    emit('update:uploading', false);
  }
}

watch(
  () => props.uploading,
  (open, prevOpen) => {
    if (open && !prevOpen && !versionRoot.value) {
      versionBase.value = '';
      title.value = '';
      file.value = null;
      ++fileVersion.value;
    } else if (!open && prevOpen) {
      resetUploadFields(false);
    }
  },
  { flush: 'sync' },
);

async function loadDocs() {
  const request = docScope.begin();
  const stamp = ++docEpoch;
  const id = props.activeBaseId;
  const page = docPage.value;
  const currentRole = props.role;
  const mid = store.merchantId;
  const actor = (store.user as { userId?: string } | null)?.userId || '';
  ++readEpoch;
  docError.value = '';
  selected.value = null;
  text.value = '';
  docs.value = [];
  loadingContent.value = false;
  if (!id) {
    docInfo.value = { total: 0, hasNext: false };
    loadingDocs.value = false;
    return;
  }
  const valid = () =>
    request.current() &&
    stamp === docEpoch &&
    props.activeBaseId === id &&
    docPage.value === page &&
    sameContext(currentRole, mid, actor);
  loadingDocs.value = true;
  try {
    const demoItems = (DEMO_DOCS as KnowledgeDocumentRow[]).filter((d) => d.baseId === id);
    const result = props.preview
      ? { items: demoItems, total: demoItems.length, hasNext: false }
      : await api(
          '/knowledge/bases/' + pathId(id) + '/documents/page' + query({ page, size: 15 }),
          { signal: request.signal },
        );
    if (!valid()) return;
    docs.value = result?.items || [];
    docInfo.value = {
      total: Number(result?.total || 0),
      hasNext: Boolean(result?.hasNext),
    };
    if (docs.value.length && !selected.value) {
      void readDoc(docs.value[0]);
    }
  } catch (err) {
    if (valid()) docError.value = (err as Error).message;
  } finally {
    if (stamp === docEpoch) loadingDocs.value = false;
  }
}

async function readDoc(d: KnowledgeDocumentRow) {
  const request = contentScope.begin();
  const stamp = ++readEpoch;
  const id = props.activeBaseId;
  const mid = store.merchantId;
  const currentRole = props.role;
  const actor = (store.user as { userId?: string } | null)?.userId || '';
  selected.value = d;
  text.value = '';
  if (props.preview) {
    text.value = d.content || '演示文档内容';
    loadingContent.value = false;
    return;
  }
  const isValid = () =>
    request.current() &&
    stamp === readEpoch &&
    props.activeBaseId === id &&
    selected.value?.id === d.id &&
    sameContext(currentRole, mid, actor);
  loadingContent.value = true;
  try {
    const result = await api('/knowledge/documents/' + pathId(d.id), {
      signal: request.signal,
    });
    if (isValid()) {
      text.value = result?.content || '';
      selected.value = result;
    }
  } catch (err) {
    if (isValid()) notify((err as Error).message);
  } finally {
    if (stamp === readEpoch) loadingContent.value = false;
  }
}

watch(
  () => props.activeBaseId,
  (nextId, prevId) => {
    if (nextId !== prevId) {
      resetUploadFields(true);
    }
    resettingPage = true;
    docPage.value = 1;
    resettingPage = false;
    void loadDocs();
  },
  { immediate: true, flush: 'sync' },
);

watch(
  docPage,
  () => {
    if (!resettingPage) void loadDocs();
  },
  { flush: 'sync' },
);

watch([() => store.identityVersion, () => store.merchantId, () => props.role], () => {
  docScope.begin();
  contentScope.begin();
  ++docEpoch;
  ++readEpoch;
  ++mutationEpoch;
  setLocalBusy(false);
  loadingDocs.value = false;
  loadingContent.value = false;
  resetUploadFields(true);
  resettingPage = true;
  docPage.value = 1;
  resettingPage = false;
  docs.value = [];
  docInfo.value = { total: 0, hasNext: false };
  selected.value = null;
  text.value = '';
  docError.value = '';
});

onUnmounted(() => {
  ++docEpoch;
  ++readEpoch;
  ++mutationEpoch;
});

function chooseFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const selectedFile = input.files?.[0] || null;
  file.value = null;
  if (!selectedFile) return;
  const check = validateKnowledgeUploadFile(selectedFile);
  if (!check.valid) {
    notify(check.error);
    input.value = '';
    return;
  }
  file.value = selectedFile;
  title.value = title.value || check.defaultTitle;
}

function startNewVersion(doc: KnowledgeDocumentRow) {
  if (isBusy.value) return;
  const draft = createVersionKnowledgeUploadDraft(doc, props.activeBaseId);
  if (!draft) return;
  versionBase.value = draft.versionBase;
  versionRoot.value = draft.versionRoot;
  title.value = draft.title;
  file.value = null;
  ++fileVersion.value;
  emit('update:uploading', true);
}

async function submitUpload() {
  if (props.preview || isBusy.value || !props.canManage || !props.activeBaseId || !file.value)
    return;
  const valid = scope.capture();
  const mutStamp = ++mutationEpoch;
  const base = props.activeBaseId;
  const selectedFile = file.value;
  setLocalBusy(true);
  try {
    const check = validateKnowledgeUploadTarget({
      activeBaseId: base,
      versionRoot: versionRoot.value,
      versionBase: versionBase.value,
      title: title.value,
      file: selectedFile,
      docs: docs.value,
    });
    if (!check.valid) throw new Error(check.error);
    const base64 = await readKnowledgeFileBase64(selectedFile);
    if (!valid() || mutStamp !== mutationEpoch || props.activeBaseId !== base) return;
    await api('/knowledge/bases/' + pathId(base) + '/documents', {
      method: 'POST',
      body: {
        rootId: check.rootId,
        title: check.title,
        filename: selectedFile.name,
        contentType: check.contentType,
        base64,
      },
    });
    if (!valid() || mutStamp !== mutationEpoch || props.activeBaseId !== base) return;
    resetUploadFields(true);
    await loadDocs();
    if (valid() && mutStamp === mutationEpoch && props.activeBaseId === base) {
      notify('文档已上传');
    }
  } catch (err) {
    if (valid() && mutStamp === mutationEpoch) notify((err as Error).message);
  } finally {
    if (mutStamp === mutationEpoch) setLocalBusy(false);
  }
}

async function runAction(doc: KnowledgeDocumentRow, operation: 'index' | 'publish' | 'withdraw') {
  if (props.preview || isBusy.value || !props.canManage || !doc?.id) return;
  const valid = scope.capture();
  const mutStamp = ++mutationEpoch;
  const base = props.activeBaseId;
  setLocalBusy(true);
  try {
    await api('/knowledge/documents/' + pathId(doc.id) + '/' + operation, { method: 'POST' });
    if (!valid() || mutStamp !== mutationEpoch || props.activeBaseId !== base) return;
    await loadDocs();
    if (valid() && mutStamp === mutationEpoch && props.activeBaseId === base) {
      notify('操作成功');
    }
  } catch (err) {
    if (valid() && mutStamp === mutationEpoch) notify((err as Error).message);
  } finally {
    if (mutStamp === mutationEpoch) setLocalBusy(false);
  }
}

function onEscapeUpload() {
  if (!isBusy.value) resetUploadFields(true);
}
</script>

<template>
  <div v-if="canManage && (newBase || uploading)" class="ops-grid kb-forms">
    <slot name="base-form" />
    <form
      v-if="uploading"
      class="ops-card ops-sideform"
      @submit.prevent="submitUpload"
      @keydown.escape.stop="onEscapeUpload"
    >
      <h2>{{ versionRoot ? '上传新版本' : '上传文档' }}</h2>
      <label class="field-label" for="knowledge-field-3">文档标题</label>
      <input id="knowledge-field-3" v-model="title" class="admin-input" maxlength="120" required />
      <label class="field-label" for="knowledge-field-4"
        >支持 TXT、Markdown、文本 PDF（不超过 2MB）</label
      >
      <input
        id="knowledge-field-4"
        :key="fileVersion"
        class="admin-input"
        type="file"
        accept=".txt,.md,.pdf"
        required
        @change="chooseFile"
      />
      <button class="teal-button" type="submit" :disabled="isBusy || preview || !file">
        上传并索引
      </button>
    </form>
  </div>

  <div class="knowledge-layout">
    <slot name="base-list" />

    <section class="ops-card kb-docs">
      <div class="ops-card-header">
        <h2>{{ baseName || '文档' }}</h2>
        <div>
          <span>{{ docInfo.total }} 项</span>
          <button
            class="outline-button small"
            type="button"
            :disabled="isBusy || loadingDocs || !activeBaseId"
            aria-label="刷新文档列表"
            @click="loadDocs"
          >
            <Icon name="refresh" :size="14" />刷新
          </button>
        </div>
      </div>

      <StatusPanel v-if="loadingDocs" state="loading" message="正在加载文档…" />
      <StatusPanel
        v-else-if="docError"
        state="error"
        :message="docError"
        action-label="重新加载"
        :busy="loadingDocs || isBusy"
        @retry="loadDocs"
      />
      <StatusPanel
        v-else-if="!docs.length"
        state="empty"
        :message="activeBaseId ? '暂无文档' : '暂无可用知识库'"
      />
      <template v-else>
        <div
          v-for="d in docs"
          :key="d.id"
          class="kb-doc"
          :class="{ active: selected?.id === d.id }"
        >
          <button type="button" class="kb-doc-main" @click="readDoc(d)">
            <span class="mini-icon"><Icon name="clipboard" /></span>
            <span class="kb-doc-copy">
              <strong class="kb-doc-title">{{ d.title }}</strong>
              <small class="kb-doc-sub"
                >v{{ d.version }} · {{ knowledgeIndexStatusLabel(d.indexStatus) }} ·
                {{ dateTime(d.createdAt) }}</small
              >
            </span>
          </button>
          <div class="kb-doc-controls">
            <div class="kb-doc-badges">
              <span
                v-if="d.indexStatus && d.indexStatus !== 'READY'"
                class="status-tag"
                :class="resolveKnowledgeIndexStatusTone(d.indexStatus)"
              >
                {{ knowledgeIndexStatusLabel(d.indexStatus) }}
              </span>
              <span class="status-tag" :class="resolveKnowledgeDocStatusTone(d.status)">
                {{ knowledgeStatusLabel(d.status) }}
              </span>
            </div>
            <span v-if="canManage" class="kb-doc-actions">
              <button
                type="button"
                :disabled="isBusy || preview"
                title="上传新版本"
                aria-label="上传新版本"
                @click="startNewVersion(d)"
              >
                <Icon name="plus" :size="15" />
              </button>
              <button
                type="button"
                :disabled="isBusy || preview"
                :title="d.indexStatus === 'FAILED' ? '重试索引' : '重建索引'"
                aria-label="重建索引"
                @click="runAction(d, 'index')"
              >
                <Icon name="refresh" :size="15" />
              </button>
              <button
                type="button"
                :disabled="isBusy || preview || !canPublishKnowledgeDoc(d)"
                title="发布"
                aria-label="发布文档"
                @click="runAction(d, 'publish')"
              >
                <Icon name="check" :size="15" />
              </button>
              <button
                type="button"
                :disabled="isBusy || preview || !canWithdrawKnowledgeDoc(d)"
                title="撤回"
                aria-label="撤回文档"
                @click="runAction(d, 'withdraw')"
              >
                <Icon name="x" :size="15" />
              </button>
            </span>
          </div>
        </div>
      </template>

      <UiPagination
        v-if="!preview && !docError && docInfo.total > 0"
        :page="docPage"
        :has-next="docInfo.hasNext"
        :busy="loadingDocs || isBusy"
        @previous="docPage--"
        @next="docPage++"
      >
        {{ docInfo.total }} 项
      </UiPagination>
    </section>

    <section
      class="ops-card kb-preview"
      @keydown.escape.stop="selected ? ((selected = null), (text = '')) : undefined"
    >
      <div class="ops-card-header">
        <h2>文档预览</h2>
        <button
          v-if="selected"
          type="button"
          aria-label="关闭"
          @click="
            selected = null;
            text = '';
          "
        >
          <Icon name="x" :size="18" />
        </button>
      </div>
      <template v-if="selected">
        <div class="kb-title">
          <Icon name="book" :size="22" /><strong>{{ selected.title }}</strong>
        </div>
        <div class="inspector-row">
          <span>版本</span><strong>v{{ selected.version }}</strong>
        </div>
        <div class="inspector-row">
          <span>索引</span>
          <strong>{{ knowledgeIndexStatusLabel(selected.indexStatus) }}</strong>
        </div>
        <div class="inspector-row">
          <span>状态</span><strong>{{ knowledgeStatusLabel(selected.status) }}</strong>
        </div>
        <p v-if="selected.error" class="inline-error">{{ selected.error }}</p>
        <div v-if="canManage && selected.indexStatus === 'FAILED'" class="head-actions">
          <button
            type="button"
            class="outline-button small"
            :disabled="isBusy || preview"
            @click="runAction(selected, 'index')"
          >
            <Icon name="refresh" :size="14" />重试索引
          </button>
        </div>
        <StatusPanel v-if="loadingContent" state="loading" message="正在加载正文…" />
        <pre v-else class="document-preview">{{ text || '该版本暂无可显示的正文' }}</pre>
      </template>
      <StatusPanel v-else state="empty" message="选择文档查看" />
    </section>
  </div>
</template>
