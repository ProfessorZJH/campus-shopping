import { reactive } from 'vue';
import { DEMO_MERCHANTS, DEMO_CATEGORIES, DEMO_PRODUCTS, DEMO_STOCKS } from './demo.js';
import { api, query, resetCsrf, warmCsrf, onUnauthorized, setIdentityGuard } from './api.js';
import {
  formatErrorWithTrace,
  isAccountDisabledError,
  isForbiddenError,
  isUnauthenticatedError,
} from './api-error.js';
import { clearAllPickupCache, clearUserPickupCache } from './offline-pickup-cache-keys.js';
import { createFavoritesSync } from './favorites-store.ts';
import { realtimeHub } from './realtime-hub.ts';
export const preview =
  window.__CAMPUS_TEST_DEMO__ === true ||
  (typeof document !== 'undefined' && document.documentElement?.dataset?.demoEntry === '1') ||
  new URLSearchParams(location.search).get('demo') === '1';
export const store = reactive({
  preview,
  route: window.__CAMPUS_TEST_ROUTE__ || location.hash.replace(/^#/, '') || '/',
  products: [],
  merchants: [],
  categories: [],
  stocks: [],
  user: null,
  identityVersion: 0,
  workspace: null,
  merchantId: '',
  loading: false,
  error: '',
  toast: '',
  cartCount: 0,
  messages: [],
  conversationId: '',
  proposal: null,
  photo: null,
  reloadId: 0,
  homeResetVersion: 0,
  favoriteIds: null,
  publicPage: { page: 1, size: 20, total: 0, hasNext: false },
  merchantPage: { page: 1, size: 9, total: 0, hasNext: false },
});
export const money = (cent) => '¥' + (Number(cent || 0) / 100).toFixed(2).replace(/\.00$/, '');
export const skuOf = (p) => p?.skus?.find((s) => s.status === 'ACTIVE') || p?.skus?.[0] || {};
export const available = (p) =>
  p?.skus?.filter((s) => s.status === 'ACTIVE').reduce((n, s) => n + Number(s.available || 0), 0) ||
  0;
export const shopName = (id) =>
  store.merchants.find((m) => m.merchantId === id)?.name || '校内商户';
let toastTimer;
let merchantEpoch = 0,
  sessionEpoch = 0,
  publicEpoch = 0,
  baseEpoch = 0;
let authMePromise = null,
  authMeEpoch = -1;
const actorId = (user) => user?.userId || user?.id || user?.username || '';
function hasSessionResidue() {
  return Boolean(
    store.user ||
    store.workspace ||
    store.merchantId ||
    store.conversationId ||
    store.messages.length ||
    store.proposal ||
    store.photo ||
    store.cartCount ||
    store.favoriteIds !== null,
  );
}
function fetchSessionUser(stamp) {
  if (authMePromise && authMeEpoch === stamp) return authMePromise;
  authMeEpoch = stamp;
  const pending = api('/auth/me').finally(() => {
    if (authMePromise === pending) {
      authMePromise = null;
      authMeEpoch = -1;
    }
  });
  authMePromise = pending;
  return pending;
}
// 身份和商户发生切换后，任何已发出的旧请求都不得回写新上下文。
export function replaceSession(user) {
  const nextUser = user || null;
  const previousActor = actorId(store.user);
  const nextActor = actorId(nextUser);
  const purgeCatalog =
    !nextUser ||
    Boolean(store.workspace) ||
    (Boolean(previousActor) && previousActor !== nextActor);
  if (!nextUser) {
    if (previousActor) clearUserPickupCache(previousActor);
    clearAllPickupCache();
  } else if (previousActor && previousActor !== nextActor) {
    clearUserPickupCache(previousActor);
  }
  resetCsrf();
  authMePromise = null;
  authMeEpoch = -1;
  ++store.identityVersion;
  ++sessionEpoch;
  ++baseEpoch;
  ++merchantEpoch;
  ++publicEpoch;
  store.user = nextUser;
  store.workspace = null;
  store.merchantId = '';
  if (purgeCatalog) {
    store.products = [];
    store.merchants = [];
    store.publicPage = { page: 1, size: 20, total: 0, hasNext: false };
  }
  store.stocks = [];
  store.conversationId = '';
  store.messages = [];
  store.proposal = null;
  store.cartCount = 0;
  store.photo = null;
  store.loading = false;
  store.error = '';
  store.toast = '';
  store.favoriteIds = null;
  clearTimeout(toastTimer);
  toastTimer = undefined;
  store.merchantPage = { page: 1, size: 9, total: 0, hasNext: false };
  if (previousActor && previousActor !== nextActor) {
    favoritesSync.broadcastClear(previousActor);
  }
  realtimeHub.resetIdentity();
  if (nextUser && !preview) warmCsrf();
}
function applyFavoriteLocal(productId, favorited) {
  if (!productId) return;
  const current = Array.isArray(store.favoriteIds) ? store.favoriteIds : [];
  if (favorited) {
    if (!current.includes(productId)) store.favoriteIds = [productId, ...current];
  } else {
    store.favoriteIds = current.filter((id) => id !== productId);
  }
}
const favoritesSync = createFavoritesSync({
  getActorId: () => actorId(store.user),
  onToggle: (productId, favorited) => applyFavoriteLocal(productId, favorited),
  onReplace: (ids) => {
    store.favoriteIds = [...new Set(ids)];
  },
  onClear: () => {
    store.favoriteIds = null;
  },
});
export function setFavoriteIds(ids) {
  const unique = Array.isArray(ids) ? [...new Set(ids)] : [];
  store.favoriteIds = unique;
  const actor = actorId(store.user);
  if (actor) favoritesSync.broadcastReplace(actor, unique);
}
export function updateFavoriteId(productId, favorited) {
  if (!productId) return;
  applyFavoriteLocal(productId, favorited);
  const actor = actorId(store.user);
  if (actor) favoritesSync.broadcastToggle(actor, productId, Boolean(favorited));
}
function clearUnauthorizedSession() {
  if (hasSessionResidue()) replaceSession(null);
  else clearAllPickupCache();
}
onUnauthorized(() => {
  clearUnauthorizedSession();
});
setIdentityGuard({
  currentActor: () => actorId(store.user),
  onMismatch: (liveUser) => {
    replaceSession(liveUser || null);
    notify(
      liveUser ? '检测到其他标签页已切换账号，请重新确认后再操作' : '登录状态已失效，请重新登录',
    );
  },
});
export function switchMerchantContext(id) {
  if (id === store.merchantId) return;
  ++merchantEpoch;
  store.merchantId = id;
  store.products = [];
  store.stocks = [];
  store.merchantPage = { page: 1, size: 9, total: 0, hasNext: false };
  store.error = '';
}
export function invalidateMerchantSearch() {
  ++merchantEpoch;
}
export function beginPublicSearch() {
  return ++publicEpoch;
}
export function publicSearchCurrent(stamp) {
  return stamp === publicEpoch;
}

export function notify(message) {
  store.toast = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (store.toast = ''), 3200);
}
export function go(path) {
  const target = path || '/';
  if (target === '/' && (store.route.split('?')[0] === '/' || location.hash.startsWith('#/?'))) {
    store.homeResetVersion = (store.homeResetVersion || 0) + 1;
  }
  location.hash = target;
}
export function setRoute() {
  const next = location.hash.replace(/^#/, '') || '/';
  if (next !== store.route) {
    ++publicEpoch;
    ++merchantEpoch;
    store.loading = false;
  }
  if (next === '/' && store.route.split('?')[0] === '/') {
    store.homeResetVersion = (store.homeResetVersion || 0) + 1;
  }
  store.route = next;
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
}
export async function loadPublic({ signal, skipProducts = false } = {}) {
  const stamp = skipProducts ? publicEpoch : ++publicEpoch,
    baseStamp = ++baseEpoch;
  if (!skipProducts) {
    store.error = '';
    store.loading = true;
  }
  if (preview) {
    store.products = DEMO_PRODUCTS.filter((p) => p.status === 'PUBLISHED');
    store.merchants = DEMO_MERCHANTS;
    store.categories = DEMO_CATEGORIES;
    store.publicPage = { page: 1, size: 20, total: store.products.length, hasNext: false };
    store.loading = false;
    return;
  }
  try {
    const tasks = [
      api('/merchants/public/page' + query({ page: 1, size: 50 }), { signal }).then((result) => {
        if (baseStamp === baseEpoch) store.merchants = result?.items || [];
        return result;
      }),
      api('/categories', { signal }).then((result) => {
        if (baseStamp === baseEpoch) store.categories = result || [];
        return result;
      }),
    ];
    if (!skipProducts) {
      tasks.push(api('/products/page' + query({ page: 1, size: 20 }), { signal }));
    }
    const [merchants, categories, products] = await Promise.all(tasks);
    if (skipProducts) return;
    if (!publicSearchCurrent(stamp)) return;
    store.merchants = merchants?.items || [];
    store.categories = categories || [];
    store.products = products?.items || [];
    store.publicPage = {
      page: products?.page || 1,
      size: products?.size || 20,
      total: products?.total || 0,
      hasNext: !!products?.hasNext,
    };
  } catch (err) {
    if (!skipProducts && publicSearchCurrent(stamp)) {
      store.error = formatErrorWithTrace(err);
      store.products = [];
    }
  } finally {
    if (!skipProducts && publicSearchCurrent(stamp)) store.loading = false;
  }
}
export async function loadMerchant({
  page = 1,
  size = 9,
  q = '',
  category = '',
  status = '',
  sort = 'NEWEST',
  contextOnly = false,
  signal,
} = {}) {
  // 同一页面可以有并发请求；只允许最近一次、当前登录主体与当前商户提交结果。
  const stamp = ++merchantEpoch,
    authStamp = sessionEpoch;
  const requested = store.merchantId,
    originalActor = actorId(store.user);
  let target = requested;
  const current = () =>
    stamp === merchantEpoch &&
    authStamp === sessionEpoch &&
    store.route.startsWith('/merchant') &&
    store.merchantId === requested &&
    actorId(store.user) === originalActor;
  if (!['PUBLISHED', 'DRAFT', 'UNPUBLISHED', 'LOW_STOCK'].includes(status)) status = '';
  store.error = '';
  store.loading = true;
  if (preview) {
    store.products = DEMO_PRODUCTS.filter((p) => p.merchantId === 'preview-m1');
    store.stocks = DEMO_STOCKS;
    store.merchantPage = { page: 1, size: 9, total: store.products.length, hasNext: false };
    store.categories = DEMO_CATEGORIES;
    store.merchants = DEMO_MERCHANTS;
    store.merchantId = 'preview-m1';
    store.workspace = {
      merchants: DEMO_MERCHANTS.slice(0, 1),
      memberships: [{ merchantId: 'preview-m1', role: 'OWNER', status: 'ACTIVE' }],
    };
    store.user = { displayName: '演示店长' };
    store.loading = false;
    return;
  }
  try {
    const [user, workspace, categories] =
      store.workspace && store.user && !contextOnly
        ? [store.user, store.workspace, store.categories]
        : await Promise.all([
            store.user ? Promise.resolve(store.user) : fetchSessionUser(authStamp),
            api('/workspace'),
            api('/categories'),
          ]);
    if (!current()) return;
    // 访问权限由服务端 workspace 决定，客户端只确定展示哪一个已授权商户。
    const options = workspace?.merchants || [];
    const next =
      options.find((m) => m.merchantId === requested)?.merchantId || options[0]?.merchantId || '';
    store.user = user;
    if (user) warmCsrf();
    store.workspace = workspace;
    store.categories = categories || [];
    store.merchants = options;
    store.merchantId = next;
    target = next;
    if (!next) {
      store.products = [];
      store.stocks = [];
      store.error = '当前账号没有商户权限';
      return;
    }
    if (contextOnly) return;
    const id = encodeURIComponent(next),
      permissions = workspace?.merchantPermissions?.[next] || [];
    const read = (path) => api(path, { signal });
    const [products, stocks] = await Promise.all([
      permissions.includes('product.read')
        ? read(`/merchants/${id}/products/page` + query({ page, size, q, category, status, sort }))
        : Promise.resolve({ items: [], page: 1, size, total: 0, hasNext: false }),
      permissions.includes('stock.read') && !contextOnly
        ? read(`/merchants/${id}/stocks/page` + query({ page: 1, size: 100 }))
        : Promise.resolve({ items: [] }),
    ]);
    if (
      stamp !== merchantEpoch ||
      authStamp !== sessionEpoch ||
      !store.route.startsWith('/merchant') ||
      store.merchantId !== next ||
      actorId(store.user) !== actorId(user)
    )
      return;
    store.products = products?.items || [];
    store.merchantPage = {
      page: products?.page || 1,
      size: products?.size || size,
      total: products?.total || 0,
      hasNext: !!products?.hasNext,
    };
    store.stocks = stocks?.items || [];
  } catch (err) {
    if (
      stamp === merchantEpoch &&
      authStamp === sessionEpoch &&
      store.route.startsWith('/merchant') &&
      store.merchantId === target
    ) {
      if (isUnauthenticatedError(err)) {
        store.error = '请先在现有站点登录商户账号';
      } else if (isAccountDisabledError(err)) {
        store.error = err?.message || '当前账号已停用，请联系管理员处理';
      } else if (isForbiddenError(err)) {
        store.error = err?.message || '当前账号无权执行此操作';
      } else {
        store.error = formatErrorWithTrace(err);
      }
      store.products = [];
      store.stocks = [];
    }
  } finally {
    if (stamp === merchantEpoch && authStamp === sessionEpoch) store.loading = false;
  }
}
export async function loadSession() {
  if (preview) return;
  const stamp = sessionEpoch,
    original = actorId(store.user);
  try {
    const user = await fetchSessionUser(stamp);
    if (stamp === sessionEpoch && actorId(store.user) === original) {
      if (!user) {
        if (hasSessionResidue()) replaceSession(null);
        else clearAllPickupCache();
        return;
      }
      const next = actorId(user);
      if (original && next && original !== next) {
        replaceSession(user);
        return;
      }
      store.user = user;
      if (user) warmCsrf();
    }
  } catch (err) {
    if (!isUnauthenticatedError(err) && !isAccountDisabledError(err)) throw err;
    if (
      stamp === sessionEpoch &&
      actorId(store.user) === original &&
      (isUnauthenticatedError(err) || isAccountDisabledError(err))
    ) {
      clearUnauthorizedSession();
    }
  }
}
/** Workspace permissions are a display hint only; every Java write endpoint rechecks current DB state. */
export function hasPermission(code, merchantId = store.merchantId) {
  return preview || !!store.workspace?.merchantPermissions?.[merchantId]?.includes(code);
}
export function isOwner() {
  return (
    preview ||
    !!store.workspace?.memberships?.some(
      (m) =>
        m.merchantId === store.merchantId &&
        m.role === 'OWNER' &&
        m.status === 'ACTIVE' &&
        (!m.userId || !store.user?.userId || m.userId === store.user.userId),
    )
  );
}
export function previewGuard() {
  if (!preview) return false;
  notify('设计预览：不会修改服务器数据');
  return true;
}
