package com.nepu.dongyoutong;

import java.io.IOException;
import java.net.CookieHandler;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.CookieStore;
import java.net.URI;
import java.util.List;
import java.util.Map;

/**
 * 两个 cookie 罐子，按**当前线程**分派。
 *
 * ================================================================
 * 🔴 为什么要分成两个罐子（2026-12-07，用户报「切账号以后学习页掉登录」）
 * ================================================================
 * `HttpURLConnection` 取 cookie 只有一条路：`CookieHandler.getDefault()`。
 * 那是**全进程静态唯一**的一份。项目原本在 MainActivity 里直接
 * `setDefault(new CookieManager(...))`，于是「学习」页的登录态和签到模块的
 * 登录态挤在同一个罐子里 —— 签到模块要「给别的账号签」，唯一能做的就是
 *
 *     cxClearCookies()   // 把 .chaoxing.com 那几十条清掉
 *     cxLoadCookies(别人的)
 *
 * 这一刀砍的是**共享**的罐子：「学习」页的 UID/_uid/vc3 一起没了，
 * 它下一次请求就被当成没登录，界面上写「登录态过期」。
 * 而学习页那边又会在后台扫描时把罐子灌回主账号，签到这边于是也报过期 ——
 * 两边互相踩，谁报错取决于谁先发请求。
 *
 * 现在把「签到模块专用的那一份」单独拎出来，靠 `SIGN` 这个 ThreadLocal 路由：
 *
 *   · 普通请求（学习页、教务、洗衣、水控…）：`SIGN` 没设 → 走 `super` 那份，
 *     **行为和以前逐字节一致**，不需要改任何调用点；
 *   · 签到模块的请求：`NativeBridge.signReq` 在丢进线程池的执行体里
 *     `enterSign()`，同一个连接里的 `get/put` 全部落到 `signMgr`，
 *     请求结束 `exitSign()`。
 *
 * 为什么用 ThreadLocal 而不是「请求前后把 setDefault 换成另一个罐子再换回来」：
 * 那种写法在两个池线程并发时会**互相看到对方的临时罐子** —— 学习页拿着别人的
 * cookie 去请求，签到的拿着主账号的 cookie 去签，串号且不报错（服务端只会回
 * 一句「您已签到过了」）。ThreadLocal 按线程走，天然不重叠。
 *
 * ================================================================
 * 🔴 为什么 extends CookieManager 而不是 extends CookieHandler
 * ================================================================
 * 项目里已经有五处在写 `CookieHandler.getDefault() instanceof CookieManager`
 * （CxNet.store、NativeBridge 的 cxDumpCookies/cxClearCookies/hasLogin、
 * WebActivity.injectCookies）。继承 CookieHandler 的话这些判断全部变假，
 * 学习页会在**没有任何报错**的情况下失去 cookie 注入能力 —— 那种故障最难查。
 * extends CookieManager 让 `instanceof CookieManager` 继续为真，
 * `getCookieStore()` 也仍然返回主罐子（super 的），老代码一行不用改。
 */
public final class CxJar extends CookieManager {

    /** 这条线程上的请求该用哪个罐子。null = 用主罐子。 */
    private static final ThreadLocal<Boolean> SIGN = new ThreadLocal<Boolean>();

    private static CxJar instance;

    /** 签到模块专用的那一个。生命周期跟进程一致。 */
    private final CookieManager signMgr =
            new CookieManager(null, CookiePolicy.ACCEPT_ALL);

    public CxJar() {
        super(null, CookiePolicy.ACCEPT_ALL);
    }

    /**
     * 装上去。MainActivity.onCreate 里调一次，替代原来的 `setDefault(...)`。
     *
     * 重复调用无副作用（进程重建时会再走一次 onCreate）。
     */
    public static void install() {
        CxJar j = new CxJar();
        instance = j;
        CookieHandler.setDefault(j);
    }

    public static CxJar get() {
        return instance;
    }

    /** 标记「这条线程接下来发的是签到模块的请求」。必须配 exitSign。 */
    static void enterSign() {
        SIGN.set(Boolean.TRUE);
    }

    static void exitSign() {
        SIGN.remove();
    }

    static boolean inSign() {
        return SIGN.get() != null;
    }

    /** 签到罐子（给 CxNet 的按罐子重载用）。没有安装时返回 null。 */
    static CookieStore signStore() {
        CxJar j = instance;
        if (j == null) return null;
        try {
            return j.signMgr.getCookieStore();
        } catch (Throwable t) {
            return null;
        }
    }

    // ------------------------------------------------------- 路由

    @Override
    public Map<String, List<String>> get(URI uri, Map<String, List<String>> requestHeaders)
            throws IOException {
        if (inSign()) return signMgr.get(uri, requestHeaders);
        return super.get(uri, requestHeaders);
    }

    @Override
    public void put(URI uri, Map<String, List<String>> responseHeaders) throws IOException {
        if (inSign()) {
            signMgr.put(uri, responseHeaders);
            return;
        }
        super.put(uri, responseHeaders);
    }
}
