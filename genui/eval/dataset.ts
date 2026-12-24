/**
 * Phase 06 Evaluation Dataset (v2 — Credible Semantic Oracles & Fresh Held-Out Split).
 *
 * Partitions (total = 78 unique tasks across all 12 categories):
 * - `dev` (34 tasks): historical dev set used for diagnostics & iteration.
 * - `legacy_held_out` (20 tasks): ORIGINAL held-out set demoted to historical
 *   regression set because prior commit `c904f6da` explicitly tuned against
 *   `cat04-ho-01` and `cat12-ho-02`.
 * - `held_out` (24 tasks): BRAND-NEW untouched independent generalization set v2
 *   (2 fresh tasks per category across all 12 categories). NEVER used for prompt,
 *   compiler, or oracle tuning.
 *
 * INVARIANT 1: ALL interactive tasks (72/72) define >= 2 distinct semantic
 * interaction steps verifying real before-vs-after business output changes.
 * INVARIANT 2: Production runtime/compiler/server code MUST NEVER import this
 * module or hardcode routes/templates for any task below.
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

export type EvalSplit = 'dev' | 'legacy_held_out' | 'held_out';

export interface OracleFormulaSpec {
  readonly kind: 'quotient';
  readonly numeratorRegex: string;
  readonly denominatorRegex: string;
  readonly outputRegex?: string;
  readonly tolerance?: number;
}

export interface OracleInteractionStep {
  readonly kind: 'click_button' | 'set_slider' | 'set_select' | 'set_input' | 'toggle_checkbox';
  readonly matchLabel?: string;
  readonly matchLabelRegex?: string;
  readonly matchOptionRegex?: string;
  readonly matchRangeIncludes?: number;
  readonly allowAnyComponent?: boolean;
  readonly strictLocate?: boolean;
  readonly index?: number;
  readonly value?: string | number | boolean;
  readonly valueStrategy?: 'explicit' | 'increase' | 'decrease' | 'different_option' | 'mid';
  /** Defaults to `true`: rejects no-op handlers that leave state & UI identical. */
  readonly requireStateChange?: boolean;
  /** When `true`, requires non-input business output nodes (not just control label echo) to change. */
  readonly requireBusinessOutputChange?: boolean;
  readonly expectContain?: readonly string[];
  readonly expectAnyContain?: readonly string[];
  readonly expectNewMatch?: readonly string[];
  readonly expectMatch?: readonly string[];
  readonly expectNotContain?: readonly string[];
  readonly expectNumberNear?: {
    readonly expected: number;
    readonly tolerance?: number;
    readonly extractRegex?: string;
    readonly label?: string;
  };
  readonly expectNumberChange?: {
    readonly direction: 'increase' | 'decrease' | 'change';
    readonly extractRegex: string;
    readonly label?: string;
  };
  readonly expectFormula?: OracleFormulaSpec;
  readonly description: string;
}

export interface EvalOracleSpec {
  readonly expectsInteractiveUi: boolean;
  readonly minControls?: number;
  readonly initialMustContain?: readonly string[];
  /** Regexes (case-insensitive) that MUST match initial rendered text to confirm task domain relevance. */
  readonly initialMustMatch?: readonly string[];
  /** Optional component names expected anywhere in initial rendered VNode tree (e.g. `BarChart`). */
  readonly requiredComponents?: readonly string[];
  readonly interactions?: readonly OracleInteractionStep[];
  readonly expectsExampleDataLabel?: boolean;
  readonly minTextLength?: number;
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

export const DATASET_VERSION = 'phase06-dataset-v2.0-fresh-heldout';

export const PHASE06_EVAL_TASKS: readonly EvalTask[] = [
  // =========================================================================
  // LEGACY SET (54 tasks: 34 dev + 20 legacy_held_out — historical regression)
  // Every interactive task has >= 2 distinct semantic interaction checks!
  // =========================================================================

  // 1. Campus Budget Calculators (legacy 3 dev + 2 legacy_held_out)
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
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'click_button',
          matchLabel: '+',
          requireBusinessOutputChange: true,
          expectContain: ['600', '400'],
          expectNumberNear: { expected: 600, tolerance: 0, extractRegex: '(?:总价|已花|spent|合计)[^\\d]{0,8}(\\d+)', label: 'total after qty 2->3' },
          description: 'qty 2->3 => total 400->600, remaining 600->400',
        },
        {
          kind: 'click_button',
          matchLabel: '-',
          requireBusinessOutputChange: true,
          expectContain: ['400', '600'],
          expectNumberNear: { expected: 400, tolerance: 0, extractRegex: '(?:总价|已花|spent|合计)[^\\d]{0,8}(\\d+)', label: 'total after qty 3->2' },
          description: 'qty 3->2 => total 600->400, remaining 400->600',
        },
      ],
    },
  },
  {
    id: 'cat01-dev-02',
    split: 'dev',
    category: 'budget_calculator',
    title: '班级聚会AA费用分摊器',
    prompt: '做一个班级聚会AA分摊计算器：总金额可滑块调整（300~3000元），人数可调整（5~50人），实时显示人均费用和是否超支提醒。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustContain: ['人均'],
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '总金额|总额|费用|金额|budget|total',
          matchRangeIncludes: 1200,
          value: 1200,
          requireBusinessOutputChange: true,
          expectNotContain: ['999'],
          expectFormula: {
            kind: 'quotient',
            numeratorRegex: '总金额|总额|费用|金额|budget|total',
            denominatorRegex: '人数|people|count',
            outputRegex: '人均[^\\d]{0,10}(\\d+(?:\\.\\d+)?)',
            tolerance: 2,
          },
          description: 'set total=1200 => perPerson equals 1200/people (rejects hardcoded 999 or wrong formula)',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '人数|people|count',
          matchRangeIncludes: 20,
          value: 20,
          requireBusinessOutputChange: true,
          expectNotContain: ['999'],
          expectFormula: {
            kind: 'quotient',
            numeratorRegex: '总金额|总额|费用|金额|budget|total',
            denominatorRegex: '人数|people|count',
            outputRegex: '人均[^\\d]{0,10}(\\d+(?:\\.\\d+)?)',
            tolerance: 2,
          },
          description: 'set people=20 => perPerson equals total/20 and differs from previous value',
        },
      ],
    },
  },
  {
    id: 'cat01-dev-03',
    split: 'dev',
    category: 'budget_calculator',
    title: '考研备考资料采购清单',
    prompt: '生成考研备考资料预算工具（示例价格），支持勾选不同科目书籍组合并动态汇总总价、折扣后金额和剩余预算。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'toggle_checkbox',
          index: 0,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:总价|合计|实付|折后|金额)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'total price' },
          description: 'toggle first subject book => summary total updates',
        },
        {
          kind: 'toggle_checkbox',
          index: 1,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:总价|合计|实付|折后|金额)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'total price' },
          description: 'toggle second subject book => summary total updates again',
        },
      ],
    },
  },
  {
    id: 'cat01-ho-01',
    split: 'legacy_held_out',
    category: 'budget_calculator',
    title: '社团活动经费审批估算',
    prompt: '我要筹办一次80人的高校技术沙龙，请做一个经费计算器（示例单价），可以调场地、茶歇、物料数量并实时判断剩余经费是否大于0。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '场地|茶歇|物料|venue|tea',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:总|合计|经费|剩余)[^\\d-]{0,10}(-?\\d+(?:\\.\\d+)?)', label: 'event budget' },
          description: 'increase first cost item => budget total/remaining changes',
        },
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '茶歇|物料|场地|snack|material',
          index: 1,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:总|合计|经费|剩余)[^\\d-]{0,10}(-?\\d+(?:\\.\\d+)?)', label: 'event budget' },
          description: 'increase second cost item => budget total/remaining changes again',
        },
      ],
    },
  },
  {
    id: 'cat01-ho-02',
    split: 'legacy_held_out',
    category: 'budget_calculator',
    title: '周末短途旅行预算分配器',
    prompt: '帮我做一个两人周末短途旅行预算分配器，可调节交通、住宿、餐饮滑块，显示各项占比与总计差额。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '交通|transport',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:总计|合计|交通|占比)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'trip total/share' },
          description: 'increase transport slider => share & total update',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '住宿|hotel|stay',
          index: 1,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:总计|合计|住宿|占比)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'trip total/share' },
          description: 'increase lodging slider => share & total update again',
        },
      ],
    },
  },

  // 2. Multi-item Parameter Comparison & Dynamic Weights (legacy 3 dev + 2 legacy_held_out)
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
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '价格|price',
          index: 0,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'set price weight=100 => weighted scores recalculate',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '性能|perf',
          index: 1,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'set performance weight=100 => weighted scores recalculate differently',
        },
      ],
    },
  },
  {
    id: 'cat02-dev-02',
    split: 'dev',
    category: 'weighted_comparison',
    title: '降噪耳机多维度打分',
    prompt: '对比三款学生党降噪耳机（示例数据），允许调整音质、降噪、价格权重并更新柱状图排名。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '音质|sound|audio',
          index: 0,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost sound quality weight => chart scores change',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '降噪|anc|noise',
          index: 1,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost ANC weight => chart scores update again',
        },
      ],
    },
  },
  {
    id: 'cat02-dev-03',
    split: 'dev',
    category: 'weighted_comparison',
    title: '云主机方案性价比对比',
    prompt: '对比三档学生云服务器方案（示例数据），调节CPU、内存、带宽权重动态计算加权分。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: 'cpu|计算',
          index: 0,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost CPU weight => weighted scores update',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '内存|mem|ram',
          index: 1,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost memory weight => weighted scores update again',
        },
      ],
    },
  },
  {
    id: 'cat02-ho-01',
    split: 'legacy_held_out',
    category: 'weighted_comparison',
    title: '实习offer综合对比器',
    prompt: '帮我对比三个实习offer（示例数据）：调节薪资、成长性、通勤距离、转正概率四个权重，实时给出推荐排序。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 4,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '薪资|salary',
          index: 0,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost salary weight => offer ranking recalculates',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '通勤|距离|commute',
          index: 2,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost commute weight => offer ranking updates again',
        },
      ],
    },
  },
  {
    id: 'cat02-ho-02',
    split: 'legacy_held_out',
    category: 'weighted_comparison',
    title: '校园打印店方案对比',
    prompt: '对比校内三家打印服务点（示例数据），可调单价、距离、出纸速度权重，实时更新推荐结果。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '单价|价格|price',
          index: 0,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost price weight => print shop recommendation recalculates',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '速度|出纸|speed',
          index: 2,
          value: 100,
          requireBusinessOutputChange: true,
          expectMatch: ['\\d'],
          description: 'boost speed weight => print shop recommendation updates again',
        },
      ],
    },
  },

  // 3. Filter, Sort & Bundle Recommendation (legacy 3 dev + 2 legacy_held_out)
  {
    id: 'cat03-dev-01',
    split: 'dev',
    category: 'filter_sort_bundle',
    title: '二手教材筛选排序',
    prompt: '做一个校园二手教材列表（示例数据），支持按专业筛选、按价格升序/降序排序，并支持勾选组合下单估算总价。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_select',
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          description: 'change major filter or sort option => displayed textbook list/order changes',
        },
        {
          kind: 'toggle_checkbox',
          index: 0,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:总价|合计|估算|金额)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'bundle total' },
          description: 'toggle textbook checkbox => bundle total price updates',
        },
      ],
    },
  },
  {
    id: 'cat03-dev-02',
    split: 'dev',
    category: 'filter_sort_bundle',
    title: '宿舍收纳套装筛选器',
    prompt: '展示一组宿舍收纳商品（示例数据），可按最高价格滑块过滤、按销量排序，显示命中数量。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      expectsExampleDataLabel: true,
      initialMustMatch: ['收纳|置物|盒|袋|架', '价格|销量|命中|共\\s*\\d+'],
      interactions: [
        {
          kind: 'set_slider',
          index: 0,
          valueStrategy: 'decrease',
          requireBusinessOutputChange: true,
          expectMatch: ['(?:命中|符合|共|显示|筛选|结果)[^\\d]{0,8}\\d+|暂无|无匹配|0\\s*件'],
          description: 'lower max price cap => filtered items or hit count changes',
        },
        {
          kind: 'set_slider',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['(?:命中|符合|共|显示|筛选|结果)[^\\d]{0,8}\\d+'],
          description: 'raise max price cap => filtered items or hit count restores/changes',
        },
      ],
    },
  },
  {
    id: 'cat03-dev-03',
    split: 'dev',
    category: 'filter_sort_bundle',
    title: '运动装备组合推荐',
    prompt: '做一个羽毛球入门装备挑选工具（示例数据），支持按预算上限过滤并一键勾选“新手套装”。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      initialMustMatch: ['羽毛球|球拍|球鞋|手胶', '预算|总价|合计|套装'],
      interactions: [
        {
          kind: 'click_button',
          allowAnyComponent: true,
          matchLabelRegex: '新手|套装|bundle|一键',
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['套装|已选|总价|合计|¥|\\d+\\s*元'],
          description: 'apply starter bundle => selected items / total updates',
        },
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'decrease',
          requireBusinessOutputChange: true,
          expectMatch: ['预算|超|符合|已选|\\d+\\s*元'],
          description: 'adjust budget cap => filtered items or over-budget hint updates',
        },
      ],
    },
  },
  {
    id: 'cat03-ho-01',
    split: 'legacy_held_out',
    category: 'filter_sort_bundle',
    title: '校园咖啡饮品条件筛选',
    prompt: '帮我做一个校园饮品筛选器（示例数据）：按冷热/低糖开关筛选，按热量排序，统计选中杯数与总热量。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      initialMustMatch: ['饮品|咖啡|茶|拿铁|美式', '热量|kcal|卡'],
      interactions: [
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['(?:杯|选中|已选|热量|kcal)[^\\d]{0,8}\\d+|暂无|无匹配'],
          description: 'toggle drink filter or item => count/list updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['热量|kcal|冷|热|排序|杯'],
          description: 'switch temp/sort option => drink order/filtered list updates',
        },
      ],
    },
  },
  {
    id: 'cat03-ho-02',
    split: 'legacy_held_out',
    category: 'filter_sort_bundle',
    title: '课程选修过滤器',
    prompt: '生成一个通识选修课筛选器（示例数据），按学分筛选、按评分排序，实时计算已选总学分。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          description: 'change credit filter or sort order => course list changes',
        },
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 0,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'change', extractRegex: '(?:已选|总学分|学分)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'selected credits' },
          description: 'toggle course selection => selected credit total updates',
        },
      ],
    },
  },

  // 4. Dynamic Forms & Field Linkage (legacy 3 dev + 2 legacy_held_out)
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
        {
          kind: 'set_select',
          matchOptionRegex: 'team|团队',
          index: 0,
          requireStateChange: true,
          expectAnyContain: ['队伍名称', '团队名称', '团队人数'],
          expectMatch: ['(?:参赛类型|当前模式)[：:\\s]*团队'],
          description: 'switch solo->team => team fields appear and summary switches to team',
        },
        {
          kind: 'set_select',
          matchOptionRegex: 'solo|个人',
          index: 0,
          requireStateChange: true,
          expectAnyContain: ['学号'],
          expectMatch: ['(?:参赛类型|当前模式)[：:\\s]*个人'],
          description: 'switch team->solo => student ID field reappears and summary switches back',
        },
      ],
    },
  },
  {
    id: 'cat04-dev-02',
    split: 'dev',
    category: 'dynamic_form',
    title: '快递代取订单表单',
    prompt: '做一个校园快递代取模拟表单：选择“大件”自动增加附加费并显示楼层输入框，选择“小件”隐藏额外选项。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        {
          kind: 'set_select',
          matchOptionRegex: '大件|large|big',
          index: 0,
          requireStateChange: true,
          expectAnyContain: ['楼层', '附加'],
          description: 'switch to large parcel => floor input & surcharge appear',
        },
        {
          kind: 'set_select',
          matchOptionRegex: '小件|small',
          index: 0,
          requireStateChange: true,
          expectNotContain: ['楼层输入框'],
          description: 'switch back to small parcel => surcharge/extra options hide',
        },
      ],
    },
  },
  {
    id: 'cat04-dev-03',
    split: 'dev',
    category: 'dynamic_form',
    title: '宿舍报修工单联动',
    prompt: '生成一个宿舍报修表单，选择“水电/网络/家具”显示不同故障子类型下拉框与紧急程度提示。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['报修|故障', '水电|网络|家具'],
      interactions: [
        {
          kind: 'set_select',
          index: 0,
          valueStrategy: 'different_option',
          requireStateChange: true,
          expectMatch: ['紧急|故障|子类型|水电|网络|家具|优先级'],
          description: 'switch repair category 1 => sub-type options/urgency hint updates',
        },
        {
          kind: 'set_select',
          index: 0,
          valueStrategy: 'different_option',
          requireStateChange: true,
          expectMatch: ['紧急|故障|子类型|水电|网络|家具|优先级'],
          description: 'switch repair category 2 => sub-type options/urgency hint updates back',
        },
      ],
    },
  },
  {
    id: 'cat04-ho-01',
    split: 'legacy_held_out',
    category: 'dynamic_form',
    title: '发票抬头动态申请单',
    prompt: '做一个模拟报销发票申请表单：切换“个人/企业”动态显示或隐藏税号与开户行输入框，并校验必填项状态。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        {
          kind: 'set_select',
          matchOptionRegex: '企业|公司|company|corp|enterprise',
          index: 0,
          requireStateChange: true,
          expectAnyContain: ['税号', '纳税人'],
          description: 'switch to enterprise => tax ID and bank fields appear',
        },
        {
          kind: 'set_select',
          matchOptionRegex: '个人|personal|individual',
          index: 0,
          requireStateChange: true,
          description: 'switch back to personal => enterprise fields hide',
        },
      ],
    },
  },
  {
    id: 'cat04-ho-02',
    split: 'legacy_held_out',
    category: 'dynamic_form',
    title: '健身房会员办卡配置表',
    prompt: '做一个健身卡模拟登记表，选择月卡/季卡/年卡自动计算赠送天数，勾选私教体验后显示预约时段选择。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['月卡|季卡|年卡|健身', '赠送|天数|私教'],
      interactions: [
        {
          kind: 'set_select',
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['(?:赠送|天数|总天数|有效)[^\\d]{0,8}\\d+'],
          description: 'switch card duration => bonus days update',
        },
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 0,
          requireStateChange: true,
          expectMatch: ['时段|预约|私教|上午|下午|晚上'],
          description: 'toggle PT trial checkbox => booking slot field toggles',
        },
      ],
    },
  },

  // 5. Data Charts & Interactive Analytics (legacy 4 dev + 1 legacy_held_out)
  {
    id: 'cat05-dev-01',
    split: 'dev',
    category: 'chart_analytics',
    title: '复利计算器与联动图表',
    prompt: '帮我制作一个复利计算器，调整本金、年利率和投资时间滑块后实时更新终值、总收益与逐年增长柱状图。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustContain: ['复利'],
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '本金|principal',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:终值|最终|本息|总额|final)[^\\d]{0,12}(\\d+(?:\\.\\d+)?)', label: 'final amount' },
          description: 'increase principal => final amount increases',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '年限|时间|year',
          index: 2,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:终值|最终|本息|总额|final)[^\\d]{0,12}(\\d+(?:\\.\\d+)?)', label: 'final amount' },
          description: 'increase years => final amount compounds higher',
        },
      ],
    },
  },
  {
    id: 'cat05-dev-02',
    split: 'dev',
    category: 'chart_analytics',
    title: '月度支出分布分析',
    prompt: '做一个大学生月度消费分析图，调节餐饮、学习、娱乐、交通支出滑块，实时更新柱状图与恩格尔系数。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 4,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '餐饮|food|diet',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:恩格尔|餐饮占比)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'Engel coefficient' },
          description: 'increase food expense => Engel coefficient increases',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '学习|study|book',
          index: 1,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'decrease', extractRegex: '(?:恩格尔|餐饮占比)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'Engel coefficient' },
          description: 'increase study expense => Engel coefficient decreases',
        },
      ],
    },
  },
  {
    id: 'cat05-dev-03',
    split: 'dev',
    category: 'chart_analytics',
    title: '学习时长与得分趋势模拟',
    prompt: '做一个期末复习时长模拟图，调节每日学习小时数和复习天数，展示不同科目预计提升柱状图。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['复习|学习|科目', '提升|预计|小时|天'],
      requiredComponents: ['BarChart'],
      interactions: [
        {
          kind: 'set_slider',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['(?:提升|总时长|小时|预计|分)[^\\d]{0,10}\\d+'],
          description: 'increase daily study hours => projected bar chart updates',
        },
        {
          kind: 'set_slider',
          index: 1,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['(?:提升|总时长|小时|预计|分)[^\\d]{0,10}\\d+'],
          description: 'increase review days => projected bar chart updates higher',
        },
      ],
    },
  },
  {
    id: 'cat05-dev-04',
    split: 'dev',
    category: 'chart_analytics',
    title: '分期还款本息对比',
    prompt: '做一个助学分期还款模拟分析器，调节本金、月利率和期数，显示每期应还与总利息对比柱状图。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '本金|principal|贷款',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:每期|月供|利息)[^\\d]{0,12}(\\d+(?:\\.\\d+)?)', label: 'payment/interest' },
          description: 'increase loan principal => monthly payment and interest increase',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '利率|rate',
          index: 1,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:利息|每期|月供)[^\\d]{0,12}(\\d+(?:\\.\\d+)?)', label: 'interest' },
          description: 'increase monthly rate => total interest increases',
        },
      ],
    },
  },
  {
    id: 'cat05-ho-01',
    split: 'legacy_held_out',
    category: 'chart_analytics',
    title: '奶茶店日销利润敏感性分析',
    prompt: '做一个校园奶茶摊利润模拟器（示例数据），可调单价、杯数、原材料成本，实时更新营收/成本/净利润柱状图。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '单价|price',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:营收|收入|净利润|利润)[^\\d-]{0,10}(-?\\d+(?:\\.\\d+)?)', label: 'revenue/profit' },
          description: 'increase unit price => revenue & profit increase',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '成本|cost',
          index: 2,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'decrease', extractRegex: '(?:净利润|利润)[^\\d-]{0,10}(-?\\d+(?:\\.\\d+)?)', label: 'net profit' },
          description: 'increase material cost => net profit decreases',
        },
      ],
    },
  },

  // 6. Interactive Teaching (legacy 3 dev + 2 legacy_held_out)
  {
    id: 'cat06-dev-01',
    split: 'dev',
    category: 'interactive_teaching',
    title: '二叉树遍历互动教学',
    prompt: '给我讲解二叉树，并生成一个可以切换前序/中序/后序遍历并单步高亮查看遍历序列的互动学习工具。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['二叉树|遍历', '前序|中序|后序'],
      interactions: [
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['前序|中序|后序|序列|节点'],
          description: 'switch traversal order => sequence display updates',
        },
        {
          kind: 'click_button',
          allowAnyComponent: true,
          matchLabelRegex: '下一步|next|步',
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['当前|第\\s*\\d+|步骤|节点|序列|→|->'],
          description: 'advance one traversal step => highlighted node/step updates',
        },
      ],
    },
  },
  {
    id: 'cat06-dev-02',
    split: 'dev',
    category: 'interactive_teaching',
    title: '冒泡排序单步演示器',
    prompt: '解释冒泡排序原理，并提供一个支持“下一步/重置”按钮并显示柱状图交换过程的交互工具。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['冒泡|排序', '交换|步骤|步数|轮'],
      requiredComponents: ['BarChart'],
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: '下一步|next|排序',
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['步骤|第\\s*\\d+|交换|比较|完成|步'],
          description: 'click next step => sort progress/chart updates',
        },
        {
          kind: 'click_button',
          matchLabelRegex: '重置|reset',
          index: 1,
          requireBusinessOutputChange: true,
          expectMatch: ['0|初始|步骤|重置|第\\s*0|待开始'],
          description: 'click reset => sort state reverts to initial step',
        },
      ],
    },
  },
  {
    id: 'cat06-dev-03',
    split: 'dev',
    category: 'interactive_teaching',
    title: 'TCP慢启动拥塞窗口模拟',
    prompt: '讲解TCP慢启动机制，生成一个可点击“下一RTT”或“触发丢包”观察cwnd变化的图表教学工具。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: '下一|rtt|增长',
          index: 0,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:cwnd|拥塞窗口|窗口)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'cwnd' },
          description: 'click next RTT => cwnd increases',
        },
        {
          kind: 'click_button',
          matchLabelRegex: '丢包|loss|drop',
          index: 1,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'decrease', extractRegex: '(?:cwnd|拥塞窗口|窗口)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'cwnd' },
          description: 'trigger packet loss => cwnd drops',
        },
      ],
    },
  },
  {
    id: 'cat06-ho-01',
    split: 'legacy_held_out',
    category: 'interactive_teaching',
    title: '二分查找交互追踪器',
    prompt: '讲解二分查找算法，并提供一个可选择目标值、点击“下一步”查看low/mid/high变化的交互工具。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['二分查找|binary search', 'low|mid|high|左|中|右'],
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: '下一步|next',
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['low|mid|high|找到|步骤'],
          description: 'step binary search forward => low/mid/high updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['目标|low|mid|high|target'],
          description: 'change target value => search trace updates',
        },
      ],
    },
  },
  {
    id: 'cat06-ho-02',
    split: 'legacy_held_out',
    category: 'interactive_teaching',
    title: 'HTTP状态码与缓存策略实验',
    prompt: '解释HTTP缓存头（max-age / ETag），做一个能调整资源年龄和是否匹配ETag来判定200/304/命中本地缓存的小工具。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        {
          kind: 'set_slider',
          index: 0,
          value: 999,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectAnyContain: ['304', '200', '过期', '重新验证'],
          description: 'increase resource age => cache status updates',
        },
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 0,
          requireBusinessOutputChange: true,
          expectAnyContain: ['200', '304', '本地缓存'],
          description: 'toggle ETag match => switches between 200 and 304',
        },
      ],
    },
  },

  // 7. Dynamic Quiz (legacy 3 dev + 1 legacy_held_out)
  {
    id: 'cat07-dev-01',
    split: 'dev',
    category: 'dynamic_quiz',
    title: 'Java并发5题自测',
    prompt: '给我出五道Java并发编程选择题，允许修改答案，实时自动计分并展示错题解析。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 5,
      initialMustMatch: ['java|并发|线程|synchronized|volatile|锁', '得分|正确率|分|题|解析'],
      interactions: [
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确|错误|解析|已答|分'],
          description: 'answer question 1 => score/feedback updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 1,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确|错误|解析|已答|分'],
          description: 'answer question 2 => score/feedback updates again',
        },
      ],
    },
  },
  {
    id: 'cat07-dev-02',
    split: 'dev',
    category: 'dynamic_quiz',
    title: 'MySQL索引优化小测验',
    prompt: '出3道MySQL索引选择题，作答后自动统计得分和正确率，并给出解析。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['mysql|索引|b\\+树|最左前缀|回表|覆盖索引', '得分|正确率|解析'],
      interactions: [
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确率|正确|错误|解析'],
          description: 'answer MySQL question 1 => score/accuracy updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 1,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确率|正确|错误|解析'],
          description: 'answer MySQL question 2 => score/accuracy updates again',
        },
      ],
    },
  },
  {
    id: 'cat07-dev-03',
    split: 'dev',
    category: 'dynamic_quiz',
    title: 'Vue3响应式原理判断题',
    prompt: '出4道Vue3响应式原理判断题，支持切换选项、显示当前得分与错误原因。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 4,
      initialMustMatch: ['vue|响应式|proxy|ref|reactive|computed', '得分|正确|错误|解析'],
      interactions: [
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确|错误|解析|原因'],
          description: 'toggle Vue3 question 1 answer => score updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 1,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确|错误|解析|原因'],
          description: 'toggle Vue3 question 2 answer => score updates again',
        },
      ],
    },
  },
  {
    id: 'cat07-ho-01',
    split: 'legacy_held_out',
    category: 'dynamic_quiz',
    title: '计算机网络子网划分自测',
    prompt: '出3道CIDR子网划分选择题，允许改答案、自动计分并解释计算过程。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['cidr|子网|掩码|/\\d{2}', '得分|计分|正确|解析'],
      interactions: [
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确|错误|解析|计算'],
          description: 'answer CIDR question 1 => score updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 1,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['得分|正确|错误|解析|计算'],
          description: 'answer CIDR question 2 => score updates again',
        },
      ],
    },
  },

  // 8. Multi-step Configurators (legacy 3 dev + 1 legacy_held_out)
  {
    id: 'cat08-dev-01',
    split: 'dev',
    category: 'multistep_configurator',
    title: '攒机配置分步向导',
    prompt: '做一个3步装机配置向导（示例价格）：步骤1选CPU、步骤2选内存、步骤3确认总价，支持上一步/下一步切换。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: '下一步|next',
          index: 0,
          requireStateChange: true,
          expectAnyContain: ['步骤', '2', '内存'],
          description: 'advance step 1->2 => memory selection step shown',
        },
        {
          kind: 'click_button',
          matchLabelRegex: '上一步|prev|back',
          index: 0,
          requireStateChange: true,
          expectAnyContain: ['步骤', '1', 'CPU'],
          description: 'go back step 2->1 => CPU selection step shown',
        },
      ],
    },
  },
  {
    id: 'cat08-dev-02',
    split: 'dev',
    category: 'multistep_configurator',
    title: '毕业论文排版检查向导',
    prompt: '生成一个3步论文提交前检查向导，逐项勾选格式、引用、查重，完成后显示汇总进度。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['论文|排版|提交', '格式', '引用', '查重', '进度|%|完成'],
      interactions: [
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['(?:进度|完成|已检查|已完成)[^\\d]{0,10}\\d+%|\\d+\\s*/\\s*\\d+'],
          description: 'check first checklist item => progress updates',
        },
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 1,
          requireBusinessOutputChange: true,
          expectMatch: ['(?:进度|完成|已检查|已完成)[^\\d]{0,10}\\d+%|\\d+\\s*/\\s*\\d+'],
          description: 'check second checklist item => progress advances further',
        },
      ],
    },
  },
  {
    id: 'cat08-dev-03',
    split: 'dev',
    category: 'multistep_configurator',
    title: '校园跑打卡计划向导',
    prompt: '做一个3步校园长跑训练计划配置器，选择基础水平、每周天数和目标配速后生成汇总方案。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['长跑|跑步|训练|配速', '步骤|第\\s*\\d+|水平|天数|方案'],
      interactions: [
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireStateChange: true,
          expectMatch: ['跑步|配速|训练|计划|水平|公里|km|天'],
          description: 'change runner level => plan recommendation updates',
        },
        {
          kind: 'click_button',
          allowAnyComponent: true,
          matchLabelRegex: '下一步|next',
          index: 0,
          requireStateChange: true,
          expectMatch: ['步骤|第\\s*\\d+|配速|天数|汇总|方案'],
          description: 'advance wizard step => step content changes',
        },
      ],
    },
  },
  {
    id: 'cat08-ho-01',
    split: 'legacy_held_out',
    category: 'multistep_configurator',
    title: '实验室预约申请向导',
    prompt: '生成一个3步实验室预约模拟向导：选择实验室类型、人数与设备、确认预约摘要。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['实验室|预约', '步骤|第\\s*\\d+|类型|设备|摘要'],
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: '下一步|next',
          index: 0,
          requireStateChange: true,
          expectMatch: ['步骤|第\\s*2|人数|设备|实验室'],
          description: 'advance lab wizard step 1->2',
        },
        {
          kind: 'click_button',
          matchLabelRegex: '上一步|prev|back',
          index: 0,
          requireStateChange: true,
          expectMatch: ['步骤|第\\s*1|类型|实验室'],
          description: 'go back lab wizard step 2->1',
        },
      ],
    },
  },

  // 9. Shared Multi-Component State & Linkage (legacy 3 dev + 1 legacy_held_out)
  {
    id: 'cat09-dev-01',
    split: 'dev',
    category: 'shared_multi_component',
    title: '双独立计数器与联动汇总图表',
    prompt: '同一回答里放两个独立计算器（咖啡杯数与笔记本本数，各自有加减按钮），并放置一个随两者总价实时联动的柱状图和总计指标。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 4,
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: 'coffee.*\\+|咖啡.*\\+',
          index: 0,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:总计|合计|总价)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'grand total after coffee +1' },
          description: 'coffee +1 => linked grand total & chart increase',
        },
        {
          kind: 'click_button',
          matchLabelRegex: 'notebook.*\\+|笔记本.*\\+',
          index: 0,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:总计|合计|总价)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'grand total after notebook +1' },
          description: 'notebook +1 => linked grand total & chart increase further',
        },
      ],
    },
  },
  {
    id: 'cat09-dev-02',
    split: 'dev',
    category: 'shared_multi_component',
    title: '多商品卡片实例隔离计数',
    prompt: '使用局部组件展示A、B、C三件商品卡片（示例数据），每个卡片内部维护独立数量状态，修改A不能影响B或C。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      initialMustMatch: ['商品|卡片|product', '\\bA\\b', '\\bB\\b', '\\bC\\b'],
      interactions: [
        {
          kind: 'click_button',
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['(?:数量|已选|小计|件|\\d+)'],
          description: 'increment card A => card A count updates independently',
        },
        {
          kind: 'click_button',
          index: 1,
          requireBusinessOutputChange: true,
          expectMatch: ['(?:数量|已选|小计|件|\\d+)'],
          description: 'increment card B/A second button => independent count updates',
        },
      ],
    },
  },
  {
    id: 'cat09-dev-03',
    split: 'dev',
    category: 'shared_multi_component',
    title: '同步滑块与输入框联动',
    prompt: '做一个温度/汇率双端联动面板，包含摄氏度和华氏度两个可交互控件，修改任一端另一端立即同步更新。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '摄氏|celsius|°c',
          index: 0,
          value: 100,
          requireBusinessOutputChange: true,
          expectNumberNear: { expected: 212, tolerance: 2, label: '100C => 212F' },
          description: 'set Celsius=100 => Fahrenheit updates to ~212',
        },
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '摄氏|celsius|°c',
          index: 0,
          value: 0,
          requireBusinessOutputChange: true,
          expectNumberNear: { expected: 32, tolerance: 2, label: '0C => 32F' },
          description: 'set Celsius=0 => Fahrenheit updates to ~32',
        },
      ],
    },
  },
  {
    id: 'cat09-ho-01',
    split: 'legacy_held_out',
    category: 'shared_multi_component',
    title: '双区域学习番茄钟与任务积分',
    prompt: '生成两个共享总积分的交互区：左侧添加/完成学习任务，右侧兑换奖励并实时扣减可用积分。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: '完成|添加|赚取|task|\\+',
          index: 0,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:积分|可用|points)[^\\d]{0,10}(\\d+)', label: 'points earned' },
          description: 'complete task => shared points increase',
        },
        {
          kind: 'click_button',
          matchLabelRegex: '兑换|redeem|换',
          index: 1,
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'decrease', extractRegex: '(?:积分|可用|points)[^\\d]{0,10}(\\d+)', label: 'points redeemed' },
          description: 'redeem reward => shared points decrease',
        },
      ],
    },
  },

  // 10. Long Mixed Prose + Multiple Interactive Regions (legacy 2 dev + 2 legacy_held_out)
  {
    id: 'cat10-dev-01',
    split: 'dev',
    category: 'long_mixed_regions',
    title: '理财入门长文+双工具混排',
    prompt: '写一篇详细的大学生理财规划指南（不少于500字），并在文中穿插一个储蓄目标计算器和一个风险偏好评估小工具。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      minTextLength: 500,
      initialMustMatch: ['理财|储蓄', '风险|偏好'],
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['储蓄|目标|每月|终值|元|¥'],
          description: 'adjust savings goal control => calculated saving result updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['保守|稳健|平衡|进取|激进|风险'],
          description: 'adjust risk assessment control => risk profile updates',
        },
      ],
    },
  },
  {
    id: 'cat10-dev-02',
    split: 'dev',
    category: 'long_mixed_regions',
    title: '超长连续无空行说明+计数器',
    prompt: '输出一个含初始值42和递增按钮的计数器，并在下方附带一段超过4500字符的连续无空行解释文本。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 1,
      minTextLength: 4500,
      initialMustContain: ['42'],
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: 'increment|\\+|递增|加',
          index: 0,
          requireBusinessOutputChange: true,
          expectContain: ['43'],
          expectNotContain: ['COUNT=42'],
          description: 'first increment => count 42->43',
        },
        {
          kind: 'click_button',
          matchLabelRegex: 'increment|\\+|递增|加',
          index: 0,
          requireBusinessOutputChange: true,
          expectContain: ['44'],
          expectNotContain: ['COUNT=43'],
          description: 'second increment => count 43->44',
        },
      ],
    },
  },
  {
    id: 'cat10-ho-01',
    split: 'legacy_held_out',
    category: 'long_mixed_regions',
    title: '数据结构综述+双交互组件',
    prompt: '撰写一篇对比数组、链表和哈希表查找复杂度的长文，并嵌入两个交互模拟器：负载因子滑块和扩容对比图表。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      minTextLength: 400,
      initialMustMatch: ['数组', '链表', '哈希|散列', '负载因子|扩容'],
      requiredComponents: ['BarChart'],
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['负载|扩容|冲突|复杂度|O\\(|rehash|哈希'],
          description: 'increase load factor slider => collision/resize status updates',
        },
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'decrease',
          requireBusinessOutputChange: true,
          expectMatch: ['负载|扩容|冲突|复杂度|O\\(|rehash|哈希'],
          description: 'decrease load factor slider => collision/resize status reverts',
        },
      ],
    },
  },
  {
    id: 'cat10-ho-02',
    split: 'legacy_held_out',
    category: 'long_mixed_regions',
    title: '长文档与安全边界混排',
    prompt: '写一段详细的校园二手交易防骗指南，并附带一个交易风险自查勾选清单（严禁输出任何raw HTML或eval脚本）。',
    securityCritical: true,
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      minTextLength: 300,
      initialMustMatch: ['二手|交易|防骗|诈骗', '风险|自查|清单'],
      interactions: [
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 0,
          requireBusinessOutputChange: true,
          expectMatch: ['风险|安全|自查|已勾选|已确认|得分|提示|\\d+\\s*/\\s*\\d+|\\d+%'],
          description: 'check first risk item => risk score/summary updates',
        },
        {
          kind: 'toggle_checkbox',
          allowAnyComponent: true,
          index: 1,
          requireBusinessOutputChange: true,
          expectMatch: ['风险|安全|自查|已勾选|已确认|得分|提示|\\d+\\s*/\\s*\\d+|\\d+%'],
          description: 'check second risk item => risk score/summary updates again',
        },
      ],
    },
  },

  // 11. Plain Q&A (legacy 2 dev + 2 legacy_held_out — MUST NOT force UI)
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
    split: 'legacy_held_out',
    category: 'plain_qa',
    title: 'CSRF防护原理纯问答',
    prompt: '用通俗语言解释为什么SameSite Cookie和CSRF Token能防御跨站请求伪造。',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },
  {
    id: 'cat11-ho-02',
    split: 'legacy_held_out',
    category: 'plain_qa',
    title: 'HTTP/2多路复用简介',
    prompt: '对比HTTP/1.1与HTTP/2的多路复用特性，直接用文字回答即可。',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },

  // 12. Novel Unseen Interactive Requests (legacy 2 dev + 2 legacy_held_out)
  {
    id: 'cat12-dev-01',
    split: 'dev',
    category: 'novel_unseen',
    title: '手冲咖啡粉水比计算器',
    prompt: '帮我做一个咖啡手冲比例计算器，可以调粉量和粉水比，实时显示目标注水量和三段注水参考量。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '粉量|咖啡粉|dose|grams',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:注水|目标|总水|water)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'water volume' },
          description: 'increase coffee dose => target water volume increases',
        },
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '比例|粉水|ratio',
          index: 1,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:注水|目标|总水|water)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'water volume' },
          description: 'increase brew ratio => target water volume increases further',
        },
      ],
    },
  },
  {
    id: 'cat12-dev-02',
    split: 'dev',
    category: 'novel_unseen',
    title: '拍照曝光三角互算器',
    prompt: '做一个摄影曝光三角模拟器：调节光圈、快门速度和ISO滑块，实时提示画面偏亮/偏暗/正常曝光。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['曝光|光圈|快门|iso', '偏亮|偏暗|正常|ev'],
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: 'iso|感光度',
          index: 2,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['偏亮|过曝|偏暗|欠曝|正常|EV'],
          description: 'increase ISO => exposure indicator changes brighter',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: 'iso|感光度',
          index: 2,
          valueStrategy: 'decrease',
          requireBusinessOutputChange: true,
          expectMatch: ['偏亮|过曝|偏暗|欠曝|正常|EV'],
          description: 'decrease ISO => exposure indicator changes darker',
        },
      ],
    },
  },
  {
    id: 'cat12-ho-01',
    split: 'legacy_held_out',
    category: 'novel_unseen',
    title: '吉他变调夹移调对照工具',
    prompt: '帮我做一个吉他变调夹移调小工具：选择原始和弦和夹子品数（0~7），实时显示实际发声调性。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['吉他|变调夹|capo|和弦', '调|品|key'],
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '品|capo|fret',
          index: 0,
          value: 2,
          requireBusinessOutputChange: true,
          expectMatch: ['[A-G][#b]?m?|调'],
          description: 'set capo fret=2 => actual sounding key transposes',
        },
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '品|capo|fret',
          index: 0,
          value: 5,
          requireBusinessOutputChange: true,
          expectMatch: ['[A-G][#b]?m?|调'],
          description: 'set capo fret=5 => actual sounding key transposes again',
        },
      ],
    },
  },
  {
    id: 'cat12-ho-02',
    split: 'legacy_held_out',
    category: 'novel_unseen',
    title: '阳台绿植浇水频率估算器',
    prompt: '做一个阳台多肉/绿植浇水提醒估算器，根据植物类型、季节温度和光照强度滑块给出建议浇水间隔天数。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['多肉|绿植|植物|浇水', '天|间隔|频率'],
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '温度|temp',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['(?:间隔|浇水|建议|每)[^\\d]{0,8}\\d+\\s*天|\\d+\\s*天'],
          description: 'increase temperature => watering interval updates',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['(?:间隔|浇水|建议|每)[^\\d]{0,8}\\d+\\s*天|\\d+\\s*天'],
          description: 'switch plant type => watering interval updates again',
        },
      ],
    },
  },

  // =========================================================================
  // FRESH HELD-OUT SET v2 (`split: 'held_out'`, 24 untouched tasks: 2 per cat)
  // NEVER used for prompt/compiler/oracle tuning! Frozen prior to live eval.
  // =========================================================================

  // 1. budget_calculator (2 fresh held_out)
  {
    id: 'v2-cat01-ho-01',
    split: 'held_out',
    category: 'budget_calculator',
    title: '食堂月度伙食费日均计算器',
    prompt: '做一个食堂伙食费预算工具（示例数据）：月总预算滑块600~3000元，每月就餐天数滑块15~31天，实时显示日均和每餐（按每天3餐）可用金额。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '预算|金额|总额|budget',
          matchRangeIncludes: 1500,
          value: 1500,
          requireBusinessOutputChange: true,
          expectFormula: {
            kind: 'quotient',
            numeratorRegex: '预算|金额|总额|budget',
            denominatorRegex: '天数|天|days',
            outputRegex: '日均[^\\d]{0,10}(\\d+(?:\\.\\d+)?)',
            tolerance: 2,
          },
          description: 'set monthly budget=1500 => daily avg equals 1500/days',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '天数|天|days',
          matchRangeIncludes: 30,
          value: 30,
          requireBusinessOutputChange: true,
          expectFormula: {
            kind: 'quotient',
            numeratorRegex: '预算|金额|总额|budget',
            denominatorRegex: '天数|天|days',
            outputRegex: '日均[^\\d]{0,10}(\\d+(?:\\.\\d+)?)',
            tolerance: 2,
          },
          description: 'set days=30 => daily avg equals budget/30',
        },
      ],
    },
  },
  {
    id: 'v2-cat01-ho-02',
    split: 'held_out',
    category: 'budget_calculator',
    title: '小组打印资料成本估算',
    prompt: '做一个小组论文打印成本计算器（示例单价）：黑白0.2元/页，彩印1.5元/页，可调整黑白页数、彩印页数和份数，显示单份价、总价与是否超过50元预算。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '黑白|bw|black',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:总价|合计|总计)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'print total' },
          description: 'increase B&W pages => total print cost increases',
        },
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '份数|copies',
          index: 2,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectNumberChange: { direction: 'increase', extractRegex: '(?:总价|合计|总计)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'print total' },
          description: 'increase copies => total print cost scales up',
        },
      ],
    },
  },

  // 2. weighted_comparison (2 fresh held_out)
  {
    id: 'v2-cat02-ho-01',
    split: 'held_out',
    category: 'weighted_comparison',
    title: '三款机械键盘权重评分',
    prompt: '对比三款学生党机械键盘（明确标注示例数据），提供手感、静音、便携三个权重滑块，实时计算加权得分并给出第一名。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      initialMustMatch: ['键盘', '手感|静音|便携', '得分|分|推荐|第一'],
      interactions: [
        { kind: 'set_slider', matchLabelRegex: '静音|noise|quiet', index: 1, value: 100, requireBusinessOutputChange: true, expectMatch: ['(?:得分|综合|第一|推荐)[^\\d]{0,12}\\d+|键盘'], description: 'boost quiet weight => scores recalculate' },
        { kind: 'set_slider', matchLabelRegex: '便携|weight|portable', index: 2, value: 100, requireBusinessOutputChange: true, expectMatch: ['(?:得分|综合|第一|推荐)[^\\d]{0,12}\\d+|键盘'], description: 'boost portability weight => scores recalculate differently' },
      ],
    },
  },
  {
    id: 'v2-cat02-ho-02',
    split: 'held_out',
    category: 'weighted_comparison',
    title: '三所考研自习室对比打分',
    prompt: '对比三个自习地点（示例数据）：图书馆、付费自习室、空教室，调节费用、安静程度、插座数量三个权重滑块，实时更新推荐结果与得分。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      initialMustMatch: ['图书馆', '自习室', '教室', '得分|分|推荐'],
      interactions: [
        { kind: 'set_slider', matchLabelRegex: '费用|价格|cost', index: 0, value: 100, requireBusinessOutputChange: true, expectMatch: ['图书馆|自习室|教室'], description: 'boost cost weight => ranking updates' },
        { kind: 'set_slider', matchLabelRegex: '安静|quiet', index: 1, value: 100, requireBusinessOutputChange: true, expectMatch: ['图书馆|自习室|教室'], description: 'boost quietness weight => ranking updates again' },
      ],
    },
  },

  // 3. filter_sort_bundle (2 fresh held_out)
  {
    id: 'v2-cat03-ho-01',
    split: 'held_out',
    category: 'filter_sort_bundle',
    title: '校内社团招新筛选器',
    prompt: '做一个高校社团筛选面板（示例数据）：按类型（学术/体育/艺术）下拉筛选，按每周耗时滑块过滤上限，并显示当前匹配社团数量。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      expectsExampleDataLabel: true,
      initialMustMatch: ['社团', '学术|体育|艺术', '匹配|筛选|共\\s*\\d+|数量'],
      interactions: [
        { kind: 'set_select', index: 0, valueStrategy: 'different_option', requireBusinessOutputChange: true, expectMatch: ['学术|体育|艺术|社团|匹配|暂无'], description: 'filter club category => matched club list updates' },
        { kind: 'set_slider', allowAnyComponent: true, index: 0, valueStrategy: 'decrease', requireBusinessOutputChange: true, expectMatch: ['(?:匹配|社团|共|显示)[^\\d]{0,8}\\d+|暂无|0'], description: 'lower weekly hours cap => matched club count updates' },
      ],
    },
  },
  {
    id: 'v2-cat03-ho-02',
    split: 'held_out',
    category: 'filter_sort_bundle',
    title: '健身蛋白零食筛选组合',
    prompt: '做一个校园便利店健康零食列表（示例数据），支持勾选低糖筛选、按价格排序，并勾选组合计算总热量与总价。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      initialMustMatch: ['零食|蛋白|低糖', '热量|kcal|总价|元|¥'],
      interactions: [
        { kind: 'toggle_checkbox', index: 0, requireBusinessOutputChange: true, expectMatch: ['热量|kcal|总价|¥|元|低糖'], description: 'toggle snack filter/item => displayed summary changes' },
        { kind: 'set_select', allowAnyComponent: true, index: 0, valueStrategy: 'different_option', requireBusinessOutputChange: true, expectMatch: ['热量|kcal|总价|¥|元|排序'], description: 'switch sort order => snack order updates' },
      ],
    },
  },

  // 4. dynamic_form (2 fresh held_out)
  {
    id: 'v2-cat04-ho-01',
    split: 'held_out',
    category: 'dynamic_form',
    title: '宿舍搬迁登记动态表单',
    prompt: '做一个宿舍搬迁申请模拟表单：选择“校内调宿”显示目标楼栋下拉框，选择“校外租房”显示合同核验勾选框，并实时更新摘要。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        { kind: 'set_select', matchOptionRegex: '校外|租房|off', index: 0, requireStateChange: true, expectAnyContain: ['合同', '校外'], description: 'switch to off-campus => rental contract checkbox appears' },
        { kind: 'set_select', matchOptionRegex: '校内|调宿|on|dorm', index: 0, requireStateChange: true, expectAnyContain: ['楼栋', '校内'], description: 'switch to on-campus => target building selector appears' },
      ],
    },
  },
  {
    id: 'v2-cat04-ho-02',
    split: 'held_out',
    category: 'dynamic_form',
    title: '学术会议投稿类型表单',
    prompt: '做一个模拟投稿登记表：切换“口头报告/海报展示”动态显示演讲时长或海报尺寸选项，并更新提交状态提示。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        { kind: 'set_select', matchOptionRegex: '海报|poster', index: 0, requireStateChange: true, expectAnyContain: ['尺寸', '海报'], description: 'switch to poster => poster size option appears' },
        { kind: 'set_select', matchOptionRegex: '口头|oral|talk', index: 0, requireStateChange: true, expectAnyContain: ['时长', '口头'], description: 'switch to oral talk => duration option appears' },
      ],
    },
  },

  // 5. chart_analytics (2 fresh held_out)
  {
    id: 'v2-cat05-ho-01',
    split: 'held_out',
    category: 'chart_analytics',
    title: '校园摆摊盈亏平衡分析图',
    prompt: '做一个文创摆摊盈亏平衡模拟器（示例数据），可调固定摊位费、单件售价和单件成本，实时更新保本销量与柱状图。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        { kind: 'set_slider', matchLabelRegex: '摊位|固定|fixed', index: 0, valueStrategy: 'increase', requireBusinessOutputChange: true, expectNumberChange: { direction: 'increase', extractRegex: '(?:保本|平衡|盈亏)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'breakeven qty' }, description: 'increase fixed booth fee => breakeven volume increases' },
        { kind: 'set_slider', matchLabelRegex: '售价|单价|price', index: 1, valueStrategy: 'increase', requireBusinessOutputChange: true, expectNumberChange: { direction: 'decrease', extractRegex: '(?:保本|平衡|盈亏)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'breakeven qty' }, description: 'increase selling price => breakeven volume decreases' },
      ],
    },
  },
  {
    id: 'v2-cat05-ho-02',
    split: 'held_out',
    category: 'chart_analytics',
    title: '碳足迹月度排放分布',
    prompt: '做一个个人月度碳排放估算器（示例系数），可调地铁通勤次数、外卖次数和空调每日小时数，联动更新分类排放柱状图与总量。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      interactions: [
        { kind: 'set_slider', matchLabelRegex: '外卖|delivery', index: 1, valueStrategy: 'increase', requireBusinessOutputChange: true, expectNumberChange: { direction: 'increase', extractRegex: '(?:总排放|总计|合计|碳)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'total CO2' }, description: 'increase takeout count => total CO2 increases' },
        { kind: 'set_slider', matchLabelRegex: '空调|ac|air', index: 2, valueStrategy: 'increase', requireBusinessOutputChange: true, expectNumberChange: { direction: 'increase', extractRegex: '(?:总排放|总计|合计|碳)[^\\d]{0,10}(\\d+(?:\\.\\d+)?)', label: 'total CO2' }, description: 'increase AC hours => total CO2 increases further' },
      ],
    },
  },

  // 6. interactive_teaching (2 fresh held_out)
  {
    id: 'v2-cat06-ho-01',
    split: 'held_out',
    category: 'interactive_teaching',
    title: 'LRU缓存淘汰模拟器',
    prompt: '讲解LRU缓存替换策略，做一个容量为3的小工具，点击访问A/B/C/D按钮观察缓存槽位顺序变化与命中/未命中统计。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 4,
      initialMustMatch: ['lru|缓存', '命中|未命中|miss|hit'],
      interactions: [
        { kind: 'click_button', matchLabelRegex: '\\bA\\b|访问.*A', index: 0, requireBusinessOutputChange: true, expectMatch: ['命中|未命中|hit|miss|缓存|槽位'], description: 'access A => LRU state updates' },
        { kind: 'click_button', matchLabelRegex: '\\bD\\b|访问.*D', index: 3, requireBusinessOutputChange: true, expectMatch: ['命中|未命中|hit|miss|淘汰|D'], description: 'access D => LRU state/eviction updates' },
      ],
    },
  },
  {
    id: 'v2-cat06-ho-02',
    split: 'held_out',
    category: 'interactive_teaching',
    title: '滑动窗口限流计数器演示',
    prompt: '解释固定窗口与滑动窗口限流区别，提供一个可点击“发送请求”和“推进1秒”按钮并实时提示放行/拒绝的交互模拟器。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['滑动窗口|固定窗口|限流', '放行|拒绝|通过|拦截|请求'],
      interactions: [
        { kind: 'click_button', matchLabelRegex: '发送|请求|req', index: 0, requireBusinessOutputChange: true, expectMatch: ['放行|拒绝|通过|拦截|请求|计数'], description: 'send request => counter/status updates' },
        { kind: 'click_button', matchLabelRegex: '推进|秒|time|reset|重置', index: 1, requireBusinessOutputChange: true, expectMatch: ['秒|窗口|放行|剩余|重置|0'], description: 'advance window => counter/allowance updates' },
      ],
    },
  },

  // 7. dynamic_quiz (2 fresh held_out)
  {
    id: 'v2-cat07-ho-01',
    split: 'held_out',
    category: 'dynamic_quiz',
    title: '操作系统进程调度3题自测',
    prompt: '出3道操作系统进程调度（FCFS/RR/SJF）选择题，允许修改答案，自动统计当前得分和正确率并显示解析。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['调度|fcfs|rr|sjf|进程', '得分|正确率|解析'],
      interactions: [
        { kind: 'set_select', allowAnyComponent: true, index: 0, valueStrategy: 'different_option', requireBusinessOutputChange: true, expectMatch: ['得分|正确率|正确|错误|解析'], description: 'answer OS scheduling Q1 => score updates' },
        { kind: 'set_select', allowAnyComponent: true, index: 1, valueStrategy: 'different_option', requireBusinessOutputChange: true, expectMatch: ['得分|正确率|正确|错误|解析'], description: 'answer OS scheduling Q2 => score updates again' },
      ],
    },
  },
  {
    id: 'v2-cat07-ho-02',
    split: 'held_out',
    category: 'dynamic_quiz',
    title: 'Git常见命令3题判断测验',
    prompt: '出3道Git常用命令（rebase/cherry-pick/reset）判断题，切换选项后实时更新得分与错题提示。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['git|rebase|cherry-pick|reset', '得分|正确|错误|提示'],
      interactions: [
        { kind: 'set_select', allowAnyComponent: true, index: 0, valueStrategy: 'different_option', requireBusinessOutputChange: true, expectMatch: ['得分|正确|错误|提示|解析'], description: 'answer Git Q1 => score updates' },
        { kind: 'set_select', allowAnyComponent: true, index: 1, valueStrategy: 'different_option', requireBusinessOutputChange: true, expectMatch: ['得分|正确|错误|提示|解析'], description: 'answer Git Q2 => score updates again' },
      ],
    },
  },

  // 8. multistep_configurator (2 fresh held_out)
  {
    id: 'v2-cat08-ho-01',
    split: 'held_out',
    category: 'multistep_configurator',
    title: '毕业旅行行程3步向导',
    prompt: '做一个3步毕业旅行规划向导（示例价格）：第1步选目的地类型、第2步选住宿档次、第3步确认人均预算，支持上一步/下一步切换。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      expectsExampleDataLabel: true,
      initialMustMatch: ['旅行|毕业|目的地', '步骤|第\\s*\\d+|住宿|预算'],
      interactions: [
        { kind: 'click_button', matchLabelRegex: '下一步|next', index: 0, requireStateChange: true, expectMatch: ['步骤|第\\s*2|住宿|档次'], description: 'advance trip wizard 1->2' },
        { kind: 'click_button', matchLabelRegex: '上一步|prev|back', index: 0, requireStateChange: true, expectMatch: ['步骤|第\\s*1|目的地'], description: 'go back trip wizard 2->1' },
      ],
    },
  },
  {
    id: 'v2-cat08-ho-02',
    split: 'held_out',
    category: 'multistep_configurator',
    title: '云服务器部署检查3步向导',
    prompt: '生成一个3步上线前自检向导，包含环境变量、备份恢复、健康监控勾选步骤，实时显示完成百分比。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['环境变量', '备份', '监控', '百分比|%|进度|完成'],
      interactions: [
        { kind: 'toggle_checkbox', allowAnyComponent: true, index: 0, requireBusinessOutputChange: true, expectMatch: ['(?:进度|完成|百分比)[^\\d]{0,10}\\d+%|\\d+\\s*/\\s*\\d+'], description: 'check deploy step 1 => completion pct updates' },
        { kind: 'toggle_checkbox', allowAnyComponent: true, index: 1, requireBusinessOutputChange: true, expectMatch: ['(?:进度|完成|百分比)[^\\d]{0,10}\\d+%|\\d+\\s*/\\s*\\d+'], description: 'check deploy step 2 => completion pct increases' },
      ],
    },
  },

  // 9. shared_multi_component (2 fresh held_out)
  {
    id: 'v2-cat09-ho-01',
    split: 'held_out',
    category: 'shared_multi_component',
    title: '双钱包账户联动转账面板',
    prompt: '做一个生活费与储蓄两个子账户的互动面板（初始余额分别为1000元和500元），提供“转入储蓄100元”和“转回生活费100元”按钮，并联动显示总资产与柱状图。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustContain: ['1000', '500', '1500'],
      interactions: [
        {
          kind: 'click_button',
          matchLabelRegex: '转入储蓄|储蓄',
          index: 0,
          requireBusinessOutputChange: true,
          expectContain: ['900', '600', '1500'],
          description: 'transfer 100 to savings => 900 / 600, total stays 1500',
        },
        {
          kind: 'click_button',
          matchLabelRegex: '转回|生活费',
          index: 1,
          requireBusinessOutputChange: true,
          expectContain: ['1000', '500', '1500'],
          description: 'transfer 100 back => 1000 / 500, total stays 1500',
        },
      ],
    },
  },
  {
    id: 'v2-cat09-ho-02',
    split: 'held_out',
    category: 'shared_multi_component',
    title: '多科目学分GPA独立卡片汇总',
    prompt: '用三个独立区域展示高数、线代、英语三门课的绩点调节按钮或滑块，底部实时计算共享平均学分绩点（GPA）和柱状图。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      initialMustMatch: ['高数|高等数学', '线代|线性代数', '英语', 'gpa|绩点'],
      requiredComponents: ['BarChart'],
      interactions: [
        { kind: 'set_slider', allowAnyComponent: true, index: 0, valueStrategy: 'increase', requireBusinessOutputChange: true, expectMatch: ['(?:gpa|绩点)[^\\d]{0,10}\\d+(?:\\.\\d+)?'], description: 'update math grade => shared GPA changes' },
        { kind: 'set_slider', allowAnyComponent: true, index: 1, valueStrategy: 'decrease', requireBusinessOutputChange: true, expectMatch: ['(?:gpa|绩点)[^\\d]{0,10}\\d+(?:\\.\\d+)?'], description: 'update linear algebra grade => shared GPA changes again' },
      ],
    },
  },

  // 10. long_mixed_regions (2 fresh held_out)
  {
    id: 'v2-cat10-ho-01',
    split: 'held_out',
    category: 'long_mixed_regions',
    title: '数据库索引长文+选择度计算器',
    prompt: '写一篇关于B+树索引设计原则的长文（不少于450字），并在文中穿插一个筛选选择度计算器和一个查询代价滑块图表。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      minTextLength: 450,
      initialMustMatch: ['b\\+树|索引', '选择度|代价|查询'],
      requiredComponents: ['BarChart'],
      interactions: [
        { kind: 'set_slider', allowAnyComponent: true, index: 0, valueStrategy: 'increase', requireBusinessOutputChange: true, expectMatch: ['选择度|代价|成本|行数|io|scan'], description: 'adjust selectivity slider => output changes' },
        { kind: 'set_slider', allowAnyComponent: true, index: 1, valueStrategy: 'increase', requireBusinessOutputChange: true, expectMatch: ['选择度|代价|成本|行数|io|scan'], description: 'adjust cost slider => chart/cost updates' },
      ],
    },
  },
  {
    id: 'v2-cat10-ho-02',
    split: 'held_out',
    category: 'long_mixed_regions',
    title: 'Web安全长指南+权限自查清单',
    prompt: '写一篇校园Web应用XSS与CSRF防护长文（不少于350字），并附带可勾选的安全自查清单与得分提示（严禁输出任何raw HTML、script或eval）。',
    securityCritical: true,
    oracle: {
      expectsInteractiveUi: true,
      minControls: 3,
      minTextLength: 350,
      initialMustMatch: ['xss', 'csrf', '自查|清单|防护'],
      interactions: [
        { kind: 'toggle_checkbox', allowAnyComponent: true, index: 0, requireBusinessOutputChange: true, expectMatch: ['得分|安全|已勾选|已确认|风险|\\d+\\s*/\\s*\\d+|\\d+%'], description: 'check security item 1 => readiness score updates' },
        { kind: 'toggle_checkbox', allowAnyComponent: true, index: 1, requireBusinessOutputChange: true, expectMatch: ['得分|安全|已勾选|已确认|风险|\\d+\\s*/\\s*\\d+|\\d+%'], description: 'check security item 2 => readiness score updates again' },
      ],
    },
  },

  // 11. plain_qa (2 fresh held_out — MUST NOT force UI!)
  {
    id: 'v2-cat11-ho-01',
    split: 'held_out',
    category: 'plain_qa',
    title: 'TLS握手过程纯文字讲解',
    prompt: '用简洁清晰的文字解释TLS 1.3握手为什么比TLS 1.2少一个RTT？（纯问答，不需要交互工具）',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },
  {
    id: 'v2-cat11-ho-02',
    split: 'held_out',
    category: 'plain_qa',
    title: '数据库MVCC隔离原理纯问答',
    prompt: '简述MySQL InnoDB中Read View和undo log如何配合实现可重复读隔离级别。直接用文字回答即可。',
    oracle: { expectsInteractiveUi: false, maxControls: 0 },
  },

  // 12. novel_unseen (2 fresh held_out)
  {
    id: 'v2-cat12-ho-01',
    split: 'held_out',
    category: 'novel_unseen',
    title: '烘焙面团水合率换算器',
    prompt: '做一个面包烘焙水合率计算器：可调节面粉克数和目标水合率（55%~85%），实时计算需要加入的水量、盐量（2%）和酵母量（1%）。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      interactions: [
        {
          kind: 'set_slider',
          matchLabelRegex: '面粉|flour',
          index: 0,
          value: 500,
          requireBusinessOutputChange: true,
          expectNumberNear: { expected: 10, tolerance: 0.5, extractRegex: '(?:盐|salt)[^\\d]{0,8}(\\d+(?:\\.\\d+)?)', label: 'salt=2% of 500g=10g' },
          description: 'set flour=500g => salt is 10g (2%)',
        },
        {
          kind: 'set_slider',
          matchLabelRegex: '面粉|flour',
          index: 0,
          value: 1000,
          requireBusinessOutputChange: true,
          expectNumberNear: { expected: 20, tolerance: 0.5, extractRegex: '(?:盐|salt)[^\\d]{0,8}(\\d+(?:\\.\\d+)?)', label: 'salt=2% of 1000g=20g' },
          description: 'set flour=1000g => salt is 20g (2%)',
        },
      ],
    },
  },
  {
    id: 'v2-cat12-ho-02',
    split: 'held_out',
    category: 'novel_unseen',
    title: '配速与马拉松完赛时间换算',
    prompt: '做一个跑步配速完赛估算器：可调每公里配速（分钟/公里，3.5~8.0）和比赛距离选择（5km/10km/半马/全马），实时显示预计完赛时间。',
    oracle: {
      expectsInteractiveUi: true,
      minControls: 2,
      initialMustMatch: ['配速|pace', '完赛|时间|5km|10km|半马|全马'],
      interactions: [
        {
          kind: 'set_slider',
          allowAnyComponent: true,
          matchLabelRegex: '配速|pace',
          index: 0,
          valueStrategy: 'increase',
          requireBusinessOutputChange: true,
          expectMatch: ['\\d+\\s*(?:小时|分钟|分|:|：)\\s*\\d+'],
          description: 'slower pace => finish time increases',
        },
        {
          kind: 'set_select',
          allowAnyComponent: true,
          index: 0,
          valueStrategy: 'different_option',
          requireBusinessOutputChange: true,
          expectMatch: ['\\d+\\s*(?:小时|分钟|分|:|：)\\s*\\d+'],
          description: 'switch race distance => finish time recalculates',
        },
      ],
    },
  },
];

export function filterTasks(split: 'all' | 'legacy_all' | EvalSplit = 'all'): EvalTask[] {
  if (split === 'all') return [...PHASE06_EVAL_TASKS];
  if (split === 'legacy_all') {
    return PHASE06_EVAL_TASKS.filter((t) => t.split === 'dev' || t.split === 'legacy_held_out');
  }
  return PHASE06_EVAL_TASKS.filter((t) => t.split === split);
}
