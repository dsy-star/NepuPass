package com.nepu.dongyoutong;

import android.app.Activity;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Android-only login and read-only NEPU WebVPN synchronization bridge. */
public final class NepuBridge {
    private static final String BASE = "https://jwgl.webvpn.nepu.edu.cn";
    private static final String UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    private static final int TIMEOUT_MS = 15000;
    private static final int MAX_PAGES = 100;
    private final Activity activity;
    private final WebView localWeb;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());

    public NepuBridge(Activity activity, WebView localWeb) {
        this.activity = activity;
        this.localWeb = localWeb;
    }

    @JavascriptInterface
    public void openLogin() {
        main.post(new Runnable() {
            @Override public void run() {
                activity.startActivity(new Intent(activity, NepuActivity.class));
            }
        });
    }

    // ===================== 后台登录（2026-11-30） =====================
    //
    // 这一组方法全部转给 NepuLogin，本体是盖在主界面上的一个隐藏 WebView。
    // 为什么挂在 NepuBridge 上、而不是再注册一个 JS 对象：网页那边
    // nepuBridgeCall() 是按 window.AndroidNepu[方法名] 找的，一个对象就够了，
    // 不用为「登录」再抄一套 id + 回调的脚手架。
    //
    // 方法名带 Login 前缀，是为了和老的 sync/state 分开 —— 老 APK 上没有这些
    // 方法，网页那边 typeof 一探就知道该退回「打开网页手动登录」。

    private NepuLogin nepuLogin;

    public void attachLogin(NepuLogin login) {
        this.nepuLogin = login;
    }

    /** 开后台登录，取回验证码（base64 图片）。 */
    @JavascriptInterface
    public void loginStart(final int id) {
        if (nepuLogin == null) { deliver(id, failure("login", "后台登录不可用，请改用手动网页登录")); return; }
        nepuLogin.start(id);
    }

    /** 只换一张验证码，不动已填的内容。 */
    @JavascriptInterface
    public void loginCaptcha(final int id) {
        if (nepuLogin == null) { deliver(id, failure("login", "后台登录不可用，请改用手动网页登录")); return; }
        nepuLogin.captcha(id);
    }

    /** 用用户填的账号 / 密码 / 验证码提交。 */
    @JavascriptInterface
    public void loginSubmit(final int id, final String user, final String pass, final String code) {
        if (nepuLogin == null) { deliver(id, failure("login", "后台登录不可用，请改用手动网页登录")); return; }
        nepuLogin.submit(id, user, pass, code);
    }

    /** 出问题时的后路：跳出 App 去学校网页手动登录。 */
    @JavascriptInterface
    public void loginManual() {
        if (nepuLogin != null) nepuLogin.manual();
        else openLogin();
    }

    /** 关掉后台登录那个隐藏 WebView（页面不登了、或已经登完）。 */
    @JavascriptInterface
    public void loginClose() {
        if (nepuLogin != null) nepuLogin.close();
    }

    /** 现在走到哪一步。关掉页面再回来时用它恢复界面。 */
    @JavascriptInterface
    public String loginStage() {
        return nepuLogin == null
                ? "{\"open\":false,\"stage\":\"none\"}"
                : nepuLogin.stage();
    }

    // =================== 空教室 / 全校课表（2026-12-05） ===================
    //
    // 网页版早年那套是打老 EAMS 的 /eams/classroom/apply/free.action，
    // 现在那个地址返回 404 —— 整块 EAMS 体系在新教务里都没有了。
    // 新教务（强智风格）学生菜单 39 项里也没有「空闲教室」，
    // 但「课表查询 → 全校课表」里有一个能查全校排课的分页接口：
    //
    //     POST /new/student/xsgrkb/paginateQxkb
    //
    // 每一行都带 pkrq（上课日期）、jcdm（节次码，如 0304）、jxcdmc（上课地点）。
    // 于是「这一节哪间教室空着」可以这样算，不需要学校另外给接口：
    //
    //     全集 = 这一周排过课的教室（按周查，约 400 间）
    //     占用 = 这一天这一段节次有课的教室
    //     空   = 全集 − 占用
    //
    // 🔴 只算「排课占用」。考试、活动、临时借用都不在这张表里，
    //    所以文案只能说「没排课的教室」，不能承诺「没人用」。

    /** 当前学期（xnxqdm）。同步流程里本来就有同一套读法，这里按进程缓存一次。 */
    private String cachedTerm = "";

    private String currentTerm() throws Exception {
        if (!cachedTerm.isEmpty()) return cachedTerm;
        String body = request("GET", BASE + "/new/student/xsgrkb/main.page", null).body;
        String t = findTermInText(body);
        if (!t.matches("[0-9]{6}")) throw new SyncException("parse", "教务页面未提供有效当前学期");
        cachedTerm = t;
        return t;
    }

    /** 每周排课行数并不大（实测整周三千多行），一次拉完比分页快得多。 */
    private static final int QXKB_ROWS = 5000;

    /** 空教室的筛选项（校区 / 教学楼 / 教室类别），直接从全校课表页的 select 里抠。 */
    @JavascriptInterface
    public void roomOptions(final int id) {
        worker.execute(new Runnable() {
            @Override public void run() {
                JSONObject result;
                try {
                    String html = request("GET", BASE + "/new/student/xsgrkb/qxkb.page?firstquery=true", null).body;
                    if (!html.contains("paginateQxkb")) throw new SyncException("parse", "教务课表页结构已变化");
                    JSONArray campuses = selectOptions(html, "xqdm");
                    JSONArray buildings = selectOptions(html, "jzwdm");
                    JSONArray types = selectOptions(html, "gnqdm");
                    if (buildings.length() == 0) throw new SyncException("parse", "教务没返回教学楼列表");
                    result = new JSONObject().put("ok", true)
                            .put("campuses", campuses).put("buildings", buildings).put("types", types);
                } catch (SyncException e) {
                    result = failure(e.kind, e.getMessage());
                } catch (java.net.SocketTimeoutException e) {
                    result = failure("timeout", "教务请求超时，请稍后重试");
                } catch (Exception e) {
                    result = failure("network", "教务网络请求失败，请检查网络后重试");
                }
                deliver(id, result);
            }
        });
    }

    /** 某一周的某一天、某一大节的空教室。zc 是周次，xq 是星期（1=周一）。 */
    @JavascriptInterface
    public void freeRooms(final int id, final String zc, final String xq,
                          final String p1, final String p2,
                          final String jzwdm, final String xqdm, final String gnqdm,
                          final String rq) {
        worker.execute(new Runnable() {
            @Override public void run() {
                JSONObject result;
                try {
                    result = freeRoomsNow(safe(zc), safe(xq), intOf(p1, 1), intOf(p2, 2),
                            safe(jzwdm), safe(xqdm), safe(gnqdm), safe(rq));
                } catch (SyncException e) {
                    result = failure(e.kind, e.getMessage());
                } catch (java.net.SocketTimeoutException e) {
                    result = failure("timeout", "教务请求超时，请稍后重试");
                } catch (Exception e) {
                    result = failure("network", "教务网络请求失败，请检查网络后重试");
                }
                deliver(id, result);
            }
        });
    }

    /** 全校课表：form 由网页侧拼好（xnxqdm/zc/xq/jcdm/jzwdm/kcdm/teaxm/...）。 */
    @JavascriptInterface
    public void qxkb(final int id, final String form) {
        worker.execute(new Runnable() {
            @Override public void run() {
                JSONObject result;
                try {
                    String f = safe(form);
                    if (f.isEmpty()) throw new SyncException("parse", "没有查询条件");
                    if (!f.contains("xnxqdm=")) {
                        String term2 = "";
                        try { term2 = currentTerm(); } catch (Throwable ignored) { }
                        if (!term2.isEmpty()) f = "xnxqdm=" + enc(term2) + "&" + f;
                    }
                    if (!f.contains("rows=")) f = f + "&rows=50";
                    if (!f.contains("page=")) f = f + "&page=1";
                    JSONObject resp = postJsonObject("/new/student/xsgrkb/paginateQxkb", f);
                    JSONArray all = rows(resp);
                    JSONArray slim = new JSONArray();
                    for (int i = 0; i < all.length(); i++) {
                        JSONObject r = all.optJSONObject(i);
                        if (r == null) continue;
                        slim.put(new JSONObject()
                                .put("rq", r.optString("pkrq"))
                                .put("jc", r.optString("jcdm"))
                                .put("room", r.optString("jxcdmc"))
                                .put("zc", r.optString("zc"))
                                .put("xq", r.optString("xq"))
                                .put("kc", r.optString("kcmc"))
                                .put("cl", r.optString("jxbmc"))
                                .put("tea", r.optString("teaxms"))
                                .put("num", r.optString("pkrs"))
                                .put("noRoom", "1".equals(r.optString("bapjxcd"))));
                    }
                    result = new JSONObject().put("ok", true)
                            .put("total", resp.optInt("total", slim.length()))
                            .put("rows", slim);
                } catch (SyncException e) {
                    result = failure(e.kind, e.getMessage());
                } catch (java.net.SocketTimeoutException e) {
                    result = failure("timeout", "教务请求超时，请稍后重试");
                } catch (Exception e) {
                    result = failure("network", "教务网络请求失败，请检查网络后重试");
                }
                deliver(id, result);
            }
        });
    }

    private JSONObject freeRoomsNow(String zc, String xq, int p1, int p2,
                                    String jzwdm, String xqdm, String gnqdm,
                                    String rq) throws Exception {
        if (zc.isEmpty()) throw new SyncException("parse", "没算出来是第几周");
        String term = "";
        try { term = currentTerm(); } catch (Throwable ignored) { }
        String filter = "&jzwdm=" + enc(jzwdm) + "&xqdm=" + enc(xqdm) + "&gnqdm=" + enc(gnqdm)
                + (term.isEmpty() ? "" : "&xnxqdm=" + enc(term));
        // ① 这一周排过课的教室 = 全集。教务的 paginateQxkb 不认 rq，只认 zc 和 xq。
        JSONObject w = postJsonObject("/new/student/xsgrkb/paginateQxkb",
                "zc=" + enc(zc) + filter + "&page=1&rows=" + QXKB_ROWS);
        JSONArray weekRows = rowsOrEmpty(w);
        java.util.LinkedHashMap<String, Boolean> universe = new java.util.LinkedHashMap<String, Boolean>();
        for (int i = 0; i < weekRows.length(); i++) {
            JSONObject r = weekRows.optJSONObject(i);
            if (r == null) continue;
            String room = r.optString("jxcdmc").trim();
            if (!room.isEmpty()) universe.put(room, Boolean.TRUE);
        }
        // ② 这一天这一段节次有课的教室 = 占用。
        java.util.HashSet<String> busy = new java.util.HashSet<String>();
        JSONObject day = postJsonObject("/new/student/xsgrkb/paginateQxkb",
                "zc=" + enc(zc) + (xq.isEmpty() ? "" : "&xq=" + enc(xq)) + filter
                        + "&page=1&rows=" + QXKB_ROWS);
        JSONArray dayRows = rowsOrEmpty(day);
        // pkrq 是实际上课日期，和选的日期对一下，差几周就把 zc 掰回来。
        int fix = weekFix(dayRows, rq);
        if (fix == 0 && dayRows.length() == 0) {
            // 周次偏了的时候这一天直接一条都没有，没法比日期，只能去隔壁两周试。
            for (int d = -1; d <= 1; d += 2) {
                int alt = intOf(zc, 1) + d;
                if (alt < 1 || alt > 30) continue;
                JSONArray probe = rowsOrEmpty(postJsonObject("/new/student/xsgrkb/paginateQxkb",
                        "zc=" + enc(String.valueOf(alt))
                                + (xq.isEmpty() ? "" : "&xq=" + enc(xq)) + filter
                                + "&page=1&rows=1"));
                if (probe.length() > 0 && weekFix(probe, rq) == 0) { fix = d; break; }
            }
        }
        if (fix != 0) {
            int zc2 = intOf(zc, 1) + fix;
            if (zc2 >= 1 && zc2 <= 30) {
                zc = String.valueOf(zc2);
                w = postJsonObject("/new/student/xsgrkb/paginateQxkb",
                        "zc=" + enc(zc) + filter + "&page=1&rows=" + QXKB_ROWS);
                weekRows = rowsOrEmpty(w);
                universe.clear();
                for (int i = 0; i < weekRows.length(); i++) {
                    JSONObject r = weekRows.optJSONObject(i);
                    if (r == null) continue;
                    String room = r.optString("jxcdmc").trim();
                    if (!room.isEmpty()) universe.put(room, Boolean.TRUE);
                }
                day = postJsonObject("/new/student/xsgrkb/paginateQxkb",
                        "zc=" + enc(zc) + (xq.isEmpty() ? "" : "&xq=" + enc(xq)) + filter
                                + "&page=1&rows=" + QXKB_ROWS);
                dayRows = rowsOrEmpty(day);
            }
        }
        for (int i = 0; i < dayRows.length(); i++) {
            JSONObject r = dayRows.optJSONObject(i);
            if (r == null) continue;
            if (!coversPeriod(r.optString("jcdm"), p1, p2)) continue;
            String room = r.optString("jxcdmc").trim();
            if (!room.isEmpty()) busy.add(room);
        }
        JSONArray free = new JSONArray();
        java.util.Iterator<String> it = universe.keySet().iterator();
        while (it.hasNext()) {
            String room = it.next();
            if (!busy.contains(room)) free.put(room);
        }
        return new JSONObject().put("ok", true).put("week", zc)
                .put("universe", universe.size()).put("occupied", busy.size())
                .put("free", free)
                .put("truncated", weekRows.length() >= QXKB_ROWS)
                .put("empty", universe.isEmpty());
    }

    /** 第一行 pkrq 与所选日期差几周。 */
    private static int weekFix(JSONArray dayRows, String rq) {
        String want = rq == null ? "" : rq.trim();
        if (want.length() < 10 || dayRows == null) return 0;
        for (int i = 0; i < dayRows.length(); i++) {
            JSONObject r = dayRows.optJSONObject(i);
            if (r == null) continue;
            String got = r.optString("pkrq").trim();
            if (got.length() < 10) continue;
            long a = ymd(got), b = ymd(want);
            if (a <= 0 || b <= 0) return 0;
            return (int) Math.round((a - b) / (7.0 * 86400000L));
        }
        return 0;
    }

    /** "2026-12-07" → 当天零点的毫秒数，解析失败返回 0。 */
    private static long ymd(String s) {
        try {
            java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.CHINA);
            f.setLenient(false);
            java.util.Date d = f.parse(s.substring(0, 10));
            return d == null ? 0 : d.getTime();
        } catch (Throwable t) {
            return 0;
        }
    }

    /** 节次码是两位一节拼起来的："0304" = 3-4 节，"01020304" = 1-4 节，"05" = 第 5 节。 */
    private static boolean coversPeriod(String jcdm, int p1, int p2) {
        String s = jcdm == null ? "" : jcdm.trim();
        for (int i = 0; i < s.length(); i += 2) {
            String two = s.substring(i, Math.min(i + 2, s.length()));
            int n = intOf(two, -1);
            if (n == p1 || n == p2) return true;
        }
        return false;
    }

    /** 抠 <select id="X"> 里的 <option>，顺手把「00001-第一教学楼{校本部}」理成「第一教学楼」。 */
    private static JSONArray selectOptions(String html, String id) throws Exception {
        JSONArray out = new JSONArray();
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("(?is)<select\\b[^>]*\\bid=[\"']" + id + "[\"'][^>]*>(.*?)</select>")
                .matcher(html);
        if (!m.find()) return out;
        java.util.regex.Matcher o = java.util.regex.Pattern
                .compile("(?is)<option\\b[^>]*\\bvalue=[\"']([^\"']*)[\"'][^>]*>(.*?)</option>")
                .matcher(m.group(1));
        while (o.find()) {
            String value = o.group(1);
            String name = android.text.Html.fromHtml(o.group(2)).toString().trim();
            if (name.isEmpty() || "全部".equals(name)) continue;
            int dash = name.indexOf('-');
            if (dash >= 0) name = name.substring(dash + 1).trim();
            int brace = name.indexOf('{');
            if (brace > 0) name = name.substring(0, brace).trim();
            if (name.isEmpty()) continue;
            out.put(new JSONObject().put("id", value).put("name", name));
        }
        return out;
    }

    private static String safe(String s) { return s == null ? "" : s.trim(); }

    private static int intOf(String s, int fallback) {
        try { return Integer.parseInt(String.valueOf(s).trim()); } catch (Exception e) { return fallback; }
    }

    // ======================================================================
    // 成绩单（2026-12-05）
    //
    // 教务的「证明材料 → 成绩单」(`/new/student/cjd/find.page`) 只有四样选项，
    // 点「预览」时它把参数拼成 GET 去 `/new/student/cjd/printcjdnepu?...`，
    // 服务端直接吐一个 PDF（实测中文 629 KB / 英文 602 KB）。
    //
    // 🔴 所以这里不需要另外排版：**要的是那张官方成绩单**，自己画一张长得像的
    //    反而没用（学校盖章的才是能交的那份）。取回字节、落地、交给系统分享。
    // ======================================================================

    /** 异常的给人看的那句话。`safeMessage` 只收 Exception，这里要收 Throwable。 */
    private static String errText(Throwable t) {
        if (t == null) return "未知错误";
        String m = t.getMessage();
        return (m == null || m.isEmpty()) ? String.valueOf(t) : m;
    }

    /** 二进制下载。`request()` 会把响应当 UTF-8 文本吞掉，PDF 走那条路必坏。 */
    private byte[] fetchBytes(String address) throws Exception {
        URL url = new URL(address);
        if (!isExactEduUrl(url)) throw new SyncException("scope", "拒绝非教务目标地址");
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        try {
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(TIMEOUT_MS);
            c.setReadTimeout(TIMEOUT_MS);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Referer", BASE + "/new/welcome.page");
            String cookie = CookieManager.getInstance().getCookie(address);
            if (cookie != null && !cookie.isEmpty()) c.setRequestProperty("Cookie", cookie);
            int code = c.getResponseCode();
            for (java.util.Map.Entry<String, java.util.List<String>> h : c.getHeaderFields().entrySet()) {
                if (h.getKey() != null && h.getKey().equalsIgnoreCase("Set-Cookie")) {
                    for (String value : h.getValue()) updateCookie(address, value);
                }
            }
            if (code >= 300 && code < 400) {
                throw new SyncException("auth", "教务会话已过期，请重新登录 WebVPN 和教务系统");
            }
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            if (in != null) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    // 成绩单实测 600 KB 上下，留 12 MB 只是为了别被异常响应拖死。
                    if (out.size() + n > 12 * 1024 * 1024) {
                        throw new SyncException("limit", "文件超过大小上限");
                    }
                    out.write(buf, 0, n);
                }
                in.close();
            }
            if (code < 200 || code >= 300) throw new SyncException("http", "教务服务器返回 HTTP " + code);
            byte[] b = out.toByteArray();
            if (b.length < 4 || b[0] != '%' || b[1] != 'P' || b[2] != 'D' || b[3] != 'F') {
                // 登录态掉了时服务端回的是登录页 HTML，不是 PDF —— 这一条
                // 比「下载成功但打不开」有用得多。
                throw new SyncException("auth", "教务没给 PDF，登录态可能已失效");
            }
            return b;
        } finally {
            c.disconnect();
        }
    }

    private static String stamp() {
        return new SimpleDateFormat("yyyyMMdd", Locale.US).format(new Date());
    }

    /** 落地 + 拉起系统分享。返回文件名，失败抛异常。 */
    private String saveAndSharePdf(String name, byte[] pdf) throws Exception {
        File f = new File(ShareProvider.dir(activity), name);
        FileOutputStream os = new FileOutputStream(f);
        try {
            os.write(pdf);
        } finally {
            os.close();
        }
        Intent send = new Intent(Intent.ACTION_SEND);
        send.setType("application/pdf");
        send.putExtra(Intent.EXTRA_STREAM, ShareProvider.uriFor(name));
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        Intent it = Intent.createChooser(send, "成绩单");
        it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        activity.startActivity(it);
        return name;
    }

    /**
     * 生成成绩单并交给系统分享。
     *
     * `lang`：`cn` / `en`；`xslb`：`01` 在校生 / `02` 毕业生。
     * `xxk`（包括公选课）固定开 —— 打关了「公选课」的成绩单拿去保研/找工作会缺课，
     * 而关掉它唯一的用处是让绩点好看一点，那不是这个 App 该帮的事。
     */
    @JavascriptInterface
    public void transcript(final int id, final String lang, final String xslb) {
        worker.execute(new Runnable() {
            public void run() {
                try {
                    String l = "en".equalsIgnoreCase(lang) ? "en" : "cn";
                    String lb = "02".equals(xslb) ? "02" : "01";
                    // 模板号在页面 JS 里是写死的（`params.xsdms = '300112665'`），
                    // 不排除是按学校配的，所以读页面现取一次，取不到才用这个兜底。
                    String xsdms = "300112665";
                    try {
                        String page = request("GET", BASE + "/new/student/cjd/find.page", null).body;
                        java.util.regex.Matcher m = java.util.regex.Pattern
                                .compile("xsdms\\s*=\\s*'(\\d+)'").matcher(page);
                        if (m.find()) xsdms = m.group(1);
                    } catch (Exception ignored) {
                        // 读不到就用兜底值，别因为这一趟失败把整个功能停掉
                    }
                    String url = BASE + "/new/student/cjd/printcjdnepu?xxk=1&cjdlx=" + l
                            + "&xslb=" + lb + "&nobyxwjl=" + ("01".equals(lb) ? "1" : "0")
                            + "&xsdms=" + xsdms + "&dyfs=1";
                    byte[] pdf = fetchBytes(url);
                    String name = "东油通-成绩单-" + ("en".equals(l) ? "英文" : "中文") + "-" + stamp() + ".pdf";
                    saveAndSharePdf(name, pdf);
                    JSONObject o = new JSONObject();
                    o.put("ok", true);
                    o.put("name", name);
                    o.put("size", pdf.length);
                    deliver(id, o);
                } catch (SyncException e) {
                    deliver(id, failure(e.kind, e.getMessage()));
                } catch (Throwable t) {
                    deliver(id, failure("network", errText(t)));
                }
            }
        });
    }

    // ======================================================================
    // 教学校历（2026-12-05）
    //
    // `/new/student/xlxx/xlxxlist.page` 里那张月历表是现算的：页面用
    // `entss.post("/new/xlxx/data", {xnxqdm})` 拿 JSON，自己排成 5 个月 ×
    // 每周一行。这里就把那一步的 JSON 直接要过来，排版的活留给网页。
    //
    // 返回的 `zt` 是「这一天算不算上课日」（`1` = 上课）：学校放假、调休
    // 都体现在这一位，这也是校历唯一比我们按周次推算更准的地方。
    // ======================================================================

    /** 读 `select#<id>` 的选项，保留原始文字（`2026-2027-1` 不能被当成前缀切掉）。 */
    private static JSONArray optionPairs(String html, String id) {
        JSONArray out = new JSONArray();
        java.util.regex.Matcher sel = java.util.regex.Pattern
                .compile("(?is)<select\\b[^>]*\\bid=[\"']" + id + "[\"'][^>]*>(.*?)</select>")
                .matcher(html);
        if (!sel.find()) return out;
        java.util.regex.Matcher op = java.util.regex.Pattern
                .compile("(?is)<option\\b[^>]*\\bvalue=[\"']([^\"']*)[\"'][^>]*>(.*?)</option>")
                .matcher(sel.group(1));
        while (op.find()) {
            String v = op.group(1).trim();
            String t = op.group(2).replaceAll("(?is)<[^>]+>", "").trim();
            if (v.isEmpty() || t.isEmpty()) continue;
            JSONObject o = new JSONObject();
            try {
                o.put("id", v);
                o.put("name", t);
            } catch (Exception e) { continue; }
            out.put(o);
        }
        return out;
    }

    /** 校历可选的学期 + 当前学期。 */
    @JavascriptInterface
    public void xlxxTerms(final int id) {
        worker.execute(new Runnable() {
            public void run() {
                try {
                    String html = request("GET", BASE + "/new/student/xlxx/xlxxlist.page", null).body;
                    JSONArray terms = optionPairs(html, "xnxqdm");
                    JSONObject o = new JSONObject();
                    o.put("ok", true);
                    o.put("terms", terms);
                    String cur = "";
                    try { cur = currentTerm(); } catch (Exception ignored) { }
                    o.put("current", cur);
                    deliver(id, o);
                } catch (SyncException e) {
                    deliver(id, failure(e.kind, e.getMessage()));
                } catch (Throwable t) {
                    deliver(id, failure("network", errText(t)));
                }
            }
        });
    }

    /** 某学期的校历：按月分块，每块若干周，每周若干天。 */
    @JavascriptInterface
    public void xlxx(final int id, final String term) {
        worker.execute(new Runnable() {
            public void run() {
                try {
                    String t = safe(term);
                    if (t.isEmpty()) t = currentTerm();
                    String body = request("POST", BASE + "/new/xlxx/data", "xnxqdm=" + enc(t)).body;
                    JSONObject root = new JSONObject(body);
                    if (root.optInt("code", -1) != 0) {
                        throw new SyncException("parse", "教务没给校历数据");
                    }
                    JSONArray blocks = root.optJSONArray("data");
                    JSONArray months = new JSONArray();
                    for (int i = 0; blocks != null && i < blocks.length(); i++) {
                        JSONArray rows = blocks.optJSONArray(i);
                        if (rows == null || rows.length() == 0) continue;
                        String month = "";
                        JSONArray weeks = new JSONArray();
                        for (int j = 0; j < rows.length(); j++) {
                            JSONArray row = rows.optJSONArray(j);
                            if (row == null) continue;
                            String week = "";
                            JSONArray days = new JSONArray();
                            for (int k = 0; k < row.length(); k++) {
                                JSONObject cell = row.optJSONObject(k);
                                if (cell == null) continue;
                                String type = cell.optString("type", "");
                                if ("zc".equals(type)) {
                                    // 🔴 用 value（"1"），不是 fullText（"第1周"）：
                                    //    网页那边会拼成「第 N 周」，两边都带「第…周」就重了。
                                    week = cell.optString("value", cell.optString("fullText", ""));
                                    continue;
                                }
                                if (!"day".equals(type)) continue;
                                String full = cell.optString("fullText", "").trim();
                                // 空格子（月首/月末凑格子用）没有日期，直接跳过。
                                if (full.isEmpty()) continue;
                                if (month.isEmpty()) month = cell.optString("month", "");
                                JSONObject d = new JSONObject();
                                d.put("d", full);
                                d.put("rest", !"1".equals(cell.optString("zt", "")));
                                String bz = cell.optString("bz", "").trim();
                                if (!bz.isEmpty()) d.put("note", bz);
                                days.put(d);
                            }
                            if (days.length() == 0) continue;
                            JSONObject w = new JSONObject();
                            w.put("week", week);
                            w.put("days", days);
                            weeks.put(w);
                        }
                        if (weeks.length() == 0) continue;
                        JSONObject m = new JSONObject();
                        m.put("month", month);
                        m.put("weeks", weeks);
                        months.put(m);
                    }
                    JSONObject o = new JSONObject();
                    o.put("ok", true);
                    o.put("term", t);
                    o.put("months", months);
                    deliver(id, o);
                } catch (SyncException e) {
                    deliver(id, failure(e.kind, e.getMessage()));
                } catch (Throwable e) {
                    deliver(id, failure("network", errText(e)));
                }
            }
        });
    }

    @JavascriptInterface
    public String state() {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", true);
            out.put("loginAvailable", true);
            out.put("requiresLoginVerification", true);
        } catch (Exception ignored) { }
        return out.toString();
    }

    @JavascriptInterface
    public void sync(final int id, final String term) {
        worker.execute(new Runnable() {
            @Override public void run() {
                JSONObject result;
                try {
                    result = syncSnapshot(term == null ? "" : term.trim());
                } catch (SyncException e) {
                    result = failure(e.kind, e.getMessage());
                } catch (java.net.SocketTimeoutException e) {
                    result = failure("timeout", "教务请求超时，请稍后重试");
                } catch (Exception e) {
                    result = failure("network", "教务网络请求失败，请检查网络后重试");
                }
                final String payload = result.toString();
                main.post(new Runnable() {
                    @Override public void run() {
                        if (localWeb == null || activity.isFinishing() || activity.isDestroyed()) return;
                        android.net.Uri local = android.net.Uri.parse(localWeb.getUrl() == null ? "" : localWeb.getUrl());
                        if (!"https".equals(local.getScheme()) || !"app.local".equals(local.getHost())) return;
                        String script = "window.__nepuDone&&window.__nepuDone(" + id + "," + JSONObject.quote(payload) + ")";
                        try { localWeb.evaluateJavascript(script, null); } catch (Throwable ignored) { }
                    }
                });
            }
        });
    }

    private void deliver(final int id, JSONObject result) {
        final String payload = result.toString();
        main.post(new Runnable() {
            @Override public void run() {
                if (localWeb == null || activity.isFinishing() || activity.isDestroyed()) return;
                android.net.Uri local = android.net.Uri.parse(localWeb.getUrl() == null ? "" : localWeb.getUrl());
                if (!"https".equals(local.getScheme()) || !"app.local".equals(local.getHost())) return;
                try { localWeb.evaluateJavascript("window.__nepuDone&&window.__nepuDone(" + id + "," + JSONObject.quote(payload) + ")", null); }
                catch (Throwable ignored) { }
            }
        });
    }

    @JavascriptInterface
    public void syncNotices(final int id) {
        worker.execute(new Runnable() {
            @Override public void run() {
                JSONObject result;
                try {
                    result = new JSONObject().put("ok", true).put("data",
                            new JSONObject().put("notices", noticeSnapshot()));
                } catch (SyncException e) { result = failure(e.kind, e.getMessage()); }
                catch (Exception e) { result = failure("network", "公告同步失败，请稍后重试"); }
                deliver(id, result);
            }
        });
    }

    @JavascriptInterface
    public void noticeDetail(final int id, final String noticeId) {
        worker.execute(new Runnable() {
            @Override public void run() {
                try {
                    if (noticeId == null || !noticeId.matches("[0-9]{1,32}")) throw new SyncException("parse", "公告编号无效");
                    String html = request("GET", BASE + "/new/desktop/ggtzview.page?ggtzdm=" + noticeId, null).body;
                    deliver(id, new JSONObject().put("ok", true).put("data", new JSONObject().put("html", html)));
                } catch (SyncException e) { deliver(id, failure(e.kind, e.getMessage())); }
                catch (Exception e) { deliver(id, failure("network", "公告正文读取失败，请稍后重试")); }
            }
        });
    }

    @JavascriptInterface
    public void openNotice(final String noticeId) {
        if (noticeId == null || !noticeId.matches("[0-9]{1,32}")) return;
        main.post(new Runnable() {
            @Override public void run() {
                activity.startActivity(new Intent(activity, NepuActivity.class).putExtra("noticeId", noticeId));
            }
        });
    }

    private JSONObject noticeSnapshot() throws Exception {
        String html = request("GET", BASE + "/new/desktop", null).body;
        if (!html.contains("通知公告")) throw new SyncException("parse", "教务公告列表结构已变化");
        JSONArray items = new JSONArray();
        java.util.regex.Matcher li = java.util.regex.Pattern.compile("(?is)<li\\b[^>]*>(.*?)</li>").matcher(html);
        while (li.find()) {
            String block = li.group(1);
            java.util.regex.Matcher a = java.util.regex.Pattern.compile("(?is)<a\\b[^>]*href=['\"](/new/desktop/ggtzview[.]page[?]ggtzdm=([0-9]{1,32}))['\"][^>]*>(.*?)</a>").matcher(block);
            if (!a.find()) continue;
            java.util.regex.Matcher date = java.util.regex.Pattern.compile("[0-9]{4}-[0-9]{2}-[0-9]{2}(?: [0-9]{2}:[0-9]{2}:[0-9]{2})?").matcher(block.substring(a.end()));
            if (!date.find()) throw new SyncException("parse", "公告缺少发布时间");
            String title = android.text.Html.fromHtml(a.group(3)).toString().trim();
            if (title.isEmpty()) throw new SyncException("parse", "公告缺少标题");
            items.put(new JSONObject().put("id", a.group(2)).put("title", title).put("date", date.group()));
        }
        if (items.length() == 0 && html.contains("ggtzview.page"))
            throw new SyncException("parse", "教务公告结构已变化，已保留缓存");
        return new JSONObject().put("items", items).put("at", System.currentTimeMillis() / 1000);
    }

    private JSONObject syncSnapshot(String requestedTerm) throws Exception {
        String mainBody = request("GET", BASE + "/new/student/xsgrkb/main.page", null).body;
        String current = findTermInText(mainBody);
        String term = requestedTerm.isEmpty() ? current : requestedTerm;
        if (!term.matches("[0-9]{6}")) throw new SyncException("parse", "教务页面未提供有效当前学期");
        String weekBody = request("GET", BASE + "/new/student/xsgrkb/week.page?xnxqdm=" + enc(term), null).body;
        JSONArray terms = findTermsFromText(weekBody);
        if (terms.length() == 0) terms.put(new JSONObject().put("id", term).put("name", term));

        JSONArray weekDates = postJson("/new/xlxx/getDatesOfWeek", "xnxqdm=" + enc(term) + "&zc=1");
        String monday = firstDate(weekDates);
        if (monday.isEmpty()) throw new SyncException("parse", "未能解析学期第一周日期");

        JSONObject timetable = postJsonObject("/new/student/xsgrkb/getCalendarWeekDatas",
                "xnxqdm=" + enc(term) + "&zc=&d1=" + enc(monday + " 00:00:00") +
                        "&d2=" + enc(addDays(monday, 7) + " 00:00:00"));
        JSONArray courses = rows(timetable);
        JSONArray grades = paginate("/new/student/xskccj/kccjDatas", new JSONObject(),
                "xnxqdm=&source=kccjlist&sort=xnxqdm%2Ckcmc&order=asc&primarySort=cjdm+desc");
        JSONArray exams = paginate("/new/student/xsksrw/paginateXsksrw", new JSONObject(),
                "xnxqdm=" + enc(term) + "&sort=zc%2Cxq%2Cjcdm2&order=asc");

        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("kind", "");
        out.put("error", "");
        out.put("data", new JSONObject().put("term", term).put("terms", terms)
                .put("week1Monday", monday).put("courses", courses)
                .put("exams", exams).put("grades", grades).put("businessHours", businessHours(weekBody)));
        try { out.getJSONObject("data").put("notices", noticeSnapshot()); }
        catch (Exception e) { out.getJSONObject("data").put("noticesError", "公告同步失败，已保留上次内容"); }
        return out;
    }

    private JSONArray paginate(String path, JSONObject page, String baseForm) throws Exception {
        JSONArray all = new JSONArray();
        int total = -1;
        java.util.HashSet<String> pages = new java.util.HashSet<String>();
        for (int n = 1; n <= MAX_PAGES; n++) {
            JSONObject response = postJsonObject(path, baseForm + "&page=" + n + "&rows=20");
            JSONArray batch = rows(response);
            if (!response.has("total")) throw new SyncException("parse", "教务分页响应缺少 total");
            int reportedTotal = response.optInt("total", -1);
            if (reportedTotal < 0 || reportedTotal > MAX_PAGES * 20) throw new SyncException("limit", "教务分页数量超出上限");
            if (total < 0) total = reportedTotal;
            else if (total != reportedTotal) throw new SyncException("parse", "教务记录数量在同步中发生变化，请重试");
            if (batch.length() > 0 && !pages.add(batch.toString())) throw new SyncException("parse", "教务重复返回同一页，请重试");
            for (int i = 0; i < batch.length(); i++) all.put(batch.get(i));
            if (all.length() > total) throw new SyncException("parse", "教务分页数量不一致，请重试");
            if (all.length() == total) return all;
            if (batch.length() == 0) throw new SyncException("parse", "教务分页提前结束，请重新同步");
        }
        throw new SyncException("limit", "教务分页数量超出上限");
    }

    private JSONObject getJson(String path, String query) throws Exception {
        Response r = request("GET", BASE + path + (query == null || query.isEmpty() ? "" : "?" + query), null);
        return jsonObject(r);
    }

    /** 同 rows()，但「这一周一条排课都没有」算空数组，不算解析失败。 */
    private static JSONArray rowsOrEmpty(JSONObject o) {
        try { return rows(o); } catch (SyncException e) { return new JSONArray(); }
    }

    private JSONObject postJsonObject(String path, String form) throws Exception {
        return jsonObject(request("POST", BASE + path, form));
    }

    private JSONArray postJson(String path, String form) throws Exception {
        Response r = request("POST", BASE + path, form);
        Object value = parseJson(r);
        if (value instanceof JSONArray) return (JSONArray) value;
        if (value instanceof JSONObject) {
            JSONObject o = (JSONObject) value;
            JSONArray a = o.optJSONArray("data");
            if (a != null) return a;
        }
        throw new SyncException("parse", "教务日期响应格式异常");
    }

    private Response request(String method, String address, String form) throws Exception {
        URL url = new URL(address);
        if (!isExactEduUrl(url)) throw new SyncException("scope", "拒绝非教务目标地址");
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        try {
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(TIMEOUT_MS);
        c.setReadTimeout(TIMEOUT_MS);
        c.setRequestMethod(method);
        c.setRequestProperty("User-Agent", UA);
        c.setRequestProperty("Accept", "application/json, text/javascript, */*; q=0.01");
        c.setRequestProperty("X-Requested-With", "XMLHttpRequest");
        c.setRequestProperty("Referer", BASE + "/new/welcome.page");
        String cookie = CookieManager.getInstance().getCookie(address);
        if (cookie != null && !cookie.isEmpty()) c.setRequestProperty("Cookie", cookie);
        if (form != null) {
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
            OutputStream os = c.getOutputStream();
            os.write(form.getBytes(StandardCharsets.UTF_8));
            os.close();
        }
        int code = c.getResponseCode();
        for (java.util.Map.Entry<String, java.util.List<String>> h : c.getHeaderFields().entrySet()) {
            if (h.getKey() != null && h.getKey().equalsIgnoreCase("Set-Cookie")) {
                for (String value : h.getValue()) updateCookie(address, value);
            }
        }
        String location = c.getHeaderField("Location");
        if (code >= 300 && code < 400) {
            if (location != null) {
                URL next = new URL(url, location);
                if (!isExactEduUrl(next)) throw new SyncException("auth", "教务会话已过期，请重新登录 WebVPN 和教务系统");
            }
            throw new SyncException("http", "教务请求重定向，当前登录态可能已失效");
        }
        InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        if (in != null) {
            byte[] buf = new byte[8192]; int n;
            while ((n = in.read(buf)) != -1) {
                if (out.size() + n > 4 * 1024 * 1024) throw new SyncException("limit", "教务响应超过大小上限");
                out.write(buf, 0, n);
            }
            in.close();
        }
        String type = c.getContentType();
        String text = new String(out.toByteArray(), StandardCharsets.UTF_8);
        if (code < 200 || code >= 300) throw new SyncException("http", "教务服务器返回 HTTP " + code);
        boolean page = url.getPath().endsWith(".page")
                || url.getPath().equals("/new/desktop");
        String lower = text.toLowerCase(java.util.Locale.ROOT);
        if (lower.contains("type=\"password\"") || lower.contains("type='password'")
                || lower.contains("/users/sign_in") || lower.contains("lyuapserver/login")
                || (!page && ((type != null && type.toLowerCase().contains("text/html")) || looksHtml(text))))
            throw new SyncException("auth", "教务会话已过期，请返回 WebVPN 登录并进入教务系统");
        return new Response(url.toString(), text);
        } finally {
            c.disconnect();
        }
    }

    private void updateCookie(final String address, final String value) throws Exception {
        final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
        main.post(new Runnable() {
            @Override public void run() {
                CookieManager.getInstance().setCookie(address, value, new android.webkit.ValueCallback<Boolean>() {
                    @Override public void onReceiveValue(Boolean accepted) { done.countDown(); }
                });
            }
        });
        if (!done.await(5, java.util.concurrent.TimeUnit.SECONDS))
            throw new SyncException("timeout", "教务会话更新超时，请重新同步");
    }

    private JSONObject jsonObject(Response r) throws Exception {
        Object o = parseJson(r);
        if (!(o instanceof JSONObject)) throw new SyncException("parse", "教务响应不是 JSON 对象");
        JSONObject j = (JSONObject) o;
        if (j.has("code") && j.optInt("code", 0) != 0)
            throw new SyncException("business", j.optString("message", "教务查询失败"));
        return j;
    }

    private Object parseJson(Response r) throws Exception {
        if (!isExactEduUrl(new URL(r.url))) throw new SyncException("auth", "请求最终地址超出教务范围");
        try { return new org.json.JSONTokener(r.body).nextValue(); }
        catch (Exception e) { throw new SyncException("auth", "教务返回非 JSON 内容，请检查登录状态"); }
    }

    private static JSONArray rows(JSONObject o) throws SyncException {
        JSONArray a = o.optJSONArray("rows");
        if (a == null || a.length() == 0) {
            JSONArray dataRows = o.optJSONArray("data");
            if (dataRows != null) a = dataRows;
        }
        if (a == null && o.opt("data") instanceof JSONObject) {
            JSONObject data = o.optJSONObject("data");
            a = data.optJSONArray("rows");
            if (a == null) a = data.optJSONArray("data");
        }
        if (a == null) throw new SyncException("parse", "教务响应缺少有效记录数组");
        return a;
    }

    private static JSONArray findTerms(JSONObject page) {
        JSONArray found = findArray(page, "xnxqList", "terms", "semesterList", "xnxqdmList");
        if (found == null) found = new JSONArray();
        return found;
    }

    private static JSONArray findTermsFromText(String text) throws Exception {
        JSONArray out = new JSONArray();
        java.util.regex.Matcher select = java.util.regex.Pattern.compile("(?is)<select[^>]*(?:id|name)=['\"]xnxqdm['\"][^>]*>(.*?)</select>").matcher(text);
        String termSelect = select.find() ? select.group(1) : "";
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?is)<option[^>]*value=['\"]([0-9]{6})['\"][^>]*>(.*?)</option>").matcher(termSelect);
        java.util.HashSet<String> seen = new java.util.HashSet<String>();
        while (m.find() && out.length() < 100) {
            String id = m.group(1);
            if (seen.add(id)) out.put(new JSONObject().put("id", id).put("name", android.text.Html.fromHtml(m.group(2)).toString().trim()));
        }
        java.util.regex.Matcher objects = java.util.regex.Pattern.compile("(?is)['\"]?(?:id|xnxqdm)['\"]?[ ]*:[ ]*['\"]([0-9]{6})['\"][^{}]{0,300}?['\"]?(?:name|text|xnxqmc)['\"]?[ ]*:[ ]*['\"]([^'\"]+)['\"]").matcher(text);
        while (objects.find() && out.length() < 100) {
            if (seen.add(objects.group(1))) out.put(new JSONObject().put("id", objects.group(1)).put("name", objects.group(2)));
        }
        return out;
    }

    private static String findTermInText(String text) {
        String[] patterns = {
            "(?i)week[.]page[?]xnxqdm=([0-9]{6})",
            "(?i)xnxqdm[ ]*=[ ]*['\"]?([0-9]{6})",
            "(?i)['\"]?(?:xnxqdm|currentTerm|curXnxqdm)['\"]?[ ]*:[ ]*['\"]?([0-9]{6})",
            "(?is)name=['\"]xnxqdm['\"][^>]*value=['\"]([0-9]{6})['\"]",
            "(?is)<option[^>]*value=['\"]([0-9]{6})['\"][^>]*selected"
        };
        for (String pattern : patterns) {
            java.util.regex.Matcher m = java.util.regex.Pattern.compile(pattern).matcher(text);
            if (m.find()) return m.group(1);
        }
        return "";
    }

    private static JSONArray findArray(JSONObject o, String... keys) {
        for (String key : keys) if (o.optJSONArray(key) != null) return o.optJSONArray(key);
        java.util.Iterator<String> it = o.keys();
        while (it.hasNext()) {
            Object v = o.opt(it.next());
            if (v instanceof JSONObject) {
                JSONArray a = findArray((JSONObject) v, keys);
                if (a != null) return a;
            }
        }
        return null;
    }

    private static String findCurrentTerm(JSONObject page, JSONArray terms) {
        String direct = findTermValue(page);
        if (!direct.isEmpty()) return direct;
        for (int i = 0; i < terms.length(); i++) {
            JSONObject t = terms.optJSONObject(i);
            if (t != null && (t.optBoolean("current") || t.optBoolean("isCurrent") || "1".equals(t.optString("dq")))) {
                String id = t.optString("id", t.optString("xnxqdm", t.optString("value")));
                if (!id.isEmpty()) return id;
            }
        }
        return "";
    }

    private static String findTermValue(JSONObject o) {
        String[] keys = {"xnxqdm", "currentTerm", "termId", "curXnxqdm"};
        for (String k : keys) { String v = o.optString(k, ""); if (v.matches("[0-9]{6}")) return v; }
        java.util.Iterator<String> it = o.keys();
        while (it.hasNext()) { Object v = o.opt(it.next()); if (v instanceof JSONObject) { String s = findTermValue((JSONObject) v); if (!s.isEmpty()) return s; } }
        return "";
    }

    private static JSONArray businessHours(String page) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(?is)businessHours[ ]*=[ ]*[$][.]parseJSON[(]'(.*?)'[)]").matcher(page);
        if (m.find()) {
            try { return new JSONArray(m.group(1)); } catch (Exception ignored) { }
        }
        return new JSONArray();
    }

    private static String firstDate(JSONArray a) {
        for (int i = 0; i < a.length(); i++) {
            JSONObject day = a.optJSONObject(i);
            if (day != null && "1".equals(day.optString("xqmc")) && day.optString("rq").matches("[0-9]{4}-[0-9]{2}-[0-9]{2}"))
                return day.optString("rq");
        }
        for (int i = 0; i < a.length(); i++) {
            Object v = a.opt(i);
            if (v instanceof String) {
                String s = ((String) v).trim();
                if (s.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}.*")) return s.substring(0, 10);
            } else if (v instanceof JSONObject) {
                JSONObject row = (JSONObject) v;
                String[] keys = {"rq", "date", "rqdm", "kssj", "weekStart"};
                for (String key : keys) {
                    String d = row.optString(key, "").trim();
                    if (d.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}.*")) return d.substring(0, 10);
                }
            }
        }
        return "";
    }

    private static String addDays(String ymd, int days) throws Exception {
        java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US);
        java.util.Calendar c = java.util.Calendar.getInstance(); c.setTime(f.parse(ymd)); c.add(java.util.Calendar.DAY_OF_MONTH, days);
        return f.format(c.getTime());
    }

    private static boolean isExactEduUrl(URL u) {
        return "https".equalsIgnoreCase(u.getProtocol()) && (u.getPort() == -1 || u.getPort() == 443)
                && "jwgl.webvpn.nepu.edu.cn".equalsIgnoreCase(u.getHost());
    }

    private static boolean looksHtml(String text) {
        String s = text.trim().toLowerCase(java.util.Locale.ROOT);
        return s.startsWith("<!doctype html") || s.startsWith("<html") || s.contains("<form") || s.contains("<title>登录");
    }

    private static String enc(String s) throws Exception { return URLEncoder.encode(s, "UTF-8"); }
    private static JSONObject failure(String kind, String error) {
        JSONObject o = new JSONObject(); try { o.put("ok", false); o.put("kind", kind); o.put("error", error); o.put("data", JSONObject.NULL); } catch (Exception ignored) { }
        return o;
    }
    private static String safeMessage(Exception e) { String m = e.getMessage(); return m == null || m.isEmpty() ? "网络请求失败" : m; }

    private static final class Response {
        final String url, body;
        Response(String url, String body) { this.url = url; this.body = body; }
    }
    private static final class SyncException extends Exception {
        final String kind;
        SyncException(String kind, String message) { super(message); this.kind = kind; }
    }
}
