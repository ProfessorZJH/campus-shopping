package cn.bugstack.ai.cases.merchant.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipStatusEnumVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(readOnly = true)
public class WorkspaceQueryCaseImpl implements IWorkspaceQueryCase {

    private final IAccessService access;
    private final IMerchantService merchants;

    public WorkspaceQueryCaseImpl(IAccessService access, IMerchantService merchants) {
        this.access = access;
        this.merchants = merchants;
    }

    @Override
    public WorkspaceSnapshot workspace(String actor) {
        String normalizedActor = requireActor(actor);
        List<MembershipVO> rawMemberships = access.memberships(normalizedActor);
        List<MembershipVO> activeMemberships = normalizeActiveMemberships(normalizedActor, rawMemberships);
        if (activeMemberships.isEmpty()) {
            return new WorkspaceSnapshot(access.isAdmin(normalizedActor), List.of(), Map.of(), List.of());
        }
        List<String> merchantIds = activeMemberships.stream().map(MembershipVO::merchantId).toList();
        // 商户领域查询单批限制 100 条，用户同时加入更多商户时依然完整返回。
        List<MerchantVO> loaded = new ArrayList<>();
        for (int start = 0; start < merchantIds.size(); start += 100) {
            List<MerchantVO> batch = merchants.findAll(merchantIds.subList(start, Math.min(start + 100, merchantIds.size())));
            if (batch != null) {
                loaded.addAll(batch);
            }
        }
        Map<String, MerchantVO> merchantById = new HashMap<>();
        for (MerchantVO merchant : loaded) {
            if (merchant == null || merchant.id() == null || merchant.id().isBlank() || hasControlChar(merchant.id())) {
                continue;
            }
            merchantById.putIfAbsent(merchant.id().strip(), merchant);
        }
        List<MerchantVO> orderedMerchants = merchantIds
            .stream()
            .map(id -> {
                MerchantVO merchant = merchantById.get(id);
                if (merchant == null) throw new IllegalStateException("工作台商户信息丢失");
                return merchant;
            })
            .toList();
        Map<String, Set<String>> permissions = sanitizePermissions(access.workspacePermissions(normalizedActor, activeMemberships), activeMemberships);
        return new WorkspaceSnapshot(access.isAdmin(normalizedActor), activeMemberships, permissions, orderedMerchants);
    }

    private static String requireActor(String actor) {
        require(actor != null && !actor.isBlank() && !hasControlChar(actor), ResponseCode.AUTH_UNAUTHENTICATED);
        String normalized = actor.strip();
        require(normalized.length() <= 64, ResponseCode.AUTH_UNAUTHENTICATED);
        return normalized;
    }

    private static List<MembershipVO> normalizeActiveMemberships(String actor, List<MembershipVO> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        Map<String, MembershipVO> byMerchant = new LinkedHashMap<>();
        for (MembershipVO item : raw) {
            if (
                item == null ||
                !actor.equals(item.userId()) ||
                item.state() != MembershipStatusEnumVO.ACTIVE ||
                item.merchantId() == null ||
                item.merchantId().isBlank() ||
                hasControlChar(item.merchantId()) ||
                item.role() == null ||
                item.role().isBlank() ||
                hasControlChar(item.role())
            ) {
                continue;
            }
            String merchantId = item.merchantId().strip();
            String role = item.role().strip();
            MembershipVO normalized =
                merchantId.equals(item.merchantId()) && role.equals(item.role()) ? item : new MembershipVO(merchantId, item.userId(), role, item.status());
            byMerchant.putIfAbsent(merchantId, normalized);
        }
        return List.copyOf(byMerchant.values());
    }

    private static Map<String, Set<String>> sanitizePermissions(Map<String, Set<String>> raw, List<MembershipVO> activeMemberships) {
        if (raw == null || raw.isEmpty() || activeMemberships.isEmpty()) return Map.of();
        Map<String, String> roleByMerchant = new HashMap<>();
        for (MembershipVO membership : activeMemberships) {
            roleByMerchant.put(membership.merchantId(), membership.role());
        }
        Map<String, Set<String>> merged = new LinkedHashMap<>();
        for (Map.Entry<String, Set<String>> entry : raw.entrySet()) {
            String rawKey = entry.getKey();
            if (rawKey == null || rawKey.isBlank() || hasControlChar(rawKey)) continue;
            String merchantId = rawKey.strip();
            String role = roleByMerchant.get(merchantId);
            if (role == null) continue;
            boolean owner = "OWNER".equals(role);
            Set<String> bucket = merged.computeIfAbsent(merchantId, ignored -> new HashSet<>());
            Set<String> rawPerms = entry.getValue();
            if (rawPerms == null || rawPerms.isEmpty()) continue;
            for (String perm : rawPerms) {
                if (perm == null || perm.isBlank() || hasControlChar(perm)) continue;
                String code = perm.strip();
                if (owner ? MerchantPermissions.LABELS.containsKey(code) : MerchantPermissions.isGrantable(code)) {
                    bucket.add(code);
                }
            }
        }
        Map<String, Set<String>> result = new LinkedHashMap<>();
        for (Map.Entry<String, Set<String>> entry : merged.entrySet()) {
            result.put(entry.getKey(), Set.copyOf(entry.getValue()));
        }
        return Map.copyOf(result);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
