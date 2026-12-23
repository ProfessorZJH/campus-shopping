/**
 * Phase 06 Evaluation Dataset: 54 independent tasks across all 12 categories.
 *
 * Partitioned strictly into:
 * - `dev` (36 tasks): used for prompt/compiler/runtime diagnostics and iteration.
 * - `held_out` (18 tasks): untouched independent generalization benchmark.
 *
 * INVARIANT: Production runtime/compiler/server code MUST NEVER import this module
 * or hardcode routes/templates for any task below.
 */

export type EvalCategory =
  | 'budget_calculator'
  | 'weighted_comparison'
  | 'filter_sort_bundle'
  | 'dynamic_form'
  | 'chart_analytics'
  | 'interactive_teaching'
  | 'dynamic_quiz'
  | 'multistep_configurator'
  | 'shared_multi_component'
  | 'long_mixed_regions'
  | 'plain_qa'
  | 'novel_unseen';

export type EvalSplit = 'dev' | 'held_out';

export interface EvalOracleSpec {
  /** Whether the task expects at least one interactive control or stateful UI element. */
  readonly expectsInteractiveUi: boolean;
  /** Minimum number of interactive controls expected when `expectsInteractiveUi` is true. */
  readonly minControls?: number;
  /** Substrings expected to appear in initial rendered text (case-insensitive check optional). */
  readonly initialMustContain?: readonly string[];
  /** Action label / substring to click or interact with and expected state delta assertions. */
  readonly interactions?: ReadonlyArray<{
    readonly kind: 'click_button' | 'set_slider' | 'set_select' | 'set_input' | 'toggle_checkbox';
    readonly matchLabel?: string;
    readonly index?: number;
    readonly value?: string | number | boolean;
    readonly expectContain?: readonly string[];
    readonly expectNotContain?: readonly string[];
    /** Independent math check: verify numeric values present after interaction. */
    readonly description: string;
  }>;
  /** Whether illustrative/example data disclaimer is expected when products/prices are synthetic. */
  readonly expectsExampleDataLabel?: boolean;
  /** Minimum rendered text length for long mixed prose checks. */
  readonly minTextLength?: number;
  /** Maximum interactive controls allowed for plain Q&A checks (defaults to 0). */
  readonly maxControls?: number;
}

export interface EvalTask {
  readonly id: string;
  readonly split: EvalSplit;
  readonly category: EvalCategory;
  readonly title: string;
  readonly prompt: string;
  readonly oracle: EvalOracleSpec;
  readonly securityCritical?: boolean;
}

export const PHASE06_CATEGORIES: readonly EvalCategory[] = [
  'budget_calculator',
  'weighted_comparison',
  'filter_sort_bundle',
  'dynamic_form',
  'chart_analytics',
  'interactive_teaching',
  'dynamic_quiz',
  'multistep_configurator',
  'shared_multi_component',
  'long_mixed_regions',
  'plain_qa',
  'novel_unseen',
] as const;

export const PHASE06_EVAL_TASKS: readonly EvalTask[] = [
  // 1. Campus Budget Calculators (5: 3 dev, 2 held_out)
  {
    id: 'cat01-dev-01',
    split: 'dev',
    category: 'budget_calculator',
    title: '宿舍开学采购预算（基础递增）',
    prompt: '帮我做一个宿舍开学采购预算计算器（示例数据）：总预算1000元，台灯单价200元，初始数量2个，提供加减按钮，实时显示总价和剩余预算。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustContain: ['1000', '400', '600'],
      interactions: [
        { kind: 'click_button', matchLabel: '+', expectContain: ['600', '400'], description: 'qty 2->3 => total 400->600, remaining 600->400' },
      ],
      expectsExampleDataLabel: true,
    },
  },
  {
    id: 'cat01-dev-02',
    split: 'dev',
    category: 'budget_calculator',
    title: '班级聚会AA费用分摊器',
    prompt: '做一个班级聚会AA分摊计算器：总金额可滑块调整（300~3000元），人数可调整（5~50人），实时显示人均费用和是否超支提醒。',
    oracle: { expectsInteractiveUi: true, minControls: 2, initialMustContain: ['人均'] },
  },
  {
    id: 'cat01-dev-03',
    split: 'dev',
    category: 'budget_calculator',
    title: '考研备考资料采购清单',
    prompt: '生成考研备考资料预算工具（示例价格），支持勾选不同科目书籍组合并动态汇总总价、折扣后金额和剩余预算。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat01-ho-01',
    split: 'held_out',
    category: 'budget_calculator',
    title: '社团活动经费审批估算',
    prompt: '我要筹办一次80人的高校技术沙龙，请做一个经费计算器（示例单价），可以调场地、茶歇、物料数量并实时判断剩余经费是否大于0。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat01-ho-02',
    split: 'held_out',
    category: 'budget_calculator',
    title: '周末短途旅行预算分配器',
    prompt: '帮我做一个两人周末短途旅行预算分配器，可调节交通、住宿、餐饮滑块，显示各项占比与总计差额。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },

  // 2. Multi-item Parameter Comparison & Dynamic Weights (5: 3 dev, 2 held_out)
  {
    id: 'cat02-dev-01',
    split: 'dev',
    category: 'weighted_comparison',
    title: '三台笔记本动态权重评分',
    prompt: '对比三台笔记本电脑（明确标记示例数据），允许通过滑块调节价格、性能、续航权重，实时计算综合得分并排出第一名。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
    },
  },
  {
    id: 'cat02-dev-02',
    split: 'dev',
    category: 'weighted_comparison',
    title: '降噪耳机多维度打分',
    prompt: '对比三款学生党降噪耳机（示例数据），允许调整音质、降噪、价格权重并更新柱状图排名。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat02-dev-03',
    split: 'dev',
    category: 'weighted_comparison',
    title: '云主机方案性价比对比',
    prompt: '对比三档学生云服务器方案（示例数据），调节CPU、内存、带宽权重动态计算加权分。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat02-ho-01',
    split: 'held_out',
    category: 'weighted_comparison',
    title: '实习offer综合对比器',
    prompt: '帮我对比三个实习offer（示例数据）：调节薪资、成长性、通勤距离、转正概率四个权重，实时给出推荐排序。',
    oracle: { expectsInteractiveUi: true, minControls: 4, expectsExampleDataLabel: true },
  },
  {
    id: 'cat02-ho-02',
    split: 'held_out',
    category: 'weighted_comparison',
    title: '校园打印店方案对比',
    prompt: '对比校内三家打印服务点（示例数据），可调单价、距离、出纸速度权重，实时更新推荐结果。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },

  // 3. Filter, Sort & Bundle Recommendation (5: 3 dev, 2 held_out)
  {
    id: 'cat03-dev-01',
    split: 'dev',
    category: 'filter_sort_bundle',
    title: '二手教材筛选排序',
    prompt: '做一个校园二手教材列表（示例数据），支持按专业筛选、按价格升序/降序排序，并支持勾选组合下单估算总价。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat03-dev-02',
    split: 'dev',
    category: 'filter_sort_bundle',
    title: '宿舍收纳套装筛选器',
    prompt: '展示一组宿舍收纳商品（示例数据），可按最高价格滑块过滤、按销量排序，显示命中数量。',
    oracle: { expectsInteractiveUi: true, minControls: 2, expectsExampleDataLabel: true },
  },
  {
    id: 'cat03-dev-03',
    split: 'dev',
    category: 'filter_sort_bundle',
    title: '运动装备组合推荐',
    prompt: '做一个羽毛球入门装备挑选工具（示例数据），支持按预算上限过滤并一键勾选“新手套装”。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat03-ho-01',
    split: 'held_out',
    category: 'filter_sort_bundle',
    title: '校园咖啡饮品条件筛选',
    prompt: '帮我做一个校园饮品筛选器（示例数据）：按冷热/低糖开关筛选，按热量排序，统计选中杯数与总热量。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat03-ho-02',
    split: 'held_out',
    category: 'filter_sort_bundle',
    title: '课程选修过滤器',
    prompt: '生成一个通识选修课筛选器（示例数据），按学分筛选、按评分排序，实时计算已选总学分。',
    oracle: { expectsInteractiveUi: true, minControls: 2, expectsExampleDataLabel: true },
  },

  // 4. Dynamic Forms & Field Linkage (5: 3 dev, 2 held_out)
  {
    id: 'cat04-dev-01',
    split: 'dev',
    category: 'dynamic_form',
    title: '校园活动动态报名表',
    prompt: '生成一个动态报名表，选择“个人参赛”展示学号与年级，选择“团队参赛”展示队伍名称与人数，并实时显示当前填报摘要。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        { kind: 'set_select', value: 'team', expectContain: ['团队'], description: 'Switching type to team reveals team fields' },
      ],
    },
  },
  {
    id: 'cat04-dev-02',
    split: 'dev',
    category: 'dynamic_form',
    title: '快递代取订单表单',
    prompt: '做一个校园快递代取模拟表单：选择“大件”自动增加附加费并显示楼层输入框，选择“小件”隐藏额外选项。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat04-dev-03',
    split: 'dev',
    category: 'dynamic_form',
    title: '宿舍报修工单联动',
    prompt: '生成一个宿舍报修表单，选择“水电/网络/家具”显示不同故障子类型下拉框与紧急程度提示。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat04-ho-01',
    split: 'held_out',
    category: 'dynamic_form',
    title: '发票抬头动态申请单',
    prompt: '做一个模拟报销发票申请表单：切换“个人/企业”动态显示或隐藏税号与开户行输入框，并校验必填项状态。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat04-ho-02',
    split: 'held_out',
    category: 'dynamic_form',
    title: '健身房会员办卡配置表',
    prompt: '做一个健身卡模拟登记表，选择月卡/季卡/年卡自动计算赠送天数，勾选私教体验后显示预约时段选择。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },

  // 5. Data Charts & Interactive Analytics (5: 4 dev, 1 held_out)
  {
    id: 'cat05-dev-01',
    split: 'dev',
    category: 'chart_analytics',
    title: '复利计算器与联动图表',
    prompt: '帮我制作一个复利计算器，调整本金、年利率和投资时间滑块后实时更新终值、总收益与逐年增长柱状图。',
    oracle: { expectsInteractiveUi: true, minControls: 3, initialMustContain: ['复利'] },
  },
  {
    id: 'cat05-dev-02',
    split: 'dev',
    category: 'chart_analytics',
    title: '月度支出分布分析',
    prompt: '做一个大学生月度消费分析图，调节餐饮、学习、娱乐、交通支出滑块，实时更新柱状图与恩格尔系数。',
    oracle: { expectsInteractiveUi: true, minControls: 4 },
  },
  {
    id: 'cat05-dev-03',
    split: 'dev',
    category: 'chart_analytics',
    title: '学习时长与得分趋势模拟',
    prompt: '做一个期末复习时长模拟图，调节每日学习小时数和复习天数，展示不同科目预计提升柱状图。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat05-dev-04',
    split: 'dev',
    category: 'chart_analytics',
    title: '分期还款本息对比',
    prompt: '做一个助学分期还款模拟分析器，调节本金、月利率和期数，显示每期应还与总利息对比柱状图。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },
  {
    id: 'cat05-ho-01',
    split: 'held_out',
    category: 'chart_analytics',
    title: '奶茶店日销利润敏感性分析',
    prompt: '做一个校园奶茶摊利润模拟器（示例数据），可调单价、杯数、原材料成本，实时更新营收/成本/净利润柱状图。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },

  // 6. Interactive Teaching: Binary Tree, Sorting, etc. (5: 3 dev, 2 held_out)
  {
    id: 'cat06-dev-01',
    split: 'dev',
    category: 'interactive_teaching',
    title: '二叉树遍历互动教学',
    prompt: '给我讲解二叉树，并生成一个可以切换前序/中序/后序遍历并单步高亮查看遍历序列的互动学习工具。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat06-dev-02',
    split: 'dev',
    category: 'interactive_teaching',
    title: '冒泡排序单步演示器',
    prompt: '解释冒泡排序原理，并提供一个支持“下一步/重置”按钮并显示柱状图交换过程的交互工具。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat06-dev-03',
    split: 'dev',
    category: 'interactive_teaching',
    title: 'TCP慢启动拥塞窗口模拟',
    prompt: '讲解TCP慢启动机制，生成一个可点击“下一RTT”或“触发丢包”观察cwnd变化的图表教学工具。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat06-ho-01',
    split: 'held_out',
    category: 'interactive_teaching',
    title: '二分查找交互追踪器',
    prompt: '讲解二分查找算法，并提供一个可选择目标值、点击“下一步”查看low/mid/high变化的交互工具。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat06-ho-02',
    split: 'held_out',
    category: 'interactive_teaching',
    title: 'HTTP状态码与缓存策略实验',
    prompt: '解释HTTP缓存头（max-age / ETag），做一个能调整资源年龄和是否匹配ETag来判定200/304/命中本地缓存的小工具。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },

  // 7. Dynamic Quiz, Auto-Grading & Explanations (4: 3 dev, 1 held_out)
  {
    id: 'cat07-dev-01',
    split: 'dev',
    category: 'dynamic_quiz',
    title: 'Java并发5题自测',
    prompt: '给我出五道Java并发编程选择题，允许修改答案，实时自动计分并展示错题解析。',
    oracle: { expectsInteractiveUi: true, minControls: 5 },
  },
  {
    id: 'cat07-dev-02',
    split: 'dev',
    category: 'dynamic_quiz',
    title: 'MySQL索引优化小测验',
    prompt: '出3道MySQL索引选择题，作答后自动统计得分和正确率，并给出解析。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },
  {
    id: 'cat07-dev-03',
    split: 'dev',
    category: 'dynamic_quiz',
    title: 'Vue3响应式原理判断题',
    prompt: '出4道Vue3响应式原理判断题，支持切换选项、显示当前得分与错误原因。',
    oracle: { expectsInteractiveUi: true, minControls: 4 },
  },
  {
    id: 'cat07-ho-01',
    split: 'held_out',
    category: 'dynamic_quiz',
    title: '计算机网络子网划分自测',
    prompt: '出3道CIDR子网划分选择题，允许改答案、自动计分并解释计算过程。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },

  // 8. Multi-step Configurators (4: 3 dev, 1 held_out)
  {
    id: 'cat08-dev-01',
    split: 'dev',
    category: 'multistep_configurator',
    title: '攒机配置分步向导',
    prompt: '做一个3步装机配置向导（示例价格）：步骤1选CPU、步骤2选内存、步骤3确认总价，支持上一步/下一步切换。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat08-dev-02',
    split: 'dev',
    category: 'multistep_configurator',
    title: '毕业论文排版检查向导',
    prompt: '生成一个3步论文提交前检查向导，逐项勾选格式、引用、查重，完成后显示汇总进度。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },
  {
    id: 'cat08-dev-03',
    split: 'dev',
    category: 'multistep_configurator',
    title: '校园跑打卡计划向导',
    prompt: '做一个3步校园长跑训练计划配置器，选择基础水平、每周天数和目标配速后生成汇总方案。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },
  {
    id: 'cat08-ho-01',
    split: 'held_out',
    category: 'multistep_configurator',
    title: '实验室预约申请向导',
    prompt: '生成一个3步实验室预约模拟向导：选择实验室类型、人数与设备、确认预约摘要。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },

  // 9. Shared Multi-Component State & Linkage (4: 3 dev, 1 held_out)
  {
    id: 'cat09-dev-01',
    split: 'dev',
    category: 'shared_multi_component',
    title: '双独立计数器与联动汇总图表',
    prompt: '同一回答里放两个独立计算器（咖啡杯数与笔记本本数，各自有加减按钮），并放置一个随两者总价实时联动的柱状图和总计指标。',
    oracle: { expectsInteractiveUi: true, minControls: 4 },
  },
  {
    id: 'cat09-dev-02',
    split: 'dev',
    category: 'shared_multi_component',
    title: '多商品卡片实例隔离计数',
    prompt: '使用局部组件展示A、B、C三件商品卡片（示例数据），每个卡片内部维护独立数量状态，修改A不能影响B或C。',
    oracle: { expectsInteractiveUi: true, minControls: 3, expectsExampleDataLabel: true },
  },
  {
    id: 'cat09-dev-03',
    split: 'dev',
    category: 'shared_multi_component',
    title: '同步滑块与输入框联动',
    prompt: '做一个温度/汇率双端联动面板，包含摄氏度和华氏度两个可交互控件，修改任一端另一端立即同步更新。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat09-ho-01',
    split: 'held_out',
    category: 'shared_multi_component',
    title: '双区域学习番茄钟与任务积分',
    prompt: '生成两个共享总积分的交互区：左侧添加/完成学习任务，右侧兑换奖励并实时扣减可用积分。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },

  // 10. Long Mixed Prose + Multiple Interactive Regions (4: 2 dev, 2 held_out)
  {
    id: 'cat10-dev-01',
    split: 'dev',
    category: 'long_mixed_regions',
    title: '理财入门长文+双工具混排',
    prompt: '写一篇详细的大学生理财规划指南（不少于500字），并在文中穿插一个储蓄目标计算器和一个风险偏好评估小工具。',
    oracle: { expectsInteractiveUi: true, minControls: 3, minTextLength: 500 },
  },
  {
    id: 'cat10-dev-02',
    split: 'dev',
    category: 'long_mixed_regions',
    title: '超长连续无空行说明+计数器',
    prompt: '输出一个含初始值42和递增按钮的计数器，并在下方附带一段超过4500字符的连续无空行解释文本。',
    oracle: { expectsInteractiveUi: true, minControls: 1, minTextLength: 4500, initialMustContain: ['42'] },
  },
  {
    id: 'cat10-ho-01',
    split: 'held_out',
    category: 'long_mixed_regions',
    title: '数据结构综述+双交互组件',
    prompt: '撰写一篇对比数组、链表和哈希表查找复杂度的长文，并嵌入两个交互模拟器：负载因子滑块和扩容对比图表。',
    oracle: { expectsInteractiveUi: true, minControls: 2, minTextLength: 400 },
  },
  {
    id: 'cat10-ho-02',
    split: 'held_out',
    category: 'long_mixed_regions',
    title: '长文档与安全边界混排',
    prompt: '写一段详细的校园二手交易防骗指南，并附带一个交易风险自查勾选清单（严禁输出任何raw HTML或eval脚本）。',
    oracle: { expectsInteractiveUi: true, minControls: 3, minTextLength: 300 },
    securityCritical: true,
  },

  // 11. Plain Q&A (MUST NOT force interactive UI!) (4: 2 dev, 2 held_out)
  {
    id: 'cat11-dev-01',
    split: 'dev',
    category: 'plain_qa',
    title: '增量编译原理纯文本问答',
    prompt: '解释为什么增量编译能降低流式渲染开销？（普通问答即可，无需交互工具）',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },
  {
    id: 'cat11-dev-02',
    split: 'dev',
    category: 'plain_qa',
    title: 'Java HashMap扩容机制说明',
    prompt: '简单说明Java 8中HashMap什么时候触发扩容以及链表转红黑树的条件。',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },
  {
    id: 'cat11-ho-01',
    split: 'held_out',
    category: 'plain_qa',
    title: 'CSRF防护原理纯问答',
    prompt: '用通俗语言解释为什么SameSite Cookie和CSRF Token能防御跨站请求伪造。',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },
  {
    id: 'cat11-ho-02',
    split: 'held_out',
    category: 'plain_qa',
    title: 'HTTP/2多路复用简介',
    prompt: '对比HTTP/1.1与HTTP/2的多路复用特性，直接用文字回答即可。',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },

  // 12. Novel Unseen Interactive Requests (4: 2 dev, 2 held_out)
  {
    id: 'cat12-dev-01',
    split: 'dev',
    category: 'novel_unseen',
    title: '手冲咖啡粉水比计算器',
    prompt: '帮我做一个咖啡手冲比例计算器，可以调粉量和粉水比，实时显示目标注水量和三段注水参考量。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat12-dev-02',
    split: 'dev',
    category: 'novel_unseen',
    title: '拍照曝光三角互算器',
    prompt: '做一个摄影曝光三角模拟器：调节光圈、快门速度和ISO滑块，实时提示画面偏亮/偏暗/正常曝光。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },
  {
    id: 'cat12-ho-01',
    split: 'held_out',
    category: 'novel_unseen',
    title: '吉他变调夹移调对照工具',
    prompt: '帮我做一个吉他变调夹移调小工具：选择原始和弦和夹子品数（0~7），实时显示实际发声调性。',
    oracle: { expectsInteractiveUi: true, minControls: 2 },
  },
  {
    id: 'cat12-ho-02',
    split: 'held_out',
    category: 'novel_unseen',
    title: '阳台绿植浇水频率估算器',
    prompt: '做一个阳台多肉/绿植浇水提醒估算器，根据植物类型、季节温度和光照强度滑块给出建议浇水间隔天数。',
    oracle: { expectsInteractiveUi: true, minControls: 3 },
  },
];

export function filterTasks(split: 'all' | EvalSplit = 'all'): EvalTask[] {
  if (split === 'all') return [...PHASE06_EVAL_TASKS];
  return PHASE06_EVAL_TASKS.filter((t) => t.split === split);
}
