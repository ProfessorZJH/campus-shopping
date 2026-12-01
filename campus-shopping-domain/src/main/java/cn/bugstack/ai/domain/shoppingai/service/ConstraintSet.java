package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import java.math.BigDecimal;
import java.util.*;
import java.util.regex.Pattern;

/** 用户原文的可执行约束；远程模型不能补写、放宽预算或购买数量。 */
public record ConstraintSet(SkuConstraintPolicy.Constraints specs, Long budgetCent, Integer requestedQuantity, boolean clarification) {
    private static final String DIGITS = "零〇一二两三四五六七八九十百千万";
    private static final String SIMPLE = "一二两三四五六七八九";
    private static final String NUMBER = "[\\d" + DIGITS + "点.]+";
    private static final String CURRENCY = "(?:元|块钱|块)";
    static final String UNIT =
        "(?:[大小](?=[包袋盒瓶杯]))?[个件份瓶盒包本支杯袋斤条双把台张根套箱桶罐卷只副对](?!装|(?:整?[盒箱袋瓶筒]|家庭|组合|独立|便携|分享|补充|旅行|科目)装|筒(?:装|[、，。！？,!?的]|$))";
    static final Pattern FOLLOWUP = Pattern.compile(
        "这个|那个|它|换一个|换一款|便宜点|便宜一些|更便宜|贵一点|还有别的|类似的|这些|这几家|那几家|这家|那家|^[那这][^，。！？,!?]{1,12}的呢"
    );
    private static final Pattern BUDGET_KEEP = Pattern.compile("预算不变|原预算|按预算|看看预算|看预算|预算内");
    private static final Pattern QUANTITY = Pattern.compile("(?<![\\d." + DIGITS + "])(\\d+(?:\\.\\d+)?|[" + DIGITS + "]+)\\s*" + UNIT);
    // 复合口语数词：二三 十、十二 三、一百二三 等区间；完整数词（如一百零二、二十三点五）不得误判。
    private static final String RANGE = "[" + DIGITS + "\\d]+\\s*[到至~-]\\s*[" + DIGITS + "\\d]+";
    private static final String COMPOUND = "[" + SIMPLE + "][" + SIMPLE + "][十百千万]|[百千万][" + SIMPLE + "][" + SIMPLE + "]";
    private static final String NARROW =
        "(?<![" +
        DIGITS +
        "\\d])十[" +
        SIMPLE +
        "][" +
        SIMPLE +
        "]|(?<![" +
        DIGITS +
        "\\d])[零〇一两三四五六七八九]\\s*[零〇一两三四五六七八九]+(?![" +
        DIGITS +
        "\\d])";
    private static final String UNCERTAIN = "(?:[" + DIGITS + "\\d]*[几多来余]|" + RANGE + "|" + COMPOUND + "|" + NARROW + ")\\s*";

    private record Intent(Long value, boolean specified, boolean invalid) {}

    public static ConstraintSet resolve(String question, List<String> history, List<ProposalItemVO> quotes) {
        Intent budget = budget(question),
            quantity = quantity(question);
        boolean keepBudgetRef =
            budget.invalid() &&
            BUDGET_KEEP.matcher(question).find() &&
            !Pattern.compile(UNCERTAIN + CURRENCY)
                .matcher(question)
                .find() &&
            !Pattern.compile(NUMBER + "\\s*" + CURRENCY)
                .matcher(question)
                .find();
        if (FOLLOWUP.matcher(question).find()) {
            for (int i = history.size() - 1; i >= 0; i--) {
                String previous = history.get(i);
                if (!budget.specified()) budget = budget(previous);
                else if (keepBudgetRef && budget.invalid()) {
                    Intent inherited = budget(previous);
                    if (inherited.specified() && !inherited.invalid()) budget = inherited;
                }
                if (!quantity.specified()) quantity = quantity(previous);
                if (!FOLLOWUP.matcher(previous).find()) break;
            }
        }
        var specs = SkuConstraintPolicy.resolve(
            question,
            history,
            quotes.stream().map(ProposalItemVO::specKey).toList(),
            quotes.stream().map(ProposalItemVO::title).toList()
        );
        return new ConstraintSet(
            specs,
            budget.value(),
            quantity.value() == null ? null : quantity.value().intValue(),
            budget.invalid() || quantity.invalid() || specs.ambiguous()
        );
    }

    private static Intent budget(String text) {
        boolean marker = Pattern.compile(
            "预算|不要超过|不超过|最多|不到|低于|少于|上限|" +
                CURRENCY +
                "\\s*(?:以内|以下|之内|左右|内)|(?:\\d+|[" +
                DIGITS +
                "]+)\\s*[到至~-]\\s*(?:\\d+|[" +
                DIGITS +
                "]+)\\s*" +
                CURRENCY
        )
            .matcher(text)
            .find();
        if (
            marker &&
            Pattern.compile(UNCERTAIN + CURRENCY)
                .matcher(text)
                .find()
        ) return new Intent(null, true, true);
        Set<Long> amounts = new HashSet<>();
        for (String expression : new String[] {
            "(?:预算|上限)(?:\\s*(?:是|为|在|控制在|大概|大约))?\\s*(" + NUMBER + ")\\s*" + CURRENCY + "?",
            "(?:不要超过|不超过|最多|不到)\\s*(" + NUMBER + ")\\s*" + CURRENCY,
            "(" + NUMBER + ")\\s*" + CURRENCY + "\\s*(?:以内|以下|之内|左右|内)",
        }) {
            var matches = Pattern.compile(expression).matcher(text);
            while (matches.find()) {
                try {
                    long cents = amount(matches.group(1)).movePointRight(2).longValueExact();
                    if (cents < 0 || cents > 100000000) return new Intent(null, true, true);
                    amounts.add(cents);
                } catch (ArithmeticException | IllegalArgumentException error) {
                    return new Intent(null, true, true);
                }
            }
        }
        var strictMatches = Pattern.compile("(?:低于|少于)\\s*(" + NUMBER + ")\\s*" + CURRENCY).matcher(text);
        while (strictMatches.find()) {
            try {
                long cents = amount(strictMatches.group(1)).movePointRight(2).longValueExact();
                if (cents <= 0 || cents > 100000000) return new Intent(null, true, true);
                amounts.add(cents - 1);
            } catch (ArithmeticException | IllegalArgumentException error) {
                return new Intent(null, true, true);
            }
        }
        return amounts.size() == 1 ? new Intent(amounts.iterator().next(), true, false) : new Intent(null, marker, marker);
    }

    private static BigDecimal amount(String raw) {
        if (raw.matches("\\d+(?:\\.\\d{1,2})?")) return new BigDecimal(raw);
        if (!raw.matches("[" + DIGITS + "]+(?:点[零〇一二两三四五六七八九]{1,2})?")) throw new IllegalArgumentException();
        String[] parts = raw.split("点", -1);
        String fraction = "";
        if (parts.length == 2) for (char c : parts[1].toCharArray()) fraction += integer(Character.toString(c));
        return new BigDecimal(integer(parts[0]) + (fraction.isEmpty() ? "" : "." + fraction));
    }

    private static long integer(String raw) {
        long total = 0,
            section = 0,
            number = 0,
            lastUnit = 0;
        boolean sawZero = false;
        String digits = "零一二三四五六七八九";
        for (char c : raw.replace('〇', '零').replace('两', '二').toCharArray()) {
            int digit = digits.indexOf(c);
            if (digit >= 0) {
                if (digit == 0) {
                    sawZero = true;
                    number = 0;
                } else number = digit;
            } else if (c == '万') {
                total = Math.addExact(total, Math.multiplyExact(Math.addExact(section, number), 10000));
                section = number = 0;
                lastUnit = 10000;
                sawZero = false;
            } else {
                long unit = switch (c) {
                    case '十' -> 10;
                    case '百' -> 100;
                    case '千' -> 1000;
                    default -> throw new IllegalArgumentException();
                };
                section = Math.addExact(section, Math.multiplyExact(number == 0 ? 1 : number, unit));
                number = 0;
                lastUnit = unit;
                sawZero = false;
            }
        }
        if (number > 0 && lastUnit >= 100 && !sawZero) {
            number = Math.multiplyExact(number, lastUnit / 10);
        }
        return Math.addExact(total, Math.addExact(section, number));
    }

    private static Intent quantity(String text) {
        text = text.replaceAll("换一个|换一款|还有一个选择", "");
        if (
            Pattern.compile(UNCERTAIN + UNIT)
                .matcher(text)
                .find()
        ) return new Intent(null, true, true);
        var matches = QUANTITY.matcher(text);
        Long value = null;
        while (matches.find()) {
            if (value != null) return new Intent(null, true, true);
            try {
                String raw = matches.group(1);
                value = raw.matches("\\d+") ? Long.parseLong(raw) : integer(raw);
            } catch (ArithmeticException | IllegalArgumentException error) {
                return new Intent(null, true, true);
            }
            if (value < 1 || value > 99) return new Intent(null, true, true);
        }
        return new Intent(value, value != null, false);
    }
}
