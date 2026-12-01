package com.nepu.dongyoutong;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.util.ArrayList;
import java.util.Locale;

/**
 * 在后台把「统一身份认证 → 本科教务系统 → 统一教务登录」这一遍走完（2026-11-30）。
 *
 * 用户 2026-11-30 的原话：
 *   「开始不显示账号管理页的东油教务登录框，当点击上方东油教务右侧的登录后，
 *     下方出现一个框并且后台打开 webvpn 并选中统一教务登录页面，然后将验证码
 *     传输回页面，待用户输入完账号密码验证码之后，后台 webvpn 进行登录，
 *     然后在登录后的页面内选中本科教务系统，在这个页面再次选中统一教务登录，
 *     这个会读取上一次输入的登录态，所以只需要用户登录一次输入一次验证码即可
 *     登录，相当于从后台走上前台。」
 *
 * ================== 为什么不是纯 HTTP ==================
 *
 * 「把验证码传回页面」这一步本身没有任何障碍 —— CAS 的
 *     GET https://cas-443.webvpn.nepu.edu.cn/lyuapServer/kaptcha
 * 直接返回 {"kaptchaType":"1","uid":"…","content":"data:image/png;base64,…"}，
 * 拿 content 当图片显示就行。
 *
 * 卡住的是**提交**。CAS 前端给每个请求都挂了一个 loginUserToken 头（RSA 加密的
 * TAG + 时间戳，公钥写死在前端 bundle 里），裸 POST /lyuapServer/login 会被服务端
 * 当成异常请求打回来（实测 500，不是 401）。要在 Java 里复刻这套签名，
 * 学校前端换一次 bundle 就得跟着改一次；而且后面还有二次验证、首次改密、
 * 首次绑定密保这些分支，得一条条对着 meta.code 写。
 *
 * 所以这里不走 HTTP，而是开一个**看不见的 WebView**，让学校自己的页面去算签名、
 * 去跳转，我们只在旁边做三件事：读验证码、填表、点按钮。
 *
 * 额外的好处：CookieManager 是全局的（CookieManager.getInstance()），
 * 这个隐藏 WebView 登录成功之后，NepuBridge 里那些 HttpURLConnection 请求
 * 天然就带着同一份 cookie，不用再搬运一次。
 *
 * ================== 为什么是覆盖层而不是透明 Activity ==================
 *
 * 透明 Activity 也能干这活，但结果要跨 Activity 传回来（静态字段 + 回调），
 * 而这一整条流程需要频繁地跟网页主界面说话（验证码、进度、失败原因）。
 * 挂在 MainActivity 的 content 上就少一层胶水。
 *
 * 挂上去的是一个 matchParent 的 FrameLayout，**垫在页面底下**（见 openFlow），
 * alpha = 0.01 —— 主界面偶尔有一帧透明时也几乎看不出东西。
 * 但没有用 alpha = 0：一部分 ROM 对完全透明的 WebView 会跳掉渲染，
 * 连带把 requestAnimationFrame 也停掉，React 那种靠首帧回调的页面就会卡在骨架屏上。
 * 0.01 走的是正常绘制路径。
 */
public final class NepuLogin {

    /**
     * 整条流程最长等多久。
     *
     * 里面有一段是人在输密码和看图，所以给得比网络超时宽得多；
     * 又不能让一次卡死把这条链永远占着 —— 超过就判失败、把 WebView 收掉。
     */
    private static final long FLOW_TIMEOUT_MS = 180000L;

    /**
     * 提交之后等页面跳转的窗口。
     *
     * CAS 登录成功是整页跳走（会触发 onPageFinished），失败只在原地弹一条
     * antd 的 message。所以这个窗口到期时如果 URL 一点没动，基本就是没登进去。
     * 25 秒：学校的 CAS 有时候连着两跳，留够。
     */
    private static final long SUBMIT_WINDOW_MS = 20000L;
    /** 进了教务系统之后，等它自己完成免密登录的上限。 */
    private static final long EDU_WAIT_MS = 20000L;

    /** CAS 入口。它 302 到 cas-443 那个 lyuapServer 登录页，也就是用户说的「统一教务登录页面」。 */
    private static final String CAS_ENTRY = "https://webvpn.nepu.edu.cn/users/auth/cas";

    /** 教务系统首页。WebVPN 门户上找不到「本科教务系统」那颗链接时的兜底直连。 */
    private static final String EDU_HOME = "https://jwgl.webvpn.nepu.edu.cn/";

    /** 覆盖层透明度。见类注释：别改成 0。 */
    private static final float HOST_ALPHA = 0.01f;

    private static final int STAGE_NONE = 0;
    /** 停在统一认证登录页，等人填表。 */
    private static final int STAGE_CAS = 1;
    /** CAS 登录过了，回到 WebVPN 门户，要点「本科教务系统」。 */
    private static final int STAGE_WEBVPN = 2;
    /** 进到教务系统，可能还要点自己的「统一教务登录」。 */
    private static final int STAGE_EDU = 3;

    private final Activity activity;
    private final WebView localWeb;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ArrayList<WebView> popups = new ArrayList<WebView>();

    private FrameLayout host;
    private WebView web;
    private int stage = STAGE_NONE;

    /** 正在等页面就绪的那一次「要验证码」请求。0 表示没人等。 */
    private int captchaId = 0;
    /** 正在等跳转的那一次「提交登录」请求。0 表示没人等。 */
    private int submitId = 0;

    private Runnable timeout;
    private Runnable submitWindow;

    /**
     * 正在等「页面自己说出失败原因」的那次失败回报。0 表示没人等。
     *
     * CAS 登录失败是原地弹一条 antd message（不跳页），所以只能问页面要原话。
     * 但 evaluateJavascript 是异步的，直接 reply 会让页面的话永远赶不上；
     * 这里先把 id 挂住，页面回话就用它，1.2 秒没回话再回落到通用文案。
     */
    private int errId = 0;
    private Runnable errFallback;

    /**
     * 教务系统里那颗「统一教务登录」点过没有。
     *
     * 点它会让页面跳一次，跳完又会落定回 jwgl —— 不记一笔的话
     * onLanded 会一直点、一直跳，看起来像在自动刷新。
     */
    private boolean eduTapped = false;
    /** 教务系统那两步点到第几下：0 没开始，1 已点标签页，2 已点按钮。 */
    private int eduStep = 0;
    /** 脉冲跑了几拍（每拍 900ms，最多 EDU_TICKS 拍）。 */
    private int eduTicks = 0;
    private static final int EDU_TICKS = 12;
    private Runnable eduWindow;

    public NepuLogin(Activity activity, WebView localWeb) {
        this.activity = activity;
        this.localWeb = localWeb;
    }

    // ============================ 网页能调的 ============================

    /**
     * 开一遍后台登录，把验证码取回来。
     *
     * 已经开着的时候不重建 WebView，只是重新 load 一次入口 —— 用户点了「换一张」
     * 或者关了框又点开，走的都是这条。
     */
    @JavascriptInterface
    public void start(final int id) {
        main.post(new Runnable() {
            @Override public void run() {
                try {
                    openFlow();
                    captchaId = id;
                    stage = STAGE_NONE;
                    // 每开一遍都从门户重新走，上一次点过「统一认证登录」不能带过来。
                    eduTapped = false;
                    eduStep = 0;
                    eduTicks = 0;
                    armTimeout();
                    web.loadUrl(CAS_ENTRY);
                } catch (Throwable t) {
                    captchaId = 0;
                    reply(id, fail("无法打开登录页：" + shortMessage(t)));
                }
            }
        });
    }

    /** 只换一张验证码，不动当前页面（不 reload —— reload 会把用户已经填的账号密码清掉）。 */
    @JavascriptInterface
    public void captcha(final int id) {
        main.post(new Runnable() {
            @Override public void run() {
                if (web == null || stage != STAGE_CAS) {
                    reply(id, fail("登录页还没准备好，请稍等或重开一次"));
                    return;
                }
                captchaId = id;
                readCaptcha(true);
            }
        });
    }

    /**
     * 用用户填的三样东西提交。
     *
     * 成功与否不在这里判 —— 这里只负责「填进去、点下去、等页面动」。
     * 真正的判据是网页那边接着跑一次 sync：能同步回来才算登进去了。
     * 这样就不用去猜 CAS 页面长什么样、哪个 URL 算成功。
     */
    @JavascriptInterface
    public void submit(final int id, final String user, final String pass, final String code) {
        main.post(new Runnable() {
            @Override public void run() {
                if (web == null || stage != STAGE_CAS) {
                    reply(id, fail("登录页已关闭，请重新打开"));
                    return;
                }
                if (user == null || user.trim().isEmpty()) { reply(id, fail("请填统一认证账号")); return; }
                if (pass == null || pass.isEmpty()) { reply(id, fail("请填密码")); return; }
                if (code == null || code.trim().isEmpty()) { reply(id, fail("请填验证码")); return; }

                submitId = id;
                armSubmitWindow();
                // 把上次可能残留的验证码提示清掉，免得读到上一次的
                web.evaluateJavascript("(function(){try{window.__nepuLoginNote='';}catch(e){}})()", null);
                // 上一次失败留下的 Modal 遮罩会让下面这次点击落在遮罩上，
                // 请求发不出去却又不报错 —— 用户只会看到「点了没反应」。
                web.evaluateJavascript("(function(){" + JS_DISMISS + "})()", null);
                web.evaluateJavascript(
                        "(" + JS_FILL + ")("+
                                JSONObject.quote(user.trim()) + "," +
                                JSONObject.quote(pass) + "," +
                                JSONObject.quote(code.trim()) + ")",
                        new android.webkit.ValueCallback<String>() {
                            @Override public void onReceiveValue(String value) {
                                // 以前这里传的是 null —— 返回值被丢掉，于是「页面上根本
                                // 没找到输入框」也会被当成填好了，白白等满整个提交窗口，
                                // 最后给用户一句「账号密码不对」。现在当场说清楚。
                                String r = value == null ? "" : value.replace("\"", "").trim();
                                if (!r.equals("noform") && !r.equals("nobtn")) {
                                    probeCasError();
                                    return;
                                }
                                int wait = submitId;
                                submitId = 0;
                                cancelSubmitWindow();
                                if (wait == 0) return;
                                reply(wait, fail(r.equals("noform")
                                        ? "登录页上找不到账号/密码输入框，点下面用手动网页登录"
                                        : "登录页上找不到登录按钮，点下面用手动网页登录"));
                            }
                        });
            }
        });
    }

    /** 老路：跳出 App 去学校网页里手动登录（用户说的「有问题时再打开进行手动登录」）。 */
    @JavascriptInterface
    public void manual() {
        main.post(new Runnable() {
            @Override public void run() {
                try {
                    activity.startActivity(new android.content.Intent(activity, NepuActivity.class));
                } catch (Throwable ignored) { }
            }
        });
    }

    /** 收工。用户把登录框关掉、或者退出账号页时调。 */
    @JavascriptInterface
    public void close() {
        main.post(new Runnable() { @Override public void run() { teardown(); } });
    }

    /** 现在走到哪一步了。网页关掉再打开时用它恢复界面（不重建 WebView）。 */
    @JavascriptInterface
    public String stage() {
        JSONObject o = new JSONObject();
        try {
            o.put("open", web != null);
            o.put("stage", stage == STAGE_CAS ? "cas"
                    : stage == STAGE_WEBVPN ? "webvpn"
                    : stage == STAGE_EDU ? "edu" : "none");
        } catch (Exception ignored) { }
        return o.toString();
    }

    // ============================ 内部：开与收 ============================

    private void openFlow() {
        if (web != null) return;
        if (activity.isFinishing()) return;
        FrameLayout content = (FrameLayout) activity.findViewById(android.R.id.content);
        if (content == null) throw new IllegalStateException("找不到窗口内容");

        host = new FrameLayout(activity);
        host.setAlpha(HOST_ALPHA);
        // 🔴 必须塞到 z 序最底（index 0），不能盖在最上面。
        //
        // 盖在上面时，虽然 alpha 只有 0.01 看不见，但 WebView 默认是
        // clickable 的 —— 手指点哪儿都先被它吃掉，主界面等于被冻住，
        // 用户会以为 App 卡死了。setClickable(false) 也救不了：
        // ViewGroup 先把事件派给子 View，子 View 消费了就轮不到下面。
        //
        // 垫到主 WebView 底下就没这回事：触摸由最上面那层接，
        // 这层只负责跑页面和 JS。主界面背景是不透明的，看不见它。
        content.addView(host, 0, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        web = new WebView(activity);
        web.setBackgroundColor(Color.TRANSPARENT);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        // 学校的「统一身份认证」有扫码登录，走 window.open；给它开窗能力，
        // 开出来的窗口仍然交回这个隐藏 WebView 自己（见 onCreateWindow）。
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSaveFormData(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // UA 尾巴必须带 —— 学校那边按 UA 分移动版。不带的话 CAS 可能给桌面版，
        // 表单结构会跟我们在手机上看到的不是同一套。
        s.setUserAgentString(s.getUserAgentString() + MainActivity.UA_TAG);

        web.addJavascriptInterface(new Push(), "NepuLoginPush");

        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                return blockExternal(r.getUrl());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                return advance(r.getUrl().toString());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v, String url) {
                return advance(url);
            }
            @Override public void onPageFinished(WebView v, String url) {
                super.onPageFinished(v, url);
                onLanded(url);
            }
            @Override public void onReceivedSslError(WebView v, android.webkit.SslErrorHandler h,
                                                     android.net.http.SslError e) {
                // 学校站点的证书是正规机构的，验不过说明真的不对 —— 不放过。
                h.cancel();
                finishWithFail("学校站点 HTTPS 证书校验失败");
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onCreateWindow(WebView v, boolean dialog, boolean gesture,
                                                    android.os.Message msg) {
                // 扫码登录之类会 window.open。开出来的窗口尺寸为 0 也没关系，
                // 只要它的地址能回到我们这一个 WebView 继续走就行。
                WebView popup = new WebView(activity);
                popups.add(popup);
                popup.getSettings().setJavaScriptEnabled(true);
                popup.getSettings().setAllowFileAccess(false);
                popup.getSettings().setAllowContentAccess(false);
                popup.setWebViewClient(new WebViewClient() {
                    @Override public WebResourceResponse shouldInterceptRequest(WebView p, WebResourceRequest r) {
                        return blockExternal(r.getUrl());
                    }
                    @Override public boolean shouldOverrideUrlLoading(WebView p, WebResourceRequest r) {
                        main.post(new Runnable() {
                            @Override public void run() { } });
                        navigateMain(r.getUrl().toString());
                        return true;
                    }
                    @Override public boolean shouldOverrideUrlLoading(WebView p, String url) {
                        navigateMain(url);
                        return true;
                    }
                    @Override public void onReceivedSslError(WebView p, android.webkit.SslErrorHandler h,
                                                             android.net.http.SslError e) { h.cancel(); }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) msg.obj;
                transport.setWebView(popup);
                msg.sendToTarget();
                return true;
            }
        });

        host.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void teardown() {
        cancelTimers();
        // 把 cookie 落到盘上。隐藏 WebView 登进去之后，cookie 只在内存罐子里
        // —— 当次同步没问题（NepuBridge 读的是同一份），但杀掉 App 再开就没了，
        // 用户会以为「明明登过，怎么又要输」。
        try { CookieManager.getInstance().flush(); } catch (Throwable ignored) { }
        captchaId = 0;
        submitId = 0;
        stage = STAGE_NONE;
        eduTapped = false;
        eduStep = 0;
        eduTicks = 0;
        cancelEduWait();
        for (WebView p : popups) {
            try { p.stopLoading(); p.destroy(); } catch (Throwable ignored) { }
        }
        popups.clear();
        if (web != null) {
            try {
                web.stopLoading();
                web.loadUrl("about:blank");
                web.removeJavascriptInterface("NepuLoginPush");
                web.destroy();
            } catch (Throwable ignored) { }
            web = null;
        }
        if (host != null) {
            try {
                FrameLayout content = (FrameLayout) activity.findViewById(android.R.id.content);
                if (content != null) content.removeView(host);
            } catch (Throwable ignored) { }
            host = null;
        }
    }

    /** MainActivity 销毁时叫一下，别把 WebView 留在内存里。 */
    public void destroy() {
        main.post(new Runnable() { @Override public void run() { teardown(); } });
    }

    // ============================ 内部：页面推进 ============================

    /**
     * 判断这一跳要不要自己接管。
     *
     * 只放行 nepu.edu.cn 底下的地址；别的一律拦在外面（返回 true = 已处理）。
     * 这与 NepuActivity 里那套白名单是同一个口径。
     */
    private boolean advance(String url) {
        Uri u = Uri.parse(url);
        if (allowed(u)) return false;
        return true;
    }

    private void navigateMain(final String url) {
        main.post(new Runnable() {
            @Override public void run() {
                if (web != null && allowed(Uri.parse(url))) web.loadUrl(url);
            }
        });
    }

    /** 每次整页落定都会走这里，用它推进状态机。 */
    private void onLanded(String url) {
        String host = hostOf(url);
        if (host.equals("cas-443.webvpn.nepu.edu.cn") || host.startsWith("cas-")) {
            stage = STAGE_CAS;
            // 页面刚就绪时 React 还没把验证码画出来，等一帧再读。
            // 300ms 是实测值：再短会读到空 img。
            main.postDelayed(new Runnable() {
                @Override public void run() {
                    if (stage == STAGE_CAS) readCaptcha(false);
                }
            }, 300L);
            // 从 sign_in 落到 CAS 不算「提交成功」；只有 submitId 在等的时候才算。
            arrive();
            return;
        }
        if (host.equals("jwgl.webvpn.nepu.edu.cn")) {
            stage = STAGE_EDU;
            // 🔴 这里以前是「一落到 jwgl 就 arrive()」，等于把教务首页（登录页）
            //    当成了登录成功。前端收到 ok 马上去 sync，sync 一看到登录表单就抛
            //    auth，于是又弹验证码 —— 循环就是这么来的。必须真的看到「注销」
            //    才算成。
            // 教务站内嵌 iframe 和 layui 二次导航都会再触发 onPageFinished，
            // 没有这道守卫就会并出好几条脉冲链一起点，反而把刚登进去的会话点掉。
            if (eduWindow == null) {
                armEduWait();
                eduPulse(0L);
            }
            return;
        }
        if (host.equals("webvpn.nepu.edu.cn")) {
            // 回到门户：可能是 CAS 刚登成功，也可能是登录失败被踢回 sign_in。
            if (url.contains("/users/sign_in")) {
                stage = STAGE_CAS;
                // 还在等验证码却落到 sign_in：多半是「统一身份认证入口」这条
                // 路不通（实测它是直接 302 到 cas-443 的）。验证码永远不会来，
                // 干等下去只有三分钟后的总超时，不如当场说清楚。
                // 延迟 800ms 判：有些 WebView 对中间跳也触发 onPageFinished，
                // 真跳到 CAS 的话 stage 已经变了，这里什么都不做。
                if (captchaId != 0) {
                    final int wait = captchaId;
                    main.postDelayed(new Runnable() {
                        @Override public void run() {
                            if (captchaId != wait) return;
                            captchaId = 0;
                            reply(wait, fail("没打开统一认证登录页，改用手动网页登录试试"));
                        }
                    }, 800L);
                }
                // 正在等提交结果，却落回了登录页 —— 这就是没登进去，
                // 不用干等 25 秒的跳转窗口。让页面把 antd 的提示读回来给个人话。
                if (submitId != 0) {
                    int id = submitId;
                    submitId = 0;
                    cancelSubmitWindow();
                    failWithPageReason(id, "没登进去：账号、密码或验证码不对");
                }
                return;
            }
            stage = STAGE_WEBVPN;
            // 落到门户说明 CAS 那关过了，凭据是对的 —— 把提交窗口撤掉，
            // 别再因为「门户页长得不像 cas」而判成密码错。
            cancelSubmitWindow();
            alreadyIn();
            clickEduPortal();
            // 注意这里**不** arrive()：门户不等于教务，接着走 EDU 那一跳。
        }
    }

    /**
     * 还在等验证码，但页面已经进到门户或教务系统了 —— 说明 cookie 没过期，
     * 这一次根本不用输密码。当场把那个「要验证码」的请求回掉，
     * 让网页收起表单直接去同步。
     */
    private void alreadyIn() {
        int id = captchaId;
        captchaId = 0;
        if (id == 0) return;
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("already", true);
            o.put("stage", stage == STAGE_EDU ? "edu" : "webvpn");
        } catch (Exception ignored) { }
        reply(id, o);
    }

    private void clickEduPortal() {
        if (web == null) return;
        web.evaluateJavascript("(function(){" + JS_PORTAL + "})()", new android.webkit.ValueCallback<String>() {
            @Override public void onReceiveValue(String value) {
                boolean clicked = value != null && value.contains("ok");
                if (!clicked && web != null) {
                    // 门户页可能是异步渲染的资源卡片，也可能改版了。
                    // 兜底：直连教务首页 —— WebVPN 认的是 cookie，门户页点不点无所谓。
                    web.loadUrl(EDU_HOME);
                }
            }
        });
    }

    /**
     * 在教务系统里把免密登录点下去。实测要两下：
     *   ① 点「统一认证登录」标签页 —— 不跳转，只是把下面的按钮换出来；
     *   ② 点「使用统一认证中心登录」—— 这一下才真的凭 cookie 进去。
     * 脚本一次就把两件事都试了：有按钮点按钮，没按钮点标签页并返回 'ok:tab'，
     * 我们收到 'ok:tab' 就隔 900ms 再来一次（那时按钮已经渲染出来了）。
     */
    private void clickUnified() {
        if (web == null) return;
        web.evaluateJavascript("(function(){" + JS_UNIFIED + "})()", null);
    }

    /**
     * 教务系统里的自动脉冲：每 900ms 看一眼「登进去了没」，
     * 没登就点一下「统一认证登录」（第一次点标签页，第二次起点露出来的按钮）。
     *
     * 为什么不能只靠 onPageFinished：教务首页是服务端渲染 + layui，
     * onPageFinished 到达时标签页经常还没画出来，一枪打空就再没人补枪了。
     */
    private void eduPulse(final long delay) {
        main.postDelayed(new Runnable() {
            @Override public void run() {
                if (web == null || stage != STAGE_EDU) return;
                if (eduTicks >= EDU_TICKS) return;
                eduTicks++;
                web.evaluateJavascript("(function(){" + JS_EDU_LOGGED + "})()",
                        new android.webkit.ValueCallback<String>() {
                            @Override public void onReceiveValue(String value) {
                                if (value != null && value.contains("1")) {
                                    // 真进去了：把网关掉，别再多点一下把人踢出去。
                                    cancelEduWait();
                                    if (submitId != 0) arrive();
                                    return;
                                }
                                clickUnified();
                                eduPulse(900L);
                            }
                        });
            }
        }, delay);
    }

    /** 进了教务系统但一直没登进去时的兜底：20 秒后给个明确的失败。 */
    private void armEduWait() {
        if (eduWindow != null) main.removeCallbacks(eduWindow);
        eduWindow = new Runnable() {
            @Override public void run() {
                eduWindow = null;
                int id = submitId;
                if (id == 0) return;
                submitId = 0;
                cancelSubmitWindow();
                reply(id, fail("没进到教务系统，点下面「用手动网页登录」走一遍试试"));
            }
        };
        main.postDelayed(eduWindow, EDU_WAIT_MS);
    }

    private void cancelEduWait() {
        if (eduWindow != null) {
            main.removeCallbacks(eduWindow);
            eduWindow = null;
        }
    }

    /**
     * 读验证码。
     *
     * refresh=true 时先点一下图 —— 实测验证码的父节点 `div.index-captcha-*`
     * 带 onclick，点它服务端才发新图（790B → 1098B）。以前这里只读不点，
     * 所以「看不清？换一张」和失败后自动换图拿到的都是**同一张老图**，
     * 而服务端那边验证码早已因上次提交失效，怎么填都是错的。
     *
     * 顺带在点图之前先关一次弹窗：失败后遮罩盖住整页时，点图同样点不动。
     */
    private void readCaptcha(boolean refresh) {
        if (web == null) return;
        if (!refresh) {
            web.evaluateJavascript("(function(){" + JS_CAPTCHA + "})()", null);
            return;
        }
        web.evaluateJavascript("(function(){" + JS_DISMISS + "})()", null);
        main.postDelayed(new Runnable() {
            @Override public void run() {
                if (web == null) return;
                web.evaluateJavascript("(function(){" + JS_CAP_CLICK + "})()", null);
                // 点击是同步的、图是异步换的，隔 900ms 再读（实测 1.6s 内换完）。
                main.postDelayed(new Runnable() {
                    @Override public void run() {
                        if (web == null) return;
                        web.evaluateJavascript("(function(){" + JS_CAPTCHA + "})()", null);
                    }
                }, 900L);
            }
        }, 260L);
    }

    /**
     * 关掉 CAS 的失败弹窗。
     *
     * 2026-12-01 实测：登录失败时统一认证弹的是 antd Modal（「登录失败 / 验证码错误
     * / 知道了」），它带一层 .ant-modal-wrap 全屏遮罩。遮罩盖住登录按钮时，
     * el.click() 的落点变成遮罩，请求根本发不出去 —— 用户看到的就是「点了没反应，
     * 等半分钟又让我输验证码，输完还是没反应」。
     *
     * 先点「知道了」；点不到就直接把遮罩节点摘了（等效点关闭），并把 body 上
     * 残留的 ant-modal-open / ant-scrolling-effect 清掉，否则页面整体还滚不动。
     */
    private static final String JS_DISMISS =
            "var n=0;" +
            "try{" +
            "  var bs=[].slice.call(document.querySelectorAll(" +
            "'.ant-modal button,.ant-modal-confirm-btns button,.ant-modal-footer button'));" +
            "  for(var i=0;i<bs.length;i++){" +
            "    var tx=(bs[i].textContent||'').replace(/[\\s\\u00a0]+/g,'');" +
            "    if(tx.indexOf('知道了')>=0||tx.indexOf('确定')>=0||tx.indexOf('关闭')>=0||tx==='OK'){" +
            "      try{bs[i].click();}catch(e){} n++;" +
            "    }" +
            "  }" +
            "}catch(e){}" +
            "try{" +
            "  var ws=[].slice.call(document.querySelectorAll('.ant-modal-wrap,.ant-modal-mask'));" +
            "  for(var j=0;j<ws.length;j++){" +
            "    var el=ws[j];" +
            "    if(el&&el.parentNode){el.parentNode.removeChild(el); n++;}" +
            "  }" +
            "  document.body.style.overflow='';" +
            "  document.body.style.paddingRight='';" +
            "  var rb=function(s){return (s||'').replace(/\\s+/g,' ')" +
            "      .replace(/\\bant-modal-open\\b/g,'')" +
            "      .replace(/\\bant-scrolling-effect\\b/g,'').replace(/^ | $/g,'');};" +
            "  document.body.className=rb(document.body.className);" +
            "  document.documentElement.className=rb(document.documentElement.className);" +
            "}catch(e){}" +
            "return n;";

    /**
     * 点一下验证码，让它换新的。
     *
     * 挑图的口径和 JS_CAPTCHA 一致（data:image 开头），但尺寸上收窄：
     * 验证码实测是 100×25 的自然尺寸，学校 logo 那类图要么是外链、要么尺寸差得远。
     * 祖辈里带 onclick 的那格才是「换一张」的真身（实测 div.index-captcha-*）。
     */
    private static final String JS_CAP_CLICK =
            "var imgs=[].slice.call(document.querySelectorAll('img'));" +
            "for(var i=0;i<imgs.length;i++){" +
            "  var el=imgs[i];" +
            "  var s=(el.currentSrc||el.src||'').trim();" +
            "  if(s.indexOf('data:image')!==0)continue;" +
            "  var w=el.naturalWidth||0,h=el.naturalHeight||0;" +
            "  if(w<60||w>400||h<12||h>80)continue;" +
            "  var p=el;" +
            "  for(var k=0;k<3&&p;k++){" +
            "    if(p.onclick||(p.getAttribute&&p.getAttribute('onclick'))){p.click();return 'ok:p'+k;}" +
            "    if(p.tagName==='DIV'&&p.className&&(p.className+'').indexOf('captcha')>=0){p.click();return 'ok:c'+k;}" +
            "    p=p.parentNode;" +
            "  }" +
            "  el.click();" +
            "  return 'ok:img';" +
            "}" +
            "return 'none';";

    /**
     * 页面那边把验证码图片读出来之后，从这里回到网页。
     *
     * 之所以让页面自己回推（而不是 evaluateJavascript 的返回值），
     * 是因为验证码有可能是 <img src="/lyuapServer/kaptcha?..."> 这种**相对地址**，
     * 得先 fetch 成 base64 才能跨 WebView 拿到主界面上显示；fetch 是异步的，
     * 用返回值拿不到。
     */
    private final class Push {
        @JavascriptInterface
        public void captcha(final String dataUrl) {
            main.post(new Runnable() {
                @Override public void run() {
                    int id = captchaId;
                    captchaId = 0;
                    if (id == 0) return;
                    if (dataUrl == null || dataUrl.isEmpty()) {
                        reply(id, fail("没读到验证码图片，点「换一张」再试"));
                        return;
                    }
                    JSONObject o = new JSONObject();
                    try {
                        o.put("ok", true);
                        o.put("captcha", dataUrl);
                    } catch (Exception ignored) { }
                    reply(id, o);
                }
            });
        }

        @JavascriptInterface
        public void note(final String text) {
            main.post(new Runnable() {
                @Override public void run() {
                    String why = text == null || text.isEmpty()
                            ? "登录页给了个看不懂的回应" : text;
                    if (submitId != 0) { finishWithFail(why); return; }
                    // 读验证码失败时也会走这里（页面结构变了、图被 CSP 挡住）。
                    // 以前这里直接 return，于是 captchaId 一直挂着，用户只能干等
                    // 三分钟总超时。必须当场回报，让人能点「换一张」或改手动。
                    int id = captchaId;
                    captchaId = 0;
                    if (id != 0) { reply(id, fail(why)); return; }
                    // 页面说出失败原因了 —— 用它，别用我们编的通用文案。
                    int wait = errId;
                    errId = 0;
                    if (errFallback != null) {
                        main.removeCallbacks(errFallback);
                        errFallback = null;
                    }
                    if (wait != 0) reply(wait, fail(why));
                }
            });
        }
    }

    /**
     * 提交后 2.2 秒瞄一眼 CAS 有没有弹红字。
     *
     * 凭据错的时候 CAS 不跳页，只在右上角弹一句 antd message。等满 20 秒
     * 才告诉用户「不对」太难受了 —— 但也绝不能无条件读页面文本，因为登录
     * 成功时页面已经换成 WebVPN 门户，读到的会是门户的说明文字。
     * 所以：只在 stage 还是 CAS（=没跳走）时才读，且只认那几句错话。
     */
    private void probeCasError() {
        main.postDelayed(new Runnable() {
            @Override public void run() {
                if (web == null || stage != STAGE_CAS || submitId == 0) return;
                web.evaluateJavascript("(function(){" + JS_ERR_STRICT + "})()",
                        new android.webkit.ValueCallback<String>() {
                            @Override public void onReceiveValue(String value) {
                                if (stage != STAGE_CAS || submitId == 0) return;
                                String why = value == null ? "" : value.replace("\"", "").trim();
                                if (why.isEmpty()) return;
                                finishWithFail(why);
                            }
                        });
            }
        }, 2200L);
    }

    /** 提交之后等页面跳走；跳了就算这一步过了，没跳就判失败。 */
    private void armSubmitWindow() {
        cancelSubmitWindow();
        submitWindow = new Runnable() {
            @Override public void run() {
                int id = submitId;
                submitId = 0;
                if (id == 0) return;
                // 没跳走 —— 问页面要一句人话（antd 的 message / 红字都在 body 里）。
                failWithPageReason(id, "没登进去：账号、密码或验证码不对");
            }
        };
        main.postDelayed(submitWindow, SUBMIT_WINDOW_MS);
    }

    /** 每次页面落定都算「跳走了」：把等待窗口取消，回报这一步成了。 */
    private void arrive() {
        int id = submitId;
        if (id == 0) return;
        submitId = 0;
        cancelSubmitWindow();
        cancelEduWait();
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("stage", stage == STAGE_EDU ? "edu" : "webvpn");
        } catch (Exception ignored) { }
        reply(id, o);
    }

    private void finishWithFail(String why) {
        int id = submitId;
        submitId = 0;
        cancelSubmitWindow();
        cancelEduWait();
        if (id != 0) reply(id, fail(why));
    }

    /**
     * 失败回报，但先给页面一个说话的机会。
     *
     * CAS 登不进去时不跳页，只在右上角弹一条 antd message。那条话比我们自己
     * 编的「账号、密码或验证码不对」准确得多（它分得清是验证码错还是密码错），
     * 所以先读它；读不到（页面改版 / 提示已消失）再回落到 fallback。
     */
    private void failWithPageReason(final int id, final String fallback) {
        if (id == 0) return;
        cancelErr();
        errId = id;
        errFallback = new Runnable() {
            @Override public void run() {
                errFallback = null;
                int wait = errId;
                errId = 0;
                if (wait != 0) reply(wait, fail(fallback));
            }
        };
        main.postDelayed(errFallback, 1200L);
        if (web != null) {
            web.evaluateJavascript("(function(){" + JS_ERROR + "})()", null);
        }
    }

    private void cancelErr() {
        if (errFallback != null) { main.removeCallbacks(errFallback); errFallback = null; }
        errId = 0;
    }

    // ============================ 内部：计时与回传 ============================

    private void armTimeout() {
        cancelTimers();
        timeout = new Runnable() {
            @Override public void run() {
                finishWithFail("后台登录超时了，请重开一次或改用手动网页登录");
                teardown();
            }
        };
        main.postDelayed(timeout, FLOW_TIMEOUT_MS);
    }

    private void cancelSubmitWindow() {
        if (submitWindow != null) { main.removeCallbacks(submitWindow); submitWindow = null; }
    }

    private void cancelTimers() {
        if (timeout != null) { main.removeCallbacks(timeout); timeout = null; }
        cancelSubmitWindow();
        cancelErr();
    }

    /**
     * 把结果送回主界面。
     *
     * 走的是和 NepuBridge 同一个约定：window.__nepuDone(id, json)。
     * 前端那边 nepuBridgeCall() 维护着 id → Promise 的表，两边不用各写一套。
     */
    private void reply(final int id, final JSONObject payload) {
        final String text = payload == null ? "{}" : payload.toString();
        main.post(new Runnable() {
            @Override public void run() {
                if (localWeb == null || activity.isFinishing()) return;
                Uri local = Uri.parse(localWeb.getUrl() == null ? "" : localWeb.getUrl());
                if (!"https".equals(local.getScheme()) || !"app.local".equals(local.getHost())) return;
                try {
                    localWeb.evaluateJavascript("window.__nepuDone&&window.__nepuDone(" + id + ","
                            + JSONObject.quote(text) + ")", null);
                } catch (Throwable ignored) { }
            }
        });
    }

    private static JSONObject fail(String message) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("kind", "login");
            o.put("error", message);
            o.put("data", JSONObject.NULL);
        } catch (Exception ignored) { }
        return o;
    }

    private static String shortMessage(Throwable t) {
        String m = t == null ? "" : t.getMessage();
        return m == null || m.isEmpty() ? "未知错误" : m;
    }

    private static String hostOf(String url) {
        try {
            String h = Uri.parse(url).getHost();
            return h == null ? "" : h.toLowerCase(Locale.ROOT);
        } catch (Throwable t) {
            return "";
        }
    }

    private static WebResourceResponse blockExternal(Uri uri) {
        if (allowed(uri)) return null;
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", null,
                new ByteArrayInputStream(new byte[0]));
    }

    private static boolean allowed(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())) return false;
        String host = uri.getHost();
        if (host == null) return false;
        String h = host.toLowerCase(Locale.ROOT);
        if (!(h.equals("nepu.edu.cn") || h.endsWith(".nepu.edu.cn"))) return false;
        return uri.getPort() == -1 || uri.getPort() == 443;
    }

    // ============================ 注入脚本 ============================

    /**
     * 读验证码图片。
     *
     * 金智 CAS 的验证码是 <img src="data:image/png;base64,…">，直接就能用。
     * 但也见过变体给相对地址（/lyuapServer/kaptcha?uid=…），那种要先 fetch 一遍
     * 转成 dataURL —— 跨 WebView 传 URL 没用，主界面是 app.local 域，
     * 加载学校的图片会被 SameSite 干掉。
     *
     * 找不到图时回推一句 note，让人知道是「页面结构变了」而不是「网慢」。
     */
    private static final String JS_CAPTCHA =
            "(function(){" +
            "  function push(d){try{NepuLoginPush.captcha(d||'');}catch(e){}}" +
            "  var imgs=[].slice.call(document.querySelectorAll('img'));" +
            "  var direct='',remote='';" +
            "  for(var i=0;i<imgs.length;i++){" +
            "    var el=imgs[i];" +
            "    var s=(el.currentSrc||el.src||'').trim();" +
            "    if(!s)continue;" +
            "    if(s.indexOf('data:image')===0){direct=s;break;}" +
            "    if(!remote&&/kaptcha|captcha|verifycode|checkcode|randomcode/i.test(s))remote=s;" +
            "  }" +
            "  if(direct){push(direct);return 'data';}" +
            "  if(!remote){" +
            "    var box=document.querySelector('[class*=captcha],[class*=verify],[class*=kaptcha]');" +
            "    var cv=document.querySelector('canvas');" +
            "    if(cv&&cv.toDataURL){push(cv.toDataURL('image/png'));return 'canvas';}" +
            "    try{NepuLoginPush.note('登录页上没找到验证码图片，页面结构可能变了');}catch(e){}" +
            "    return 'none';" +
            "  }" +
            "  try{" +
            "    fetch(remote,{credentials:'include'}).then(function(r){return r.blob();})" +
            "      .then(function(b){var fr=new FileReader();" +
            "        fr.onload=function(){push(fr.result);};" +
            "        fr.onerror=function(){push('');};" +
            "        fr.readAsDataURL(b);})" +
            "      .catch(function(){push('');});" +
            "  }catch(e){push('');}" +
            "  return 'fetch';" +
            "})()";

    /**
     * 填表并点登录。
     *
     * 🔴 关键在 setNative：CAS 是 React 受控组件，直接 el.value = x 只会改 DOM 上
     *    那个值，React 内部的 state 一点没变 —— 点提交时它还是拿旧值去发请求，
     *    表现出来就是「填了没反应」。必须走原型上的 value setter 再补发 input/change，
     *    React 才会认。
     *
     * 字段识别按 placeholder 走，因为 antd 的 input 没有稳定的 name/id。
     * 顺序上也留了兜底：密码框认 type=password；验证码框认 maxlength 小的、
     * 或者在「验证码」那块容器里的。
     */
    private static final String JS_FILL =
            "function(u,p,c){" +
            "  function setV(el,v){" +
            "    var d=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value');" +
            "    if(d&&d.set){d.set.call(el,v);}else{el.value=v;}" +
            "    el.dispatchEvent(new Event('input',{bubbles:true}));" +
            "    el.dispatchEvent(new Event('change',{bubbles:true}));" +
            "  }" +
            "  var ins=[].slice.call(document.querySelectorAll('input'));" +
            "  var uEl=null,pEl=null,cEl=null;" +
            "  for(var i=0;i<ins.length;i++){" +
            "    var el=ins[i];" +
            "    var ty=(el.type||'').toLowerCase();" +
            "    if(ty==='hidden'||ty==='submit'||ty==='checkbox'||ty==='radio')continue;" +
            "    var ph=(el.placeholder||'')+' '+(el.name||'')+' '+(el.id||'');" +
            "    var ml=parseInt(el.getAttribute('maxlength')||'0',10);" +
            "    if(ty==='password'){if(!pEl)pEl=el;continue;}" +
            "    if(/验证码|captcha|verifycode|checkcode|randomcode/i.test(ph)){if(!cEl)cEl=el;continue;}" +
            "    if(/帐号|账号|用户名|学号|工号|user|account|login/i.test(ph)){if(!uEl)uEl=el;continue;}" +
            "    if(!cEl&&ml>0&&ml<=8)cEl=el;" +
            "  }" +
            "  if(!uEl||!pEl){" +
            "    try{NepuLoginPush.note('登录页上找不到账号/密码输入框，页面结构可能变了');}catch(e){}" +
            "    return 'noform';" +
            "  }" +
            "  setV(uEl,u);setV(pEl,p);" +
            "  if(cEl)setV(cEl,c);" +
            "  var btn=null,bs=[].slice.call(document.querySelectorAll('button'));" +
            "  for(var j=0;j<bs.length;j++){" +
            "    var b=bs[j];" +
            "    var tx=(b.textContent||'').replace(/\\s/g,'');" +
            "    var tp=(b.getAttribute('type')||'').toLowerCase();" +
            "    if(/登\\s*录|登录|^login$/i.test(tx)||tp==='submit'){btn=b;if(tx.indexOf('登录')>=0)break;}" +
            "  }" +
            "  if(!btn){" +
            "    var form=document.querySelector('form');" +
            "    if(form&&form.requestSubmit){try{form.requestSubmit();return 'form';}catch(e){}}" +
            "    try{NepuLoginPush.note('登录页上找不到登录按钮，页面结构可能变了');}catch(e){}" +
            "    return 'nobtn';" +
            "  }" +
            "  btn.click();" +
            "  return 'ok';" +
            "}";

    /**
     * 在 WebVPN 门户上找「本科教务系统」。
     *
     * 认两种：文字里有「本科教务」，或者链接本身就指向 jwgl.webvpn。
     * 找到就点（门户资源卡片有的是 <a>，有的是带 onclick 的 div，click() 都能触发）。
     */
    private static final String JS_PORTAL =
            "var all=[].slice.call(document.querySelectorAll('a,button,[onclick]'));" +
            "for(var i=0;i<all.length;i++){" +
            "  var el=all[i];" +
            "  var tx=(el.textContent||'').trim();" +
            "  var href=el.getAttribute('href')||el.getAttribute('data-url')||'';" +
            "  if(tx.indexOf('本科教务')>=0||tx.indexOf('教务系统')>=0||href.indexOf('jwgl.webvpn')>=0){" +
            "    el.click();return 'ok:'+tx.slice(0,20);" +
            "  }" +
            "}" +
            "return 'none';";

    /**
     * 教务系统此刻到底登进去了没有。
     *
     * 2026-12-01 实测：jwgl 的首页是登录页，只有免密走完才跳到 /new/welcome.page，
     * 页头上会出现「注销 / 退出登录」。用这个当判据，比看 URL 稳（换版也可能改路径）。
     * 返回 '1' 表示已登录。
     */
    private static final String JS_EDU_LOGGED =
            "var t=document.body?document.body.innerText:'';" +
            "if(t.indexOf('注销')>=0||t.indexOf('退出登录')>=0)return '1';" +
            "if((location.href||'').indexOf('/new/welcome.page')>=0)return '1';" +
            "return '0';";

    /**
     * 教务系统自己的免密登录，**两段式**。
     *
     * 2026-12-01 实测的真实结构（`https://jwgl.webvpn.nepu.edu.cn/`）：
     *   A|密码登录        cls=tab login-switch-item tab-selected
     *   A|统一认证登录    cls=tab login-switch-item     ← 点它只是切标签页
     *   BUTTON|立即登录   cls=layui-btn
     * 切完标签页，页面里才多出 `BUTTON|使用统一认证中心登录` —— 点那个才真跳。
     *
     * ⚠️ 老代码只匹配「统一教务登录/统一身份认证/统一登录」，而页面原文是
     *    「统一认证登录」（“统一认证登录”.indexOf(“统一身份认证”) 是 -1），
     *    所以永远点不到，教务永远进不去 —— 这就是登录死循环的根子。
     *    用户当时口述成「统一教务登录」，记的是意思，不是原字。
     */
    private static final String JS_UNIFIED =
            "var all=[].slice.call(document.querySelectorAll('a,button,[onclick]'));" +
            "var tab=null,btn=null;" +
            "for(var i=0;i<all.length;i++){" +
            "  var el=all[i];" +
            "  var tx=(el.textContent||'').trim();" +
            "  if(tx.length>40)continue;" +
            "  if(!btn&&tx.indexOf('统一认证中心登录')>=0)btn=el;" +
            // 标签页用「包含」而不是「相等」：学校前端随时可能加角标、
            // 包一层 span 或者多出换行；tm 已经 trim 过，误判面很小。
            // 而「使用统一认证中心登录」不含「统一认证登录」这个连续子串
            // （认证后面接的是「中心」），所以不会和上面的按钮撞。
            "  if(!tab&&(tx.indexOf('统一认证登录')>=0||tx.indexOf('统一身份认证登录')>=0" +
            "||tx.indexOf('统一教务登录')>=0||tx.indexOf('统一身份认证')>=0" +
            "||tx.indexOf('统一登录')>=0))tab=el;" +
            "}" +
            "if(btn){btn.click();return 'ok:btn';}" +
            "if(tab){tab.click();return 'ok:tab';}" +
            "return 'none';";

    /**
     * 只认 CAS 那几句错话，别的一律当没有。
     *
     * 和 JS_ERROR 的区别：那个是「页面说什么都往回带」，适合已经确定失败的
     * 时候用；这个是「没确定失败时探一探」，必须宁可不说话也别误报。
     */
    private static final String JS_ERR_STRICT =
            "var t=document.body?document.body.innerText:'';" +
            "var m=t.match(/(验证码[^\\n]{0,20}|密码[^\\n]{0,20}(错误|不正确)|账号[^\\n]{0,20}(错误|不存在|锁定)|用户[^\\n]{0,20}(错误|不存在|锁定)|登录失败[^\\n]{0,20})/);" +
            "if(!m)return '';" +
            "var s=m[1].trim();" +
            "if(s.length>40)s=s.slice(0,40);" +
            "return s.indexOf('请输入')===0?'':s;";

    /** 读页面上的错误提示（antd message 或红色小字），用来给用户一句人话。 */
    private static final String JS_ERROR =
            "var n=null;" +
            "var sels=['.ant-message-notice-content','.ant-form-item-explain-error','[class*=error]','[class*=tip]'];" +
            "for(var i=0;i<sels.length&&!n;i++){" +
            "  var el=document.querySelector(sels[i]);" +
            "  if(el&&el.textContent&&el.textContent.trim().length<60)n=el.textContent.trim();" +
            "}" +
            "if(n)try{NepuLoginPush.note(n);}catch(e){};" +
            "return n||'';";
}
