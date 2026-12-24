package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import java.util.List;
import java.util.regex.Pattern;

/** 自然语言回复交易安全护栏与授权知识摘要格式化（Agent v5 已移除全部前置正则意图拦截）。 */
public final class ShoppingAnswerPolicy {

    private static final Pattern FAKE_EXECUTION = Pattern.compile(
        "(?<!未)(?<!不)(?<!没)(?<!尚未)(?<!不会自动)(?:已下单|已付款|已支付|已扣款|已退款|完成下单|完成支付|已自动加购|已帮你下单)"
    );

    private ShoppingAnswerPolicy() {}

    public static boolean isSafeNaturalAnswer(String text) {
        if (text == null || text.isBlank()) return false;
        return !FAKE_EXECUTION.matcher(text).find();
    }

    public static String evidenceBrief(List<AiCitationVO> citations) {
        if (citations.isEmpty()) return "";
        return (
            "根据当前允许访问的知识资料：\n" +
            citations
                .stream()
                .limit(2)
                .map(c -> "《" + c.title() + "》：" + c.snippet())
                .collect(java.util.stream.Collectors.joining("\n"))
        );
    }

    public static String evidenceAnswer(List<AiCitationVO> citations) {
        if (citations.isEmpty()) return "没有找到可核实且有权限访问的资料，请补充问题。未执行任何购物操作，订单状态请查看订单页。";
        return (
            "根据当前允许访问的知识资料：" +
            citations
                .stream()
                .limit(3)
                .map(c -> "《" + c.title() + "》：" + c.snippet())
                .collect(java.util.stream.Collectors.joining("；")) +
            "。以上为资料说明，未执行购物操作；订单状态以订单页为准。"
        );
    }
}
