package cn.bugstack.ai.domain.identity.service.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.model.valobj.*;
import cn.bugstack.ai.domain.identity.service.*;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.*;
import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 平台权限和商户成员权限分开校验；撤销权限不依赖过期会话内的角色副本。 */
@Service
public class AccessServiceImpl implements IAccessService {

    private final IAccessRepository repository;
    private final cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository roles;
    private final IUserAccountService accounts;
    private final Clock clock;

    public AccessServiceImpl(
        IAccessRepository repository,
        cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository roles,
        IUserAccountService accounts,
        Clock clock
    ) {
        this.repository = repository;
        this.roles = roles;
        this.accounts = accounts;
        this.clock = clock;
    }

    private static final int MAX_ID_LENGTH = 64;

    private static boolean isCanonicalId(String value, int maxLen) {
        if (value == null || value.isEmpty() || value.length() > maxLen) return false;
        if (isSpaceChar(value.charAt(0)) || isSpaceChar(value.charAt(value.length() - 1))) return false;
        if (value.isBlank() || hasControlChar(value)) return false;
        return true;
    }

    private static boolean isSpaceChar(char c) {
        return Character.isWhitespace(c) || Character.isSpaceChar(c);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private static String requireActor(String actor) {
        require(isCanonicalId(actor, MAX_ID_LENGTH), ResponseCode.AUTH_UNAUTHENTICATED);
        return actor;
    }

    public boolean isAdmin(String userId) {
        if (!isCanonicalId(userId, MAX_ID_LENGTH)) return false;
        return repository.isAdmin(userId);
    }

    public void requireAdmin(String userId) {
        requireActor(userId);
        accounts.requireActive(userId);
        require(repository.isAdmin(userId), ResponseCode.AUTH_FORBIDDEN);
    }

    public void requireMember(String userId, String merchantId, boolean ownerOnly) {
        requireActor(userId);
        require(isCanonicalId(merchantId, MAX_ID_LENGTH), ResponseCode.AUTH_FORBIDDEN);
        accounts.requireActive(userId);
        MembershipVO m = repository.member(userId, merchantId, true);
        require(
            m != null &&
                userId.equals(m.userId()) &&
                merchantId.equals(m.merchantId()) &&
                isCanonicalId(m.role(), MAX_ID_LENGTH) &&
                m.state() == MembershipStatusEnumVO.ACTIVE &&
                (!ownerOnly || "OWNER".equals(m.role())),
            ResponseCode.AUTH_FORBIDDEN
        );
    }

    public List<MembershipVO> memberships(String userId) {
        requireActor(userId);
        accounts.requireActive(userId);
        List<MembershipVO> rows = repository.memberships(userId);
        if (rows == null || rows.isEmpty()) return List.of();
        return rows
            .stream()
            .filter(
                item ->
                    item != null && userId.equals(item.userId()) && isCanonicalId(item.merchantId(), MAX_ID_LENGTH) && isCanonicalId(item.role(), MAX_ID_LENGTH)
            )
            .toList();
    }

    public List<MembershipVO> members(String actor, String merchantId) {
        requireMember(actor, merchantId, true);
        List<MembershipVO> rows = repository.members(merchantId);
        if (rows == null || rows.isEmpty()) return List.of();
        return rows
            .stream()
            .filter(
                item ->
                    item != null &&
                    merchantId.equals(item.merchantId()) &&
                    isCanonicalId(item.userId(), MAX_ID_LENGTH) &&
                    isCanonicalId(item.role(), MAX_ID_LENGTH)
            )
            .toList();
    }

    public void grantInitialOwner(String merchantId, String userId, String applicationId) {
        requireActor(userId);
        require(isCanonicalId(merchantId, MAX_ID_LENGTH), ResponseCode.ILLEGAL_PARAMETER);
        require(applicationId == null || isCanonicalId(applicationId, MAX_ID_LENGTH), ResponseCode.ILLEGAL_PARAMETER);
        accounts.requireActive(userId);
        repository.grantOwner(merchantId, userId, applicationId);
        MembershipVO m = repository.member(userId, merchantId, true);
        require(
            m != null &&
                userId.equals(m.userId()) &&
                merchantId.equals(m.merchantId()) &&
                "OWNER".equals(m.role()) &&
                m.state() == MembershipStatusEnumVO.ACTIVE,
            ResponseCode.STATE_CONFLICT
        );
    }

    /** 仅由启动初始化用例调用，不提供 HTTP 入口。 */
    public void bootstrapAdmin(String userId) {
        require(isCanonicalId(userId, MAX_ID_LENGTH), ResponseCode.ILLEGAL_PARAMETER);
        repository.grantAdmin(userId);
    }

    @Transactional(rollbackFor = Exception.class)
    public InvitationVO invite(String actor, String merchantId, String username) {
        requireMember(actor, merchantId, true);
        require(username != null && !username.isBlank(), ResponseCode.NOT_FOUND);
        require(!hasControlChar(username) && username.length() <= MAX_ID_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
        String target = accounts.findUserId(username);
        require(isCanonicalId(target, MAX_ID_LENGTH), ResponseCode.NOT_FOUND);
        require(!actor.equals(target), ResponseCode.ILLEGAL_PARAMETER);
        MembershipVO m = repository.member(target, merchantId, true);
        require(m == null || m.state() != MembershipStatusEnumVO.ACTIVE, ResponseCode.STATE_CONFLICT);
        Instant expiresAt = clock.instant().plus(Duration.ofHours(24));
        InvitationVO invite = new InvitationVO(UUID.randomUUID().toString(), merchantId, target, InvitationStatusEnumVO.PENDING.getCode(), expiresAt);
        repository.invite(invite, actor);
        audit(actor, "MEMBER_INVITED", invite.id(), merchantId, "邀请店员");
        return invite;
    }

    @Transactional(rollbackFor = Exception.class)
    public void accept(String actor, String invitationId) {
        requireActor(actor);
        accounts.requireActive(actor);
        require(invitationId != null && !invitationId.isBlank(), ResponseCode.NOT_FOUND);
        require(isCanonicalId(invitationId, MAX_ID_LENGTH), ResponseCode.ILLEGAL_PARAMETER);
        InvitationVO i = repository.invitation(invitationId);
        require(i != null, ResponseCode.NOT_FOUND);
        require(actor.equals(i.targetUserId()), ResponseCode.AUTH_FORBIDDEN);
        if (i.state() == InvitationStatusEnumVO.ACCEPTED) return;
        require(
            i.state() == InvitationStatusEnumVO.PENDING &&
                i.expiresAt() != null &&
                clock.instant().isBefore(i.expiresAt()) &&
                isCanonicalId(i.merchantId(), MAX_ID_LENGTH),
            ResponseCode.STATE_CONFLICT
        );
        // 与 revoke 保持同一写锁顺序（iam_invitation -> iam_merchant_membership），避免并发接受/撤销死锁；异常由事务回滚。
        repository.accept(i.id());
        repository.cancelPendingInvitations(i.merchantId(), actor);
        MembershipVO m = repository.member(actor, i.merchantId(), true);
        require(m == null || m.state() != MembershipStatusEnumVO.ACTIVE, ResponseCode.STATE_CONFLICT);
        repository.grantClerk(i.merchantId(), actor);
        audit(actor, "INVITATION_ACCEPTED", i.id(), i.merchantId(), "接受店员邀请");
    }

    public List<InvitationVO> invitations(String actor, int page, int size) {
        requireActor(actor);
        accounts.requireActive(actor);
        List<InvitationVO> rows = repository.invitations(actor, cn.bugstack.ai.types.common.Checks.offset(page, size), size);
        if (rows == null || rows.isEmpty()) return List.of();
        return rows
            .stream()
            .filter(item -> item != null && actor.equals(item.targetUserId()))
            .toList();
    }

    @Transactional(rollbackFor = Exception.class)
    public void revoke(String actor, String merchantId, String targetUserId) {
        requireMember(actor, merchantId, true);
        require(isCanonicalId(targetUserId, MAX_ID_LENGTH) && !actor.equals(targetUserId), ResponseCode.AUTH_FORBIDDEN);
        MembershipVO m = repository.member(targetUserId, merchantId, false);
        require(
            m != null &&
                targetUserId.equals(m.userId()) &&
                merchantId.equals(m.merchantId()) &&
                isCanonicalId(m.role(), MAX_ID_LENGTH) &&
                !"OWNER".equalsIgnoreCase(m.role()),
            ResponseCode.AUTH_FORBIDDEN
        );
        // 沿用邀请 → 成员的写锁顺序，与接受邀请一致；条件更新结果决定审计。
        int canceled = repository.cancelPendingInvitations(merchantId, targetUserId);
        if (repository.revoke(merchantId, targetUserId)) {
            audit(actor, "MEMBER_REVOKED", targetUserId, merchantId, "撤销店员权限");
        }
        if (canceled > 0) {
            audit(actor, "INVITATIONS_CANCELED", targetUserId, merchantId, "取消待接受邀请：" + canceled + " 条");
        }
    }

    public void audit(String actor, String action, String target, String merchantId, String detail) {
        require(action != null && !action.isBlank() && !hasControlChar(action) && action.length() <= 80, ResponseCode.ILLEGAL_PARAMETER);
        repository.audit(actor, action, target, merchantId, Checks.optional(detail, 1000));
    }

    /** 默认拒绝未知权限；会话只存 userId，权限变更在下一次请求立即生效。 */
    public void requirePermission(String actor, String merchantId, String permission) {
        requireActor(actor);
        require(isCanonicalId(merchantId, MAX_ID_LENGTH), ResponseCode.AUTH_FORBIDDEN);
        require(isCanonicalId(permission, MAX_ID_LENGTH) && MerchantPermissions.LABELS.containsKey(permission), ResponseCode.AUTH_FORBIDDEN);
        require(permissions(actor, merchantId).contains(permission), ResponseCode.AUTH_FORBIDDEN);
    }

    public Set<String> permissions(String actor, String merchantId) {
        requireActor(actor);
        if (!isCanonicalId(merchantId, MAX_ID_LENGTH)) return Set.of();
        accounts.requireActive(actor);
        MembershipVO m = repository.member(actor, merchantId, false);
        if (
            m == null ||
            !actor.equals(m.userId()) ||
            !merchantId.equals(m.merchantId()) ||
            m.state() != MembershipStatusEnumVO.ACTIVE ||
            !isCanonicalId(m.role(), MAX_ID_LENGTH)
        ) {
            return Set.of();
        }
        return switch (m.role()) {
            case "OWNER" -> MerchantPermissions.OWNER;
            case "CLERK" -> MerchantPermissions.CLERK;
            default -> sanitizeCustomPermissions(roles.customPermissions(merchantId, m.role()));
        };
    }

    public Map<String, Set<String>> workspacePermissions(String actor, List<MembershipVO> memberships) {
        requireActor(actor);
        accounts.requireActive(actor);
        if (memberships == null || memberships.isEmpty()) return Map.of();
        // 防御陈旧或冲突快照：同商户若出现任意非 ACTIVE 记录则一票否决；重复 ACTIVE 仅保留最小权限交集，防止越权升级。
        Set<String> blockedMerchants = new HashSet<>();
        for (MembershipVO membership : memberships) {
            if (
                membership != null &&
                actor.equals(membership.userId()) &&
                isCanonicalId(membership.merchantId(), MAX_ID_LENGTH) &&
                membership.state() != MembershipStatusEnumVO.ACTIVE
            ) {
                blockedMerchants.add(membership.merchantId());
            }
        }
        Map<String, Set<String>> custom = repository.activeCustomPermissions(actor);
        Map<String, Set<String>> safeCustom = custom == null ? Map.of() : custom;
        Map<String, Set<String>> result = new HashMap<>();
        for (MembershipVO membership : memberships) {
            if (
                membership == null ||
                !actor.equals(membership.userId()) ||
                !isCanonicalId(membership.merchantId(), MAX_ID_LENGTH) ||
                !isCanonicalId(membership.role(), MAX_ID_LENGTH) ||
                membership.state() != MembershipStatusEnumVO.ACTIVE ||
                blockedMerchants.contains(membership.merchantId())
            ) {
                continue;
            }
            Set<String> permissions = switch (membership.role()) {
                case "OWNER" -> MerchantPermissions.OWNER;
                case "CLERK" -> MerchantPermissions.CLERK;
                default -> sanitizeCustomPermissions(safeCustom.get(membership.merchantId()));
            };
            Set<String> existing = result.get(membership.merchantId());
            if (existing == null) {
                result.put(membership.merchantId(), Set.copyOf(permissions));
            } else {
                Set<String> intersection = new HashSet<>(existing);
                intersection.retainAll(permissions);
                result.put(membership.merchantId(), Set.copyOf(intersection));
            }
        }
        return Map.copyOf(result);
    }

    /** 严格规范化可转授权限集合：拒绝空集、重复/空白/控制字符/超长权限码，并永久隔离治理权限（team/store/role.manage）。 */
    public static Set<String> normalizeGrantablePermissions(Collection<String> raw) {
        require(raw != null && !raw.isEmpty() && raw.size() <= MerchantPermissions.LABELS.size(), ResponseCode.ILLEGAL_PARAMETER);
        Set<String> normalized = new LinkedHashSet<>(raw.size());
        for (String code : raw) {
            require(isCanonicalId(code, MAX_ID_LENGTH) && normalized.add(code), ResponseCode.ILLEGAL_PARAMETER);
        }
        for (String code : normalized) {
            require(!MerchantPermissions.PROTECTED.contains(code) && MerchantPermissions.isGrantable(code), ResponseCode.AUTH_FORBIDDEN);
        }
        return MerchantPermissionEnumVO.validateGrant(normalized);
    }

    /** 纵深防御：自定义角色永不允许越权持有受保护权限（team/store/role.manage）、非法控制字符或未登记权限码。 */
    private static Set<String> sanitizeCustomPermissions(Set<String> raw) {
        if (raw == null || raw.isEmpty()) return Set.of();
        Set<String> allowed = new HashSet<>();
        for (String code : raw) {
            if (isCanonicalId(code, MAX_ID_LENGTH) && !MerchantPermissions.PROTECTED.contains(code) && MerchantPermissions.isGrantable(code)) {
                allowed.add(code);
            }
        }
        return Set.copyOf(allowed);
    }

    private static final int AUDIT_DETAIL_MAX_DISPLAY = 500;
    // 兼容 MySQL 8 DATETIME(3) 与 H2 TIMESTAMP(3) 且在任意 ±14h 时区下均不越界的 UTC 安全边界
    private static final Instant AUDIT_TIME_MIN = Instant.EPOCH;
    private static final Instant AUDIT_TIME_MAX = Instant.parse("9999-12-30T23:59:59.999Z");
    private static final Pattern AUDIT_CURSOR_PATTERN = Pattern.compile("^(\\d{1,15})_([A-Za-z0-9-]{1,36})$");
    private static final Pattern MOBILE_PATTERN = Pattern.compile("(?<!\\d)(1[3-9]\\d)\\d{4}(\\d{4})(?!\\d)");
    private static final Pattern EMAIL_PATTERN = Pattern.compile("([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\\.[A-Za-z]{2,})");
    private static final Pattern BEARER_PATTERN = Pattern.compile("(?i)(Bearer\\s+)[A-Za-z0-9._~+/=-]{4,}");
    private static final Pattern SK_TOKEN_PATTERN = Pattern.compile("(?i)(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])");
    private static final Pattern SECRET_KV_PATTERN = Pattern.compile(
        "(?i)(?<![A-Za-z0-9])((?:[A-Za-z0-9_-]*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret(?:[_-]?key)?|password|passwd|pwd))([\"']?\\s*[:=]\\s*[\"']?)([^\\s,;，；。、\"'`<>()\\[\\]{}]+)"
    );

    @Override
    public AuditLogPageVO adminAuditLogs(String actor, String merchantId, String action, String targetId, Instant from, Instant to, String cursor, int size) {
        requireAdmin(actor);
        String scopedMerchant = normalizeOptionalFilter(merchantId, 36);
        return queryAuditLogs(scopedMerchant, action, targetId, from, to, cursor, size, false);
    }

    @Override
    public AuditLogPageVO merchantAuditLogs(
        String actor,
        String merchantId,
        String action,
        String targetId,
        Instant from,
        Instant to,
        String cursor,
        int size
    ) {
        requireActor(actor);
        require(isCanonicalId(merchantId, 36), ResponseCode.AUTH_FORBIDDEN);
        // 仅允许商户 Owner（持有非可转授的 team.manage 权限）只读查询本商户审计日志，不持有行锁。
        requirePermission(actor, merchantId, MerchantPermissions.TEAM_MANAGE);
        return queryAuditLogs(merchantId, action, targetId, from, to, cursor, size, true);
    }

    private AuditLogPageVO queryAuditLogs(
        String merchantId,
        String action,
        String targetId,
        Instant from,
        Instant to,
        String cursor,
        int size,
        boolean enforceMerchantMatch
    ) {
        int pageSize = Checks.size(size);
        String normalizedAction = normalizeOptionalFilter(action, 80);
        String normalizedTarget = normalizeOptionalFilter(targetId, 64);
        validateAuditInstant(from);
        validateAuditInstant(to);
        if (from != null && to != null && from.isAfter(to)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        AuditCursor parsedCursor = parseAuditCursor(cursor);
        Instant normalizedFrom = ceilToMillis(from);
        Instant normalizedTo = floorToMillis(to);
        if (normalizedFrom != null && normalizedTo != null && normalizedFrom.isAfter(normalizedTo)) {
            return new AuditLogPageVO(List.of(), pageSize, false, null);
        }
        List<AuditLogVO> fetched = repository.auditLogs(
            merchantId,
            normalizedAction,
            normalizedTarget,
            normalizedFrom,
            normalizedTo,
            parsedCursor == null ? null : parsedCursor.createdAt(),
            parsedCursor == null ? null : parsedCursor.id(),
            pageSize + 1
        );
        List<AuditLogVO> safeFetched = fetched == null ? List.of() : fetched;
        List<AuditLogVO> scoped = enforceMerchantMatch
            ? safeFetched
                  .stream()
                  .filter(item -> item != null && merchantId.equals(item.merchantId()))
                  .toList()
            : safeFetched.stream().filter(Objects::nonNull).toList();
        boolean hasNext = scoped.size() > pageSize;
        List<AuditLogVO> pageRows = hasNext ? scoped.subList(0, pageSize) : scoped;
        List<AuditLogVO> sanitized = pageRows
            .stream()
            .map(row ->
                new AuditLogVO(row.id(), row.actorUserId(), row.action(), row.targetId(), row.merchantId(), sanitizeAuditDetail(row.detail()), row.createdAt())
            )
            .toList();
        String nextCursor = null;
        if (hasNext && !sanitized.isEmpty()) {
            AuditLogVO last = sanitized.get(sanitized.size() - 1);
            if (last.createdAt() != null && last.id() != null) {
                nextCursor = last.createdAt().toEpochMilli() + "_" + last.id();
            }
        }
        return new AuditLogPageVO(sanitized, pageSize, hasNext, nextCursor);
    }

    private static String normalizeOptionalFilter(String raw, int max) {
        if (raw == null) return null;
        require(!hasControlChar(raw), ResponseCode.ILLEGAL_PARAMETER);
        if (raw.isBlank()) return null;
        String value = Checks.optional(raw, max);
        return value.isEmpty() ? null : value;
    }

    private static void validateAuditInstant(Instant instant) {
        if (instant == null) return;
        if (instant.isBefore(AUDIT_TIME_MIN) || instant.isAfter(AUDIT_TIME_MAX)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
    }

    private static Instant ceilToMillis(Instant instant) {
        if (instant == null) return null;
        Instant truncated = instant.truncatedTo(java.time.temporal.ChronoUnit.MILLIS);
        return instant.getNano() % 1_000_000 == 0 ? truncated : truncated.plusMillis(1);
    }

    private static Instant floorToMillis(Instant instant) {
        return instant == null ? null : instant.truncatedTo(java.time.temporal.ChronoUnit.MILLIS);
    }

    private static AuditCursor parseAuditCursor(String raw) {
        if (raw == null || raw.isEmpty()) return null;
        Matcher matcher = AUDIT_CURSOR_PATTERN.matcher(raw);
        if (!matcher.matches()) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        try {
            long epochMillis = Long.parseLong(matcher.group(1));
            if (epochMillis > AUDIT_TIME_MAX.toEpochMilli()) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
            return new AuditCursor(Instant.ofEpochMilli(epochMillis), matcher.group(2));
        } catch (NumberFormatException | DateTimeException e) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
    }

    /** 确定性审计明细脱敏：屏蔽手机号、邮箱、Bearer/sk- 凭据与常见敏感键值并安全截断，符合 SDD-R1-REMEDIATION-13。 */
    public static String sanitizeAuditDetail(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String value = raw;
        value = BEARER_PATTERN.matcher(value).replaceAll("$1***");
        value = SK_TOKEN_PATTERN.matcher(value).replaceAll("sk-***");
        value = SECRET_KV_PATTERN.matcher(value).replaceAll("$1$2***");
        value = EMAIL_PATTERN.matcher(value).replaceAll("$1***@$2");
        value = MOBILE_PATTERN.matcher(value).replaceAll("$1****$2");
        if (value.length() > AUDIT_DETAIL_MAX_DISPLAY) {
            int cut = AUDIT_DETAIL_MAX_DISPLAY - 3;
            if (cut > 0 && Character.isHighSurrogate(value.charAt(cut - 1))) {
                cut--;
            }
            return value.substring(0, cut) + "...";
        }
        return value;
    }

    private record AuditCursor(Instant createdAt, String id) {}
}
