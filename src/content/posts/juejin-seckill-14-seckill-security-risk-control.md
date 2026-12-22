---
title: "魔高一丈：秒杀系统的黑灰产攻防与风控落地"
published: 2024-10-18
description: "从黑灰产产业链与攻击手法出发，拆解平台级与应用级风控思路，并给出秒杀系统中可扩展拦截器、滑动窗口限流与配置化落地的完整实践。"
tags: ["秒杀", "高并发", "秒杀系统", "安全风控", "黑灰产"]
category: "秒杀"
draft: false
---
## 黑灰产不是传统黑客：业务风控的新战场

世界经济论坛曾预计，网络黑灰产的市场效益将比肩世界第三大经济体，网络犯罪也会成为未来十年最受关注的风险之一。这个判断放在互联网业务里并不抽象：黄牛、薅羊毛、刷单、恶意注册，几乎构成了每个有交易场景产品的“影子”。2015 年之前，谈安全更多是在讲系统安全、网络安全和应用安全，攻防核心是漏洞；2015 年之后，业务爆炸式增长，黑灰产团伙的盈利模式也从“攻破系统”转向“利用业务风控缺失大规模牟利”，并形成了分工明确的产业链。

一个很现实的对比是：以头部平台今天的安全能力，真正能入侵系统并获利的黑客已经很少，但每天仍有大量黑灰产在平台里薅羊毛、刷单、抢券。也就是说，业务系统面对的风险不再只是“被攻破”，还包括持续性的嗅探、觊觎和骚扰。安全与黑灰产都是很大的话题，这里只聚焦业务侧的主要挑战和可行方案。

## 黑灰产的产业链与攻击手法

网络黑灰产可以理解为借助互联网技术和平台，有组织、有目的、有分工且规模化的网络违法犯罪。灰产通常游走在法律边缘，为黑产提供辅助。产业链大致分三层：上游提供资源，比如手机黑卡、公民个人信息、商业秘密、动态代理等；中游开发定制工具，用自动化方式利用这些资源实施违法犯罪；下游把“成果”交易变现，涉及各类黑灰色交易和支付渠道。

它的特点也很鲜明：生态化、多样化，借势发展获取巨额利益；链条化、逐利化，分工不断细化；国际化、低龄化，跨地域和年轻型比例上升；高科技、迭代快，技术手段紧跟行业趋势。换句话说，对手不是散兵游勇，也不是普通小白，而是有组织、跨地域、有技术积累的团伙。我们在明处，他们在暗处，我们制定的策略会被反复研究、测试，直到找到绕过方式。这场对抗注定是“道高一尺，魔高一丈”的长期拉锯。

与普通黑客不同，黑灰产也会用 DDoS、Web 攻击等手段，但更多时候目的不是破坏系统，而是钻进系统获利：抢优惠券、抢占秒杀品、薅羊毛。这里要特别提恶意注册。账号就是身份，是薅羊毛、刷流量、刷单等行为的前提，黑灰产会批量注册垃圾账号，再发动后续攻击。

常规应用防护里，我们可能按手机号或身份证限制注册，比如一个手机号只能注册一个账号。这种规则对小黄牛有效，对专业黑灰产却形同虚设：他们手里有大量真实且有效的手机号和身份证号，完全可以通过实名认证。更棘手的是，黑灰产有“AI + 人工”的验证码破解平台，AI 识别不了时，人工团队可以在数秒内完成验证。

![图 01](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-01.png)

## 风控的基本思路：先查明正身，再分层防护

面对恶意注册，第一步是查明正身、核验身份。最基础的规则是找“同一性”：不同账号是否绑定了同一手机号、同一收货地址、同一 IP、同一设备 ID、同一支付 ID，是否呈现同一历史行为或同一地理位置。再进一步，可以看不同用户的聚集性特征，比如同样的 IP、同样的 WiFi、同样的操作路径、同样的地理位置。

这些规则说明，黑灰产对抗是一个系统性问题，没有一招制胜的奇招。关键还是构建基于大数据和 AI 的智能反诈平台，先形成平台级防护能力，再延伸到应用级和产品级防护。可以粗略分成三层：

| 层级 | 主要作用 | 典型手段 |
| --- | --- | --- |
| 平台级 | 清洗入口流量，识别团伙与异常 | 风控平台、策略中心、黑名单、设备指纹、大数据计算 |
| 应用级 | 贴近业务做细粒度拦截 | 单机限流、IP/设备限制、用户级限制、人机验证 |
| 产品与技术 | 减少逻辑漏洞，提升攻击成本 | 活动规则设计、购买限制、防御性编程 |

## 平台级风控的典型架构

平台级防护是目前最有效的手段之一。中大型互联网企业会自建安全风控平台，云厂商也提供成熟服务。典型做法是把风控平台放在用户和应用服务之间，对进入的流量做清洗，过滤 DDoS、Web 攻击、爬虫和黄牛等恶意流量。经过平台级防护后，流量相对安全，但不会完全纯净，所以应用层还需要继续清洗和防护，比如验证码、业务黑名单、单机限流等。

![图 02](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-02.png)

构建风控平台时，几个模块比较关键：配置中心、策略中心、计算中心、数据中心、处置中心和控制台。请求进入平台后，先根据控制台的配置进入策略中心，选择合适的执行策略，例如限流或防黄牛；策略中心执行时依赖计算中心，计算中心通常包含在线计算、离线计算和近线计算；计算中心又依赖数据中心，数据源包括应用回流数据、离线分析数据和其他沉淀数据，比如腾讯内部的黑名单库。策略执行完成后，再按控制台配置选择处置结果：放行、拒绝，或者增加安全验证码等。

![图 03](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-03.png)

行业内已有一些成熟且接入方便的风控方案，背后都是顶级安全团队和研发投入。对中小型企业来说，自身防护不可缺，但接入行业解决方案也是值得考虑的选择，例如阿里云运营反欺诈系统、腾讯天御与防水墙、网易易盾等。

## 应用级防护：限流、人机验证与产品逻辑

平台级防护不是说应用级就可以忽略。面对非专业级灰产，应用级防护仍然能发挥关键作用。我们在狙击黄牛时发现，不少黄牛是在校学生，有时间和一定技术水平，可以写脚本帮非技术用户抢单。学生黄牛的技术能力和资源比不上专业黑灰产，但明显高于普通用户，针对这类对手，应用级防护是有效的。

应用级防护主要着力在频率限制、人机安全验证和业务安全验证。

### 频率限制

单机通用限流是常见做法，比如把单机下单速度限制在 500/s。相比平台级限流，单机限流更贴近具体业务，调整也更方便。IP 和设备限制属于传统方案，在缺少平台级防护时不可或缺，秒杀系统里也提供了类似实现。用户级限制则与 IP/设备限制相辅相成：应用系统识别出某用户的异常行为后，可以进行封号、锁定、拒绝服务等处置，并把数据回流到数据中心，供后续离线分析。

### 人机安全验证

普通验证码是很多人想到的第一种接口防刷手段，比如文字验证码、算术验证码、答题验证码。它们在离散普通用户前端流量方面有作用，但如果把防黄牛的希望寄托在普通验证码上，就不可行了。OCR 技术和打码平台早已攻克普通验证码，甚至可能误伤大片普通用户。这也是秒杀系统没有内置普通验证码的原因。

2014 年谷歌提出 noCAPTCHA reCAPTCHA：页面只给一个“我不是机器人”的复选框，看起来打个勾就能通过，玄机在于打勾之后，风险分析引擎会做一系列无缝检查，分析鼠标轨迹等特征；如果仍不能确定是否为机器人，再弹出复杂的图案识别。相比传统验证码，它既对普通用户友好，又能更精准地识别机器。

![图 04](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-04.gif)

国内互联网企业后来普遍采用滑块验证码，原理类似：采集访问频率、轨迹、地理位置、历史记录等多维度数据，判断操作者是否为机器。滑动验证码显著提升了体验，在风控平台支撑下还能演化出多种用户友好型玩法。比如登录阿里云时，普通登录不会提示验证码，但把 IP 切到国外后，就可能出现验证码。滑动验证码并非万无一失，但模拟滑动行为需要比较强的破解能力，能大幅提升攻击成本。需要安全验证码时，建议优先考虑这类具备人机识别能力的方案。

![图 05](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-05.png)

### 产品逻辑与技术防御

平台级和应用级防护之外，产品逻辑和技术防御同样不能忽视。产品逻辑防御，是指在设计活动规则时保持严谨，比如设置购买金额门槛、用户人群限制等。易盾分享过一个案例：平台设置“一次购买金额达 200 元即可包邮”，但平台方有不同仓库，一次购物可能拆成两个订单。用户只想买 100 元的洗发水，为了凑包邮，会同时买另一件商品；由于分属不同仓库，订单被拆开，用户再退掉不想要的商品，包邮目的却达到了。这个漏洞一旦被批量利用，商品订单量会瞬间上涨，随后大量退货，真实用户反而买不到。

再强的平台级防护，如果产品逻辑存在严重漏洞，也会被绕过。技术防御同样关键，也就是常说的防御性编程：无论如何不要留下明显的代码缺陷。

## 秒杀系统中的可扩展风控实践

理解了平台级和应用级防护，就能明白：简单而显而易见的防御手段，往往只能防君子不防小人。构建应用系统时，要充分认识对手的强大和自身的局限，不要把希望寄托在几行代码上。因此，秒杀系统安全防护的重点不是一上来就提供多强的现成能力，而是赋予系统可扩展的安全能力，再在此基础上提供少量常见防护，比如 IP 防护等。

秒杀系统设计了多重风控校验拦截模块和风控扩展点。请求进入系统后，先做安全风控校验和鉴权拦截校验，全部通过才抵达目标资源并执行。

![图 06](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-06.png)

### 模型与拦截器

风控模型中有几个关键类和接口：

- `SecurityRuleChainService`：安全规则链式服务接口，需要增加特定类型防护能力时，实现该接口即可；
- `SecurityRulesConfiguration`：安全服务配置，包括是否启用相关服务、具体配置参数，与 `security-rules.yml` 配套使用；
- `SlidingWindowLimitService`：滑动窗口服务，提供基于 Redis ZSet 的默认实现；
- `SecurityRulesInterceptor`：安全服务拦截器，请求进入系统后会被它拦截。

![图 07](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-07.png)

安全拦截器的时序大致是：请求进入后先做 IP 安全校验；IP 安全通过后，继续执行账号、资源、业务自定义等多个安全规则服务；任一规则未通过就停止继续执行并输出特定信息；规则服务未通过时可以自定义处置策略，比如返回拒绝文案或开启验证码（秒杀系统暂未提供验证码）。时序图中展示的是系统自带的默认安全服务，需要时可以扩展、调整。

![图 08](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-08.png)

拦截器通过实现 `HandlerInterceptor` 完成安全规则链的执行，核心代码如下：

```java
@Component
public class SecurityRulesInterceptor implements HandlerInterceptor {

    @Resource
    private List<SecurityRuleChainService> securityRuleChainServices;

    private List<SecurityRuleChainService> getSecurityRuleChainServices() {
        if (CollectionUtils.isEmpty(securityRuleChainServices)) {
            return new ArrayList<>();
        }
        return securityRuleChainServices
                .stream()
                .sorted(Comparator.comparing(SecurityRuleChainService::getOrder))
                .collect(Collectors.toList());
    }

    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        for (SecurityRuleChainService securityRuleChainService : getSecurityRuleChainServices()) {
            if (!securityRuleChainService.run(request, response)) {
                return false;
            }
        }
        return true;
    }
}
```

拦截器写好后要注册到 `InterceptorRegistry`：

```java
@Configuration
public class SecurityAdapter implements WebMvcConfigurer {
    @Resource
    private AuthInterceptor authInterceptor;
    @Resource
    private SecurityRulesInterceptor securityRulesInterceptor;

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(authInterceptor).addPathPatterns("/**");
        registry.addInterceptor(securityRulesInterceptor).addPathPatterns("/**");
    }
}
```

### 滑动窗口限流

系统限流常用三种算法：计数器、令牌桶和漏桶。计数器限流又分固定窗口和滑动窗口。统计 1:00 到 2:00 之间的请求数量，是固定窗口；统计过去 5 分钟内的请求数量，则属于滑动窗口。

![图 09](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-09.png)

秒杀系统定义了 `SlidingWindowLimitService`，并提供基于 Redis ZSet 的实现：

```java
public interface SlidingWindowLimitService {
    /**
     * @param userActionKey 用户及行为标识
     * @param period        限流周期，单位毫秒
     * @param size          滑动窗口大小
     * @return 是否通过
     */
    boolean pass(String userActionKey, int period, int size);
}

@Component
public class DefaultSlidingWindowLimitService implements SlidingWindowLimitService {

    @Resource
    private RedisTemplate<String, Object> redisTemplate;

    @Override
    public boolean pass(String userActionKey, int windowPeriod, int windowSize) {
        long current = System.currentTimeMillis();
        long length = windowPeriod * windowSize;
        long start = current - length;
        long expireTime = length + windowPeriod;
        redisTemplate.opsForZSet().add(userActionKey, String.valueOf(current), current);
        // 移除 [0, start] 区间内的旧记录
        redisTemplate.opsForZSet().removeRangeByScore(userActionKey, 0, start);
        // 统计当前窗口内的记录数
        Long count = redisTemplate.opsForZSet().zCard(userActionKey);
        // 过期时间设为窗口长度再加一个时间间隔
        redisTemplate.expire(userActionKey, expireTime, TimeUnit.MILLISECONDS);
        if (count == null) {
            return false;
        }
        return count <= windowSize;
    }
}
```

### 配置化与验证

配置中心是安全风控不可缺少的部分：是否启用安全服务、单个规则的开关和参数，都需要独立、易用的配置。秒杀系统增加了 `start/src/main/resources/security-rules.yml` 和对应配置类。`rules.enable` 是总开关，决定是否启用安全服务；`ipRule`、`pathRule`、`accountRule` 是具体安全规则配置，可以独立控制是否启用。

```yml
rules:
  enable: false
  ipRule:
    enable: true
    windowPeriod: 1000
    windowSize: 5
  pathRule:
    enable: true
    windowPeriod: 1000
    windowSize: 5
    urlPaths:
    - path: /**
    - path: /flash-orders
      enable: true
      windowPeriod: 1000
      windowSize: 3
  accountRule:
    enable: true
```

与 yml 对应的配置类在系统启动后自动注入。这里使用了 `YamlPropertySourceFactory`，因为 Spring Boot 默认不支持这种自定义 yml 类型文件的注入。配置路径规则时可以用 URL 模板，`/**` 表示匹配所有路径，路径解析和匹配由 `isPathMatchTemplate` 方法负责。

```java
@Data
@Accessors(chain = true)
@PropertySource(value = "classpath:security-rules.yml", factory = YamlPropertySourceFactory.class)
@Component
@ConfigurationProperties(prefix = "rules")
public class SecurityRulesConfiguration {
    private boolean enable;

    private Rule ipRule;
    private PathRule pathRule;
    private Rule accountRule;

    public Rule getIpRule() {
        if (ipRule == null || !ipRule.isEnable() || !this.isEnable()) {
            return new Rule().setEnable(false);
        }
        return new Rule()
                .setEnable(ipRule.isEnable())
                .setWindowPeriod(ipRule.getWindowPeriod())
                .setWindowSize(ipRule.getWindowSize());
    }

    public Rule getPathRule(String path) {
        if (StringUtils.isEmpty(path) || pathRule == null || CollectionUtils.isEmpty(pathRule.getUrlPaths())) {
            return new Rule().setEnable(false);
        }
        if (!this.isEnable() || !pathRule.isEnable()) {
            return new Rule().setEnable(false);
        }
        for (Rule rule : pathRule.getUrlPaths()) {
            if (StringUtils.isEmpty(rule.getPath())) {
                continue;
            }
            if (isPathMatchTemplate(rule.getPath(), path)) {
                return new Rule()
                        .setEnable(rule.isEnable())
                        .setPath(rule.getPath())
                        .setWindowPeriod(rule.getWindowPeriod() == 0 ? pathRule.getWindowPeriod() : rule.getWindowPeriod())
                        .setWindowSize(rule.getWindowSize() == 0 ? pathRule.getWindowSize() : rule.getWindowSize());
            }
        }
        return new Rule().setEnable(false);
    }

    public Rule getAccountRule() {
        if (accountRule == null || !accountRule.isEnable() || !this.isEnable()) {
            return new Rule().setEnable(false);
        }
        return new Rule().setEnable(accountRule.isEnable());
    }

    private boolean isPathMatchTemplate(String uriTemplate, String path) {
        PathPatternParser parser = new PathPatternParser();
        parser.setMatchOptionalTrailingSeparator(true);
        PathPattern pathPattern = parser.parse(uriTemplate);
        PathContainer pathContainer = toPathContainer(path);
        return pathPattern.matches(pathContainer);
    }

    private PathContainer toPathContainer(String path) {
        if (path == null) {
            return null;
        }
        return PathContainer.parsePath(path);
    }
}
```

最后启动系统验证安全规则。比如限定 5 秒内最多操作 2 次，超过 2 次就拒绝。

![图 10](/images/juejin/seckill/juejin-seckill-14-seckill-security-risk-control-10.png)

## 小结

黑灰产是业务系统的长期威胁，应对它需要多管齐下：平台级风控负责大流量清洗和团伙识别，应用级风控负责贴近业务的限流、人机验证和用户级处置，产品逻辑和技术防御则从源头减少漏洞。秒杀系统的实践重点，不是堆砌现成的强防护，而是把安全能力做成可扩展、可编排的规则链，再通过配置化让 IP、路径、账号等规则灵活生效。

安全攻防是斗智斗勇的持久战，技术升级会让对抗持续升级。黑灰产不会被彻底消灭，我们能做的是在可接受成本下，把它的影响压到低值。构建应用系统时切忌单打独斗，要整合资源、借力打力：在提供基础风控能力的同时，更重要的是结合自身产品形态，接入成熟的专业风控方案。

---
**本章节到此结束，欢迎在评论区留下你的收获和疑问。对于本文未提及或未讲清楚的地方，也欢迎批评指正。资源参考与延伸阅读：**《浅谈纵深防爬的“抗战”之路》《百度2020网络黑灰产犯罪研究报告》《社群编码识别黑灰产攻击实践》《腾讯的黑灰产对抗实践》《打击“薅羊毛”，看唯品会的黑灰产对抗实践》。

> 本文基于本人已购掘金小册《高并发秒杀的设计精要与实现》（秦二爷）学习后改写整理，配图为本博客重新制作，仅作个人学习记录。
