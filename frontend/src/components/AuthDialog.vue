<script>
import { api, resetCsrf } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { notify, replaceSession } from '../services/store.js';
import { mergeGuestBagIntoServerCart } from '../services/guest-bag';
import { clearPendingAuthAction, runPendingAuthAction } from '../services/auth-prompt';
import QrCodeSvg from './QrCodeSvg.vue';
import { computed, ref, watch } from 'vue';

/** 登录/注册只使用已有认证接口，不能由前端声明角色。
 * 注意键盘无障碍契约：form.login-dialog 内第一个可聚焦控件为关闭按钮，Tab 下一个为 #login-name。
 */
export default {
  name: 'AuthDialog',
  components: { QrCodeSvg },
  props: {
    promptText: { type: String, default: '' },
  },
  emits: ['close', 'success'],
  setup(props, { emit }) {
    const mode = ref('login');
    const username = ref('');
    const password = ref('');
    const displayName = ref('');
    const showPwd = ref(false);
    const busy = ref(false);
    const error = ref('');
    let lastSubmitMs = 0;

    watch([username, password, displayName], () => {
      if (error.value) error.value = '';
    });

    function closeDialog() {
      clearPendingAuthAction(true);
      emit('close');
    }

    function switchMode(next) {
      if (busy.value || mode.value === next) return;
      mode.value = next;
      error.value = '';
    }

    async function submit() {
      const now = Date.now();
      if (busy.value || now - lastSubmitMs < 380) return;
      error.value = '';
      if (!username.value.trim() || !password.value) {
        error.value = '请填写账号和密码';
        return;
      }
      if (mode.value === 'register') {
        if (!/^[a-z][a-z0-9_]{3,31}$/.test(username.value.trim().toLowerCase())) {
          error.value = '用户名须为4~32位，以字母开头，仅含字母、数字和下划线';
          return;
        }
        if (password.value.length < 8 || password.value.length > 64) {
          error.value = '密码长度需为 8~64 位';
          return;
        }
        if (new TextEncoder().encode(password.value).length > 72) {
          error.value = '密码长度需为 8~64 位，且 UTF-8 编码不超过 72 字节';
          return;
        }
      }
      lastSubmitMs = now;
      busy.value = true;
      try {
        if (mode.value === 'register') {
          await api('/auth/register', {
            method: 'POST',
            body: {
              username: username.value.trim(),
              password: password.value,
              displayName: displayName.value.trim() || username.value.trim(),
            },
          });
          mode.value = 'login';
          password.value = '';
          lastSubmitMs = 0;
          notify('注册成功，请登录');
        } else {
          const user = await api('/auth/login', {
            method: 'POST',
            body: { username: username.value.trim(), password: password.value },
          });
          resetCsrf();
          replaceSession(user);
          password.value = '';
          const merged = await mergeGuestBagIntoServerCart();
          const actionHandledNotify = await runPendingAuthAction(user);
          emit('success', user);
          emit('close');
          if (!actionHandledNotify) {
            if (merged.attempted > 0 && !merged.aborted) {
              if (merged.failedItems.length) {
                notify(
                  `登录成功，已同步 ${merged.mergedQty} 件暂存商品（${merged.failedItems.length} 件库存不足/已下架未同步）`,
                );
              } else {
                notify(`登录成功，已自动同步 ${merged.mergedQty} 件购物车商品`);
              }
            } else {
              notify('登录成功');
            }
          }
        }
      } catch (err) {
        error.value = formatErrorWithTrace(err);
      } finally {
        busy.value = false;
      }
    }
    const qrUrl = computed(() => {
      try {
        if (typeof window !== 'undefined' && window.location?.origin?.startsWith('http')) {
          return window.location.origin + '/#/';
        }
      } catch {}
      return 'https://campus-shopping.local/';
    });
    return {
      mode,
      username,
      password,
      displayName,
      showPwd,
      busy,
      error,
      qrUrl,
      closeDialog,
      switchMode,
      submit,
    };
  },
};
</script>

<template>
  <div v-modal="closeDialog" class="ui-overlay auth-modal-overlay" @click.self="closeDialog">
    <form
      class="login-dialog is-taobao-split"
      role="dialog"
      aria-modal="true"
      aria-label="账号登录"
      novalidate
      @submit.prevent="submit"
    >
      <div class="login-dialog-heading">
        <div class="auth-brand-mark">
          <BrandLogo :size="30" />
          <div class="auth-brand-copy">
            <span class="auth-brand-wordmark">青柠校园</span>
            <small>LIME CAMPUS · 校园即时自提</small>
          </div>
        </div>
        <button type="button" class="auth-close-btn" @click="closeDialog" aria-label="关闭登录窗">
          <Icon name="x" :size="17" />
        </button>
      </div>

      <div v-if="promptText" class="auth-context-banner" role="status" aria-live="polite">
        <Icon name="shield" :size="15" />
        <span>{{ promptText }}</span>
      </div>

      <div class="auth-taobao-body">
        <div class="auth-qr-col" aria-hidden="true">
          <div class="auth-qr-title">手机浏览器直达</div>
          <div class="auth-qr-frame">
            <QrCodeSvg :value="qrUrl" :size="158" />
          </div>
          <p class="auth-qr-caption">扫码在手机浏览器打开 <b>青柠校园</b></p>
        </div>

        <div class="auth-split-divider" aria-hidden="true"></div>

        <div class="auth-form-col">
          <div class="auth-mode-header">
            <h2 class="is-active">{{ mode === 'login' ? '密码登录' : '免费注册' }}</h2>
            <span class="auth-mode-sep" aria-hidden="true"></span>
            <span class="auth-mode-sub">{{
              mode === 'login' ? '校园账号快捷通行' : '创建新同学账号'
            }}</span>
          </div>

          <div class="auth-fields">
            <div class="auth-field">
              <label class="sr-only" for="login-name">账号</label>
              <div class="auth-input-wrap is-taobao-flat">
                <input
                  id="login-name"
                  v-model="username"
                  autocomplete="username"
                  maxlength="32"
                  :placeholder="mode === 'login' ? '请输入校园账号' : '账号（字母开头，4-32位）'"
                />
              </div>
            </div>

            <div class="auth-field">
              <label class="sr-only" for="login-password">密码</label>
              <div class="auth-input-wrap is-taobao-flat">
                <input
                  id="login-password"
                  v-model="password"
                  :type="showPwd ? 'text' : 'password'"
                  :autocomplete="mode === 'login' ? 'current-password' : 'new-password'"
                  :maxlength="mode === 'register' ? 64 : undefined"
                  :placeholder="mode === 'login' ? '请输入登录密码' : '请设置密码（8-64位）'"
                />
                <button
                  type="button"
                  class="auth-pwd-toggle"
                  @click="showPwd = !showPwd"
                  :aria-label="showPwd ? '隐藏密码' : '显示密码'"
                >
                  <Icon :name="showPwd ? 'eyeOff' : 'eye'" :size="17" />
                </button>
              </div>
            </div>

            <div v-if="mode === 'register'" class="auth-field">
              <label class="sr-only" for="login-display">昵称</label>
              <div class="auth-input-wrap is-taobao-flat">
                <input
                  id="login-display"
                  v-model="displayName"
                  maxlength="50"
                  placeholder="显示昵称（选填）"
                />
              </div>
            </div>
          </div>

          <div v-if="error" class="login-error" role="alert">
            <Icon name="alert" :size="15" />
            <span>{{ error }}</span>
          </div>

          <button type="submit" class="primary-wide login-submit is-taobao-cta" :disabled="busy">
            {{
              busy ? (mode === 'login' ? '登录中…' : '注册中…') : mode === 'login' ? '登录' : '注册'
            }}
          </button>

          <div class="auth-footer-switch">
            <button
              type="button"
              class="login-switch"
              @click="switchMode(mode === 'login' ? 'register' : 'login')"
            >
              <template v-if="mode === 'login'">
                没有账号？<b class="auth-switch-accent">立即注册</b>
              </template>
              <template v-else> 已有账号？<b class="auth-switch-accent">返回登录</b> </template>
            </button>
          </div>
          <p class="auth-legal-note">
            登录即代表同意 <b>《青柠校园用户服务协议》</b> 与 <b>《隐私说明》</b>
          </p>
        </div>
      </div>
    </form>
  </div>
</template>
