package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.sun.source.tree.AnnotationTree;
import com.sun.source.tree.BinaryTree;
import com.sun.source.tree.BlockTree;
import com.sun.source.tree.CatchTree;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.ConditionalExpressionTree;
import com.sun.source.tree.DoWhileLoopTree;
import com.sun.source.tree.EnhancedForLoopTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.ForLoopTree;
import com.sun.source.tree.IfTree;
import com.sun.source.tree.ImportTree;
import com.sun.source.tree.MemberReferenceTree;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.ReturnTree;
import com.sun.source.tree.StatementTree;
import com.sun.source.tree.SwitchExpressionTree;
import com.sun.source.tree.SwitchTree;
import com.sun.source.tree.ThrowTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.VariableTree;
import com.sun.source.tree.WhileLoopTree;
import com.sun.source.util.JavacTask;
import com.sun.source.util.TreeScanner;
import java.io.IOException;
import java.lang.annotation.Annotation;
import java.lang.reflect.AnnotatedElement;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.net.JarURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.Principal;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Deque;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.SimpleJavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.ControllerAdvice;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.bind.annotation.RestControllerAdvice;

/**
 * 架构适应度门禁套件（ADR-05 A/B/C 分级治理，零外部依赖：纯 JDK 17 反射 + 类路径扫描 + javac AST）。
 *
 * <p>聚焦高价值实质红线并废除形式主义阻断：
 * <ul>
 *   <li>A 类（保留并强化）：唯一全局 {@code GlobalApiExceptionHandler}（{@code @RestControllerAdvice}）、Controller 零重复 {@code try/catch} 吞异常、{@code ResponseCode} 全量 HTTP 状态映射、Controller/I*Api 契约对齐、领域聚合强类型状态与零框架反向依赖、
 *       AI/Agent 长调用与全量网关包零事务、管理员端点 {@code requireAdmin} 链路、生产源码零原始标准输出/堆栈打印、前端零 {@code v-html}；</li>
 *   <li>B 类（已废除阻断）：原 950 行机械文件行数红线已降级为非阻断代码审查参考，同时移除对历史协作者类名的包级私有硬编码，避免阻碍 Phase 1/2 清理自研基础设施；</li>
 *   <li>C 类（新增实质门禁）：双 Redis 物理隔离（含 ADR-03 方案 Y）、禁止新增自研基础设施轮子（只缩不增技术债白名单）、
 *       非公开商户接口与实时 SSE 细粒度权限校验、以及跨三端 AI SSE 流式协议与脱敏契约一致性。</li>
 * </ul>
 */
class ArchitectureFitnessTest {

    private static final String BASE_PACKAGE = "cn.bugstack.ai";
    private static final String BASE_PATH = "cn/bugstack/ai";
    private static final String GATEWAY_PACKAGE_PREFIX = "cn.bugstack.ai.infrastructure.gateway.";
    private static final Pattern V_HTML_DIRECTIVE_PATTERN = Pattern.compile("(?<![A-Za-z0-9_-])v-html(?![A-Za-z0-9_-])", Pattern.CASE_INSENSITIVE);
    private static final Set<String> FRONTEND_TEMPLATE_SOURCE_EXTENSIONS = Set.of(".vue", ".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".html", ".htm");
    private static final Set<String> LONG_RUNNING_AI_PORT_TYPES = Set.of("cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort");
    private static final Set<String> ALLOWED_CACHE_REDIS_CLASSES = Set.of(
        "cn.bugstack.ai.infrastructure.redis.DisplayCache",
        "cn.bugstack.ai.infrastructure.redis.RedisHotRankingSupport",
        "cn.bugstack.ai.infrastructure.redis.RedisRealtimeBrokerSupport",
        "cn.bugstack.ai.infrastructure.redis.CampusRedisHub"
    );
    /** Phase 2 历史豁免清单已清零：OrderDelayCoordinator 与 RedisAsyncRetrySupport 已物理删除，禁止业务定时任务再碰 redis-cache。 */
    private static final Set<String> PHASE2_LEGACY_CACHE_REDIS_ALLOWLIST = Set.of();
    private static final Pattern PYTHON_FORBIDDEN_SECURITY_REDIS_PATTERN = Pattern.compile("(?i)(?:redis-security|AI_REDIS_SECURITY_URL)");
    private static final Pattern COMPOSE_AI_FORBIDDEN_SECURITY_REDIS_PATTERN = Pattern.compile(
        "(?i)(?:redis-security|AI_REDIS_SECURITY_URL|REDIS_SECURITY_PASSWORD)"
    );
    /** Phase 1 豁免清单（只缩不增）：手写 RESP2 与手拼 Prometheus 均已清零（已迁移 redis-py / Micrometer / prometheus-client）；禁止仓库新增。 */
    private static final Set<String> PHASE1_LEGACY_RESP2_FILES = Set.of();
    private static final Set<String> PHASE1_LEGACY_PROMETHEUS_TEXT_FILES = Set.of();
    private static final Set<String> PHASE1_LEGACY_CIRCUIT_BREAKER_FILES = Set.of(
        // Java 侧已迁至编程式 Resilience4j 并删除 DownstreamCircuitBreaker；仅保留存量 Python EndpointCircuitBreaker 待后续收敛。
        "ai-service/app/provider_http.py"
    );
    private static final Pattern HAND_ROLLED_RESP2_PATTERN = Pattern.compile(
        "(?i)\\bRESP2\\b|\\*\\{[^}\\r\\n]+\\}\\\\r\\\\n|\\$\\{[^}\\r\\n]+\\}\\\\r\\\\n|\"\\*\"\\s*\\+[^\\r\\n]*\\\\r\\\\n"
    );
    private static final Pattern HAND_ROLLED_PROMETHEUS_TEXT_PATTERN = Pattern.compile("[\"']# (?:HELP|TYPE)\\s+");
    private static final Pattern HALF_OPEN_TOKEN_PATTERN = Pattern.compile("\\bHALF_OPEN\\b");
    private static final Pattern OPEN_OR_CLOSED_TOKEN_PATTERN = Pattern.compile("\\b(?:OPEN|CLOSED)\\b");
    private static final String REALTIME_SUBSCRIPTION_REGISTRY_PATH =
        "campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeSubscriptionRegistry.java";
    private static final Pattern REALTIME_PERMISSION_CHECK_PATTERN = Pattern.compile(
        "\\b(?:MerchantPermissions|merchantPermissions|requiredPermission|hasPermission|requirePermission|allowedPermissions|eventPermissions|permissionsByMerchant)\\b|\\.permissions\\(\\)"
    );
    private static final List<String> AI_STREAMING_REQUIRED_EVENTS = List.of("reset", "proposal_preview", "delta", "completed");
    private static final List<String> AI_SSE_V3_REQUIRED_EVENTS = List.of(
        "thought_delta",
        "tool_call",
        "tool_result",
        "artifact_locked",
        "answer_delta",
        "done"
    );
    private static final String AI_STREAMING_DOC_PATH = "docs/api/streaming.md";
    private static final String AI_SSE_PARSER_PATH =
        "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AiSseStreamParser.java";
    private static final String AI_STREAM_ENDPOINT_PATH = "campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AiStreamEndpoint.java";
    private static final String AI_AGENT_STREAM_EVENT_VO_PATH =
        "campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/model/valobj/AiAgentStreamEventVO.java";
    private static final String FRONTEND_GUIDE_CONVERSATION_PATH = "frontend/src/services/guide-conversation.js";
    private static final String AI_SERVICE_MAIN_PATH = "ai-service/app/main.py";
    private static final String AI_SERVICE_AGENT_LOOP_PATH = "ai-service/app/agent_loop.py";
    private static final Set<String> FORBIDDEN_DOMAIN_PREFIXES = Set.of(
        "jakarta.servlet.",
        "org.springframework.web.",
        "java.sql.",
        "javax.sql.",
        "cn.bugstack.ai.infrastructure.",
        "cn.bugstack.ai.cases.",
        "cn.bugstack.ai.trigger.",
        "cn.bugstack.ai.api."
    );

    private static Path repoRoot;
    private static List<Class<?>> productionClasses;
    private static Map<String, ParsedSourceClass> sourceClassesByFqn;
    private static Map<String, ParsedCompilationUnit> sourceUnitsByFqn;
    private static List<ParsedCompilationUnit> productionUnits;

    @BeforeAll
    static void indexReactorClassesAndSources() throws Exception {
        repoRoot = resolveRepoRoot();
        productionClasses = scanProductionClasses();
        productionUnits = parseProductionSources(repoRoot);
        sourceClassesByFqn = new LinkedHashMap<>();
        sourceUnitsByFqn = new LinkedHashMap<>();
        for (ParsedCompilationUnit parsed : productionUnits) {
            for (ParsedSourceClass cls : parsed.classes()) {
                sourceClassesByFqn.put(cls.fqn(), cls);
                sourceUnitsByFqn.put(cls.fqn(), parsed);
            }
        }
        assertTrue(productionClasses.size() >= 250, "生产类路径扫描数量异常偏低: " + productionClasses.size());
        assertTrue(productionUnits.size() >= 300, "生产源码 AST 解析文件数异常偏低: " + productionUnits.size());
    }

    @Test
    void singleGlobalRestControllerAdviceAndZeroControllerBoilerplateCatch() {
        Set<String> observedRootSegments = productionClasses
            .stream()
            .map(Class::getName)
            .filter(name -> name.startsWith(BASE_PACKAGE + "."))
            .map(name -> name.substring(BASE_PACKAGE.length() + 1))
            .map(rest -> rest.contains(".") ? rest.substring(0, rest.indexOf('.')) : rest)
            .collect(Collectors.toSet());
        assertTrue(
            observedRootSegments.containsAll(Set.of("api", "cases", "config", "domain", "infrastructure", "trigger", "types")),
            "类路径未完整覆盖七模块核心包: " + observedRootSegments
        );

        String expectedAdviceFqn = "cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler";
        List<String> violations = new ArrayList<>();
        Set<String> adviceClasses = new LinkedHashSet<>();
        for (Class<?> clazz : productionClasses) {
            boolean hasAdvice = clazz.isAnnotationPresent(ControllerAdvice.class) || clazz.isAnnotationPresent(RestControllerAdvice.class);
            if (!hasAdvice) {
                for (Annotation annotation : clazz.getAnnotations()) {
                    Class<? extends Annotation> annotationType = annotation.annotationType();
                    if (annotationType.isAnnotationPresent(ControllerAdvice.class) || annotationType.isAnnotationPresent(RestControllerAdvice.class)) {
                        hasAdvice = true;
                        break;
                    }
                }
            }
            if (hasAdvice) {
                adviceClasses.add(clazz.getName());
                if (
                    clazz.getName().startsWith("cn.bugstack.ai.domain.") ||
                    clazz.getName().startsWith("cn.bugstack.ai.cases.") ||
                    clazz.getName().startsWith("cn.bugstack.ai.infrastructure.")
                ) {
                    violations.add(clazz.getName() + " 严禁在 domain/cases/infrastructure 层声明 @ControllerAdvice/@RestControllerAdvice");
                }
            }
            if ("GlobalExceptionHandler".equals(clazz.getSimpleName())) {
                violations.add(clazz.getName() + " 命名为旧禁名 GlobalExceptionHandler");
            }
        }
        assertEquals(Set.of(expectedAdviceFqn), adviceClasses, "全代码库必须有且仅有唯一 @RestControllerAdvice: " + expectedAdviceFqn);

        Set<String> sourceAdviceClasses = new LinkedHashSet<>();
        for (ParsedCompilationUnit unit : productionUnits) {
            for (ParsedSourceClass sourceClass : unit.classes()) {
                for (Tree decl : unit.tree().getTypeDecls()) {
                    if (decl instanceof ClassTree cls && cls.getSimpleName().contentEquals(shortName(sourceClass.fqn()))) {
                        for (Tree annotation : cls.getModifiers().getAnnotations()) {
                            String text = annotation.toString();
                            if (text.contains("ControllerAdvice")) {
                                sourceAdviceClasses.add(sourceClass.fqn());
                            }
                        }
                    }
                }
            }
        }
        assertEquals(Set.of(expectedAdviceFqn), sourceAdviceClasses, "源码 AST 必须有且仅有唯一 @RestControllerAdvice: " + expectedAdviceFqn);

        // 17 个 *Controller.java 不得保留 execute/exec 样板或吞异常返回 Response 的 catch 块
        List<ParsedSourceClass> controllerSources = sourceClassesByFqn
            .values()
            .stream()
            .filter(c -> c.fqn().startsWith("cn.bugstack.ai.trigger.http.") && c.fqn().endsWith("Controller"))
            .sorted(Comparator.comparing(ParsedSourceClass::fqn))
            .toList();
        assertEquals(17, controllerSources.size(), "trigger.http *Controller 数量应为 17");
        for (ParsedSourceClass controller : controllerSources) {
            for (MethodTree method : controller.methods()) {
                String methodName = method.getName().toString();
                if ("execute".equals(methodName) || "exec".equals(methodName)) {
                    violations.add(controller.fqn() + "#" + methodName + " 仍残留重复异常包装样板方法");
                }
                if (isControllerEndpointMethod(method)) {
                    new TreeScanner<Void, Void>() {
                        @Override
                        public Void visitCatch(CatchTree node, Void unused) {
                            String paramType =
                                node.getParameter() == null || node.getParameter().getType() == null ? "" : node.getParameter().getType().toString();
                            boolean swallows = !containsThrowStatement(node.getBlock()) || containsReturnStatement(node.getBlock());
                            if (swallows && (paramType.contains("AppException") || paramType.contains("Exception") || paramType.contains("Throwable"))) {
                                violations.add(controller.fqn() + "#" + methodName + " 端点方法吞掉异常并自行构造响应: catch (" + paramType + ")");
                            }
                            return super.visitCatch(node, unused);
                        }
                    }.scan(method.getBody(), null);
                }
            }
        }

        // ResponseCode 全量枚举 HTTP 状态码合法性与 business code 全局唯一性
        Set<String> seenCodes = new HashSet<>();
        for (ResponseCode rc : ResponseCode.values()) {
            if (!seenCodes.add(rc.getCode())) {
                violations.add("ResponseCode 存在重复业务码: " + rc.getCode());
            }
            int status = rc.getHttpStatus();
            boolean validStatus = status == 200 || (status >= 400 && status <= 599);
            if (!validStatus) {
                violations.add("ResponseCode." + rc.name() + " HTTP 状态码非法: " + status);
            }
            if (rc == ResponseCode.SUCCESS && status != 200) {
                violations.add("ResponseCode.SUCCESS HTTP 状态码必须为 200");
            }
            if (rc != ResponseCode.SUCCESS && status < 400) {
                violations.add("ResponseCode." + rc.name() + " 错误码 HTTP 状态必须 >= 400，实际: " + status);
            }
        }

        assertTrue(violations.isEmpty(), () -> "全局异常处理与 Controller 剥离门禁失败:\n" + String.join("\n", violations));
    }

    private static String shortName(String fqn) {
        int idx = fqn.lastIndexOf('.');
        return idx < 0 ? fqn : fqn.substring(idx + 1);
    }

    private static boolean isControllerEndpointMethod(MethodTree method) {
        if (method.getModifiers() == null) {
            return false;
        }
        for (AnnotationTree annotation : method.getModifiers().getAnnotations()) {
            String name = annotation.getAnnotationType().toString();
            if (
                name.endsWith("Mapping") &&
                (name.contains("GetMapping") ||
                    name.contains("PostMapping") ||
                    name.contains("PutMapping") ||
                    name.contains("DeleteMapping") ||
                    name.contains("PatchMapping") ||
                    name.contains("RequestMapping"))
            ) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsThrowStatement(Tree node) {
        if (node == null) {
            return false;
        }
        Boolean found = new TreeScanner<Boolean, Void>() {
            @Override
            public Boolean visitThrow(ThrowTree throwTree, Void unused) {
                return Boolean.TRUE;
            }

            @Override
            public Boolean reduce(Boolean r1, Boolean r2) {
                return Boolean.TRUE.equals(r1) || Boolean.TRUE.equals(r2);
            }
        }.scan(node, null);
        return Boolean.TRUE.equals(found);
    }

    @Test
    void allTriggerHttpControllersImplementCampusShoppingApiContracts() {
        List<Class<?>> controllers = productionClasses
            .stream()
            .filter(c -> "cn.bugstack.ai.trigger.http".equals(c.getPackageName()))
            .filter(c -> !c.isInterface() && !c.isMemberClass() && !c.isSynthetic())
            .filter(c -> c.getSimpleName().endsWith("Controller"))
            .sorted(Comparator.comparing(Class::getName))
            .toList();
        assertTrue(controllers.size() >= 15, "trigger.http Controller 数量异常: " + controllers.size());

        Set<Class<?>> implementedApis = new HashSet<>();
        List<String> violations = new ArrayList<>();
        for (Class<?> controller : controllers) {
            if (!controller.isAnnotationPresent(RestController.class)) {
                violations.add(controller.getName() + " 缺少 @RestController");
            }
            List<Class<?>> matchingApis = getAllInterfaces(controller)
                .stream()
                .filter(iface -> "cn.bugstack.ai.api".equals(iface.getPackageName()))
                .filter(iface -> iface.isInterface() && iface.getSimpleName().matches("^I[A-Z].*Api$"))
                .toList();
            if (matchingApis.isEmpty()) {
                violations.add(controller.getName() + " 未实现 campus-shopping-api 中的 I*Api 契约接口");
            } else {
                implementedApis.addAll(matchingApis);
            }
        }

        List<Class<?>> definedApis = productionClasses
            .stream()
            .filter(c -> "cn.bugstack.ai.api".equals(c.getPackageName()))
            .filter(c -> c.isInterface() && c.getSimpleName().matches("^I[A-Z].*Api$"))
            .sorted(Comparator.comparing(Class::getName))
            .toList();
        assertTrue(definedApis.size() >= 15, "campus-shopping-api I*Api 接口数量异常: " + definedApis.size());
        for (Class<?> api : definedApis) {
            if (!implementedApis.contains(api)) {
                violations.add(api.getName() + " 未被任何 trigger.http.*Controller 实现");
            }
        }
        assertTrue(violations.isEmpty(), () -> "Controller / I*Api 契约对齐失败:\n" + String.join("\n", violations));
    }

    @Test
    void domainAggregatesUseTypedEnumStatesAndRemainFrameworkFree() {
        List<Class<?>> aggregates = productionClasses
            .stream()
            .filter(c -> c.getName().matches("^cn\\.bugstack\\.ai\\.domain\\.[^.]+\\.model\\.aggregate\\.[^.$]+$"))
            .sorted(Comparator.comparing(Class::getName))
            .toList();
        assertTrue(aggregates.size() >= 9, "领域聚合根数量异常: " + aggregates.size());

        int enumStateFieldCount = 0;
        List<String> violations = new ArrayList<>();
        for (Class<?> aggregate : aggregates) {
            for (Field field : aggregate.getDeclaredFields()) {
                if (Modifier.isStatic(field.getModifiers()) || field.isSynthetic()) {
                    continue;
                }
                String name = field.getName();
                boolean isStateField = "status".equals(name) || "state".equals(name) || name.endsWith("Status") || name.endsWith("State");
                if (isStateField) {
                    if (!field.getType().isEnum()) {
                        violations.add(aggregate.getName() + "#" + name + " 必须使用强类型 Enum，实际为 " + field.getType().getName());
                    } else {
                        enumStateFieldCount++;
                    }
                }
                checkForbiddenDomainType(aggregate.getName() + " 字段 " + name, field.getType(), violations);
            }
            for (Constructor<?> ctor : aggregate.getDeclaredConstructors()) {
                for (Class<?> paramType : ctor.getParameterTypes()) {
                    checkForbiddenDomainType(aggregate.getName() + " 构造参数", paramType, violations);
                }
            }
            for (Method method : aggregate.getDeclaredMethods()) {
                if (method.isSynthetic()) {
                    continue;
                }
                checkForbiddenDomainType(aggregate.getName() + "#" + method.getName() + " 返回值", method.getReturnType(), violations);
                for (Class<?> paramType : method.getParameterTypes()) {
                    checkForbiddenDomainType(aggregate.getName() + "#" + method.getName() + " 参数", paramType, violations);
                }
            }

            ParsedSourceClass sourceClass = sourceClassesByFqn.get(aggregate.getName());
            assertNotNull(sourceClass, "未找到聚合根源码 AST: " + aggregate.getName());
            for (String imported : sourceClass.imports()) {
                for (String forbidden : FORBIDDEN_DOMAIN_PREFIXES) {
                    if (imported.startsWith(forbidden)) {
                        violations.add(aggregate.getName() + " 源码非法 import " + imported);
                    }
                }
            }
        }

        // 同时验证整个 domain 模块类路径零 Web / Servlet / JDBC / Infrastructure 反向依赖
        List<Class<?>> allDomainClasses = productionClasses
            .stream()
            .filter(c -> c.getName().startsWith("cn.bugstack.ai.domain."))
            .toList();
        assertTrue(allDomainClasses.size() >= 100, "domain 模块类数量异常: " + allDomainClasses.size());
        for (Class<?> domainClass : allDomainClasses) {
            for (Field field : domainClass.getDeclaredFields()) {
                if (!field.isSynthetic()) {
                    checkForbiddenDomainType(domainClass.getName() + "#" + field.getName(), field.getType(), violations);
                }
            }
            for (Constructor<?> ctor : domainClass.getDeclaredConstructors()) {
                if (!ctor.isSynthetic()) {
                    for (Class<?> paramType : ctor.getParameterTypes()) {
                        checkForbiddenDomainType(domainClass.getName() + " 构造参数", paramType, violations);
                    }
                }
            }
            for (Method method : domainClass.getDeclaredMethods()) {
                if (!method.isSynthetic()) {
                    checkForbiddenDomainType(domainClass.getName() + "#" + method.getName(), method.getReturnType(), violations);
                    for (Class<?> paramType : method.getParameterTypes()) {
                        checkForbiddenDomainType(domainClass.getName() + "#" + method.getName(), paramType, violations);
                    }
                }
            }
        }

        assertTrue(enumStateFieldCount >= 8, "至少 8 个生命周期聚合根应持有强类型状态枚举，实际: " + enumStateFieldCount);
        assertTrue(violations.isEmpty(), () -> "领域聚合根状态类型或依赖边界违规:\n" + String.join("\n", violations));
    }

    @Test
    void longRunningAiEntrypointsNeverHoldDatabaseTransactions() throws Exception {
        Class<?> shoppingAiCase = Class.forName("cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl");
        Class<?> knowledgeCase = Class.forName("cn.bugstack.ai.cases.shoppingai.impl.KnowledgeCaseImpl");

        List<String> violations = new ArrayList<>();
        verifyClassLevelNotTransactionOpening(shoppingAiCase, violations);
        verifyClassLevelNotTransactionOpening(knowledgeCase, violations);

        Set<String> shoppingAiLongEntrypoints = Set.of("debugRetrieval", "chat", "chatStream");
        List<Method> checkedShoppingAiMethods = Arrays.stream(shoppingAiCase.getDeclaredMethods())
            .filter(m -> Modifier.isPublic(m.getModifiers()) && !m.isSynthetic() && shoppingAiLongEntrypoints.contains(m.getName()))
            .toList();
        Set<String> observedShoppingAiNames = checkedShoppingAiMethods.stream().map(Method::getName).collect(Collectors.toSet());
        assertEquals(shoppingAiLongEntrypoints, observedShoppingAiNames, "ShoppingAiCaseImpl 应覆盖全部长耗时 AI 入口方法");
        for (Method method : checkedShoppingAiMethods) {
            verifyMethodNeverOpensTransaction(shoppingAiCase, method, violations);
        }

        Set<String> knowledgeLongEntrypoints = Set.of("upload", "index");
        List<Method> checkedKnowledgeMethods = Arrays.stream(knowledgeCase.getDeclaredMethods())
            .filter(m -> Modifier.isPublic(m.getModifiers()) && !m.isSynthetic() && knowledgeLongEntrypoints.contains(m.getName()))
            .toList();
        Set<String> observedKnowledgeNames = checkedKnowledgeMethods.stream().map(Method::getName).collect(Collectors.toSet());
        assertEquals(knowledgeLongEntrypoints, observedKnowledgeNames, "KnowledgeCaseImpl 应包含 upload 与 index 两个远程 AI 入口");
        for (Method method : checkedKnowledgeMethods) {
            verifyMethodNeverOpensTransaction(knowledgeCase, method, violations);
        }

        // AST 级穷举校验：所有持有 IAiEnginePort / 外部网关端口的 Case 实现类中，直接或间接调用长耗时端口的方法均不得开启事务
        List<Class<?>> aiEngineCaseClasses = productionClasses
            .stream()
            .filter(c -> c.getName().startsWith("cn.bugstack.ai.cases."))
            .filter(c -> !c.isInterface() && !Modifier.isAbstract(c.getModifiers()) && !c.isMemberClass() && !c.isSynthetic())
            .filter(c -> !findAiEngineFields(c).isEmpty())
            .toList();
        assertTrue(
            aiEngineCaseClasses.containsAll(List.of(shoppingAiCase, knowledgeCase)),
            "AI 远程端口 Case 扫描未覆盖 ShoppingAiCaseImpl / KnowledgeCaseImpl: " + aiEngineCaseClasses
        );
        for (Class<?> caseClass : aiEngineCaseClasses) {
            verifyClassLevelNotTransactionOpening(caseClass, violations);
            boolean requireDirectCalls = caseClass.equals(shoppingAiCase) || caseClass.equals(knowledgeCase);
            verifyEngineCallersNeverTransactional(caseClass, requireDirectCalls, violations);
        }

        assertTrue(violations.isEmpty(), () -> "AI/Agent 长耗时入口存在持锁/持事务风险:\n" + String.join("\n", violations));
    }

    @Test
    void allAdminEndpointsEnforceRequireAdminAccessControl() throws Exception {
        Map<Class<?>, List<Class<?>>> implementationsByInterface = indexInterfaceImplementations();
        List<AdminEndpoint> adminEndpoints = discoverAdminEndpoints();
        assertTrue(adminEndpoints.size() >= 21, "扫描到的 /api/v1/admin/** 端点数量异常偏低: " + adminEndpoints.size());

        Set<Class<?>> endpointClasses = adminEndpoints.stream().map(AdminEndpoint::owner).collect(Collectors.toSet());
        assertTrue(endpointClasses.size() >= 8, "/api/v1/admin/** 控制器/端点类数量异常: " + endpointClasses.size());

        List<String> violations = new ArrayList<>();
        for (AdminEndpoint endpoint : adminEndpoints) {
            boolean acceptsPrincipal = Arrays.asList(endpoint.method().getParameterTypes()).contains(Principal.class);
            if (!acceptsPrincipal) {
                violations.add(endpoint.describe() + " 未声明 java.security.Principal 参数");
            }
            ParsedSourceClass controllerSource = sourceClassesByFqn.get(endpoint.owner().getName());
            if (controllerSource == null) {
                violations.add(endpoint.describe() + " 缺少对应源码 AST");
                continue;
            }
            List<MethodTree> matchingTrees = controllerSource.methodsByName(endpoint.method().getName(), endpoint.method().getParameterCount());
            if (matchingTrees.isEmpty()) {
                violations.add(endpoint.describe() + " 未能在源码中定位方法 AST");
                continue;
            }
            for (MethodTree tree : matchingTrees) {
                if (!callsTrustedActorExtraction(controllerSource, tree, new HashSet<>())) {
                    violations.add(endpoint.describe() + " 未调用 RequestInputs.actor(principal) 提取可信身份");
                }
                if (!isAdminGuardedMethod(endpoint.owner(), controllerSource, tree, implementationsByInterface, new HashSet<>())) {
                    violations.add(endpoint.describe() + " 未直接调用 requireAdmin 且未委派给强制执行 requireAdmin 的 Case/Service");
                }
            }
        }
        assertTrue(violations.isEmpty(), () -> "/api/v1/admin/** 管理员鉴权门禁失败:\n" + String.join("\n", violations));

        // 反向与抗误报自检：拦截未鉴权及早返回绕过的伪造 /admin 端点，同时允许合法多协作者及非静态导入 RequestInputs.actor
        ParsedCompilationUnit syntheticUnsafeUnit = parseInlineJava(
            "cn/bugstack/ai/trigger/http/SyntheticUnsafeAdminController.java",
            """
            package cn.bugstack.ai.trigger.http;
            import cn.bugstack.ai.cases.trading.IOrderQueryCase;
            import java.security.Principal;
            public class SyntheticUnsafeAdminController {
                private IOrderQueryCase query;
                public Object leakedAdminOrders(Principal principal) {
                    return query.mine(principal.getName(), null, 1, 20);
                }
            }
            """
        );
        ParsedSourceClass unsafeSource = syntheticUnsafeUnit.classes().get(0);
        MethodTree unsafeMethod = unsafeSource.methodsByName("leakedAdminOrders", 1).get(0);
        Map<String, Class<?>> syntheticFields = Map.of("query", Class.forName("cn.bugstack.ai.cases.trading.IOrderQueryCase"));
        assertFalse(
            isAdminGuardedMethodWithFields(Object.class, unsafeSource, syntheticFields, unsafeMethod, implementationsByInterface, new HashSet<>()),
            "鉴权分析器反向自检失败：未拦截缺少 requireAdmin 的伪造管理员端点"
        );

        ParsedCompilationUnit syntheticBypassUnit = parseInlineJava(
            "cn/bugstack/ai/trigger/http/SyntheticEarlyReturnBypassAdminController.java",
            """
            package cn.bugstack.ai.trigger.http;
            import cn.bugstack.ai.cases.identity.IAuditQueryCase;
            import cn.bugstack.ai.cases.trading.IOrderQueryCase;
            import java.security.Principal;
            public class SyntheticEarlyReturnBypassAdminController {
                private IAuditQueryCase auditQuery;
                private IOrderQueryCase query;
                public Object bypass(boolean fastPath, Principal principal) {
                    String actor = RequestInputs.actor(principal);
                    if (fastPath) {
                        return query.mine(actor, null, 1, 20);
                    }
                    return auditQuery.adminAuditLogs(actor, null, null, null, null, null, null, 20);
                }
            }
            """
        );
        ParsedSourceClass bypassSource = syntheticBypassUnit.classes().get(0);
        MethodTree bypassMethod = bypassSource.methodsByName("bypass", 2).get(0);
        Map<String, Class<?>> multiCaseFields = Map.of(
            "auditQuery",
            Class.forName("cn.bugstack.ai.cases.identity.IAuditQueryCase"),
            "query",
            Class.forName("cn.bugstack.ai.cases.trading.IOrderQueryCase")
        );
        assertFalse(
            isAdminGuardedMethodWithFields(Object.class, bypassSource, multiCaseFields, bypassMethod, implementationsByInterface, new HashSet<>()),
            "鉴权分析器反向自检失败：未拦截早返回绕过 requireAdmin 的伪造管理员端点"
        );

        ParsedCompilationUnit syntheticSafeMultiUnit = parseInlineJava(
            "cn/bugstack/ai/trigger/http/SyntheticSafeMultiCaseAdminController.java",
            """
            package cn.bugstack.ai.trigger.http;
            import cn.bugstack.ai.cases.identity.IAuditQueryCase;
            import cn.bugstack.ai.cases.trading.IOrderQueryCase;
            import java.security.Principal;
            public class SyntheticSafeMultiCaseAdminController {
                private IAuditQueryCase auditQuery;
                private IOrderQueryCase query;
                public Object guardedMulti(Principal principal) {
                    String actor = RequestInputs.actor(principal);
                    Object audit = this.auditQuery.adminAuditLogs(actor, null, null, null, null, null, null, 20);
                    return query.mine(actor, null, 1, 20) != null ? audit : null;
                }
            }
            """
        );
        ParsedSourceClass safeMultiSource = syntheticSafeMultiUnit.classes().get(0);
        MethodTree safeMultiMethod = safeMultiSource.methodsByName("guardedMulti", 1).get(0);
        assertTrue(
            callsTrustedActorExtraction(safeMultiSource, safeMultiMethod, new HashSet<>()),
            "抗误报自检失败：非静态导入 RequestInputs.actor(principal) 应被识别"
        );
        assertTrue(
            isAdminGuardedMethodWithFields(Object.class, safeMultiSource, multiCaseFields, safeMultiMethod, implementationsByInterface, new HashSet<>()),
            "抗误报自检失败：无条件先调用管理员鉴权 Case 后再读其他 Case 不应误报"
        );
    }

    @Test
    void zeroRawStdOutOrPrintStackTraceInProductionSources() throws Exception {
        List<String> violations = new ArrayList<>();
        for (ParsedCompilationUnit unit : productionUnits) {
            violations.addAll(findForbiddenConsoleOrStackTraceUsages(unit));
        }
        assertTrue(violations.isEmpty(), () -> "生产源码禁止使用 System.out/System.err 或 printStackTrace:\n" + String.join("\n", violations));

        // 反向与抗误报自检：注释与字符串字面量不误报，真实调用与方法引用必须全部捕获
        ParsedCompilationUnit cleanUnit = parseInlineJava(
            "cn/bugstack/ai/SyntheticCleanLogging.java",
            """
            package cn.bugstack.ai;
            public class SyntheticCleanLogging {
                // System.out.println("commented");
                /* ex.printStackTrace(); */
                String literal = "System.out.println and printStackTrace() inside string";
            }
            """
        );
        assertTrue(findForbiddenConsoleOrStackTraceUsages(cleanUnit).isEmpty(), "注释与字符串字面量不应触发误报");

        ParsedCompilationUnit dirtyUnit = parseInlineJava(
            "cn/bugstack/ai/SyntheticDirtyLogging.java",
            """
            package cn.bugstack.ai;
            import java.util.function.Consumer;
            public class SyntheticDirtyLogging {
                void bad(Throwable ex) {
                    System.out.println("leak");
                    System.err.print("err");
                    ex.printStackTrace();
                    ex.printStackTrace(System.err);
                    Consumer<String> ref = System.out::println;
                }
            }
            """
        );
        assertEquals(5, findForbiddenConsoleOrStackTraceUsages(dirtyUnit).size(), "应精确捕获全部 5 处违规输出与堆栈打印");
    }

    @Test
    void zeroVHtmlDirectiveAcrossFrontendSources() throws IOException {
        Path frontendSrc = repoRoot.resolve("frontend").resolve("src");
        assertTrue(Files.isDirectory(frontendSrc), "缺少前端源码目录: " + frontendSrc);

        List<Path> frontendFiles;
        try (var walk = Files.walk(frontendSrc)) {
            frontendFiles = walk
                .filter(Files::isRegularFile)
                .filter(ArchitectureFitnessTest::isFrontendTemplateOrScriptFile)
                .sorted(Comparator.comparing(Path::toString))
                .toList();
        }
        assertTrue(frontendFiles.size() >= 50, "frontend/src 模板与脚本源码文件数异常偏低: " + frontendFiles.size());

        List<String> violations = new ArrayList<>();
        for (Path file : frontendFiles) {
            String content = Files.readString(file, StandardCharsets.UTF_8);
            if (containsVHtmlDirective(content)) {
                String rel = repoRoot.relativize(file).toString().replace('\\', '/');
                violations.add(rel + " 出现禁止的 v-html 指令");
            }
        }
        assertTrue(violations.isEmpty(), () -> "frontend/src 严禁使用 v-html 以防 DOM XSS:\n" + String.join("\n", violations));

        // 反向与抗误报自检：覆盖 v-html= / v-html 空格 / :v-html / v-bind:v-html / 多行 HTML / JS 模板字面量，并排除相似标识符误报
        assertTrue(containsVHtmlDirective("<div v-html=\"userInput\"></div>"), "应准确捕获标准 v-html= 指令");
        assertTrue(containsVHtmlDirective("<div V-HTML=\"payload\"></div>"), "应准确捕获大写 V-HTML 变体");
        assertTrue(containsVHtmlDirective("<div v-html = \"payload\"></div>"), "应准确捕获等号前带空格的 v-html 指令");
        assertTrue(containsVHtmlDirective("<div v-html ></div>"), "应准确捕获无等号 v-html 空格形式");
        assertTrue(containsVHtmlDirective("<div :v-html=\"payload\"></div>"), "应准确捕获 :v-html 绑定变体");
        assertTrue(containsVHtmlDirective("<div v-bind:v-html=\"payload\"></div>"), "应准确捕获 v-bind:v-html 绑定变体");
        assertTrue(containsVHtmlDirective("<section\n  class=\"card\"\n  v-html=\"rawHtml\"\n></section>"), "应准确捕获多行 HTML 模板中的 v-html");
        assertTrue(containsVHtmlDirective("export default { template: `<div class=\"x\"\n  v-html=\"msg\"></div>` };"), "应准确捕获 JS 模板字面量中的 v-html");
        assertFalse(containsVHtmlDirective("<div>{{ safeText }}</div>"), "安全插值模板不应误报");
        assertFalse(containsVHtmlDirective("<div class=\"nav-html\"></div>"), "包含 nav-html 子串的类名不应误报");
        assertFalse(containsVHtmlDirective("<div data-v-html=\"safe\"></div>"), "自定义 data-v-html 属性不应误报");
        assertFalse(containsVHtmlDirective("<div class=\"v-html-safe\"></div>"), "v-html-safe 样式类名不应误报");
        assertFalse(containsVHtmlDirective("const label = 'csv-html-export';"), "普通字符串 csv-html-export 不应误报");
    }

    @Test
    void aiGatewaysAndTransportCollaboratorsNeverDeclareTransactional() throws Exception {
        List<Class<?>> gatewayClasses = productionClasses
            .stream()
            .filter(c -> c.getName().startsWith(GATEWAY_PACKAGE_PREFIX))
            .filter(c -> !c.isMemberClass() && !c.isSynthetic())
            .sorted(Comparator.comparing(Class::getName))
            .toList();
        assertTrue(gatewayClasses.size() >= 6, "infrastructure.gateway 包扫描到的生产类数量异常偏低: " + gatewayClasses.size());
        Set<String> gatewayNames = gatewayClasses.stream().map(Class::getName).collect(Collectors.toSet());
        assertTrue(
            gatewayNames.contains("cn.bugstack.ai.infrastructure.gateway.AiGatewayService"),
            "infrastructure.gateway 扫描未覆盖核心 AI 网关类: " + gatewayNames
        );

        List<String> violations = new ArrayList<>();
        for (Class<?> target : gatewayClasses) {
            collectReflectionTransactionalViolations(target, violations);
            assertNotNull(sourceUnitsByFqn.get(target.getName()), "未找到网关/传输协作者源码 AST: " + target.getName());
        }
        List<ParsedCompilationUnit> gatewayUnits = productionUnits
            .stream()
            .filter(unit ->
                unit
                    .classes()
                    .stream()
                    .anyMatch(cls -> cls.fqn().startsWith(GATEWAY_PACKAGE_PREFIX))
            )
            .toList();
        assertTrue(gatewayUnits.size() >= 6, "infrastructure.gateway 源码 AST 文件数异常偏低: " + gatewayUnits.size());
        for (ParsedCompilationUnit unit : gatewayUnits) {
            violations.addAll(findSourceTransactionalAnnotations(unit));
        }
        assertTrue(violations.isEmpty(), () -> "infrastructure.gateway 包下全部生产类禁止声明任何 @Transactional:\n" + String.join("\n", violations));

        // 反向与抗误报 AST 自检：验证类级、构造器、方法（含全限定 Spring/Jakarta）与嵌套类声明均会被捕获，且普通注解属性不误报
        ParsedCompilationUnit dirtyUnit = parseInlineJava(
            "DirtyAiGateway.java",
            """
            package cn.bugstack.ai.infrastructure.gateway;

            @Transactional
            @SuppressWarnings("nonTransactional")
            class DirtyAiGateway {
                @Transactional
                DirtyAiGateway() {}

                @org.springframework.transaction.annotation.Transactional
                void callSpringTx() {}

                @jakarta.transaction.Transactional
                void callJakartaTx() {}

                @Deprecated
                void safeMethod() {}

                static class NestedTransport {
                    @Transactional
                    void nestedTx() {}
                }
            }
            """
        );
        assertEquals(5, findSourceTransactionalAnnotations(dirtyUnit).size(), "应精确捕获类级、构造器、方法与嵌套类全部 5 处 @Transactional 违规");
    }

    @Test
    void singleRedisConvergenceEnforcesUnifiedClientAndEvictionProtection() throws Exception {
        List<String> violations = new ArrayList<>();

        for (ParsedCompilationUnit unit : productionUnits) {
            if (unit.relativePath().endsWith("/RedisClients.java")) {
                continue;
            }
            List<String> legacyDualCalls = findLegacyDualRedisClientInvocations(unit);
            if (!legacyDualCalls.isEmpty()) {
                violations.add(unit.relativePath() + " 仍残留旧双 Redis 客户端方法调用（应统一使用 RedisClients#client）: " + legacyDualCalls);
            }
        }

        List<Path> pythonAppFiles = listPythonAppFiles();
        assertTrue(pythonAppFiles.size() >= 20, "ai-service/app Python 源码文件数异常偏低: " + pythonAppFiles.size());
        for (Path pyFile : pythonAppFiles) {
            String content = Files.readString(pyFile, StandardCharsets.UTF_8);
            if (PYTHON_FORBIDDEN_SECURITY_REDIS_PATTERN.matcher(content).find()) {
                String rel = repoRoot.relativize(pyFile).toString().replace('\\', '/');
                violations.add(rel + " 违反 ADR-026 单 Redis 收敛红线：仍残留 redis-security 或 AI_REDIS_SECURITY_URL");
            }
        }

        Path composeFile = repoRoot.resolve("compose.yml");
        assertTrue(Files.isRegularFile(composeFile), "缺少 compose.yml: " + composeFile);
        violations.addAll(findComposeSingleRedisViolations(Files.readString(composeFile, StandardCharsets.UTF_8)));

        assertTrue(violations.isEmpty(), () -> "ADR-026 单 Redis 收敛与防驱逐门禁失败:\n" + String.join("\n", violations));

        // 反向与抗误报自检：拦截生产代码残留 redis.cache()/redis.security()，放行 redis.client()；拦截 compose 缺少 volatile-lfu 或残留双实例/ai-data
        ParsedCompilationUnit badLegacyCaller = parseInlineJava(
            "cn/bugstack/ai/infrastructure/redis/SyntheticLegacyDualCaller.java",
            """
            package cn.bugstack.ai.infrastructure.redis;
            import java.util.function.Function;
            class SyntheticLegacyDualCaller {
                void legacy(RedisClients redis) {
                    redis.cache();
                    redis.security();
                    Function<RedisClients, Object> ref = RedisClients::cache;
                }
            }
            """
        );
        assertEquals(3, findLegacyDualRedisClientInvocations(badLegacyCaller).size(), "应准确拦截旧双 Redis 方法调用与方法引用");

        ParsedCompilationUnit cleanSingleCaller = parseInlineJava(
            "cn/bugstack/ai/infrastructure/redis/SyntheticCleanSingleCaller.java",
            """
            package cn.bugstack.ai.infrastructure.redis;
            class SyntheticCleanSingleCaller {
                void unified(RedisClients redis) {
                    redis.client();
                }
            }
            """
        );
        assertTrue(findLegacyDualRedisClientInvocations(cleanSingleCaller).isEmpty(), "调用统一 redis.client() 不应误报");

        String dirtyCompose = """
        services:
          redis-security:
            image: redis:7.4.2-alpine
          ai:
            volumes:
              - ai-data:/app/var
            environment:
              AI_REDIS_URL: redis://redis-security:6379
        """;
        assertFalse(findComposeSingleRedisViolations(dirtyCompose).isEmpty(), "compose.yml 残留双 Redis 或 ai-data 卷必须被拦截");
    }

    @Test
    void noNewHandRolledInfrastructureProtocols() throws IOException {
        List<String> violations = new ArrayList<>();
        List<Path> pythonAppFiles = listPythonAppFiles();
        assertTrue(pythonAppFiles.size() >= 20, "ai-service/app Python 源码文件数异常偏低: " + pythonAppFiles.size());

        for (Path pyFile : pythonAppFiles) {
            String rel = repoRoot.relativize(pyFile).toString().replace('\\', '/');
            String content = Files.readString(pyFile, StandardCharsets.UTF_8);
            violations.addAll(findHandRolledInfrastructureViolations(rel, content));
        }

        int scannedJava = 0;
        for (ParsedCompilationUnit unit : productionUnits) {
            scannedJava++;
            Path javaFile = repoRoot.resolve(unit.relativePath());
            String content = Files.readString(javaFile, StandardCharsets.UTF_8);
            violations.addAll(findHandRolledInfrastructureViolations(unit.relativePath(), content));
        }
        assertTrue(scannedJava >= 300, "生产 Java 源码扫描数异常偏低: " + scannedJava);
        assertTrue(violations.isEmpty(), () -> "禁止新增自研基础设施协议/监控文本/熔断状态机:\n" + String.join("\n", violations));

        // 反向与抗误报自检：新增文件手写 RESP2、Prometheus 文本或 HALF_OPEN 状态机均须拦截，标准库用法不误报
        assertFalse(
            findHandRolledInfrastructureViolations("ai-service/app/new_redis_client.py", "payload = f'*{len(parts)}\\r\\n'").isEmpty(),
            "新增 Python 手写 RESP2 帧编码必须被拦截"
        );
        assertFalse(
            findHandRolledInfrastructureViolations("ai-service/app/new_metrics.py", "lines.append('# HELP demo_total count')").isEmpty(),
            "新增 Python 手拼 Prometheus # HELP 文本必须被拦截"
        );
        assertFalse(
            findHandRolledInfrastructureViolations(
                "campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/NewMetrics.java",
                "sb.append(\"# TYPE custom_metric counter\\n\");"
            ).isEmpty(),
            "新增 Java 手拼 Prometheus # TYPE 文本必须被拦截"
        );
        assertFalse(
            findHandRolledInfrastructureViolations(
                "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/NewBreaker.java",
                "enum State { CLOSED, OPEN, HALF_OPEN }"
            ).isEmpty(),
            "新增 Java 自研熔断状态机必须被拦截"
        );
        assertTrue(
            findHandRolledInfrastructureViolations("ai-service/app/clean_client.py", "import redis\nclient = redis.Redis.from_url(url)").isEmpty(),
            "使用成熟客户端库不应触发误报"
        );
    }

    @Test
    void merchantEndpointsAndRealtimeSubscriptionsEnforcePermissions() throws IOException {
        List<HttpEndpoint> merchantEndpoints = discoverNonPublicMerchantEndpoints();
        assertTrue(merchantEndpoints.size() >= 25, "扫描到的非公开 /api/v1/merchants/** 端点数量异常偏低: " + merchantEndpoints.size());

        List<String> violations = new ArrayList<>();
        for (HttpEndpoint endpoint : merchantEndpoints) {
            boolean acceptsPrincipal = Arrays.asList(endpoint.method().getParameterTypes()).contains(Principal.class);
            if (!acceptsPrincipal) {
                violations.add(endpoint.describe() + " 未声明 java.security.Principal 参数");
            }
            ParsedSourceClass controllerSource = sourceClassesByFqn.get(endpoint.owner().getName());
            if (controllerSource == null) {
                violations.add(endpoint.describe() + " 缺少对应源码 AST");
                continue;
            }
            List<MethodTree> matchingTrees = controllerSource.methodsByName(endpoint.method().getName(), endpoint.method().getParameterCount());
            if (matchingTrees.isEmpty()) {
                violations.add(endpoint.describe() + " 未能在源码中定位方法 AST");
                continue;
            }
            for (MethodTree tree : matchingTrees) {
                if (!callsTrustedActorExtraction(controllerSource, tree, new HashSet<>())) {
                    violations.add(endpoint.describe() + " 未调用 RequestInputs.actor(principal) 提取可信身份");
                }
            }
        }

        Path registryPath = repoRoot.resolve(REALTIME_SUBSCRIPTION_REGISTRY_PATH);
        assertTrue(Files.isRegularFile(registryPath), "缺少实时 SSE 订阅注册表源码: " + registryPath);
        String registrySource = Files.readString(registryPath, StandardCharsets.UTF_8);
        if (!hasFineGrainedRealtimeMerchantPermissionCheck(registrySource)) {
            violations.add(
                REALTIME_SUBSCRIPTION_REGISTRY_PATH +
                    " 仍仅靠 ACTIVE 成员身份放行商户实时事件，缺少细粒度权限校验逻辑（需引用 MerchantPermissions 或商户权限集合校验）"
            );
        }

        assertTrue(violations.isEmpty(), () -> "非公开商户接口与实时 SSE 权限门禁失败:\n" + String.join("\n", violations));

        // 反向与抗误报自检：仅靠 ACTIVE 状态且仅在注释中提及 MerchantPermissions 必须拦截，真实权限集合校验应放行
        String legacyOnlyActive = """
        class RealtimeSubscriptionRegistry {
            // MerchantPermissions 注释不能冒充真实权限校验
            boolean allow(Membership m) {
                return m != null && "ACTIVE".equals(m.status());
            }
        }
        """;
        assertFalse(hasFineGrainedRealtimeMerchantPermissionCheck(legacyOnlyActive), "仅靠 ACTIVE 状态与注释放行必须被拦截");

        String guardedWithPermissions = """
        class RealtimeSubscriptionRegistry {
            boolean allow(WorkspaceSnapshot ws, String merchantId) {
                Set<String> perms = ws.merchantPermissions().getOrDefault(merchantId, Set.of());
                return perms.contains(MerchantPermissions.ORDER_READ);
            }
        }
        """;
        assertTrue(hasFineGrainedRealtimeMerchantPermissionCheck(guardedWithPermissions), "显式校验 MerchantPermissions / merchantPermissions 应放行");
    }

    @Test
    void javaDomainAndCaseForbidColloquialNlpConstraintRegexesAndKeepLiveTradeVerification() throws IOException {
        Path removedSkuPolicy = repoRoot.resolve("campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/SkuConstraintPolicy.java");
        Path removedConstraintSet = repoRoot.resolve("campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/shoppingai/service/ConstraintSet.java");
        assertFalse(Files.exists(removedSkuPolicy), "ADR-02: SkuConstraintPolicy.java 必须保持物理删除，禁止回流 Java 侧规格正则");
        assertFalse(Files.exists(removedConstraintSet), "ADR-02: ConstraintSet.java 必须保持物理删除，禁止回流 Java 侧口语预算/数量正则");

        Pattern forbiddenNlpConstraintRegex = Pattern.compile("不要推荐\\|不想要|规格为\\|规格是|二三十|十二三|预算不变\\|原预算");
        List<String> violations = new ArrayList<>();
        for (String module : List.of("campus-shopping-domain", "campus-shopping-case")) {
            Path srcRoot = repoRoot.resolve(module).resolve("src/main/java");
            try (var walk = Files.walk(srcRoot)) {
                for (Path file : walk.filter(p -> p.toString().endsWith(".java")).toList()) {
                    String src = stripJavaComments(Files.readString(file, StandardCharsets.UTF_8));
                    if (forbiddenNlpConstraintRegex.matcher(src).find()) {
                        violations.add(repoRoot.relativize(file) + " 违反 ADR-02：在 Java 领域/用例层引入中文口语商品约束正则");
                    }
                }
            }
        }
        assertTrue(violations.isEmpty(), () -> String.join("\n", violations));

        String confirmSrc = Files.readString(
            repoRoot.resolve("campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/impl/ProposalConfirmationCaseImpl.java"),
            StandardCharsets.UTF_8
        );
        assertTrue(
            confirmSrc.contains("saleOffersForUpdate") &&
                confirmSrc.contains("stocksForConfirmation") &&
                confirmSrc.contains("requireActiveForNewTrade") &&
                confirmSrc.contains("quoteVersion"),
            "ADR-02: ProposalConfirmationCaseImpl 必须持续保留实时 MySQL 报价、库存锁、商户营业与 quoteVersion 复验"
        );
    }

    @Test
    void displayCacheAndRealtimeStaySlimWithoutJvmL1OrReplayBuffer() throws IOException {
        Path displayCachePath = repoRoot.resolve("campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/DisplayCache.java");
        String displayCacheSrc = Files.readString(displayCachePath, StandardCharsets.UTF_8);
        assertFalse(displayCacheSrc.contains("evictEpochs"), "ADR-03: DisplayCache 不得回退引入 256 分片 L1 纪元");
        assertFalse(displayCacheSrc.contains("FlightHandle"), "ADR-03: DisplayCache 不得回退引入进程内单飞状态");
        assertFalse(displayCacheSrc.contains("l1Cache"), "ADR-03: DisplayCache 必须保持纯 Redisson L2，不得回退引入进程内 L1");

        Path removedWriter = repoRoot.resolve("campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/RealtimeEventFrameWriter.java");
        assertFalse(Files.exists(removedWriter), "ADR-04: RealtimeEventFrameWriter 必须保持删除状态");
        String registrySrc = Files.readString(repoRoot.resolve(REALTIME_SUBSCRIPTION_REGISTRY_PATH), StandardCharsets.UTF_8);
        assertFalse(registrySrc.contains("channelBuffers"), "ADR-04: RealtimeSubscriptionRegistry 不得回退引入 JVM 环形重放缓冲");
        assertFalse(registrySrc.contains("BufferedEvent"), "ADR-04: RealtimeSubscriptionRegistry 不得回退引入服务端事件重放");
    }

    @Test
    void unusedAgentRuntimeSubsystemStaysPhysicallyRemoved() throws IOException {
        List<String> removedArtifacts = List.of(
            "ai-service/app/runtime_bridge.py",
            "ai-service/app/agent_runtime.py",
            "ai-service/app/agent_provider.py",
            "campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/gateway/AgentRuntimeGateway.java",
            "campus-shopping-case/src/main/java/cn/bugstack/ai/cases/agent/impl/AgentRuntimeCaseImpl.java"
        );
        for (String rel : removedArtifacts) {
            assertFalse(Files.exists(repoRoot.resolve(rel)), "未接入产品的 Agent v1.1 平行子系统应保持物理删除: " + rel);
        }
        String mainSrc = Files.readString(repoRoot.resolve(AI_SERVICE_MAIN_PATH), StandardCharsets.UTF_8);
        assertFalse(mainSrc.contains("/internal/v1/agent/runtime/turn"), "ADR-05: main.py 不得回退暴露 /internal/v1/agent/runtime/turn 桥接路由");
    }

    @Test
    void aiStreamingProtocolContractStaysAlignedAcrossStack() throws IOException {
        List<String> requiredFiles = List.of(
            AI_STREAMING_DOC_PATH,
            AI_SSE_PARSER_PATH,
            AI_STREAM_ENDPOINT_PATH,
            FRONTEND_GUIDE_CONVERSATION_PATH,
            AI_SERVICE_MAIN_PATH
        );
        List<String> violations = new ArrayList<>();
        for (String relativePath : requiredFiles) {
            Path filePath = repoRoot.resolve(relativePath);
            assertTrue(Files.isRegularFile(filePath), "缺少 AI SSE 协议关键文件: " + relativePath);
            String content = Files.readString(filePath, StandardCharsets.UTF_8);
            List<String> missing = findMissingStreamingProtocolTokens(relativePath, content);
            if (!missing.isEmpty()) {
                violations.add(relativePath + " 缺少 AI SSE 关键协议事件/标记: " + missing);
            }
        }

        // 流式脱敏红线：确认 SSE 出口仍仅允许白名单错误码，解析器遇 failed 事件立即中止
        String endpointSource = Files.readString(repoRoot.resolve(AI_STREAM_ENDPOINT_PATH), StandardCharsets.UTF_8);
        boolean hasControlledErrorSender = endpointSource.contains("sendError(") || endpointSource.contains("errorEnvelope(");
        if (
            !endpointSource.contains("SAFE_ERROR_CODES") ||
            !endpointSource.contains("sanitizeErrorCode") ||
            !endpointSource.contains("sanitizeConversationId") ||
            !hasControlledErrorSender
        ) {
            violations.add(
                AI_STREAM_ENDPOINT_PATH + " 缺少受控错误码白名单脱敏信封（SAFE_ERROR_CODES / sanitizeErrorCode / sanitizeConversationId / sendError）"
            );
        }
        String parserSource = Files.readString(repoRoot.resolve(AI_SSE_PARSER_PATH), StandardCharsets.UTF_8);
        if (!parserSource.contains("\"failed\"")) {
            violations.add(AI_SSE_PARSER_PATH + " 缺少下游 failed 事件快速中止与脱敏边界");
        }

        // Agent v5 SSE v3 六事件协议跨三端对齐门禁：thought_delta / tool_call / tool_result / artifact_locked / answer_delta / done
        Path agentLoopPath = repoRoot.resolve(AI_SERVICE_AGENT_LOOP_PATH);
        Path agentEventVoPath = repoRoot.resolve(AI_AGENT_STREAM_EVENT_VO_PATH);
        assertTrue(Files.isRegularFile(agentLoopPath), "缺少 Agent v5 Python 循环文件: " + AI_SERVICE_AGENT_LOOP_PATH);
        assertTrue(Files.isRegularFile(agentEventVoPath), "缺少 Agent v5 SSE 事件值对象: " + AI_AGENT_STREAM_EVENT_VO_PATH);

        String pythonMainSource = Files.readString(repoRoot.resolve(AI_SERVICE_MAIN_PATH), StandardCharsets.UTF_8);
        String pythonLoopSource = Files.readString(agentLoopPath, StandardCharsets.UTF_8);
        List<String> missingPythonV3 = findMissingQuotedEvents(pythonLoopSource + "\n" + pythonMainSource, AI_SSE_V3_REQUIRED_EVENTS, true);
        if (!missingPythonV3.isEmpty()) {
            violations.add(AI_SERVICE_AGENT_LOOP_PATH + " + " + AI_SERVICE_MAIN_PATH + " 缺少 SSE v3 协议事件: " + missingPythonV3);
        }
        if (!pythonMainSource.contains("\"failed\"")) {
            violations.add(AI_SERVICE_MAIN_PATH + " 缺少 /v1/agent/stream 下游 failed 错误收敛事件");
        }

        String javaEventVoSource = Files.readString(agentEventVoPath, StandardCharsets.UTF_8);
        List<String> missingJavaVoV3 = findMissingQuotedEvents(javaEventVoSource, AI_SSE_V3_REQUIRED_EVENTS, false);
        if (!missingJavaVoV3.isEmpty()) {
            violations.add(AI_AGENT_STREAM_EVENT_VO_PATH + " 缺少 SSE v3 协议事件常量: " + missingJavaVoV3);
        }
        if (!parserSource.contains("readAgentSse(") || !parserSource.contains("\"done\"") || !parserSource.contains("eventConsumer.accept(")) {
            violations.add(AI_SSE_PARSER_PATH + " 缺少 readAgentSse 对 SSE v3 事件消费与 done 终结处理");
        }
        if (
            !endpointSource.contains("supportsAgentV5") ||
            !endpointSource.contains("chatAgentStream") ||
            !endpointSource.contains("\"AGENT_V5\"") ||
            !endpointSource.contains("\"done\"")
        ) {
            violations.add(AI_STREAM_ENDPOINT_PATH + " 缺少 Agent v5 SSE v3 透传与 done 终结帧");
        }

        String frontendGuideSource = Files.readString(repoRoot.resolve(FRONTEND_GUIDE_CONVERSATION_PATH), StandardCharsets.UTF_8);
        List<String> missingFrontendV3 = findMissingQuotedEvents(frontendGuideSource, AI_SSE_V3_REQUIRED_EVENTS, true);
        if (!missingFrontendV3.isEmpty()) {
            violations.add(FRONTEND_GUIDE_CONVERSATION_PATH + " 缺少 SSE v3 协议事件监听: " + missingFrontendV3);
        }

        assertTrue(violations.isEmpty(), () -> "跨三端 AI SSE 协议一致性与脱敏契约门禁失败:\n" + String.join("\n", violations));

        // 反向与抗误报自检：方法名 resetEvent() 不能冒充 "reset" 协议字面量；支持引号事件与 JS 载荷属性
        String javaMissingReset = "case \"proposal_preview\" -> {} case \"delta\" -> {} case \"completed\" -> {} void resetEvent() {}";
        assertEquals(
            List.of("reset"),
            findMissingStreamingProtocolTokens(AI_SSE_PARSER_PATH, javaMissingReset),
            "Java 解析器仅有 resetEvent() 方法名而缺少 \"reset\" 字面量必须被拦截"
        );
        String docMissingPreview = "- `reset`\n- `delta`\n- `completed`\n";
        assertEquals(
            List.of("proposal_preview"),
            findMissingStreamingProtocolTokens(AI_STREAMING_DOC_PATH, docMissingPreview),
            "streaming.md 缺少 proposal_preview 文档契约必须被拦截"
        );
        String jsAlignedWithField =
            "if (event === 'proposal_preview') {} else if (event === 'delta') { if (safeData?.reset) {} } else if (event === 'completed') {}";
        assertTrue(findMissingStreamingProtocolTokens(FRONTEND_GUIDE_CONVERSATION_PATH, jsAlignedWithField).isEmpty(), "前端包含完整事件与 reset 处理应放行");
        assertEquals(
            List.of("tool_call", "tool_result", "artifact_locked", "answer_delta", "done"),
            findMissingQuotedEvents("emit('thought_delta', {})", AI_SSE_V3_REQUIRED_EVENTS, true),
            "Python/前端 SSE v3 缺失事件必须被精确检出"
        );
        assertEquals(
            List.of("done"),
            findMissingQuotedEvents("\"thought_delta\" \"tool_call\" \"tool_result\" \"artifact_locked\" \"answer_delta\"", AI_SSE_V3_REQUIRED_EVENTS, false),
            "Java SSE v3 常量缺失 done 必须被检出"
        );
    }

    private static List<Path> listPythonAppFiles() throws IOException {
        Path pythonAppDir = repoRoot.resolve("ai-service").resolve("app");
        assertTrue(Files.isDirectory(pythonAppDir), "缺少 ai-service/app 源码目录: " + pythonAppDir);
        try (var walk = Files.walk(pythonAppDir)) {
            return walk
                .filter(Files::isRegularFile)
                .filter(p -> p.getFileName().toString().endsWith(".py"))
                .filter(p -> !p.toString().contains("__pycache__"))
                .sorted(Comparator.comparing(Path::toString))
                .toList();
        }
    }

    private static List<String> findLegacyDualRedisClientInvocations(ParsedCompilationUnit unit) {
        List<String> hits = new ArrayList<>();
        Set<String> legacyMethods = Set.of("cache", "security");
        Set<String> redisReceivers = Set.of("redis", "clients", "redisClients");
        new TreeScanner<Void, Void>() {
            @Override
            public Void visitMethodInvocation(MethodInvocationTree node, Void unused) {
                ExpressionTree select = node.getMethodSelect();
                if (
                    select instanceof MemberSelectTree memberSelect &&
                    legacyMethods.contains(memberSelect.getIdentifier().toString()) &&
                    node.getArguments().isEmpty() &&
                    redisReceivers.contains(memberSelect.getExpression().toString())
                ) {
                    hits.add(memberSelect.getExpression() + "." + memberSelect.getIdentifier() + "()");
                }
                return super.visitMethodInvocation(node, unused);
            }

            @Override
            public Void visitMemberReference(MemberReferenceTree node, Void unused) {
                String qualifier = node.getQualifierExpression().toString();
                if (
                    legacyMethods.contains(node.getName().toString()) &&
                    ("RedisClients".equals(qualifier) || "cn.bugstack.ai.infrastructure.redis.RedisClients".equals(qualifier))
                ) {
                    hits.add(qualifier + "::" + node.getName());
                }
                return super.visitMemberReference(node, unused);
            }
        }.scan(unit.tree(), null);
        return hits;
    }

    private static List<String> findComposeSingleRedisViolations(String composeContent) {
        List<String> violations = new ArrayList<>();
        if (
            Pattern.compile("(?i)\\b(?:redis-security|redis-cache|AI_REDIS_SECURITY_URL|REDIS_SECURITY_ADDRESS|REDIS_CACHE_ADDRESS|ai-data)\\b")
                .matcher(composeContent)
                .find()
        ) {
            violations.add("compose.yml 严禁残留旧双 Redis 服务/变量（redis-security/redis-cache）或 SQLite 卷（ai-data）");
        }
        String redisBlock = extractComposeServiceBlock(composeContent, "redis");
        if (redisBlock.isBlank()) {
            violations.add("compose.yml 缺少统一单实例 services.redis 定义");
            return violations;
        }
        for (String requiredFlag : List.of("--maxmemory 256mb", "--maxmemory-policy volatile-lfu", "--appendonly yes", "--appendfsync everysec")) {
            if (!redisBlock.contains(requiredFlag)) {
                violations.add("compose.yml services.redis 缺少 ADR-026 防驱逐安全参数: " + requiredFlag);
            }
        }
        String aiBlock = extractComposeServiceBlock(composeContent, "ai");
        if (aiBlock.isBlank() || !aiBlock.contains("redis://redis:6379")) {
            violations.add("compose.yml services.ai 必须指向单一 redis://redis:6379 实例");
        }
        return violations;
    }

    private static String extractComposeServiceBlock(String composeContent, String serviceName) {
        List<String> lines = composeContent.lines().toList();
        boolean inServices = false;
        boolean inTarget = false;
        StringBuilder block = new StringBuilder();
        String targetHeader = "  " + serviceName + ":";
        for (String line : lines) {
            if (!inServices) {
                if (line.equals("services:")) {
                    inServices = true;
                }
                continue;
            }
            if (!inTarget) {
                if (!line.isEmpty() && !Character.isWhitespace(line.charAt(0)) && !line.startsWith("#")) {
                    break;
                }
                if (line.equals(targetHeader) || line.startsWith(targetHeader + " ")) {
                    inTarget = true;
                    block.append(line).append('\n');
                }
                continue;
            }
            if (!line.isBlank() && !line.trim().startsWith("#")) {
                int indent = 0;
                while (indent < line.length() && line.charAt(indent) == ' ') {
                    indent++;
                }
                if (indent <= 2) {
                    break;
                }
            }
            block.append(line).append('\n');
        }
        return block.toString();
    }

    private static List<String> findHandRolledInfrastructureViolations(String relativePath, String content) {
        List<String> violations = new ArrayList<>();
        if (!PHASE1_LEGACY_RESP2_FILES.contains(relativePath) && HAND_ROLLED_RESP2_PATTERN.matcher(content).find()) {
            violations.add(relativePath + " 疑似新增手写 RESP2 字节协议编解码（请复用成熟 Redis 客户端）");
        }
        if (!PHASE1_LEGACY_PROMETHEUS_TEXT_FILES.contains(relativePath) && HAND_ROLLED_PROMETHEUS_TEXT_PATTERN.matcher(content).find()) {
            violations.add(relativePath + " 疑似新增手拼 Prometheus # HELP/# TYPE 暴露文本（请复用 Micrometer / prometheus_client）");
        }
        if (
            !PHASE1_LEGACY_CIRCUIT_BREAKER_FILES.contains(relativePath) &&
            HALF_OPEN_TOKEN_PATTERN.matcher(content).find() &&
            OPEN_OR_CLOSED_TOKEN_PATTERN.matcher(content).find()
        ) {
            violations.add(relativePath + " 疑似新增自研熔断器状态机（HALF_OPEN/OPEN/CLOSED，请复用 Resilience4j 等成熟组件）");
        }
        return violations;
    }

    private static boolean hasFineGrainedRealtimeMerchantPermissionCheck(String source) {
        if (source == null || source.isBlank()) {
            return false;
        }
        String codeOnly = stripJavaComments(source);
        return REALTIME_PERMISSION_CHECK_PATTERN.matcher(codeOnly).find();
    }

    private static String stripJavaComments(String source) {
        StringBuilder out = new StringBuilder(source.length());
        int n = source.length();
        boolean inSingle = false;
        boolean inDouble = false;
        boolean inTextBlock = false;
        boolean inLineComment = false;
        boolean inBlockComment = false;
        for (int i = 0; i < n; i++) {
            char c = source.charAt(i);
            char next = i + 1 < n ? source.charAt(i + 1) : '\0';
            char next2 = i + 2 < n ? source.charAt(i + 2) : '\0';
            if (inLineComment) {
                if (c == '\n') {
                    inLineComment = false;
                    out.append(c);
                }
                continue;
            }
            if (inBlockComment) {
                if (c == '*' && next == '/') {
                    inBlockComment = false;
                    i++;
                }
                continue;
            }
            if (inTextBlock) {
                if (c == '\\' && i + 1 < n) {
                    out.append(c).append(next);
                    i++;
                } else if (c == '"' && next == '"' && next2 == '"') {
                    out.append("\"\"\"");
                    i += 2;
                    inTextBlock = false;
                } else {
                    out.append(c);
                }
                continue;
            }
            if (inSingle) {
                out.append(c);
                if (c == '\\' && i + 1 < n) {
                    out.append(next);
                    i++;
                } else if (c == '\'') {
                    inSingle = false;
                }
                continue;
            }
            if (inDouble) {
                out.append(c);
                if (c == '\\' && i + 1 < n) {
                    out.append(next);
                    i++;
                } else if (c == '"') {
                    inDouble = false;
                }
                continue;
            }
            if (c == '/' && next == '/') {
                inLineComment = true;
                i++;
                continue;
            }
            if (c == '/' && next == '*') {
                inBlockComment = true;
                i++;
                continue;
            }
            if (c == '"' && next == '"' && next2 == '"') {
                inTextBlock = true;
                out.append("\"\"\"");
                i += 2;
                continue;
            }
            if (c == '\'') {
                inSingle = true;
            } else if (c == '"') {
                inDouble = true;
            }
            out.append(c);
        }
        return out.toString();
    }

    private static List<String> findMissingStreamingProtocolTokens(String relativePath, String content) {
        List<String> missing = new ArrayList<>();
        boolean isMarkdown = relativePath.endsWith(".md");
        boolean isJava = relativePath.endsWith(".java");
        boolean isJs = relativePath.endsWith(".js");
        for (String event : AI_STREAMING_REQUIRED_EVENTS) {
            String quoted = Pattern.quote(event);
            Pattern pattern;
            if (isMarkdown) {
                pattern = Pattern.compile("(?:\"|'|`)" + quoted + "(?:\"|'|`)");
            } else if (isJava) {
                pattern = Pattern.compile("\"" + quoted + "\"");
            } else if (isJs && "reset".equals(event)) {
                pattern = Pattern.compile("(?:\"|')reset(?:\"|')|(?:safeData|safePayload|data|payload)\\??\\.reset\\b");
            } else {
                pattern = Pattern.compile("(?:\"|')" + quoted + "(?:\"|')");
            }
            if (!pattern.matcher(content).find()) {
                missing.add(event);
            }
        }
        return missing;
    }

    private static List<String> findMissingQuotedEvents(String content, List<String> requiredEvents, boolean allowSingleQuotes) {
        List<String> missing = new ArrayList<>();
        for (String event : requiredEvents) {
            String quoted = Pattern.quote(event);
            Pattern pattern = allowSingleQuotes ? Pattern.compile("(?:\"|')" + quoted + "(?:\"|')") : Pattern.compile("\"" + quoted + "\"");
            if (!pattern.matcher(content).find()) {
                missing.add(event);
            }
        }
        return missing;
    }

    private static List<HttpEndpoint> discoverNonPublicMerchantEndpoints() {
        List<HttpEndpoint> endpoints = new ArrayList<>();
        for (Class<?> clazz : productionClasses) {
            if (clazz.isInterface() || clazz.isAnnotation()) {
                continue;
            }
            List<String> classPrefixes = extractClassMappingPaths(clazz);
            for (Method method : clazz.getDeclaredMethods()) {
                if (method.isSynthetic()) {
                    continue;
                }
                List<HttpMapping> methodMappings = extractMethodMappings(method);
                for (HttpMapping mapping : methodMappings) {
                    for (String prefix : classPrefixes) {
                        for (String subPath : mapping.paths()) {
                            String fullPath = joinHttpPaths(prefix, subPath);
                            boolean isMerchantPath = fullPath.startsWith("/api/v1/merchants/") || fullPath.startsWith("/merchants/");
                            boolean isPublicMerchantPath =
                                "/api/v1/merchants/public".equals(fullPath) ||
                                fullPath.startsWith("/api/v1/merchants/public/") ||
                                "/merchants/public".equals(fullPath) ||
                                fullPath.startsWith("/merchants/public/");
                            if (isMerchantPath && !isPublicMerchantPath) {
                                endpoints.add(new HttpEndpoint(clazz, method, mapping.httpVerb(), fullPath));
                            }
                        }
                    }
                }
            }
        }
        endpoints.sort(
            Comparator.comparing(HttpEndpoint::fullPath)
                .thenComparing(e -> e.owner().getName())
                .thenComparing(e -> e.method().getName())
        );
        return endpoints;
    }

    private static boolean isFrontendTemplateOrScriptFile(Path file) {
        String name = file.getFileName().toString().toLowerCase(Locale.ROOT);
        for (String ext : FRONTEND_TEMPLATE_SOURCE_EXTENSIONS) {
            if (name.endsWith(ext)) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsVHtmlDirective(String content) {
        return content != null && V_HTML_DIRECTIVE_PATTERN.matcher(content).find();
    }

    private static void collectReflectionTransactionalViolations(Class<?> target, List<String> violations) {
        String fqn = target.getName();
        if (hasAnyTransactionalAnnotation(target)) {
            violations.add(fqn + " 类级别声明了 @Transactional（违反 AI 长调用不持有数据库事务原则）");
        }
        for (Constructor<?> ctor : target.getDeclaredConstructors()) {
            if (!ctor.isSynthetic() && hasAnyTransactionalAnnotation(ctor)) {
                violations.add(fqn + "#<init> 声明了 @Transactional（违反 AI 长调用不持有数据库事务原则）");
            }
        }
        for (Method method : target.getDeclaredMethods()) {
            if (!method.isSynthetic() && hasAnyTransactionalAnnotation(method)) {
                violations.add(fqn + "#" + method.getName() + " 声明了 @Transactional（违反 AI 长调用不持有数据库事务原则）");
            }
        }
        for (Class<?> nested : target.getDeclaredClasses()) {
            collectReflectionTransactionalViolations(nested, violations);
        }
    }

    private static List<String> findSourceTransactionalAnnotations(ParsedCompilationUnit unit) {
        List<String> hits = new ArrayList<>();
        new TreeScanner<Void, String>() {
            @Override
            public Void visitClass(ClassTree node, String enclosingOwner) {
                String simple = node.getSimpleName().toString();
                String owner = enclosingOwner == null || enclosingOwner.isEmpty() ? simple : enclosingOwner + "$" + simple;
                for (AnnotationTree annotation : node.getModifiers().getAnnotations()) {
                    if (isTransactionalAnnotationType(annotation)) {
                        hits.add(unit.relativePath() + " (" + owner + ") 源码类级别声明了 " + annotation);
                    }
                }
                return super.visitClass(node, owner);
            }

            @Override
            public Void visitMethod(MethodTree node, String enclosingOwner) {
                String owner = enclosingOwner == null || enclosingOwner.isEmpty() ? unit.relativePath() : enclosingOwner;
                for (AnnotationTree annotation : node.getModifiers().getAnnotations()) {
                    if (isTransactionalAnnotationType(annotation)) {
                        hits.add(unit.relativePath() + " (" + owner + "#" + node.getName() + ") 源码声明了 " + annotation);
                    }
                }
                return super.visitMethod(node, enclosingOwner);
            }
        }.scan(unit.tree(), "");
        return hits;
    }

    private static boolean isTransactionalAnnotationType(AnnotationTree annotation) {
        String typeName = annotation.getAnnotationType().toString();
        return "Transactional".equals(typeName) || typeName.endsWith(".Transactional");
    }

    private static boolean hasAnyTransactionalAnnotation(AnnotatedElement element) {
        if (AnnotatedElementUtils.findMergedAnnotation(element, Transactional.class) != null) {
            return true;
        }
        return hasTransactionalMetaAnnotation(element, new HashSet<>());
    }

    private static boolean hasTransactionalMetaAnnotation(AnnotatedElement element, Set<Class<? extends Annotation>> visited) {
        for (Annotation annotation : element.getAnnotations()) {
            Class<? extends Annotation> annotationType = annotation.annotationType();
            if ("Transactional".equals(annotationType.getSimpleName())) {
                return true;
            }
            if (visited.add(annotationType) && !annotationType.getName().startsWith("java.lang.annotation.")) {
                if (hasTransactionalMetaAnnotation(annotationType, visited)) {
                    return true;
                }
            }
        }
        return false;
    }

    private static void checkForbiddenDomainType(String location, Class<?> rawType, List<String> violations) {
        Class<?> type = unwrapElementType(rawType);
        if (type == null || type.isPrimitive()) {
            return;
        }
        String typeName = type.getName();
        for (String prefix : FORBIDDEN_DOMAIN_PREFIXES) {
            if (typeName.startsWith(prefix)) {
                violations.add(location + " 引用了禁止跨层类型 " + typeName);
            }
        }
    }

    private static Class<?> unwrapElementType(Class<?> type) {
        Class<?> current = type;
        while (current != null && current.isArray()) {
            current = current.getComponentType();
        }
        return current;
    }

    private static void verifyClassLevelNotTransactionOpening(Class<?> targetClass, List<String> violations) {
        Transactional classTx = AnnotatedElementUtils.findMergedAnnotation(targetClass, Transactional.class);
        if (classTx != null && classTx.propagation() != Propagation.NEVER) {
            violations.add(targetClass.getName() + " 类级别声明了开启事务的 @Transactional(" + classTx.propagation() + ")");
        }
    }

    private static void verifyMethodNeverOpensTransaction(Class<?> owner, Method method, List<String> violations) {
        Transactional tx = AnnotatedElementUtils.findMergedAnnotation(method, Transactional.class);
        if (tx != null && tx.propagation() != Propagation.NEVER) {
            violations.add(owner.getName() + "#" + method.getName() + " 声明了非 NEVER 的 @Transactional(" + tx.propagation() + ")");
        }
    }

    private static Set<String> findAiEngineFields(Class<?> targetClass) {
        Set<String> engineFields = new HashSet<>();
        for (Map.Entry<String, Class<?>> entry : collectAllFields(targetClass).entrySet()) {
            String typeName = entry.getValue().getName();
            if (LONG_RUNNING_AI_PORT_TYPES.contains(typeName) || typeName.startsWith(GATEWAY_PACKAGE_PREFIX)) {
                engineFields.add(entry.getKey());
            }
        }
        return engineFields;
    }

    private static void verifyEngineCallersNeverTransactional(Class<?> caseClass, boolean requireDirectCalls, List<String> violations) {
        ParsedSourceClass parsed = sourceClassesByFqn.get(caseClass.getName());
        assertNotNull(parsed, "缺少源码 AST: " + caseClass.getName());

        Set<String> engineFields = findAiEngineFields(caseClass);
        assertFalse(engineFields.isEmpty(), caseClass.getSimpleName() + " 未找到 AI/Agent 远程端口字段");

        Set<String> methodsCallingEngine = new HashSet<>();
        Map<String, Set<String>> intraClassCallers = new HashMap<>();
        for (MethodTree methodTree : parsed.methods()) {
            String methodName = methodTree.getName().toString();
            for (CallSite call : collectCallSites(methodTree)) {
                String normalizedQualifier = stripThisPrefix(call.qualifier());
                if (normalizedQualifier != null && engineFields.contains(normalizedQualifier)) {
                    methodsCallingEngine.add(methodName);
                } else if (call.qualifier() == null || "this".equals(call.qualifier())) {
                    intraClassCallers.computeIfAbsent(call.methodName(), k -> new HashSet<>()).add(methodName);
                }
            }
        }
        if (requireDirectCalls) {
            assertFalse(methodsCallingEngine.isEmpty(), caseClass.getSimpleName() + " 未扫描到任何 engine.* 调用点");
        }
        if (methodsCallingEngine.isEmpty()) {
            return;
        }

        Deque<String> queue = new ArrayDeque<>(methodsCallingEngine);
        Set<String> transitiveAiMethods = new HashSet<>(methodsCallingEngine);
        while (!queue.isEmpty()) {
            String current = queue.poll();
            for (String caller : intraClassCallers.getOrDefault(current, Set.of())) {
                if (transitiveAiMethods.add(caller)) {
                    queue.add(caller);
                }
            }
        }

        for (Method method : caseClass.getDeclaredMethods()) {
            if (!method.isSynthetic() && transitiveAiMethods.contains(method.getName())) {
                verifyMethodNeverOpensTransaction(caseClass, method, violations);
            }
        }
    }

    private static Map<Class<?>, List<Class<?>>> indexInterfaceImplementations() {
        Map<Class<?>, List<Class<?>>> map = new HashMap<>();
        for (Class<?> candidate : productionClasses) {
            if (candidate.isInterface() || Modifier.isAbstract(candidate.getModifiers())) {
                continue;
            }
            for (Class<?> iface : getAllInterfaces(candidate)) {
                map.computeIfAbsent(iface, k -> new ArrayList<>()).add(candidate);
            }
        }
        return map;
    }

    private static Set<Class<?>> getAllInterfaces(Class<?> clazz) {
        Set<Class<?>> result = new LinkedHashSet<>();
        Class<?> current = clazz;
        while (current != null && current != Object.class) {
            for (Class<?> iface : current.getInterfaces()) {
                if (result.add(iface)) {
                    result.addAll(getAllInterfaces(iface));
                }
            }
            current = current.getSuperclass();
        }
        return result;
    }

    private static List<AdminEndpoint> discoverAdminEndpoints() {
        List<AdminEndpoint> endpoints = new ArrayList<>();
        for (Class<?> clazz : productionClasses) {
            if (clazz.isInterface() || clazz.isAnnotation()) {
                continue;
            }
            List<String> classPrefixes = extractClassMappingPaths(clazz);
            for (Method method : clazz.getDeclaredMethods()) {
                if (method.isSynthetic()) {
                    continue;
                }
                List<HttpMapping> methodMappings = extractMethodMappings(method);
                for (HttpMapping mapping : methodMappings) {
                    for (String prefix : classPrefixes) {
                        for (String subPath : mapping.paths()) {
                            String fullPath = joinHttpPaths(prefix, subPath);
                            if ("/api/v1/admin".equals(fullPath) || fullPath.startsWith("/api/v1/admin/") || fullPath.startsWith("/admin/")) {
                                endpoints.add(new AdminEndpoint(clazz, method, mapping.httpVerb(), fullPath));
                            }
                        }
                    }
                }
            }
        }
        endpoints.sort(
            Comparator.comparing(AdminEndpoint::fullPath)
                .thenComparing(e -> e.owner().getName())
                .thenComparing(e -> e.method().getName())
        );
        return endpoints;
    }

    private static List<String> extractClassMappingPaths(Class<?> clazz) {
        RequestMapping rm = clazz.getAnnotation(RequestMapping.class);
        if (rm == null) {
            return List.of("");
        }
        return nonEmptyPaths(rm.value(), rm.path());
    }

    private static List<HttpMapping> extractMethodMappings(Method method) {
        List<HttpMapping> mappings = new ArrayList<>();
        GetMapping get = method.getAnnotation(GetMapping.class);
        if (get != null) {
            mappings.add(new HttpMapping("GET", nonEmptyPaths(get.value(), get.path())));
        }
        PostMapping post = method.getAnnotation(PostMapping.class);
        if (post != null) {
            mappings.add(new HttpMapping("POST", nonEmptyPaths(post.value(), post.path())));
        }
        PutMapping put = method.getAnnotation(PutMapping.class);
        if (put != null) {
            mappings.add(new HttpMapping("PUT", nonEmptyPaths(put.value(), put.path())));
        }
        DeleteMapping delete = method.getAnnotation(DeleteMapping.class);
        if (delete != null) {
            mappings.add(new HttpMapping("DELETE", nonEmptyPaths(delete.value(), delete.path())));
        }
        PatchMapping patch = method.getAnnotation(PatchMapping.class);
        if (patch != null) {
            mappings.add(new HttpMapping("PATCH", nonEmptyPaths(patch.value(), patch.path())));
        }
        RequestMapping rm = method.getAnnotation(RequestMapping.class);
        if (rm != null) {
            String verbs = rm.method().length == 0 ? "REQUEST" : Arrays.toString(rm.method());
            mappings.add(new HttpMapping(verbs, nonEmptyPaths(rm.value(), rm.path())));
        }
        return mappings;
    }

    private static List<String> nonEmptyPaths(String[] value, String[] path) {
        String[] chosen = value.length > 0 ? value : path;
        if (chosen.length == 0) {
            return List.of("");
        }
        return Arrays.asList(chosen);
    }

    private static String joinHttpPaths(String prefix, String subPath) {
        String a = prefix == null ? "" : prefix.trim();
        String b = subPath == null ? "" : subPath.trim();
        if (!a.isEmpty() && !a.startsWith("/")) {
            a = "/" + a;
        }
        if (a.endsWith("/")) {
            a = a.substring(0, a.length() - 1);
        }
        if (!b.isEmpty() && !b.startsWith("/")) {
            b = "/" + b;
        }
        String joined = a + b;
        return joined.isEmpty() ? "/" : joined;
    }

    private static boolean callsTrustedActorExtraction(ParsedSourceClass ownerSource, MethodTree methodTree, Set<String> visited) {
        String visitKey = ownerSource.fqn() + "#" + methodTree.getName() + "/" + methodTree.getParameters().size();
        if (!visited.add(visitKey)) {
            return false;
        }
        Set<CallSite> calls = collectCallSites(methodTree);
        for (CallSite call : calls) {
            if (
                "actor".equals(call.methodName()) &&
                (call.qualifier() == null || "RequestInputs".equals(call.qualifier()) || "cn.bugstack.ai.trigger.http.RequestInputs".equals(call.qualifier()))
            ) {
                return true;
            }
        }
        for (CallSite call : calls) {
            if (call.qualifier() == null || "this".equals(call.qualifier())) {
                for (MethodTree helper : ownerSource.methodsByName(call.methodName(), call.argCount())) {
                    if (callsTrustedActorExtraction(ownerSource, helper, new HashSet<>(visited))) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    private static Map<String, Class<?>> collectAllFields(Class<?> ownerClass) {
        Map<String, Class<?>> fieldTypes = new HashMap<>();
        Class<?> current = ownerClass;
        while (current != null && current != Object.class) {
            for (Field field : current.getDeclaredFields()) {
                if (!field.isSynthetic()) {
                    fieldTypes.putIfAbsent(field.getName(), field.getType());
                }
            }
            current = current.getSuperclass();
        }
        return fieldTypes;
    }

    private static String stripThisPrefix(String qualifier) {
        if (qualifier == null) {
            return null;
        }
        return qualifier.startsWith("this.") ? qualifier.substring("this.".length()) : qualifier;
    }

    private static boolean isAdminGuardedMethod(
        Class<?> ownerClass,
        ParsedSourceClass ownerSource,
        MethodTree methodTree,
        Map<Class<?>, List<Class<?>>> implementationsByInterface,
        Set<String> visited
    ) {
        return isAdminGuardedMethodWithFields(ownerClass, ownerSource, collectAllFields(ownerClass), methodTree, implementationsByInterface, visited);
    }

    private static boolean isAdminGuardedMethodWithFields(
        Class<?> ownerClass,
        ParsedSourceClass ownerSource,
        Map<String, Class<?>> fieldTypes,
        MethodTree methodTree,
        Map<Class<?>, List<Class<?>>> implementationsByInterface,
        Set<String> visited
    ) {
        String visitKey = ownerSource.fqn() + "#" + methodTree.getName() + "/" + methodTree.getParameters().size();
        if (!visited.add(visitKey)) {
            return false;
        }

        Set<CallSite> calls = collectCallSites(methodTree);
        // 1. 方法体内直接通过 IAccessService（或本类自身 IAccessService 实现）调用 requireAdmin(...)
        for (CallSite call : calls) {
            if ("requireAdmin".equals(call.methodName())) {
                if (call.qualifier() == null || "this".equals(call.qualifier())) {
                    if (IAccessService.class.isAssignableFrom(ownerClass)) {
                        return true;
                    }
                } else {
                    String fieldName = stripThisPrefix(call.qualifier());
                    Class<?> targetType = fieldTypes.get(fieldName);
                    if (targetType != null && IAccessService.class.isAssignableFrom(targetType)) {
                        return true;
                    }
                }
            }
        }

        // 2. 本类私有辅助方法调用（如 OrderLifecycleCaseImpl#platformApproveRefund -> platformDecideRefund）
        for (CallSite call : calls) {
            if (call.qualifier() == null || "this".equals(call.qualifier())) {
                List<MethodTree> helpers = ownerSource.methodsByName(call.methodName(), call.argCount());
                if (!helpers.isEmpty()) {
                    boolean allHelpersGuarded = helpers
                        .stream()
                        .allMatch(h ->
                            isAdminGuardedMethodWithFields(ownerClass, ownerSource, fieldTypes, h, implementationsByInterface, new HashSet<>(visited))
                        );
                    if (allHelpersGuarded) {
                        return true;
                    }
                }
            }
        }

        // 3. 委派给 Case / Domain Service / IAccessService 方法：
        // 若存在无条件执行的协作者调用到达 requireAdmin，即证明所有路径均先经过管理员校验；
        // 否则（例如 if/else 分支分别委派不同动作），要求所有被委派的协作者分支均到达 requireAdmin。
        List<CallSite> delegatedCalls = calls
            .stream()
            .filter(c -> c.qualifier() != null && fieldTypes.containsKey(stripThisPrefix(c.qualifier())))
            .filter(c -> {
                Class<?> depType = fieldTypes.get(stripThisPrefix(c.qualifier()));
                return (
                    IAccessService.class.isAssignableFrom(depType) ||
                    depType.getName().startsWith("cn.bugstack.ai.cases.") ||
                    depType.getName().startsWith("cn.bugstack.ai.domain.")
                );
            })
            .toList();
        if (delegatedCalls.isEmpty()) {
            return false;
        }

        for (CallSite delegated : delegatedCalls) {
            if (!delegated.conditional() && isDelegatedCallGuarded(delegated, fieldTypes, implementationsByInterface, visited)) {
                return true;
            }
        }

        for (CallSite delegated : delegatedCalls) {
            if (!isDelegatedCallGuarded(delegated, fieldTypes, implementationsByInterface, visited)) {
                return false;
            }
        }
        return true;
    }

    private static boolean isDelegatedCallGuarded(
        CallSite delegated,
        Map<String, Class<?>> fieldTypes,
        Map<Class<?>, List<Class<?>>> implementationsByInterface,
        Set<String> visited
    ) {
        Class<?> depType = fieldTypes.get(stripThisPrefix(delegated.qualifier()));
        List<Class<?>> impls = depType.isInterface() ? implementationsByInterface.getOrDefault(depType, List.of()) : List.of(depType);
        if (impls.isEmpty()) {
            return false;
        }
        for (Class<?> impl : impls) {
            ParsedSourceClass implSource = sourceClassesByFqn.get(impl.getName());
            if (implSource == null) {
                return false;
            }
            List<MethodTree> targetMethods = implSource.methodsByName(delegated.methodName(), delegated.argCount());
            if (targetMethods.isEmpty()) {
                return false;
            }
            for (MethodTree targetTree : targetMethods) {
                if (!isAdminGuardedMethod(impl, implSource, targetTree, implementationsByInterface, new HashSet<>(visited))) {
                    return false;
                }
            }
        }
        return true;
    }

    private static boolean containsReturnStatement(Tree node) {
        if (node == null) {
            return false;
        }
        Boolean found = new TreeScanner<Boolean, Void>() {
            @Override
            public Boolean visitReturn(ReturnTree returnTree, Void unused) {
                return Boolean.TRUE;
            }

            @Override
            public Boolean reduce(Boolean r1, Boolean r2) {
                return Boolean.TRUE.equals(r1) || Boolean.TRUE.equals(r2);
            }
        }.scan(node, null);
        return Boolean.TRUE.equals(found);
    }

    private static Set<CallSite> collectCallSites(MethodTree methodTree) {
        Set<CallSite> sites = new LinkedHashSet<>();
        new TreeScanner<Void, Integer>() {
            @Override
            public Void visitMethodInvocation(MethodInvocationTree node, Integer conditionalDepth) {
                ExpressionTree select = node.getMethodSelect();
                int argCount = node.getArguments().size();
                boolean conditional = conditionalDepth > 0;
                if (select instanceof MemberSelectTree memberSelect) {
                    sites.add(new CallSite(memberSelect.getExpression().toString(), memberSelect.getIdentifier().toString(), argCount, conditional));
                } else {
                    sites.add(new CallSite(null, select.toString(), argCount, conditional));
                }
                return super.visitMethodInvocation(node, conditionalDepth);
            }

            @Override
            public Void visitBlock(BlockTree node, Integer conditionalDepth) {
                int currentDepth = conditionalDepth;
                for (StatementTree statement : node.getStatements()) {
                    scan(statement, currentDepth);
                    if ((statement instanceof IfTree || statement instanceof SwitchTree) && containsReturnStatement(statement)) {
                        currentDepth++;
                    }
                }
                return null;
            }

            @Override
            public Void visitIf(IfTree node, Integer conditionalDepth) {
                scan(node.getCondition(), conditionalDepth);
                scan(node.getThenStatement(), conditionalDepth + 1);
                scan(node.getElseStatement(), conditionalDepth + 1);
                return null;
            }

            @Override
            public Void visitConditionalExpression(ConditionalExpressionTree node, Integer conditionalDepth) {
                scan(node.getCondition(), conditionalDepth);
                scan(node.getTrueExpression(), conditionalDepth + 1);
                scan(node.getFalseExpression(), conditionalDepth + 1);
                return null;
            }

            @Override
            public Void visitSwitch(SwitchTree node, Integer conditionalDepth) {
                scan(node.getExpression(), conditionalDepth);
                scan(node.getCases(), conditionalDepth + 1);
                return null;
            }

            @Override
            public Void visitSwitchExpression(SwitchExpressionTree node, Integer conditionalDepth) {
                scan(node.getExpression(), conditionalDepth);
                scan(node.getCases(), conditionalDepth + 1);
                return null;
            }

            @Override
            public Void visitCatch(CatchTree node, Integer conditionalDepth) {
                return super.visitCatch(node, conditionalDepth + 1);
            }

            @Override
            public Void visitForLoop(ForLoopTree node, Integer conditionalDepth) {
                scan(node.getInitializer(), conditionalDepth);
                scan(node.getCondition(), conditionalDepth);
                scan(node.getUpdate(), conditionalDepth + 1);
                scan(node.getStatement(), conditionalDepth + 1);
                return null;
            }

            @Override
            public Void visitEnhancedForLoop(EnhancedForLoopTree node, Integer conditionalDepth) {
                scan(node.getExpression(), conditionalDepth);
                scan(node.getStatement(), conditionalDepth + 1);
                return null;
            }

            @Override
            public Void visitWhileLoop(WhileLoopTree node, Integer conditionalDepth) {
                scan(node.getCondition(), conditionalDepth);
                scan(node.getStatement(), conditionalDepth + 1);
                return null;
            }

            @Override
            public Void visitDoWhileLoop(DoWhileLoopTree node, Integer conditionalDepth) {
                scan(node.getStatement(), conditionalDepth);
                scan(node.getCondition(), conditionalDepth);
                return null;
            }

            @Override
            public Void visitBinary(BinaryTree node, Integer conditionalDepth) {
                if (node.getKind() == Tree.Kind.CONDITIONAL_AND || node.getKind() == Tree.Kind.CONDITIONAL_OR) {
                    scan(node.getLeftOperand(), conditionalDepth);
                    scan(node.getRightOperand(), conditionalDepth + 1);
                    return null;
                }
                return super.visitBinary(node, conditionalDepth);
            }
        }.scan(methodTree.getBody(), 0);
        return sites;
    }

    private static List<String> findForbiddenConsoleOrStackTraceUsages(ParsedCompilationUnit unit) {
        List<String> hits = new ArrayList<>();
        new TreeScanner<Void, Void>() {
            @Override
            public Void visitMethodInvocation(MethodInvocationTree node, Void unused) {
                ExpressionTree select = node.getMethodSelect();
                if (select instanceof MemberSelectTree memberSelect) {
                    String receiver = memberSelect.getExpression().toString();
                    String method = memberSelect.getIdentifier().toString();
                    if (
                        ("System.out".equals(receiver) ||
                            "java.lang.System.out".equals(receiver) ||
                            "System.err".equals(receiver) ||
                            "java.lang.System.err".equals(receiver)) &&
                        method.startsWith("print")
                    ) {
                        hits.add(unit.relativePath() + ": 禁止调用 " + receiver + "." + method + "(...)");
                    }
                    if ("printStackTrace".equals(method)) {
                        if (node.getArguments().isEmpty()) {
                            hits.add(unit.relativePath() + ": 禁止调用 " + receiver + ".printStackTrace()");
                        } else if (node.getArguments().size() == 1) {
                            String arg = node.getArguments().get(0).toString();
                            if (
                                "System.out".equals(arg) || "java.lang.System.out".equals(arg) || "System.err".equals(arg) || "java.lang.System.err".equals(arg)
                            ) {
                                hits.add(unit.relativePath() + ": 禁止调用 " + receiver + ".printStackTrace(" + arg + ")");
                            }
                        }
                    }
                }
                return super.visitMethodInvocation(node, unused);
            }

            @Override
            public Void visitMemberReference(MemberReferenceTree node, Void unused) {
                String qualifier = node.getQualifierExpression().toString();
                String name = node.getName().toString();
                if (
                    ("System.out".equals(qualifier) ||
                        "java.lang.System.out".equals(qualifier) ||
                        "System.err".equals(qualifier) ||
                        "java.lang.System.err".equals(qualifier)) &&
                    name.startsWith("print")
                ) {
                    hits.add(unit.relativePath() + ": 禁止使用方法引用 " + qualifier + "::" + name);
                }
                if ("printStackTrace".equals(name)) {
                    hits.add(unit.relativePath() + ": 禁止使用方法引用 " + qualifier + "::printStackTrace");
                }
                return super.visitMemberReference(node, unused);
            }
        }.scan(unit.tree(), null);
        return hits;
    }

    private static Path resolveRepoRoot() {
        Path current = Path.of("").toAbsolutePath().normalize();
        while (current != null) {
            if (
                Files.isRegularFile(current.resolve("pom.xml")) &&
                Files.isDirectory(current.resolve("campus-shopping-domain")) &&
                Files.isDirectory(current.resolve("frontend").resolve("src"))
            ) {
                return current;
            }
            current = current.getParent();
        }
        throw new IllegalStateException("无法定位多模块仓库根目录");
    }

    private static List<Class<?>> scanProductionClasses() throws Exception {
        ClassLoader loader = Thread.currentThread().getContextClassLoader();
        Enumeration<URL> resources = loader.getResources(BASE_PATH);
        Set<String> classNames = new LinkedHashSet<>();
        while (resources.hasMoreElements()) {
            URL url = resources.nextElement();
            String normalizedUrl = url.toString().replace('\\', '/');
            if (normalizedUrl.contains("/test-classes/")) {
                continue;
            }
            if ("file".equals(url.getProtocol())) {
                Path baseDir = Path.of(url.toURI());
                if (!Files.isDirectory(baseDir)) {
                    continue;
                }
                try (var walk = Files.walk(baseDir)) {
                    walk.filter(Files::isRegularFile)
                        .filter(p -> p.getFileName().toString().endsWith(".class"))
                        .filter(p -> !p.getFileName().toString().equals("package-info.class"))
                        .forEach(path -> {
                            String rel = baseDir.relativize(path).toString().replace('\\', '/');
                            String className = BASE_PACKAGE + "." + rel.substring(0, rel.length() - ".class".length()).replace('/', '.');
                            classNames.add(className);
                        });
                }
            } else if ("jar".equals(url.getProtocol())) {
                JarURLConnection connection = (JarURLConnection) url.openConnection();
                // 关闭连接级缓存以获取独立 JarFile 句柄，避免 try-with-resources 关闭类加载器共享缓存的 JAR 导致后续 Class.forName 失败。
                connection.setUseCaches(false);
                try (JarFile jarFile = connection.getJarFile()) {
                    Enumeration<JarEntry> entries = jarFile.entries();
                    while (entries.hasMoreElements()) {
                        JarEntry entry = entries.nextElement();
                        String name = entry.getName();
                        if (name.startsWith(BASE_PATH + "/") && name.endsWith(".class") && !name.endsWith("/package-info.class")) {
                            classNames.add(name.substring(0, name.length() - ".class".length()).replace('/', '.'));
                        }
                    }
                }
            }
        }

        List<Class<?>> loaded = new ArrayList<>(classNames.size());
        for (String name : classNames) {
            loaded.add(Class.forName(name, false, loader));
        }
        loaded.sort(Comparator.comparing(Class::getName));
        return List.copyOf(loaded);
    }

    private static List<ParsedCompilationUnit> parseProductionSources(Path root) throws IOException {
        List<Path> javaFiles = new ArrayList<>();
        Files.walkFileTree(
            root,
            new SimpleFileVisitor<>() {
                @Override
                public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                    String name = dir.getFileName() == null ? "" : dir.getFileName().toString();
                    if (Set.of(".git", ".idea", "target", "node_modules", "var", "artifacts", ".venv", "venv").contains(name)) {
                        return FileVisitResult.SKIP_SUBTREE;
                    }
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                    String normalized = root.relativize(file).toString().replace('\\', '/');
                    if (
                        normalized.startsWith("campus-shopping-") &&
                        normalized.contains("/src/main/java/") &&
                        normalized.endsWith(".java") &&
                        !normalized.endsWith("/package-info.java")
                    ) {
                        javaFiles.add(file);
                    }
                    return FileVisitResult.CONTINUE;
                }
            }
        );
        javaFiles.sort(Comparator.comparing(Path::toString));

        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        assertNotNull(compiler, "需要 JDK 17 JavaCompiler 以执行源码 AST 适应度门禁");
        DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
        List<ParsedCompilationUnit> units = new ArrayList<>(javaFiles.size());
        try (StandardJavaFileManager fileManager = compiler.getStandardFileManager(diagnostics, null, StandardCharsets.UTF_8)) {
            Iterable<? extends JavaFileObject> fileObjects = fileManager.getJavaFileObjectsFromPaths(javaFiles);
            JavacTask task = (JavacTask) compiler.getTask(null, fileManager, diagnostics, List.of("--release", "17", "-proc:none"), null, fileObjects);
            for (CompilationUnitTree tree : task.parse()) {
                Path sourcePath = Path.of(tree.getSourceFile().toUri());
                String relativePath = root.relativize(sourcePath).toString().replace('\\', '/');
                units.add(buildParsedUnit(relativePath, tree));
            }
        }
        for (Diagnostic<? extends JavaFileObject> diagnostic : diagnostics.getDiagnostics()) {
            if (diagnostic.getKind() == Diagnostic.Kind.ERROR) {
                fail("生产源码语法解析失败: " + diagnostic);
            }
        }
        return List.copyOf(units);
    }

    private static ParsedCompilationUnit parseInlineJava(String virtualPath, String sourceCode) throws IOException {
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
        JavaFileObject inlineSource = new SimpleJavaFileObject(URI.create("string:///" + virtualPath), JavaFileObject.Kind.SOURCE) {
            @Override
            public CharSequence getCharContent(boolean ignoreEncodingErrors) {
                return sourceCode;
            }
        };
        try (StandardJavaFileManager fileManager = compiler.getStandardFileManager(diagnostics, null, StandardCharsets.UTF_8)) {
            JavacTask task = (JavacTask) compiler.getTask(
                null,
                fileManager,
                diagnostics,
                List.of("--release", "17", "-proc:none"),
                null,
                List.of(inlineSource)
            );
            CompilationUnitTree tree = task.parse().iterator().next();
            for (Diagnostic<? extends JavaFileObject> diagnostic : diagnostics.getDiagnostics()) {
                if (diagnostic.getKind() == Diagnostic.Kind.ERROR) {
                    fail("内联自检代码语法错误: " + diagnostic);
                }
            }
            return buildParsedUnit(virtualPath, tree);
        }
    }

    private static ParsedCompilationUnit buildParsedUnit(String relativePath, CompilationUnitTree tree) {
        String pkg = tree.getPackageName() == null ? "" : tree.getPackageName().toString();
        List<String> imports = new ArrayList<>();
        for (ImportTree imp : tree.getImports()) {
            imports.add(imp.getQualifiedIdentifier().toString());
        }
        List<ParsedSourceClass> classes = new ArrayList<>();
        for (Tree decl : tree.getTypeDecls()) {
            if (decl instanceof ClassTree cls) {
                String fqn = pkg.isEmpty() ? cls.getSimpleName().toString() : pkg + "." + cls.getSimpleName();
                List<MethodTree> methods = new ArrayList<>();
                List<VariableTree> fields = new ArrayList<>();
                for (Tree member : cls.getMembers()) {
                    if (member instanceof MethodTree m && !"<init>".equals(m.getName().toString())) {
                        methods.add(m);
                    } else if (member instanceof VariableTree v) {
                        fields.add(v);
                    }
                }
                classes.add(new ParsedSourceClass(fqn, List.copyOf(imports), List.copyOf(methods), List.copyOf(fields)));
            }
        }
        return new ParsedCompilationUnit(relativePath, tree, List.copyOf(classes));
    }

    private record HttpMapping(String httpVerb, List<String> paths) {}

    private record HttpEndpoint(Class<?> owner, Method method, String verb, String fullPath) {
        String describe() {
            return verb + " " + fullPath + " (" + owner.getSimpleName() + "#" + method.getName() + ")";
        }
    }

    private record AdminEndpoint(Class<?> owner, Method method, String verb, String fullPath) {
        String describe() {
            return verb + " " + fullPath + " (" + owner.getSimpleName() + "#" + method.getName() + ")";
        }
    }

    private record CallSite(String qualifier, String methodName, int argCount, boolean conditional) {}

    private record ParsedCompilationUnit(String relativePath, CompilationUnitTree tree, List<ParsedSourceClass> classes) {}

    private record ParsedSourceClass(String fqn, List<String> imports, List<MethodTree> methods, List<VariableTree> fields) {
        List<MethodTree> methodsByName(String name, int paramCount) {
            List<MethodTree> exact = methods
                .stream()
                .filter(m -> m.getName().contentEquals(name) && m.getParameters().size() == paramCount)
                .toList();
            if (!exact.isEmpty()) {
                return exact;
            }
            return methods
                .stream()
                .filter(m -> m.getName().contentEquals(name))
                .toList();
        }
    }
}
