/**
 * 全站统一按需登录弹窗（Just-in-Time Auth）与登录后自动续作（Return-to-Action）调度器。
 *
 * 将全局弹窗状态（authModalState）与待续作队列托管在模块级响应式状态，由 App.vue 根节点统一渲染 AuthDialog：
 * 1. 彻底消除 ConsumerShell 与页面父子方向导致的 provide/inject 失效问题；
 * 2. 登录成功递增 store.identityVersion 触发页面重挂载时，弹窗关闭与 Return-to-Action 回调绝不丢失；
 * 3. 用户主动关闭/按 Escape 取消登录时立即清空待续作回调并留在原页，绝不产生滞后误触发。
 */
import { reactive } from 'vue';

export type AuthPendingCallback = (user: unknown) => void | boolean | Promise<void | boolean>;

export interface AuthPromptOptions {
  reason?: string;
  onSuccess?: AuthPendingCallback;
  onCancel?: () => void;
}

export const AUTH_PROMPTS = Object.freeze({
  aiChat: '登录后即可开启 AI 智能导购，自动为你发出本次提问',
  aiImageSearch: '登录后即可上传商品图，AI 实时匹配校内同款现货',
  addToCart: '登录后即可同步校内自提购物车并继续加购',
  buyNow: '登录后即可同步购物车并前往生成 6 位校内自提码',
  checkoutSync: '登录后将自动同步你的暂存商品并前往结算',
  favorite: '登录后即可收藏该商品，随时关注库存与价格变化',
  productAiDrawer: '登录后即可开启商品 AI 搭配顾问并自动回复你的问题',
  navCart: '登录后即可查看校内自提购物车并一键结算',
  navOrders: '登录后即可查看我的校内自提订单与 6 位取件码',
  navAccount: '登录后即可管理个人资料、我的收藏与商家入驻',
  merchantApply: '登录后即可提交校园商家入驻申请并查看审核进度',
  backoffice: '请登录授权的商户或平台管理员账号以继续访问当前后台',
});

export const authModalState = reactive({
  open: false,
  promptText: '',
});

const PENDING_TTL_MS = 5 * 60 * 1000;

interface PendingEntry {
  onSuccess?: AuthPendingCallback;
  onCancel?: () => void;
  createdAt: number;
}

let pendingEntry: PendingEntry | null = null;

/**
 * 归一化 openAuthModal / openConsumerLogin 的入参：兼容无参调用、纯文案字符串以及完整对象配置。
 */
export function normalizeAuthPrompt(input?: string | AuthPromptOptions | null): {
  reason: string;
  onSuccess: AuthPendingCallback | null;
  onCancel: (() => void) | null;
} {
  if (!input) {
    return { reason: '', onSuccess: null, onCancel: null };
  }
  if (typeof input === 'string') {
    return { reason: input.trim(), onSuccess: null, onCancel: null };
  }
  return {
    reason: String(input.reason || '').trim(),
    onSuccess: typeof input.onSuccess === 'function' ? input.onSuccess : null,
    onCancel: typeof input.onCancel === 'function' ? input.onCancel : null,
  };
}

export function setPendingAuthAction(
  onSuccess?: AuthPendingCallback | null,
  onCancel?: (() => void) | null,
): void {
  if (!onSuccess && !onCancel) {
    pendingEntry = null;
    return;
  }
  pendingEntry = {
    onSuccess: onSuccess || undefined,
    onCancel: onCancel || undefined,
    createdAt: Date.now(),
  };
}

export function clearPendingAuthAction(invokeCancel = false): void {
  const current = pendingEntry;
  pendingEntry = null;
  if (invokeCancel && current?.onCancel) {
    try {
      current.onCancel();
    } catch {
      // 取消回调仅用于清理草稿标记，不能阻断弹窗关闭
    }
  }
}

export function openAuthModal(input?: string | AuthPromptOptions | null): void {
  const normalized = normalizeAuthPrompt(input);
  authModalState.promptText = normalized.reason;
  setPendingAuthAction(normalized.onSuccess, normalized.onCancel);
  authModalState.open = true;
}

export function closeAuthModal(invokeCancel = false): void {
  authModalState.open = false;
  authModalState.promptText = '';
  clearPendingAuthAction(invokeCancel);
}

export function hasPendingAuthAction(): boolean {
  if (!pendingEntry) return false;
  if (Date.now() - pendingEntry.createdAt > PENDING_TTL_MS) {
    pendingEntry = null;
    return false;
  }
  return Boolean(pendingEntry.onSuccess);
}

/**
 * 登录成功后消费待续作回调。
 * 若回调返回 true，表示它已自行展示业务结果提示，AuthDialog 无需再弹出通用“登录成功” Toast。
 */
export async function runPendingAuthAction(user: unknown): Promise<boolean> {
  const current = pendingEntry;
  pendingEntry = null;
  if (!current?.onSuccess) return false;
  if (Date.now() - current.createdAt > PENDING_TTL_MS) return false;
  try {
    const handled = await current.onSuccess(user);
    return handled === true;
  } catch {
    return false;
  }
}
