import './vue-runtime.js';
import { createApp } from 'vue';
import { modal } from './services/modal.js';
import { installCustomSelects } from './services/custom-select.js';
import { initDesignTheme } from './services/design-theme.js';
import Icon from './components/Icon.js';
import BrandLogo from './components/BrandLogo.vue';
import DesignVariantSwitcher from './components/DesignVariantSwitcher.vue';
import App from './App.vue';

const app = createApp(App);
app.component('Icon', Icon);
app.component('BrandLogo', BrandLogo);
app.component('DesignVariantSwitcher', DesignVariantSwitcher);
app.directive('modal', modal);
installCustomSelects();
initDesignTheme();
app.mount('#app');
