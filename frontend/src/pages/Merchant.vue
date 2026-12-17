<script>
import MerchantCreateForm from '../components/MerchantCreateForm.vue';
import MerchantFilterBar from '../components/MerchantFilterBar.vue';
import MerchantProductEditPanel from '../components/MerchantProductEditPanel.vue';
import { requestScope } from '../services/request-scope.js';
import { priceSku } from '../services/page-utils.js';
import {
  createEmptyProductAttributesDraft,
  createEmptySkuSpecDraft,
  normalizeProductAttributesDraft,
  serializeProductAttributesPayload,
  serializeSkuSpecPayload,
} from '../services/product-attributes';
import { api, idempotency } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import AuthDialog from '../components/AuthDialog.vue';
import ProductImage from '../components/ProductImage.vue';
import BackofficeShell from '../components/BackofficeShell.vue';
import {
  store,
  money,
  skuOf,
  available,
  preview,
  previewGuard,
  notify,
  loadMerchant,
  invalidateMerchantSearch,
  hasPermission,
} from '../services/store.js';
import { ref, computed, watch, onMounted, onUnmounted } from 'vue';

export function yuanToCent(value) {
  const v = String(value).trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(v)) throw new Error('请输入正确金额（最多两位小数）');
  const [a, b = ''] = v.split('.');
  const cent = Number(a) * 100 + Number((b + '00').slice(0, 2));
  if (cent <= 0) throw new Error('价格必须大于零');
  if (cent > 100000000) throw new Error('价格不能超过1,000,000元');
  return cent;
}

export const activeSkuCount = (p) => (p?.skus || []).filter((s) => s.status === 'ACTIVE').length;
export const skuStatusReason = (p, s) =>
  p?.status === 'PUBLISHED' && s.status === 'ACTIVE' && activeSkuCount(p) <= 1
    ? '已上架商品须保留至少一个有效规格'
    : '';
export const publishReason = (p) =>
  p?.status !== 'PUBLISHED' && !activeSkuCount(p) ? '请先启用至少一个规格再上架' : '';

export function createEmptyMerchantContextState(defaultCategoryCode = 'food') {
  return {
    selectedId: '',
    selectedSkuId: '',
    drawerTab: 'stock',
    adjustment: 1,
    pendingReplenishKey: '',
    pendingReplenishPayload: '',
    saving: false,
    modal: '',
    activePriceSku: null,
    newPrice: '',
    skuForm: { specKey: '', price: '', specAttributes: createEmptySkuSpecDraft() },
    info: {
      title: '',
      description: '',
      categoryCode: defaultCategoryCode,
      imageUrl: '',
      imageUrls: [],
      attributes: createEmptyProductAttributesDraft(),
    },
    form: {
      title: '',
      description: '',
      categoryCode: defaultCategoryCode,
      imageUrl: '',
      imageUrls: [],
      attributes: createEmptyProductAttributesDraft(),
      skus: [{ specKey: '默认规格', price: '', specAttributes: createEmptySkuSpecDraft() }],
    },
    createImageUploading: false,
    editImageUploading: false,
    createImageInvalid: false,
    editImageInvalid: false,
  };
}

export function shouldResetMerchantContext(prev, next) {
  if (!prev || !next) return false;
  if (prev.identityVersion !== next.identityVersion) return true;
  if (prev.actorId && prev.actorId !== next.actorId) return true;
  if (prev.merchantId && prev.merchantId !== next.merchantId) return true;
  return false;
}

export function isMerchantRequestCurrent(snapshot, current) {
  if (!snapshot || !current) return false;
  if (!snapshot.alive) return false;
  if (snapshot.epoch !== current.epoch) return false;
  if (snapshot.actorId !== current.actorId) return false;
  if (snapshot.merchantId && snapshot.merchantId !== current.merchantId) return false;
  return true;
}

export function buildReplenishIdempotencyState({
  actorId = '',
  merchantId = '',
  skuId = '',
  quantity = 0,
  prevKey = '',
  prevPayload = '',
  nextIdempotencyKey = idempotency,
}) {
  const payload = `${actorId}:${merchantId}:${skuId}:${quantity}`;
  if (prevKey && prevPayload === payload) {
    return { key: prevKey, payload };
  }
  return { key: nextIdempotencyKey(), payload };
}

export default {
  name: 'Merchant',
  components: {
    BackofficeShell,
    AuthDialog,
    ProductImage,
    MerchantCreateForm,
    MerchantFilterBar,
    MerchantProductEditPanel,
  },
  setup() {
    const scope = requestScope();
    const search = ref('');
    const category = ref('');
    const status = ref('');
    const sort = ref('NEWEST');
    const page = ref(1);
    const selectedId = ref('');
    const selectedSkuId = ref('');
    const drawerTab = ref('stock');
    const loginOpen = ref(false);
    const adjustment = ref(1);
    const pendingReplenishKey = ref('');
    const pendingReplenishPayload = ref('');
    const saving = ref(false);
    const modal = ref('');
    const activePriceSku = ref(null);
    const newPrice = ref('');
    const form = ref({
      title: '',
      description: '',
      categoryCode: 'food',
      imageUrl: '',
      imageUrls: [],
      attributes: createEmptyProductAttributesDraft(),
      skus: [{ specKey: '默认规格', price: '4.50', specAttributes: createEmptySkuSpecDraft() }],
    });
    const skuForm = ref({ specKey: '', price: '', specAttributes: createEmptySkuSpecDraft() });
    const info = ref({
      title: '',
      description: '',
      categoryCode: 'food',
      imageUrl: '',
      imageUrls: [],
      attributes: createEmptyProductAttributesDraft(),
    });
    const createImageUploading = ref(false);
    const editImageUploading = ref(false);
    const createImageInvalid = ref(false);
    const editImageInvalid = ref(false);

    const owned = computed(() => hasPermission('product.write'));
    const canReplenish = computed(() => hasPermission('stock.replenish'));
    const canRead = computed(() => hasPermission('product.read'));
    const items = computed(() => store.products.filter((p) => p.merchantId === store.merchantId));
    const selected = computed(
      () => items.value.find((p) => p.productId === selectedId.value) || items.value[0] || null,
    );
    const selectedSku = computed(
      () =>
        selected.value?.skus?.find((s) => s.skuId === selectedSkuId.value) || skuOf(selected.value),
    );
    const count = computed(() => ({
      all: items.value.length,
      published: items.value.filter((p) => p.status === 'PUBLISHED').length,
      unpublished: items.value.filter((p) => p.status !== 'PUBLISHED').length,
      draft: items.value.filter((p) => p.status === 'DRAFT').length,
      offShelf: items.value.filter((p) => p.status === 'UNPUBLISHED').length,
      low: items.value.filter((p) => p.status === 'PUBLISHED' && available(p) < 20).length,
    }));
    const filtered = computed(() => {
      if (!preview) return items.value;
      const q = search.value.trim().toLowerCase();
      return items.value.filter(
        (p) =>
          (!q ||
            p.title.toLowerCase().includes(q) ||
            p.skus.some(
              (s) => s.specKey.toLowerCase().includes(q) || s.skuId.toLowerCase().includes(q),
            )) &&
          (!category.value || p.categoryCode === category.value) &&
          (!status.value ||
            (status.value === 'low'
              ? p.status === 'PUBLISHED' && available(p) < 20
              : p.status === status.value)),
      );
    });
    const totalPages = computed(() =>
      Math.max(1, Math.ceil((preview ? filtered.value.length : store.merchantPage.total) / 9)),
    );
    const pageRows = computed(() =>
      preview ? filtered.value.slice((page.value - 1) * 9, page.value * 9) : filtered.value,
    );
    const FALLBACK_CATEGORY_LABELS = {
      food: '零食食品',
      drink: '饮品茶水',
      fruit: '生鲜水果',
      daily: '日用百货',
      digital: '数码配件',
      stationery: '学习文具',
      book: '教材图书',
      beauty: '美妆个护',
      sports: '运动户外',
      snack: '休闲零食',
    };
    const tableCategory = (p) => {
      const code = String(p?.categoryCode || '').trim();
      const matched = store.categories.find((c) => c.code === code);
      if (matched?.name) return matched.name;
      return FALLBACK_CATEGORY_LABELS[code.toLowerCase()] || code || '—';
    };

    function choose(p) {
      if (p.productId !== selected.value?.productId) editImageInvalid.value = false;
      selectedId.value = p.productId;
      selectedSkuId.value = skuOf(p).skuId || '';
      drawerTab.value = 'stock';
    }

    let loadEpoch = 0;
    let mutationEpoch = 0;
    let resettingPage = false;

    const defaultCategoryCode = () => store.categories.find((c) => c.active)?.code || 'food';

    function clearContextState() {
      scope.begin();
      ++loadEpoch;
      ++mutationEpoch;
      const clean = createEmptyMerchantContextState(defaultCategoryCode());
      selectedId.value = clean.selectedId;
      selectedSkuId.value = clean.selectedSkuId;
      drawerTab.value = clean.drawerTab;
      adjustment.value = clean.adjustment;
      pendingReplenishKey.value = clean.pendingReplenishKey;
      pendingReplenishPayload.value = clean.pendingReplenishPayload;
      saving.value = clean.saving;
      modal.value = clean.modal;
      activePriceSku.value = clean.activePriceSku;
      newPrice.value = clean.newPrice;
      skuForm.value = clean.skuForm;
      info.value = clean.info;
      form.value = clean.form;
      createImageUploading.value = clean.createImageUploading;
      editImageUploading.value = clean.editImageUploading;
      createImageInvalid.value = clean.createImageInvalid;
      editImageInvalid.value = clean.editImageInvalid;
      resettingPage = true;
      search.value = '';
      category.value = '';
      status.value = '';
      sort.value = 'NEWEST';
      page.value = 1;
      resettingPage = false;
    }

    watch(
      selected,
      (p, previous) => {
        if (p?.productId !== previous?.productId) {
          editImageInvalid.value = false;
          editImageUploading.value = false;
        }
        if (p) {
          if (!p.skus.some((s) => s.skuId === selectedSkuId.value))
            selectedSkuId.value = skuOf(p).skuId || '';
          info.value = {
            title: p.title,
            description: p.description || '',
            categoryCode: p.categoryCode,
            imageUrl: p.imageUrl || '',
            imageUrls: p.images?.length
              ? p.images.map((i) => i.url)
              : p.imageUrl
                ? [p.imageUrl]
                : [],
            attributes: normalizeProductAttributesDraft(p.attributes),
          };
        } else {
          selectedSkuId.value = '';
          info.value = createEmptyMerchantContextState(defaultCategoryCode()).info;
        }
      },
      { immediate: true },
    );

    function refreshPage() {
      if (preview) return Promise.resolve();
      const request = scope.begin();
      const stamp = ++loadEpoch;
      const targetMid = store.merchantId;
      const actor = store.user?.userId || '';
      return loadMerchant({
        signal: request.signal,
        page: page.value,
        size: 9,
        q: search.value,
        category: category.value,
        status: status.value === 'low' ? 'LOW_STOCK' : status.value,
        sort: sort.value,
      }).then((result) => {
        if (
          !isMerchantRequestCurrent(
            { alive: request.current(), epoch: stamp, merchantId: targetMid, actorId: actor },
            { epoch: loadEpoch, merchantId: store.merchantId, actorId: store.user?.userId || '' },
          )
        ) {
          return null;
        }
        return result;
      });
    }

    onMounted(refreshPage);
    onUnmounted(() => {
      ++loadEpoch;
      ++mutationEpoch;
    });

    watch(
      [() => store.identityVersion, () => store.merchantId, () => store.user?.userId || ''],
      ([nextVer, nextMid, nextActor], [prevVer, prevMid, prevActor]) => {
        if (
          !shouldResetMerchantContext(
            { identityVersion: prevVer, merchantId: prevMid, actorId: prevActor },
            { identityVersion: nextVer, merchantId: nextMid, actorId: nextActor },
          )
        ) {
          return;
        }
        if (!preview) invalidateMerchantSearch();
        clearContextState();
        if (!preview && (nextMid || nextActor)) {
          refreshPage();
        }
      },
    );

    watch(
      [page, search, category, status, sort],
      (next, previous) => {
        if (resettingPage) return;
        if (!preview) {
          invalidateMerchantSearch();
          store.loading = true;
        }
        const filterChanged = next.slice(1).some((v, i) => v !== previous[i + 1]);
        if (filterChanged) {
          resettingPage = true;
          page.value = 1;
          resettingPage = false;
        }
        refreshPage();
      },
      { flush: 'sync' },
    );

    function resetFilters() {
      const changed =
        search.value !== '' ||
        category.value !== '' ||
        status.value !== '' ||
        sort.value !== 'NEWEST' ||
        page.value !== 1;
      resettingPage = true;
      search.value = '';
      category.value = '';
      status.value = '';
      sort.value = 'NEWEST';
      page.value = 1;
      resettingPage = false;
      if (!changed) return;
      if (!preview) {
        invalidateMerchantSearch();
        store.loading = true;
      }
      refreshPage();
    }

    function openCreate() {
      createImageUploading.value = false;
      createImageInvalid.value = false;
      form.value = {
        title: '',
        description: '',
        categoryCode: store.categories.find((c) => c.active)?.code || 'food',
        imageUrl: '',
        imageUrls: [],
        attributes: createEmptyProductAttributesDraft(),
        skus: [{ specKey: '默认规格', price: '', specAttributes: createEmptySkuSpecDraft() }],
      };
      modal.value = 'create';
    }

    function openPrice(sku) {
      activePriceSku.value = sku;
      newPrice.value = (Number(sku.priceCent) / 100).toFixed(2);
      modal.value = 'price';
    }

    function openAddSku() {
      skuForm.value = { specKey: '', price: '', specAttributes: createEmptySkuSpecDraft() };
      modal.value = 'addSku';
    }

    function addCreateSku() {
      if (form.value.skus.length < 20)
        form.value.skus.push({
          specKey: '',
          price: '',
          specAttributes: createEmptySkuSpecDraft(),
        });
    }

    function removeCreateSku(index) {
      if (form.value.skus.length > 1) form.value.skus.splice(index, 1);
    }

    function beginMutationGuard() {
      const current = scope.capture();
      const mutStamp = ++mutationEpoch;
      const targetMid = store.merchantId;
      const actor = store.user?.userId || '';
      const stillCurrent = () =>
        isMerchantRequestCurrent(
          { alive: current(), epoch: mutStamp, merchantId: targetMid, actorId: actor },
          { epoch: mutationEpoch, merchantId: store.merchantId, actorId: store.user?.userId || '' },
        );
      return { mutStamp, targetMid, actor, stillCurrent };
    }

    async function create() {
      if (previewGuard() || saving.value || createImageUploading.value) return;
      if (createImageInvalid.value) {
        notify('请重新选择图片，或移除失败的图片');
        return;
      }
      const f = form.value;
      if (!f.title.trim() || !f.skus.length || f.skus.length > 20) {
        notify('请填写商品名称及1至20个规格');
        return;
      }
      const keys = new Set();
      let skus;
      try {
        skus = f.skus.map((item) => {
          const specKey = item.specKey.trim();
          if (!specKey || specKey.length > 100 || keys.has(specKey))
            throw new Error('规格不能为空且不能重复');
          keys.add(specKey);
          const specAttributes = serializeSkuSpecPayload(item.specAttributes);
          return specAttributes
            ? { specKey, priceCent: yuanToCent(item.price), specAttributes }
            : { specKey, priceCent: yuanToCent(item.price) };
        });
      } catch (e) {
        notify(e.message);
        return;
      }
      const { mutStamp, targetMid, stillCurrent } = beginMutationGuard();
      const body = {
        title: f.title.trim(),
        description: f.description.trim(),
        categoryCode: f.categoryCode,
        imageUrl: f.imageUrl || '',
        imageUrls: [...f.imageUrls],
        attributes: serializeProductAttributesPayload(f.attributes),
        skus,
      };
      saving.value = true;
      try {
        await api('/merchants/' + encodeURIComponent(targetMid) + '/products', {
          method: 'POST',
          body,
        });
        if (!stillCurrent()) return;
        modal.value = '';
        await refreshPage();
        if (stillCurrent()) notify('商品已创建（草稿）');
      } catch (e) {
        if (stillCurrent()) notify(formatErrorWithTrace(e));
      } finally {
        if (mutStamp === mutationEpoch) saving.value = false;
      }
    }

    async function addSku() {
      if (previewGuard() || saving.value || !owned.value || !selected.value) return;
      const specKey = skuForm.value.specKey.trim();
      if (
        !specKey ||
        specKey.length > 100 ||
        selected.value.skus.some((s) => s.specKey === specKey)
      ) {
        notify('规格不能为空且不能重复');
        return;
      }
      let priceCent;
      let specAttributes;
      try {
        priceCent = yuanToCent(skuForm.value.price);
        specAttributes = serializeSkuSpecPayload(skuForm.value.specAttributes);
      } catch (e) {
        notify(e.message);
        return;
      }
      const { mutStamp, targetMid, stillCurrent } = beginMutationGuard();
      const productId = selected.value.productId;
      const skuBody = specAttributes
        ? { specKey, priceCent, specAttributes }
        : { specKey, priceCent };
      saving.value = true;
      try {
        await api(
          '/merchants/' +
            encodeURIComponent(targetMid) +
            '/products/' +
            encodeURIComponent(productId) +
            '/skus',
          { method: 'POST', body: skuBody },
        );
        if (!stillCurrent()) return;
        modal.value = '';
        await refreshPage();
        if (stillCurrent()) {
          notify('规格已新增');
          drawerTab.value = 'sku';
        }
      } catch (e) {
        if (stillCurrent()) notify(formatErrorWithTrace(e));
      } finally {
        if (mutStamp === mutationEpoch) saving.value = false;
      }
    }

    async function changeSkuStatus(sku) {
      if (skuStatusReason(selected.value, sku)) {
        notify(skuStatusReason(selected.value, sku));
        return;
      }
      if (previewGuard() || saving.value || !owned.value || !selected.value) return;
      const { mutStamp, targetMid, stillCurrent } = beginMutationGuard();
      const productId = selected.value.productId;
      const expectedVersion = selected.value.version;
      const nextActive = sku.status !== 'ACTIVE';
      saving.value = true;
      try {
        await api(
          '/merchants/' +
            encodeURIComponent(targetMid) +
            '/products/' +
            encodeURIComponent(productId) +
            '/skus/' +
            encodeURIComponent(sku.skuId) +
            '/status',
          {
            method: 'PUT',
            body: { active: nextActive, expectedVersion },
          },
        );
        if (!stillCurrent()) return;
        await refreshPage();
        if (stillCurrent()) notify('规格状态已更新');
      } catch (e) {
        if (stillCurrent()) {
          if (e?.code === 'G0002' || e?.status === 409) {
            notify(e?.message || '商品状态已在别处更新，正在刷新');
            void refreshPage();
          } else {
            notify(formatErrorWithTrace(e));
          }
        }
      } finally {
        if (mutStamp === mutationEpoch) saving.value = false;
      }
    }

    async function publish(p) {
      if (publishReason(p)) {
        notify(publishReason(p));
        return;
      }
      if (previewGuard() || saving.value || !owned.value) return;
      const { mutStamp, targetMid, stillCurrent } = beginMutationGuard();
      const wasPublished = p.status === 'PUBLISHED';
      saving.value = true;
      try {
        await api(
          '/merchants/' +
            encodeURIComponent(targetMid) +
            '/products/' +
            encodeURIComponent(p.productId) +
            '/publish',
          { method: 'POST', body: { published: !wasPublished } },
        );
        if (!stillCurrent()) return;
        await refreshPage();
        if (stillCurrent()) notify(wasPublished ? '已下架' : '已上架');
      } catch (err) {
        if (stillCurrent()) {
          if (err?.code === 'G0002') {
            notify(err?.message || '商品状态已在别处更新，正在刷新');
            void refreshPage();
          } else {
            notify(formatErrorWithTrace(err));
          }
        }
      } finally {
        if (mutStamp === mutationEpoch) saving.value = false;
      }
    }

    async function replenish() {
      if (previewGuard() || saving.value || !canReplenish.value || !selectedSku.value?.skuId)
        return;
      const n = Number(adjustment.value);
      if (!Number.isInteger(n) || n < 1 || n > 1000000) {
        notify('补货数量必须为1~1000000');
        return;
      }
      const { mutStamp, targetMid, actor, stillCurrent } = beginMutationGuard();
      const skuId = selectedSku.value.skuId;
      const idem = buildReplenishIdempotencyState({
        actorId: actor,
        merchantId: targetMid,
        skuId,
        quantity: n,
        prevKey: pendingReplenishKey.value,
        prevPayload: pendingReplenishPayload.value,
      });
      pendingReplenishKey.value = idem.key;
      pendingReplenishPayload.value = idem.payload;
      saving.value = true;
      try {
        await api(
          '/merchants/' +
            encodeURIComponent(targetMid) +
            '/stocks/' +
            encodeURIComponent(skuId) +
            '/replenish',
          { method: 'POST', body: { quantity: n }, key: idem.key },
        );
        if (!stillCurrent()) return;
        pendingReplenishKey.value = '';
        pendingReplenishPayload.value = '';
        adjustment.value = 1;
        await refreshPage();
        if (stillCurrent()) notify('补货完成');
      } catch (err) {
        if (stillCurrent()) notify(formatErrorWithTrace(err));
      } finally {
        if (mutStamp === mutationEpoch) saving.value = false;
      }
    }

    async function saveInfo() {
      if (
        previewGuard() ||
        !owned.value ||
        saving.value ||
        editImageUploading.value ||
        !selected.value
      )
        return;
      if (editImageInvalid.value) {
        notify('请重新选择图片，或移除失败的图片');
        return;
      }
      if (!info.value.title.trim()) {
        notify('商品名称不能为空');
        return;
      }
      const { mutStamp, targetMid, stillCurrent } = beginMutationGuard();
      const productId = selected.value.productId;
      const body = {
        title: info.value.title.trim(),
        description: info.value.description.trim(),
        categoryCode: info.value.categoryCode,
        imageUrl: info.value.imageUrl || '',
        imageUrls: [...info.value.imageUrls],
        attributes: serializeProductAttributesPayload(info.value.attributes),
        expectedVersion: selected.value.version,
      };
      saving.value = true;
      try {
        await api(
          '/merchants/' +
            encodeURIComponent(targetMid) +
            '/products/' +
            encodeURIComponent(productId),
          {
            method: 'PUT',
            body,
          },
        );
        if (!stillCurrent()) return;
        await refreshPage();
        if (stillCurrent()) notify('商品信息已更新');
      } catch (err) {
        if (stillCurrent()) {
          if (err?.code === 'G0002' || err?.status === 409) {
            notify(err?.message || '商品信息已在别处更新，正在刷新最新版本号');
            void refreshPage();
          } else {
            notify(formatErrorWithTrace(err));
          }
        }
      } finally {
        if (mutStamp === mutationEpoch) saving.value = false;
      }
    }

    async function savePrice() {
      if (
        previewGuard() ||
        !owned.value ||
        saving.value ||
        !activePriceSku.value ||
        !selected.value
      )
        return;
      let cent;
      try {
        cent = yuanToCent(newPrice.value);
      } catch (e) {
        notify(e.message);
        return;
      }
      const { mutStamp, targetMid, stillCurrent } = beginMutationGuard();
      const productId = selected.value.productId;
      const skuId = activePriceSku.value.skuId;
      const expectedVersion = selected.value.version;
      saving.value = true;
      try {
        await api(
          '/merchants/' +
            encodeURIComponent(targetMid) +
            '/products/' +
            encodeURIComponent(productId) +
            '/skus/' +
            encodeURIComponent(skuId) +
            '/price',
          { method: 'PUT', body: { priceCent: cent, expectedVersion } },
        );
        if (!stillCurrent()) return;
        modal.value = '';
        await refreshPage();
        if (stillCurrent()) notify('售价已更新');
      } catch (err) {
        if (stillCurrent()) {
          if (err?.code === 'G0002' || err?.status === 409) {
            notify(err?.message || '商品价格或版本已在别处更新，正在刷新');
            void refreshPage();
          } else {
            notify(formatErrorWithTrace(err));
          }
        }
      } finally {
        if (mutStamp === mutationEpoch) saving.value = false;
      }
    }

    return {
      priceSku,
      sort,
      canRead,
      canReplenish,
      skuForm,
      addCreateSku,
      removeCreateSku,
      openAddSku,
      addSku,
      loginOpen,
      store,
      money,
      skuOf,
      available,
      preview,
      refreshPage,
      owned,
      search,
      category,
      status,
      page,
      selectedSkuId,
      drawerTab,
      adjustment,
      saving,
      modal,
      activePriceSku,
      newPrice,
      form,
      info,
      selected,
      count,
      filtered,
      totalPages,
      pageRows,
      tableCategory,
      createImageUploading,
      editImageUploading,
      createImageInvalid,
      editImageInvalid,
      choose,
      openCreate,
      openPrice,
      create,
      publish,
      publishReason,
      changeSkuStatus,
      replenish,
      saveInfo,
      savePrice,
      resetFilters,
    };
  },
};
</script>

<template>
  <BackofficeShell title="商品管理" :suppress-store-error="!!store.error">
    <template #actions
      ><div class="head-actions">
        <button class="outline-button small" @click="refreshPage" :disabled="store.loading">
          <Icon name="refresh" :size="16" />刷新</button
        ><button class="teal-button" @click="openCreate" :disabled="!owned">
          <Icon name="plus" :size="18" />新增商品
        </button>
      </div></template
    >
    <div v-if="store.error" class="inline-error merchant-error">
      <Icon name="alert" :size="18" />{{ store.error
      }}<button
        v-if="!preview && !store.user"
        class="merchant-login-action"
        @click="loginOpen = true"
      >
        登录账号
      </button>
    </div>
    <div v-if="!canRead" class="ops-card access-denied">
      当前角色没有商品查看权限，请联系商户经营者授权。
    </div>
    <template v-else>
      <section class="inventory-summary" aria-label="商品概况">
        <div class="summary-piece">
          <span class="summary-icon blue"><Icon name="package" :size="19" /></span>
          <div>
            <span>{{ preview ? '全部商品' : '当前商品数' }}</span
            ><strong>{{ preview ? count.all : store.merchantPage.total }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon green"><Icon name="check" :size="19" /></span>
          <div>
            <span>在售商品</span><strong>{{ count.published }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon orange"><Icon name="box" :size="19" /></span>
          <div>
            <span>待上架 / 草稿</span><strong>{{ count.unpublished }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon red"><Icon name="alert" :size="19" /></span>
          <div>
            <span>低库存预警</span><strong>{{ count.low }}</strong>
          </div>
        </div>
        <div class="summary-stockbar">
          <div class="summary-stockbar-head">
            <span>在售率</span
            ><strong>{{ count.all ? Math.round((count.published / count.all) * 100) : 0 }}%</strong>
          </div>
          <div class="summary-stockbar-track">
            <svg
              class="progress-bar-svg"
              viewBox="0 0 100 6"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect x="0" y="0" width="100" height="6" rx="3" class="progress-track-bg" />
              <rect
                x="0"
                y="0"
                :width="count.all ? Math.round((count.published / count.all) * 100) : 0"
                height="6"
                rx="3"
                class="progress-track-fill"
              />
            </svg>
          </div>
        </div>
      </section>
      <section class="product-workspace">
        <div class="product-list-panel">
          <MerchantFilterBar
            v-model:search="search"
            v-model:category="category"
            v-model:status="status"
            v-model:sort="sort"
            :categories="store.categories"
            :preview="preview"
            :count="count"
            :merchant-total="store.merchantPage.total"
            :filtered-count="filtered.length"
            @reset="resetFilters"
          />
          <div class="product-table-scroll">
            <table class="product-table">
              <thead>
                <tr>
                  <th>商品</th>
                  <th>规格</th>
                  <th>分类</th>
                  <th class="t-right">售价</th>
                  <th class="t-right">可售</th>
                  <th>状态</th>
                  <th class="t-right">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="p in pageRows"
                  :key="p.productId"
                  :class="{ 'row-selected': selected?.productId === p.productId }"
                  @click="choose(p)"
                >
                  <td>
                    <div class="table-product-cell">
                      <ProductImage :src="p.imageUrl" :alt="p.title" />
                      <div>
                        <button
                          class="row-link"
                          @click.stop="choose(p)"
                          :aria-pressed="selected?.productId === p.productId"
                        >
                          {{ p.title }}</button
                        ><span>{{ p.description || '—' }}</span>
                      </div>
                    </div>
                  </td>
                  <td>
                    <div class="sku-column">
                      <span>{{ skuOf(p).specKey || '—' }}</span
                      ><small v-if="p.skus?.length > 1">共 {{ p.skus.length }} 个规格</small>
                    </div>
                  </td>
                  <td>
                    <span class="category-label">{{ tableCategory(p) }}</span>
                  </td>
                  <td class="t-right table-price">
                    {{ priceSku(p) ? money(priceSku(p).priceCent) + ' 起' : '暂无有效规格' }}
                  </td>
                  <td class="t-right" :class="{ 'red-text': available(p) < 20 }">
                    {{ available(p) }}
                  </td>
                  <td>
                    <span
                      class="status-tag"
                      :class="
                        p.status === 'PUBLISHED'
                          ? 'published'
                          : p.status === 'DRAFT'
                            ? 'draft'
                            : 'unpublished'
                      "
                      ><i></i
                      >{{
                        p.status === 'PUBLISHED' ? '在售' : p.status === 'DRAFT' ? '草稿' : '已下架'
                      }}</span
                    >
                  </td>
                  <td class="t-right">
                    <div class="table-row-actions">
                      <button
                        v-if="owned"
                        type="button"
                        class="row-action-pill"
                        :class="p.status === 'PUBLISHED' ? 'is-unpublish' : 'is-publish'"
                        :disabled="preview || saving || !!publishReason(p)"
                        :title="
                          publishReason(p) || (p.status === 'PUBLISHED' ? '下架商品' : '上架商品')
                        "
                        @click.stop="publish(p)"
                      >
                        {{ p.status === 'PUBLISHED' ? '下架商品' : '上架商品' }}
                      </button>
                      <button type="button" class="row-link" @click.stop="choose(p)">
                        查看 <Icon name="chevronRight" :size="14" />
                      </button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-if="!pageRows.length" class="admin-empty">
              <Icon name="search" :size="23" /><span>没有符合条件的商品</span>
            </div>
          </div>
          <div class="table-footer">
            <span>共 {{ preview ? filtered.length : store.merchantPage.total }} 条</span>
            <div>
              <button :disabled="page <= 1" @click="page--" aria-label="上一页">
                <Icon name="arrowLeft" :size="16" /></button
              ><button
                v-for="n in totalPages"
                :key="n"
                :class="{ active: page === n }"
                @click="page = n"
              >
                {{ n }}</button
              ><button :disabled="page >= totalPages" @click="page++" aria-label="下一页">
                <Icon name="chevronRight" :size="16" />
              </button>
            </div>
          </div>
        </div>
        <MerchantProductEditPanel
          :selected="selected"
          v-model:selected-sku-id="selectedSkuId"
          v-model:drawer-tab="drawerTab"
          v-model:adjustment="adjustment"
          v-model:info="info"
          v-model:edit-image-uploading="editImageUploading"
          v-model:edit-image-invalid="editImageInvalid"
          v-model:sku-form="skuForm"
          v-model:new-price="newPrice"
          :categories="store.categories"
          :stocks="store.stocks"
          :merchant-id="store.merchantId"
          :preview="preview"
          :owned="owned"
          :can-replenish="canReplenish"
          :saving="saving"
          :modal="modal"
          :active-price-sku="activePriceSku"
          @replenish="replenish"
          @save-info="saveInfo"
          @publish="publish"
          @change-sku-status="changeSkuStatus"
          @open-price="openPrice"
          @open-add-sku="openAddSku"
          @add-sku="addSku"
          @save-price="savePrice"
          @close-modal="modal = ''"
        />
      </section>
    </template>
    <div
      v-if="modal === 'create'"
      v-modal="() => (modal = '')"
      class="ui-overlay"
      @click.self="modal = ''"
    >
      <MerchantCreateForm
        v-model:form="form"
        :categories="store.categories"
        :merchant-id="store.merchantId"
        :preview="preview"
        :owned="owned"
        :saving="saving"
        :image-uploading="createImageUploading"
        :image-invalid="createImageInvalid"
        @close="modal = ''"
        @submit="create"
        @add-sku="addCreateSku"
        @remove-sku="removeCreateSku"
        @image-busy="createImageUploading = $event"
        @image-invalid="createImageInvalid = $event"
      />
    </div>
    <AuthDialog v-if="loginOpen" @close="loginOpen = false" />
  </BackofficeShell>
</template>
