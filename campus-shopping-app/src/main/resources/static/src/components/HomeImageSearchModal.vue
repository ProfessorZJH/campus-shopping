<script lang="ts">
export interface ImageSearchMatchedProduct {
  productId: string;
  merchantId?: string;
  merchantName?: string;
  merchantStoreName?: string;
  title: string;
  categoryCode?: string;
  imageUrl?: string;
  status?: string;
  skus?: Array<{
    skuId: string;
    specKey: string;
    priceCent: number;
    status: string;
    available: number;
  }>;
}

export interface ImageSearchApiResponse {
  mode: 'VISION_LLM' | 'LOCAL_FALLBACK' | string;
  recognizedName: string;
  recognizedCategory: string;
  keywords: string[];
  summary: string;
  warning: string;
  products: ImageSearchMatchedProduct[];
}

export const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
export const MAX_IMAGE_SEARCH_BYTES = 2_000_000;

export function validateImageSearchFile(
  file: { type?: string; size?: number } | null | undefined,
): {
  valid: boolean;
  error: string;
} {
  if (!file) return { valid: false, error: '请选择一张商品图片' };
  const type = String(file.type || '').toLowerCase();
  if (type && !ALLOWED_IMAGE_MIMES.includes(type)) {
    return { valid: false, error: '仅支持 JPG、PNG、WebP 或 GIF 格式的图片' };
  }
  const size = Number(file.size || 0);
  if (size <= 0 || size > MAX_IMAGE_SEARCH_BYTES) {
    return { valid: false, error: '图片大小不能超过 2MB' };
  }
  return { valid: true, error: '' };
}
</script>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, type Directive } from 'vue';
import ProductImage from './ProductImage.vue';
import { api } from '../services/api.js';
import { modal } from '../services/modal.js';
import { pathId } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { available, go, money, notify, skuOf, store } from '../services/store.js';

const vModal: Directive<HTMLElement, () => void> = modal;

const props = withDefaults(
  defineProps<{
    merchantId?: string;
    preview?: boolean;
  }>(),
  {
    merchantId: '',
    preview: false,
  },
);

const emit = defineEmits<{
  close: [];
  'apply-keyword': [keyword: string];
  'open-detail': [product: ImageSearchMatchedProduct];
  'open-login': [];
  'cart-added': [];
}>();

const scope = requestScope();
const fileInputEl = ref<HTMLInputElement | null>(null);
const previewDataUrl = ref('');
const rawBase64 = ref('');
const filename = ref('');
const contentType = ref('');
const hint = ref('');
const dragging = ref(false);
const searching = ref(false);
const quickAddingId = ref('');
const error = ref('');
const result = ref<ImageSearchApiResponse | null>(null);

function closeModal() {
  if (!searching.value) emit('close');
}

function readImageFile(file: File | null | undefined) {
  const check = validateImageSearchFile(file);
  if (!check.valid || !file) {
    error.value = check.error;
    return;
  }
  // 替换待识图文件时立即中止在途识别请求，避免旧图片结果晚到覆盖新图片视图。
  scope.begin();
  searching.value = false;
  error.value = '';
  result.value = null;
  filename.value = file.name || 'upload.png';
  contentType.value = file.type || 'image/png';
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || '');
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx < 0) {
      error.value = '图片读取失败，请重试';
      return;
    }
    previewDataUrl.value = dataUrl;
    rawBase64.value = dataUrl.slice(commaIdx + 1);
  };
  reader.onerror = () => {
    error.value = '图片读取失败，请重试';
  };
  reader.readAsDataURL(file);
}

function onFileChange(event: Event) {
  const target = event.target as HTMLInputElement | null;
  const file = target?.files?.[0];
  if (file) readImageFile(file);
  if (target) target.value = '';
}

function onDrop(event: DragEvent) {
  dragging.value = false;
  const file = event.dataTransfer?.files?.[0];
  if (file) readImageFile(file);
}

function onPaste(event: ClipboardEvent) {
  const items = event.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) {
        readImageFile(file);
        break;
      }
    }
  }
}

async function runImageSearch() {
  if (searching.value) return;
  if (!rawBase64.value) {
    error.value = '请先上传或粘贴一张商品图片';
    return;
  }
  if (!props.preview && !store.user) {
    notify('请先登录后使用以图搜商品');
    emit('open-login');
    return;
  }
  error.value = '';
  searching.value = true;
  const req = scope.begin();
  try {
    if (props.preview) {
      const matched = (store.products as ImageSearchMatchedProduct[]).slice(0, 4);
      result.value = {
        mode: 'LOCAL_FALLBACK',
        recognizedName: hint.value.trim() || '校园现货饮品',
        recognizedCategory: 'drink',
        keywords: ['冰饮', '现货自提', '校园精选'],
        summary:
          '设计预览模式：展示本地示例匹配商品，真实模式将调用 Gemini 多模态识图并实时核验库存',
        warning: '设计预览模式下不发起远端视觉调用',
        products: matched,
      };
      return;
    }
    const res = (await api('/ai/image-search', {
      method: 'POST',
      body: {
        filename: filename.value,
        contentType: contentType.value,
        base64: rawBase64.value,
        hint: hint.value.trim(),
        merchantId: props.merchantId || undefined,
        limit: 8,
      },
      signal: req.signal,
    })) as ImageSearchApiResponse;
    if (!req.current()) return;
    result.value = res;
  } catch (err: unknown) {
    if (!req.current()) return;
    const e = err as { status?: number; message?: string };
    if (e?.status === 401) {
      error.value = '请先登录后再使用以图搜商品';
      emit('open-login');
    } else {
      error.value = e?.message || '以图搜商品失败，请稍后重试';
    }
  } finally {
    if (req.current()) searching.value = false;
  }
}

async function quickAddMatched(p: ImageSearchMatchedProduct) {
  if (props.preview) {
    emit('open-detail', p);
    return;
  }
  const activeSkus = (p.skus || []).filter((s) => s.status === 'ACTIVE' && Number(s.available) > 0);
  if (activeSkus.length !== 1) {
    emit('open-detail', p);
    return;
  }
  if (quickAddingId.value) return;
  const targetSku = activeSkus[0];
  const valid = scope.capture();
  quickAddingId.value = p.productId;
  try {
    await api('/cart', { method: 'POST', body: { skuId: targetSku.skuId, quantity: 1 } });
    if (!valid()) return;
    store.cartCount = Number(store.cartCount || 0) + 1;
    notify('已加入购物车');
    emit('cart-added');
  } catch (err: unknown) {
    const e = err as { message?: string };
    if (valid()) notify(e?.message || '加购失败');
  } finally {
    if (valid()) quickAddingId.value = '';
  }
}

function minPriceCent(p: ImageSearchMatchedProduct): number {
  const active = (p.skus || []).filter((s) => s.status === 'ACTIVE');
  const pool = active.length ? active : p.skus || [];
  if (!pool.length) return 0;
  return Math.min(...pool.map((s) => Number(s.priceCent || 0)));
}

function pickKeyword(kw: string) {
  emit('apply-keyword', kw);
  emit('close');
}

function openProductPage(p: ImageSearchMatchedProduct) {
  emit('close');
  go('/product/' + pathId(p.productId));
}

onMounted(() => {
  if (typeof window !== 'undefined') {
    window.addEventListener('paste', onPaste);
  }
});

onUnmounted(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('paste', onPaste);
  }
});
</script>

<template>
  <div v-modal="closeModal" class="ui-overlay" @click.self="closeModal">
    <div class="image-search-modal" role="dialog" aria-modal="true" aria-label="以图搜商品">
      <div class="image-search-head">
        <div class="image-search-title-wrap">
          <Icon name="camera" :size="18" class="image-search-head-icon" />
          <div>
            <h3>以图搜商品</h3>
            <small>上传或粘贴商品照片（支持 Ctrl+V），AI 识别后在当前校内现货中实时匹配</small>
          </div>
        </div>
        <button type="button" class="sheet-close" aria-label="关闭" @click="closeModal">
          <Icon name="x" :size="18" />
        </button>
      </div>

      <div
        class="image-dropzone"
        :class="{ 'is-dragging': dragging, 'has-preview': Boolean(previewDataUrl) }"
        @dragover.prevent="dragging = true"
        @dragleave.prevent="dragging = false"
        @drop.prevent="onDrop"
        @click="fileInputEl?.click()"
      >
        <input
          ref="fileInputEl"
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif"
          class="sr-only-input"
          @change="onFileChange"
        />
        <template v-if="previewDataUrl">
          <img class="image-drop-preview" :src="previewDataUrl" alt="待识别商品图片" />
          <div class="image-drop-meta">
            <strong>{{ filename }}</strong>
            <span>点击重新选择，或直接按 Ctrl+V 粘贴新图片</span>
          </div>
        </template>
        <template v-else>
          <Icon name="upload" :size="26" class="image-drop-icon" />
          <strong>点击选择图片，或拖拽 / Ctrl+V 粘贴商品照片</strong>
          <small>支持 JPG、PNG、WebP、GIF，单张不超过 2MB</small>
        </template>
      </div>

      <form class="image-search-bar" @submit.prevent="runImageSearch">
        <input
          v-model="hint"
          type="text"
          maxlength="200"
          placeholder="可选补充需求：例如“要无糖的”“20元以内”“买2瓶”…"
          aria-label="补充搜索要求"
        />
        <button type="submit" class="image-search-submit" :disabled="searching || !rawBase64">
          <Icon name="sparkles" :size="14" />
          <span>{{ searching ? '正在识图匹配…' : '开始以图搜同款' }}</span>
        </button>
      </form>

      <div v-if="error" class="inline-error" role="alert">
        <Icon name="alert" :size="15" />{{ error }}
      </div>

      <section v-if="result" class="image-search-result" aria-label="识图匹配结果">
        <div class="image-recognition-banner">
          <div class="image-recognition-top">
            <span class="image-mode-pill" :class="{ 'is-vision': result.mode === 'VISION_LLM' }">
              {{ result.mode === 'VISION_LLM' ? '多模态视觉识别' : '本地特征匹配' }}
            </span>
            <strong>识别结果：{{ result.recognizedName }}</strong>
          </div>
          <p v-if="result.summary">{{ result.summary }}</p>
          <div v-if="result.keywords?.length" class="image-keyword-row">
            <button
              v-for="kw in result.keywords"
              :key="kw"
              type="button"
              class="image-keyword-chip"
              @click="pickKeyword(kw)"
            >
              搜「{{ kw }}」
            </button>
          </div>
          <p v-if="result.warning" class="image-warning-note">
            <Icon name="info" :size="13" />{{ result.warning }}
          </p>
        </div>

        <div v-if="!result.products?.length" class="image-empty-matches">
          校内当前在售目录暂无完全匹配的现货，可点击上方关键词扩大搜索范围。
        </div>

        <div v-else class="image-match-grid">
          <article
            v-for="item in result.products"
            :key="item.productId"
            class="image-match-card"
            @click="openProductPage(item)"
          >
            <div class="image-match-photo">
              <ProductImage :src="item.imageUrl" :alt="item.title" />
              <span v-if="available(item) <= 0" class="image-match-soldout">已售罄</span>
            </div>
            <div class="image-match-body">
              <strong>{{ item.title }}</strong>
              <small
                >{{ item.merchantStoreName || item.merchantName || '校内门店' }} ·
                {{ skuOf(item)?.specKey || '标准装' }}</small
              >
              <div class="image-match-foot">
                <b>{{ money(minPriceCent(item)) }}</b>
                <button
                  type="button"
                  class="image-match-add"
                  :disabled="available(item) <= 0 || quickAddingId === item.productId"
                  @click.stop="quickAddMatched(item)"
                >
                  {{
                    available(item) <= 0
                      ? '已售罄'
                      : (item.skus || []).filter(
                            (s) => s.status === 'ACTIVE' && Number(s.available) > 0,
                          ).length > 1
                        ? '选规格'
                        : '+ 加购'
                  }}
                </button>
              </div>
            </div>
          </article>
        </div>
      </section>
    </div>
  </div>
</template>
