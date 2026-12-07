# 青柠校园前端

> 当前源码入口：`frontend/src/`。业务与交互规范见 [前端开发](../docs/development/FRONTEND.md) 和 [前端设计](../docs/development/FRONTEND-DESIGN.md)。

## 技术栈与边界

- Vue 3 + Vite SFC（所有页面与组件均已收敛为标准 `.vue` 单文件组件），消费者移动优先，商户与平台使用桌面工作台。
- 浏览器只调用同源 Java API，使用 Cookie Session、CSRF 和服务端 RBAC。演示数据只在显式 `?demo=1` 时启用，生产路径不使用前端假成交。
- 所有模块直接通过标准 ES 模块 `import ... from 'vue'` 引入打包后的唯一 Vue 3 运行时，不再暴露全局 `window.Vue` 或加载外部 vendor 副本。
- 异步页面必须按账号、商户、会话和请求代次隔离响应，旧请求不能覆盖当前主体。

## 构建

```bash
npm ci --prefix frontend
npm run dev --prefix frontend
npm run typecheck --prefix frontend
npm test --prefix frontend
npm run format:check --prefix frontend
python scripts/build-ui-bundle.py
python scripts/build-ui-bundle.py --check
```

`npm run build --prefix frontend` 只生成 `frontend/dist/`。正式同源交付由 `scripts/build-ui-bundle.py` 构建 `ui.bundle.js`、写入 UI 指纹并同步 Spring 静态快照。`frontend/ui.bundle.js` 与 `campus-shopping-app/src/main/resources/static/` 都是生成产物，禁止手改。

## 页面

- 消费者：首页、商品详情、AI 导购、购物车、订单/自提/售后、账号、商户申请和邀请。
- 商户：概览、商品、库存、订单、核销、售后、成员/角色、门店和知识库。
- 平台：概览、入驻审核、商户/商品/订单监管、争议、类目和知识库。

路由与入口以 `src/main.js` 和 `src/pages/` 为准；接口字段以 [生成 HTTP 契约](../docs/api/http-api.md) 和 `src/services/api-types.ts` 为准。

## 测试

```bash
npm test --prefix frontend
python frontend/tests/suite_consumer_catalog.py
python frontend/tests/suite_orders_aftersale.py
python frontend/tests/suite_guide_and_pagination.py
python frontend/tests/suite_permissions_and_regressions.py
python frontend/tests/suite_shell_and_contracts.py
```

上述 5 个按业务域整合的套组（共享夹具见 `frontend/tests/ui_harness.py`，可用 `--case <名称>` 运行单个子场景）覆盖权限、商品图片、结算确认、退款、订单快照、价格筛选与外壳构建契约。Chromium 契约替身不能代替 Spring/MySQL 页面验收；完整矩阵与检查名见 [AI 开发流程](../docs/development/AI-WORKFLOW.md)。

本地运行测试默认把截图和结果写到 `var/verify/`。只有 CI 或明确发布证据时设置 `CAMPUS_EVIDENCE_DIR` 指向 `docs/testing/evidence`。早期的 `legacy.html` 与 `static/assets/` 已于 2026-12-02 移除（归档于 tag `archive/evidence-pre-20261202`）。
