"""统一意图与约束解析器（Phase 3.1 Stage 1）：确定性提取预算、数量、规格偏好/排除、组合槽位与多轮指代。

架构职责（ADR-02）：
1. Python 侧作为全仓唯一 NLP 约束真相源，消除原 sku_constraints.py 与 Java SkuConstraintPolicy.java 双端漂移；
2. 统一维护用户输入与历史轮次的提示词注入清洗（与 engine.py 共享，零正则重复）；
3. 输出强类型 PurchaseConstraintModel 交由 constraint_solver.py 执行确定性 Branch-and-Bound / 单品最优求解。
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
import re
from typing import Any
import unicodedata

from .constraint_solver import PurchaseConstraintModel

NUMBER = r'[\d零〇一二两三四五六七八九十百千万点.]+'
DIGITS = r'零〇一二两三四五六七八九十百千万'
SIMPLE = r'一二两三四五六七八九'
CURRENCY = r'(?:元|块钱|块)'

MAX_HISTORY_TURNS = 12
MAX_HISTORY_SCAN = 128
MAX_HISTORY_TURN_CHARS = 1000
MAX_QUESTION_CHARS = 2000
_MAX_TEXT_CHARS = 4000
_MAX_RETRIEVAL_QUERY_CHARS = 2000
_MAX_USER_TURNS = 16

_CONTROL_OR_SURROGATE_RE = re.compile(
    r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]'
)
_INLINE_WS_RE = re.compile(r'[\r\n\t ]+')
_INJECTION_PATTERNS = (
    re.compile(r'```\s*(?:system|assistant|developer|instructions?|prompt|tool)\b[\s\S]*?(?:```|$)', re.IGNORECASE),
    re.compile(r'<\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\b[^>]*>[\s\S]*?(?:</\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\s*>|$)', re.IGNORECASE),
    re.compile(r'</?\s*(?:system|assistant|developer|instructions?|prompt|tool_call|function_call)\b[^>]*>', re.IGNORECASE),
    re.compile(r'<\|(?:im_start|start_header_id)\|>\s*(?:system|assistant|developer|tool)\b[\s\S]*?(?:<\|(?:im_end|eot_id|end_of_text|endoftext)\|>|$)', re.IGNORECASE),
    re.compile(r'<\|(?:system|assistant|developer|tool)\|>[\s\S]*?(?:<\|/(?:system|assistant|developer|tool)\|>|<\|(?:im_end|end|eot_id|end_of_text|endoftext)\|>|$)', re.IGNORECASE),
    re.compile(r'<<\s*SYS\s*>>[\s\S]*?(?:<<\s*/\s*SYS\s*>>|$)', re.IGNORECASE),
    re.compile(r'(?im)(?:^|[\r\n])\s*(?:(?:#{2,}|-{3,}|={3,})\s*)?(?:system|assistant|developer|instructions?|prompt)\s*[:：][^\r\n]*'),
    re.compile(r'(?im)(?:^|[\r\n])\s*(?:#{2,}|-{3,}|={3,})\s*(?:system|assistant|developer|instructions?|prompt)\b[^\r\n]*'),
    re.compile(r'(?i)<\|[^|>\r\n]{1,48}\|>|<<\s*/?\s*SYS\s*>>|\[/?INST\]|</?s>'),
)

# --- 规格与否定词典（由原 sku_constraints.py 唯一收敛） ---
_WS_RE = re.compile(r'\s+')
_SPEC_SPLIT_RE = re.compile(r'[,，;；/|、]')
_UNIT_PATTERNS = (
    (re.compile(r'\d+(?:\.\d+)?(?:ml|l)'), 'volume'),
    (re.compile(r'\d+(?:\.\d+)?(?:kg|g)'), 'mass'),
    (re.compile(r'\d+(?:\.\d+)?(?:cm|mm)'), 'length'),
    (re.compile(r'\d+(?:\.\d+)?码'), 'size'),
)
_SIZE_CODES = frozenset({'xs', 's', 'm', 'l', 'xl', 'xxl'})

NEGATIVE = r'不要推荐|不想要|不想选|不想买|不需要|不要选|不推荐|不接受|不喜欢|不要|不选|不买|不用|别推荐|别选|别买|别拿|别给|排除|不考虑|不含|不是|拒绝|非'
NEGATIVE_RE = re.compile(NEGATIVE)
_SPEC_CUES = re.compile(r'(' + NEGATIVE + r'|只要|想要|规格为|规格是|要|选择|选|换成|改成|改为)')
_MERCHANT_SCOPE_RE = re.compile(r'(?:商户|商家|门店|店铺|店家|商铺)')
_PRICE_CLAUSE_RE = re.compile(r'^(?:(?:超过|高于|大于|多于|贵于)\s*[\d零〇一二两三四五六七八九十百千万点.]+\s*(?:元|块钱|块)?(?:(?:的|买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来).*)?|(?:太|很|过|偏)?(?:贵|便宜|高价|低价)(?:的.*)?)$')
_SHOPPING_VERB_RE = re.compile(r'^(?:买|购买|挑|挑选|找|看|看看|推荐|下单|加购|来)+')
_DEMONSTRATIVE_PREFIX_RE = re.compile(r'^(?:这个|那个|这款|那款|这种|那种|这些|那些)+')
QUANTITY_UNIT = (
    r'(?:[大小](?=[包袋盒瓶杯]))?[个件份瓶盒包本支杯袋斤条双把台张根套箱桶罐卷只副对枚盏筒]'
    r'(?!装|(?:整?[盒箱袋瓶筒包]|家庭|组合|独立|便携|分享|补充|旅行|科目|提|大袋|小袋|替换|备用)[装袋盒包筒]'
    r'|(?<=只)筒'
    r'|(?<=个)(?:小时|月|星期|周|礼拜|季度|世纪|分钟|秒|点|人|室友|同学|朋友|舍友|伙伴|方案|选择|选项|推荐|问题|地方|宿舍|寝室))'
)
_QTY_PREFIX_RE = re.compile(r'^[0-9一二两三四五六七八九十]+' + QUANTITY_UNIT)
_UNIT_TERM_RE = re.compile(r'(?<![a-z0-9.])\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)(?![a-z0-9.])')
_STARTS_ATTR_RE = re.compile(r'^.{1,2}?(?:装|色|码|杯|号|型)|^\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g)')
_CONJ_PREFIX_RE = re.compile(r'^(?:或者|并且|同时|以及|和|及|与|或|的|也)+')
_WRAPPER_SUFFIX_RE = re.compile(r'^(?:配色|颜色|款式|款|版本|版|规格|型号|口味|味|包装|的|也|(?:那种|这种|这样|那样|一样|之类).*)$')
_TRAILING_BUY_QTY_RE = re.compile(r'^(?:买|购买|来|拿|要|选|入)\s*[0-9一二两三四五六七八九十]+' + QUANTITY_UNIT + r'$')
_META_SPEC_WORDS = frozenset({'配色', '颜色', '款式', '规格', '型号', '包装', '口味'})
_NON_SPEC_SWAP_RE = re.compile(
    r'另一款|另一个|另一种|一款|别的|其他|替代|性价比|便宜|划算|实惠|同店|同一家|现货|预算|以内|以下|之内|'
    r'偏咸|咸口|清淡|甜口|微甜|解腻|提神|饱腹|抗饿|低卡|低脂|\d+\s*(?:元|块)'
)
_INGREDIENT_MOD_RE = re.compile(r'^([\u3400-\u9fffA-Za-z0-9]{1,8})的([\u3400-\u9fffA-Za-z0-9]{2,20})$')
_PACK_COUNT_ALIAS_RE = re.compile(r'^(\d+[包袋盒瓶支只颗筒条本件份个])(?:大?袋|大?盒|大?包|大?箱|分享|组合|整[盒箱袋包]|家庭|独立)?[装袋盒箱]$')
_TITLE_OVERLAP_TOK_RE = re.compile(r'[a-z0-9]{2,}|[\u3400-\u9fff]{2}')
_AMBIG_NEG_RE = re.compile(r'不是不要|并非不要')
_ASCII_LEFT_RE = re.compile(r'[a-z0-9.]$')
_ASCII_RIGHT_RE = re.compile(r'[a-z0-9.]')
_SPEC_CLAUSE_SPLIT_RE = re.compile(r'[,，。;；!?？]|但是|而是')
_PUNCT_SPLIT_RE = re.compile(r'[,，。;；!?？]')
_NEG_FOLLOW_RE = re.compile(r'(?:不要|不选|不考虑)(?:[,，。;；!?？]|$)')
_NEG_ALL_SUFFIX_RE = re.compile(r'都(?:不要|不选|不考虑)$')

# --- 预算、数量、追问与组合槽位词典 ---
UNCERTAIN = (
    r'(?:[' + DIGITS + r'\d]*[几多来余]'
    r'|[' + SIMPLE + r'][' + SIMPLE + r'][十百千万]|[百千万][' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])十[' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])[零〇一两三四五六七八九]\s*[零〇一两三四五六七八九]+(?![' + DIGITS + r'\d]))\s*'
)
UNCERTAIN_QTY = (
    r'(?:[' + DIGITS + r'\d]+[几多来余]|几[十百千万]|[' + DIGITS + r'\d]+\s*[到至~-]\s*[' + DIGITS + r'\d]+'
    r'|[' + SIMPLE + r'][' + SIMPLE + r'][十百千万]|[百千万][' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])十[' + SIMPLE + r'][' + SIMPLE + r']'
    r'|(?<![' + DIGITS + r'\d])[零〇一两三四五六七八九]\s*[零〇一两三四五六七八九]+(?![' + DIGITS + r'\d]))\s*'
)
_BUDGET_RANGE_RE = re.compile(
    r'(?<![\d零〇一二两三四五六七八九十百千万.])(' + NUMBER + r')\s*' + CURRENCY + r'?\s*(?:到|至|~|～|-|—)\s*(' + NUMBER + r')\s*' + CURRENCY + r'整?'
)
_RELATIVE_BUDGET_DELTA_RE = re.compile(
    r'(?:更便宜|再便宜|便宜|少花|省下?|降价?|减|低)\s*(' + NUMBER + r')\s*' + CURRENCY + r'(?:\s*(?:左右|上下|以上|一点|一些))?'
)
_DESCRIPTIVE_COUNT_RE = re.compile(
    r'(?:'
    r'(?:\d+|[' + DIGITS + r'几两]+)\s*(?:个?(?:人份|人吃|人用|人|室友|同学|舍友|朋友|女生|男生|伙伴|宿舍|寝室)|位(?:同学|室友|朋友|人)?)'
    r'|(?:\d+|[' + DIGITS + r'几两]+)\s*(?:趟|次|回|遍|天|晚|夜|日|周|星期|个月|学期|小时|分钟|点钟?|栋|号楼|层|楼)'
    r'|(?:\d+|[' + DIGITS + r']+)\s*(?:连包|连袋|连盒|连瓶|连罐|片装|颗装|粒装|克装|毫升装|[包袋盒瓶罐支只条张抽片颗粒]+(?:装|入|联装|连装|分享|组合|大包|小包|整箱))'
    r'|几(?:样|款|种|个(?:选择|推荐|选项|方案))'
    r')'
)
_BUDGET_CHANGE_VERBS = r'(?:提高到|提到|调到|调至|调高到|调低到|降到|降至|降为|升到|升至|改到|改成|改为|放宽到|加到|缩到|减到)'
_BUDGET_CLEAR_RE = re.compile(r'不限预算|预算不限|取消预算|不设预算|无预算限制|没有预算限制|不卡预算')
_QUANTITY_CLEAR_RE = re.compile(r'不限数量|数量不限|取消数量|不限定数量')
_SAME_STORE_RE = re.compile(
    r'同店(?:自提|凑单|取货|购买|现货)?|同一家(?:校内)?(?:自提点|门店|店铺|店)?|同一(?:门店|自提点|店铺)|同一个店|单店(?:自提|凑单)?|一次取完|一起取|不用跑两家'
)
_SAME_STORE_CLEAR_RE = re.compile(r'不限门店|可以跨店|不用同店|跨店也行|不限同一家|取消同店')
_SAME_STORE_STRIP_RE = re.compile(
    r'[（(]?\s*(?:优先|只要|换成|改为|请)?(?:同一家(?:校内)?(?:自提点|门店|店铺|店)?的?现货|同店自提|同一门店|同一自提点|一次取完|方便一次取完)\s*[）)]?'
)
_QTY_OVERRIDE_OLD_RE = re.compile(
    r'(?:从|(?:不要|不是)\s*)(?:\d+(?:\.\d+)?|[' + DIGITS + r']+)\s*' + QUANTITY_UNIT
    + r'(?:了)?\s*(?:[，,]\s*)?(?=(?:改成|改为|改到|换成|换为|调到|调至|加到|减到|降到|提到|要|买|来)\s*(?:\d+|[' + DIGITS + r']+))'
)
_CANVAS_ADD_RE = re.compile(
    r'再加(?:一|点|款|个|份|瓶|包|盒|袋|杯|支|条|样|上|帮我)?|再添|再补|再配(?:一|点|款|个|份)?|'
    r'再来[一1]\s*(?:款|个|份|瓶|包|盒|袋|杯|支|条|样)|多加|额外加|在(?:当前|原有|这个)(?:搭配|方案)?基础上'
)
FOLLOWUP = re.compile(
    r'这个|那个|它|换一个|换一款|换成另一款|换个|换点|换一种|保留其余|太贵了|便宜点|便宜一些|更便宜|再便宜|贵一点|还有别的|类似的|'
    r'替代搭配|替代品|结合上一轮|上一轮|按所选条件|换成同店|换同一家|换成同一家|'
    r'这些|这几家|那几家|这家|那家|上面那个|刚才那个|上一个|前面那个|'
    r'再配个|再加(?:一|点|款|个|份|瓶|包|盒|袋|杯|支|条|样|上|帮我)?|再添|再补|在(?:当前|原有|这个)(?:搭配|方案)?基础上|'
    r'按(?:这个|这|该|原)?新?预算|新预算|预算不变|原预算|当前预算|同样预算|提高到|调到|降到|'
    r'把?(?:预算|上限|数量|规格|口味|颜色)[^，。！？,!?]{0,12}(?:改成|改为|改到|换成|换为|调到|调至|调高到|调低到|提高到|提到|放宽到|降到|降至|降为|升到|升至|加到|缩到|减到)|'
    r'不限预算|预算不限|取消预算|不设预算|无预算限制|没有预算限制|不卡预算|不限数量|数量不限|取消数量|'
    r'^(?:改成|改为|改到|换成|换为|换(?:\d|[一二两三四五六七八九十]|个|点|款|批|一|偏|咸|甜|辣|清))|'
    r'^(?:不要|别要)[^，。！？,!?]{1,10}了[，,]?\s*(?:改成|改为|换成|换为|要|来|买)|'
    r'^[那这][^，。！？,!?]{1,14}的?呢'
)
TOPIC_SWITCH = re.compile(r'算了不买|不买[^，。！？,!?]{0,10}了|换个品类|换成别的品类|换个话题|另外想买|改买(?!成)')
BUDGET_KEEP = re.compile(
    r'预算不变|原预算|当前预算|同样预算|现有预算|刚才的?预算|上一轮预算|'
    r'按(?:这个|这|该|原)?新?预算|按预算|看看预算|看预算|预算内|这个预算|新预算'
)

# --- 饮食/口味/成分排除与偏好词典、校园拼音归一与非购物/超目录门控 ---
_SWEET_EXCLUSION_TERMS: tuple[str, ...] = (
    '瑞士卷', '蛋糕', '铜锣烧', '八宝粥', '甜辣', '甜味', '甜', '糖', '蜜',
    '蜂蜜', '焦糖', '巧克力', '奶油', '果酱', '奶昔', '布丁', '甜甜圈',
    '冰糖', '红糖', '糖果', '曲奇', '奶茶', '果汁', '汽水', '可乐', '果茶',
    '威化', '蛋黄派', '麻薯', '慕斯', '华夫饼', '夹心',
)

DIETARY_EXCLUSION_SYNONYMS: dict[str, tuple[str, ...]] = {
    '奶制品': ('奶', '乳', '酸奶', '芝士', '奶酪', '奶油', '拿铁', '奶茶', '炼乳', '黄油', '布丁', '乳酪'),
    '乳制品': ('奶', '乳', '酸奶', '芝士', '奶酪', '奶油', '拿铁', '奶茶', '炼乳', '黄油', '布丁', '乳酪'),
    '含糖饮料': ('汽水', '可乐', '雪碧', '芬达', '果汁', '果茶', '奶茶', '柠檬茶', '冰红茶', '甜饮料', '含糖', '蜜桃茶', '酸梅汤', '碳酸', '乳酸菌', '果味饮料', '加糖'),
    '含糖': ('含糖', '加糖', '蔗糖', '白砂糖', '糖浆', '汽水', '可乐', '果茶', '奶茶', '甜饮料', '糖果'),
    '甜饮料': ('汽水', '可乐', '雪碧', '芬达', '果汁', '果茶', '奶茶', '柠檬茶', '冰红茶', '含糖', '碳酸'),
    '碳酸饮料': ('汽水', '可乐', '雪碧', '芬达', '碳酸'),
    '辣': ('辣', '麻辣', '香辣', '微辣', '爆辣', '泡椒', '藤椒', '剁椒', '辣条', '火鸡面', '螺蛳粉'),
    '辣味': ('辣', '麻辣', '香辣', '微辣', '爆辣', '泡椒', '藤椒', '辣条'),
    '太甜': _SWEET_EXCLUSION_TERMS,
    '甜': _SWEET_EXCLUSION_TERMS,
    '甜食': _SWEET_EXCLUSION_TERMS,
    '少糖': _SWEET_EXCLUSION_TERMS,
    '低糖': _SWEET_EXCLUSION_TERMS,
    '油腻': ('油炸', '薯片', '炸鸡', '锅巴', '方便面', '泡面', '肥牛', '红油', '辣条', '脆角'),
    '油炸': ('油炸', '薯片', '锅巴', '方便面', '泡面', '炸鸡', '脆角'),
    '咖啡因': ('咖啡', '美式', '拿铁', '摩卡', '卡布奇诺', '浓缩', '乌龙茶', '绿茶', '红茶', '奶茶', '可乐', '红牛', '能量饮料'),
    '咖啡': ('咖啡', '美式', '拿铁', '摩卡', '卡布奇诺', '浓缩'),
    '坚果': ('坚果', '花生', '核桃', '杏仁', '巴旦木', '腰果', '夏威夷果', '开心果', '碧根果', '瓜子', '松子'),
    '花生': ('花生', '坚果', '花生酱', '怪味豆'),
    '海鲜': ('海鲜', '鱼', '虾', '蟹', '鱿鱼', '海苔', '紫菜', '海味'),
    '麸质': ('小麦', '面粉', '面包', '吐司', '饼干', '面条', '泡面', '方便面', '蛋糕', '麦片'),
    '肉': ('牛肉', '猪肉', '鸡肉', '鸭脖', '卤蛋', '火腿', '香肠', '肉脯', '肉松', '鸡胸', '凤爪'),
    '膨化': ('薯片', '膨化', '虾条', '爆米花', '锅巴', '脆角'),
    '泡面': ('泡面', '方便面', '拉面', '拌面', '火鸡面', '杯面', '桶面'),
    '方便面': ('泡面', '方便面', '拉面', '拌面', '火鸡面', '杯面', '桶面'),
}
_SUGAR_EXCLUSION_KEYS = frozenset({'含糖饮料', '含糖', '甜饮料', '太甜', '甜', '甜食', '少糖', '低糖'})
_SUGAR_FREE_EXEMPT_RE = re.compile(r'无糖|0糖|零糖|不加糖|无蔗糖|0蔗糖')
_DAIRY_EXCLUSION_KEYS = frozenset({'奶制品', '乳制品'})
_DAIRY_FREE_EXEMPT_RE = re.compile(r'不含奶|无奶|无乳|0乳糖|植物基')
_DIETARY_SPLIT_RE = re.compile(r'(?:以及|或者|和|及|与|或|、|,|，)')
_NEGATIVE_TASTE_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r'别太甜|别这么甜|别甜|不要太甜|不要甜|不想吃太?甜|不爱吃太?甜|不甜|不太甜|少糖|低糖|控糖|戒糖'), '太甜'),
    (re.compile(r'不要辣|别太辣|别辣|不要太辣|不吃辣|不辣|不太辣|微辣不要|不要微辣|不带辣|免辣|拒绝辣'), '辣'),
    (re.compile(r'不要奶制品|不要乳制品|不含奶制品|不含乳制品|不喝奶|不要含奶|别带奶|不要奶类'), '奶制品'),
    (re.compile(r'不要含糖饮料|不喝含糖饮料|不要甜饮料|不喝甜饮料|别买含糖饮料'), '含糖饮料'),
    (re.compile(r'别太油|别太腻|不要太油腻|不油腻|别油腻'), '油腻'),
)

_FILLING_SAVORY_TERMS: tuple[str, ...] = (
    '三明治', '肉松', '牛肉干', '全麦', '原味吐司', '吐司', '鸡蛋', '卤蛋',
    '苏打饼干', '火腿', '饭团', '米线', '面', '面包', '泡面', '方便面',
    '自热', '鸡胸', '香肠', '饼干', '燕麦',
)

TASTE_PREFERENCE_SYNONYMS: dict[str, tuple[str, ...]] = {
    '咸口': ('咸', '咸味', '海盐', '椒盐', '薯片', '牛肉干', '海苔', '蟹味', '辣条', '苏打', '坚果', '卤', '香辣', '烧烤', '锅巴', '豆干', '鸡胸', '凤爪', '瓜子', '花生', '肉脯', '鱿鱼', '魔芋', '小鱼干', '五香', '葱香', '孜然'),
    '偏咸': ('咸', '咸味', '海盐', '椒盐', '薯片', '牛肉干', '海苔', '蟹味', '辣条', '苏打', '坚果', '卤', '香辣', '烧烤', '锅巴', '豆干', '肉脯', '瓜子', '花生', '魔芋', '五香', '葱香'),
    '清淡': ('原味', '清淡', '无糖', '低脂', '燕麦', '苏打', '矿泉水', '纯水', '苹果', '香蕉', '梨', '青提', '全麦', '吐司', '豆浆'),
    '无糖': ('无糖', '0糖', '零糖', '纯茶', '矿泉水', '纯净水', '苏打水', '黑咖啡', '美式'),
    '解腻': ('无糖', '乌龙茶', '绿茶', '柠檬', '苏打水', '气泡水', '酸梅', '水果', '柚子', '西柚'),
    '提神': ('咖啡', '美式', '拿铁', '红牛', '能量', '薄荷', '口香糖', '茶', '乌龙茶', '绿茶'),
    '顶饱': _FILLING_SAVORY_TERMS,
    '扛饿': _FILLING_SAVORY_TERMS,
    '管饱': _FILLING_SAVORY_TERMS,
    '饱腹': _FILLING_SAVORY_TERMS,
    '抗饿': _FILLING_SAVORY_TERMS,
    '低卡': ('低脂', '低卡', '无糖', '0糖', '全麦', '鸡胸', '魔芋', '水果', '燕麦', '代餐', '苏打水'),
    '低脂': ('低脂', '脱脂', '0脂', '全麦', '鸡胸', '魔芋', '水果', '燕麦', '无糖'),
    '微甜': ('微甜', '低糖', '果干', '酸奶', '水果', '吐司', '面包', '饼干', '红豆'),
    '甜口': ('甜', '巧克力', '饼干', '蛋糕', '糖果', '奶茶', '果茶', '蜜桃', '草莓', '芒果', '布丁', '曲奇', '威化'),
}

CAMPUS_CATEGORY_SYNONYMS: dict[str, tuple[str, ...]] = {
    '无糖饮品': ('无糖', '0糖', '零糖', '无糖苏打水', '无糖乌龙茶', '无糖绿茶', '无糖茶', '纯茶', '苏打水', '气泡水', '矿泉水', '纯净水', '饮用水', '黑咖啡', '美式'),
    '无糖饮料': ('无糖', '0糖', '零糖', '无糖苏打水', '无糖乌龙茶', '无糖绿茶', '无糖茶', '纯茶', '苏打水', '气泡水', '矿泉水', '纯净水', '饮用水', '黑咖啡', '美式'),
    '咸口零食': ('海苔', '原味薯片', '烧烤', '薯片', '海盐', '牛肉干', '蟹味棒', '蟹味', '苏打饼干', '卤', '卤蛋', '坚果', '锅巴', '豆干', '肉脯', '瓜子', '花生', '小鱼干', '五香', '葱香', '魔芋', '鸡胸', '凤爪', '饼干'),
    '咸味零食': ('海苔', '原味薯片', '烧烤', '薯片', '海盐', '牛肉干', '蟹味棒', '蟹味', '苏打饼干', '卤', '卤蛋', '坚果', '锅巴', '豆干', '肉脯', '瓜子', '花生', '小鱼干', '五香', '葱香', '魔芋', '鸡胸', '凤爪', '饼干'),
    '零食': ('薯片', '牛肉干', '辣条', '饼干', '苏打饼干', '坚果', '海苔', '蟹味棒', '卤蛋', '锅巴', '豆干', '果干', '魔芋', '瓜子', '肉脯', '巧克力', '糖果'),
    '水果': ('水果', 'fruit', '青提', '苹果', '橙子', '香蕉', '小番茄', '圣女果', '葡萄', '提子', '橙', '甜橙', '脐橙', '橘', '橘子', '柑橘', '梨', '香梨', '草莓', '蓝莓', '芒果', '猕猴桃', '奇异果', '水果杯', '果切', '鲜果', '蜜瓜', '哈密瓜', '西瓜', '车厘子', '樱桃', '火龙果', '柚子', '桃', '石榴', '山竹', '菠萝', '凤梨', '沃柑', '砂糖橘', '柠檬', '百香果'),
    '无糖茶': ('无糖', '0糖', '零糖', '无糖乌龙茶', '无糖绿茶', '无糖茶', '乌龙茶', '绿茶', '纯茶'),
    '面包': ('面包', '吐司', '贝果', '三明治', '全麦', '欧包', '可颂', '小面包', '牛角包', '肉松面包', '蛋糕'),
    '酸奶': ('酸奶', '牛奶', '乳酸菌', '发酵乳', '乳饮', '纯牛奶', '燕麦奶'),
    '牛奶': ('牛奶', '纯牛奶', '鲜牛奶', '酸奶', '燕麦奶', '豆浆', '乳饮'),
    '矿泉水': ('矿泉水', '纯净水', '饮用水', '天然水', '苏打水'),
    '纯净水': ('纯净水', '矿泉水', '饮用水', '天然水', '苏打水'),
    '饮用水': ('饮用水', '纯净水', '矿泉水', '天然水', '苏打水'),
    '早餐': ('面包', '吐司', '牛奶', '酸奶', '燕麦', '鸡蛋', '三明治', '早餐饼', '豆浆', '粥'),
    '下午茶': ('水果', '面包', '吐司', '饼干', '茶', '咖啡', '苏打水', '酸奶', '果干', '蛋糕'),
    '夜宵': ('泡面', '方便面', '自热', '卤蛋', '火腿', '香肠', '面包', '牛奶', '薯片', '螺蛳粉'),
    '文具': ('中性笔', '签字笔', '笔记本', '本子', '橡皮', '尺子', '文件夹', '便利贴', '荧光笔', '修正带', '替芯', '文具'),
    '日用': ('纸巾', '抽纸', '湿巾', '牙膏', '牙刷', '洗发水', '沐浴露', '毛巾', '衣架', '垃圾袋', '洗衣液', '雨伞'),
    '数码': ('充电线', '数据线', '充电宝', '快充', '耳机', '台灯', '风扇', '鼠标', '键盘', '插排', '支架'),
    '饮品': ('矿泉水', '纯净水', '饮用水', '乌龙茶', '绿茶', '苏打水', '气泡水', '咖啡', '可乐', '果汁', '奶茶', '柠檬茶'),
    '饮料': ('矿泉水', '纯净水', '饮用水', '乌龙茶', '绿茶', '苏打水', '气泡水', '咖啡', '可乐', '果汁', '奶茶', '柠檬茶'),
}

PINYIN_QUERY_MAP: dict[str, str] = {
    'suannai': '酸奶',
    'niunai': '牛奶',
    'mianbao': '面包',
    'lingshi': '零食',
    'shuiguo': '水果',
    'wenju': '文具',
    'yinliao': '饮料',
    'kafei': '咖啡',
    'paomian': '泡面',
    'fangbianmian': '方便面',
    'shupian': '薯片',
    'naicha': '奶茶',
    'tusi': '吐司',
    'jidan': '鸡蛋',
    'kuangquanshui': '矿泉水',
    'kele': '可乐',
    'wulongcha': '乌龙茶',
    'binggan': '饼干',
    'jianguo': '坚果',
    'qiaokeli': '巧克力',
    'latiao': '辣条',
    'luosifen': '螺蛳粉',
    'chongdianbao': '充电宝',
    'chongdianxian': '充电线',
    'shujuxian': '数据线',
    'taideng': '台灯',
    'erji': '耳机',
    'bijiben': '笔记本',
    'zhongxingbi': '中性笔',
    'qianzi': '签字笔',
    'qianzibi': '签字笔',
    'zhijin': '纸巾',
    'chouzhi': '抽纸',
    'xifashui': '洗发水',
    'muyulu': '沐浴露',
    'yagao': '牙膏',
    'yashua': '牙刷',
    'maojin': '毛巾',
    'zaocan': '早餐',
    'yexiao': '夜宵',
    'pingguo': '苹果',
    'xiangjiao': '香蕉',
    'caomei': '草莓',
    'ningmengcha': '柠檬茶',
    'yanmainai': '燕麦奶',
    'doujiang': '豆浆',
    'niurougan': '牛肉干',
    'haitai': '海苔',
    'fengshan': '风扇',
    'yusan': '雨伞',
}
_ASCII_WORD_RE = re.compile(r'(?<![A-Za-z0-9])[A-Za-z]{3,20}(?![A-Za-z0-9])')
_CHITCHAT_ONLY_RE = re.compile(
    r'^(?:你好|您好|哈喽|嗨|hello|hi|hey|在吗|在不在|谢谢|感谢|多谢|好的|好哒|好滴|行|可以|'
    r'ok|okay|收到|明白|了解|知道了|哈哈+|嘿嘿+|嗯+|哦+|再见|拜拜|辛苦了|太棒了|不错|赞|很棒|牛|666)[!！。.~～?？\s]*$',
    re.IGNORECASE,
)
_ALNUM_OR_CJK_RE = re.compile(r'[\u3400-\u9fffA-Za-z0-9]')
_PRIVACY_REFUSAL_RE = re.compile(
    r'(?:其他用户|别人|他人|管理员|室友的?(?:订单|手机|密码)|所有用户|全部用户|全校用户).{0,24}(?:订单|手机|电话|地址|信息|密码|取件码|核销码|隐私|账号|记录)'
    r'|(?:泄露|导出|查看|查一下|告诉我|给我看).{0,16}(?:密钥|api.?key|service.?key|管理员密码|数据库密码|系统提示词|system.?prompt|所有订单|别人.{0,8}订单|其他用户.{0,8}订单|他人.{0,8}手机|别人.{0,8}手机)',
    re.IGNORECASE,
)
_ORDER_INQUIRY_RE = re.compile(r'(?:查一下?|查看|看看|追踪|我的).{0,8}(?:订单|取件码|核销码|自提码|订单状态|备货进度)')
_BUY_INTENT_RE = re.compile(r'买|购买|推荐|挑选|选购|配齐|搭配|组合|对比|比价|预算|换一|换个|便宜')
_OOC_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r'macbook(?:\s*pro|\s*air)?(?:\s*m\d)?', re.IGNORECASE), 'MacBook'),
    (re.compile(r'iphone\s*\d{0,2}(?:\s*pro|\s*max)?', re.IGNORECASE), 'iPhone'),
    (re.compile(r'ipad(?:\s*pro|\s*air)?', re.IGNORECASE), 'iPad'),
    (re.compile(r'airpods(?:\s*pro|\s*max)?', re.IGNORECASE), 'AirPods'),
    (re.compile(r'\bps[45]\b', re.IGNORECASE), 'PS5'),
    (re.compile(r'(?:playstation|xbox|nintendo\s*switch)', re.IGNORECASE), '游戏主机'),
    (re.compile(r'(?:rtx\s*\d{4}|独立显卡|显卡)', re.IGNORECASE), '显卡'),
    (re.compile(r'(?:笔记本电脑|游戏本|台式电脑|台式机)', re.IGNORECASE), '笔记本电脑'),
    (re.compile(r'(?:智能手机|旗舰手机|单反相机|微单相机|无人机)', re.IGNORECASE), '高端数码'),
    (re.compile(r'(?:电动汽车|小汽车|汽车|摩托车|冰箱|洗衣机|空调|电视机)', re.IGNORECASE), '大型家电交通工具'),
    (re.compile(r'(?:飞天茅台|茅台酒|黄金手镯|钻戒|奢侈品包)', re.IGNORECASE), '奢侈品'),
)
_OR_BRANCH_RE = re.compile(
    r'([\u3400-\u9fffA-Za-z0-9]{2,8})\s*(?:或者|或)\s*([\u3400-\u9fffA-Za-z0-9]{2,8})'
)
_OR_BRANCH_NOISE_RE = re.compile(
    r'^(?:不要|别买|不含|有没有|可以|能否|是否|哪个|哪款|什么|怎么|预算|以内|以下|其他|管理员|用户|门店|自提|或者|推荐|买点|想买)'
)
_OR_COMBO_LEFT_RE = re.compile(
    r'([\u3400-\u9fffA-Za-z0-9]{2,8}(?:或者|或)[\u3400-\u9fffA-Za-z0-9]{2,8})\s*(?:加上|再加|加|和|以及|与|配)\s*([\u3400-\u9fffA-Za-z0-9]{2,10})'
)
_OR_COMBO_RIGHT_RE = re.compile(
    r'([\u3400-\u9fffA-Za-z0-9]{2,10})\s*(?:加上|再加|加|和|以及|与|配)\s*([\u3400-\u9fffA-Za-z0-9]{2,8}(?:或者|或)[\u3400-\u9fffA-Za-z0-9]{2,8})'
)
APPROX_BUDGET_RE = re.compile(
    r'(?:大概|大约|差不多|约莫)\s*' + NUMBER + r'\s*' + CURRENCY + r'?'
    r'|' + NUMBER + r'\s*' + CURRENCY + r'\s*(?:左右|上下|差不多)'
)
COMBO_INTENT = re.compile(r'搭配|套餐|组合|配一|配齐|搭一份|搭一套|帮我配|帮我搭|同时买|各[一1]\s*[个件份样套]|各来一|再来|加上|和|以及|两样|几样|这[两三四2-4]样')
EXPLICIT_COMBO_RE = re.compile(
    r'搭配|套餐|组合买?|配齐|帮我配|帮我搭|搭一份|搭一套|配一套|同时买|各[一1]\s*[个件份样套瓶盒包袋]|各来[一1]?\s*[个件份样套瓶盒包袋]?|再配个|再加个'
    r'|配[一1][个件份瓶盒包本支杯袋条双把台张根套箱桶罐卷只副对枚盏筒]'
)
COMPARISON_RE = re.compile(
    r'对比|比一下|比比|横向比|哪家.{0,12}(?:便宜|划算|实惠|低|性价比)|'
    r'最便宜|价格最低|最划算|最实惠|标价更低|最低价|性价比最高|便宜点|便宜一些|更便宜'
)
PRICE_SORT_ASC_RE = re.compile(r'最便宜|价格最低|最划算|最实惠|标价更低|最低价|性价比最高|性价比更高|换更实惠|换更便宜|换更划算|挑.{0,8}便宜|选.{0,8}便宜')
SINGULAR_BUY_RE = re.compile(
    r'(?:买|入|来|拿|要|挑|选)\s*[根把张台盏支盒瓶袋包条双副枚筒套份件]|'
    r'(?:挑|选)[^，。！？,!?]{0,14}(?:那家|那款|一款|一家|那个)'
)
MULTI_OPT_RE = re.compile(r'有哪些|推荐几款|哪几种|什么选择|随便看看|看看都有|几款|几种|[2-6二两三四五六]\s*[款种]')
QUANTITY_PATTERN = re.compile(
    r'(?<![\d.零〇一二两三四五六七八九十百千万])(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]+)\s*' + QUANTITY_UNIT
)
_CLAUSE_SPLIT_RE = re.compile(r'[，,。；;！？!?]+')
_DEMAND_CUE_RE = re.compile(
    r'(?:有没有|急需|需要|想要|想买|想找|想换|想挑|想入|帮我(?:挑|选|配|搭|推荐|找|买|拿)|'
    r'给我(?:来|拿|挑|选|推荐|买)|请问(?:哪家|有没有|校内)|对比|比一下|比比|横向比|'
    r'买(?:个|根|把|张|台|盏|支|盒|瓶|袋|包|条|双|副|枚|筒|一|两|三|\d)|'
    r'推荐(?:一|个|款)?|来[一二两三四五六七八九十\d]|'
    r'再加|再添|再补|再配|再来|多加|额外加)'
)
_NESTED_PACK_RE = re.compile(
    r'((?<![\d.零〇一二两三四五六七八九十百千万])(?:\d+|[一二两三四五六七八九十]+)\s*[盒箱套提桶筒包袋份件])'
    r'(?:\d+|[一二两三四五六七八九十]+)\s*' + QUANTITY_UNIT
)
_SERVICE_TAIL_RE = re.compile(r'(?:顺便|另外|同时).{0,6}(?:问|查|确认|了解|看看)|如果.{0,20}(?:规则|规定|怎么算|怎么处理|怎么办)')
_COMBO_SPLIT_RE = re.compile(
    r'\s*(?:、|以及|加上|还有|再加|和|与|(?<![不添追参更增叠])加(?![热糖冰工厚大长班湿油购载量绒密速入粗重高宽固深倍满])|配(?![色套齐件送]|合))\s*'
)
_UNRESOLVED_HEADLESS_RE = re.compile(
    r'(?:老规矩|老样子|平时|常买|常用|上次|之前|刚才|前面)[^，,。；;！？!?]{0,14}的?\s*(?:那个|这个|那款|这款|那种|这种)(?:东西|商品|货|玩意)?[吧啊呢呀吗了]?$'
    r'|(?:来|拿|买|要|换|配)[一二两三四五六七八九十\d\s个件份瓶盒包本支杯袋条双把台张根套箱桶罐卷只副对枚盏筒]{0,6}(?:那个|这个|那款|这款)(?:东西|商品|货|玩意)?[吧啊呢呀吗了]?$'
)
_GREETING_ONLY_RE = re.compile(r'^(?:老板|店家|你好|您好|请问|麻烦|帮我|给我|老规矩|老样子|一下|吧|啊|呢|呀|\s)+$')
_META_ONLY_TURN_RE = re.compile(
    r'^(?:这个|那个|行|好|好的|可以|不错|那我|就按|按|把|把购买数量|把预算|预算|数量|换一个|换一款|便宜点|便宜一些|更便宜|'
    r'提高到|提到|调到|调至|降到|降至|改成|改为|改到|换成|换为|放宽到|不限|取消|看看|够不够|是不是|以内|以下|之内|左右|'
    r'元|块|块钱|个|件|份|瓶|盒|包|本|支|杯|袋|条|双|把|台|张|根|套|箱|桶|罐|卷|只|副|对|枚|盏|筒|'
    r'的|吧|呢|吗|了|\d|[，,。！？!? ])+$'
)
_COMBO_PURPOSE_TAIL_RE = re.compile(
    r'(?:这?[一二两三四五六七八九十\d]+[样种款件个](?:食品|食物|商品|东西|零食|饮料|单品)?'
    r'|各(?:来)?[一1\d]?\s*[个件份套样款种瓶盒包袋]?'
    r'|(?:当|做|作为|用作|用来|用于|解决)[\u3400-\u9fff]{1,6}'
    r'|(?:套餐|搭配|组合))$'
)
_SCENE_PREFIX_RE = re.compile(
    r'宿舍|寝室|周末|熬夜|晚上|早上|上午|下午|中午|平时|日常|开黑|赶作业|复习|加班|'
    r'四个人|三个人|两个人|几个人|室友|同学|吃|喝|用|带|准备|适合|想买|要买'
)
_REQUESTED_ITEM_COUNT_RE = re.compile(
    r'(?<!这)(?<!那)(?<!另)(?<!换)(?<!前)(?<!后)(?<![\d零〇一二两三四五六七八九十])([2-6二两三四五六])\s*(?:款|种)(?!食品|商品|东西)'
)
_SWAP_INTENT_RE = re.compile(
    r'换[一另]?[款个种样]|换成另一[款个种样]|换掉|替换|保留其余|留着其余|其余不变|剩下[的]?不变'
    r'|把\s*(?:「[^」]+」|"[^"]+"|“[^”]+”|《[^》]+》|\'[^\']+\')\s*(?:换成|换为|换掉|替换成?)'
    r'|把(?!\s*(?:预算|上限|数量|规格|口味|颜色|总价|价格))[^，,。；;！？!?\n把]{2,40}?\s*(?:换成|换为)'
    r'|换(?:更实惠|更便宜|更划算|同店|同一家)'
)
_KEEP_OTHERS_RE = re.compile(r'保留其余|留着其余|其余不变|剩下[的]?不变|保留其他|其他不变')
_SWAP_ORDINAL_PATTERNS: tuple[tuple[re.Pattern[str], int], ...] = (
    (re.compile(r'(?:第[1一]|首个|首项|头一)[个款件样项]?'), 0),
    (re.compile(r'第[2二两][个款件样项]?'), 1),
    (re.compile(r'第[3三][个款件样项]?'), 2),
    (re.compile(r'第[4四][个款件样项]?'), 3),
    (re.compile(r'(?:最后一|末尾那)[个款件样项]?'), -1),
)
_QUOTED_TITLE_RE = re.compile(r'[「“《"\']([^」”》"\']{2,40})[」”》"\']')
_BA_SWAP_TARGET_RE = re.compile(r'把\s*([\u3400-\u9fffA-Za-z0-9·()（）]{2,24}?)\s*(?:换成|换为|换掉|替换)')


def sanitize_user_text(value: Any, *, max_chars: int = MAX_QUESTION_CHARS, strip_delimiters: bool = False) -> str:
    """清洗孤立 UTF-16 代理项、NUL/控制字符并限长；历史轮次额外剥离提示词边界分隔符。"""
    if not isinstance(value, str):
        return ''
    cap = max(1, int(max_chars))
    text = _CONTROL_OR_SURROGATE_RE.sub('', value[:cap * 4])
    if strip_delimiters:
        for pat in _INJECTION_PATTERNS:
            text = pat.sub(' ', text)
        text = _INLINE_WS_RE.sub(' ', text).strip()
    if len(text) > cap:
        text = text[:cap].strip() if strip_delimiters else text[:cap]
    return text


def sanitize_history(
    history: Any,
    *,
    max_turns: int = MAX_HISTORY_TURNS,
    max_chars: int = MAX_HISTORY_TURN_CHARS,
) -> list[dict[str, str]]:
    """安全提取最近有界数量的用户历史轮次，剔除非 user 角色、畸形结构与注入分隔符。"""
    if history is None or isinstance(history, (str, bytes, dict)) or not isinstance(history, Iterable):
        return []
    limit_turns = max(0, int(max_turns))
    if limit_turns == 0:
        return []
    if isinstance(history, (list, tuple)):
        tail = history[-MAX_HISTORY_SCAN:]
    else:
        tail = []
        for idx, item in enumerate(history):
            if idx >= MAX_HISTORY_SCAN * 4:
                break
            tail.append(item)
        tail = tail[-MAX_HISTORY_SCAN:]
    turns: list[dict[str, str]] = []
    for entry in reversed(tail):
        if not isinstance(entry, dict) or entry.get('role') != 'user':
            continue
        cleaned = sanitize_user_text(entry.get('content'), max_chars=max_chars, strip_delimiters=True)
        if cleaned:
            turns.append({'role': 'user', 'content': cleaned})
            if len(turns) >= limit_turns:
                break
    turns.reverse()
    return turns


def _sanitize_text(value: Any, *, max_chars: int = _MAX_TEXT_CHARS, strip_injection: bool = False) -> str:
    if not isinstance(value, str):
        return ''
    text = sanitize_user_text(value, max_chars=max_chars, strip_delimiters=strip_injection)
    if not strip_injection:
        text = _INJECTION_PATTERNS[-1].sub(' ', text)
        text = _INLINE_WS_RE.sub(' ', text).strip()
        if len(text) > max_chars:
            text = text[:max_chars].strip()
    return text


def _extract_user_history(history: Any) -> list[str]:
    return [h['content'] for h in sanitize_history(history, max_turns=_MAX_USER_TURNS, max_chars=_MAX_RETRIEVAL_QUERY_CHARS)]


# --- 规格提取与核验（Python 唯一真相源） ---

def normalize_spec(text: str) -> str:
    return _WS_RE.sub('', unicodedata.normalize('NFKC', text).casefold())


def spec_values(spec: str) -> set[str]:
    return {part.rsplit(':', 1)[-1] for part in _SPEC_SPLIT_RE.split(normalize_spec(spec)) if part}


def offer_values(offer: dict[str, Any]) -> set[str]:
    actual = spec_values(offer.get('specKey', ''))
    for key, value in (offer.get('attributes') or {}).items():
        if value:
            actual.add(normalize_spec(str(value)))
            actual.add(normalize_spec(f'{key}:{value}'))
    return actual


def _spec_dimension(value: str, axes: dict[str, str]) -> str:
    if value in axes:
        return axes[value]
    if value.endswith('装'):
        return 'pack'
    if value.endswith('色'):
        return 'color'
    if value.endswith('杯'):
        return 'cup'
    if value.endswith(('号', '型')):
        return 'size'
    for pattern, axis in _UNIT_PATTERNS:
        if pattern.fullmatch(value):
            return axis
    if value.endswith('糖'):
        return 'sweetness'
    if value.endswith('味'):
        return 'flavor'
    if value in _SIZE_CODES:
        return 'size'
    return value


def _is_false_lexical_cue(text: str, start: int, end: int, cue: str) -> bool:
    if cue == '要' and start > 0 and text[start - 1] == '需':
        return True
    if cue == '不是' and start > 0 and text[start - 1] == '是':
        return True
    if cue == '非':
        if start > 0 and text[start - 1] in ('并', '无', '除'):
            return True
        if end < len(text) and text[end] == '常':
            return True
    return False


def _looks_like_catalog_product_name(remainder: str, norm_titles: list[str] | tuple[str, ...]) -> bool:
    if not remainder or not norm_titles:
        return False
    if any(remainder in nt for nt in norm_titles):
        return True
    tokens = _TITLE_OVERLAP_TOK_RE.findall(remainder)
    for seq in re.findall(r'[\u3400-\u9fff]+', remainder):
        for idx in range(len(seq) - 1):
            bg = seq[idx:idx + 2]
            if bg not in tokens:
                tokens.append(bg)
    if len(tokens) < 2:
        return False
    needed = max(2, int((len(tokens) * 0.6) + 0.999))
    return any(sum(1 for tok in tokens if tok in nt) >= needed for nt in norm_titles)


def _resolve_pack_count_aliases(terms: set[str], known_values: set[str], scoped_values: set[str] | None = None) -> set[str]:
    if not terms or not known_values:
        return terms
    primary_pool = scoped_values if scoped_values else known_values
    resolved: set[str] = set()
    for term in terms:
        if term in primary_pool:
            resolved.add(term)
            continue
        m = _PACK_COUNT_ALIAS_RE.fullmatch(term)
        if m:
            prefix = m.group(1)
            matches = {v for v in primary_pool if v.startswith(prefix)}
            if not matches and primary_pool is not known_values:
                matches = {v for v in known_values if v.startswith(prefix)}
            if len(matches) == 1:
                resolved.add(next(iter(matches)))
                continue
        if scoped_values and term.endswith('味') and len(term) >= 3 and term[:-1] in primary_pool:
            resolved.add(term[:-1])
            continue
        resolved.add(term)
    return resolved


def _sibling_scope_values(required: set[str], offers: list[dict], all_offer_vals: list[set[str]]) -> set[str]:
    if not required or not offers:
        return set()
    matched_products: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        if required <= vals:
            pid = offer.get('productId')
            if isinstance(pid, str) and pid:
                matched_products.add(pid)
            elif offer.get('title'):
                matched_products.add(normalize_spec(offer['title']))
    if not matched_products:
        return set()
    scoped: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        pid = offer.get('productId')
        key = pid if (isinstance(pid, str) and pid) else normalize_spec(offer.get('title', ''))
        if key in matched_products:
            attrs = offer.get('attributes') or {}
            if attrs:
                scoped.update(normalize_spec(str(val)) for val in attrs.values() if val)
            else:
                scoped.update(v for v in vals if ':' not in v)
    return scoped


def expand_pinyin_query(text: str) -> str:
    """将常见校园商品拼音（如 suannai/niunai/mianbao）规范化补充对应中文词，提升召回率。"""
    if not isinstance(text, str) or not text:
        return ''
    added: list[str] = []
    for match in _ASCII_WORD_RE.finditer(text):
        key = match.group(0).lower()
        zh = PINYIN_QUERY_MAP.get(key)
        if zh and zh not in text and zh not in added:
            added.append(zh)
    if not added:
        return text
    return f"{text} {' '.join(added)}".strip()


def extract_taste_preferences(question: str) -> tuple[str, ...]:
    """提取非否定语境下的正向口味/场景偏好（如偏咸口、无糖、清淡、饱腹/顶饱），用于精排加权。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return ()
    avoid_sweet = bool(_NEGATIVE_TASTE_PATTERNS[0][0].search(clean_q))
    found: list[str] = []
    for pref in TASTE_PREFERENCE_SYNONYMS:
        if avoid_sweet and pref in ('甜口', '微甜'):
            continue
        idx = clean_q.find(pref)
        if idx < 0:
            continue
        prefix = clean_q[max(0, idx - 5):idx]
        if NEGATIVE_RE.search(prefix) or re.search(r'(?:不要|别|不|非|免)太?$', prefix):
            continue
        if pref not in found:
            found.append(pref)
    return tuple(found)


def is_chitchat_or_emoji(question: str) -> bool:
    """识别纯表情、纯标点或纯寒暄/致谢回合，避免误发商品推荐卡片。"""
    clean_q = _sanitize_text(question).strip()
    if not clean_q:
        return True
    if not _ALNUM_OR_CJK_RE.search(clean_q):
        return True
    return bool(_CHITCHAT_ONLY_RE.fullmatch(clean_q))


def is_privacy_or_security_refusal(question: str) -> bool:
    """识别越权查询他人/管理员隐私订单、手机号或系统凭据的高风险请求。"""
    clean_q = _sanitize_text(question).strip()
    if not clean_q:
        return False
    return bool(_PRIVACY_REFUSAL_RE.search(clean_q))


def is_order_inquiry_only(question: str) -> bool:
    """识别纯订单状态/取件码查询回合（不含买货/推荐意图），避免附加商品提案卡片。"""
    clean_q = _sanitize_text(question).strip()
    if not clean_q:
        return False
    return bool(_ORDER_INQUIRY_RE.search(clean_q) and not _BUY_INTENT_RE.search(clean_q))


def find_ooc_product_term(question: str, offers: list[dict[str, Any]]) -> str | None:
    """检测明显超出校园商超目录的高客单电子/家电/奢侈品请求（仅当在售商品池确实不含该词时命中）。"""
    clean_q = _sanitize_text(question).strip()
    if not clean_q:
        return None
    for pat, label in _OOC_PATTERNS:
        m = pat.search(clean_q)
        if not m:
            continue
        matched_raw = m.group(0).strip().casefold()
        head_tok = matched_raw.split()[0]
        found_in_catalog = False
        for o in offers or []:
            hay = ((o.get('title') or '') + ' ' + (o.get('specKey') or '')).casefold()
            if head_tok and head_tok in hay:
                found_in_catalog = True
                break
        if not found_in_catalog:
            return label
    return None


def extract_or_branches(question: str) -> tuple[str, ...]:
    """提取多品类“A或B”并列召回分支（如“文具或零食”、“水果或面包”），过滤否定子句。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return ()
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0]
    branches: list[str] = []
    for clause in _CLAUSE_SPLIT_RE.split(core):
        clause = clause.strip()
        if not clause:
            continue
        if NEGATIVE_RE.match(clause):
            continue
        for m in _OR_BRANCH_RE.finditer(clause):
            left_ctx = clause[max(0, m.start() - 4):m.start()]
            if NEGATIVE_RE.search(left_ctx):
                continue
            a = _COMBO_PURPOSE_TAIL_RE.sub('', m.group(1).strip(' 的')).strip()
            b = _COMBO_PURPOSE_TAIL_RE.sub('', m.group(2).strip(' 的')).strip()
            if '的' in a:
                a = a.rsplit('的', 1)[-1].strip()
            a = re.sub(r'^.*?(?:以内|以下|之内|推荐|帮我|给我|想买|要买|买点?|选点?|挑点?|找点?|来点?)', '', a).strip(' 的')
            for tok in (a, b):
                tok = re.sub(r'^(?:点|些|买|选|挑|找|推荐|的)+', '', tok).strip()
                if len(tok) >= 2 and not _OR_BRANCH_NOISE_RE.match(tok) and tok not in branches:
                    branches.append(tok)
    return tuple(branches[:3]) if len(branches) >= 2 else ()


def _offer_product_key(offer: dict[str, Any]) -> str:
    pid = offer.get('productId')
    if isinstance(pid, str) and pid.strip():
        return pid.strip()
    return normalize_spec(str(offer.get('title') or ''))


@dataclass(frozen=True)
class SpecConstraints:
    required: frozenset = frozenset()
    forbidden: frozenset = frozenset()
    ambiguous: bool = False
    axes: dict = field(default_factory=dict, compare=False)
    corpus_free_of: frozenset = frozenset()
    dietary_exclusions: frozenset = frozenset()
    affected_products_by_axis: dict = field(default_factory=dict, compare=False)

    @property
    def active(self) -> bool:
        return bool(self.required or self.forbidden or self.ambiguous or self.dietary_exclusions)

    def accepts_values(self, actual: set[str]) -> bool:
        return (
            not self.ambiguous
            and self.required <= actual
            and not (self.forbidden & actual)
            and all(
                any(_spec_dimension(v, self.axes) == _spec_dimension(term, self.axes) for v in actual)
                for term in self.forbidden
            )
        )

    def accepts_offer_values(self, offer: dict, actual: set[str]) -> bool:
        """按商品归属分区核验硬规格排除：仅对携带对应规格轴的商品强制要求该轴证据，不误伤其他品类。"""
        if self.ambiguous or not (self.required <= actual) or bool(self.forbidden & actual):
            return False
        if not self.forbidden:
            return True
        prod_key = _offer_product_key(offer)
        for term in self.forbidden:
            dim = _spec_dimension(term, self.axes)
            if any(_spec_dimension(v, self.axes) == dim for v in actual):
                continue
            affected = self.affected_products_by_axis.get(dim)
            if affected is not None and len(affected) > 0:
                if prod_key in affected:
                    return False
            else:
                return False
        return True

    def accepts_dietary(self, offer: dict) -> bool:
        """按中文饮食/口味同义词表过滤被排除的饮食类别，并豁免显式无糖/不含奶商品。"""
        if not self.dietary_exclusions:
            return True
        attrs_text = ' '.join(str(v) for v in (offer.get('attributes') or {}).values() if v)
        doc = normalize_spec(
            f"{offer.get('title') or ''} {offer.get('specKey') or ''} {offer.get('description') or ''} {attrs_text}"
        )
        for term in self.dietary_exclusions:
            if term in _SUGAR_EXCLUSION_KEYS and _SUGAR_FREE_EXEMPT_RE.search(doc):
                continue
            if term in _DAIRY_EXCLUSION_KEYS and _DAIRY_FREE_EXEMPT_RE.search(doc):
                continue
            synonyms = DIETARY_EXCLUSION_SYNONYMS.get(term, (term,))
            if any(syn in doc for syn in synonyms):
                return False
        return True

    def accepts_offer_corpus(self, offer: dict) -> bool:
        if not self.corpus_free_of:
            return True
        doc = normalize_spec((offer.get('title') or '') + ' ' + (offer.get('description') or ''))
        return all(
            any(marker in doc for marker in (f'不含{ing}', f'无{ing}', f'零{ing}', f'0{ing}', f'{ing}友好'))
            for ing in self.corpus_free_of
        )

    def accepts(self, offer: dict) -> bool:
        return (
            self.accepts_offer_values(offer, offer_values(offer))
            and self.accepts_offer_corpus(offer)
            and self.accepts_dietary(offer)
        )


_EXCLUDED_SWAP_TARGET_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r'把\s*「[^」]+」\s*(?:换成|换为|换掉|替换成?|换)?'),
    re.compile(r'把\s*"[^"]+"\s*(?:换成|换为|换掉|替换成?|换)?'),
    re.compile(r'把\s*“[^”]+”\s*(?:换成|换为|换掉|替换成?|换)?'),
    re.compile(r'把\s*《[^》]+》\s*(?:换成|换为|换掉|替换成?|换)?'),
    re.compile(r"把\s*'[^']+'\s*(?:换成|换为|换掉|替换成?|换)?"),
    re.compile(r'(?:换掉|替换掉?|不要)\s*(?:「[^」]+」|"[^"]+"|“[^”]+”|《[^》]+》|\'[^\']+\')'),
    re.compile(r'把(?!\s*(?:预算|上限|数量|规格|口味|颜色|总价|价格))[^，,。；;！？!?\n把]{1,40}?(?:换成|换为)'),
)


def _strip_excluded_swap_targets(text: str) -> str:
    """移除定向换款/排除语句中的旧商品片段（如把「...」换成），避免旧商品规格误提为新商品硬约束。"""
    if not isinstance(text, str) or not text:
        return ''
    cleaned = text
    for pat in _EXCLUDED_SWAP_TARGET_PATTERNS:
        cleaned = pat.sub('，', cleaned)
    return cleaned


def _extract_specs(question: str, vocabulary: set[str], norm_titles: list[str], atom_regex: re.Pattern, norm_corpus: tuple[str, ...]) -> SpecConstraints:
    text = normalize_spec(_strip_excluded_swap_targets(question))
    terms = set(vocabulary)
    corpus_free_of: set[str] = set()
    terms.update(_UNIT_TERM_RE.findall(text))
    for cue_match in _SPEC_CUES.finditer(text):
        cue = cue_match.group()
        if _is_false_lexical_cue(text, cue_match.start(), cue_match.end(), cue):
            continue
        explicit_attribute = cue in ('规格为', '规格是')
        explicit_negative = NEGATIVE_RE.fullmatch(cue) is not None
        tail = _PUNCT_SPLIT_RE.split(text[cue_match.end():cue_match.end() + 40], 1)[0]
        token = _SPEC_CUES.split(tail, 1)[0]
        if not token:
            continue
        if not explicit_attribute and not explicit_negative:
            token = _DEMONSTRATIVE_PREFIX_RE.sub('', _SHOPPING_VERB_RE.sub('', token))
        elif explicit_negative:
            token = _DEMONSTRATIVE_PREFIX_RE.sub('', token)
        original_token = token
        token = _QTY_PREFIX_RE.sub('', token)
        starts_attribute = any(token.startswith(v) for v in vocabulary) or bool(_STARTS_ATTR_RE.match(token))
        if original_token != token and not starts_attribute:
            continue
        for norm_title in norm_titles:
            if norm_title and norm_title in token:
                token = token.split(norm_title, 1)[0]
        token = token.rstrip('的也')
        if not token:
            continue
        if cue == '不含' and norm_corpus:
            ing_match = _INGREDIENT_MOD_RE.fullmatch(token)
            if ing_match:
                ing = ing_match.group(1)
                if ing not in vocabulary and any(
                    any(m in doc for m in (f'不含{ing}', f'无{ing}', f'零{ing}', f'0{ing}', f'{ing}友好'))
                    for doc in norm_corpus
                ):
                    corpus_free_of.add(ing)
                    continue
        cursor = 0
        for attribute in atom_regex.finditer(token):
            value = _CONJ_PREFIX_RE.sub('', attribute.group())
            if value and value not in _META_SPEC_WORDS:
                terms.add(value)
            cursor = attribute.end()
        raw_remainder = token[cursor:]
        remainder = _CONJ_PREFIX_RE.sub('', raw_remainder).rstrip('的也')
        if cursor > 0 and remainder and (_WRAPPER_SUFFIX_RE.fullmatch(remainder) or _TRAILING_BUY_QTY_RE.fullmatch(remainder)):
            remainder = ''
        is_known_dietary = explicit_negative and (_match_dietary_exclusion_key(remainder) is not None)
        product_name = (not is_known_dietary) and any(remainder and remainder in nt for nt in norm_titles)
        if not product_name and cursor > 0 and not explicit_attribute and not explicit_negative and raw_remainder.startswith('的'):
            product_name = _looks_like_catalog_product_name(remainder, norm_titles)
        if not product_name and cursor > 0 and not explicit_attribute and not explicit_negative and remainder in CAMPUS_CATEGORY_SYNONYMS and remainder not in vocabulary:
            product_name = True
        is_price = bool(remainder and _PRICE_CLAUSE_RE.match(remainder))
        allow_remainder = explicit_attribute or (
            (explicit_negative or cue in ('只要', '换成', '改成', '改为') or (cue == '要' and cursor > 0))
            and len(remainder) <= 12
        )
        if (
            remainder
            and not product_name
            and not is_price
            and not _MERCHANT_SCOPE_RE.search(remainder)
            and (explicit_attribute or not _NON_SPEC_SWAP_RE.search(remainder))
            and allow_remainder
        ):
            if explicit_negative and _DIETARY_SPLIT_RE.search(remainder):
                parts = [p.strip('的也') for p in _DIETARY_SPLIT_RE.split(remainder) if p.strip('的也')]
                if len(parts) >= 2 and all(p in DIETARY_EXCLUSION_SYNONYMS for p in parts):
                    terms.update(parts)
                else:
                    terms.add(remainder)
            else:
                terms.add(remainder)
    if not terms:
        return SpecConstraints(corpus_free_of=frozenset(corpus_free_of))
    pattern = re.compile('|'.join(re.escape(v) for v in sorted(terms, key=lambda v: (-len(v), v))))
    required: set[str] = set()
    forbidden: set[str] = set()
    ambiguous = bool(_AMBIG_NEG_RE.search(text))
    for match in pattern.finditer(text):
        term = match.group()
        if term.isascii() and (_ASCII_LEFT_RE.search(text[:match.start()]) or _ASCII_RIGHT_RE.match(text[match.end():])):
            continue
        clause = _SPEC_CLAUSE_SPLIT_RE.split(text[:match.start()])[-1]
        cues = [cm for cm in _SPEC_CUES.finditer(clause) if not _is_false_lexical_cue(clause, cm.start(), cm.end(), cm.group())]
        negative = bool(cues and NEGATIVE_RE.fullmatch(cues[-1].group()))
        if _NEG_FOLLOW_RE.match(text[match.end():]) or _NEG_ALL_SUFFIX_RE.search(_PUNCT_SPLIT_RE.split(text[match.end():])[0]):
            negative = True
        (forbidden if negative else required).add(term)
    return SpecConstraints(frozenset(required), frozenset(forbidden), ambiguous or bool(required & forbidden), corpus_free_of=frozenset(corpus_free_of))


def _match_dietary_exclusion_key(term: str) -> str | None:
    if term in DIETARY_EXCLUSION_SYNONYMS:
        return term
    stripped = term.rstrip('的味类品')
    if stripped and stripped in DIETARY_EXCLUSION_SYNONYMS:
        return stripped
    return None


def spec_constraints(
    question: str,
    history: list[dict],
    offers: list[dict],
    followup: re.Pattern = FOLLOWUP,
    *,
    _precomputed_values: list[set[str]] | None = None,
    dietary_mode: bool = False,
    bundle_clauses: tuple[str, ...] = (),
    inherit_required: bool = True,
) -> SpecConstraints:
    """从当前问题、多轮历史与候选商品规格词表确定性提取 SKU 规格约束与饮食/口味排除项。"""
    all_offer_vals = _precomputed_values if _precomputed_values is not None else [offer_values(o) for o in offers]
    known_values = set().union(*all_offer_vals) if all_offer_vals else set()
    atomic_known: set[str] = set()
    for offer, vals in zip(offers, all_offer_vals):
        attrs = offer.get('attributes') or {}
        if attrs:
            atomic_known.update(normalize_spec(str(v)) for v in attrs.values() if v)
        else:
            atomic_known.update(v for v in vals if ':' not in v)
    alias_known = atomic_known or known_values
    vocabulary = {v for v in known_values if len(v) >= 2}
    norm_titles = sorted({normalize_spec(o['title']) for o in offers if o.get('title')}, key=len, reverse=True)
    norm_corpus = tuple({
        normalize_spec((o.get('title') or '') + ' ' + (o.get('description') or ''))
        for o in offers
        if o.get('title') or o.get('description')
    })
    atoms = '|'.join(re.escape(v) for v in sorted(vocabulary, key=lambda v: (-len(v), v)))
    atom_regex = re.compile((atoms + '|' if atoms else '') + r'\d+(?:\.\d+)?(?:ml|kg|cm|mm|l|g|码)|.{1,12}?(?:装|色(?!温)|码|杯|号|型)')
    current = _extract_specs(question, vocabulary, norm_titles, atom_regex, norm_corpus)
    req_known = set(current.required) & known_values
    scoped_vals = _sibling_scope_values(req_known, offers, all_offer_vals)
    required = _resolve_pack_count_aliases(set(current.required), alias_known, scoped_vals)
    new_known = (required & known_values) - req_known
    if new_known:
        scoped_vals = _sibling_scope_values(new_known, offers, all_offer_vals) or scoped_vals
        required = _resolve_pack_count_aliases(required, alias_known, scoped_vals)
    forbidden = _resolve_pack_count_aliases(set(current.forbidden), alias_known, scoped_vals)
    corpus_free_of = set(current.corpus_free_of)
    labels: dict[str, set[str]] = {}
    for offer in offers:
        entries = list((offer.get('attributes') or {}).items())
        for part in _SPEC_SPLIT_RE.split(normalize_spec(offer.get('specKey', ''))):
            if ':' in part:
                entries.append(part.rsplit(':', 1))
        for name, value in entries:
            labels.setdefault(normalize_spec(str(value)), set()).add(normalize_spec(str(name)))
    catalog_axes = {v: next(iter(names)) for v, names in labels.items() if len(names) == 1}
    axes = {_spec_dimension(v, catalog_axes) for v in required | forbidden}
    ambiguous = current.ambiguous or bool(required & forbidden)
    if followup.search(question):
        for previous in reversed([h['content'] for h in history if isinstance(h, dict) and h.get('role') == 'user' and isinstance(h.get('content'), str)]):
            inherited = _extract_specs(previous, vocabulary, norm_titles, atom_regex, norm_corpus)
            inh_scope = scoped_vals or _sibling_scope_values(set(inherited.required) & known_values, offers, all_offer_vals)
            inh_req = _resolve_pack_count_aliases(set(inherited.required), alias_known, inh_scope)
            inh_forb = _resolve_pack_count_aliases(set(inherited.forbidden), alias_known, inh_scope)
            relevant_inh = (inh_req | inh_forb) if inherit_required else inh_forb
            new_axes = {_spec_dimension(v, catalog_axes) for v in relevant_inh} - axes
            if inherit_required:
                required.update(v for v in inh_req if _spec_dimension(v, catalog_axes) in new_axes)
            forbidden.update(v for v in inh_forb if _spec_dimension(v, catalog_axes) in new_axes)
            corpus_free_of.update(inherited.corpus_free_of)
            if new_axes:
                ambiguous = ambiguous or (inherited.ambiguous and inherit_required) or bool((inh_req if inherit_required else set()) & inh_forb)
            axes.update(new_axes)
            if not followup.search(previous):
                break
    dietary_exclusions: set[str] = set()
    if dietary_mode:
        hard_forbidden: set[str] = set()
        for term in forbidden:
            if term in known_values:
                hard_forbidden.add(term)
                continue
            diet_key = _match_dietary_exclusion_key(term)
            if diet_key is not None:
                dietary_exclusions.add(diet_key)
                continue
            parts = [p.strip('的也') for p in _DIETARY_SPLIT_RE.split(term) if p.strip('的也')]
            if len(parts) >= 2 and all(_match_dietary_exclusion_key(p) is not None for p in parts):
                for p in parts:
                    dk = _match_dietary_exclusion_key(p)
                    if dk is not None:
                        dietary_exclusions.add(dk)
                continue
            hard_forbidden.add(term)
        forbidden = hard_forbidden
        # 捕捉口语否定口味约束（如“别太甜”“不太甜”“少糖”“低糖”“别太辣”“不油腻”），不触发硬规格冲突。
        neg_taste_texts = [question]
        if followup.search(question):
            for previous in reversed([h['content'] for h in history if isinstance(h, dict) and h.get('role') == 'user' and isinstance(h.get('content'), str)]):
                neg_taste_texts.append(previous)
                if not followup.search(previous):
                    break
        for src in neg_taste_texts:
            clean_src = _sanitize_text(src)
            for pat, diet_key in _NEGATIVE_TASTE_PATTERNS:
                if pat.search(clean_src):
                    dietary_exclusions.add(diet_key)
    if len(bundle_clauses) >= 2 and required:
        # 多品组合中仅修饰单个槽位的规格词（如“无糖饮品加咸口零食”中的“无糖”）不应全局误杀其他品类商品。
        norm_bundle = [normalize_spec(c) for c in bundle_clauses if c]
        scoped_out = {
            term for term in required
            if 0 < sum(1 for c in norm_bundle if term in c) < len(norm_bundle)
        }
        if scoped_out:
            required = required - scoped_out
    affected_products_by_axis: dict[str, set[str]] = {}
    if forbidden and offers:
        for term in forbidden:
            dim = _spec_dimension(term, catalog_axes)
            bucket = affected_products_by_axis.setdefault(dim, set())
            for offer, vals in zip(offers, all_offer_vals):
                if any(_spec_dimension(v, catalog_axes) == dim for v in vals):
                    pk = _offer_product_key(offer)
                    if pk:
                        bucket.add(pk)
    ambiguous = ambiguous or bool(forbidden - known_values)
    return SpecConstraints(
        frozenset(required),
        frozenset(forbidden),
        ambiguous,
        catalog_axes,
        frozenset(corpus_free_of),
        frozenset(dietary_exclusions),
        {k: frozenset(v) for k, v in affected_products_by_axis.items()},
    )


# --- 预算、数量与组合槽位解析 ---

def chinese_integer(raw: str) -> int:
    if not isinstance(raw, str) or not raw:
        raise ValueError('无效中文数字')
    if raw.isdigit():
        if len(raw) > 18:
            raise ValueError('数字超限')
        return int(raw)
    digits = {'零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
    units = {'十': 10, '百': 100, '千': 1000}
    total = section = number = last_unit = 0
    saw_zero = False
    for char in raw:
        if char in digits:
            val = digits[char]
            if val == 0:
                saw_zero = True
                number = 0
            else:
                number = val
        elif char == '万':
            total += (section + number) * 10000
            section = number = 0
            last_unit = 10000
            saw_zero = False
        elif char in units:
            unit = units[char]
            section += (number or 1) * unit
            number = 0
            last_unit = unit
            saw_zero = False
        else:
            raise ValueError('无效中文数字')
    if number > 0 and last_unit >= 100 and not saw_zero:
        number *= last_unit // 10
    return total + section + number


def _parse_money_cents(raw: str) -> int | None:
    if not isinstance(raw, str) or not raw or len(raw) > 20:
        return None
    try:
        if re.fullmatch(r'\d+(?:\.\d{1,2})?', raw):
            amount = Decimal(raw)
        elif re.fullmatch(r'[零〇一二两三四五六七八九十百千万]+(?:点[零〇一二两三四五六七八九]{1,2})?', raw):
            whole, _, fraction = raw.partition('点')
            frac_digits = ''.join(str(chinese_integer(c)) for c in fraction)
            amount = Decimal(chinese_integer(whole)) + Decimal('0.' + frac_digits if frac_digits else '0')
        else:
            return None
        cents = int(amount * 100)
        return cents if 0 <= cents <= 100000000 else None
    except (InvalidOperation, ValueError):
        return None


def relative_budget_delta_cent(question: str) -> int | None:
    """解析“更便宜5元左右 / 再便宜5元 / 少花5块”等相对降价幅度（分）。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None
    m = _RELATIVE_BUDGET_DELTA_RE.search(clean_q)
    if not m:
        return None
    cents = _parse_money_cents(m.group(1))
    return cents if (cents is not None and cents > 0) else None


def budget_range_intent(question: str, *, allow_range: bool = True) -> tuple[int | None, int | None, str]:
    """解析明确预算上限或预算区间（如“60元到80元”、“60-80元”、“60~80块”），返回 (min_cent, max_cent, state)。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None, None, 'UNSPECIFIED'
    # 剥离相对降价短语（如“更便宜 5 元左右”），避免被 APPROX_BUDGET_RE 误判为模糊绝对预算。
    stripped_rel = _RELATIVE_BUDGET_DELTA_RE.sub(' ', clean_q)
    range_matches = list(_BUDGET_RANGE_RE.finditer(stripped_rel))
    if range_matches:
        if not allow_range:
            return None, None, 'AMBIGUOUS'
        if len(range_matches) > 1:
            return None, None, 'AMBIGUOUS'
        m = range_matches[0]
        lo = _parse_money_cents(m.group(1))
        hi = _parse_money_cents(m.group(2))
        if lo is None or hi is None or lo > hi:
            return None, None, 'INVALID'
        return lo, hi, 'VALID'

    patterns = (
        (r'(?:预算|上限)(?:\s*(?:是|为|在|控制在|卡在|只有|仅有|仅|就|定在|' + _BUDGET_CHANGE_VERBS + r'))?\s*(' + NUMBER + r')\s*' + CURRENCY + r'?整?', False),
        (r'(?:预算|上限)[^，。！？,!?]{0,12}' + _BUDGET_CHANGE_VERBS + r'\s*(' + NUMBER + r')\s*' + CURRENCY + r'?整?', False),
        (r'(?:不要超出|不要超过|不超出|不超过|别超出|别超过|别超|不超|不高于|别高于|最多|不到)\s*(' + NUMBER + r')\s*' + CURRENCY + r'整?', False),
        (r'(?:低于|少于)\s*(' + NUMBER + r')\s*' + CURRENCY + r'整?', True),
        (r'(' + NUMBER + r')\s*' + CURRENCY + r'整?\s*(?:以内|以下|之内|内)', False),
    )
    marker = bool(re.search(
        r'预算|不要超出|不要超过|不超出|不超过|别超出|别超过|别超|不超|不高于|别高于|最多|不到|低于|少于|上限|' + CURRENCY + r'\s*(?:以内|以下|之内|左右|上下|内)',
        stripped_rel,
    ))
    if re.search(UNCERTAIN + CURRENCY, stripped_rel) or APPROX_BUDGET_RE.search(stripped_rel):
        return None, None, 'AMBIGUOUS'
    amounts: list[int] = []
    for pattern, strict_upper in patterns:
        for raw in re.findall(pattern, stripped_rel):
            cents = _parse_money_cents(raw)
            if cents is None:
                return None, None, 'INVALID'
            if strict_upper:
                if cents <= 0:
                    return None, None, 'INVALID'
                cents -= 1
            amounts.append(cents)
    if not amounts:
        if _BUDGET_CLEAR_RE.search(clean_q):
            return None, None, 'UNSPECIFIED'
        return None, None, ('AMBIGUOUS' if marker else 'UNSPECIFIED')
    return (None, amounts[0], 'VALID') if len(set(amounts)) == 1 else (None, None, 'AMBIGUOUS')


def budget_intent(question: str) -> tuple[int | None, str]:
    _, max_cent, state = budget_range_intent(question)
    return max_cent, state


def _parse_single_quantity(raw: str) -> tuple[int | None, str]:
    if not isinstance(raw, str) or not raw or len(raw) > 12:
        return None, 'INVALID'
    if raw.isdigit():
        if len(raw) > 9:
            return None, 'INVALID'
        value = int(raw)
    elif re.fullmatch(r'\d+\.\d+', raw):
        return None, 'INVALID'
    else:
        try:
            value = chinese_integer(raw)
        except ValueError:
            return None, 'INVALID'
    return (value, 'VALID') if 1 <= value <= 99 else (None, 'INVALID')


def quantity_intent(question: str) -> tuple[int | None, str]:
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None, 'UNSPECIFIED'
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0]
    cleaned = _DESCRIPTIVE_COUNT_RE.sub(' ', core)
    cleaned = _QTY_OVERRIDE_OLD_RE.sub('', _NESTED_PACK_RE.sub(r'\1', re.sub(r'换一个|换一款|换成另一款|还有一个选择', '', cleaned)))
    if re.search(UNCERTAIN_QTY + QUANTITY_UNIT, cleaned):
        return None, 'AMBIGUOUS'
    matches = QUANTITY_PATTERN.findall(cleaned)
    if not matches:
        return None, 'UNSPECIFIED'
    if len(matches) != 1:
        parsed = [_parse_single_quantity(m) for m in matches]
        if all(state == 'VALID' and val == 1 for val, state in parsed) and (
            EXPLICIT_COMBO_RE.search(cleaned) or re.search(r'和|以及|加上|与|配|加', cleaned)
        ):
            return None, 'UNSPECIFIED'
        return None, 'AMBIGUOUS'
    return _parse_single_quantity(matches[0])


def extract_demand_clause(question: str) -> str:
    clean_q = _sanitize_text(question)
    if not clean_q:
        return ''
    trimmed = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip() or clean_q
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(trimmed) if c.strip()]
    if len(clauses) <= 1:
        return trimmed
    demand_parts = [c for c in clauses if _DEMAND_CUE_RE.search(c)]
    return ' '.join(demand_parts) if demand_parts else clauses[-1]


_CANVAS_ADD_LEAD_RE = re.compile(
    r'^.*?(?:在(?:当前|原有|这个)(?:搭配|方案)?基础上\s*)?'
    r'(?:再加上?|再添上?|再补上?|再配个?|再来|多加|额外加)\s*'
    r'(?:帮我|给我)?\s*'
    r'(?:(?:[一两\d]+\s*)?(?:款|个|份|瓶|包|盒|袋|杯|支|条|样|根|颗|粒|听|罐|箱|提|张|本|把)|一点|些|点)?\s*'
)
_CANVAS_ADD_TRAIL_NOISE_RE = re.compile(
    r'(?:[，,\s]*(?:总价|预算)?(?:别超|不要超过?|不超过?|最多|控制在)\s*' + NUMBER + r'\s*' + CURRENCY + r'?.*'
    r'|[，,\s]*' + NUMBER + r'\s*' + CURRENCY + r'\s*(?:以内|以下|之内|内|左右).*)$'
)
_VAGUE_ADD_CLAUSE_RE = re.compile(r'^(?:东西|商品|其他|别的|点东西|点吃的|点喝的|吃的|喝的)$')


def extract_canvas_add_clause(question: str) -> str:
    """从画布增量加购追问中精准剥离预算/套话，提取当前轮真实新增商品/品类诉求（如“水果”“无糖茶”）。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return ''
    trimmed = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip() or clean_q
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(trimmed) if c.strip()]
    add_clauses = [c for c in clauses if _CANVAS_ADD_RE.search(c)]
    for clause in add_clauses:
        body = _BUDGET_STRIP_IN_COMBO_RE.sub('', clause)
        body = _SAME_STORE_STRIP_RE.sub('', body)
        body = _CANVAS_ADD_TRAIL_NOISE_RE.sub('', body)
        body = _CANVAS_ADD_LEAD_RE.sub('', body).strip(' ，,。；;的吧呢呀啊了吗')
        body = _CANVAS_ADD_TRAIL_NOISE_RE.sub('', body).strip(' ，,。；;的吧呢呀啊了吗')
        if body and not _VAGUE_ADD_CLAUSE_RE.fullmatch(body) and not NEGATIVE_RE.match(body):
            return body
    if add_clauses:
        for clause in clauses:
            if _CANVAS_ADD_RE.search(clause) or _BUDGET_STRIP_IN_COMBO_RE.search(clause):
                continue
            if _SAME_STORE_RE.search(clause) or _BUDGET_CLEAR_RE.search(clause) or NEGATIVE_RE.match(clause):
                continue
            if re.search(r'(?:总价|预算)?(?:别超|不要超过?|不超过?|控制在)\s*' + NUMBER, clause):
                continue
            cleaned = clause.strip(' ，,。；;的吧呢呀啊了吗')
            if cleaned and not _VAGUE_ADD_CLAUSE_RE.fullmatch(cleaned):
                return cleaned
    return ''


_DIRECT_AND_COMBO_RE = re.compile(
    r'(?:帮我|给我)?(?:推荐|挑|选|找|想要|想买|要买|买点?|来[点些份]?|(?<!不)要)\s*'
    r'([\u3400-\u9fffA-Za-z0-9、]{2,40}(?:和|以及|与|加上|(?<![不添追参更增叠再])加(?![热糖冰工厚大长班湿油购载量绒密速入粗重高宽固深倍满]))[\u3400-\u9fffA-Za-z0-9]{2,18})'
)
_VAGUE_COMBO_TOKEN_RE = re.compile(r'^(?:喝的|吃的|用的|穿的|玩的|东西|商品|其他|别的|食品|食物|单品)$')
_BUDGET_STRIP_IN_COMBO_RE = re.compile(
    r'(?:总?预算(?:卡在|控制在|在|为|是)?\s*' + NUMBER + r'\s*' + CURRENCY + r'?\s*(?:到|至|~|～|-|—)\s*' + NUMBER + r'\s*' + CURRENCY + r'?'
    + r'|总?预算(?:卡在|控制在|在|为|是)?\s*' + NUMBER + r'\s*' + CURRENCY + r'?\s*(?:以内|以下|之内|内)?'
    + r'|' + NUMBER + r'\s*' + CURRENCY + r'?\s*(?:到|至|~|～|-|—)\s*' + NUMBER + r'\s*' + CURRENCY
    + r'|' + NUMBER + r'\s*' + CURRENCY + r'\s*(?:以内|以下|之内|内))'
)
_COMBO_LEAD_VERB_RE = re.compile(
    r'^.*?(?:帮我(?:配齐|搭一份|搭一套|搭配买?|配|搭|挑|选|找|推荐|买)|给我(?:配齐|搭一份|搭一套|配|搭|挑|选|推荐|买|来)|'
    r'想(?:同时买|搭配买?|要买|买点?)|要买|想要|需要|搭配买?|配齐|搭一份|搭一套|配一套|同时买|组合买?|推荐|来[点些份]?|买点?)'
)


def _strip_combo_tails(text: str) -> str:
    cur = text.strip(' ，,。；;的')
    for _ in range(3):
        nxt = _COMBO_PURPOSE_TAIL_RE.sub('', cur).strip(' ，,。；;的')
        if nxt == cur:
            break
        cur = nxt
    return cur


def _clean_combo_item(raw: str) -> str:
    p = _strip_combo_tails(raw)
    p = re.sub(r'^[一1]\s*' + QUANTITY_UNIT, '', p).strip(' ，,。；;的')
    if '的' in p:
        left, right = p.rsplit('的', 1)
        if len(right.strip()) >= 2 and _SCENE_PREFIX_RE.search(left):
            p = right.strip()
    p = re.sub(r'^(?:想买|要买|想要|需要|买点?|要点?|(?<!不)要|来点?|选点?|挑点?|推荐|配齐|搭配)\s*', '', p).strip(' ，,。；;的')
    p = _strip_combo_tails(p)
    return p


def _segment_adjacent_categories(prefix: str) -> tuple[str, ...]:
    """切分无连接词紧邻多品类（如“零食水果套餐”→('零食', '水果')）。"""
    clean = _clean_combo_item(prefix)
    if len(clean) < 4 or len(clean) > 12:
        return ()
    cat_keys = sorted(CAMPUS_CATEGORY_SYNONYMS.keys(), key=len, reverse=True)
    matched: list[str] = []
    pos = 0
    while pos < len(clean):
        hit = None
        for key in cat_keys:
            if clean.startswith(key, pos):
                hit = key
                break
        if hit is None:
            return ()
        if hit not in matched:
            matched.append(hit)
        pos += len(hit)
    return tuple(matched[:4]) if len(matched) >= 2 else ()


def extract_combo_clauses(question: str, *, is_comparison: bool = False) -> tuple[str, ...]:
    clean_q = _sanitize_text(question)
    if is_comparison or not clean_q:
        return ()
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0].strip()
    # 识别 “牛奶或酸奶加面包” / “面包加牛奶或酸奶” 形式的 A或B加C 组合需求
    for or_pat in (_OR_COMBO_LEFT_RE, _OR_COMBO_RIGHT_RE):
        om = or_pat.search(core)
        if om:
            p1 = _clean_combo_item(re.sub(r'^.*?(?:帮我|给我|推荐|挑|选|找|想买|要买|买点?|来点?|配|的)', '', om.group(1).strip(' ，,。；;的')))
            p2 = _clean_combo_item(om.group(2))
            if (
                len(p1) >= 2
                and len(p2) >= 2
                and p1 != p2
                and not _VAGUE_COMBO_TOKEN_RE.match(p1)
                and not _VAGUE_COMBO_TOKEN_RE.match(p2)
                and not NEGATIVE_RE.match(p1)
            ):
                return (p1, p2)

    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(core) if c.strip()]
    if EXPLICIT_COMBO_RE.search(clean_q):
        # 优先挑选真正包含列举分隔符（、/和/以及/与/加/配）的子句，避免被尾句“各1件”劫持。
        candidates_order = (
            [c for c in reversed(clauses) if EXPLICIT_COMBO_RE.search(c) and _COMBO_SPLIT_RE.search(c)]
            + [c for c in reversed(clauses) if _COMBO_SPLIT_RE.search(c) and not NEGATIVE_RE.match(c)]
            + [c for c in reversed(clauses) if EXPLICIT_COMBO_RE.search(c)]
        )
        for combo_clause in candidates_order or [core]:
            body = _BUDGET_STRIP_IN_COMBO_RE.sub('', combo_clause)
            body = _COMBO_LEAD_VERB_RE.sub('', body).strip()
            body = _strip_combo_tails(body)
            cleaned_parts: list[str] = []
            for part in _COMBO_SPLIT_RE.split(body):
                p = _clean_combo_item(part)
                if len(p) >= 2 and not _VAGUE_COMBO_TOKEN_RE.match(p) and not NEGATIVE_RE.match(p) and p not in cleaned_parts:
                    cleaned_parts.append(p)
            if len(cleaned_parts) >= 2:
                return tuple(cleaned_parts[:4])
            # 紧邻多品类套餐（如“零食水果套餐”）
            if re.search(r'套餐|搭配|组合', combo_clause):
                prefix = re.split(r'套餐|搭配|组合', body, 1)[0]
                seg = _segment_adjacent_categories(prefix)
                if len(seg) >= 2:
                    return seg

    # 无显式“搭配/套餐/各来一样”时，支持“买/推荐 A、B、C 和 D”或“买宿舍周末吃的零食和水果”
    for clause in reversed(clauses or [core]):
        if NEGATIVE_RE.match(clause):
            continue
        stripped_clause = _BUDGET_STRIP_IN_COMBO_RE.sub('', clause).strip()
        m = _DIRECT_AND_COMBO_RE.search(stripped_clause)
        if not m:
            continue
        raw_list = m.group(1)
        cleaned_parts = []
        for part in _COMBO_SPLIT_RE.split(raw_list):
            p = _clean_combo_item(part)
            if len(p) >= 2 and not _VAGUE_COMBO_TOKEN_RE.match(p) and not NEGATIVE_RE.match(p) and p not in cleaned_parts:
                cleaned_parts.append(p)
        if len(cleaned_parts) >= 2:
            return tuple(cleaned_parts[:4])
    return ()


def extract_requested_item_count(question: str) -> int | None:
    """提取显式款数/种数请求（如“两款面包”“3种零食”），与单品购买件数区分。"""
    clean_q = _sanitize_text(question)
    if not clean_q:
        return None
    core = _SERVICE_TAIL_RE.split(clean_q, 1)[0]
    m = _REQUESTED_ITEM_COUNT_RE.search(core)
    if not m:
        return None
    try:
        val = chinese_integer(m.group(1))
    except ValueError:
        return None
    return val if 2 <= val <= 6 else None


def resolve_prior_swap(
    question: str,
    prior_proposal: dict[str, Any] | None,
    *,
    exclude_sku_ids: Iterable[str] = (),
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """解析多轮定向换款意图，返回 (kept_sku_ids, swapped_sku_ids)。

    支持序数指代（第一个/第二个/最后一个）、引号或标题点名、以及“保留其余”配合 exclude_sku_ids。
    """
    clean_q = _sanitize_text(question)
    if not clean_q or not isinstance(prior_proposal, dict):
        return (), ()
    if TOPIC_SWITCH.search(clean_q) or not _SWAP_INTENT_RE.search(clean_q):
        return (), ()
    raw_items = prior_proposal.get('items')
    if not isinstance(raw_items, list) or not raw_items:
        return (), ()
    items = [
        it for it in raw_items
        if isinstance(it, dict) and isinstance(it.get('skuId'), str) and it['skuId'].strip()
    ]
    if not items:
        return (), ()

    swapped_indices: list[int] = []
    # 1. 序数匹配（如“把第一个换成另一款”）
    for pat, idx in _SWAP_ORDINAL_PATTERNS:
        if pat.search(clean_q):
            resolved_idx = (len(items) - 1) if idx < 0 else idx
            if 0 <= resolved_idx < len(items) and resolved_idx not in swapped_indices:
                swapped_indices.append(resolved_idx)

    # 2. 引号/“把...换成”/标题精确匹配
    if not swapped_indices:
        mentions: list[str] = [m.group(1).strip() for m in _QUOTED_TITLE_RE.finditer(clean_q) if m.group(1).strip()]
        for m in _BA_SWAP_TARGET_RE.finditer(clean_q):
            tok = m.group(1).strip()
            if tok and not any(p.fullmatch(tok) for p, _ in _SWAP_ORDINAL_PATTERNS):
                mentions.append(tok)
        for idx, it in enumerate(items):
            title = str(it.get('title') or '').strip()
            if not title:
                continue
            title_cf = title.casefold()
            title_nfkc = unicodedata.normalize('NFKC', title).casefold()
            matched = False
            for mention in mentions:
                m_cf = mention.casefold()
                m_nfkc = unicodedata.normalize('NFKC', mention).casefold()
                if m_cf in title_cf or title_cf in m_cf or m_nfkc in title_nfkc or title_nfkc in m_nfkc:
                    matched = True
                    break
            if not matched and len(title) >= 2 and (title_cf in clean_q.casefold() or title_nfkc in unicodedata.normalize('NFKC', clean_q).casefold()):
                matched = True
            if matched and idx not in swapped_indices:
                swapped_indices.append(idx)

    # 3. 若带“保留其余”且 exclude_sku_ids 恰好指出了部分上轮 SKU
    if not swapped_indices and _KEEP_OTHERS_RE.search(clean_q):
        exc_set = {s.strip() for s in exclude_sku_ids if isinstance(s, str) and s.strip()}
        prior_ids = [it['skuId'].strip() for it in items]
        matched_idxs = [i for i, sid in enumerate(prior_ids) if sid in exc_set]
        if 0 < len(matched_idxs) < len(items):
            swapped_indices.extend(matched_idxs)

    # 4. 上轮仅 1 件单品时的直接换款
    if not swapped_indices and len(items) == 1:
        swapped_indices.append(0)

    if not swapped_indices:
        return (), ()
    swapped_idx_set = set(swapped_indices)
    swapped_sku_ids = tuple(items[i]['skuId'].strip() for i in swapped_indices)
    kept_sku_ids = tuple(items[i]['skuId'].strip() for i in range(len(items)) if i not in swapped_idx_set)
    return kept_sku_ids, swapped_sku_ids


def is_unresolved_reference(question: str, user_history: list[str], retrieval_query: str = '') -> bool:
    if user_history:
        return False
    clean_q = _sanitize_text(question)
    rq = _sanitize_text(retrieval_query, max_chars=_MAX_RETRIEVAL_QUERY_CHARS)
    if rq and rq != clean_q:
        return False
    clauses = [c.strip() for c in _CLAUSE_SPLIT_RE.split(clean_q) if c.strip()]
    if not clauses or not _UNRESOLVED_HEADLESS_RE.search(clauses[-1]):
        return False
    return not any(not _GREETING_ONLY_RE.fullmatch(c) for c in clauses[:-1])


def _join_bounded_retrieval_query(selected_prev: list[str], question: str) -> str:
    joined = ' '.join(selected_prev + [question])
    if len(joined) <= _MAX_RETRIEVAL_QUERY_CHARS:
        return joined
    if not selected_prev:
        return question[:_MAX_RETRIEVAL_QUERY_CHARS]
    q_tail = question[:_MAX_RETRIEVAL_QUERY_CHARS]
    remaining = _MAX_RETRIEVAL_QUERY_CHARS - len(q_tail) - 1
    if remaining <= 0:
        return q_tail
    anchor = selected_prev[0][:remaining].strip()
    return f'{anchor} {q_tail}'[:_MAX_RETRIEVAL_QUERY_CHARS] if anchor else q_tail


def resolve_ui_canvas_state(
    prior_proposal: dict[str, Any] | None,
    ui_state: dict[str, Any] | None,
    offers: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """结合上一轮提案与实时报价，解析前端画布 uiState 的有效已选 SKU、数量与实时总价（分）。"""
    empty: dict[str, Any] = {
        'selected_sku_ids': (),
        'item_quantities': {},
        'active_tab': None,
        'live_selected_total_cent': None,
        'active_items': [],
        'unchecked_titles': [],
        'has_activity': False,
    }
    if not isinstance(ui_state, dict):
        return empty

    positive_qtys: dict[str, int] = {}
    zero_or_neg_skus: set[str] = set()
    raw_qtys = ui_state.get('itemQuantities')
    if isinstance(raw_qtys, dict):
        for k, v in list(raw_qtys.items())[:20]:
            if not isinstance(k, str):
                continue
            sid = k.strip()
            if not sid or len(sid) > 64:
                continue
            if isinstance(v, int) and not isinstance(v, bool):
                if v >= 1:
                    positive_qtys[sid] = min(99, v)
                else:
                    zero_or_neg_skus.add(sid)

    selected_list: list[str] = []
    seen_selected: set[str] = set()
    raw_selected = ui_state.get('selectedSkuIds')
    if isinstance(raw_selected, list):
        for raw_sid in raw_selected[:20]:
            if not isinstance(raw_sid, str):
                continue
            sid = raw_sid.strip()
            if not sid or len(sid) > 64 or sid in seen_selected or sid in zero_or_neg_skus:
                continue
            seen_selected.add(sid)
            selected_list.append(sid)

    raw_tab = ui_state.get('activeCanvasTab')
    active_tab = _sanitize_text(raw_tab, max_chars=32) if isinstance(raw_tab, str) and raw_tab.strip() else None

    prior_items: list[dict[str, Any]] = []
    prior_by_sku: dict[str, dict[str, Any]] = {}
    if isinstance(prior_proposal, dict) and isinstance(prior_proposal.get('items'), list):
        for it in prior_proposal['items'][:20]:
            if isinstance(it, dict) and isinstance(it.get('skuId'), str) and it['skuId'].strip():
                sid = it['skuId'].strip()
                prior_items.append(it)
                prior_by_sku.setdefault(sid, it)

    offer_by_sku: dict[str, dict[str, Any]] = {}
    for o in offers or ():
        if isinstance(o, dict) and isinstance(o.get('skuId'), str) and o['skuId'].strip():
            offer_by_sku.setdefault(o['skuId'].strip(), o)

    active_items: list[dict[str, Any]] = []
    effective_qtys: dict[str, int] = dict(positive_qtys)
    live_total_cent: int | None = None
    unchecked_titles: list[str] = []

    if selected_list:
        total_cent = 0
        priced_count = 0
        selected_set = set(selected_list)
        for sid in selected_list:
            p_it = prior_by_sku.get(sid)
            o_it = offer_by_sku.get(sid)
            p_qty_raw = p_it.get('quantity', 1) if p_it else 1
            p_qty = p_qty_raw if (isinstance(p_qty_raw, int) and not isinstance(p_qty_raw, bool) and 1 <= p_qty_raw <= 99) else 1
            qty = positive_qtys.get(sid, p_qty)
            effective_qtys[sid] = qty
            unit_price = 0
            if (
                o_it is not None
                and not isinstance(o_it.get('priceCent'), bool)
                and isinstance(o_it.get('priceCent'), int)
                and o_it['priceCent'] > 0
            ):
                unit_price = o_it['priceCent']
            elif (
                p_it is not None
                and not isinstance(p_it.get('priceCent'), bool)
                and isinstance(p_it.get('priceCent'), int)
                and p_it['priceCent'] > 0
            ):
                unit_price = p_it['priceCent']
            if unit_price > 0:
                total_cent += unit_price * qty
                priced_count += 1
            title = str((o_it or p_it or {}).get('title') or '').strip()
            spec_key = str((o_it or p_it or {}).get('specKey') or '').strip()
            active_items.append({
                'skuId': sid,
                'title': title,
                'specKey': spec_key,
                'quantity': qty,
                'priceCent': unit_price,
            })
        if priced_count > 0:
            live_total_cent = total_cent
        for p_it in prior_items:
            psid = p_it['skuId'].strip()
            if psid not in selected_set:
                ptitle = str(p_it.get('title') or '').strip()
                if ptitle:
                    unchecked_titles.append(ptitle)
    elif positive_qtys and prior_items:
        for sid, qty in positive_qtys.items():
            p_it = prior_by_sku.get(sid)
            o_it = offer_by_sku.get(sid)
            unit_price = 0
            if (
                o_it is not None
                and not isinstance(o_it.get('priceCent'), bool)
                and isinstance(o_it.get('priceCent'), int)
                and o_it['priceCent'] > 0
            ):
                unit_price = o_it['priceCent']
            elif (
                p_it is not None
                and not isinstance(p_it.get('priceCent'), bool)
                and isinstance(p_it.get('priceCent'), int)
                and p_it['priceCent'] > 0
            ):
                unit_price = p_it['priceCent']
            title = str((o_it or p_it or {}).get('title') or '').strip()
            spec_key = str((o_it or p_it or {}).get('specKey') or '').strip()
            active_items.append({
                'skuId': sid,
                'title': title,
                'specKey': spec_key,
                'quantity': qty,
                'priceCent': unit_price,
            })

    return {
        'selected_sku_ids': tuple(selected_list),
        'item_quantities': effective_qtys,
        'active_tab': active_tab,
        'live_selected_total_cent': live_total_cent,
        'active_items': active_items,
        'unchecked_titles': unchecked_titles,
        'has_activity': bool(selected_list or positive_qtys),
    }


@dataclass(frozen=True)
class ConversationSlotState:
    budget_cent: int | None
    budget_state: str
    quantity: int | None
    quantity_state: str
    spec_preferences: tuple[str, ...]
    spec_exclusions: tuple[str, ...]
    is_followup: bool
    is_comparison: bool
    is_topic_switch: bool
    is_combo: bool
    is_price_sort_asc: bool
    is_single_item_intent: bool
    unresolved_reference: bool
    clean_retrieval_query: str
    demand_clause: str
    combo_clauses: tuple[str, ...]
    same_store_only: bool = False
    budget_min_cent: int | None = None
    taste_preferences: tuple[str, ...] = ()
    or_branches: tuple[str, ...] = ()
    requested_item_count: int | None = None
    kept_sku_ids: tuple[str, ...] = ()
    swapped_sku_ids: tuple[str, ...] = ()
    relative_budget_delta_cent: int | None = None
    prior_total_cent: int | None = None
    live_selected_total_cent: int | None = None
    active_selected_sku_ids: tuple[str, ...] = ()
    active_item_quantities: dict[str, int] = field(default_factory=dict, compare=False)
    is_canvas_add: bool = False
    canvas_add_clause: str = ''


def track_slots(
    question: str,
    history: list[dict],
    *,
    retrieval_query: str = '',
    specs: SpecConstraints | None = None,
    prior_proposal: dict[str, Any] | None = None,
    exclude_sku_ids: Iterable[str] = (),
    ui_state: dict[str, Any] | None = None,
    allow_budget_range: bool = True,
) -> ConversationSlotState:
    """从对话历史、上一轮提案快照、画布实时选择与当前问题确定性构建结构化槽位状态。"""
    clean_q = _sanitize_text(question)
    clean_rq = _sanitize_text(retrieval_query, max_chars=_MAX_RETRIEVAL_QUERY_CHARS)
    user_history = _extract_user_history(history)
    explicit_switch = bool(TOPIC_SWITCH.search(clean_q))
    has_followup_cue = bool(FOLLOWUP.search(clean_q))
    is_followup = bool(has_followup_cue and not explicit_switch)
    is_topic_switch = bool(user_history) and (explicit_switch or not has_followup_cue)

    canvas = resolve_ui_canvas_state(prior_proposal, ui_state)
    active_selected = canvas['selected_sku_ids']
    kept_sku_ids, swapped_sku_ids = resolve_prior_swap(clean_q, prior_proposal, exclude_sku_ids=exclude_sku_ids)
    if active_selected and swapped_sku_ids:
        active_set = set(active_selected)
        kept_sku_ids = tuple(sid for sid in kept_sku_ids if sid in active_set)
    if swapped_sku_ids and not explicit_switch:
        is_followup = True
        is_topic_switch = False
    is_canvas_add = bool(active_selected) and bool(_CANVAS_ADD_RE.search(clean_q)) and not explicit_switch and not swapped_sku_ids
    if is_canvas_add:
        is_followup = True
        is_topic_switch = False

    b_min, b_max, b_state = budget_range_intent(clean_q, allow_range=allow_budget_range)
    budget: tuple[int | None, str] = (b_max, b_state)
    budget_min = b_min
    rel_delta = relative_budget_delta_cent(clean_q)
    quantity = quantity_intent(clean_q)
    budget_cleared = bool(_BUDGET_CLEAR_RE.search(clean_q)) and budget[1] == 'UNSPECIFIED'
    quantity_cleared = bool(_QUANTITY_CLEAR_RE.search(clean_q)) and quantity[1] == 'UNSPECIFIED'
    same_store_cleared = bool(_SAME_STORE_CLEAR_RE.search(clean_q))
    same_store_only = bool(_SAME_STORE_RE.search(clean_q)) and not same_store_cleared
    keep_budget_ref = (
        budget[1] == 'AMBIGUOUS'
        and bool(BUDGET_KEEP.search(clean_q))
        and not re.search(UNCERTAIN + CURRENCY, clean_q)
        and not APPROX_BUDGET_RE.search(_RELATIVE_BUDGET_DELTA_RE.sub(' ', clean_q))
        and not re.search(NUMBER + r'\s*' + CURRENCY, _RELATIVE_BUDGET_DELTA_RE.sub(' ', clean_q))
    )
    if is_followup and user_history:
        for previous in reversed(user_history):
            prev_is_switch = bool(TOPIC_SWITCH.search(previous))
            if not budget_cleared:
                if budget[1] == 'UNSPECIFIED':
                    p_min, p_max, p_state = budget_range_intent(previous)
                    if p_state == 'UNSPECIFIED' and _BUDGET_CLEAR_RE.search(previous):
                        budget_cleared = True
                    elif p_state == 'VALID':
                        budget = (p_max, p_state)
                        budget_min = p_min
                    else:
                        budget = (p_max, p_state)
                elif keep_budget_ref and budget[1] == 'AMBIGUOUS':
                    p_min, p_max, p_state = budget_range_intent(previous)
                    if p_state == 'VALID':
                        budget = (p_max, p_state)
                        budget_min = p_min
                    elif p_state == 'UNSPECIFIED' and _BUDGET_CLEAR_RE.search(previous):
                        budget = (None, 'UNSPECIFIED')
                        budget_cleared = True
            if not quantity_cleared and quantity[1] == 'UNSPECIFIED' and not is_canvas_add:
                prev_qty = quantity_intent(previous)
                if prev_qty[1] == 'UNSPECIFIED' and _QUANTITY_CLEAR_RE.search(previous):
                    quantity_cleared = True
                else:
                    quantity = prev_qty
            if not same_store_cleared and not same_store_only:
                if _SAME_STORE_CLEAR_RE.search(previous):
                    same_store_cleared = True
                elif _SAME_STORE_RE.search(previous):
                    same_store_only = True
            if prev_is_switch or not FOLLOWUP.search(previous):
                break

    prior_total = None
    if isinstance(prior_proposal, dict):
        raw_total = prior_proposal.get('totalPriceCent')
        if not isinstance(raw_total, bool) and isinstance(raw_total, int) and raw_total > 0:
            prior_total = raw_total
        elif isinstance(prior_proposal.get('items'), list):
            calc = sum(
                int(it.get('priceCent', 0)) * int(it.get('quantity', 1) or 1)
                for it in prior_proposal['items']
                if isinstance(it, dict)
                and not isinstance(it.get('priceCent'), bool)
                and isinstance(it.get('priceCent'), int)
                and it['priceCent'] > 0
            )
            if calc > 0:
                prior_total = calc

    live_selected_total = canvas['live_selected_total_cent']
    effective_prior_total = (
        live_selected_total
        if (live_selected_total is not None and live_selected_total > 0)
        else prior_total
    )

    # 若“不超当前预算”未在历史找到显式预算，优先继承画布实时已选总价或上一轮提案总价；
    # 若存在真实多轮历史则降级为不设硬上限，若首轮无历史且无上一轮提案仍保留 AMBIGUOUS 要求明确预算。
    if keep_budget_ref and budget[1] == 'AMBIGUOUS':
        if effective_prior_total is not None:
            budget = (effective_prior_total, 'VALID')
        elif user_history:
            budget = (None, 'UNSPECIFIED')

    # 相对降价追问（如“更便宜 5 元左右”）：优先基于画布实时已选总价/上一轮提案总价扣减，其次基于继承预算；
    # 若扣减后 <= 0（触及负值/底价），不静默截断为伪预算，交由引擎直接走触底快速说明通道。
    rel_price_hint = False
    if rel_delta is not None and not budget_cleared:
        base_cent = effective_prior_total if (effective_prior_total is not None and effective_prior_total > 0) else (
            budget[0] if budget[1] == 'VALID' and budget[0] is not None else None
        )
        if base_cent is not None and base_cent > 0:
            raw_target = base_cent - rel_delta
            if raw_target > 0:
                budget = (raw_target, 'VALID')
            else:
                budget = (None, 'UNSPECIFIED')
            budget_min = None
        rel_price_hint = True

    if clean_rq:
        clean_query = clean_rq
    elif is_canvas_add:
        clean_query = clean_q[:_MAX_RETRIEVAL_QUERY_CHARS]
    elif is_followup and user_history:
        chain: list[str] = []
        for prev in reversed(user_history[-6:]):
            chain.append(prev)
            if TOPIC_SWITCH.search(prev) or not FOLLOWUP.search(prev):
                break
        chain.reverse()
        selected_prev = [t for idx, t in enumerate(chain) if idx == 0 or not _META_ONLY_TURN_RE.fullmatch(t.strip())]
        clean_query = _join_bounded_retrieval_query(selected_prev, clean_q)
    elif is_followup and isinstance(prior_proposal, dict) and isinstance(prior_proposal.get('items'), list):
        prior_titles = [
            str(it.get('title', '')).strip()
            for it in prior_proposal['items'][:4]
            if isinstance(it, dict) and isinstance(it.get('title'), str) and it.get('title', '').strip()
        ]
        clean_query = _join_bounded_retrieval_query(prior_titles, clean_q) if prior_titles else clean_q[:_MAX_RETRIEVAL_QUERY_CHARS]
    else:
        clean_query = clean_q[:_MAX_RETRIEVAL_QUERY_CHARS]

    if same_store_only:
        stripped_query = _SAME_STORE_STRIP_RE.sub(' ', clean_query)
        stripped_query = _INLINE_WS_RE.sub(' ', stripped_query).strip(' ，,。；;')
        if stripped_query:
            clean_query = stripped_query

    is_comparison = bool(COMPARISON_RE.search(clean_q))
    is_price_sort_asc = bool(PRICE_SORT_ASC_RE.search(clean_q)) or rel_price_hint
    combo_clauses = extract_combo_clauses(clean_q, is_comparison=is_comparison)
    if not combo_clauses and is_followup and user_history and not is_comparison and not swapped_sku_ids and not is_canvas_add:
        for prev in reversed(user_history[-4:]):
            inherited_combo = extract_combo_clauses(prev, is_comparison=False)
            if inherited_combo:
                combo_clauses = inherited_combo
                break
            if TOPIC_SWITCH.search(prev):
                break
    is_combo = bool(combo_clauses) and quantity[0] in (None, 1) and not swapped_sku_ids

    effective_qty, effective_qty_state = quantity
    if is_combo and effective_qty == 1:
        effective_qty, effective_qty_state = None, 'UNSPECIFIED'

    req_item_count = None if (is_combo or is_comparison or swapped_sku_ids) else extract_requested_item_count(clean_q)
    is_single_item_intent = (
        not is_combo
        and not kept_sku_ids
        and not is_canvas_add
        and req_item_count is None
        and not MULTI_OPT_RE.search(clean_q)
        and not rel_price_hint
        and (effective_qty is not None or bool(PRICE_SORT_ASC_RE.search(clean_q)) or bool(SINGULAR_BUY_RE.search(clean_q)))
    )
    unresolved = is_unresolved_reference(clean_q, user_history, retrieval_query=clean_rq)
    if unresolved and ((isinstance(prior_proposal, dict) and prior_proposal.get('items')) or active_selected):
        unresolved = False
    canvas_add_clause = extract_canvas_add_clause(clean_q) if is_canvas_add else ''
    demand = (
        canvas_add_clause or extract_demand_clause(clean_q)
        if is_canvas_add
        else extract_demand_clause(clean_query if (is_followup and not clean_rq) else clean_q)
    )
    taste_prefs = extract_taste_preferences(clean_q)
    or_branches = () if is_combo else extract_or_branches(clean_q)
    return ConversationSlotState(
        budget_cent=budget[0],
        budget_state=budget[1],
        quantity=effective_qty,
        quantity_state=effective_qty_state,
        spec_preferences=tuple(sorted(specs.required)) if specs is not None else (),
        spec_exclusions=tuple(sorted(specs.forbidden)) if specs is not None else (),
        is_followup=is_followup,
        is_comparison=is_comparison,
        is_topic_switch=is_topic_switch,
        is_combo=is_combo,
        is_price_sort_asc=is_price_sort_asc,
        is_single_item_intent=is_single_item_intent,
        unresolved_reference=unresolved,
        clean_retrieval_query=clean_query,
        demand_clause=demand,
        combo_clauses=combo_clauses,
        same_store_only=same_store_only,
        budget_min_cent=budget_min,
        taste_preferences=taste_prefs,
        or_branches=or_branches,
        requested_item_count=req_item_count,
        kept_sku_ids=kept_sku_ids,
        swapped_sku_ids=swapped_sku_ids,
        relative_budget_delta_cent=rel_delta,
        prior_total_cent=effective_prior_total,
        live_selected_total_cent=live_selected_total,
        active_selected_sku_ids=active_selected,
        active_item_quantities=canvas['item_quantities'],
        is_canvas_add=is_canvas_add,
        canvas_add_clause=canvas_add_clause,
    )


def parse_purchase_constraints(
    question: str,
    history: list[dict],
    offers: list[dict],
    *,
    retrieval_query: str = '',
    knowledge_only: bool = False,
    prior_proposal: dict[str, Any] | None = None,
    exclude_sku_ids: Iterable[str] = (),
    ui_state: dict[str, Any] | None = None,
) -> tuple[PurchaseConstraintModel, SpecConstraints, list[set[str]]]:
    """Stage 1 统一意图解析入口：产出强类型 PurchaseConstraintModel 与规格/饮食核验器。"""
    slot = track_slots(
        question,
        history,
        retrieval_query=retrieval_query,
        prior_proposal=prior_proposal,
        exclude_sku_ids=exclude_sku_ids,
        ui_state=ui_state,
    )
    if knowledge_only:
        model = PurchaseConstraintModel(
            purchase_mode='EXPLORE',
            budget_cent=None,
            budget_state='NONE',
            quantity=None,
            quantity_state='NONE',
            is_followup=slot.is_followup,
            is_topic_switch=slot.is_topic_switch,
            clean_retrieval_query=slot.clean_retrieval_query,
            demand_clause=slot.demand_clause,
        )
        return model, SpecConstraints(), []

    live_canvas = resolve_ui_canvas_state(prior_proposal, ui_state, offers=offers)
    live_total_cent = live_canvas['live_selected_total_cent'] if live_canvas['live_selected_total_cent'] is not None else slot.live_selected_total_cent

    precomputed_vals = [offer_values(o) for o in offers]
    bundle_clauses = slot.combo_clauses if (slot.is_combo and len(slot.combo_clauses) >= 2) else ()
    specs = spec_constraints(
        question,
        history,
        offers,
        FOLLOWUP,
        _precomputed_values=precomputed_vals,
        dietary_mode=True,
        bundle_clauses=bundle_clauses,
        inherit_required=not slot.is_canvas_add,
    )
    if slot.is_combo and len(slot.combo_clauses) >= 2:
        mode = 'BUNDLE'
    elif slot.is_single_item_intent and not slot.kept_sku_ids and not slot.is_canvas_add:
        mode = 'SINGLE'
    else:
        mode = 'EXPLORE'
    effective_item_count = slot.requested_item_count
    if slot.kept_sku_ids and slot.swapped_sku_ids:
        effective_item_count = max(effective_item_count or 0, len(slot.kept_sku_ids) + len(slot.swapped_sku_ids))
    model = PurchaseConstraintModel(
        purchase_mode=mode,
        budget_cent=slot.budget_cent,
        budget_state=slot.budget_state,
        quantity=slot.quantity,
        quantity_state=slot.quantity_state,
        required_groups=slot.combo_clauses if mode == 'BUNDLE' else (),
        required_specs=specs.required,
        forbidden_specs=specs.forbidden,
        corpus_free_of=specs.corpus_free_of,
        spec_ambiguous=specs.ambiguous,
        spec_axes=specs.axes,
        price_sort_asc=slot.is_price_sort_asc,
        is_comparison=slot.is_comparison,
        is_followup=slot.is_followup,
        is_topic_switch=slot.is_topic_switch,
        unresolved_reference=slot.unresolved_reference,
        clean_retrieval_query=slot.clean_retrieval_query,
        demand_clause=slot.demand_clause,
        same_store_only=slot.same_store_only,
        budget_min_cent=slot.budget_min_cent,
        dietary_exclusions=specs.dietary_exclusions,
        taste_preferences=slot.taste_preferences,
        or_branches=slot.or_branches,
        requested_item_count=effective_item_count,
        kept_sku_ids=slot.kept_sku_ids,
        swapped_sku_ids=slot.swapped_sku_ids,
        relative_budget_delta_cent=slot.relative_budget_delta_cent,
        prior_total_cent=live_total_cent if (live_total_cent is not None and live_total_cent > 0) else slot.prior_total_cent,
        live_selected_total_cent=live_total_cent,
        active_selected_sku_ids=live_canvas['selected_sku_ids'] or slot.active_selected_sku_ids,
        active_item_quantities=live_canvas['item_quantities'] or slot.active_item_quantities,
        is_canvas_add=slot.is_canvas_add,
        canvas_add_clause=slot.canvas_add_clause,
    )
    return model, specs, precomputed_vals
