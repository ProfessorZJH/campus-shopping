package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.domain.identity.service.IAccessService;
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
 * Wave 1–Wave 6 架构适应度门禁套件（零外部依赖：纯 JDK 17 反射 + 类路径扫描 + javac AST）。
 *
 * <p>扫描多模块反应堆的真实编译产物、生产源码与前端源码，固化分层边界、领域聚合强类型状态、AI 长调用与网关非事务约束、
 * 管理员端点鉴权链路、生产代码日志卫生、防上帝类膨胀红线、前端零 {@code v-html} XSS 边界以及包级私有协作者封装，防止后续演进发生架构退化。
 */
class ArchitectureFitnessTest {

    private static final String BASE_PACKAGE = "cn.bugstack.ai";
    private static final String BASE_PATH = "cn/bugstack/ai";
    private static final int MAX_PRODUCTION_JAVA_LINES = 950;
    private static final Pattern V_HTML_DIRECTIVE_PATTERN = Pattern.compile("(?<![A-Za-z0-9_-])v-html(?![A-Za-z0-9_-])", Pattern.CASE_INSENSITIVE);
    private static final Set<String> FRONTEND_TEMPLATE_SOURCE_EXTENSIONS = Set.of(".vue", ".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".html", ".htm");
    private static final List<String> PRODUCTION_JAVA_MODULES = List.of(
        "campus-shopping-types",
        "campus-shopping-api",
        "campus-shopping-domain",
        "campus-shopping-case",
        "campus-shopping-infrastructure",
        "campus-shopping-trigger",
        "campus-shopping-app"
    );
    private static final List<String> NON_TRANSACTIONAL_AI_GATEWAY_CLASSES = List.of(
        "cn.bugstack.ai.infrastructure.gateway.AiGatewayService",
        "cn.bugstack.ai.infrastructure.gateway.AiGatewayHttpTransport",
        "cn.bugstack.ai.infrastructure.gateway.AiSseStreamParser",
        "cn.bugstack.ai.infrastructure.gateway.AgentRuntimeGateway"
    );
    private static final List<String> PACKAGE_PRIVATE_COLLABORATOR_CLASSES = List.of(
        "cn.bugstack.ai.infrastructure.redis.RedisAsyncRetrySupport",
        "cn.bugstack.ai.infrastructure.redis.RedisSecuritySupport",
        "cn.bugstack.ai.infrastructure.redis.RedisHotRankingSupport",
        "cn.bugstack.ai.infrastructure.redis.RedisRealtimeBrokerSupport",
        "cn.bugstack.ai.infrastructure.gateway.AiGatewayHttpTransport",
        "cn.bugstack.ai.infrastructure.gateway.AiSseStreamParser",
        "cn.bugstack.ai.trigger.http.RealtimeSubscriptionRegistry",
        "cn.bugstack.ai.trigger.http.RealtimeEventFrameWriter"
    );
    private static final List<String> NARROW_PUBLIC_FACADE_CLASSES = List.of(
        "cn.bugstack.ai.infrastructure.redis.CampusRedisHub",
        "cn.bugstack.ai.infrastructure.gateway.AiGatewayService",
        "cn.bugstack.ai.trigger.http.RealtimeEventEndpoint"
    );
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
    void zeroGlobalControllerAdviceExceptionHandlersAcrossCodebase() {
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

        List<String> violations = new ArrayList<>();
        for (Class<?> clazz : productionClasses) {
            if (clazz.isAnnotationPresent(ControllerAdvice.class) || clazz.isAnnotationPresent(RestControllerAdvice.class)) {
                violations.add(clazz.getName() + " 声明了全局 @ControllerAdvice/@RestControllerAdvice");
            }
            for (Annotation annotation : clazz.getAnnotations()) {
                Class<? extends Annotation> annotationType = annotation.annotationType();
                if (annotationType.isAnnotationPresent(ControllerAdvice.class) || annotationType.isAnnotationPresent(RestControllerAdvice.class)) {
                    violations.add(clazz.getName() + " 通过元注解间接启用了 @ControllerAdvice: " + annotationType.getName());
                }
            }
            if ("GlobalExceptionHandler".equals(clazz.getSimpleName())) {
                violations.add(clazz.getName() + " 命名为 GlobalExceptionHandler");
            }
        }

        for (ParsedCompilationUnit unit : productionUnits) {
            for (Tree decl : unit.tree().getTypeDecls()) {
                if (decl instanceof ClassTree cls) {
                    for (Tree annotation : cls.getModifiers().getAnnotations()) {
                        String text = annotation.toString();
                        if (text.contains("ControllerAdvice")) {
                            violations.add(unit.relativePath() + " 源码声明了 " + text);
                        }
                    }
                }
            }
        }
        assertTrue(violations.isEmpty(), () -> "禁止新增全局业务异常处理器:\n" + String.join("\n", violations));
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

        // AST 级穷举校验：所有持有 IAiEnginePort 的 Case 实现类中，直接或间接调用 engine.* 的方法均不得开启事务
        List<Class<?>> aiEngineCaseClasses = productionClasses
            .stream()
            .filter(c -> c.getName().startsWith("cn.bugstack.ai.cases."))
            .filter(c -> !c.isInterface() && !Modifier.isAbstract(c.getModifiers()) && !c.isMemberClass() && !c.isSynthetic())
            .filter(c -> !findAiEngineFields(c).isEmpty())
            .toList();
        assertTrue(
            aiEngineCaseClasses.containsAll(List.of(shoppingAiCase, knowledgeCase)),
            "IAiEnginePort Case 扫描未覆盖 ShoppingAiCaseImpl / KnowledgeCaseImpl: " + aiEngineCaseClasses
        );
        for (Class<?> caseClass : aiEngineCaseClasses) {
            verifyClassLevelNotTransactionOpening(caseClass, violations);
            boolean requireDirectCalls = caseClass.equals(shoppingAiCase) || caseClass.equals(knowledgeCase);
            verifyEngineCallersNeverTransactional(caseClass, requireDirectCalls, violations);
        }

        assertTrue(violations.isEmpty(), () -> "AI 长耗时入口存在持锁/持事务风险:\n" + String.join("\n", violations));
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
    void noProductionJavaFileExceedsGodClassLineBudget() throws IOException {
        List<String> violations = new ArrayList<>();
        int scannedFiles = 0;
        Set<String> coveredModules = new LinkedHashSet<>();

        for (String module : PRODUCTION_JAVA_MODULES) {
            Path srcRoot = repoRoot.resolve(module).resolve("src").resolve("main").resolve("java");
            assertTrue(Files.isDirectory(srcRoot), "缺少核心生产源码目录: " + srcRoot);
            List<Path> moduleJavaFiles;
            try (var walk = Files.walk(srcRoot)) {
                moduleJavaFiles = walk
                    .filter(Files::isRegularFile)
                    .filter(p -> p.getFileName().toString().endsWith(".java"))
                    .sorted(Comparator.comparing(Path::toString))
                    .toList();
            }
            if (!moduleJavaFiles.isEmpty()) {
                coveredModules.add(module);
            }
            for (Path javaFile : moduleJavaFiles) {
                scannedFiles++;
                int lineCount = Files.readAllLines(javaFile, StandardCharsets.UTF_8).size();
                if (!isWithinProductionLineBudget(lineCount)) {
                    String rel = repoRoot.relativize(javaFile).toString().replace('\\', '/');
                    violations.add(rel + " 达到 " + lineCount + " 行，超出单文件上限 " + MAX_PRODUCTION_JAVA_LINES + " 行");
                }
            }
        }

        assertEquals(new LinkedHashSet<>(PRODUCTION_JAVA_MODULES), coveredModules, "应完整覆盖七个生产 Java 模块");
        assertTrue(scannedFiles >= 400, "生产 Java 源码扫描数量异常偏低: " + scannedFiles);
        assertTrue(violations.isEmpty(), () -> "检测到上帝类行数回退（上限 " + MAX_PRODUCTION_JAVA_LINES + " 行）:\n" + String.join("\n", violations));

        // 边界阈值自检：等于上限允许，超出一行即拦截
        assertTrue(isWithinProductionLineBudget(MAX_PRODUCTION_JAVA_LINES), "恰好等于上限的行数应放行");
        assertFalse(isWithinProductionLineBudget(MAX_PRODUCTION_JAVA_LINES + 1), "超出上限 1 行必须被拦截");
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
        ClassLoader loader = Thread.currentThread().getContextClassLoader();
        List<String> violations = new ArrayList<>();
        for (String fqn : NON_TRANSACTIONAL_AI_GATEWAY_CLASSES) {
            Class<?> target = Class.forName(fqn, false, loader);
            collectReflectionTransactionalViolations(target, violations);

            ParsedCompilationUnit sourceUnit = sourceUnitsByFqn.get(fqn);
            assertNotNull(sourceUnit, "未找到 AI 网关/传输协作者源码 AST: " + fqn);
            violations.addAll(findSourceTransactionalAnnotations(sourceUnit));
        }
        assertTrue(violations.isEmpty(), () -> "AI 网关与传输协作者禁止声明任何 @Transactional:\n" + String.join("\n", violations));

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
    void wave3To5DecomposedCollaboratorsRemainPackagePrivate() throws Exception {
        ClassLoader loader = Thread.currentThread().getContextClassLoader();
        List<String> violations = new ArrayList<>();
        for (String fqn : PACKAGE_PRIVATE_COLLABORATOR_CLASSES) {
            Class<?> collaborator = Class.forName(fqn, false, loader);
            int mods = collaborator.getModifiers();
            if (collaborator.isInterface() || collaborator.isMemberClass()) {
                violations.add(fqn + " 应为顶层包级私有协作者实现类");
            }
            if (Modifier.isPublic(mods) || Modifier.isProtected(mods) || Modifier.isPrivate(mods)) {
                violations.add(fqn + " 必须保持包级私有（package-private），实际修饰符: " + Modifier.toString(mods));
            }
        }
        for (String fqn : NARROW_PUBLIC_FACADE_CLASSES) {
            Class<?> facade = Class.forName(fqn, false, loader);
            if (!Modifier.isPublic(facade.getModifiers())) {
                violations.add(fqn + " 窄门面类必须保持 public 可见性");
            }
        }
        assertTrue(violations.isEmpty(), () -> "Wave 3–5 拆解协作者封装卫生违规:\n" + String.join("\n", violations));
    }

    private static boolean isWithinProductionLineBudget(int lineCount) {
        return lineCount <= MAX_PRODUCTION_JAVA_LINES;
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
            if ("cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort".equals(entry.getValue().getName())) {
                engineFields.add(entry.getKey());
            }
        }
        return engineFields;
    }

    private static void verifyEngineCallersNeverTransactional(Class<?> caseClass, boolean requireDirectCalls, List<String> violations) {
        ParsedSourceClass parsed = sourceClassesByFqn.get(caseClass.getName());
        assertNotNull(parsed, "缺少源码 AST: " + caseClass.getName());

        Set<String> engineFields = findAiEngineFields(caseClass);
        assertFalse(engineFields.isEmpty(), caseClass.getSimpleName() + " 未找到 IAiEnginePort 字段");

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
