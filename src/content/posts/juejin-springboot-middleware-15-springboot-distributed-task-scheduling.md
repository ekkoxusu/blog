---
title: "分布式任务调度：把单机 Cron 升级为基于 ZooKeeper 的调度中间件"
published: 2024-02-21
description: "基于 SpringBoot 与 ZooKeeper 实现分布式任务调度中间件，涵盖注解扫描、节点挂载、TreeCache 监听与控制台启停。"
tags: ["框架", "SpringBoot", "分布式任务调度", "ZooKeeper", "中间件设计"]
category: "框架"
draft: false
---
## 从 CRUD 说开去

CRUD 是程序员的自我调侃：每天写增删改查、写接口包装，需求一个接一个，逻辑大同小异。这类工作恰恰是互联网公司里最消耗研发人力的部分——同一个功能在不同业务里被反复实现，既没有抽成组件，也没有沉淀成物料，于是每次需求都要重新走一遍研发、测试、交付的完整链路，人员投入成倍增加，测试也在重复同样的验证。

对个人而言，长期做 CRUD 几乎不会带来技术成长，它只是成长路上的一个阶段；站在技术部门的角度，则希望用更少的人交付更多的能力。组件化、物料化、低代码编排之所以不断蚕食 CRUD 的领地，原因就在这里——把重复的部分抽出来做成中间件，剩下的才是真正需要动脑的业务逻辑。

本章要做的事情正是如此：把散落在各个业务系统里的定时任务能力，抽成一个可复用的分布式调度中间件。

## 需求背景：单机定时任务的算力天花板

在互联网业务中，总有那么一类功能或独立服务专门处理定时任务，比如：扫描库表里待结算的日息、扫描待开始的活动状态、扫描用户会员过期时间、处理异常流程的补偿动作，等等。

系统早期，一台单机跑定时任务足以支撑业务体量。但随着业务规模增长，承载量不断加大，单机任务系统就扛不住了。举个直观的例子：每天 0 点到 3 点之间要扫描贷款日息，单机处理能力有限时，往往到了第二天 0 点，前一天的账还没算完，任务开始堆积。

这时候需要的就是分布式任务系统：把同一个作业分散到多个服务实例节点上去执行，用横向扩容的方式增强整个服务的运算承载能力。

## 方案设计：让每个实例成为调度算力节点

要让多个服务实例共同承担调度，必须通过引入中间件的方式，把每个实例都变成调度体系中的一份算力。落到具体实现上，需要做两件事：一是把 SpringBoot 中 `CronTrigger` 的单线程任务能力扩充为支持并发；二是把算力服务发布到注册中心，由统一的控制台来掌控。

![分布式任务调度简化使用封装设计]![图 01](/images/juejin/framework/juejin-springboot-middleware-15-springboot-distributed-task-scheduling-01.png)

上面这张架构简图就是整套 Redis/ZooKeeper 分布式任务调度的骨架，可以拆成三层来看：

- 底层依赖：SpringBoot 的配置加载机制、ZooKeeper 注册中心、Spring 提供的 scheduling `CronTask`。
- 核心改造：把 Spring 原生的单线程任务包装成支持多线程的形态；通过自定义注解扫描把任务信息发布到 ZooKeeper；各节点监听自己在注册中心上的状态变化，据此启动或停止本地的任务。
- 两端职责：一块是业务系统引入的任务中间件，负责把任务信息上报到注册中心；另一块是调度控制后台，负责对任务执行启动、停止等操作。

控制台并不直接调用业务服务，而是通过改写 ZooKeeper 节点上的指令数据，由各实例自己监听、自己执行——这也是后面灾备能力能够自然扩展出来的原因。

## 技术实现

### 工程结构与模块职责

中间件以 starter 形式组织，核心包结构如下：

```text
schedule-spring-boot-starter
└── src/main/java/cn.bugstack.middleware.schedule
    ├── annotation      // DcsScheduled、EnableDcsScheduling、InstructStatus
    ├── config          // DcsSchedulingConfiguration、StarterAutoConfig、StarterServiceProperties
    ├── domain          // ExecOrder、Instruct、DcsScheduleInfo、DcsServerNode、DataCollect
    ├── export          // DcsScheduleResource
    ├── service         // ZkCuratorServer、HeartbeatService
    ├── task            // TaskScheduler、ScheduledTask、SchedulingConfig、SchedulingRunnable
    ├── util
    └── DoJoinPoint     // 任务执行埋点切面
└── src/main/resources/META_INF/spring.factories
```

![中间件核心类关系]![图 02](/images/juejin/framework/juejin-springboot-middleware-15-springboot-distributed-task-scheduling-02.png)

结合类关系图，各包的分工可以这样理解：

- `EnableDcsScheduling` 与 `DcsScheduled`：两个自定义注解，前者开启分布式调度能力，后者标注在被调度的方法上。
- `config` 包：承载配置定义与各项服务的初始化，包括启动任务、连接 ZooKeeper、挂载节点。
- `ZkCuratorServer`：把 ZooKeeper 的操作收敛到一起，负责初始化连接、创建节点、挂载数据以及注册节点监听。控制台对任务的启停，本质上就是对节点的写操作，实例端靠监听接收指令再改变本地任务状态。
- `task` 包：对 Spring `Schedule` 的增强，把原本单线程的执行模型改造成多线程并发。
- `DoJoinPoint`：任务切面，目前只做耗时监控；实际生产中完全可以把这些数据采集回服务端，由控制台渲染成执行图表。

### 两个自定义注解

启动注解负责把中间件装配起来：

```java
@Target({ElementType.TYPE})
@Retention(RetentionPolicy.RUNTIME)
@Import({DcsSchedulingConfiguration.class})
@ImportAutoConfiguration({SchedulingConfig.class, CronTaskRegister.class, DoJoinPoint.class})
@ComponentScan("cn.bugstack.middleware.*")
public @interface EnableDcsScheduling {
}
```

- 它被配置在应用的 `XxxApplication` 上，用于开启整条中间件链路。
- `RetentionPolicy.RUNTIME` 保证注解在运行时依然保留在类文件中，可以被反射读取。
- `@Import` 引入入口配置类，程序启动时即会进入我们自己定义的逻辑，完成配置初始化、服务启动、节点挂载。
- `@ComponentScan` 指定扫描范围，这里指向中间件自身所在的包，否则切面等组件不会被发现。

任务注解则把一个普通方法标记为可被调度：

```java
@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
public @interface DcsScheduled {
    String desc() default "缺省";        // 任务描述，控制台上展示
    String cron() default "";           // cron 表达式，如 0 0/30 8-10 * * *
    boolean autoStartup() default true; // 是否随应用启动自动开启
}
```

`@Target(ElementType.METHOD)` 决定了它作用在方法粒度上，只有这样，方法才能被任务系统采集到并纳入控制。

### 初始化：从注解扫描到节点挂载

`DcsSchedulingConfiguration` 承担整个服务的初始化，动作包括初始化配置、初始化 ZooKeeper 服务、启动任务、挂载节点和心跳监听。

#### 扫描自定义注解

```java
@Override
public Object postProcessAfterInitialization(Object bean, String beanName) throws BeansException {
    Class<?> targetClass = AopProxyUtils.ultimateTargetClass(bean);
    if (this.nonAnnotatedClasses.contains(targetClass)) return bean;
    Method[] methods = ReflectionUtils.getAllDeclaredMethods(bean.getClass());
    if (methods == null) return bean;
    for (Method method : methods) {
        DcsScheduled dcsScheduled = AnnotationUtils.findAnnotation(method, DcsScheduled.class);
        // 注意：CGLIB 代理会导致同一方法被解析两次，用注解数量做一次过滤
        if (null == dcsScheduled || 0 == method.getDeclaredAnnotations().length) continue;
        List<ExecOrder> execOrderList = Constants.execOrderMap.computeIfAbsent(beanName, k -> new ArrayList<>());
        ExecOrder execOrder = new ExecOrder();
        execOrder.setBean(bean);
        execOrder.setBeanName(beanName);
        execOrder.setMethodName(method.getName());
        execOrder.setDesc(dcsScheduled.desc());
        execOrder.setCron(dcsScheduled.cron());
        execOrder.setAutoStartup(dcsScheduled.autoStartup());
        execOrderList.add(execOrder);
        this.nonAnnotatedClasses.add(targetClass);
    }
    return bean;
}
```

实现 `BeanPostProcessor.postProcessAfterInitialization`，就可以在每个 Bean 实例化完成后扫描一遍方法上的 `@DcsScheduled`。这里踩过一个坑：同一个方法会被解析出两次，因为 CGLIB 代理会把方法信息重复带出来，用 `method.getDeclaredAnnotations()` 做一次短路判断即可过滤。扫描结果统一汇总到 `Constants.execOrderMap`，等 Spring 容器初始化完成后再由中间件消费。

#### 初始化 ZooKeeper 服务

```java
private void init_server(ApplicationContext applicationContext) {
    try {
        // 1. 获取 ZK 连接
        CuratorFramework client = ZkCuratorServer.getClient(Constants.Global.zkAddress);
        // 2. 组装节点路径：根路径 / server / 服务标识 / ip / 本机 IP
        path_root_server = StrUtil.joinStr(path_root, LINE, "server", LINE, schedulerServerId);
        path_root_server_ip = StrUtil.joinStr(path_root_server, LINE, "ip", LINE, Constants.Global.ip);
        // 3. 递归删除本机旧节点，再重新创建（避免历史脏数据）
        ZkCuratorServer.deletingChildrenIfNeeded(client, path_root_server_ip);
        ZkCuratorServer.createNode(client, path_root_server_ip);
        ZkCuratorServer.setData(client, path_root_server, schedulerServerName);
        // 4. 创建指令根节点并挂上监听
        ZkCuratorServer.createNodeSimple(client, Constants.Global.path_root_exec);
        ZkCuratorServer.addTreeCacheListener(applicationContext, client, Constants.Global.path_root_exec);
    } catch (Exception e) {
        logger.error("middleware schedule init server error！", e);
        throw new RuntimeException(e);
    }
}
```

这段代码完成连接 ZooKeeper、初始化约定好的节点，并注册 `addTreeCacheListener` 监听。监听的核心职责是接收分布式通知，据此控制本地任务的启停。

#### 启动自启任务

```java
private void init_task(ApplicationContext applicationContext) {
    CronTaskRegister cronTaskRegistrar = applicationContext.getBean(
            "bugstack-middlware-schedule-cronTaskRegister", CronTaskRegister.class);
    for (String beanName : Constants.execOrderMap.keySet()) {
        for (ExecOrder execOrder : Constants.execOrderMap.get(beanName)) {
            // 只有 autoStartup = true 的任务才会随应用启动
            if (!execOrder.getAutoStartup()) continue;
            SchedulingRunnable task = new SchedulingRunnable(
                    execOrder.getBean(), execOrder.getBeanName(), execOrder.getMethodName());
            cronTaskRegistrar.addCronTask(task, execOrder.getCron());
        }
    }
}
```

由于 Spring 默认的 `Scheduled` 是单线程执行的，这里统一改走扩展后的注册器，实现多线程并行，具体逻辑落在 `SchedulingRunnable` 中。

#### 节点监听：指令驱动任务状态

```java
public static void addTreeCacheListener(final ApplicationContext applicationContext,
                                        final CuratorFramework client, String path) throws Exception {
    TreeCache treeCache = new TreeCache(client, path);
    treeCache.start();
    treeCache.getListenable().addListener((curatorFramework, event) -> {
        if (null == event.getData()) return;
        byte[] eventData = event.getData().getData();
        // 基础校验：数据为空、不是完整 JSON 的一律忽略
        if (null == eventData || eventData.length < 1) return;
        String json = new String(eventData, Constants.Global.CHARSET_NAME);
        if ("".equals(json) || json.indexOf("{") != 0 || json.lastIndexOf("}") + 1 != json.length()) return;
        Instruct instruct = JSON.parseObject(json, Instruct.class);
        switch (event.getType()) {
            case NODE_ADDED:
            case NODE_UPDATED:
                // 只处理发给本机这台实例的指令
                if (Constants.Global.ip.equals(instruct.getIp())
                        && Constants.Global.schedulerServerId.equals(instruct.getSchedulerServerId())) {
                    CronTaskRegister cronTaskRegistrar = applicationContext.getBean(
                            "bugstack-middlware-schedule-cronTaskRegister", CronTaskRegister.class);
                    if (!applicationContext.containsBean(instruct.getBeanName())) return;
                    Object scheduleBean = applicationContext.getBean(instruct.getBeanName());
                    String statusPath = StrUtil.joinStr(path_root, LINE, "server", LINE,
                            instruct.getSchedulerServerId(), LINE, "ip", LINE, instruct.getIp(),
                            LINE, "clazz", LINE, instruct.getBeanName(), LINE, "method", LINE,
                            instruct.getMethodName(), "/status");
                    switch (instruct.getStatus()) {
                        case 0: // 停止
                            cronTaskRegistrar.removeCronTask(
                                    instruct.getBeanName() + "_" + instruct.getMethodName());
                            setData(client, statusPath, "0");
                            break;
                        case 1: // 启动
                            cronTaskRegistrar.addCronTask(new SchedulingRunnable(scheduleBean,
                                    instruct.getBeanName(), instruct.getMethodName()), instruct.getCron());
                            setData(client, statusPath, "1");
                            break;
                        case 2: // 刷新：先移除再按新 cron 重新注册
                            cronTaskRegistrar.removeCronTask(
                                    instruct.getBeanName() + "_" + instruct.getMethodName());
                            cronTaskRegistrar.addCronTask(new SchedulingRunnable(scheduleBean,
                                    instruct.getBeanName(), instruct.getMethodName()), instruct.getCron());
                            setData(client, statusPath, "1");
                            break;
                    }
                }
                break;
            case NODE_REMOVED:
            default:
                break;
        }
    });
}
```

ZooKeeper 的监听特性在这里被用到了极致：一旦节点内容发生变化就会收到通知，节点消失（实例宕机）同样会触发事件——这恰好是后续做灾备、任务漂移的核心触发点。代码中把指令解析成 `Instruct` 对象后，先做 IP 与服务标识的匹配，再根据 `status` 取 0/1/2 分别执行停止、启动、刷新，并把最新状态回写到 `status` 节点上，形成闭环。

#### 挂载节点

```java
private void init_node() throws Exception {
    for (String beanName : Constants.execOrderMap.keySet()) {
        for (ExecOrder execOrder : Constants.execOrderMap.get(beanName)) {
            String path_root_server_ip_clazz = StrUtil.joinStr(
                    path_root_server_ip, LINE, "clazz", LINE, execOrder.getBeanName());
            String path_root_server_ip_clazz_method = StrUtil.joinStr(
                    path_root_server_ip_clazz, LINE, "method", LINE, execOrder.getMethodName());
            String path_root_server_ip_clazz_method_status = StrUtil.joinStr(
                    path_root_server_ip_clazz, LINE, "method", LINE, execOrder.getMethodName(), "/status");
            // 逐级创建节点
            ZkCuratorServer.createNodeSimple(client, path_root_server_ip_clazz);
            ZkCuratorServer.createNodeSimple(client, path_root_server_ip_clazz_method);
            ZkCuratorServer.createNodeSimple(client, path_root_server_ip_clazz_method_status);
            // 任务元信息：临时节点
            ZkCuratorServer.appendPersistentData(client, path_root_server_ip_clazz_method + "/value",
                    JSON.toJSONString(execOrder));
            // 任务当前状态：永久节点，1=运行中，0=已停止
            ZkCuratorServer.setData(client, path_root_server_ip_clazz_method_status,
                    execOrder.getAutoStartup() ? "1" : "0");
        }
    }
}
```

控制台的任务列表正是从这些节点读出来的，所以路径设计必须清晰：根目录 → 服务 → IP → 类 → 方法，一条链完整描述了一个任务的身份。

### 多线程任务注册

```java
@Component("bugstack-middlware-schedule-cronTaskRegister")
public class CronTaskRegister implements DisposableBean {

    @Resource(name = "bugstack-middlware-schedule-taskScheduler")
    private TaskScheduler taskScheduler;

    public TaskScheduler getScheduler() {
        return this.taskScheduler;
    }

    public void addCronTask(SchedulingRunnable task, String cronExpression) {
        // 同一个 taskId 已存在则先移除，避免重复调度
        if (null != Constants.scheduledTasks.get(task.taskId())) {
            removeCronTask(task.taskId());
        }
        CronTask cronTask = new CronTask(task, cronExpression);
        Constants.scheduledTasks.put(task.taskId(), scheduleCronTask(cronTask));
    }

    public void removeCronTask(String taskId) {
        ScheduledTask scheduledTask = Constants.scheduledTasks.remove(taskId);
        if (scheduledTask == null) return;
        scheduledTask.cancel(); // 内部执行 future.cancel(true)
    }
}
```

这一层把「加任务 / 删任务」封装成稳定接口，任务标识统一用 `beanName_methodName` 拼接，方便监听端按下发的指令精确定位并取消调度。

### 可扩展的 AOP 埋点

```java
@Aspect
@Component("bugstack-middleware-schedule")
public class DoJoinPoint {

    private Logger logger = LoggerFactory.getLogger(DoJoinPoint.class);

    @Pointcut("@annotation(cn.bugstack.middleware.schedule.annotation.DcsScheduled)")
    public void aopPoint() {
    }

    @Around("aopPoint()")
    public Object doRouter(ProceedingJoinPoint jp) throws Throwable {
        long begin = System.currentTimeMillis();
        Method method = getMethod(jp);
        try {
            return jp.proceed();
        } finally {
            long end = System.currentTimeMillis();
            logger.info("\nbugstack middleware schedule method：{}.{} take time(m)：{}",
                    jp.getTarget().getClass().getSimpleName(), method.getName(), (end - begin));
        }
    }
}
```

注意启动注解里的 `@ComponentScan("cn.bugstack.middleware.*")`，切面之所以生效，靠的就是这条扫描路径；扫描范围不对，切面会静默失效。目前切面只打印执行耗时，若需要采集任务执行的明细，这里是最自然的扩展点。

## 测试验证

### 测试工程

验证工程结构很简单，只定义了三个任务类：

```text
schedule-spring-boot-starter-test
└── src/main/java/cn.bugstack.middleware.test
    ├── task/DemoTaskOne.java、DemoTaskTwo.java、DemoTaskThree.java
    └── ApiTestApplication.java
```

Maven 中引入已经开发好的中间件：

```xml
<dependency>
    <groupId>cn.bugstack.middleware</groupId>
    <artifactId>schedule-spring-boot-starter</artifactId>
    <version>1.0.0-SNAPSHOT</version>
</dependency>
```

任务类的写法与普通 Bean 无异，差别只在注解：

```java
@Component("demoTaskOne")
public class DemoTaskOne {

    @DcsScheduled(cron = "0/3 * * * * *", desc = "01定时任务执行测试：taskMethod01", autoStartup = true)
    public void taskMethod01() {
        try {
            Thread.sleep(100);
        } catch (InterruptedException ignored) {
        }
        System.out.println("01定时任务执行测试：taskMethod01");
    }

    @DcsScheduled(cron = "0/5 * * * * *", desc = "01定时任务执行测试：taskMethod02", autoStartup = false)
    public void taskMethod02() {
        try {
            Thread.sleep(35);
        } catch (InterruptedException ignored) {
        }
        System.out.println("01定时任务执行测试：taskMethod02");
    }
}
```

三个任务类的配置方式一致，只是 cron 表达式不同；其中 `autoStartup = false` 的方法启动时不会被激活，等控制台下发指令后才跑起来。

### 启动 ZooKeeper

- 下载地址：<https://zookeeper.apache.org/releases.html>
- 配置 `conf/zoo.cfg`，把 `dataDir` 指到本地创建的数据目录：

```properties
# dataDir 指向自己在 zookeeper 目录下创建的数据文件夹
dataDir=D:\zookeeper-3.4.5\data
```

- 启动：`bin>zkServer.cmd`

### 观察任务日志

```java
@SpringBootApplication
@EnableDcsScheduling
public class ApiTestApplication {
    public static void main(String[] args) {
        SpringApplication.run(ApiTestApplication.class, args);
    }
}
```

启动后，配置了自动启动的任务立即生效：

```text
23:16:36.016  INFO  c.b.middleware.test.ApiTestApplication : Started ApiTestApplication in 4.279 seconds
01定时任务执行测试：taskMethod01
23:16:36.109  INFO  [uleThreadPool-1] c.b.middleware.schedule.DoJoinPoint :
bugstack middleware schedule method：DemoTaskOne.taskMethod01 take time(m)：103
01定时任务执行测试：taskMethod01
23:16:39.102  INFO  [uleThreadPool-3] c.b.middleware.schedule.DoJoinPoint :
bugstack middleware schedule method：DemoTaskOne.taskMethod01 take time(m)：100
02定时任务执行测试：taskMethod02
23:16:40.002  INFO  [uleThreadPool-2] c.b.middleware.schedule.DoJoinPoint :
bugstack middleware schedule method：DemoTaskTwo.taskMethod02 take time(m)：1
```

日志里的线程名值得留意：`uleThreadPool-1`、`uleThreadPool-2`、`uleThreadPool-3` 各不相同，说明任务已经跑在调度线程池上并行执行，单线程瓶颈被打破。

### 调度控制台

控制台工程只做一件事：读写 ZooKeeper。它通过同一个 starter 完成对任务节点的查询与指令下发。

```java
@SpringBootApplication
public class ImcApplication extends SpringBootServletInitializer {
    @Override
    protected SpringApplicationBuilder configure(SpringApplicationBuilder builder) {
        return builder.sources(ImcApplication.class);
    }
    public static void main(String[] args) {
        SpringApplication.run(ImcApplication.class, args);
    }
}
```

![控制台运行效果]![图 03](/images/juejin/framework/juejin-springboot-middleware-15-springboot-distributed-task-scheduling-03.png)

在控制台上选中某个任务执行启停操作后，回到任务服务观察日志，就能看到对应方法的执行被立即开启或中断。启动、停止、刷新三种指令，最终都体现为一次 ZooKeeper 节点的内容变更。

## 小结

这一章把 SpringBoot、自定义注解与配置、任务服务扩展、ZooKeeper 特性、控制台等多个技术点串成了一条线，做出了一个分布式任务组件与调度平台的雏形。

撇开注册中心的实现细节不谈，任务本身的扩展并不复杂，难的是把注册中心、注解扫描、节点监听、线程池调度这些分散的能力拼装成一个自洽的整体闭环。类似思路在 RPC 框架里也用得到——之前用 Redis 做注册中心，换成 ZooKeeper 同样可以扩展出等价的能力。

任何单一技术栈单独放着，都很难体现它真正的价值；当它们为了一个具体需求被组合起来时，各自的能力才会被放大。学习中间件开发也是如此：把学到的东西不断融会贯通，再去升级自己想做的功能，掌握起来会顺畅得多。

> 本文基于本人已购掘金小册《SpringBoot 中间件设计和开发》（小傅哥）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
