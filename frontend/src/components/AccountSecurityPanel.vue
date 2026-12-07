<script lang="ts">
import { invitationIsExpired } from '../services/page-utils.js';

export interface AccountUserView {
  userId?: string;
  username?: string;
  displayName?: string;
  status?: string;
}

export interface WorkspaceMerchantEntry {
  merchantId: string;
  name?: string;
}

export interface AccountWorkspaceView {
  platformAdmin?: boolean;
  merchants?: WorkspaceMerchantEntry[];
}

export interface AccountInvitationView {
  id: string;
  merchantId: string;
  merchantName?: string;
  status: string;
  expiresAt?: string | null;
}

export interface AccountShelfProductView {
  productId: string;
  title: string;
  imageUrl?: string;
  skus?: { skuId?: string; priceCent?: number; status?: string }[];
}

export interface PasswordChangeDraft {
  open: boolean;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  error: string;
}

export interface WorkspaceEntryLink {
  key: 'merchant' | 'admin';
  path: '/merchant' | '/admin';
  icon: 'store' | 'shield';
  title: string;
  subtitle: string;
}

export const MAX_PASSWORD_UTF8_BYTES = 72;

export function createEmptySecurityDraft(): PasswordChangeDraft {
  return {
    open: false,
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
    error: '',
  };
}

export function resolveAccountProfileSummary(
  user?: AccountUserView | null,
  preview = false,
): {
  heading: string;
  subtitle: string;
  authenticated: boolean;
  showLoginAction: boolean;
  canChangePassword: boolean;
  statusLabel: string;
} {
  const authenticated = Boolean(user);
  const statusLabel =
    user?.status === 'DISABLED' ? '账号已停用' : user?.status === 'ACTIVE' ? '账号正常' : '';
  return {
    heading: user?.displayName || '同学你好',
    subtitle: user?.username || '登录后查看订单与收藏',
    authenticated,
    showLoginAction: !authenticated && !preview,
    canChangePassword: authenticated && !preview,
    statusLabel,
  };
}

export function validatePasswordChangeDraft(
  draft: Pick<PasswordChangeDraft, 'currentPassword' | 'newPassword' | 'confirmPassword'>,
): { valid: boolean; error: string } {
  const currentPassword = String(draft.currentPassword || '');
  const newPassword = String(draft.newPassword || '');
  const confirmPassword = String(draft.confirmPassword || '');
  if (!currentPassword) {
    return { valid: false, error: '请输入当前密码' };
  }
  if (
    newPassword.length < 8 ||
    newPassword.length > 64 ||
    new TextEncoder().encode(newPassword).length > MAX_PASSWORD_UTF8_BYTES
  ) {
    return { valid: false, error: '新密码须为8~64字符，且UTF-8编码不超过72字节' };
  }
  if (newPassword === currentPassword) {
    return { valid: false, error: '新密码不能与当前密码相同' };
  }
  if (confirmPassword !== newPassword) {
    return { valid: false, error: '两次输入的新密码不一致' };
  }
  return { valid: true, error: '' };
}

export function computeWorkspaceEntryLinks(
  workspace?: AccountWorkspaceView | null,
  preview = false,
): WorkspaceEntryLink[] {
  const links: WorkspaceEntryLink[] = [];
  if (preview || Boolean(workspace?.merchants?.length)) {
    links.push({
      key: 'merchant',
      path: '/merchant',
      icon: 'store',
      title: '商家后台',
      subtitle: workspace?.merchants?.[0]?.name || '管理商品、库存与订单',
    });
  }
  if (preview || Boolean(workspace?.platformAdmin)) {
    links.push({
      key: 'admin',
      path: '/admin',
      icon: 'shield',
      title: '管理后台',
      subtitle: '入驻审核、商品管理与售后处理',
    });
  }
  return links;
}

export function canAcceptInvitation(
  invitation: AccountInvitationView | null | undefined,
  flags: { preview?: boolean; busy?: boolean; loading?: boolean } = {},
  nowMs = Date.now(),
): boolean {
  if (!invitation || flags.preview || flags.busy || flags.loading) return false;
  return invitation.status === 'PENDING' && !invitationIsExpired(invitation, nowMs);
}

export function countActionableInvitations(
  invitations: readonly AccountInvitationView[],
  nowMs = Date.now(),
): number {
  if (!Array.isArray(invitations)) return 0;
  return invitations.filter((item) => canAcceptInvitation(item, {}, nowMs)).length;
}

export function shouldClearAccountStateOnIdentitySwitch(
  prevActorId: string,
  nextActorId: string,
  prevIdentityVersion: number,
  nextIdentityVersion: number,
): boolean {
  return prevIdentityVersion !== nextIdentityVersion || prevActorId !== nextActorId;
}
</script>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import ProductImage from './ProductImage.vue';
import UiPagination from './UiPagination.vue';
import { api, resetCsrf } from '../services/api.js';
import { invitationStatusLabel, pathId, priceSku } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { go, money, notify, skuOf, store, updateFavoriteId } from '../services/store.js';

interface MerchantLookupItem {
  merchantId: string;
  name?: string;
}

const props = withDefaults(
  defineProps<{
    mode?: 'overview' | 'invitations';
    user?: AccountUserView | null;
    workspace?: AccountWorkspaceView | null;
    invitations?: AccountInvitationView[];
    favorites?: AccountShelfProductView[];
    recentProducts?: AccountShelfProductView[];
    invitePage?: number;
    error?: string;
    busy?: boolean;
    loading?: boolean;
    preview?: boolean;
  }>(),
  {
    mode: 'overview',
    user: null,
    workspace: null,
    invitations: () => [],
    favorites: () => [],
    recentProducts: () => [],
    invitePage: 1,
    error: '',
    busy: false,
    loading: false,
    preview: false,
  },
);

const emit = defineEmits<{
  'open-login': [];
  refresh: [];
  'favorite-removed': [productId: string];
  'update:invitePage': [page: number];
}>();

const scope = requestScope();
const draft = ref<PasswordChangeDraft>(createEmptySecurityDraft());
const shelfTab = ref<'favorites' | 'recent'>('favorites');
const localBusy = ref(false);
let mutationEpoch = 0;

const isBusy = computed(() => props.busy || localBusy.value);
const shelfItems = computed(() =>
  shelfTab.value === 'favorites' ? props.favorites : props.recentProducts,
);

function clearSecurityState() {
  ++mutationEpoch;
  localBusy.value = false;
  shelfTab.value = 'favorites';
  draft.value = createEmptySecurityDraft();
}

watch(
  [() => store.identityVersion, () => props.user?.userId || ''],
  ([nextVer, nextActor], [prevVer, prevActor]) => {
    if (shouldClearAccountStateOnIdentitySwitch(prevActor, nextActor, prevVer, nextVer)) {
      clearSecurityState();
    }
  },
);

onUnmounted(() => {
  ++mutationEpoch;
});

const profile = computed(() => resolveAccountProfileSummary(props.user, props.preview));
const workspaceLinks = computed(() => computeWorkspaceEntryLinks(props.workspace, props.preview));
const actionableInvitations = computed(() => countActionableInvitations(props.invitations));

function togglePasswordPanel() {
  if (isBusy.value) return;
  if (draft.value.open) {
    draft.value = createEmptySecurityDraft();
  } else {
    draft.value = { ...createEmptySecurityDraft(), open: true };
  }
}

function closePasswordPanel() {
  if (!localBusy.value) draft.value = createEmptySecurityDraft();
}

async function submitPasswordChange() {
  if (props.preview || isBusy.value || !props.user) return;
  const check = validatePasswordChangeDraft(draft.value);
  if (!check.valid) {
    draft.value.error = check.error;
    return;
  }
  draft.value.error = '';
  const current = scope.capture();
  const stamp = ++mutationEpoch;
  const actor = props.user.userId || props.user.username || '';
  const payload = {
    currentPassword: draft.value.currentPassword,
    newPassword: draft.value.newPassword,
  };
  const stillCurrent = () =>
    current() &&
    stamp === mutationEpoch &&
    (props.user?.userId || props.user?.username || '') === actor;
  localBusy.value = true;
  try {
    await api('/auth/password', { method: 'POST', body: payload });
    if (!stillCurrent()) return;
    resetCsrf();
    draft.value = createEmptySecurityDraft();
    notify('密码已更新');
  } catch (err) {
    if (stillCurrent()) {
      const status = (err as { status?: number })?.status;
      draft.value.error =
        status === 404
          ? '当前站点暂未开放自助改密接口，请联系管理员'
          : (err as Error).message || '密码修改失败';
    }
  } finally {
    if (stamp === mutationEpoch) localBusy.value = false;
  }
}

async function removeFavorite(product: AccountShelfProductView) {
  if (props.preview || isBusy.value || !product?.productId) return;
  const current = scope.capture();
  const stamp = ++mutationEpoch;
  const actor = props.user?.userId || '';
  const stillCurrent = () =>
    current() && stamp === mutationEpoch && (props.user?.userId || '') === actor;
  localBusy.value = true;
  try {
    await api('/products/' + pathId(product.productId) + '/favorite', { method: 'DELETE' });
    if (!stillCurrent()) return;
    updateFavoriteId(product.productId, false);
    emit('favorite-removed', product.productId);
    notify('已取消收藏');
  } catch (err) {
    if (stillCurrent()) notify((err as Error).message);
  } finally {
    if (stamp === mutationEpoch) localBusy.value = false;
  }
}

async function acceptInvitation(invitation: AccountInvitationView) {
  if (props.preview || isBusy.value || props.loading) return;
  if (!canAcceptInvitation(invitation)) {
    notify('邀请已过期或不可接受');
    return;
  }
  const current = scope.capture();
  const stamp = ++mutationEpoch;
  const actor = (store.user as AccountUserView | null)?.userId || '';
  const stillCurrent = () =>
    current() &&
    stamp === mutationEpoch &&
    ((store.user as AccountUserView | null)?.userId || '') === actor;
  localBusy.value = true;
  try {
    await api('/invitations/' + encodeURIComponent(invitation.id) + '/accept', {
      method: 'POST',
    });
    if (!stillCurrent()) return;
    const latestWorkspace = await api('/workspace').catch(() => null);
    if (!stillCurrent()) return;
    if (latestWorkspace) store.workspace = latestWorkspace;
    notify('邀请已接受');
    emit('refresh');
  } catch (err) {
    if (stillCurrent()) notify((err as Error).message);
  } finally {
    if (stamp === mutationEpoch) localBusy.value = false;
  }
}

function resolveShelfPrice(product: AccountShelfProductView): string {
  const best = (priceSku(product) || skuOf(product)) as { priceCent?: number } | null;
  return money(best?.priceCent);
}

function resolveInvitationMerchantName(invitation: AccountInvitationView): string {
  if (invitation.merchantName) return invitation.merchantName;
  const list = (store.merchants || []) as MerchantLookupItem[];
  return list.find((m) => m.merchantId === invitation.merchantId)?.name || invitation.merchantId;
}
</script>

<template>
  <template v-if="mode === 'overview'">
    <section class="account-profile">
      <div class="profile-avatar"><Icon name="user" :size="26" /></div>
      <div>
        <span class="account-member-pill"> <Icon name="sparkles" :size="12" />校园自提通行证 </span>
        <h1>{{ profile.heading }}</h1>
        <p>{{ profile.subtitle }}</p>
      </div>
      <button
        v-if="profile.showLoginAction"
        type="button"
        class="outline-button"
        @click="emit('open-login')"
      >
        登录 / 注册
      </button>
      <button
        v-else-if="profile.canChangePassword"
        type="button"
        class="outline-button small"
        :aria-expanded="draft.open"
        :disabled="isBusy"
        @click="togglePasswordPanel"
      >
        {{ draft.open ? '收起安全设置' : '修改密码' }}
      </button>
      <span v-if="preview" class="demo-pill">设计预览</span>
    </section>

    <form
      v-if="draft.open && profile.canChangePassword"
      class="account-form detail-card account-security-card"
      aria-label="修改密码"
      @submit.prevent="submitPasswordChange"
      @keydown.escape.stop="closePasswordPanel"
    >
      <div class="account-form-head">
        <h2>修改登录密码</h2>
        <p class="muted-short">密码须为 8~64 位字符（UTF-8 不超过 72 字节）。</p>
      </div>
      <label for="account-current-pwd">
        当前密码
        <input
          id="account-current-pwd"
          v-model="draft.currentPassword"
          type="password"
          autocomplete="current-password"
          required
          maxlength="64"
          placeholder="输入当前密码"
        />
      </label>
      <label for="account-new-pwd">
        新密码
        <input
          id="account-new-pwd"
          v-model="draft.newPassword"
          type="password"
          autocomplete="new-password"
          required
          minlength="8"
          maxlength="64"
          placeholder="输入8~64位新密码"
        />
      </label>
      <label for="account-confirm-pwd">
        确认新密码
        <input
          id="account-confirm-pwd"
          v-model="draft.confirmPassword"
          type="password"
          autocomplete="new-password"
          required
          minlength="8"
          maxlength="64"
          placeholder="再次输入新密码"
        />
      </label>
      <div v-if="draft.error" class="inline-error" role="alert">{{ draft.error }}</div>
      <div class="account-security-actions">
        <button
          type="button"
          class="outline-button"
          :disabled="localBusy"
          @click="closePasswordPanel"
        >
          取消
        </button>
        <button type="submit" class="teal-button" :disabled="isBusy">
          {{ localBusy ? '保存中…' : '保存新密码' }}
        </button>
      </div>
    </form>

    <div class="account-quick">
      <button type="button" @click="go('/orders')">
        <span class="account-quick-icon"><Icon name="order" :size="18" /></span>
        <span>我的订单</span>
      </button>
      <button type="button" @click="go('/cart')">
        <span class="account-quick-icon"><Icon name="cart" :size="18" /></span>
        <span>购物车</span>
      </button>
      <button type="button" @click="go('/apply')">
        <span class="account-quick-icon"><Icon name="store" :size="18" /></span>
        <span>商户入驻</span>
      </button>
      <button type="button" @click="go('/invitations')">
        <span class="account-quick-icon"><Icon name="users" :size="18" /></span>
        <span>邀请</span>
      </button>
    </div>

    <section v-if="user || preview" class="detail-card account-shelf-card">
      <div class="account-shelf-tabs">
        <button
          type="button"
          :class="{ active: shelfTab === 'favorites' }"
          @click="shelfTab = 'favorites'"
        >
          <Icon name="heart" :size="14" /> 收藏 <span>{{ favorites.length }}</span>
        </button>
        <button
          type="button"
          :class="{ active: shelfTab === 'recent' }"
          @click="shelfTab = 'recent'"
        >
          <Icon name="clock" :size="14" /> 足迹 <span>{{ recentProducts.length }}</span>
        </button>
      </div>
      <div v-if="shelfItems.length" class="account-product-grid">
        <article v-for="p in shelfItems" :key="p.productId" class="account-product-card">
          <button
            type="button"
            class="account-product-open"
            @click="go('/product/' + pathId(p.productId))"
          >
            <div class="account-product-photo">
              <ProductImage :src="p.imageUrl" :alt="p.title" />
            </div>
            <div class="account-product-meta">
              <strong>{{ p.title }}</strong>
              <b>{{ resolveShelfPrice(p) }}</b>
            </div>
          </button>
          <button
            v-if="shelfTab === 'favorites' && !preview"
            type="button"
            class="account-fav-remove"
            :disabled="isBusy"
            @click="removeFavorite(p)"
          >
            取消收藏
          </button>
        </article>
      </div>
      <p v-else class="muted-short">
        {{ shelfTab === 'favorites' ? '还没有收藏商品' : '暂无浏览记录' }}
      </p>
    </section>

    <section
      v-if="workspaceLinks.length || actionableInvitations > 0"
      class="account-workspaces detail-card"
    >
      <div class="account-section-head compact">
        <h2>管理入口</h2>
        <button v-if="actionableInvitations > 0" type="button" @click="go('/invitations')">
          待处理邀请 {{ actionableInvitations }} <Icon name="chevronRight" :size="14" />
        </button>
      </div>
      <div v-if="workspaceLinks.length" class="workspace-entry-list">
        <button
          v-for="entry in workspaceLinks"
          :key="entry.key"
          type="button"
          class="workspace-entry-btn"
          @click="go(entry.path)"
        >
          <span class="mini-icon"><Icon :name="entry.icon" :size="18" /></span>
          <div>
            <strong>{{ entry.title }}</strong>
            <small>{{ entry.subtitle }}</small>
          </div>
          <Icon name="chevronRight" :size="16" />
        </button>
      </div>
    </section>
  </template>

  <section v-else class="detail-card">
    <h2>收到的邀请</h2>
    <div v-if="error" class="inline-error">{{ error }}</div>
    <div v-for="i in invitations" :key="i.id" class="invitation-line">
      <div>
        <strong>{{ resolveInvitationMerchantName(i) }}</strong>
        <small>{{ invitationIsExpired(i) ? '已过期' : invitationStatusLabel(i.status) }}</small>
      </div>
      <button
        type="button"
        class="outline-button"
        :disabled="!canAcceptInvitation(i, { preview, busy: isBusy, loading })"
        @click="acceptInvitation(i)"
      >
        接受
      </button>
    </div>
    <div v-if="!loading && !error && !invitations.length" class="mobile-empty">暂无邀请</div>
    <UiPagination
      v-if="!preview && (invitePage > 1 || invitations.length === 20)"
      :page="invitePage"
      :has-next="invitations.length >= 20"
      :busy="loading"
      @previous="emit('update:invitePage', invitePage - 1)"
      @next="emit('update:invitePage', invitePage + 1)"
    />
  </section>
</template>
