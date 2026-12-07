package com.nepu.dongyoutong;

import android.app.AlarmManager;
import android.app.NotificationManager;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.CalendarContract;
import android.provider.Settings;
import android.util.Base64;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * JS 与原生之间唯一的通道。
 *
 * 分工：这里**只负责发 HTTP 和带 cookie**，登录/解析全在 native.js 里。
 * 之所以不把解析也搬过来：WebView 有 DOMParser，按表头名字取列比在 Java 里
 * 手写 HTML 解析稳得多，而且解析逻辑只有一份（对照测试见 _lab/out/check_native_js.py）。
 *
 * 🔴 请求必须异步回：Android.req 是阻塞调用，如果让 JS 同步等，登录加同步
 *    要十几秒，整页会僵住 —— 转圈动画都不动，用户会以为死机了。
 *    所以这里丢线程池，完成后用 evaluateJavascript 回调 window.__nativeDone。
 */
public class NativeBridge {

    private static final String NOT_CONFIGURED = "{\"status\":0,\"body\":\"\",\"url\":\"\",\"kind\":\"school_not_configured\",\"error\":\"东油适配中\"}";

    private static boolean allowedRequestUrl(String value) {
        try {
            URL url = new URL(value);
            String host = url.getHost().toLowerCase(java.util.Locale.ROOT);
            if (!"https".equalsIgnoreCase(url.getProtocol())) return false;
            if (url.getPort() != -1 && url.getPort() != 443) return false;
            return host.equals("chaoxing.com") || host.endsWith(".chaoxing.com")
                    || host.equals("ilife798.com") || host.endsWith(".ilife798.com")
                    // 2026-11-29：趣智校园（宿舍洗澡热水）。
                    //   和 ilife798 是**同一类**：都是校园末端硬件平台的第三方
                    //   HTTP 服务，本机凭据只发给它自己，不跨站。
                    //   ⇒ 进请求闸是正经事，不是「顺手放开」。
                    || host.equals("china-qzxy.cn") || host.endsWith(".china-qzxy.cn")
                    // 2026-12-01：胖乖生活（共享洗衣机/洗鞋机）。
                    //   和 ilife798、china-qzxy 同一类：校园末端硬件平台的第三方
                    //   HTTP 服务，本机凭据（就一个 token）只发给自己，不跨站。
                    || host.equals("qiekj.com") || host.endsWith(".qiekj.com");
        } catch (Exception ignored) {
            return false;
        }
    }

    /**
     * 「这个地址能不能开进 App 内的窗口」—— `openWebEx` 用它。
     *
     * ================================================================
     * 为什么不是直接拿 allowedRequestUrl 用（2026-11-26 拆开）
     * ================================================================
     * `allowedRequestUrl` 是**请求闸**：`/api/cx/*` 那些带着学号密码出去的请求
     * 只准去超星和 ilife798。那个名单不能动 —— 它是凭据外流的最后一道门。
     *
     * 但「开窗口」是另一件事：它只决定**用户自己的手机屏幕上显示哪个网页**，
     * 一个字节的凭据都不经过它。两件事共用一个函数，结果就是「想开个 Tally
     * 表单」必须顺带把凭据闸也放开 —— 谁都不敢那么改，于是只能不开。
     *
     * 所以拆成两条：这里只负责「能开窗吗」，请求闸原样不动。
     *
     * 🔴 新增站点要写清楚理由和日期，别攒成一串没人敢动的名单。
     */
    private static boolean allowedWindowUrl(String value) {
        if (allowedRequestUrl(value)) return true;
        try {
            URL url = new URL(value);
            String host = url.getHost().toLowerCase(java.util.Locale.ROOT);
            if (!"https".equalsIgnoreCase(url.getProtocol())) return false;
            if (url.getPort() != -1 && url.getPort() != 443) return false;
            // 2026-11-26：问题反馈表单（用户自己做在 Tally 上，国内可访问）。
            if (host.equals("tally.so") || host.endsWith(".tally.so")) return true;
            // 2026-12-05：学校自己的域名（门户、WebVPN、教务都在 nepu.edu.cn
            //   及其子域上）。只放行开窗，凭据闸 allowedRequestUrl 没动。
            return host.equals("nepu.edu.cn") || host.endsWith(".nepu.edu.cn");
        } catch (Exception ignored) {
            return false;
        }
    }
    private static final String UA =
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    /** 导出的日历文件类型。日历 App 靠它认出「这是能导入的日程」。 */
    private static final String MIME_ICS = "text/calendar";

    private final WebView web;
    private final ExecutorService pool = Executors.newCachedThreadPool();

    public NativeBridge(WebView web) {
        this.web = web;
    }

    /** 发一个请求，结果异步回给 JS。参数与 native.js 里的 http() 一一对应。 */
    @JavascriptInterface
    public void req(final int id, final String method, final String path,
                    final String body, final String referer) {
        req2(id, method, path, body, referer, null);
    }

    /**
     * 带自定义请求头的版本。`headersJson` 形如 `{"authorization":"eyJ..."}`。
     *
     * 为什么需要单独一个方法而不是给 req 加参数：req 是既有接口，
     * native.js 里几十处调用都按 5 个参数写，改签名要全动一遍，风险不值得。
     *
     * 🔴 智慧门户的网关**只认请求头里的 `authorization`**（JWT 同时也在同名
     *    cookie 里，但只带 cookie 会 401「您正在尝试访问未授权的功能!」）。
     *    没有这个重载，门户的取数接口一个都调不通。
     */
    @JavascriptInterface
    public void req2(final int id, final String method, final String path,
                     final String body, final String referer, final String headersJson) {
        pool.execute(new Runnable() {
            @Override
            public void run() {
                // 不用「空白 final 在 try/catch 里各赋一次」的写法：javac 对
                // 这种 definite-assignment 的处理容易报莫名其妙的重复定义。
                String text;
                try {
                    text = doReq(method, path, body, referer, headersJson);
                } catch (Throwable t) {
                    text = fail(String.valueOf(t));
                }
                final String json = text;
                // evaluateJavascript 必须在 UI 线程
                web.post(new Runnable() {
                    @Override
                    public void run() {
                        web.evaluateJavascript(
                                "window.__nativeDone(" + id + "," + JSONObject.quote(json) + ")",
                                null);
                    }
                });
            }
        });
    }

    /**
     * 签到模块专用的请求通道：除了 cookie 用**另一个罐子**，其余完全一样。
     *
     * ================================================================
     * 🔴 为什么要单独一条通道（2026-12-07）
     * ================================================================
     * 签到模块要「给第二个账号签」，那就得让请求带上第二个账号的 cookie。
     * 而 `HttpURLConnection` 只有 `CookieHandler.getDefault()` 一个取 cookie 的地方，
     * 所以以前的做法是：把共享罐子里学习通那几十条清掉、灌进别人的
     * （`cxClearCookies` + `cxLoadCookies`）。
     *
     * 清的正是**学习页也在用**的那个罐子 —— 于是学习页下一次请求就被当成没登录，
     * 界面写「登录态过期」，而它自己后台扫描又会把主账号的 cookie 灌回去，
     * 反过来把签到这边顶掉。两边互相踩，谁报错看谁先发请求。
     *
     * 现在：CxJar 里有两份罐子，`enterSign()` 之后这条线程上的 `get/put`
     * 全部落在签到那一份上，学习页那一份**字节不动**。签完 `exitSign()`。
     * 之所以必须在这条线程里包住整个 doReq：cookie 的读（发请求前）
     * 和写（收到 Set-Cookie 后）都在 `getResponseCode()` 那一段完成。
     */
    @JavascriptInterface
    public void signReq2(final int id, final String method, final String path,
                         final String body, final String referer, final String headersJson) {
        pool.execute(new Runnable() {
            @Override
            public void run() {
                String text;
                CxJar.enterSign();
                try {
                    text = doReq(method, path, body, referer, headersJson);
                } catch (Throwable t) {
                    text = fail(String.valueOf(t));
                } finally {
                    // 🔴 必须在 finally 里：catch 漏了的话这条池线程会一直带着
                    //    「这是签到请求」的标记，下一个用它的普通请求就会
                    //    带着别人的 cookie 出去 —— 串号且不报错。
                    CxJar.exitSign();
                }
                final String json = text;
                web.post(new Runnable() {
                    @Override
                    public void run() {
                        web.evaluateJavascript(
                                "window.__nativeDone(" + id + "," + JSONObject.quote(json) + ")",
                                null);
                    }
                });
            }
        });
    }

    /**
     * 原生定时器：到点回调网页里的 `window.__bgWake(id)`。
     *
     * 🔴 为什么非要有这一个（2026-11-16，用户第八次报「学习通还是没法后台检查」）：
     *    后台那个 WebView 不挂在任何窗口上，Chromium 把它当隐藏页面，
     *    **setTimeout 会被节流**（1 秒/次，隐藏久了 1 分钟/次）。而学习通扫描
     *    的节奏全在网页里：每门课之间等 1.8 秒、每个请求之间等 0.45 秒 ——
     *    三十多门课一轮，光等待就被拉成几十分钟，必然撞上 AutoJob 的硬超时，
     *    面板上写的就是「没查完（等太久），下一轮再试」。
     *    这个 Handler 在原生侧，网页藏起来也照样到点，不受节流影响。
     */
    @JavascriptInterface
    public void wake(final int id, final long ms) {
        web.postDelayed(new Runnable() {
            @Override
            public void run() {
                try {
                    web.evaluateJavascript("window.__bgWake(" + id + ")", null);
                } catch (Throwable ignored) {
                }
            }
        }, Math.max(0L, ms));
    }

    private String doReq(String method, String path, String body, String referer,
                         String headersJson) throws Exception {
        if (path == null || !allowedRequestUrl(path)) return NOT_CONFIGURED;
        String fullUrl = path;

        HttpURLConnection c = (HttpURLConnection) new URL(fullUrl).openConnection();
        try {
            c.setRequestMethod(method == null || method.isEmpty() ? "GET" : method);
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
            c.setRequestProperty("Accept",
                    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
            if (referer != null && !referer.isEmpty() && allowedRequestUrl(referer)) {
                c.setRequestProperty("Referer", referer);
            }
            // 🔴 自定义头必须在写 body **之前**设置：getOutputStream() 会触发
            //    connect，之后再 setRequestProperty 直接抛 IllegalStateException。
            boolean hasCt = applyHeaders(c, headersJson);
            if (body != null && !body.isEmpty()) {
                c.setDoOutput(true);
                if (!hasCt) {
                    c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                }
                byte[] raw = body.getBytes(StandardCharsets.UTF_8);
                c.setFixedLengthStreamingMode(raw.length);
                OutputStream os = c.getOutputStream();
                os.write(raw);
                os.close();
            }

            int code = c.getResponseCode();
            InputStream in = (code >= 400) ? c.getErrorStream() : c.getInputStream();
            String text = readAll(in);
            String finalUrl = String.valueOf(c.getURL());

            // 兜底：HttpURLConnection 只自动跟 301/302/303（会把 POST 改成 GET），
            // 307/308 是不跟的。教务系统登录成功是 302，正常走不到这里；
            // 万一哪天换成 307，不兜这一层就会把「登录成功」误判成「登录失败」。
            if (code >= 300 && code < 400) {
                String loc = c.getHeaderField("Location");
                if (loc != null && !loc.isEmpty()) {
                    String next = new URL(new URL(finalUrl), loc).toString();
                    if (!allowedRequestUrl(next)) return NOT_CONFIGURED;
                    HttpURLConnection c2 = (HttpURLConnection) new URL(next).openConnection();
                    try {
                        c2.setConnectTimeout(15000);
                        c2.setReadTimeout(30000);
                        c2.setRequestProperty("User-Agent", UA);
                        c2.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9");
                        code = c2.getResponseCode();
                        text = readAll(code >= 400 ? c2.getErrorStream() : c2.getInputStream());
                        finalUrl = String.valueOf(c2.getURL());
                    } finally {
                        c2.disconnect();
                    }
                }
            }

            JSONObject o = new JSONObject();
            o.put("status", code);
            o.put("body", text);
            o.put("url", finalUrl);
            // 响应头里的 Date（秒，没有就是 -1 或 0）。慧生活的积分签名有个
            // 30 秒的时间桶，手机时间偏十几秒就可能差一格 ⇒「验签失败」。
            // 官方客户端拿这个头校准，JS 侧用 `r.date` 记时差（见 wSignScore）。
            o.put("date", c.getDate());
            return o.toString();
        } finally {
            c.disconnect();
        }
    }

    /** 把 JS 传来的 `{"k":"v"}` 逐个设成请求头。返回是否设过 Content-Type。
     *
     *  解析失败就当没传 —— 宁可少一个头让请求正常失败（能看到 401），
     *  也不要整个请求炸掉。
     *
     *  Content-Type 允许覆盖：门户的一卡通接口要 `application/json`，
     *  而这里默认给的是表单类型，不覆盖就永远 415/400。
     */
    private static boolean applyHeaders(HttpURLConnection c, String headersJson) {
        boolean hasCt = false;
        if (headersJson == null || headersJson.isEmpty()) return hasCt;
        try {
            JSONObject o = new JSONObject(headersJson);
            java.util.Iterator<String> it = o.keys();
            while (it.hasNext()) {
                String k = it.next();
                String v = o.optString(k, "");
                if (k == null || k.isEmpty() || "content-length".equalsIgnoreCase(k)) continue;
                if ("content-type".equalsIgnoreCase(k)) hasCt = true;
                c.setRequestProperty(k, v);
            }
        } catch (Throwable ignored) {
            // 见上：静默跳过，但请求本身照发
        }
        return hasCt;
    }

    private static byte[] readBytes(InputStream in, int max) throws Exception {
        if (in == null) return new byte[0];
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) {
            bos.write(buf, 0, n);
            // 人脸照片 45KB 上下；限个上限，别让一个坏响应把内存吃光
            if (bos.size() > max) break;
        }
        in.close();
        return bos.toByteArray();
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        in.close();
        // 教务系统是 UTF-8；用 Python 版对照过，别改成平台默认编码
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String fail(String msg) {
        try {
            JSONObject o = new JSONObject();
            o.put("status", 0);
            o.put("body", "");
            o.put("url", "");
            o.put("error", msg);
            return o.toString();
        } catch (Exception e) {
            return "{\"status\":0,\"body\":\"\",\"url\":\"\",\"error\":\"unknown\"}";
        }
    }

    // ---------------------------------------------------------------- 凭据
    // 不走网络，直接同步返回，省得 JS 里再包一层 Promise。

    // ---- 存储占用 ----
    // 🔴 装完占五十多 MB 的账要算得清：前端「清除本机缓存」以前只删 localStorage
    //    里那几个键（几十 KB），磁盘上的 WebView 缓存（几十 MB）一动不动，
    //    按钮名不副实。这两个接口把真账交出去。

    /** 各目录字节数：{"apk":…,"cache":…,"webview":…,"data":…,"free":…}。 */
    @JavascriptInterface
    public String storageInfo() {
        try {
            return Store.info(web.getContext());
        } catch (Throwable t) {
            return "{}";
        }
    }

    /**
     * 清 WebView 在磁盘上的资源缓存（HTTP Cache / Code Cache）。
     *
     * 不清 cookie、不清 localStorage —— 课表和登录态都在那儿，
     * 清缓存不该逼人重新绑定。删完只是下次打开学校页面要重新下资源。
     *
     * 走 `web.post`：`clearCache` 必须在 UI 线程，而 JS 接口跑在
     * WebView 的 JavaBridge 线程上，直接调在部分机型上会抛
     * 「A WebView method was called on thread 'JavaBridge'」。
     */
    @JavascriptInterface
    public void clearWebCache() {
        final WebView v = web;
        if (v == null) return;
        v.post(new Runnable() {
            @Override
            public void run() {
                try {
                    v.clearCache(true);
                } catch (Throwable t) {
                    // 清不掉就算了：这不是功能，失败不该弹任何东西
                }
            }
        });
    }

    // ---- 慧生活798（宿舍接水）----
    // 🔴 这一段是 0.24.0 发布后补的。0.23.0 里 `CredStore` 早就写好了
    //    saveWater / loadWater / clearWater / waterState，但**这里漏了转发** ——
    //    于是 JS 调 `Android.saveWater(...)` 拿到 undefined，登录成功后报
    //    「token 存不进本机（none）」，关掉 App 就得重登。
    //    界面判据没抓到，因为假桥是**按 JS 的期望写的**：JS 调什么它实现什么。
    //    ⇒ 现在有 check_bridge_methods.py 拿两边的方法名对账（红线 50b）。
    //
    //    存的是整段 JSON（token / 手机号 / 设备列表 / 上次同步时间），
    //    加密方式复用 CredStore 的 savePlain —— 和 cookie 同一套，不另抄一份。

    /** 空串 = 存好了，其余是原因（界面应原样显示具体原因）。 */
    @JavascriptInterface
    public String saveWater(String json) {
        return CredStore.saveWater(json);
    }

    /** 取回 JSON。解不开返回空串（当作没登录），不把异常抛给 JS。 */
    @JavascriptInterface
    public String loadWater() {
        return CredStore.loadWater();
    }

    /** "none" / "ok" / "broken"，用来区分「没登录」和「存着但解不开」。 */
    @JavascriptInterface
    public String waterState() {
        return CredStore.waterState();
    }

    @JavascriptInterface
    public void clearWater() {
        CredStore.clearWater();
    }

    // ---- 趣智校园（宿舍洗澡热水，2026-11-29）----
    // 和上面那段慧生活一模一样的三件事：存 / 取 / 查状态。
    // 🔴 别漏转发：0.23.0 就是漏了 saveWater，登录成功后 token 存不进去，
    //    关掉 App 就得重登（见上面那段注释）。

    /** 空串 = 存好了，其余是原因（界面应原样显示具体原因）。 */
    @JavascriptInterface
    public String saveQzxy(String json) {
        return CredStore.saveQzxy(json);
    }

    /** 取回 JSON。解不开返回空串（当作没登录），不把异常抛给 JS。 */
    @JavascriptInterface
    public String loadQzxy() {
        return CredStore.loadQzxy();
    }

    /** "none" / "ok" / "broken"，用来区分「没登录」和「存着但解不开」。 */
    @JavascriptInterface
    public String qzxyState() {
        return CredStore.qzxyState();
    }

    @JavascriptInterface
    public void clearQzxy() {
        CredStore.clearQzxy();
    }

    // ---- 胖乖生活（共享洗衣机，2026-12-01）----
    // 同上：存 / 取 / 查状态。漏一个就会出现「登上了，关掉再打开又要登」。

    /** 空串 = 存好了，其余是原因（界面应原样显示具体原因）。 */
    @JavascriptInterface
    public String saveWash(String json) {
        return CredStore.saveWash(json);
    }

    /** 取回 JSON。解不开返回空串（当作没登录），不把异常抛给 JS。 */
    @JavascriptInterface
    public String loadWash() {
        return CredStore.loadWash();
    }

    /** "none" / "ok" / "broken"，用来区分「没登录」和「存着但解不开」。 */
    @JavascriptInterface
    public String washState() {
        return CredStore.washState();
    }

    @JavascriptInterface
    public void clearWash() {
        CredStore.clearWash();
    }

    // ---- 学习通（作业待办）----
    // 只有三件事在 Java 层：AES 加密、cookie 导出/还原、cookie 加密存盘。
    // 登录流程、课程/作业解析全在 native.js 里（有 DOMParser，比手写解析稳）。

    /**
     * 学习通登录用的 AES。失败返回空串。
     *
     * 🔴 返回空串必须由调用方当成「登录失败」处理，**不许**拿明文密码顶上去 ——
     *    学习通只认密文，发明文等于拿错的密码去撞，撞多了会触发风控。
     */
    @JavascriptInterface
    public String cxAes(String pwd) {
        try {
            return CxNet.aesB64(pwd == null ? "" : pwd);
        } catch (Throwable t) {
            return "";
        }
    }

    /** 罐子里所有 cookie 导成 JSON（App 退出前存下来，下次不用重登）。 */
    @JavascriptInterface
    public String cxDumpCookies() {
        return CxNet.dumpCookies();
    }

    /** 把 JSON 还原进罐子，返回还原条数。 */
    @JavascriptInterface
    public int cxLoadCookies(String json) {
        return CxNet.loadCookies(json);
    }

    /** 罐子里有没有登录态（看 `.chaoxing.com` 域的 UID）。 */
    @JavascriptInterface
    public boolean cxHasLogin() {
        return CxNet.hasLogin();
    }

    /* ---------------------------------------------------------------- 签到（cxsign.js）
     *
     * 这里只加两个「网页做不了」的东西，逻辑全在 web/cxsign.js：
     *   · cxSignDeviceInfo —— 学习通换「我是谁」要一段 RSA 加密的设备指纹
     *     （1024 位、手动 117 字节分段，WebView 的 WebCrypto 拼不出来）
     *   · cxSignDeviceCode —— 签到请求带的那枚「这台手机」的标识，一次生成、长期复用
     *
     * 🔴 这里连请求都不发：密文和设备码交回 JS，由 native.js 的 cxHttp 发出去，
     *    这样频率限制、风控退避、cookie 罐子和「学习」页共用同一套。
     *    在这个类里另开一条 HttpClient，就会出现两套节奏同时打同一个域。
     */

    /** 加密好的设备指纹（Base64）。空串 = 这台机器生成不出来（见 CxSign 的注释）。 */
    @JavascriptInterface
    public String cxSignDeviceInfo() {
        try {
            return CxSign.encryptDeviceInfo(web.getContext());
        } catch (Throwable t) {
            return "";
        }
    }

    /** 签到用的设备码。第一次调用时生成并加密存本机，之后一直是同一串。 */
    @JavascriptInterface
    public String cxSignDeviceCode() {
        try {
            return CxSign.deviceCode(web.getContext());
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * 换一个设备码。
     *
     * 只在服务端回「同一设备不允许重复签到」时调用 —— 那一句的真实含义多半是
     * 「这台机器的码已经在这个活动里签过了」（同宿舍互相帮签、或者上一次其实
     * 成功了只是响应没回来）。平时别调：换码等于换手机，学习通会重新认识你一次。
     */
    @JavascriptInterface
    public String cxSignResetDeviceCode() {
        try {
            return CxSign.resetDeviceCode(web.getContext());
        } catch (Throwable t) {
            return "";
        }
    }

    /* ---------------------------------------------------------------- 定位
     *
     * 「位置签到」的服务端只给地址和半径，不给坐标（locationLatitude 是空串、
     * latitude 是 -1），所以提交的那对经纬度必须本机产生。取点在 CxLoc 里，
     * 这里只负责两件它做不到的事：去要系统权限、以及按 JS 的调用约定回调。
     */

    /**
     * 要一次本机定位。结果异步回 {@code window.__nativeDone(id, json)}，
     * 形状与 http 那套一致，所以 JS 那边用同一个等待队列收。
     *
     * 🔴 必须异步：requestLocationUpdates 要等下一次回调，主线程不能堵。
     *    12 秒是「站在窗边等一枪」的量级；室内拿不到就退化成地图选点。
     */
    @JavascriptInterface
    public void cxLocate(final int id) {
        pool.execute(new Runnable() {
            @Override
            public void run() {
                String text;
                try {
                    text = CxLoc.once(web.getContext(), 12000L);
                } catch (Throwable t) {
                    text = "{\"ok\":0,\"msg\":\"" + CxNet.jsonStr(String.valueOf(t)) + "\"}";
                }
                final String json = text;
                web.post(new Runnable() {
                    @Override
                    public void run() {
                        web.evaluateJavascript(
                                "window.__nativeDone(" + id + "," + JSONObject.quote(json) + ")",
                                null);
                    }
                });
            }
        });
    }

    /**
     * 去要定位权限。结果通过 {@code window.__cxLocPerm(granted)} 回来。
     *
     * 🔴 不在这里等结果：系统弹框是异步的，等它就得阻塞一条线程。
     *    网页那边拿到 0/1 自己决定是重试还是提示「去地图上选」。
     */
    @JavascriptInterface
    public void cxAskLocPermission() {
        web.post(new Runnable() {
            @Override
            public void run() {
                try {
                    android.app.Activity act = (android.app.Activity) web.getContext();
                    act.requestPermissions(new String[]{
                            android.Manifest.permission.ACCESS_FINE_LOCATION,
                            android.Manifest.permission.ACCESS_COARSE_LOCATION
                    }, MainActivity.REQ_LOCATION);
                } catch (Throwable t) {
                    /* 不是 Activity（测试壳）或者系统拒绝弹框：让网页降级 */
                    web.evaluateJavascript("window.__cxLocPerm && window.__cxLocPerm(0)", null);
                }
            }
        });
    }

    /** 现在有没有定位权限（"1"/"0"）。没给就别去要位置，先要权限。 */
    /**
     * 让网页选一张图（签到模块的「自己传一张人脸照片」/ 拍照签到）。
     *
     * 🔴 主 WebView 没实现 `onShowFileChooser`，`<input type=file>` 点了
     *    毫无反应 —— 所以走这条原生通道。异步：结果通过
     *    `window.__cxPickDone(id, json)` 回来，json 是 `{ok:1,b64:…}`
     *    或 `{ok:0,msg:…}`。
     */
    @JavascriptInterface
    public void cxPickImage(final int id) {
        try {
            final android.content.Context ctx = web.getContext();
            if (!(ctx instanceof MainActivity)) {
                web.post(new Runnable() {
                    @Override
                    public void run() {
                        web.evaluateJavascript("window.__cxPickDone && window.__cxPickDone("
                                + id + ",'{\"ok\":0,\"msg\":\"这个窗口不能选图\"}')", null);
                    }
                });
                return;
            }
            final MainActivity act = (MainActivity) ctx;
            act.runOnUiThread(new Runnable() {
                @Override
                public void run() { act.pickImageFor(id); }
            });
        } catch (Throwable t) {
            final String j = fail(String.valueOf(t));
            web.post(new Runnable() {
                @Override
                public void run() {
                    web.evaluateJavascript("window.__cxPickDone && window.__cxPickDone("
                            + id + "," + JSONObject.quote(j) + ")", null);
                }
            });
        }
    }

    @JavascriptInterface
    public String cxHasLocPermission() {
        try {
            return CxLoc.hasPermission(web.getContext()) ? "1" : "0";
        } catch (Throwable t) {
            return "0";
        }
    }

    /* ---------------------------------------------- 签到：人脸 / 多账号 / 上传
     *
     * 同样是「网页做不了」才放这里：RSA 解 clientId、md5 算 signToken、
     * multipart 传图（doReq 只会发字符串 body）、以及账号表的加密存取。
     * 请求仍然一个都不发（除了 cxSignUpload —— 那个必须整段 multipart 由原生发）。
     */

    /**
     * 拼人脸签到的 faceResult（含 signToken）。
     *
     * @param objectId 学习通上传过的照片 id（签到模块记在账号上）
     * @param clientId 登录时 SSO 给的 clientId（解不开就少两个字段，不是错误）
     */
    @JavascriptInterface
    public String cxSignFaceResult(String objectId, String clientId) {
        try {
            return CxSign.faceResult(objectId, clientId);
        } catch (Throwable t) {
            return "";
        }
    }

    /** 生成一个新的设备码（账号管理里「换设备码」用，不覆盖本机默认值）。 */
    @JavascriptInterface
    public String cxSignNewDeviceCode() {
        try {
            return CxSign.newDeviceCode();
        } catch (Throwable t) {
            return "";
        }
    }

    /** md5 十六进制（滑块的三段 captchaKey / token / iv 要它；WebView 里没现成的）。 */
    @JavascriptInterface
    public String cxSignMd5(String text) {
        try {
            return CxSign.md5Hex(text);
        } catch (Throwable t) {
            return "";
        }
    }

    /** 图片上传的 token（`pan-yz.chaoxing.com/api/token/uservalid` 那次 GET 走 JS）。 */
    @JavascriptInterface
    public String cxSignUpload(String token, String base64Jpeg, String puid) {
        String url = "https://pan-yz.chaoxing.com/upload?_from=mobilelearn&_token="
                + (token == null ? "" : token);
        if (!allowedRequestUrl(url)) return NOT_CONFIGURED;
        HttpURLConnection c = null;
        /* 🔴 这条请求是「用某个账号的身份传一张图」，cookie 必须取签到罐子，
           否则会拿「学习」页那个账号的去传 —— 传上去的图归别人，
           服务端不报错，签到的时候才发现 objectId 不认。 */
        CxJar.enterSign();
        try {
            byte[] jpeg = Base64.decode(base64Jpeg == null ? "" : base64Jpeg, Base64.DEFAULT);
            if (jpeg.length == 0) return "{\"status\":0,\"body\":\"图片是空的\"}";
            String boundary = "----dy" + System.currentTimeMillis();
            String filename = java.util.UUID.randomUUID().toString() + ".jpg";

            ByteArrayOutputStream buf = new ByteArrayOutputStream(jpeg.length + 512);
            String head = "--" + boundary + "\r\n"
                    + "Content-Disposition: form-data; name=\"puid\"\r\n\r\n"
                    + (puid == null ? "" : puid) + "\r\n"
                    + "--" + boundary + "\r\n"
                    + "Content-Disposition: form-data; name=\"file\"; filename=\""
                    + filename + "\"\r\n"
                    + "Content-Type: image/jpeg\r\n\r\n";
            buf.write(head.getBytes(StandardCharsets.UTF_8));
            buf.write(jpeg);
            buf.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
            byte[] body = buf.toByteArray();

            c = (HttpURLConnection) new URL(url).openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(15000);
            c.setReadTimeout(60000);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Accept", "*/*");
            c.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
            c.setDoOutput(true);
            c.setFixedLengthStreamingMode(body.length);
            OutputStream os = c.getOutputStream();
            os.write(body);
            os.close();

            int code = c.getResponseCode();
            String text = readAll(code >= 400 ? c.getErrorStream() : c.getInputStream());
            JSONObject o = new JSONObject();
            o.put("status", code);
            o.put("body", text);
            return o.toString();
        } catch (Throwable t) {
            return "{\"status\":0,\"body\":" + JSONObject.quote(String.valueOf(t.getMessage())) + "}";
        } finally {
            /* 上传也在签到罐子里发（见上面 enterSign），收尾必须还回去。 */
            CxJar.exitSign();
            if (c != null) c.disconnect();
        }
    }

    /**
     * 取一张**不在学习通域名下**的图，回 base64。
     *
     * 为什么必须由原生发：人脸照片在 `https://p.cldisk.com/star4/<oid>/origin.jpg`，
     * 这个地址**不带 Referer 就是 403**（2026-12-07 实测：什么头都不带 → 403
     * text/html；带任意 Referer 或 UA → 200 image/jpg 45844 字节）。WebView 里
     * `<img>` 的 Referer 只能是本页的 `http://app.local`，发过去照样被拒 ——
     * 所以账号页那张预览一直是破图标。
     *
     * 🔴 这条**一个 cookie 都不发**（刻意不进 CxJar 的签到罐子）：图片服务器不认
     *    身份、只认 Referer，把凭据带上去纯属多开一道口子。地址也单独把关 ——
     *    只认 cldisk 的 `/star4/<id>/origin.jpg` 这一种形状，
     *    请求闸 allowedRequestUrl 那个凭据名单一个字没动。
     */
    @JavascriptInterface
    public String cxSignGet(String url, String referer) {
        if (url == null || url.isEmpty()) return "{\"ok\":0,\"msg\":\"没有地址\"}";
        if (!isFacePhotoUrl(url)) return "{\"ok\":0,\"msg\":\"这个地址不在图片白名单里\"}";
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setRequestMethod("GET");
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Accept", "image/*,*/*;q=0.8");
            if (referer != null && !referer.isEmpty()) {
                c.setRequestProperty("Referer", referer);
            }
            int code = c.getResponseCode();
            String mime = c.getContentType();
            byte[] data = readBytes(code >= 400 ? c.getErrorStream() : c.getInputStream(),
                    4 * 1024 * 1024);
            JSONObject o = new JSONObject();
            if (code >= 400 || data.length == 0) {
                o.put("ok", 0);
                o.put("status", code);
                o.put("msg", "HTTP " + code + (data.length == 0 ? "（空响应）" : ""));
                return o.toString();
            }
            o.put("ok", 1);
            o.put("status", code);
            o.put("mime", mime == null ? "" : mime);
            o.put("len", data.length);
            o.put("b64", Base64.encodeToString(data, Base64.NO_WRAP));
            return o.toString();
        } catch (Throwable t) {
            return "{\"ok\":0,\"msg\":" + JSONObject.quote(String.valueOf(t.getMessage())) + "}";
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** 只认 cldisk 的 star4 原图；不是这一种形状的直接否掉（见 cxSignGet 的注释）。 */
    private static boolean isFacePhotoUrl(String value) {
        try {
            URL u = new URL(value);
            String host = u.getHost() == null ? ""
                    : u.getHost().toLowerCase(java.util.Locale.ROOT);
            String path = u.getPath();
            return "https".equalsIgnoreCase(u.getProtocol())
                    && (host.equals("cldisk.com") || host.endsWith(".cldisk.com"))
                    && path != null
                    && path.startsWith("/star4/")
                    && path.endsWith("/origin.jpg");
        } catch (Exception ignored) {
            return false;
        }
    }

    /** 账号表原文（JSON 数组；没有或解不开是空串）。 */
    @JavascriptInterface
    public String cxSignAccountsLoad() {
        try {
            return CredStore.loadCxSignAccounts();
        } catch (Throwable t) {
            return "";
        }
    }

    /** 存账号表。'' = 成功，其余是 savePlain 的返回值（'soft' / 'fail: 原因'）。 */
    @JavascriptInterface
    public String cxSignAccountsSave(String json) {
        try {
            return CredStore.saveCxSignAccounts(json);
        } catch (Throwable t) {
            return "fail: " + t.getMessage();
        }
    }

    @JavascriptInterface
    public String cxSignAccountsClear() {
        try {
            return CredStore.clearCxSignAccounts();
        } catch (Throwable t) {
            return "fail: " + t.getMessage();
        }
    }

    /** 加密存 cookie。空串 = 存好了，"soft" = 走备用方式，其余是失败原因。 */
    @JavascriptInterface
    public String cxSave(String cookiesJson) {
        return CredStore.saveCx(cookiesJson);
    }

    @JavascriptInterface
    public String cxLoad() {
        return CredStore.loadCx();
    }

    @JavascriptInterface
    public void cxClear() {
        CredStore.clearCx();
    }

    /** "none" / "ok" / "broken"。 */
    @JavascriptInterface
    public String cxState() {
        return CredStore.cxState();
    }

    /** 学习通账号密码（加密存本机）。返回值同 savePortalCred：'' / 'soft' / 'fail: 原因'。 */
    @JavascriptInterface
    public String saveCxPwd(String user, String pass) {
        return CredStore.saveCxPwd(user, pass);
    }

    /** 取回学习通账号密码，形如 {"u":"...","p":"..."}；没有或解不开返回空串。 */
    @JavascriptInterface
    public String loadCxPwd() {
        return CredStore.loadCxPwd();
    }

    @JavascriptInterface
    public String cxPwdState() {
        return CredStore.cxPwdState();
    }

    @JavascriptInterface
    public void clearCxPwd() {
        CredStore.clearCxPwd();
    }

    /**
     * 只清学习通那几个域在 **java.net 罐子**里的 cookie。返回清掉的条数。
     *
     * 🔴 不能用 clearCookiesFor：那个一旦清到东西，会把 **WebView 的罐子整个清掉**
     *    （它注释里写明了，是为「断开门户」服务的）。而学习通的请求全走 req2，
     *    用的是 java.net 那个罐子，压根不在 WebView 里。
     *    用它的话，「断开学习通」会顺手把门户的 CASTGC 也清掉 ——
     *    用户只是不想用学习通了，结果办事入口又要重新登录一次。
     */
    @JavascriptInterface
    public int cxClearCookies() {
        try {
            java.net.CookieHandler h = java.net.CookieHandler.getDefault();
            if (!(h instanceof java.net.CookieManager)) return 0;
            java.net.CookieStore store = ((java.net.CookieManager) h).getCookieStore();
            int n = 0;
            // 先复制一份：边遍历边 remove 会抛 ConcurrentModificationException
            for (java.net.URI u
                    : new java.util.ArrayList<java.net.URI>(store.getURIs())) {
                for (java.net.HttpCookie ck
                        : new java.util.ArrayList<java.net.HttpCookie>(store.get(u))) {
                    String dom = ck.getDomain();
                    // endsWith 就够了：`.chaoxing.com` / `passport2.chaoxing.com`
                    // / `mooc1.chaoxing.com` 全都命中
                    if (dom != null && dom.endsWith("chaoxing.com")) {
                        store.remove(u, ck);
                        n++;
                    }
                }
            }
            return n;
        } catch (Throwable t) {
            return 0;
        }
    }

    /**
     * 签到模块那份罐子里的 cookie（不是学习页那份）。
     *
     * 这一组四个方法（dump / load / clear / hasLogin）和上面那一组同名的
     * 唯一的区别就是「摸哪一个罐子」：这些摸 `CxJar` 里的 signStore，
     * 那些摸主罐子。签到模块切账号只动自己那份。
     */
    @JavascriptInterface
    public String cxSignDumpCookies() {
        try {
            return CxNet.dumpCookies(CxJar.signStore());
        } catch (Throwable t) {
            return "[]";
        }
    }

    @JavascriptInterface
    public int cxSignLoadCookies(String json) {
        try {
            return CxNet.loadCookies(json, CxJar.signStore());
        } catch (Throwable t) {
            return 0;
        }
    }

    /** 只清签到罐子里 `*.chaoxing.com` 那些。返回清掉的条数。 */
    @JavascriptInterface
    public int cxSignClearCookies() {
        try {
            java.net.CookieStore store = CxJar.signStore();
            if (store == null) return 0;
            int n = 0;
            for (java.net.URI u
                    : new java.util.ArrayList<java.net.URI>(store.getURIs())) {
                for (java.net.HttpCookie ck
                        : new java.util.ArrayList<java.net.HttpCookie>(store.get(u))) {
                    String dom = ck.getDomain();
                    if (dom != null && dom.endsWith("chaoxing.com")) {
                        store.remove(u, ck);
                        n++;
                    }
                }
            }
            return n;
        } catch (Throwable t) {
            return 0;
        }
    }

    @JavascriptInterface
    public boolean cxSignHasLogin() {
        try {
            return CxNet.hasLogin(CxJar.signStore());
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 清掉教务系统的会话 cookie（不动本机存的账号密码）。
     *
     * 为什么需要它：会话还有效的时候去访问登录页，学校服务器会 302 到首页，
     * 返回的 HTML 里**没有加盐值** —— 于是「已经登录过的用户再点刷新」会撞上
     * 「没拿到加盐值」。要重新登录必须先把这个会话丢掉，否则拿不到真正的登录页。
     *
     * 直接操作全局 CookieManager（MainActivity 里 setDefault 的那个），
     * 不用 android.webkit.CookieManager —— 那一个是 WebView 的，跟
     * HttpURLConnection 用的不是同一个罐子。
     */
    @JavascriptInterface
    public boolean clearCookies() {
        try {
            java.net.CookieHandler h = java.net.CookieHandler.getDefault();
            if (h instanceof java.net.CookieManager) {
                ((java.net.CookieManager) h).getCookieStore().removeAll();
                return true;
            }
            return false;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 读某个域下某个 cookie 的值。读不到返回空串。
     *
     * 为什么需要：智慧门户的 JWT（`Authorization`）是服务器用 **Set-Cookie**
     * 下发的，不是放在跳转 URL 的 query 里 —— 所以 JS 那边拿不到，只能由
     * 原生这边从全局 CookieStore 里取。取到之后当**请求头**发给网关
     * （只带 cookie 会 401）。
     *
     * 直接操作全局 CookieManager（MainActivity 里 setDefault 的那个），
     * 理由同 clearCookies()：WebView 的 CookieManager 是另一个罐子。
     */
    @JavascriptInterface
    public String cookie(String url, String name) {
        if (url == null || name == null) return "";
        try {
            java.net.CookieHandler h = java.net.CookieHandler.getDefault();
            if (!(h instanceof java.net.CookieManager)) return "";
            java.util.List<java.net.HttpCookie> list =
                    ((java.net.CookieManager) h).getCookieStore()
                            .get(new java.net.URI(url));
            for (java.net.HttpCookie ck : list) {
                if (name.equals(ck.getName())) {
                    String v = ck.getValue();
                    return v == null ? "" : v;
                }
            }
        } catch (Throwable ignored) {
            // 读不到就当没有：调用方会把它当成「没登录」处理
        }
        return "";
    }

    /**
     * 读 **WebView 罐子**里某个域下某个 cookie 的值。读不到返回空串。
     *
     * ================================================================
     * 为什么必须单独有这么一个方法（2026-10-28 用户报「点校园页功能还要重登」）
     * ================================================================
     * 上面那个 `cookie()` 读的是 `java.net.CookieHandler` —— 那是
     * **HttpURLConnection 的罐子**。WebView 用的是另一个罐子
     * （`android.webkit.CookieManager`），两边**互不相通**。
     *
     * 于是出现一个很隐蔽的死结：
     *   用户在 App 内打开的网页里登录智慧门户（还勾了「7 天免登录」），
     *   CASTGC 落进的是 **WebView 罐**；而 `pfTgt()` 去 Java 罐里找，
     *   永远读到空 ⇒ 判定「本机没有门户凭据」⇒ 不换票 ⇒ 裸开 ⇒ 又落回
     *   CAS 登录页。用户看到的就是「明明登录过了，点功能还要再登一次」。
     *
     * 更坏的一种：WebView 罐里其实有 CASTGC，裸开时 CAS 认出来、发了票，
     * 但 service 串对不上 ⇒ 系统校验失败 ⇒ 再跳 CAS ⇒ 再发票……
     * 这个重定向环会**疯狂跑流量**，而页面一直白着 —— 用户报的第二个问题。
     *
     * 拿到这张 CASTGC 就能走 `POST /v1/tickets/{TGT}` 换票，那条路不经过
     * 任何罐子，两个罐子的分裂就不再是问题。
     */
    @JavascriptInterface
    public String webCookie(String url, String name) {
        if (url == null || url.isEmpty() || name == null || name.isEmpty()) return "";
        // getCookie 返回的是 "a=1; b=2; c=3" 这一整串，不是单条，要自己拆。
        // ⚠️ 值里可能出现 '='（base64 常见），所以只按**第一个** '=' 切。
        String all = webCookiesOnMain(url);
        if (all == null || all.isEmpty()) return "";
        for (String part : all.split(";")) {
            String s = part.trim();
            int eq = s.indexOf('=');
            if (eq <= 0) continue;
            if (name.equals(s.substring(0, eq).trim())) {
                return s.substring(eq + 1).trim();
            }
        }
        return "";
    }

    /**
     * 取 WebView 罐里**所有名字以 `prefix` 开头**的 cookie 值，一行一个。
     *
     * 🔴 为什么不继续用上面那个精确匹配的：CAS 的票 cookie 名字是**服务端实现
     *    细节**。Apereo 原版叫 `CASTGC`，但学校这套 `lyuapServer` 完全可能叫
     *    `CASTGC_xxx`、`CASTGC2`，或者带个环境后缀。精确匹配一旦对不上就返回
     *    空串 —— 而空串的表现和「确实没登录」一模一样，看不出区别。
     *
     * 用换行分隔而不是逗号：cookie 值里可能有逗号（base64 常见）。
     */
    @JavascriptInterface
    public String webCookieLike(String url, String prefix) {
        if (url == null || url.isEmpty()) return "";
        if (prefix == null) prefix = "";
        String all = webCookiesOnMain(url);
        if (all == null || all.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (String part : all.split(";")) {
            String s = part.trim();
            int eq = s.indexOf('=');
            if (eq <= 0) continue;
            String k = s.substring(0, eq).trim();
            if (!k.startsWith(prefix)) continue;
            if (sb.length() > 0) sb.append('\n');
            sb.append(s.substring(eq + 1).trim());
        }
        return sb.toString();
    }

    /**
     * 取 WebView 罐里某个地址的**整串** cookie（`a=1; b=2` 原样返回）。
     *
     * 给中国大学 MOOC 用：它的 rpc 接口要一串 cookie 一起带，而且必须原样
     * 拼进 `Cookie` 请求头。按名字一条条取需要事先知道名字 —— 而 cookie 名
     * 是服务端实现细节（2026-11-04 实测：登录后写的是 `STUDY_SESS`，
     * 老文档说的 `NTES_SESS` 根本不存在）。名字猜错就静默拿到空串，
     * 表现成「明明登着却说没登录」。
     *
     * 直接拿整串就没有「猜名字」这一步，服务端加一条新 cookie 也不用改代码。
     */
    @JavascriptInterface
    public String webCookieAll(String url) {
        if (url == null || url.isEmpty()) return "";
        String all = webCookiesOnMain(url);
        return all == null ? "" : all;
    }

    /**
     * 在主线程上取 WebView 罐里某个地址的全部 cookie。
     *
     * 🔴 为什么不能在上面那个方法里直接调 `CookieManager.getCookie()`：
     *    CookieManager 的方法**只能在主线程调**，从别的线程调会抛
     *    IllegalStateException。而 `@JavascriptInterface` 跑在 WebView 的
     *    JavaBridge 线程上 —— **一定不是主线程**。
     *
     *    如果这里不调度、只靠外面 `catch (Throwable ignored)` 兜住，结果就是
     *    **永远读到空串**：页面照样落回登录页，日志里一个字都没有，看着跟
     *    「本机确实没凭据」一模一样。这种「静默失效」比直接崩还难查 ——
     *    2026-10-28 修这个问题时差点就这么埋进去。
     */
    private String webCookiesOnMain(final String url) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                return CookieManager.getInstance().getCookie(url);
            } catch (Throwable t) {
                return "";
            }
        }
        final String[] box = new String[1];
        final CountDownLatch latch = new CountDownLatch(1);
        try {
            new Handler(Looper.getMainLooper()).post(new Runnable() {
                @Override
                public void run() {
                    try {
                        box[0] = CookieManager.getInstance().getCookie(url);
                    } catch (Throwable t) {
                        box[0] = "";
                    } finally {
                        latch.countDown();
                    }
                }
            });
            // 超时就当没读到：调用方会退回「没有凭据」那条路，并如实说明。
            // 不无限等 —— 主线程真卡住时等下去只会让界面更僵。
            latch.await(800, TimeUnit.MILLISECONDS);
        } catch (Throwable ignored) {
        }
        return box[0] == null ? "" : box[0];
    }

    /**
     * 只清掉某个域名下的 cookie（断开门户时用）。
     *
     * 不能用 clearCookies() 代替：那个会把教务系统的会话一起清掉，
     * 用户只是「不想看一卡通了」，结果课表也要重新登录一次，太粗暴。
     */
    @JavascriptInterface
    public boolean clearCookiesFor(String host) {
        if (host == null || host.isEmpty()) return false;
        try {
            java.net.CookieHandler h = java.net.CookieHandler.getDefault();
            if (!(h instanceof java.net.CookieManager)) return false;
            java.net.CookieStore store = ((java.net.CookieManager) h).getCookieStore();
            boolean any = false;
            // 先复制一份 URI 列表：边遍历边 remove 会抛 ConcurrentModificationException
            for (java.net.URI u : new java.util.ArrayList<java.net.URI>(store.getURIs())) {
                for (java.net.HttpCookie ck
                        : new java.util.ArrayList<java.net.HttpCookie>(store.get(u))) {
                    String dom = ck.getDomain();
                    if (dom != null && dom.endsWith(host)) {
                        store.remove(u, ck);
                        any = true;
                    }
                }
            }
            // 🔴 还要清 WebView 那个罐子，否则「断开门户」是假的：
            //    界面上显示「没连门户」，点办事入口却还是登录态 —— 因为
            //    WebActivity 用的 `android.webkit.CookieManager` 会落盘，
            //    跟我们清的这个不是同一个罐子。
            //    WebKit 没有「按域名删」的接口，只能整个清。这里可以接受：
            //    WebView 的罐子里只有学校站点的 cookie（主界面跑在 app.local，
            //    不用 cookie），不会误伤别的。
            if (any) {
                try {
                    android.webkit.CookieManager wc =
                            android.webkit.CookieManager.getInstance();
                    wc.removeAllCookies(null);
                    wc.flush();
                } catch (Throwable ignored) { }
            }
            return any;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 在 App 内打开一个办事系统（带门户 cookie 的 WebView），见 WebActivity。
     *
     * 返回："" = 已经打开了；"fail: xxx" = 起不来。
     * JS 那边收到非空就退回系统浏览器 —— 办事入口是主功能之一，
     * 宁可多一次「要重新登录」，也不能点了没反应。
     *
     * 🔴 为什么不用 openUrl：那个交给**系统浏览器**，浏览器有它自己的
     *    cookie 罐子，门户的 CASTGC（身份证）不在里面，所以每次都要重登。
     *    要在 App 内开，才能把身份证倒进 WebView 的罐子里。
     */
    @JavascriptInterface
    public String openWeb(String url, String title) {
        // 老签名（0.6.0 起）：默认按「这个地址要登录」处理 —— 那时候只有办事入口走它。
        return openWebEx(url, title, true);
    }

    /**
     * 同 openWeb，多一个「要不要提示登录已过期」（0.17.3 起）。
     *
     * `warn = false` 用于**公开页**：公告正文（www / jwc / tuanwei 这些新闻站）、
     * 郑航百科（wiki.zua.fan）。这些页面没有 CASTGC 也照样能看，拿
     * 「门户登录已过期」去提示它们就是**假消息** —— 用户会以为看个公告还得
     * 重连门户，白跑一趟。
     *
     * 🔴 为什么新开一个方法而不是给 openWeb 加第三个参数：老版本 APK 里
     *    `openWeb` 只有两个参数，JS 传三个会匹配不上而抛异常 —— 而
     *    `NativeApi.openWeb` 的调用方会把异常当成「窗口起不来」，
     *    于是静默退回浏览器，**在旧机上表现为「怎么又跳浏览器了」**。
     */
    @JavascriptInterface
    public String openWebEx(String url, String title, boolean warn) {
        if (url == null) return "fail: 没有地址";
        String u = url.trim();
        if (!allowedWindowUrl(u)) return "fail: 东油适配中";
        try {
            Intent it = new Intent(web.getContext(), WebActivity.class);
            it.putExtra(WebActivity.EXTRA_URL, u);
            it.putExtra(WebActivity.EXTRA_TITLE, title == null ? "" : title);
            it.putExtra(WebActivity.EXTRA_WARN, warn);
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            web.getContext().startActivity(it);
            return "";
        } catch (Throwable t) {
            return "fail: " + t;
        }
    }

    // ---------------------------------------------------------------- 外部链接

    /**
     * 把一场考试放进系统日历：拉起日历 App 的「新建事件」界面，内容都填好。
     *
     * 🔴 为什么不自己往日历数据库里写（CalendarContract.Events.insert）：
     *    那要 WRITE_CALENDAR 运行时权限，还得让用户先选「写到哪个日历账户」，
     *    而且写进去就绕过了用户确认 —— 万一我们算错了时间，用户根本不知道
     *    日程是哪来的。用 ACTION_INSERT 是**把内容递给日历 App**，
     *    用户看一眼、点保存才真的写进去。少一个权限，也多一道人工确认。
     *
     * 参数 beginMs/endMs 是 JS 算好的毫秒时间戳（本地时区），
     * allDay 为 true 时按全天事件处理（日历只认日期）。
     *
     * 返回："" = 成功拉起；"fail: xxx" = 打不开（比如没装日历）。
     */
    @JavascriptInterface
    public String addCalendar(String title, String desc, String loc,
                              long beginMs, long endMs, boolean allDay) {
        if (beginMs <= 0) return "fail: 没有开始时间";
        if (endMs <= beginMs) endMs = beginMs + 2 * 60 * 60 * 1000L;
        try {
            Intent it = new Intent(Intent.ACTION_INSERT);
            it.setData(CalendarContract.Events.CONTENT_URI);
            it.putExtra(CalendarContract.Events.TITLE, title == null ? "" : title);
            if (desc != null && !desc.isEmpty()) {
                it.putExtra(CalendarContract.Events.DESCRIPTION, desc);
            }
            if (loc != null && !loc.isEmpty()) {
                it.putExtra(CalendarContract.Events.EVENT_LOCATION, loc);
            }
            it.putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, beginMs);
            it.putExtra(CalendarContract.EXTRA_EVENT_END_TIME, endMs);
            if (allDay) it.putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, true);
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            web.getContext().startActivity(it);
            return "";
        } catch (Throwable t) {
            // 没装日历 App（国产 ROM 也可能把它藏起来）⇒ 让界面说清楚，别静默失败
            return "fail: " + t;
        }
    }

    /**
     * 把一段文本存成 `.ics`，然后拉起系统的「分享到」，让用户挑日历 App 导入。
     *
     * 为什么不是「一条条加进日历」（见 {@link #addCalendar}）：那是给**单场考试**
     * 用的，一次弹一个确认框才合理。整学期课表是几百个事件，一条条弹等于让
     * 用户把课表手抄一遍。这里一次成文、一次导入。
     *
     * 🔴 为什么不能像网页那样 `<a download>`：APK 的 WebView 没有
     *    DownloadListener，`blob:` 链接点了**什么都不发生** —— 按钮看着像坏了。
     *
     * 🔴 分享走 `ACTION_SEND` 而不是写进日历数据库：写数据库要 WRITE_CALENDAR
     *    运行时权限，还得让用户选日历账户；递文件给日历 App，导入哪本、要不要
     *    导入都由用户自己决定。
     *
     * 返回："" = 已拉起分享；"fail: xxx" = 失败（界面上如实说）。
     */
    @JavascriptInterface
    public String shareFile(String name, String text, String mime) {
        if (text == null || text.isEmpty()) return "fail: 没有内容";
        // 一份课表几百个事件约 200KB，留到 4MB 已经很宽松。
        // 卡这个上限是防「界面算错了、把几兆字符串递进来」，不是防正常使用。
        if (text.length() > 4 * 1024 * 1024) return "fail: 内容太大";
        String n = (name == null ? "" : name.trim());
        if (!n.endsWith(".ics")) n = n + ".ics";
        // 和 ShareProvider 的白名单保持一致：那边放不行的名字，这里就别写了，
        // 否则文件落地了却分享不出去（用户看到的是「分享失败」）。
        if (!n.matches("[\\w.\\-\\u4e00-\\u9fa5]{1,80}")) return "fail: 文件名不合适";
        try {
            Context ctx = web.getContext();
            File f = new File(ShareProvider.dir(ctx), n);
            OutputStream os = new FileOutputStream(f);
            try {
                os.write(text.getBytes(StandardCharsets.UTF_8));
            } finally {
                os.close();
            }
            Uri u = ShareProvider.uriFor(n);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(MIME_ICS);
            send.putExtra(Intent.EXTRA_SUBJECT, n);
            send.putExtra(Intent.EXTRA_STREAM, u);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            // 用 chooser 而不是直接 startActivity：有的 ROM 没给 .ics 设默认应用，
            // 直接发会抛 ActivityNotFoundException；给个选择框，用户自己挑。
            Intent it = Intent.createChooser(send, "导入课表");
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            // 🔴 读权限必须加在 **chooser** 上，只加在里面那个 send 上时，
            //    部分系统版本不会把授权传给被选中的 App —— 对方打开就是空文件。
            it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            ctx.startActivity(it);
            return "";
        } catch (Throwable t) {
            return "fail: " + t;
        }
    }

    /**
     * 允许拉起的其它 App。**必须是白名单**。
     *
     * 🔴 不能「传什么包名就开什么」：那样一段被改过的网页就能让 App 去拉起
     *    任意应用（系统设置、安装器、带 intent: 的深链），等于在桥里焊了个后门。
     *    这份名单和 AndroidManifest 的 &lt;queries&gt; 是同一份，加包名**两边一起改** ——
     *    只改一边的表现是「明明装了却说没装」或「点了没反应」，都不报错。
     */
    private static final String[] ALLOWED_APPS = {
            "com.cloudora.android",
            "com.water.widget",
            // 学习通（2026-11-30）。用户：「点了打开学习通直接开网页版，我要跳到
            // 手机上的学习通 app，没装才开网页」。两边一起改：
            // AndroidManifest 的 <queries> 里也有这一行，缺了它
            // getLaunchIntentForPackage 一律回 null ⇒ 装了就报「没装」。
            "com.chaoxing.mobile"
    };

    private static boolean allowedApp(String pkg) {
        if (pkg == null) return false;
        for (String p : ALLOWED_APPS) {
            if (p.equals(pkg)) return true;
        }
        return false;
    }

    /**
     * 这个 App 装了没有。返回 "1" / "0"。
     *
     * 🔴 返回字符串、不返回 boolean：JS 那边要能分清「没装」和「这个壳根本没有
     *    这个接口」（老 APK / 网页版）。返回 boolean 的话两种都是 undefined，
     *    调用方只能猜，而猜错的代价是「装了却让人去下载」。
     */
    @JavascriptInterface
    public String hasApp(final String pkg) {
        if (!allowedApp(pkg)) return "0";
        try {
            Intent it = web.getContext().getPackageManager()
                    .getLaunchIntentForPackage(pkg);
            return it == null ? "0" : "1";
        } catch (Throwable t) {
            return "0";
        }
    }

    /**
     * 拉起另一个 App。返回 "ok" / "deny" / "notinstalled" / "fail: …"。
     *
     * 为什么不开一个新的 Activity 中转：切过去之后我们这边就退到后台了，
     * 用 FLAG_ACTIVITY_NEW_TASK 直接起对方的启动页，返回键自然回到我们这里。
     */
    @JavascriptInterface
    public String openApp(final String pkg) {
        if (!allowedApp(pkg)) return "deny";
        try {
            Intent it = web.getContext().getPackageManager()
                    .getLaunchIntentForPackage(pkg);
            if (it == null) return "notinstalled";
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            web.getContext().startActivity(it);
            return "ok";
        } catch (Throwable t) {
            return "fail: " + t;
        }
    }

    /** 学校门户。走 WebVPN 代理那条域名，才和教务共用同一个登录态。 */
    @JavascriptInterface
    public String openPortal() {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW,
                    Uri.parse("https://portal-nepu-edu-cn-s.webvpn.nepu.edu.cn/#/index4"));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            web.getContext().startActivity(intent);
            return "ok";
        } catch (Throwable t) {
            return "fail";
        }
    }

    /**
     * 把一个网页地址交给**系统浏览器**打开（2026-11-26 加）。
     *
     * 返回："ok" = 已经交给系统了；"fail: xxx" = 没交出去（没装浏览器之类）。
     *
     * 🔴 为什么非有这个桥不可（2026-11-26 修「去 star 点了没反应」）：
     *    MainActivity 的 shouldOverrideUrlLoading 只放行 app.local，网页里
     *    任何 window.open 都被拦下 —— 于是 app.js 的 openExternal 在 APK 里
     *    两条路都断：NativeApi.openUrl 打到不存在的 Java 方法（抛异常 → false），
     *    兜底的 window.open 被拦（→ null），最后只剩一句「打不开浏览器」。
     *    求 Star 弹窗的「去 star」在真机上就是这么点不动的。
     * 🔴 只认 http/https：进来的地址是**网页侧传的**，放开 scheme 等于把这个桥
     *    变成「能拉起任意 intent」的后门（file: / javascript: / intent: 都不能走）。
     *    这里**不套 allowedRequestUrl**：那个白名单是给 App 内 WebView 装
     *    cookie 的办事系统用的（只认 chaoxing / ilife798），拿来卡外链会把
     *    更新下载、应用商店这些正常跳转一起卡死。
     */
    @JavascriptInterface
    public String openUrl(String url) {
        String u = url == null ? "" : url.trim();
        if (u.isEmpty()) return "fail: 没有地址";
        String lower = u.toLowerCase(java.util.Locale.ROOT);
        // 🔴 长度闸（2026-12-02 修）：原先是写死的 2048，把支付宝订单串全挡了。
        //   支付宝 app 支付的 `orderSuffix` 是整串 `app_id=..&biz_content=..&sign=..`，
        //   一千多到三千多字符，URL 编码后还要再涨一半 —— 正常订单串几乎必然超 2048。
        //   被挡之后 openUrl 返回 "fail: 地址太长"，而 app.js 的 openExternal 还会
        //   退到 window.open，WebView 里那个 window 对象照样是"成功"的，
        //   于是界面报「跳到支付宝了」，实际上一个窗口都没起来。
        //   ⇒ 按 scheme 分开量：网页地址仍 2048（够长），支付宝串给 8192。
        if (!lower.startsWith("alipays://") && u.length() > 2048) return "fail: 地址太长";
        if (lower.startsWith("alipays://") && u.length() > 8192) return "fail: 订单串太长";
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            // 2026-12-02：胖乖生活下单要跳支付宝，官方走
            // `alipays://platformapi/startapp?appId=20000125&orderSuffix=...`
            // （pangguai-ios 也是这么跳的，不需要引支付宝 SDK）。
            //   只放这一个 scheme —— 它来自我们自己的订单串，没有别的入口，
            //   且和 http/https 走同一条 ACTION_VIEW 代码路径。
            if (!lower.startsWith("alipays://")) {
                return "fail: 只认网页地址";
            }
        }
        try {
            Intent it = new Intent(Intent.ACTION_VIEW, Uri.parse(u));
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (lower.startsWith("alipays://")) {
                // 🔴 起之前先问一句「有没有人接」（2026-12-02）。
                //   startActivity 成功只说明**某个** Activity 接下了这个 intent，
                //   并不代表支付宝真的把订单打开了；没装支付宝时某些 ROM 会给出
                //   一个什么都不做的兜底 receiver，用户看到的就是「点了没反应」。
                //   resolveActivity 为 null 才是确定的「没装/不认这个 scheme」。
                android.content.pm.ResolveInfo ri =
                        web.getContext().getPackageManager()
                                .resolveActivity(it, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY);
                if (ri == null) return "fail: 没装支付宝，或它不认这个跳转";
            }
            web.getContext().startActivity(it);
            return "ok";
        } catch (android.content.ActivityNotFoundException e) {
            return "fail: 手机上没有能打开它的应用";
        } catch (Throwable t) {
            return "fail: " + t;
        }
    }

    // ------------------------------------------------------------ 权限自检

    /**
     * 「这台手机上，东油通要的几样东西开了没有」。2026-11-15 加。
     *
     * 用户 2026-11-15：「在我的界面加一个能看东油通需要的权限是否都打开的界面，
     * 方便查看」。他要的不是一个申请权限的向导 —— 权限早就申请过了，
     * 问题在于**有的机型装完就被省电策略关掉**，而 App 里没有任何地方能看出来。
     *
     * 返回 JSON（值一律是布尔，查不出来就是 false，不编造「大概开了」）：
     *   notify   通知权限（24 起可以问）
     *   alarm    精确闹钟（31 起才有这个开关；更老的系统恒 true）
     *   battery  已加入「不受省电限制」白名单（我们在里面 = true）
     *   job      后台任务真的排上了（JobScheduler 里还有我们的一单）
     *
     * 🔴 `job` 单独一项是因为它和上面三条**不是一回事**：权限全开、开关没开，
     *    后台照样一次不跑。这一项直接问系统，比看我们的配置文件可信。
     * 🔴 自启动查不到（没有公开 API，厂商各写各的），这一项由 JS 侧
     *    按机型给一句提示 + 一个按钮，不在这里编一个真假。
     */
    @JavascriptInterface
    public String permState() {
        JSONObject o = new JSONObject();
        Context c = web.getContext();
        try {
            boolean notify = true;
            try {
                NotificationManager nm = (NotificationManager)
                        c.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null && Build.VERSION.SDK_INT >= 24) {
                    notify = nm.areNotificationsEnabled();
                }
            } catch (Throwable ignored) { }
            o.put("notify", notify);

            boolean alarm = true;
            boolean alarmKnown = false;
            if (Build.VERSION.SDK_INT >= 31) {
                alarmKnown = true;
                try {
                    AlarmManager am = (AlarmManager)
                            c.getSystemService(Context.ALARM_SERVICE);
                    alarm = am == null || am.canScheduleExactAlarms();
                } catch (Throwable t) {
                    alarm = false;
                }
            }
            o.put("alarm", alarm);
            o.put("alarmKnown", alarmKnown);

            boolean battery = false;
            try {
                PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
                battery = pm != null
                        && pm.isIgnoringBatteryOptimizations(c.getPackageName());
            } catch (Throwable ignored) { }
            o.put("battery", battery);

            boolean jobCx = false, jobWt = false;
            try {
                // 🔴 常量叫 JOB_SCHEDULER_SERVICE，不是 JOB_SERVICE —— 后者不存在，
                //    写错是**编译期**报错（这一版第一遍打包就卡在这儿）。
                //    getPendingJob 是 API 24 才有的，minSdk 是 23：低版本上
                //    走到这里会 NoSuchMethodError，它是 Error 不是 Exception，
                //    所以外面那层 catch 收的是 Throwable，而这里再加一道版本闸。
                JobScheduler js = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
                if (js != null && Build.VERSION.SDK_INT >= 24) {
                    jobCx = js.getPendingJob(Auto.JOB_CX) != null
                            || js.getPendingJob(Auto.JOB_CX_NOW) != null;
                    jobWt = js.getPendingJob(Auto.JOB_WT) != null
                            || js.getPendingJob(Auto.JOB_WT_NOW) != null;
                }
            } catch (Throwable ignored) { }
            o.put("jobCx", jobCx);
            o.put("jobWt", jobWt);
            o.put("job", jobCx || jobWt);
        } catch (Throwable t) {
            // 一项都查不出来也不能让这一页炸掉：界面会显示「读不到」。
        }
        return o.toString();
    }

    /** 把 PowerJump 排到 UI 线程跑，等它跑完把「到了那儿该点什么」带回来。
     *
     *  🔴 为什么要绕这一下（2026-12-04）：JS 桥跑在自己的线程上，从那儿
     *     `startActivity` 在部分 ROM 上会被丢掉 —— 不抛异常、也不跳，
     *     用户看到的就是「点了没有反应」。AutoBridge.openBattery 早就这么做了，
     *     权限页这一颗漏了。跳一页设置是毫秒级的事，等 1500ms 够用。 */
    private String openOnUi(final Context c) {
        final String[] out = {""};
        final java.util.concurrent.CountDownLatch done =
            new java.util.concurrent.CountDownLatch(1);
        Runnable r = new Runnable() {
            @Override
            public void run() {
                try {
                    out[0] = PowerJump.open(c);
                } catch (Throwable t) {
                    out[0] = "";
                } finally {
                    done.countDown();
                }
            }
        };
        try {
            if (c instanceof android.app.Activity) {
                ((android.app.Activity) c).runOnUiThread(r);
            } else {
                new android.os.Handler(android.os.Looper.getMainLooper()).post(r);
            }
        } catch (Throwable t) {
            r.run();
        }
        try {
            done.await(1500, java.util.concurrent.TimeUnit.MILLISECONDS);
        } catch (Throwable ignored) {
        }
        return out[0] == null ? "" : out[0];
    }

    /**
     * 把用户送到能改这一项的那一页。`what` = notify / alarm / battery / auto。
     *
     * 返回：'' = 跳过去了；其余 = 一句话（跳到系统设置首页也算成功，
     * 但要说清「到了之后点什么」—— 见 PowerJump 的注释）。
     *
     * 🔴 只跳转，**不替用户改**。没有任何公开 API 能关掉省电限制或打开自启动，
     *    偷偷绕过去的做法不能用在要上架的 App 里。
     */
    @JavascriptInterface
    public String permOpen(final String what) {
        Context c = web.getContext();
        String w = what == null ? "" : what.trim();
        try {
            if ("battery".equals(w) || "auto".equals(w)) {
                // 厂商那一页（按品牌挑），失败才退回应用信息页 —— 逻辑都在 PowerJump。
                //
                // 🔴 2026-12-04：这一跳必须排到 UI 线程再发（和 AutoBridge.openBattery
                //    一样）。JS 桥跑在自己的线程上，直接从那儿 startActivity，
                //    部分 ROM 会把这次启动丢掉 —— 表现是「点了没有反应、也没有跳转」，
                //    连异常都不抛。因此等这一轮跑完再返回，带上 Java 那句提示。
                return openOnUi(c);
            }
            if ("notify".equals(w)) {
                if (Build.VERSION.SDK_INT >= 26) {
                    Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, c.getPackageName());
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    c.startActivity(i);
                    return "";
                }
                Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(Uri.parse("package:" + c.getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(i);
                return "找到「通知」打开它";
            }
            if ("alarm".equals(w)) {
                if (Build.VERSION.SDK_INT >= 31) {
                    Intent i = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM)
                            .setData(Uri.parse("package:" + c.getPackageName()));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    c.startActivity(i);
                    return "";
                }
                return "这个系统不需要单独开";
            }
        } catch (Throwable t) {
            return "打不开系统设置，可以在手机设置里找「应用 → 东油通」";
        }
        return "没有这一项";
    }

    // ---------------------------------------------------------------- 取快递（2026-12-03）
    // 数据来自通知栏（见 ParcelListener / ParcelCapture），这里只负责给界面读、改、和跳转。
    // 全部同步返回 —— 都是本地数据，不值得再包一层 Promise。

    /** 取件码列表（JSON 数组字符串，新的在前）。读不到就当空数组。 */
    @JavascriptInterface
    public String parcelList() {
        try {
            return ParcelStore.list(web.getContext()).toString();
        } catch (Throwable t) {
            return "[]";
        }
    }

    /** 标已取 / 撤销。 */
    @JavascriptInterface
    public void parcelDone(String id, boolean done) {
        try {
            ParcelStore.setDone(web.getContext(), id, done);
        } catch (Throwable ignored) {
        }
    }

    @JavascriptInterface
    public void parcelDel(String id) {
        try {
            ParcelStore.del(web.getContext(), id);
        } catch (Throwable ignored) {
        }
    }

    /** 清掉所有已取的，返回清掉几条。 */
    @JavascriptInterface
    public int parcelClearDone() {
        try {
            return ParcelStore.clearDone(web.getContext());
        } catch (Throwable t) {
            return 0;
        }
    }

    /**
     * 手动贴一条。
     *
     * 为什么要有：通知被系统掐了、用户当时没看手机、或者他就是在短信里看到
     * 想存下来 —— 这三种情况都不该让这个页面空着。贴进来走**同一套**规则，
     * 解析结果和自动收的一模一样（认不出就存成「到件待查」）。
     *
     * @return "" = 收下了；否则是给用户看的原因。
     */
    @JavascriptInterface
    public String parcelAdd(String text) {
        if (text == null || text.trim().length() < 4) return "太短了，不像一条取件通知";
        try {
            ParcelParse.Hit h = ParcelParse.parse(text);
            if (h == null) {
                if (!ParcelParse.isParcelNotice(text)) return "没认出取件码，也不像是取件通知";
                ParcelStore.addPending(web.getContext(), ParcelParse.brandOfText(text),
                        ParcelParse.siteOfText(text), text);
                return "";
            }
            ParcelStore.add(web.getContext(), h, "manual", text);
            return "";
        } catch (Throwable t) {
            return "没存上";
        }
    }

    /** 打开取件页 / 身份码页（pdd_pick / pdd_code / cn_pick / cn_code）。 */
    @JavascriptInterface
    public boolean parcelOpen(String entry) {
        try {
            return ParcelDeep.open(web.getContext(), entry);
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 通知使用权开了没。
     *
     * 🔴 必须能问：没开的时候 {@link ParcelListener} 根本不会被调用，
     *    页面上不写这一句的话，用户会以为功能坏了 —— 而其实只是少点了一个开关。
     * 🔴 每次现查系统设置，不自己存标记：用户可能在系统设置里随时关掉，
     *    存下来的值会和真实状态打架。
     */
    @JavascriptInterface
    public boolean parcelNotifOn() {
        try {
            String flat = Settings.Secure.getString(
                    web.getContext().getContentResolver(), "enabled_notification_listeners");
            if (flat == null) return false;
            return flat.contains(web.getContext().getPackageName());
        } catch (Throwable t) {
            return false;
        }
    }

    /** 跳到系统的「通知使用权」设置页，让用户自己去开。 */
    @JavascriptInterface
    public void parcelNotifSettings() {
        // 🔴 action 的正确字面量**带 ACTION_**（2026-12-03 实测）：
        //    `javap -constants android.provider.Settings` 给出
        //    ACTION_NOTIFICATION_LISTENER_SETTINGS =
        //    "android.settings.ACTION_NOTIFICATION_LISTENER_SETTINGS"
        //    常量名里那段 ACTION_ 是值的一部分，不是命名失误。上一版照着
        //    「常量名不是 action 名」的猜测去掉 ACTION_，结果系统不认，
        //    于是落进下面的 catch，一路退回「设置主页」—— 用户看到的就是
        //    「点去开启，打开的是设置首页」。
        Context c = web.getContext();
        // 先试「直接落到本应用那一项」（Android 11 起才有这个页面）：
        // 用户真正要打的是我们自己那个开关，不是一长串通知使用权列表。
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                Intent it = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS);
                it.putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME,
                        new ComponentName(c, ParcelListener.class).flattenToString());
                it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(it);
                return;
            } catch (Throwable ignored) {
                // 厂商把这一页裁了（EMUI / 部分 ColorOS）：掉到下面的总列表
            }
        }
        try {
            Intent it = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            c.startActivity(it);
        } catch (Throwable t) {
            // 连总列表都打不开（极少数定制系统）：退回设置主页，至少不是什么都不发生
            try {
                Intent it = new Intent(Settings.ACTION_SETTINGS);
                it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                c.startActivity(it);
            } catch (Throwable ignored) {
            }
        }
    }
}
