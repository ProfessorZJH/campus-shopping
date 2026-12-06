package cn.bugstack.ai.domain.trading.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.adapter.repository.IOrderEventRepository;
import cn.bugstack.ai.domain.trading.model.valobj.OrderEventVO;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** 事件随成功状态转换在同库事务内写入；重复调用由唯一键忽略，不制造重复成功记录。 */
@Service
public class OrderEventServiceImpl implements IOrderEventService {

    private final IOrderEventRepository repository;
    private final Clock clock;

    public OrderEventServiceImpl(IOrderEventRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock;
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void record(String orderId, String afterSaleId, String type, String actorId, String actorRole, String reason) {
        String order = cleanRequired(orderId, "订单编号", 64);
        String eventType = cleanRequired(type, "事件类型", 32);
        require(eventType.matches("[A-Z_]{3,32}"), ResponseCode.ILLEGAL_PARAMETER);
        String sale = cleanOptional(afterSaleId, 64);
        String actor = cleanOptional(actorId, 64);
        String role = cleanOptional(actorRole, 24);
        String detail = cleanOptional(reason, 500);
        long round = 0L;
        String dedupe = (sale.isBlank() ? "" : sale + ":") + eventType;
        // 平台驳回后买家可再次介入；同一售后类型的多轮决定用轮次区分，避免 INSERT IGNORE 吞掉后续真实记录。
        if (!sale.isBlank() && (eventType.equals("REFUND_DISPUTED") || eventType.equals("PLATFORM_REJECTED"))) {
            round =
                repository
                    .events(order)
                    .stream()
                    .filter(e -> sale.equals(e.afterSaleId()) && eventType.equals(e.type()))
                    .count() + 1;
            dedupe += ":" + round;
        }
        // 超长键或含分隔符的异常编号统一走域分离且定长前缀编码的 SHA-256 摘要（总长 66 <= 80），杜绝截断与碰撞。
        if (dedupe.length() > 80 || sale.indexOf(':') >= 0) {
            dedupe = "h:" + Fingerprints.of(sale, eventType, round);
        }
        repository.append(
            new OrderEventVO(UUID.randomUUID().toString(), order, sale.isBlank() ? null : sale, eventType, clock.instant(), actor, role, detail),
            dedupe
        );
    }

    @Override
    public List<OrderEventVO> events(String orderId) {
        return repository.events(cleanRequired(orderId, "订单编号", 64));
    }

    @Override
    public Map<String, List<OrderEventVO>> eventsByOrders(List<String> orderIds) {
        require(orderIds != null && orderIds.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        List<String> ids = orderIds
            .stream()
            .map(id -> cleanRequired(id, "订单编号", 64))
            .distinct()
            .toList();
        return ids.isEmpty() ? Map.of() : repository.eventsByOrders(ids).stream().collect(Collectors.groupingBy(OrderEventVO::orderId));
    }

    private static String cleanRequired(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static String cleanOptional(String value, int max) {
        if (value == null) return "";
        require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return optional(value, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
