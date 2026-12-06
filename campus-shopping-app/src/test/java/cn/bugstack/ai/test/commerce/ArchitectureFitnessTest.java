package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.domain.identity.service.IAccessService;
import com.sun.source.tree.ClassTree;
import com.sun.source.tree.CompilationUnitTree;
import com.sun.source.tree.ExpressionTree;
import com.sun.source.tree.ImportTree;
import com.sun.source.tree.MemberReferenceTree;
import com.sun.source.tree.MemberSelectTree;
import com.sun.source.tree.MethodInvocationTree;
import com.sun.source.tree.MethodTree;
import com.sun.source.tree.Tree;
import com.sun.source.tree.VariableTree;
import com.sun.source.util.JavacTask;
import com.sun.source.util.TreeScanner;
import java.io.IOException;
import java.lang.annotation.Annotation;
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
import java.util.Map;
import java.util.Set;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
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
 * Wave 1 + Wave 2 架构适应度门禁套件（零外部依赖：纯 JDK 17 反射 + 类路径扫描 + javac AST）。
 *
 * <p>扫描多模块反应堆的真实编译产物与生产源码，固化分层边界、领域聚合强类型状态、AI 长调用非事务约束、
 * 管理员端点鉴权链路以及生产代码日志卫生，防止后续演进发生架构退化。
 */
class ArchitectureFitnessTest {

    private static final String BASE_PACKAGE = "cn.bugstack.ai";
    private static final String BASE_PATH = "cn/bugstack/ai";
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
    private static List<ParsedCompilationUnit> productionUnits;

    @BeforeAll
    static void indexReactorClassesAndSources() throws Exception {
        repoRoot = resolveRepoRoot();
        productionClasses = scanProductionClasses();
        productionUnits = parseProductionSources(repoRoot);
        sourceClassesByFqn = new LinkedHashMap<>();
        for (ParsedCompilationUnit parsed : productionUnits) {
            for (ParsedSourceClass cls : parsed.classes()) {
                sourceClassesByFqn.put(cls.fqn(), cls);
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
            List<Class<?>> matchingApis = Arrays.stream(controller.getInterfaces())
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
            .filter(m -> Modifier.isPublic(m.getModifiers()) && shoppingAiLongEntrypoints.contains(m.getName()))
            .toList();
        assertTrue(checkedShoppingAiMethods.size() >= 6, "ShoppingAiCaseImpl AI 入口方法数量异常: " + checkedShoppingAiMethods.size());
        for (Method method : checkedShoppingAiMethods) {
            verifyMethodNeverOpensTransaction(shoppingAiCase, method, violations);
        }

        Set<String> knowledgeLongEntrypoints = Set.of("upload", "index");
        List<Method> checkedKnowledgeMethods = Arrays.stream(knowledgeCase.getDeclaredMethods())
            .filter(m -> Modifier.isPublic(m.getModifiers()) && knowledgeLongEntrypoints.contains(m.getName()))
            .toList();
        assertEquals(2, checkedKnowledgeMethods.size(), "KnowledgeCaseImpl 应包含 upload 与 index 两个远程 AI 入口");
        for (Method method : checkedKnowledgeMethods) {
            verifyMethodNeverOpensTransaction(knowledgeCase, method, violations);
        }

        // AST 级穷举校验：ShoppingAiCaseImpl 与 KnowledgeCaseImpl 中任何直接或间接调用 engine.* (IAiEnginePort) 的方法均不得开启事务
        verifyEngineCallersNeverTransactional(shoppingAiCase, violations);
        verifyEngineCallersNeverTransactional(knowledgeCase, violations);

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
                Set<CallSite> calls = collectCallSites(tree);
                boolean extractsTrustedActor = calls.stream().anyMatch(c -> c.qualifier() == null && "actor".equals(c.methodName()));
                if (!extractsTrustedActor) {
                    violations.add(endpoint.describe() + " 未调用 RequestInputs.actor(principal) 提取可信身份");
                }
                if (!isAdminGuardedMethod(endpoint.owner(), controllerSource, tree, implementationsByInterface, new HashSet<>())) {
                    violations.add(endpoint.describe() + " 未直接调用 requireAdmin 且未委派给强制执行 requireAdmin 的 Case/Service");
                }
            }
        }
        assertTrue(violations.isEmpty(), () -> "/api/v1/admin/** 管理员鉴权门禁失败:\n" + String.join("\n", violations));

        // 反向自检：验证分析器能够准确拦截委派给非管理员查询方法（如 OrderQueryCase#mine）的伪造 /admin 端点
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
            isAdminGuardedMethodWithFields(unsafeSource, syntheticFields, unsafeMethod, implementationsByInterface, new HashSet<>()),
            "鉴权分析器反向自检失败：未拦截缺少 requireAdmin 的伪造管理员端点"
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
                    Consumer<String> ref = System.out::println;
                }
            }
            """
        );
        assertEquals(4, findForbiddenConsoleOrStackTraceUsages(dirtyUnit).size(), "应精确捕获全部 4 处违规输出与堆栈打印");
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
        Transactional classTx = targetClass.getAnnotation(Transactional.class);
        if (classTx != null && classTx.propagation() != Propagation.NEVER) {
            violations.add(targetClass.getName() + " 类级别声明了开启事务的 @Transactional(" + classTx.propagation() + ")");
        }
    }

    private static void verifyMethodNeverOpensTransaction(Class<?> owner, Method method, List<String> violations) {
        Transactional tx = method.getAnnotation(Transactional.class);
        if (tx != null && tx.propagation() != Propagation.NEVER) {
            violations.add(owner.getName() + "#" + method.getName() + " 声明了非 NEVER 的 @Transactional(" + tx.propagation() + ")");
        }
    }

    private static void verifyEngineCallersNeverTransactional(Class<?> caseClass, List<String> violations) {
        ParsedSourceClass parsed = sourceClassesByFqn.get(caseClass.getName());
        assertNotNull(parsed, "缺少源码 AST: " + caseClass.getName());

        Set<String> engineFields = new HashSet<>();
        for (Field field : caseClass.getDeclaredFields()) {
            if ("cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort".equals(field.getType().getName())) {
                engineFields.add(field.getName());
            }
        }
        assertFalse(engineFields.isEmpty(), caseClass.getSimpleName() + " 未找到 IAiEnginePort 字段");

        Set<String> methodsCallingEngine = new HashSet<>();
        Map<String, Set<String>> intraClassCallers = new HashMap<>();
        for (MethodTree methodTree : parsed.methods()) {
            String methodName = methodTree.getName().toString();
            for (CallSite call : collectCallSites(methodTree)) {
                if (call.qualifier() != null && engineFields.contains(call.qualifier())) {
                    methodsCallingEngine.add(methodName);
                } else if (call.qualifier() == null || "this".equals(call.qualifier())) {
                    intraClassCallers.computeIfAbsent(call.methodName(), k -> new HashSet<>()).add(methodName);
                }
            }
        }
        assertFalse(methodsCallingEngine.isEmpty(), caseClass.getSimpleName() + " 未扫描到任何 engine.* 调用点");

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
            if (transitiveAiMethods.contains(method.getName())) {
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

    private static boolean isAdminGuardedMethod(
        Class<?> ownerClass,
        ParsedSourceClass ownerSource,
        MethodTree methodTree,
        Map<Class<?>, List<Class<?>>> implementationsByInterface,
        Set<String> visited
    ) {
        Map<String, Class<?>> fieldTypes = new HashMap<>();
        for (Field field : ownerClass.getDeclaredFields()) {
            if (!field.isSynthetic()) {
                fieldTypes.put(field.getName(), field.getType());
            }
        }
        return isAdminGuardedMethodWithFields(ownerSource, fieldTypes, methodTree, implementationsByInterface, visited);
    }

    private static boolean isAdminGuardedMethodWithFields(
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
                    if ("cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl".equals(ownerSource.fqn())) {
                        return true;
                    }
                } else {
                    Class<?> targetType = fieldTypes.get(call.qualifier());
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
                        .allMatch(h -> isAdminGuardedMethodWithFields(ownerSource, fieldTypes, h, implementationsByInterface, new HashSet<>(visited)));
                    if (allHelpersGuarded) {
                        return true;
                    }
                }
            }
        }

        // 3. 委派给 Case 或 IAccessService 方法：所有被调用的 Case/Access 协作者方法均必须到达 requireAdmin
        List<CallSite> delegatedCalls = calls
            .stream()
            .filter(c -> c.qualifier() != null && fieldTypes.containsKey(c.qualifier()))
            .filter(c -> {
                Class<?> depType = fieldTypes.get(c.qualifier());
                return IAccessService.class.isAssignableFrom(depType) || depType.getName().startsWith("cn.bugstack.ai.cases.");
            })
            .toList();
        if (delegatedCalls.isEmpty()) {
            return false;
        }

        for (CallSite delegated : delegatedCalls) {
            Class<?> depType = fieldTypes.get(delegated.qualifier());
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
        }
        return true;
    }

    private static Set<CallSite> collectCallSites(MethodTree methodTree) {
        Set<CallSite> sites = new LinkedHashSet<>();
        new TreeScanner<Void, Void>() {
            @Override
            public Void visitMethodInvocation(MethodInvocationTree node, Void unused) {
                ExpressionTree select = node.getMethodSelect();
                int argCount = node.getArguments().size();
                if (select instanceof MemberSelectTree memberSelect) {
                    sites.add(new CallSite(memberSelect.getExpression().toString(), memberSelect.getIdentifier().toString(), argCount));
                } else {
                    sites.add(new CallSite(null, select.toString(), argCount));
                }
                return super.visitMethodInvocation(node, unused);
            }
        }.scan(methodTree.getBody(), null);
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
                    if ("printStackTrace".equals(method) && node.getArguments().isEmpty()) {
                        hits.add(unit.relativePath() + ": 禁止调用 " + receiver + ".printStackTrace()");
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
        Path current = Path.of("").toAbsolutePath();
        while (current != null) {
            if (Files.isRegularFile(current.resolve("pom.xml")) && Files.isDirectory(current.resolve("campus-shopping-domain"))) {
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

    private record CallSite(String qualifier, String methodName, int argCount) {}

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
