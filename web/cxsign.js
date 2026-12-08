/*!
 * 学习通签到（隐藏模块）—— web/cxsign.js
 * =====================================================================
 * 这是什么
 * ---------------------------------------------------------------------
 * 一个**完全隔离**的模块：签到协议、界面、暗门全在这一个文件里。
 * 它不往 app.js 里插一行，也不改 native.js 的任何既有逻辑 —— 只在
 * index.html 尾巴上多引一个 `<script defer src="cxsign.js">`。
 *
 * 怎么进来
 * ---------------------------------------------------------------------
 * 功能页左上角那个「功能」标题，**按住三秒**才开。
 * 和「检查更新」那颗标题的暗门（app.js 的 updTitleTaps，2026-11-30）同一套
 * 手势：不放到菜单里，是因为这不是给所有人用的功能 —— 它替用户**提交**了
 * 一个动作，和「教务只读、不代提交」的既有承诺是两个口径，见下面那段。
 *
 * 协议从哪来
 * ---------------------------------------------------------------------
 * 逐条照抄 ChaoxingSignFaker（github.com/aquamarine5/ChaoxingSignFaker，
 * AGPL-3.0）的 signer/ChaoxingSigner.kt 及五个 Signer 子类。参数**顺序**
 * 也照抄：服务端有没有顺序依赖没人验证过，那就别赌。
 * 借鉴不了的只有两处，写在 android/src/com/nepu/dongyoutong/CxSign.java：
 * RSA 设备信息（WebCrypto 拼不出来）和设备码（要落本机）。
 *
 * 🔴 这里和「学习」页的老规矩冲突，得说清楚
 * ---------------------------------------------------------------------
 * native.js 顶上写着「学习通只读。不签到、不刷课、不代写。」—— 这个模块
 * 就是那条规矩的例外，而且是有意的例外：
 *   · 它**默认不出现**（长按三秒才开），不影响任何人原来的用法；
 *   · 它**不自动**（不挂后台、不定时、不扫到就签），每一次都是人按的；
 *   · 它不刷课、不代写作业、不替人答题；
 *   · 换账号这件事**只在本页面内生效**，退出就把罐子还给主账号。
 *
 * 功能对齐参考仓库（2026-12-07 用户要求「完全按它的功能清单来」）
 * ---------------------------------------------------------------------
 * 五种签到：签到码 / 位置 / 手势 / 二维码 / 拍照。
 * 外加：滑块（图片给用户点，不加模型）、多账号（账号列表、每账号独立设备码与照片）。
 *
 * 🔴 人脸识别：**不做**（2026-12-08 决定）。
 *   实测（_diag/live10.mjs ~ live15.mjs，真账号真活动）：要求人脸的场次，
 *   check-face-result 对「照片 objectId + faceResult」一律回 CFR007 —— 带上用真
 *   clientId 解出的 cxcid 和现算的 md5 signToken 也一样；换 activeId=parentid、
 *   加 courseId+classId、换 UA、换域全都一样。这一场的 preSign 原文只认原生回调
 *   CLIENT_FACE_RECOGNITION_BLINK 给出的 sessionId / SenseDetectionStatus /
 *   recogType，页面里 oldObjectId、replacePhoto 命中 0 次 —— 没有「用现成照片」
 *   的分支。所以这类场次在列表里标「人脸」、按钮只给「回学习通签」，不再让人
 *   过完滑块才看到「换 enc 失败」。
 *   `faceEncOf` / `facePairs` 留在文件里是死代码（提交时 carry.face 永远为空，
 *   facePairs 不推任何参数），留着是为了将来服务端放开时好接。
 *   账号页那张图现在只服务「拍照签到」。
 *
 * 滑块的实现口径（和参考仓库不同的一处，写在这里免得以讹传讹）：
 *   · 滑块：参考仓库用 ONNX 模型识别缺口（assets/captcha.ort）。这里**不搬模型**，
 *     把服务端的拼图直接显示给用户、由用户点一下缺口 —— `textClickArr` 本来就是
 *     点选坐标（不是拖动），人点比模型准，也不用把 20MB 运行时塞进 WebView。
 */
(function () {
  'use strict';

  /* 网页版（没有原生壳）根本没有 cookie 通道，装了也没用。
     native.js 末尾把内部函数挂在 `NativeApi._sign` 上（见那边的注释）。 */
  var N = window.NativeApi && window.NativeApi._sign;
  if (!N) return;

  var MOD = '1.0.0';

  /* ==================================================================
   * 一、常量
   * ================================================================== */

  var K = {
    /* 预检：POST，form 里只有 ext 一项。返回值决定「能不能签 / 早签过了 / 截止了」。
       注意域名 —— 官方客户端打的是 data-xxt.aichaoxing.com，那是 mobilelearn 的
       镜像；这里直接用 mobilelearn，因为请求闸（NativeBridge.allowedRequestUrl）
       只放 *.chaoxing.com，多放一个域名要单独写理由，而镜像本身没有新增能力。 */
    PERSIGN: 'https://mobilelearn.chaoxing.com/newsign/preSign',
    /* 老版签到（isOldSignVersion）才用；新活动走不到这里，留着是为了
       万一碰上老班级的存量活动。 */
    PERSIGN_OLD: 'https://mobilelearn.chaoxing.com/sign/preStuSign',
    /* 这场要什么：ifNeedVCode / openCheckFaceFlag / ifopenAddress /
       locationLatitude / locationLongitude / locationRange / signInId / signOutId */
    SIGN_INFO: 'https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo',
    /* 「签到分析」两步。🔴 不做这两步，提交会回 success2（迟到/已结束）——
       不是报错，是**看起来成功但其实没签**，最容易骗过人。 */
    ANALYSIS: 'https://mobilelearn.chaoxing.com/pptSign/analysis',
    ANALYSIS2: 'https://mobilelearn.chaoxing.com/pptSign/analysis2',
    /* 交签到。参数一律走 body（postSignForm 那套）。 */
    SIGN: 'https://mobilelearn.chaoxing.com/pptSign/stuSignajax',
    SIGN_OLD: 'https://mobilelearn.chaoxing.com/sign/stuSignajax',
    /* 二维码过期判定 */
    SIGN_DETAIL: 'https://mobilelearn.chaoxing.com/newsign/signDetail',
    /* 签到码 / 手势码的预校验，返回 {"result":1} 才是对的码 */
    CHECK_CODE: 'https://mobilelearn.chaoxing.com/widget/sign/pcStuSignController/checkSignCode',
    /* 手势码只在这张微信页的 HTML 里（id="signCode" value="..."） */
    WX_PRESIGN: 'https://mobilewx.chaoxing.com/widget/weixin/sign/stuSignController/preSign',
    /* 活动列表：一次一门课 */
    ACTIVE_LIST: 'https://mobilelearn.chaoxing.com/v2/apis/active/student/activelist',
    /* 「我是谁」：只认 RSA 加密的设备信息，不认账号密码 */
    SSO_INFO: 'https://sso.chaoxing.com/apis/login/userLogin4Uname.do',
    /* 账号管理页里「单独登录」用的两个地址（和 native.js 的 cxLogin 同一对，
       这里不能复用那个函数：它会把结果写进项目的 `cx.cookies`，
       等于拿一个替别人签到的账号顶掉主账号）。 */
    LOGIN_PAGE: 'https://passport2.chaoxing.com/login?fid=&refer=',
    LOGIN_API: 'https://passport2.chaoxing.com/fanyalogin',
    /* 学习通里已经录入的那张本人照（只有 objectId，图在 p.cldisk.com 上） */
    FACE_PHOTO: 'https://mobilelearn.chaoxing.com/v2/apis/sign/collectionfilephotoEnc',
    /* 拿 faceResult 换一次性 enc（换完塞进签到参数才算「用了脸」） */
    FACE_ENC: 'https://mobilelearn.chaoxing.com/pptSign/check-face-result',
    /* 把某张照片登记成「这个账号的脸」。🔴 三条硬条件（2026-12-08 真账号实测）：
       ① 只能在 passport2-api 域（passport2 网页域同路径 403 —— 两边 JSESSIONID/route
          不是一套，混用会被 tengine 直接拒）；② 只能 GET；③ **一个 Referer 都不能带**。
       所以下面调用时 referer 传空串：Java 侧 doReq 只在 referer 非空时才设这个头。 */
    FACE_ENROLL: 'https://passport2-api.chaoxing.com/api/changefaceid',
    /* 滑块：配置（拿 t）→ 取图 → 交答案（拿 validate） */
    CAP_CONF: 'https://captcha.chaoxing.com/captcha/get/conf',
    CAP_IMG: 'https://captcha.chaoxing.com/captcha/get/verification/image',
    CAP_RES: 'https://captcha.chaoxing.com/captcha/check/verification/result',
    /* 传图（拍照签到 / 人脸照片）：先换 token，再 multipart 上传 */
    CLOUD_TOKEN: 'https://pan-yz.chaoxing.com/api/token/uservalid',
    /* 人脸照片的看图地址（只给人看，不下载） */
    FACE_IMG: 'https://p.cldisk.com/star4/%s/origin.jpg',
    /* 课程页（活动列表的 referer）。学习通按 referer 判来源，用接口根域名当
       referer 它照样回 200，但回的是「参数传递不正确」那种空壳 —— 表面上
       一切正常，列表永远是空的。照抄 native.js 的拼法。 */
    COURSE_PAGE: 'https://mooc1.chaoxing.com/visit/stucoursemiddle',
    /* Referer 基线（学习通自己的移动端页面） */
    REF: 'https://mobilelearn.chaoxing.com/'
  };

  /* 滑块的 captchaId 是学习通前端写死的（参考实现同样硬编码）。 */
  var CAPTCHA_ID = 'Qt9FIw9o4pwRjOyqM6yizZBh682qN2TU';
  var CAPTCHA_VER = '1.1.20';
  /* 缺口块：56x160 的 PNG，真正有像素的拼图从 x=2 开始（alpha bbox 2..53 /
     y 69..120）。它整张画布的**左边缘**就是服务端要的那个 x —— 所以我们把这张
     图按原图坐标摆在哪个 x，就提交哪个 x，中间不做任何加减（见 capgo）。 */

  /* 暗门：在「功能」页标题上长按 3 秒。
     原来是一秒内连点五次 —— 那个手势在手机上不牢：手指稍慢就断，且五次
     点击会顺带把标题选中（虽然已经禁了 user-select，但某些键盘/输入法壳
     仍会弹字词选择）。长按既不用比速度，也不会误触：只有一直按住才计时。 */
  var HOLD_MS = 3000;
  /* 手指挪动超过这个距离就当成「在滑页面」，不算长按（单位 CSS px）。 */
  var HOLD_SLOP = 12;

  var LS_WHO = 'cx.sign.who';
  /* 身份（puid/name/fid）七天有效。它不会变（除非换号），过期只是为了让
     「换了账号」这件事有机会自己纠回来。 */
  var WHO_TTL = 7 * 86400;

  /* 活动开始后 20 分钟内还算「可签」（参考实现的 AVAILABLE_INTERVAL）。
     超过这个窗口的签到，服务端本来就会回「下次早点哦」，列出来只会让人白点。 */
  var ACT_AVAIL_MS = 20 * 60 * 1000;

  /* 一次最多列几条活动（列表长度，不是扫描范围）。 */
  var MAX_ACT = 24;

  /* 🔴 2026-12-07：这里原来写的是 `MAX_COURSE = 12`，理由是「一门课一个请求、
     全局限流 0.45 秒，12 门约 5 秒」。后果是**新发布的签到查不到** ——
     用户的签到开在第 20 门课上，前 12 门里当然没有，面板写「现在没有可以签的签到」，
     而「学习」页那份全量扫描能看到。用户只看得到「查不到」，看不到我的取舍。
     现在扫全部课程：多花几秒，换「一定找得到」。 */
  var MAX_COURSE = 60;

  /* 位置随机偏移（参考实现的 randomRange）：正常 ±0.00005，撞过一次
     「不在范围内」之后收紧到 ±0.00001 —— 宁可原地不动也别再飘出去。 */
  var LOC_SPREAD = 0.00005;
  var LOC_SPREAD_TIGHT = 0.00001;

  /* 五种签到的说明。`otherId` 是学习通自己对签到形式的编号。 */
  var SIGNS = {
    '0': { k: 'photo', n: '拍照', tip: '这一场老师发的是「拍照签到」，可以传一张图，也可以空着手点一下（看老师开的是哪种）。' },
    '2': { k: 'qr', n: '二维码', tip: '扫老师屏幕上那个码，或者把它下面的文字粘进来。' },
    '3': { k: 'gesture', n: '手势', tip: '手势码在老师的页面里，点一下「签到」自己去取，不用你画。' },
    '4': { k: 'loc', n: '位置', tip: '要坐标。默认用服务端给的签到点，觉得不对可以自己填。' },
    '5': { k: 'code', n: '签到码', tip: '老师口头念的那几位数字。' }
  };

  /* 账号表的本地键（真正的内容在 CredStore 的加密字段 `cx.sign.accounts` 里，
     这里只记「上次选的是哪个」，丢了不影响）。 */
  var LS_ACCT = 'cx.sign.acct';

  /* 常用位置（「选位置」用的那几个点，2026-12-07）。存 name/lat/lng/addr 四条，
     **不加密**：它就是「三教 305」这种公开地点，不是凭据。
     🔴 为什么不做地图选点：工程没有 Gradle，请求闸只放行 chaoxing 那几个域，
        而参考仓库的选点靠百度地图 SDK（`LocationClient` + `MapView` + 逆地理
        编码，见 components/FavoriteLocationSettingComponent.kt）—— 搬不进来。
        这里换成人自己存几个点，点一下就填好：教室就这么几间，存一次用一学期。 */
  var LS_SPOT = 'cx.sign.spots';
  var MAX_SPOT = 20;   // 地址库容量（面板上只摆前 8 个，多的收进地址库）
  var MAX_FACE = 5;    // 每个账号最多存几张人脸备选

  /* ==================================================================
   * 二、状态
   * ================================================================== */

  var S = {
    open: false,
    busy: false,

    /* 账号（多账号）。`accounts` 是完整表，`acctId` 是当前选中的那个。
       表存在 CredStore 的加密字段里，每个账号自带它那份 cookie ——
       签到请求走的是**签到专用罐子**（CxJar），碰不到「学习」页那份。 */
    accounts: [],
    acctId: '',
    loaded: false,          // 账号表读过了没有

    who: null,              // 当前账号的身份 {puid, name, fid, uname, clientId, at}
    deviceCode: '',         // 当前账号的设备码
    courses: [],            // 查到的课程列表（只查课，不查签到）
    coursesAt: 0,           // 课程列表是什么时候拉的（秒）
    cur: null,             // 当前选中的那门课（null = 还在课程列表）
    acts: [],              // 当前这门课的签到活动
    actsAt: 0,             // 这门课活动是什么时候拉的
    actMsg: '',            // 这门课自己的进度/提示
    scanAt: 0,
    scanMsg: '',
    scanFail: '',
    opened: {},             // aid → true：哪一条是展开的
    inputs: {},             // 'aid:field' → 用户填的值
    notes: [],              // [{at, title, msg, kind}] 最近的结果，最多 8 条
    deviceHit: '',          // 撞过「同一设备」的那个 aid（给「换设备码」按钮用）
    faceThumbBusy: {},      // aid → Promise：正在取那张人脸预览
    /* 已经登记过的（账号, 照片），一次会话只登记一回。 */
    faceReg: {},
    faceThumbTried: {},     // aid → 1：已经自动试过一次（失败就不再自己重试）

    /* 签完之后老师有没有顺手发一条签退（参考实现的 SignOutRedirectTips）。
       有就画一张卡：{aid, id, course, courseId, classId, fid, title, at}。
       `id` 是 signOutId —— 签退不是另发一个请求，而是**把它当 activeId
       再走一遍完整的签到流程**（getRedirectDestination 就是这么干的）。 */
    signOut: null,

    /* 账号管理页（独立整页，不是签到面板里的一块） */
    page: 'sign',
    /* 地址库那一页的编辑态：spotEdit = 正在改哪一条（'' = 在新增），
       spotDraft = 页面上那三个输入框里现在的值。 */
    spotEdit: '',
    spotDraft: { label: '', addr: '', lat: '', lng: '' },           // 'sign' | 'acct'
    acctEdit: '',           // 账号页里正在展开的账号 id
    draft: { phone: '', pwd: '' },   // 登录表单
    loginBusy: false,
    loginMsg: '',
    pgMsg: '',

    /* 签到过程中的「等用户」状态 */
    wait: null,             // {aid, kind:'captcha'|'photo'} 表示正在等用户操作
    cap: null,              // 滑块：{aid, key, token, iv, t, img, x}
    faceMsg: ''             // 人脸失败的说明（显示在活动卡片里）
  };

  /* ==================================================================
   * 三、小工具（纯函数，好读好改）
   * ================================================================== */

  function trim(v) {
    return String(v == null ? '' : v).replace(/^\s+|\s+$/g, '');
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* 学习通返回的课程名、活动名是**已经 HTML 转义过的**（真账号里有一门叫
     「嵌入式系统计2024-456&amp;计专升本2025」，原文就是 &amp;）。直接 esc()
     会二次转义成 &amp;amp;，界面上就显示成「&amp;」。所以先解一层再转义。 */
  function unent(s) {
    return String(s == null ? '' : s).replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, function (m, b) {
      var l = String(b).toLowerCase();
      if (l === 'amp') return '&';
      if (l === 'lt') return '<';
      if (l === 'gt') return '>';
      if (l === 'quot') return '"';
      if (l === 'apos') return "'";
      if (l === 'nbsp') return ' ';
      if (l.charAt(0) === '#') {
        var n = l.charAt(1) === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
        return isNaN(n) ? m : String.fromCharCode(n);
      }
      return m;
    });
  }

  /** 解一层实体再转义 —— 名字类文本都走这个。 */
  function escT(s) { return esc(unent(s)); }

  function nowSec() { return Math.floor(Date.now() / 1000); }

  /** 造一个「能显示给人看」的错。kind 只用来决定文案口气，不改逻辑。 */
  function mk(msg, kind) {
    var e = new Error(msg);
    e.kind = kind || 'other';
    return e;
  }

  function msgOf(e) {
    if (!e) return '不知道出了什么问题';
    return String(e.message || e);
  }

  function patch2(n) { return n < 10 ? '0' + n : '' + n; }

  /** 秒 → 「还剩 3 分」/「刚刚」/「已过期」。 */
  /* 卡片右上角那句状态。
     以前直接用 `act.state`（学习通给的 nameTwo），它经常是空串 —— 于是
     `state || '进行中'` 会把**已经结束**的那几条也写成「进行中 · 已结束」，
     自相矛盾。真账号里 361 条历史签到全是这样，满屏「进行中」。 */
  function stateText(act) {
    if (act.live === false) return '已结束';
    if (act.live === true && act.startAt && act.startAt > nowSec()) return '还没开始';
    return trim(act.state) || '进行中';
  }

  function leftText(act, now) {
    if (!act.endAt) return '';
    /* 🔴 一律用秒：act.endAt 来自学习通的 startTime/endTime，是 10 位秒。
       混一次 Date.now()（13 位毫秒）就会算出「还剩 -20453 分」。 */
    var d = Math.floor(act.endAt - (now || nowSec()));
    if (d <= 0) return '已结束';
    if (d < 60) return '还剩 ' + d + ' 秒';
    return '还剩 ' + Math.floor(d / 60) + ' 分';
  }

  /** 一到六位小数的数字（参考实现用 "%.6f" 再转 double，效果一样）。 */
  function num6(v) {
    var n = Number(v);
    if (!isFinite(n)) return '0';
    var s = n.toFixed(6);
    s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }

  function rand(span) { return (Math.random() * 2 - 1) * span; }

  /** 两点之间多少米（球面距离，够判断「在不在签到范围里」）。
   *  用 haversine 而不是「度数差乘 111320」：后者在东经 125 度上东西向会差 1.7%，
   *  范围只有几十米的时候，1.7% 正好是「差一点点」和「差很多」的分界。 */
  function distM(lat1, lng1, lat2, lng2) {
    var R = 6371000;
    var rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad;
    var dLng = (lng2 - lng1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /**
   * WGS84 → GCJ-02（火星坐标）。
   *
   * 手机 GPS 给的是 WGS84，而学习通那边（和地图瓦片）用的是 GCJ-02，
   * 两者在东北这一带差 300~600 米 —— 位置签到半径常常只有 1000 米，
   * 不转就直接判超范围。参考项目用的是百度 SDK（bd09ll），它内部也做了
   * 同一件事；这里只有高德的瓦片，所以转到 GCJ-02。
   *
   * 只在校验范围内做，境外原样返回（算法本身在境外不成立）。
   */
  function wgs2gcj(lat, lng) {
    var a = 6378245.0, ee = 0.00669342162296594323;
    if (lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271) {
      return { lat: lat, lng: lng };
    }
    function tLat(x, y) {
      var r = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
      r += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
      r += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
      r += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
      return r;
    }
    function tLng(x, y) {
      var r = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
      r += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
      r += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0;
      r += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0;
      return r;
    }
    var dLat = tLat(lng - 105.0, lat - 35.0);
    var dLng = tLng(lng - 105.0, lat - 35.0);
    var radLat = lat / 180.0 * Math.PI;
    var magic = Math.sin(radLat);
    magic = 1 - ee * magic * magic;
    var sq = Math.sqrt(magic);
    dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sq) * Math.PI);
    dLng = (dLng * 180.0) / (a / sq * Math.cos(radLat) * Math.PI);
    return { lat: lat + dLat, lng: lng + dLng };
  }

  /**
   * 经纬度的「看起来填反了」检查。
   *
   * 🔴 真实踩过（2026-12-07）：原项目界面上写的是「125.15680, 46.60457」，
   *    用户照着这个顺序填进「纬度 / 经度」，于是纬度被填成 125 —— 超出 ±90，
   *    服务端算出「距指定签到地点 6551477 米」。数字都没错，顺序错了，
   *    而报错信息只在说距离，看不出是填反。
   * 所以：|lat| > 90 且 |lng| <= 90 时自动换过来，并在界面上说一句。
   */
  function normLatLng(lat, lng) {
    /* 先挡空值：`Number('')` 是 0，而「纬度 0、经度 0」是几内亚湾 ——
       那不是「没填」，会被当成一个合法坐标发出去。 */
    if (lat === null || lat === undefined || trim(lat) === '') return null;
    if (lng === null || lng === undefined || trim(lng) === '') return null;
    var la = Number(lat), ln = Number(lng);
    if (!isFinite(la) || !isFinite(ln)) return null;
    var swapped = false;
    if (Math.abs(la) > 90 && Math.abs(ln) <= 90) {
      var t = la; la = ln; ln = t;
      swapped = true;
    }
    if (Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
    return { lat: la, lng: ln, swapped: swapped };
  }

  /* 常用位置：名单存在 localStorage，读写都容错（存不下不影响签到）。 */
  function spotsLoad() {
    try {
      var a = JSON.parse(String(localStorage.getItem(LS_SPOT) || '[]'));
      if (!a || !a.length) return [];
      var out = [];
      for (var i = 0; i < a.length; i++) {
        var s = a[i] || {};
        var lat = trim(s.lat), lng = trim(s.lng);
        if (!lat || !lng) continue;
        /* id 是「这一条」的稳定标识：改了名字也还是同一条。老数据没有 id，
           用序号+坐标派生一个（同一份老数据每次派生结果一样，够用）。 */
        /* 两个名字：
           label —— 只给自己看，药丸/列表上显示，图短好认；
           addr  —— 提交给服务端、老师和签到记录里显示的地点名。
           老数据只有一个 name，就同时当作两个名字。 */
        var lb = trim(s.label) || trim(s.name) || '位置';
        out.push({
          id: trim(s.id) || ('sp' + i + '_' + lat + '_' + lng),
          label: lb,
          addr: trim(s.addr) || lb,
          lat: lat, lng: lng
        });
      }
      return out.slice(0, MAX_SPOT);
    } catch (e) { return []; }
  }

  function spotsSave(list) {
    try { localStorage.setItem(LS_SPOT, JSON.stringify((list || []).slice(0, MAX_SPOT))); }
    catch (e) { /* 存不下就算了，这一次仍然用得上 */ }
  }

  function mkSpotId() {
    return 'sp' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function spotById(id) {
    var list = spotsLoad(), k = trim(id);
    for (var i = 0; i < list.length; i++) if (list[i].id === k) return list[i];
    return null;
  }

  /**
   * 存一条地点：有 id 就改那一条；没有 id 时按**名字**覆盖（改了个坐标又存一次，
   * 不该出现两个「三教 305」）。超过 MAX_SPOT 时丢最老的。
   */
  function spotUpsert(rec) {
    var list = spotsLoad();
    var label = trim(rec.label) || trim(rec.addr) || '位置';
    var addr = trim(rec.addr) || label;
    var lat = trim(rec.lat), lng = trim(rec.lng);
    var id = trim(rec.id);
    var hit = -1;
    if (id) {
      for (var i = 0; i < list.length; i++) if (list[i].id === id) { hit = i; break; }
    }
    /* 没有 id 时按 label 覆盖：改个坐标又存一次，不该冒出两个「三教 305」。 */
    if (hit < 0) {
      for (var k = 0; k < list.length; k++) if (list[k].label === label) { hit = k; break; }
    }
    var out = { id: (hit >= 0 ? list[hit].id : mkSpotId()), label: label,
                addr: addr, lat: lat, lng: lng };
    if (hit >= 0) list[hit] = out; else list.push(out);
    if (list.length > MAX_SPOT) list = list.slice(list.length - MAX_SPOT);
    spotsSave(list);
    return out;
  }
  
  function spotRemove(id) {
    var list = spotsLoad(), keep = [], gone = '', k = trim(id);
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === k) { gone = list[i].label; continue; }
      keep.push(list[i]);
    }
    spotsSave(keep);
    return gone;
  }

  /** pairs → application/x-www-form-urlencoded。
   *  值为 null / undefined 的那一项**整条不出现** —— enc2、validate 就是靠这个
   *  做到「有才带、没有就不带」（参考实现里 addEnc2Parameter 也是这个语义）。 */
  function formOf(pairs) {
    var out = [];
    for (var i = 0; i < pairs.length; i++) {
      var p = pairs[i];
      if (!p || p.length < 2) continue;
      if (p[1] === null || p[1] === undefined) continue;
      out.push(encodeURIComponent(p[0]) + '=' + encodeURIComponent(String(p[1])));
    }
    return out.join('&');
  }

  function urlOf(base, pairs) {
    var q = formOf(pairs);
    if (!q) return base;
    return base + (base.indexOf('?') >= 0 ? '&' : '?') + q;
  }

  /** 位置参数的值。学习通要的是一段**字符串化的 JSON**，不是一个字段一个字段。 */
  function locJson(lat, lng, address, mock) {
    var o = {
      result: 1,
      latitude: Number(num6(lat)),
      longitude: Number(num6(lng)),
      address: trim(address)
    };
    /* 这个 mockData 是参考实现硬编码的「没有任何虚拟定位风险」的意思：
       strategy 0 = 不用任何策略，probability -1 = 没有概率判定。
       🔴 别改成「更像真的」的值：服务端拿它判「你是不是在用假位置」，
          空着或乱填反而更像作弊。 */
    if (mock) o.mockData = '{"strategy":0,"probability":-1}';
    return JSON.stringify(o);
  }

  function json(r) {
    try { return JSON.parse(String((r && r.body) || '')); } catch (e) { return null; }
  }

  /** 「刚刚 / N 分钟前」—— 列表是什么时候拉的，只给人一个「新不新」的感觉。 */
  function agoText(at) {
    var d = nowSec() - (at || 0);
    if (!at || d < 5) return '刚刚';
    if (d < 60) return d + ' 秒前';
    if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
    return Math.floor(d / 3600) + ' 小时前';
  }

  function mdText(r) {
    return String((r && r.body) || '').slice(0, 120).replace(/\s+/g, ' ');
  }

  /* ==================================================================
   * 四、协议层（照抄 Kotlin，逐条对标）
   * ================================================================== */

  function http(method, url, body, referer, headers) {
    /* 🔴 走 signHttp（cookie 用签到专用罐子），不是 http。
       两条通道唯一的区别就是「摸哪个罐子」：这条不碰「学习」页那份。
       老 APK 没有 signReq2 时 signHttp 会自己退回共享罐子。 */
    var send = (N && N.signHttp) || N.http;
    return send(method, url, body || '', referer || '', headers || {})
      .then(function (r) { return r || { status: 0, body: '', url: url }; });
  }

  /** 「是不是已经签过了」—— 从预检页的 HTML 里认。
   *
   *  两套模板：新版是 JSON 里 `"primaryAttend":{"...":"...","status":N}`，
   *  老版是脚本里的 `signstatus = N`。
   *  🔴 1/2/3/9 都算签过（参考实现 SIGNED_STATUSES）：只有 0 是没签。
   *     少认一个状态就会让人白签一次，而服务端回「您已签到过了」并不算错，
   *     结果是界面上「签失败」但实际签上了 —— 比不签更糟。 */
  function signedInPage(body) {
    var m = /"primaryAttend"\s*:\s*\{[^{}]*?"status"\s*:\s*(\d+)/.exec(body)
         || /signstatus\s*=\s*(\d+)/.exec(body);
    if (!m) return false;
    var st = Number(m[1]);
    return st === 1 || st === 2 || st === 3 || st === 9;
  }

  /** ext 是新增签到链路唯一的新参数。学习通给的是对象；万一哪天给成字符串，
   *  原样当 JSON 用（不要 JSON.parse 再 stringify：那会改键顺序）。
   *  返回值交给 encodeURIComponent —— 参考实现用的是 addEncoded（假定已编码），
   *  但 ext 里带 `&` 或 `=` 时那样会直接把表单切坏，编码一次更稳。 */
  function extBody(ext) {
    if (ext == null) return '';
    if (typeof ext === 'string') return ext;
    try { return JSON.stringify(ext); } catch (e) { return ''; }
  }

  /** 预检。返回 {code: 'ready'|'expired'|'signed'|'noaccess'|403}。
   *
   *  这是整个签到里最贵的一步（一次 POST + 两次 analysis），也是唯一能看到
   *  「你到底能不能签这一场」的地方。 */
  function preSign(act, who) {
    var pairs = [
      ['courseId', act.courseId],
      ['classId', act.classId],
      ['activePrimaryId', act.id],
      ['general', '1'],
      ['sys', '1'],
      ['ls', '1'],
      ['appType', '15'],
      ['uid', who.puid],
      ['isTeacherViewOpen', '0']
    ];
    return http('POST', urlOf(K.PERSIGN, pairs),
      'ext=' + encodeURIComponent(extBody(act.ext)), K.REF,
      { 'X-Requested-With': 'XMLHttpRequest' })
      .then(function (r) {
        if (r.status === 403) return { code: 403 };
        /* 302 和「校验失败，未查询到活动数据」是同一件事：这场不在你的班里
           （换班了、退课了、或者是别的学校的活动）。 */
        if (r.status === 302 || String(r.body).indexOf('校验失败，未查询到活动数据') >= 0) {
          return { code: 'noaccess' };
        }
        /* 🔴 顺序不能反：新版必须先走完 analysis，再看页面判断。
           先判断后 analysis 也不影响结论，但 analysis 里那次 analysis2
           是「我看到了签到分析页」的凭证，漏了它后面的提交会回 success2。 */
        return postAnalysis(act.id).then(function () {
          if (String(r.body).indexOf('下次早点哦') >= 0) return { code: 'expired' };
          if (signedInPage(String(r.body))) return { code: 'signed' };
          return { code: 'ready' };
        });
      });
  }

  /** 签到分析两步：GET analysis?aid= 里藏着 code='+xxxx'，拿去 GET analysis2。
   *  第二步读不读 body 都行（参考实现直接 close）。失败不算致命：
   *  拿不到 code 顶多让提交回 success2，那时候错误信息也够看懂。 */
  function postAnalysis(aid) {
    return http('GET', urlOf(K.ANALYSIS, [
      ['vs', '1'], ['DB_STRATEGY', 'RANDOM'], ['aid', aid]
    ]), '', K.REF).then(function (r) {
      var m = /code='\+'([a-f0-9]+)'/.exec(String(r.body || ''));
      if (!m) return false;
      return http('GET', urlOf(K.ANALYSIS2, [
        ['DB_STRATEGY', 'RANDOM'], ['code', m[1]]
      ]), '', K.REF).then(function () { return true; });
    });
  }

  /** 这场签到要什么。返回 data 对象（字段见 K.SIGN_INFO 的注释）。 */
  function signInfo(aid) {
    return http('GET', urlOf(K.SIGN_INFO, [['activeId', aid]]), '', K.REF)
      .then(function (r) {
        var j = json(r);
        if (!j || !j.data) throw mk('签到信息没读出来（' + mdText(r) + '）', 'parse');
        return j.data;
      });
  }

  /** 签到码 / 手势码的预校验：{"result":1} 才是对的码。 */
  function checkCode(aid, code) {
    return http('GET', urlOf(K.CHECK_CODE, [['activeId', aid], ['signCode', code]]), '', K.REF)
      .then(function (r) {
        var j = json(r);
        return !!(j && Number(j.result) === 1);
      });
  }

  /** 手势码：老师在页面上画的那个手势，学习通自己把它编码成了 signCode。
   *  我们从微信版签到页的 HTML 里把那段 value 抠出来 —— 不需要用户画。 */
  function gestureCode(act, who) {
    return http('GET', urlOf(K.WX_PRESIGN, [['activeId', act.id], ['puid', who.puid]]), '', K.REF)
      .then(function (r) {
        var m = /id="signCode"\s+value="([^"]+)"/.exec(String(r.body || ''));
        if (!m || !trim(m[1])) {
          throw mk('从手势页取不到手势图案 —— 老师可能还没画完，等两秒再点一次', 'parse');
        }
        return trim(m[1]);
      });
  }

  /** 二维码里的东西：要么 `SIGNIN:...`（学习通 App 扫出来的那种），
   *  要么是一个带 enc 的 URL。两种都认，认不出来就抛。 */
  function parseQr(text) {
    var raw = trim(text);
    if (!raw) throw mk('还没扫到码', 'parse');
    if (raw.indexOf('SIGNIN:') === 0) {
      var body = raw.slice(7);
      var dash = body.indexOf('-');
      if (dash > 0) body = body.slice(0, dash);
      var map = {};
      var segs = body.split('&');
      for (var i = 0; i < segs.length; i++) {
        var s = segs[i];
        if (!s) continue;
        var eq = s.indexOf('=');
        var k = trim(eq < 0 ? s : s.slice(0, eq)).toLowerCase();
        var v = trim(eq < 0 ? '' : s.slice(eq + 1));
        if (k && v) map[k] = v;
      }
      var enc = map.enc || '';
      var code = map.code || map.c || '';
      if (!enc && !code) throw mk('这个码里没有 enc/code，不是签到码', 'parse');
      return { enc: enc, code: code, aid: map.aid || map.id || '' };
    }
    var m = /[?&]enc=([^&#]+)/.exec(raw);
    if (!m) throw mk('这段内容里没有 enc，不是签到的二维码', 'parse');
    var aidM = /[?&](?:id|aid)=(\d+)/.exec(raw);
    var cM = /[?&]c=([^&#]+)/.exec(raw);
    return {
      enc: decodeURIComponent(m[1]),
      code: cM ? decodeURIComponent(cM[1]) : '',
      aid: aidM ? aidM[1] : ''
    };
  }

  /** 二维码过期没有。返回 null = 判断不了（没有 code，服务端也没说）。 */
  function qrExpired(qr, act) {
    if (!qr.code) return Promise.resolve(null);
    var aid = qr.aid || act.id;
    return http('GET', urlOf(K.SIGN_DETAIL, [
      ['activePrimaryId', aid], ['type', '1'], ['msg', qr.code]
    ]), '', K.REF).then(function (r) {
      var j = json(r);
      if (!j) return null;
      if (Number(j.isOver) === 1) return true;
      if (j.signCode && String(j.signCode) !== String(qr.code)) return true;
      return false;
    }).catch(function () { return null; });
  }

  /** 提交签到。pairs 的顺序由调用方按参考实现的顺序拼好。
   *
   *  🔴 参数一律进 body，URL 上一律不带 query（这是 postSignForm 的做法）。
   *     把参数留在 URL 上也能通，但那样「带没带 validate」就同时有两个真相，
   *     撞验证码时最难查的就是这个。 */
  function submit(pairs, refererUrl) {
    var body = formOf(pairs);
    return http('POST', K.SIGN, body, refererUrl || K.REF, {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest'
    });
  }

  /** 提交的返回值 → 人话。逐条对照参考实现的 checkSignResult。
   *
   *  🔴 返回体**就是一个词**，不是 JSON：success / success2 / validate /
   *     errorLocation_37.2 …… 拿 JSON.parse 判会全部落到「未知错误」。 */
  function judge(text) {
    var t = trim(text);
    if (t.indexOf('[face]') === 0) {
      /* 与参考 checkSignResult 一致：直接保留 [face] 后的服务端原因。
         [face] 只是人脸错误前缀，不等于「老师开了活体」。 */
      return { ok: false, kind: 'face', phase: 'sign-submit', raw: t,
               msg: t.slice(6) || '服务端返回人脸校验失败（未附原因）' };
    }
    if (t === 'success2') return { ok: false, kind: 'late', msg: '迟到了，或者这场已经结束（服务端只认「开始后 20 分钟内」）。' };
    if (t === 'fail-need-qrcode') return { ok: false, kind: 'qr', msg: '服务端要二维码里的 enc —— 重新扫一次老师那个码。' };
    if (t === '签到失败，请重新扫描。') return { ok: false, kind: 'qr', msg: '二维码过期了，让老师刷新一下再扫。' };
    if (t.indexOf('checkFace_') === 0) {
      return { ok: false, kind: 'faceenc', enc2: t.slice(10),
               msg: '服务端要人脸截图才认（它给了新的 enc）—— 现场那一步做不了，用学习通 App 签。' };
    }
    if (t.indexOf('errorLocation') === 0) {
      var d = t.split('_')[1];
      return { ok: false, kind: 'loc', dist: d,
               msg: '位置不在范围内' + (d ? '，差 ' + d + ' 米' : '') + '。' };
    }
    if (t === '您已签到过了') return { ok: true, kind: 'signed', msg: '已经签过了（不用再点）。' };
    if (t.indexOf('同一设备不允许重复签到') >= 0) {
      return { ok: false, kind: 'device',
               msg: '这台手机的设备码已经在本场签过了 —— 换设备码再试一次（下面那颗按钮）。' };
    }
    if (t === 'validate' || t.indexOf('validate_') === 0) {
      return { ok: false, kind: 'captcha', enc2: t.indexOf('validate_') === 0 ? t.slice(9) : null,
               msg: '服务端要滑块验证码。' };
    }
    if (t.indexOf('faceFail_') === 0) {
      /* 后面那个数字是服务端给的人脸失败码。参考实现拿它做一次
         `faceFailCode=<码> + faceFailConfirmed=1` 的重发
         （ChaoxingSigner.kt:457-460、469-494）。以前这里只把原文塞进 msg，
         重发时少了 faceFailCode —— 服务端照样按「没确认」处理。 */
      var fc = t.slice(9);
      return { ok: false, kind: 'facefail', failCode: /^\d+$/.test(fc) ? fc : '',
               msg: '人脸没过：' + fc };
    }
    /* 参考实现里这条是「未签到页」的标志（`notSignedPageMarkers`），
       但它也会作为提交结果回来 —— 说明老师把这场设成了必须拍照。 */
    if (t.indexOf('请先拍照') >= 0) {
      return { ok: false, kind: 'photo',
               msg: '这一场老师要求现场拍照 —— 点「从相册选」挑一张再签（直接点是过不去的）。' };
    }
    if (t !== 'success') {
      return { ok: false, kind: 'other', msg: t ? ('服务端说：' + t) : '服务端回了个空响应（多半是没登上）' };
    }
    return { ok: true, kind: 'ok', msg: '签上了。' };
  }

  /* ==================================================================
   * 五、活动列表
   * ================================================================== */

  /** 一门课的活动 JSON → 可签的签到条目。
   *
   *  🔴 不复用 native.js 的 cxParseActive：那个函数的输出被 chaoxing.py 的
   *     parse_active 逐条对拍过（_lab 的 check_cx_js.py），往它返回的对象上
   *     加字段会让对拍脚本红掉。这里自己解析，字段只取签到要用的那几个。
   *
   *  筛法照参考实现 ChaoxingActivityHelper 的**列表**口径：
   *     type ∈ {2, 74}（签到），时间窗两侧放宽（见下面那段注释）。
   *     参考的列表本身只筛 type，status / 时间都交给服务端判 —— 这里保留
   *     时间窗（面板是「现在能签什么」），但不再拿 status 当硬门槛。 */
  function parseActives(j, course, now) {
    var out = [];
    var rows = (j && j.data && j.data.activeList) || [];
    var courseExt = j && j.data && j.data.ext != null ? j.data.ext : null;
    /* ================================================================
     * 🔴 时间单位（2026-12-07 修，这是一条真的「查不到签到」）
     * ================================================================
     * activelist 里 `startTime` / `endTime` 是**毫秒**（13 位，形如 1733560000000）。
     * 证据两处：
     *   · 参考实现 ChaoxingActivityHelper：
     *       `AVAILABLE_INTERVAL = 20.minutes.inWholeMilliseconds`
     *       `activity.getLong("startTime") + AVAILABLE_INTERVAL > System.currentTimeMillis()`
     *   · 本项目 `web/native.js` 的 `cxMsToSec(v)`：`Math.floor(v/1000)`，就是干这个的。
     *
     * 这里以前把 `start`（毫秒）和 `nowSec()`（秒）直接比，`start + 20 分钟`
     * 永远远大于「现在」，条件永不成立 ⇒ **过滤等于没写**，把几百年前结束的
     * 活动也算了「可签」。现在按毫秒比；对外仍统一换算成**秒**（`leftText`、
     * `paint` 和面板上「还剩几分」都按秒算）。 */
    var nowMs = (now || nowSec()) * 1000;
    for (var i = 0; i < rows.length; i++) {
      var a = rows[i];
      if (!a || typeof a !== 'object') continue;
      var type = Number(a.type);
      if (!(type === 2 || type === 74)) continue;
      /* ================================================================
       * 时间窗（放宽过一次，起因是「老师刚发的签到查不到」）
       * ================================================================
       * 参考实现的课程活动**列表**（ChaoxingActivityHelper.getActivitiesEntity）
       * 只筛 type，不筛 status、不筛时间 —— 它把「还能不能签」交给服务端回答
       * （点下去才知道是「下次早点哦」还是「success2」）。
       *
       * 这里不完全照抄：这个面板是「现在能签什么」，把三个月前的活动也列出来
       * 就是垃圾，而且 `status` 在参考的 UI 里也是按状态图标显示的（结束的
       * 那几条他自己也不会去点）。所以保留 status，只把**时间窗放宽**：
       *   · 开始 20 分钟内（参考 checkCourseHaveAvailableActivity 的口径）；
       *   · **或者**还没到结束时间 —— 老师发一场 30 分钟的签到，第 25 分钟
       *     才是最常见的情况，按 20 分钟砍掉它等于「眼睁睁看着签不了」。 */
      /* 这里**不再按 status / 时间筛**。
         ============================================================
         参考实现的课程详情页（screen/CourseDetailScreen.kt:317-352）把
         `signActivities` 原样列完，只靠卡片状态区分「已结束」；判定
         「现在能不能签」是 `checkCourseHaveAvailableActivity` 的事。
         我们以前用的正是后者（status==1 且 20 分钟内），结果：一门课 361 条
         历史签到只留下 1 条 —— 打开课程什么都看不到，还会以为「查不到签到」。
         现在照参考把整门课都列出来，只把「还能不能点」交给下面的 `live`。 */
      var startAt = Number(a.startTime) || 0;
      var endAt = Number(a.endTime) || 0;
      /* 「现在还能不能点」，三档：
         · status == 1（进行中）← 最可信，服务端自己说的。**没有结束时间的
           那种（老师手动结束）也算能签** —— 真账号里「普通不拍照」就是
           status=1、endTime 为空，一直挂着等老师点结束。
         · status == 2（已结束）/ 3 → 不能签。
         · status 缺失或别的值 → 退回时间窗判断（宁可给个按钮，让人自己试）。 */
      var st = trim(a.status);
      var live;
      if (st === '1') live = !endAt || endAt > nowMs;
      else if (st === '2' || st === '3') live = false;
      else live = !!((startAt && startAt + ACT_AVAIL_MS > nowMs) || (endAt && endAt > nowMs));
      var aid = trim(a.id);
      if (!aid) continue;
      var s = SIGNS[trim(a.otherId)] || { k: 'other', n: '活动', tip: '这个形式暂不支持。' };
      out.push({
        id: aid,
        title: trim(a.nameOne) || '签到',
        course: trim(course.title) || trim(course.alias) || '',
        courseId: course.courseId,
        classId: course.classId,
        fid: course.schoolId,
        otherId: trim(a.otherId),
        kind: s.k,
        kindName: s.n,
        tip: s.tip,
        state: trim(a.nameTwo),
        startAt: Math.floor(startAt / 1000),        // 秒
        endAt: endAt ? Math.floor(endAt / 1000) : 0,  // 秒
        live: !!live,                                // 现在还能不能签（照参考：能点就交给它）
        /* 🔴 ext 是新增链路唯一的新参数，丢了它 preSign 会回「校验失败」。
           来源照抄参考实现：`jsonResult.getJSONObject("ext")` —— 也就是
           **这门课那一份** `data.ext`，不是活动自己的。接口只在课级给，
           活动级基本是空；以前只读 a.ext，等于每次都把空串发出去。
           活动级有就当补充（个别学校会带）。 */
        ext: (courseExt != null ? courseExt : a.ext),
        /* 这场要不要人脸。本项目不做人脸识别（原因见 stage ⓪ 那段），
           列表上就得说清楚，别让人点进去、过完滑块才发现。 */
        needFace: Number(a.openCheckFaceFlag) === 1
      });
    }
    return out;
  }

  /** 一门课的活动列表。referer 用课程自己的地址（学习通按 referer 判来源）。 */
  function activeList(course, who) {
    var url = urlOf(K.ACTIVE_LIST, [
      ['fid', course.schoolId || who.fid || '0'],
      ['courseId', course.courseId],
      ['classId', course.classId],
      ['showNotStartedActive', '0'],
      ['_', String(Date.now())]
    ]);
    var referer = K.COURSE_PAGE + '?courseid=' + course.courseId
                + '&clazzid=' + course.classId
                + '&cpi=' + (course.cpi == null ? '' : course.cpi);
    return http('GET', url, '', referer, { 'X-Requested-With': 'XMLHttpRequest' })
      .then(function (r) {
        var t = String(r.body || '');
        if (!t) return [];
        var j = json(r);
        if (!j) {
          /* 不是 JSON 只有两种可能：被踢回登录页（auth），或者接口改版（parse）。
             认不出登录页就说「改版了」是假话 —— 用户会去等更新，而该做的是重连。 */
          if (/用户登录|passport2|请先登录/i.test(t)) {
            /* 服务端把我们当没登录。两种完全不同的原因，说法要分开：
               罐子 0 条 = 这边压根没把 cookie 灌进去（拷贝判据的锅）；
               罐子有 cookie 还被踢 = cookie 本身过期了。 */
            var n = jarCount(dumpCookies());
            if (!n) {
              throw mk('签到罐子里一条 cookie 都没有 —— 在「账号」里登录一次'
                       + '（或点账号右侧的「账号」重新选一次）再签', 'auth');
            }
            throw mk('这个账号的登录态过期了 —— 去「账号」里重新登录一次'
                     + '（罐子里 ' + n + ' 条 cookie，服务端说：' + mdText(r) + '）', 'auth');
          }
          throw mk('活动列表不是 JSON（' + mdText(r) + '）', 'parse');
        }
        if (!(j.result === 1 || j.result === '1' || j.result === true)) {
          /* 单门课读不到不该让整个面板红掉：返回空，让别的课照常列出来。
             但也不能一声不响 —— 服务端在这种时候会回 errorMsg（常见的是
             「参数传递不正确」），把它记下来，扫完在面板底部提一句。
             否则用户看到的就是「什么也没查到」，而真相是「一门都没问对」。 */
          var m0 = trim(j.errorMsg) || trim(j.msg) || ('result=' + String(j.result));
          if (!S.scanFail) S.scanFail = m0;
          return [];
        }
        return parseActives(j, course, nowSec());
      })
      .catch(function (e) {
        if (e && e.kind === 'auth') throw e;      // 登录态没了：整块停
        if (!S.scanFail) S.scanFail = msgOf(e);
        return [];                                 // 这门课读不到就算了
      });
  }

  /* ==================================================================
   * 六、身份 / 设备码
   * ================================================================== */

  function devInfo() {
    try { return String(window.Android.cxSignDeviceInfo() || ''); } catch (e) { return ''; }
  }

  function loadWho() {
    try {
      var s = localStorage.getItem(LS_WHO);
      if (!s) return null;
      var o = JSON.parse(s);
      if (!o || !o.puid) return null;
      if (nowSec() - Number(o.at || 0) > WHO_TTL) return null;
      return o;
    } catch (e) { return null; }
  }

  function saveWho(w) {
    try { localStorage.setItem(LS_WHO, JSON.stringify(w)); } catch (e) { /* 存不下就算了 */ }
  }

  /** 取「我是谁」：puid + name + fid。
   *
   *  签到请求必须带 `uid=puid`、`name`、`fid`，而东油通整个项目里**没有**
   *  这三样（课程列表只给 courseId/classId/schoolId）。唯一的来源就是这条
   *  接口，它不认账号密码、只认 RSA 加密的设备信息 —— 那段在 CxSign.java。 */
  function fetchWho() {
    var data = devInfo();
    if (!data) throw mk('这台机器生成不了设备信息（签到用不了）', 'dev');
    return http('POST', K.SSO_INFO, 'data=' + encodeURIComponent(data), K.REF, {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest'
    }).then(function (r) {
      var j = json(r);
      var m = j && j.msg;
      if (!m || !m.puid) {
        throw mk('学习通没认出这个账号（' + (mdText(r) || '空响应') + '）—— 先在「学习」页连一次', 'auth');
      }
      var w = {
        puid: String(m.puid),
        name: trim(m.name) || '我',
        fid: trim(m.fid),
        uname: trim(m.uname),
        /* clientId 是解出 cxcid/sc 的来源，人脸签到的 signToken 要用（见 CxSign.faceResult）。
           字段在哪个位置各家不同，两处都看一眼。 */
        clientId: trim(m.clientId) ||
                  trim(m.accountInfo && m.accountInfo.imAccount && m.accountInfo.imAccount.clientId),
        at: nowSec()
      };
      /* 🔴 这里以前无条件 saveWho(w)：那个缓存是**全局**的，给马京奥取一次身份，
         主账号下次建记录时就可能叫马京奥。身份属于账号记录，存回去由调用方做；
         全局那份只留给「主账号」用（见下面的 saveWho 调用点）。 */
      return w;
    });
  }

  function deviceCode() {
    if (S.deviceCode) return S.deviceCode;
    var dc = '';
    try { dc = String(window.Android.cxSignDeviceCode() || ''); } catch (e) { dc = ''; }
    S.deviceCode = dc;
    return dc;
  }

  /* ==================================================================
   * 六点五、账号：多账号 / 罐子切换 / 单独登录
   * ==================================================================
   *
   * 一个反直觉但必须看清的事实：**签到请求带的是 cookie，不是账号名**。
   * 所以「给别的账号签」只有一条路：让请求带上那个账号的 cookie。
   *
   * ================================================================
   * 🔴 2026-12-07 改：这里用的是**签到专用的第二个罐子**
   * ================================================================
   * 原来签到模块和「学习」页共用 `CookieHandler.getDefault()` 那一个罐子
   * （`NativeBridge.doReq` 用它），于是每次给第二个账号签，都得把罐子里
   * 学习通那几十条清掉换成别人的 —— 清的是共享的，**「学习」页当场被当成
   * 没登录**，界面写「登录态过期」；它的后台扫描又会把主账号灌回去，
   * 反过来把签到这边顶掉。两边互相踩，谁先发请求谁报错。
   *
   * 现在原生层（CxJar）里有两份罐子，`signReq2` 这条通道读写的是签到那份，
   * 「学习」页那份一个字节都不动。于是这里：
   *   · 切账号 = 把记录里的 cookie 灌进签到罐子（`cxSignClearCookies` + `cxSignLoadCookies`）；
   *   · 干完 = 把签到罐子导回来存进记录（cookie 会滚动更新，不存回去下次就是过期的）；
   *   · 再也不需要「干完还给主账号」那一步 —— 没有共享的东西要还。
   *
   * 「学习」页那个账号：只做**一次性**的只读拷贝（`Android.cxDumpCookies()`，
   * 只是读，不写），拷成一个普通账号记录之后两边就各过各的。以后再登录、
   * 再切换，都只动签到罐子。
   *
   * 🔴 仍然不碰 native.js 的 cxRestore / cxPersist：那两条带 `CX_RESTORED`
   *    一次性标志，被这里用一次，「学习」页就会以为 cookie 已经还原过。
   */

  var MAIN_ID = '_main';       // 从「学习」页拷过来的那个账号（一次性快照）

  function newAcctId() {
    return 'a' + Date.now().toString(36) + Math.floor(Math.random() * 46656).toString(36);
  }

  /** 签到罐子里的 cookie。 */
  function dumpCookies() {
    try {
      if (typeof window.Android.cxSignDumpCookies === 'function') {
        return String(window.Android.cxSignDumpCookies() || '[]');
      }
    } catch (e) { /* 老 APK 没有这条：下面退回主罐子 */ }
    try { return String(window.Android.cxDumpCookies() || '[]'); } catch (e) { return '[]'; }
  }

  /**
   * 「学习」页那个罐子里的 cookie。**只读**，用来做一次性拷贝。
   *
   * 两级来源：
   *   ① 现在内存里那份（`cxDumpCookies`）；
   *   ② 内存里还是空的（用户可能压根没进过「学习」页，cookie 还躺在
   *      CredStore 里没还原），这时读落盘那份。
   * 两级都只**读**，一个字节都不往「学习」页那边写 —— 这是这次改造的核心：
   * 签到罐子的存在感只在自己这边，关掉面板之后两边互不相识。
   */
  function dumpStudyCookies() {
    var live = '[]';
    try { live = String(window.Android.cxDumpCookies() || '[]'); } catch (e) { live = '[]'; }
    /* 🔴 2026-12-07：原来只认 `"UID"` 这一个名字。实测有环境只下发 `_uid`
       （jarUid 那边也是 `_uid` 优先），于是这里判成空罐 → 账号记录拿不到
       cookie → 签到罐子是空的 → mobilelearn 回登录页 → 界面上写「登录态过期」。
       三个名字里有一个就算有登录态。 */
    if (live && live !== '[]' &&
        (live.indexOf('"UID"') >= 0 || live.indexOf('"_uid"') >= 0 || live.indexOf('"vc3"') >= 0)) return live;
    try {
      var disk = String(window.Android.cxLoad() || '');
      if (disk && disk !== '[]') return disk;
    } catch (e) { /* 落盘那份读不出来就只好用内存里那份 */ }
    return live;
  }

  /** 把签到罐子换成 json 里那份：先清学习通域，再灌。返回清掉的条数。 */
  function pourCookies(json) {
    var cleared = 0;
    var canSign = false;
    try { canSign = typeof window.Android.cxSignClearCookies === 'function'; } catch (e) { canSign = false; }
    try {
      cleared = Number((canSign ? window.Android.cxSignClearCookies()
                                : window.Android.cxClearCookies()) || 0);
    } catch (e) { cleared = 0; }
    var s = String(json || '');
    if (!s || s === '[]') return cleared;
    try {
      if (canSign) window.Android.cxSignLoadCookies(s);
      else window.Android.cxLoadCookies(s);
    } catch (e) { /* 灌不进去就当没登录 */ }
    return cleared;
  }

  function normalizeAcct(a) {
    if (!a.id) a.id = newAcctId();
    a.phone = trim(a.phone);
    a.pwd = String(a.pwd || '');
    a.puid = trim(a.puid);
    a.name = trim(a.name) || a.phone || '账号';
    a.fid = trim(a.fid);
    a.school = trim(a.school);
    a.uname = trim(a.uname);
    a.clientId = String(a.clientId || '');
    a.deviceCode = trim(a.deviceCode);
    a.faceObjectId = trim(a.faceObjectId);
    /* 人脸备选：最多 MAX_FACE 张，每张 { objectId, at, thumb }。
       老记录只有一个 faceObjectId —— 迁进列表，不丢；当前那张永远在列表里。 */
    var fraw = (a.faceImages && a.faceImages.length) ? a.faceImages : [];
    var flist = [], fseen = {};
    for (var fx = 0; fx < fraw.length; fx++) {
      var fo = fraw[fx] || {};
      var foId = trim(fo.objectId);
      if (!foId || fseen[foId]) continue;
      fseen[foId] = 1;
      var ft = String(fo.thumb || '');
      if (ft && ft.indexOf('data:image/') !== 0) ft = '';   // 旧版写坏的不进 <img>
      flist.push({ objectId: foId, at: Number(fo.at) || 0, thumb: ft });
      if (flist.length >= MAX_FACE) break;
    }
    if (a.faceObjectId && !fseen[a.faceObjectId] && flist.length < MAX_FACE) {
      flist.unshift({ objectId: a.faceObjectId, at: Number(a.at) || 0, thumb: '' });
    }
    if (!a.faceObjectId && flist.length) a.faceObjectId = flist[0].objectId;
    a.faceImages = flist;
    /* 当前那张的预览（240 宽 jpeg 的 data URL，6~10KB）。只认 data:image 开头 ——
       旧版本可能往里写过别的东西，别让它进 <img>。 */
    a.faceThumb = String(a.faceThumb || '');
    if (a.faceThumb && a.faceThumb.indexOf('data:image/') !== 0) a.faceThumb = '';
    if (!a.faceThumb && a.faceObjectId) {
      for (var fy = 0; fy < flist.length; fy++) {
        if (flist[fy].objectId === a.faceObjectId && flist[fy].thumb) {
          a.faceThumb = flist[fy].thumb;
          break;
        }
      }
    }
    a.cookies = String(a.cookies || '');
    a.at = Number(a.at) || 0;
    /* 两个标记只对从「学习」页拷来那份有意义：
       `main` = 它是拷贝来的，`seeded` = 已经拷过了（不再拷第二次）。
       `seedConflict` / `jarUid` 是「这罐 cookie 属于谁」的账：
       前者记「学习页那次对不上的人」，后者记「cookie 里的 _uid」。 */
    a.main = a.id === MAIN_ID || !!a.main;
    a.seeded = !!a.seeded;
    a.seedConflict = trim(a.seedConflict);
    a.jarUid = trim(a.jarUid);
    return a;
  }

  function accountsLoad() {
    if (S.loaded) return;
    S.loaded = true;
    var raw = '';
    try { raw = String(window.Android.cxSignAccountsLoad() || ''); } catch (e) { raw = ''; }
    var list = [];
    if (raw) {
      try {
        var o = JSON.parse(raw);
        if (o && o.length) list = o;
      } catch (e) { list = []; }
    }
    for (var i = 0; i < list.length; i++) normalizeAcct(list[i]);
    S.accounts = list;

    var want = '';
    try { want = String(localStorage.getItem(LS_ACCT) || ''); } catch (e) { want = ''; }
    if (!acctById(want) && list.length) want = list[0].id;
    S.acctId = want;
  }

  /** 存整张表。返回 '' 表示成功（其余是 CredStore.savePlain 的返回值）。 */
  function accountsSave() {
    try {
      var r = String(window.Android.cxSignAccountsSave(JSON.stringify(S.accounts)) || '');
      return r;
    } catch (e) {
      return 'fail: ' + (e && e.message ? e.message : e);
    }
  }

  function acctById(id) {
    if (!id) return null;
    for (var i = 0; i < S.accounts.length; i++) {
      if (S.accounts[i].id === id) return S.accounts[i];
    }
    return null;
  }

  /** 一罐 cookie 到底属于谁。
   *
   *  学习通在 `.chaoxing.com` 域下写 `_uid`（= puid）和 `UID`，两者都在任何
   *  一次请求后就有。这是**唯一**能不联网就核对「这份 cookie 是谁的」的办法 ——
   *  「主账号变成马京奥」那个 bug 就是因为只认账号记录里的名字，没认这份 cookie。
   *  解析失败返回 ''，调用方当成「不知道」处理，不要当成「不匹配」。 */
  /** 一罐 cookie 有多少条。0 = 空罐（比「登录态过期」更准确的说法）。 */
  function jarCount(json) {
    try {
      var a = JSON.parse(String(json || '[]'));
      return (a && a.length) || 0;
    } catch (e) { return 0; }
  }

  function jarUid(json) {
    try {
      var a = JSON.parse(String(json || '[]'));
      if (!a || !a.length) return '';
      var uid = '', u = '';
      for (var i = 0; i < a.length; i++) {
        var c = a[i];
        if (!c || !c.name) continue;
        if (c.name === '_uid') uid = trim(c.value);
        else if (c.name === 'UID') u = trim(c.value);
      }
      return uid || u;
    } catch (e) { return ''; }
  }

  function mainAcct() { return acctById(MAIN_ID); }

  /** 当前选中的账号；一个都没有就 null。 */
  function curAcct() {
    var a = acctById(S.acctId);
    if (a) return a;
    a = mainAcct();
    if (a) { S.acctId = a.id; return a; }
    if (S.accounts.length) { S.acctId = S.accounts[0].id; return S.accounts[0]; }
    return null;
  }

  function setAcct(id) {
    S.acctId = id;
    try { localStorage.setItem(LS_ACCT, String(id)); } catch (e) { /* 存不下不影响 */ }
    S.who = null;
    S.deviceCode = '';
    S.acts = [];
    S.scanAt = 0;
    S.wait = null;
    S.cap = null;
  }

  /**
   * 把「学习」页那个账号拷成这里的一个普通账号（只拷一次）。
   *
   * ================================================================
   * 🔴 为什么只拷一次、而且只读
   * ================================================================
   * 用户 2026-12-07 的原话：「把签到的这个登录状态单独隔离出来，
   * 不走之前的那个学习里的学习通账号」。所以这里**只做一次只读拷贝**
   * （`Android.cxDumpCookies()` 只读主罐子，一个字都不写），拷完就是
   * 一份独立的 cookie 存在账号记录里，之后登录、刷新、切账号全部只动
   * 签到罐子 —— 「学习」页那份再也不会被碰。
   *
   * `seeded` 标记的意义：拷过就不再拷第二次。否则用户在「学习」页重新登录
   * 之后，这里又悄悄把新 cookie 拉过来，等于「还是在走那个账号」。
   *
   * 它没有 phone/pwd —— 主账号的密码在东油通自己的 `cx.pwd` 里，不往这儿抄。
   */
  function ensureMain() {
    var a = mainAcct();
    if (a) {
      seedMain(a);
      auditMain(a);
      return a;
    }
    var logged = false;
    try { logged = dumpStudyCookies() !== '[]'; } catch (e) { logged = false; }
    if (!logged) return null;
    /* 建 `_main` 时**先认 cookie 里的 `_uid`**。那个全局身份缓存（loadWho）
       记的是「最后一次取身份的人」—— 最后一个取身份的要是马京奥，主账号就
       会顶着杜世一的 cookie 叫马京奥，签到签成别人。缓存只在身份对得上时
       用来补名字/fid。 */
    var w = loadWho() || {};
    var juid = jarUid(dumpStudyCookies());
    var same = !!(juid && w.puid && juid === w.puid);
    a = normalizeAcct({
      id: MAIN_ID,
      main: true,
      phone: '',
      pwd: '',
      puid: juid || w.puid || '',
      name: same ? (w.name || '东油通主账号') : '东油通主账号',
      fid: same ? (w.fid || '') : '',
      uname: same ? (w.uname || '') : '',
      clientId: same ? (w.clientId || '') : '',
      deviceCode: '',        // 空 = 用本机默认设备码（CxSign.deviceCode）
      faceObjectId: '',
      faceImages: [],
      cookies: '',
      at: nowSec()
    });
    S.accounts.unshift(a);
    seedMain(a);
    return a;
  }

  /**
   * 体检 `_main`：手里这份 cookie 到底是不是这个账号的。
   *
   * 旧版本只认账号记录里的名字、不认 cookie，加上罐子还是共享的，于是出现过
   * 「主账号是杜世一，第二天打开变成马京奥」—— 记录写着一个人，罐子里是另一个人。
   * 升级上来的记录不会自己好，所以每次打开都对一次账：
   *   · cookie 的 `_uid` == puid                 → 一致，清掉警告；
   *   · 对不上，但「学习」页那罐正好是 puid       → 用「学习」页那份换掉；
   *   · 都对不上                                  → 留着不动，标 seedConflict，
   *                                                让人去账号页填手机号密码重新登录。
   */
  function auditMain(a) {
    if (!a || !a.main) return a;
    var juid = jarUid(a.cookies);
    if (!juid) return a;

    if (a.puid && juid === a.puid) { a.jarUid = ''; a.seedConflict = ''; return a; }
    if (!a.puid) { a.puid = juid; a.jarUid = ''; a.seedConflict = ''; accountsSave(); return a; }

    var study = jarUid(dumpStudyCookies());
    if (study && study === a.puid) {
      var jar = dumpStudyCookies();
      if (jar && jar !== '[]') {
        a.cookies = jar;
        a.jarUid = '';
        a.seedConflict = '';
        a.seeded = true;
        a.at = nowSec();
        accountsSave();
        return a;
      }
    }
    a.jarUid = juid;
    if (study && study !== a.puid) a.seedConflict = study;
    accountsSave();
    return a;
  }

  /**
   * 提交前最后一道闸：罐子里的人，必须是这次要用的那个 puid。
   *
   * 为什么要有这道闸：签到请求里 `uid` 是我们自己填的，服务端按 cookie 认人、
   * 按 uid 记账。两者不一致时**不会报错**，只会把这一笔记到 cookie 那个人头上
   * ——「主账号变成马京奥」的伤害就发生在这一步。
   *
   * 判据分两步，先软后硬：
   *   ① 免费的那步：cookie 里的 `_uid` / `UID`。对得上就放行，对不上先别急；
   *   ② 权威那步：拿这罐 cookie 去问一次「我是谁」（`fetchWho`，免费接口）。
   *      它说的人 == 记录里的 puid，说明是我们读 cookie 读错了，放行；
   *      它说的是别人，才拦。**只在 ① 对不上时才多发这一个请求**，
   *      而且读不到 `_uid`（罐子空 / 字段改了）时压根不问 —— 不知道 ≠ 不匹配。
   */
  function verifyJar(who) {
    if (!who || !who.puid) return Promise.resolve();
    var juid = jarUid(dumpCookies());
    if (!juid || juid === String(who.puid)) return Promise.resolve();
    return fetchWho().then(function (w) {
      if (String(w.puid) === String(who.puid)) return;   // 我们读错了，放行
      throw mk('这个账号现在带着的是 ' + (w.name || '另一个账号') + '（puid ' + w.puid +
               '）的登录态，不是 ' + (who.name || '这个账号') +
               ' —— 在「账号」里重新登录一次再签', 'auth');
    }, function () {
      /* 取身份也失败（网络/接口变了）：读不准就不拦，让人自己看着办。 */
    });
  }

  /** 一次性只读拷贝：「学习」页的 cookie → 这个账号记录。
   *
   *  🔴 这里有一条「不覆盖」的闸：**cookie 里的 `_uid` 必须是这个账号的 puid**。
   *  以前没有这道闸，「学习」页换成谁，`_main` 就被灌成谁 —— 主账号过一夜
   *  变成马京奥，就是这么来的（记录里的名字还是杜世一，签到签成马京奥）。
   */
  function seedMain(a) {
    if (!a || !a.main) return a;
    if (a.seeded && !a.seedConflict) return a;
    var jar = dumpStudyCookies();
    var juid = jarUid(jar);
    /* 🔴 2026-12-07：空罐时**不要**记 seeded。以前这里写了 seeded，
       于是「学习」页那一刻还没登录（或罐子读不到）之后，这个 _main 就永久
       是空 cookie —— 明明后来登录了，它也不会再拷一次，表现就是「刚登录
       还说过期」，只有手动重登才能解。不记 seeded = 每次打开都重试一次。 */
    if (!jar || jar === '[]') { accountsSave(); return a; }

    if (a.puid && juid && juid !== a.puid) {
      /* 「学习」页现在是另一个人。不拷 —— 拷了就等于把这个账号的登录态
         换成别人的，而且服务端不会报错。 */
      a.seedConflict = juid;
      a.seeded = true;
      accountsSave();
      return a;
    }

    a.cookies = jar;
    if (!a.puid && juid) a.puid = juid;   // 没记身份时，认 cookie 里的那个人
    a.jarUid = juid;
    a.seeded = true;
    a.seedConflict = '';
    a.at = nowSec();
    accountsSave();
    return a;
  }

  /** 这个账号的设备码：账号自己的优先，没设就用本机默认那枚。 */
  function acctDeviceCode(acct) {
    if (acct && acct.deviceCode) return acct.deviceCode;
    return deviceCode();
  }

  /** 把签到罐子换成这个账号的。（所有人的走法一样 —— 包括 `_main`。） */
  function switchTo(acct) {
    if (!acct) return;
    if (acct.main) seedMain(acct);
    pourCookies(acct.cookies);
    /* 灌完立刻核对一遍「这罐子是谁的」，对不上就在账号页面上写出来。
       不拦操作（拦了会让人卡住），但绝不静默。 */
    var juid = jarUid(acct.cookies);
    if (juid && acct.puid && juid !== acct.puid) acct.jarUid = juid;
    else if (juid) acct.jarUid = '';
  }

  /** 把签到罐子里现在的 cookie 收回到账号记录（cookie 会滚动更新，不收就等于用旧的）。 */
  function syncCookies(acct) {
    if (!acct) return;
    acct.cookies = dumpCookies();
    var juid = jarUid(acct.cookies);
    if (juid) acct.jarUid = (acct.puid && juid !== acct.puid) ? juid : '';
    acct.at = nowSec();
    accountsSave();
  }

  /**
   * 在某个账号的罐子里跑一段异步逻辑。
   *
   * 🔴 干完不需要「还给主账号」—— 签到罐子是自己的，没有共享的东西要还。
   *    留下来的那份就是最后操作过的账号，下次 `switchTo` 会覆盖它。
   *
   * 失败也要 syncCookies：403 之后服务端往往已经发了新 cookie，
   * 不收回来的话下一次还得重登。
   */
  function withAcct(acct, fn) {
    if (!acct) return Promise.reject(mk('先选一个账号', 'acct'));
    switchTo(acct);
    var p;
    try { p = Promise.resolve(fn()); } catch (e) { p = Promise.reject(e); }

    function back(keep) {
      syncCookies(acct);
      return keep;
    }
    return p.then(function (v) { back(); return v; },
                  function (e) { back(); throw e; });
  }

  /** 单独登录（不碰项目的 cx.cookies —— 这是账号页专用）。 */
  function loginOnly(phone, pwd) {
    var enc = '';
    try { enc = String(window.Android.cxAes(String(pwd)) || ''); } catch (e) { enc = ''; }
    /* 🔴 加密失败不能拿明文顶上：学习通只认密文，发明文等于拿错的密码去撞。 */
    if (!enc) throw mk('密码加密失败，手机系统的加密模块不可用', 'parse');

    return http('GET', K.LOGIN_PAGE, '', '').then(function () {
      var body = formOf([
        ['fid', '-1'],
        ['uname', phone],
        ['password', enc],
        /* 这个值本身已经是 URL 编码过的，formOf 会再编一次 —— 服务端认的就是这个双重编码 */
        ['refer', 'http%3A%2F%2Fi.mooc.chaoxing.com'],
        ['t', 'true'],
        ['forbidotherlogin', '0'],
        ['validate', ''],
        ['_blank', '1'],
        ['retainlogin', '2'],
        ['pcxxtpage', '0'],
        ['needVcode', '']
      ]);
      return http('POST', K.LOGIN_API, body, K.LOGIN_PAGE,
                  { 'X-Requested-With': 'XMLHttpRequest' });
    }).then(function (r) {
      var j = null;
      try { j = JSON.parse(String((r && r.body) || '')); } catch (e) { j = null; }
      if (!j) {
        if (/<html/i.test(String((r && r.body) || ''))) {
          throw mk('连不上学习通：网络被拦，校园网需先登录', 'net');
        }
        throw mk('登录没成功，学校系统可能改版了', 'parse');
      }
      var ok = !!(j && j.status) || String((j && j.status)).toLowerCase() === 'true';
      if (!ok) {
        var mes = trim(String((j && j.mes) || ''));
        if (mes.indexOf('验证码') >= 0 || (j && j.needVcode)) {
          throw mk('学习通这次要验证码了 —— 先在浏览器里手动登录一次这个账号', 'auth');
        }
        throw mk(mes || '账号或密码不对', 'auth');
      }
      return true;
    });
  }

  /**
   * 用这个账号自己存下来的密码，在**签到罐子**里重登一次。
   *
   * 🔴 不能复用 native.js 的 cxAutoRelink：那条读的是东油通自己的 `cx.pwd`、
   *    灌的是主罐子，登进来的是「学习」页那个账号 —— 在「给第二个账号签」
   *    的场景里，等于把别人的会话塞给了他，而且服务端不会报错。
   *
   * 没有密码的账号（从「学习」页拷来那份）返回 false：它只能等
   * 「学习」页那边重新登录，然后重新拷一次。
   */
  function reLogin(acct) {
    if (!acct) return Promise.resolve(false);
    /* 「从「学习」拷来」那个账号没有密码（密码在东油通自己的 cx.pwd 里，
       不往这边抄）。它过期了就再只读拷一次 —— 前提是「学习」页那边自己
       还活着。拷完把它标成 seeded，仍然不写主罐子一个字节。 */
    if (!acct.phone || !acct.pwd) {
      if (!acct.main) return Promise.resolve(false);
      var jar = dumpStudyCookies();
      if (!jar || jar === '[]') return Promise.resolve(false);
      /* 和 seedMain 同一道闸：罐子里是谁，就必须是谁。对不上就宁可失败，
         让用户去账号页填一次手机号密码 —— 拿别人的 cookie 续自己的登录态，
         服务端不会报错，只会把签到记到别人头上。 */
      var juid = jarUid(jar);
      if (acct.puid && juid && juid !== acct.puid) {
        acct.seedConflict = juid;
        accountsSave();
        return Promise.resolve(false);
      }
      acct.cookies = jar;
      if (!acct.puid && juid) acct.puid = juid;
      acct.jarUid = juid;
      acct.seeded = true;
      acct.seedConflict = '';
      acct.at = nowSec();
      accountsSave();
      pourCookies(jar);
      return Promise.resolve(true);
    }
    /* 先清空罐子：带着旧 cookie 去登，服务端会把两套 cookie 混着发回来，
       结果是「登录成功，但请求仍按旧身份走」—— 不报错，最难查。 */
    pourCookies('[]');
    return loginOnly(acct.phone, acct.pwd).then(function () {
      return true;
    }, function () {
      return false;
    });
  }

  /** 加一个账号：清罐 → 登录 → 取身份 → 存记录。返回新账号。 */
  function addAccount(phone, pwd) {
    /* 🔴 必须先把罐子清干净：带着 A 的 cookie 去登 B，服务端会把 cookie 混着发回来，
       结果就是「登录成功，但所有请求都按 A 的身份走」—— 不报错，最难查。 */
    pourCookies('[]');
    return loginOnly(phone, pwd).then(function () {
      return fetchWho();
    }).then(function (w) {
      var dc = '';
      try { dc = String(window.Android.cxSignNewDeviceCode() || ''); } catch (e) { dc = ''; }
      var a = normalizeAcct({
        id: newAcctId(),
        phone: phone,
        pwd: pwd,
        puid: w.puid,
        name: w.name,
        fid: w.fid || '',
        uname: w.uname || '',
        clientId: w.clientId || '',
        deviceCode: dc,
        faceObjectId: '',
        faceImages: [],
        cookies: dumpCookies(),
        at: nowSec()
      });
      S.accounts.push(a);
      accountsSave();
      setAcct(a.id);
      /* 不要「还给主账号」了：签到罐子是自己的，留下来正好就是这个新账号，
         下一次 switchTo 会覆盖。顺手把新账号标成拷过的，别被 seedMain 再灌一遍。 */
      a.seeded = true;
      return a;
    }, function (e) {
      throw e;
    });
  }

  function removeAccount(id) {
    S.accounts = S.accounts.filter(function (a) { return a.id !== id; });
    accountsSave();
    if (S.acctId === id) setAcct(S.accounts.length ? S.accounts[0].id : '');
  }

  /* ==================================================================
   * 六点六、人脸：照片 id 换 enc
   * ==================================================================
   *
   * 只有两步，都不下载图片：
   *   ① 照片从哪来 —— 学习通里已录入的那张（collectionfilephotoEnc 给 objectId），
   *      或者自己传一张（走 六点七 的上传）。
   *   ② 换 enc —— faceResult（Java 侧拼，含 signToken）+ check-face-result → {enc, code}。
   *
   * 🔴 「照片 id」不是秘密，但它能签人脸。所以它跟着账号记录一起加密存，
   *    不写 localStorage。
   */

  function faceImageUrl(objectId) {
    if (!objectId) return '';
    return K.FACE_IMG.replace('%s', String(objectId));
  }

  /**
   * 人脸照片的**预览**。
   *
   * 🔴 这里踩过一个坑（2026-12-07 用户报「上传的图片无法预览」）：直接把
   *    `p.cldisk.com/star4/<oid>/origin.jpg` 塞进 <img> 永远是破图 ——
   *    那个地址**不带 Referer 就回 403**（实测：空头 403 text/html；
   *    带任意 Referer / UA 都 200 image/jpg 45KB）。WebView 里 <img> 只能发出
   *    本页的 Referer（`app.local`），服务端不认；而且 CSP 的 script-src 没有
   *    'unsafe-inline'，连 `onerror="this.hidden=true"` 都被拦下来，
   *    破图标就那么挂在页面上。
   *
   * 现在的做法：走原生 `Android.cxSignGet`（带 Referer、不带任何 cookie）
   * 把字节取回来，缩到 240 宽存进账号记录（`a.faceThumb`）—— 之后离线也能看，
   * 不用每次进页面都联网。
   */
  function faceThumbOf(a, oid) {
    var o = trim(oid) || (a && a.faceObjectId) || '';
    var rec = o ? faceRec(a, o) : null;
    if (rec && rec.thumb) return String(rec.thumb);
    return (o && a && o === a.faceObjectId && a.faceThumb) ? String(a.faceThumb) : '';
  }

  /* 人脸备选列表（永远是数组，别让调用方判空）。 */
  function faceImagesOf(a) {
    return (a && a.faceImages && a.faceImages.length) ? a.faceImages : [];
  }

  function faceRec(a, oid) {
    var list = faceImagesOf(a), o = trim(oid);
    for (var i = 0; i < list.length; i++) {
      if (trim(list[i].objectId) === o) return list[i];
    }
    return null;
  }

  /**
   * 把一张人脸加进备选，并切成「当前用这张」。
   *
   * 已经有的不重复加，只把它挪到最前面（最近用过的排前面）。超过 MAX_FACE 时
   * 丢掉**最久没用**的那张 —— 但绝不丢当前这张（它是列表第一个，所以天然安全）。
   */
  function faceAdd(a, oid) {
    var o = trim(oid);
    if (!a || !o) return '';
    var list = faceImagesOf(a).slice();          // 拷一份再改，半路出错不会留下半张表
    var hit = -1;
    for (var i = 0; i < list.length; i++) {
      if (trim(list[i].objectId) === o) { hit = i; break; }
    }
    /* 已经有的那张**连同缩略图一起**挪到最前面；没有才新建一条。 */
    var rec = hit >= 0 ? list.splice(hit, 1)[0]
                       : { objectId: o, at: nowSec(), thumb: '' };
    list.unshift(rec);
    if (list.length > MAX_FACE) list = list.slice(0, MAX_FACE);
    a.faceImages = list;
    a.faceObjectId = o;
    a.faceThumb = rec.thumb || '';
    delete S.faceThumbTried[a.id + ':' + o];
    return o;
  }

  /* 切到某一张（不重新上传，只是改「用哪张」）。 */
  function faceSelect(a, oid) {
    var o = trim(oid);
    if (!a || !faceRec(a, o)) return;
    a.faceObjectId = o;
    var cur = faceRec(a, o);
    a.faceThumb = (cur && cur.thumb) ? cur.thumb : '';
    delete S.faceThumbTried[a.id + ':' + o];
    accountsSave();
    if (S.page === 'acct') renderAcct();
    loadFaceThumb(a, o).catch(function () { /* 取不到就显示占位，不弹错 */ });
  }

  /* 删掉某一张；删的是当前那张就顺位到第一张。 */
  function faceDrop(a, oid) {
    var o = trim(oid) || (a && a.faceObjectId) || '';
    if (!a || !o) return '';
    var keep = [];
    for (var i = 0; i < faceImagesOf(a).length; i++) {
      if (trim(a.faceImages[i].objectId) !== o) keep.push(a.faceImages[i]);
    }
    a.faceImages = keep;
    if (a.faceObjectId === o) {
      a.faceObjectId = keep.length ? trim(keep[0].objectId) : '';
      a.faceThumb = (keep.length && keep[0].thumb) ? keep[0].thumb : '';
    }
    delete S.faceThumbTried[a.id + ':' + o];
    return a.faceObjectId;
  }

  /* 一句话说清「现在用第几张、一共存了几张」。 */
  function faceSummary(a) {
    var list = faceImagesOf(a), o = (a && a.faceObjectId) || '';
    if (!o) return '没设 —— 人脸签到要用';
    var idx = 0;
    for (var i = 0; i < list.length; i++) {
      if (list[i].objectId === o) { idx = i + 1; break; }
    }
    return '在用第 ' + (idx || 1) + ' 张 · 共 ' + list.length + '/' + MAX_FACE + ' 张（' + o + '）';
  }

  /**
   * 取某一版的预览：走原生 `Android.cxSignGet`（带 Referer、不带任何 cookie）
   * 把字节取回来，缩到 240 宽，存进那一张的 `thumb`（当前那张同时写 `a.faceThumb`）。
   * oid 缺省 = 当前那张。
   */
  function loadFaceThumb(a, oid) {
    var o = trim(oid) || (a && a.faceObjectId) || '';
    if (!a || !o) return Promise.resolve('');
    var key = a.id + ':' + o;
    var rec = faceRec(a, o);
    if (rec && rec.thumb) return Promise.resolve(rec.thumb);
    if (o === a.faceObjectId && a.faceThumb) return Promise.resolve(a.faceThumb);
    if (S.faceThumbBusy[key]) return S.faceThumbBusy[key];
    if (typeof Android === 'undefined' || !Android || typeof Android.cxSignGet !== 'function') {
      return Promise.reject(mk('这个版本还取不了预览（新包里才有）', 'native'));
    }
    var p = new Promise(function (resolve) {
      var raw = '';
      try { raw = Android.cxSignGet(faceImageUrl(o), K.REF) || ''; }
      catch (e) { raw = ''; }
      var box = {};
      try { box = JSON.parse(raw) || {}; } catch (e2) { box = {}; }
      if (!box || !box.ok || !box.b64) {
        throw mk(box && box.msg ? ('预览取不到：' + box.msg) : '预览取不到（原生没回东西）',
                 'native');
      }
      var mime = /^image\//i.test(String(box.mime || '')) ? String(box.mime) : 'image/jpeg';
      resolve('data:' + mime + ';base64,' + box.b64);
    }).then(function (dataUrl) {
      return shrinkImage(dataUrl, 240);
    }).then(function (b64) {
      return 'data:image/jpeg;base64,' + b64;
    }).then(function (url) {
      delete S.faceThumbBusy[key];
      var r2 = faceRec(a, o);
      if (r2) r2.thumb = url;
      if (a.faceObjectId === o) a.faceThumb = url;
      accountsSave();
      if (S.page === 'acct') renderAcct();
      return url;
    }, function (e) {
      delete S.faceThumbBusy[key];
      S.faceThumbTried[key] = 1;
      if (S.page === 'acct') renderAcct();
      throw e;
    });
    S.faceThumbBusy[key] = p;
    if (S.page === 'acct') renderAcct();
    return p;
  }

  /** 学习通里已经录过的那张本人照的 objectId。 */
  function fetchProfileFace() {
    return http('GET', K.FACE_PHOTO + '?DB_STRATEGY=DEFAULT', '', K.REF).then(function (r) {
      var j = json(r);
      var d = j && j.data;
      var oid = d && d.oldObjectId;
      if (!oid) throw mk('学习通里没留过你的人脸照片 —— 去 App 里录一张，或者自己传一张', 'face');
      return String(oid);
    });
  }

  /** 「让服务端记住这张脸」。
   *
   *  为什么非有这一步：check-face-result 只认服务端记住的那张脸；光把图传到云盘
   *  拿到 objectId 只是「存了个文件」，没登记的话预校验会一直不给 enc。
   *  参考实现和另外两个同类项目都是「上传 → 登记 → 换 enc」这个顺序。
   *
   *  同一个（账号, 照片）一次会话内只登记一回：这接口是写操作，重复调没有意义。
   */
  function regFace(acct, oid) {
    var key = String((acct && acct.id) || '') + ':' + oid;
    if (S.faceReg[key]) return Promise.resolve(true);
    var u = K.FACE_ENROLL + '?objectid=' + encodeURIComponent(oid);
    /* referer 传空串（不是 K.REF）：带任何 Referer 都被 tengine 回 403。 */
    return http('GET', u, '', '').then(function (r) {
      var j = json(r);
      if (j && Number(j.result) === 1) { S.faceReg[key] = 1; return true; }
      throw mk('人脸登记没成功（' + (mdText(r) || '空响应') + '）', 'face');
    });
  }

  /** 拿 objectId 换一次性 enc（签到参数里的 faceEnc / faceCode）。 */
  function faceEncOf(act, acct, who) {
    var oid = acct && acct.faceObjectId;
    if (!oid) throw mk('这个账号还没设人脸照片 —— 点上面「账号」进去设一张', 'face');
    var fr = '';
    try {
      fr = String(window.Android.cxSignFaceResult(oid, String((acct && acct.clientId) || '')) || '');
    } catch (e) { fr = ''; }
    if (!fr) throw mk('人脸参数拼不出来（设备指纹没生成出来）', 'face');
    var u = K.FACE_ENC + '?DB_STRATEGY=PRIMARY_KEY&STRATEGY_PARA=activeId'
          + '&activeId=' + encodeURIComponent(act.id)
          + '&faceResult=' + encodeURIComponent(fr);
    return regFace(acct, oid).then(function () {
      return http('GET', u, '', preSignUrlOf(act, who));
    }).then(function (r) {
      var j = json(r);
      var enc = j && j.enc;
      if (!enc) {
        /* 这是预校验阶段，不是最终签到结果。未知 code 只记录、不猜释义；
           特别是 CFR007，参考源码没有它的解释表。 */
        var detail = trim(j && (j.msg || j.message));
        var serverCode = trim(j && j.code);
        /* CFR007 的真相（2026-12-08 在真·进行中的活动 id=3000187894894 上逐项排除过）：
           不是「没登记」、不是 Referer、不是活动结束、也不是字段缺 —— 服务端要的是
           **学习通客户端活体会话**：preSign 页里 faceResult 的 9 个字段中，
           sessionId / SenseDetectionStatus / recogType / cxcid / signToken 全部来自
           原生 SDK 的 CLIENT_FACE_RECOGNITION_BLINK 回调，网页侧造不出来。
           伪造一份（哪怕是 9 个字段全给）仍然回 CFR007；拿这个码直接去提交签到，
           服务端回 [face]人脸采集失败。⇒ 这一场只能真人在学习通里拍。 */
        var hint = (serverCode === 'CFR007')
          ? '。这一场要真人在学习通里过活体（拍脸），网页端拿不到人脸凭据'
          : '';
        var err = mk('人脸预校验未返回 enc' +
          (serverCode ? '（服务端码：' + serverCode + '）' : '') + hint +
          (detail ? '：' + detail : '') +
          '；原始响应：' + (mdText(r) || '空响应'), 'face');
        err.phase = 'face-precheck';
        err.serverCode = serverCode;
        /* 把实际发出去的形状也带出来（faceResult 太长，只留长度）：
           用户报「原项目能拿到」时，这一行就是他那边可以对照的东西。 */
        err.reqShape = 'GET check-face-result activeId=' + act.id +
          ' faceResult(len)=' + fr.length +
          ' referer=' + preSignUrlOf(act, who);
        throw err;
      }
      return { enc: String(enc), code: String((j && j.code) || '') };
    });
  }

  /* ==================================================================
   * 六点七、传图（拍照签到 / 自己传人脸照片）
   * ==================================================================
   *
   * 两步：先换 `_token`（GET uservalid），再 multipart 传（Java 侧发，
   * doReq 只会发字符串 body）。图片一律先用 canvas 缩到 1280 宽、JPEG 0.5 ——
   * 原图 5MB 传上去既慢又可能被截。
   */

  function cloudToken() {
    return http('GET', K.CLOUD_TOKEN, '', K.REF).then(function (r) {
      var j = json(r);
      var t = j && j._token;
      if (!t) throw mk('拿不到上传凭据，稍后再试', 'upload');
      return String(t);
    });
  }

  /** base64（不带 data: 前缀）→ objectId。 */
  function uploadImage(b64, puid) {
    if (!b64) throw mk('图片是空的', 'upload');
    return cloudToken().then(function (tok) {
      var raw = '';
      try {
        raw = String(window.Android.cxSignUpload(tok, b64, String(puid || '')) || '');
      } catch (e) { raw = ''; }
      var box = null;
      try { box = JSON.parse(raw); } catch (e) { box = null; }
      if (!box) throw mk('上传失败（原生侧没响应）', 'upload');
      var st = Number(box.status || 0);
      if (st < 200 || st >= 300) {
        throw mk('上传失败（HTTP ' + st + '：' + trim(String(box.body || '')) + '）', 'upload');
      }
      var j = null;
      try { j = JSON.parse(String(box.body || '')); } catch (e) { j = null; }
      var oid = j && (j.objectId || j.objectid);
      if (!oid) throw mk('传上去了，但没拿到照片 id（' + trim(String(box.body || '')) + '）', 'upload');
      return String(oid);
    });
  }

  /** 把 FileReader 的 dataURL 缩一缩再交出去（JPEG）。 */
  function shrinkImage(dataUrl, maxW) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        try {
          var w = img.naturalWidth || img.width;
          var h = img.naturalHeight || img.height;
          if (!w || !h) { reject(mk('这张图读不出来', 'upload')); return; }
          var scale = Math.min(1, (maxW || 1280) / w);
          var cv = document.createElement('canvas');
          cv.width = Math.max(1, Math.round(w * scale));
          cv.height = Math.max(1, Math.round(h * scale));
          var ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0, cv.width, cv.height);
          var out = cv.toDataURL('image/jpeg', 0.5);
          resolve(String(out).replace(/^data:image\/jpeg;base64,/, ''));
        } catch (e) { reject(mk('这张图处理不了', 'upload')); }
      };
      img.onerror = function () { reject(mk('这张图打不开（换一张试试）', 'upload')); };
      img.src = dataUrl;
    });
  }

  /**
   * 选一张图，返回 dataURL。
   *
   * 🔴 主 WebView **没实现 `onShowFileChooser`**，下面那段 `<input type=file>`
   *    在 App 里点了是**没反应**的（不报错、不回回调，Promise 永远悬着）。
   *    所以优先走 `N.pickImage()`（原生 Intent 选图，回 base64），
   *    只有网页版没有原生通道时才退到 `<input type=file>`。
   */
  /**
   * 从 base64 的头几个字节认图片类型。
   *
   * 🔴 以前这里写死 `data:image/jpeg;base64,` —— 用户在相册里挑一张**截图**
   *    （PNG）就中招：`new Image()` 拿着 jpeg 的 MIME 去解 PNG 字节，部分
   *    WebView 直接 onerror，界面报「这张图打不开（换一张试试）」，而图本身
   *    是好的。类型只能看魔数，相册给的 MIME 和扩展名都不可信。
   */
  function imgMime(b64) {
    var s = String(b64 || '').slice(0, 12);
    if (s.indexOf('iVBORw0KGgo') === 0) return 'image/png';   /* \x89PNG\r\n\x1a\n */
    if (s.indexOf('R0lGOD') === 0) return 'image/gif';        /* GIF8 */
    if (s.indexOf('UklGR') === 0) return 'image/webp';        /* RIFF */
    return 'image/jpeg';                                     /* \xff\xd8\xff */
  }

  function pickImage() {
    if (N && typeof N.pickImage === 'function') {
      return N.pickImage().then(function (b64) {
        if (!b64) throw mk('没选到图片', 'pick');
        return 'data:' + imgMime(b64) + ';base64,' + b64;
      });
    }
    return pickImageByInput();
  }

  function pickImageByInput() {
    return new Promise(function (resolve, reject) {
      var inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/*';
      inp.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0';
      document.body.appendChild(inp);
      var done = false;
      function finish(err, v) {
        if (done) return;
        done = true;
        try { inp.value = ''; } catch (e) { /* 忽略 */ }
        try { document.body.removeChild(inp); } catch (e) { /* 忽略 */ }
        if (err) reject(err); else resolve(v);
      }
      inp.addEventListener('change', function () {
        var f = inp.files && inp.files[0];
        if (!f) { finish(mk('没选图片', 'upload')); return; }
        var fr = new FileReader();
        fr.onload = function () { finish(null, String(fr.result || '')); };
        fr.onerror = function () { finish(mk('这张图读不出来', 'upload')); };
        fr.readAsDataURL(f);
      });
      /* 用户直接按返回时 WebView 不发 change —— 给一个兜底，别让 Promise 永远悬着 */
      window.addEventListener('focus', function once() {
        window.removeEventListener('focus', once);
        setTimeout(function () {
          if (!done) finish(mk('没选图片', 'upload'));
        }, 1200);
      });
      inp.click();
    });
  }

  /* ==================================================================
   * 六点八、滑块验证码（点选，不搬模型）
   * ==================================================================
   *
   * 参考实现用 ONNX 模型认缺口（assets/captcha.ort，20MB + onnxruntime）。
   * 这里改成「把服务端那张拼图显示给用户，用户点一下缺口」：
   *   · `textClickArr=[{"x":N}]` 本来就是**点选**坐标，不是拖动；
   *   · 人点比模型准，也不用往 WebView 里塞运行时；
   *   · 代价是这一步要人参与 —— 但签到本来就要人按。
   *
   * 三段 md5（captchaKey / token / iv）交原生算，见 cxSignMd5。
   */

  function md5(s) {
    try { return String(window.Android.cxSignMd5(String(s)) || ''); } catch (e) { return ''; }
  }

  function randHex(n) {
    var s = '';
    for (var i = 0; i < n; i++) {
      s += '0123456789abcdef'.charAt(Math.floor(Math.random() * 16));
    }
    return s;
  }

  /** 剥 JSONP 壳（`cx_captcha_function({...})`）。 */
  function stripJsonp(text) {
    var s = trim(String(text || ''));
    var a = s.indexOf('(');
    var b = s.lastIndexOf(')');
    if (a >= 0 && b > a) s = s.slice(a + 1, b);
    var j = null;
    try { j = JSON.parse(s); } catch (e) { j = null; }
    if (!j) throw mk('验证码服务返回的东西看不懂', 'captcha');
    return j;
  }

  function captchaConf() {
    /* 🔴 `callback=cx_captcha_function` 是**必需**参数，不是随便带的：
       不带它服务端直接回 `{"10013":"CALLBACK ERROR"}`（不是 4xx，是 200），
       于是下面取 `t` 取不到，界面报「拿不到验证码配置」——
       参考实现里这个 callback 是写死在 URL 常量上的。 */
    var u = K.CAP_CONF + '?callback=cx_captcha_function'
          + '&captchaId=' + encodeURIComponent(CAPTCHA_ID)
          + '&_=' + Date.now();
    return http('GET', u, '', K.REF).then(function (r) {
      var j = stripJsonp(r && r.body);
      var t = j && (j.t || (j.data && j.data.t));
      if (!t) throw mk('拿不到验证码配置', 'captcha');
      return String(t);
    });
  }

  function captchaImage(t, referer) {
    var uuid = randHex(32);
    var key = md5(String(t) + uuid);
    var now = Date.now();
    var token = md5(String(t) + CAPTCHA_ID + 'slide' + key) + ':' + (Number(t) + 300000);
    var iv = md5(CAPTCHA_ID + 'slide' + now + uuid);
    var u = K.CAP_IMG + '?callback=cx_captcha_function'
          + '&captchaId=' + encodeURIComponent(CAPTCHA_ID)
          + '&type=slide'
          + '&version=' + CAPTCHA_VER
          + '&captchaKey=' + encodeURIComponent(key)
          + '&token=' + encodeURIComponent(token)
          + '&referer=' + encodeURIComponent(referer || '')
          + '&iv=' + encodeURIComponent(iv)
          + '&_=' + now;
    return http('GET', u, '', referer).then(function (r) {
      var j = stripJsonp(r && r.body);
      var vo = (j && j.imageVerificationVo) || {};
      var shade = String(vo.shadeImage || '');
      var cut = String(vo.cutoutImage || '');
      if (!shade) throw mk('验证码图片没拿到（可能过点了，再试一次）', 'captcha');
      /* 🔴 两件事都得照服务端说的来：
         ① `shadeImage` 现在回的是**图片地址**（`https://captcha-b.chaoxing.com/
            slide/big/xxx.jpg`），不是 base64 —— 老代码按 base64 拼前缀，
            拼出来是个坏图，界面上什么都看不见；
         ② 交答案要用**响应里那个 token**（`j.token`），不是我们算的那个 ——
            参考实现 ChaoxingCaptchaDataEntity 存的就是 jsonResult.getString("token")。 */
      return {
        token: String((j && j.token) || '') || token,
        iv: iv,
        t: String(t),
        shade: shade,
        cutout: cut,
        isUrl: /^https?:\/\//i.test(shade)
      };
    });
  }

  /** 交答案（x 是相对原图的像素），返回 validate。 */
  function captchaAnswer(c, x, referer) {
    var arr = JSON.stringify([{ x: Math.round(x) }]);
    /* 同样必须带 callback，否则 200 + `{"10013":"CALLBACK ERROR"}`，
       解析出来没有 result，界面报「验证码没过」——看着像点歪了，其实是没带参数。 */
    var u = K.CAP_RES + '?callback=cx_captcha_function'
          + '&captchaId=' + encodeURIComponent(CAPTCHA_ID)
          + '&type=slide'
          + '&token=' + encodeURIComponent(c.token)
          + '&textClickArr=' + encodeURIComponent(arr)
          + '&coordinate=' + encodeURIComponent('[]')
          + '&runEnv=10'
          + '&version=' + CAPTCHA_VER
          + '&t=a'
          + '&iv=' + encodeURIComponent(c.iv)
          + '&_=' + Date.now();
    return http('GET', u, '', referer).then(function (r) {
      var j = json(r);
      /* 这个接口有时回 JSON、有时回 JSONP（取决于要不要 callback），两种都收 */
      if (!j) { try { j = stripJsonp(r && r.body); } catch (e) { j = null; } }
      if (!j) throw mk('验证码结果是空的', 'captcha');
      if (Number(j.error) === 1) throw mk(trim(String(j.msg || '')) || '验证码没过', 'captcha');
      if (!j.result) throw mk('验证码没过，再点一次试试', 'captcha');
      var ed = String(j.extraData || '');
      var v = '';
      try {
        var o = JSON.parse(ed.replace(/\\"/g, '"'));
        v = String(o.validate || '');
      } catch (e) { v = ''; }
      if (!v) {
        var m = ed.match(/"validate"\s*:\s*"([^"]+)"/);
        if (m) v = m[1];
      }
      if (!v) throw mk('验证码过了但没拿到凭据', 'captcha');
      return v;
    });
  }

  /* ==================================================================
   * 七、签一场（编排）
   * ================================================================== */

  function note(act, msg, kind) {
    S.notes.unshift({
      at: nowSec(),
      title: (act && act.course ? act.course + ' · ' : '') + ((act && act.title) || '签到'),
      msg: msg,
      kind: kind || 'info'
    });
    if (S.notes.length > 8) S.notes.length = 8;
  }

  /** 坐标：优先用户手填，其次服务端给的签到点。 */
  function locOf(act) {
    var lat = trim(S.inputs[act.id + ':lat']);
    var lng = trim(S.inputs[act.id + ':lng']);
    var addr = trim(S.inputs[act.id + ':addr']);
    if (lat && lng) {
      /* 填反了就换过来（见 normLatLng 的注释）；真的不合法就返回 null，
         让 submitAll 报「坐标不合法」而不是发一个必然失败的数字出去。 */
      var p = normLatLng(lat, lng);
      if (!p) return null;
      act.swapped = p.swapped;
      return { lat: p.lat, lng: p.lng, address: addr || '东油通' };
    }
    if (act.pointLat && act.pointLng) {
      var q = normLatLng(act.pointLat, act.pointLng);
      if (!q) return null;
      return { lat: q.lat, lng: q.lng, address: addr || '签到点' };
    }
    return null;
  }

  /** 预检 URL（同时是提交时的 Referer —— 参考实现的 getOriginPreSignUrl）。 */
  function preSignUrlOf(act, who) {
    var w = who || S.who || {};
    return urlOf(K.PERSIGN, [
      ['courseId', act.courseId], ['classId', act.classId],
      ['activePrimaryId', act.id], ['general', '1'], ['sys', '1'], ['ls', '1'],
      ['appType', '15'], ['uid', w.puid], ['isTeacherViewOpen', '0']
    ]);
  }

  /**
   * 账号 → 「我是谁」。
   *
   * 主账号的身份来自 localStorage 的缓存（那是「学习」页登进来的那个，
   * 项目里没有第二份来源）；其它账号的身份在它们的记录里。
   */
  function whoOf(acct) {
    if (!acct) return null;
    // 身份只认这条账号记录自己。以前 `_main` 会去读「学习」页的缓存
    // （loadWho）—— 现在不行了：`_main` 的 cookie 是「拷的那一刻」那个人的，
    // 用户之后在「学习」页换了号，缓存就变成另一个人，而 cookie 还是旧的。
    // uid 参数报新人、会话是旧人，服务端只会给一个含糊的失败。
    if (!acct.puid) return null;
    return {
      puid: String(acct.puid),
      name: acct.name || '我',
      fid: acct.fid || '',
      uname: acct.uname || '',
      clientId: acct.clientId || '',
      at: Number(acct.at) || 0
    };
  }

  /** 一次签到的完整流程。
   *  opt: {code, qr, tight, retryLoc, validate, face, objectId, enc2, faceFail, faceFailCode} */
  function signOne(act, opt) {
    opt = opt || {};
    if (S.busy) return Promise.resolve();

    var acct = curAcct();
    if (!acct) { showToast('先在「账号」里加一个账号'); return Promise.resolve(); }

    var who = whoOf(acct);
    if (!who) {
      showToast(acct.id === MAIN_ID ? '主账号还没取到身份 —— 点「取身份」' : '这个账号缺身份，重新登录一次');
      return Promise.resolve();
    }

    var refererUrl = preSignUrlOf(act, who);

    S.busy = true;
    S.wait = null;
    S.cap = null;
    S.scanMsg = '正在签「' + act.title + '」…';
    paint();

    function fail(e) {
      note(act, msgOf(e), 'err');
      S.busy = false;
      S.wait = null;
      S.cap = null;
      S.scanMsg = '';
      paint();
    }

    /* 位置撞范围后 / 滑块点完 / 照片选完之后的重试：这一趟**不重走预检**。
       预检是三次请求（preSign + analysis + analysis2），为了把一个坐标挪
       一厘米再花三次请求不值，而且连着两轮预检在服务端看来就是脚本。 */
    if ((opt.retryLoc || opt.skipPre) && act.info) {
      return withAcct(acct, function () {
        return stage(act, who, act.info, opt, refererUrl);
      }).catch(fail);
    }

    /* ① 预检（403 说明这个账号的 cookie 过期了：用它自己存下来的账号密码
          在这里重登一次 —— 注意是**签到罐子**里重登，不是 N.relink()：
          那条走的是「学习」页那个账号的凭据和罐子，登进来的是别人。） */
    return withAcct(acct, function () {
      return verifyJar(who).then(function () {
        return preSign(act, who).then(function (pre) {
          if (pre.code !== 403) return pre;
          return reLogin(acct).then(function (ok) {
            if (!ok) throw mk('这个账号的登录态过期了 —— 在「账号」里重新登录一次', 'auth');
            return preSign(act, who);
          }).then(function (again) {
            if (again.code === 403) {
              throw mk('重登之后还是不给签 —— 在「账号」里重新登录一次', 'auth');
            }
            return again;
          });
        });
      }).then(function (pre) {
        if (pre.code === 'noaccess') {
          throw mk('这场签到不属于这个账号（不在这个班，或者学校对不上）', 'deny');
        }
        if (pre.code === 'expired') throw mk('这场已经截止了（服务端说「下次早点哦」）', 'expired');
        if (pre.code === 'signed') {
          note(act, '这个账号其实已经签过了。', 'ok');
          return null;
        }
        return signInfo(act.id).then(function (info) {
          act.info = info;              // 留着给「位置差一点」的重试直接用
          return stage(act, who, info, opt, refererUrl);
        });
      });
    }).catch(fail);
  }

  /**
   * ② 这一步要不要人参与。
   *
   *   滑块 → 拉一张拼图，等人点（服务端点选坐标，不是拖动）；
   *   拍照 → 等人选一张图；
   *   人脸 → 账号里有照片就自己换 enc，不用人管；
   *   都不是 → 直接拼参数提交。
   *
   * 「要人等」时这里把 busy 放掉、把 wait 挂上，然后**正常返回** ——
   * 罐子要还给主账号，不能挂着等用户点（可能等好几分钟）。
   */
  function stage(act, who, info, carry, refererUrl) {
    carry = carry || {};
    var acct = curAcct();

    /* ⓪ 人脸：本项目不做人脸识别。
     *
     *   实测依据（_diag/live10.mjs ~ live15.mjs，真账号真活动）：
     *     · check-face-result 对「照片 objectId + 4 字段 faceResult」一律
     *       回 {"status":0,"code":"CFR007"}；
     *     · 带上用真 clientId 解出的 cxcid 和现算的 md5 signToken，一样 CFR007；
     *     · 换 activeId=parentid / 加 courseId+classId / 换 UA / 换域，全都 CFR007；
     *     · 这一场的 preSign 原文只认原生回调 CLIENT_FACE_RECOGNITION_BLINK 给的
     *       sessionId / SenseDetectionStatus / recogType，页面里 oldObjectId、
     *       replacePhoto 命中 0 次 —— 没有「用现成照片」的分支。
     *   也就是说这条路不是「参数没拼对」，是这条路本身走不通（CFR007 只在
     *   服务端有真活体会话时才放行）。与其让人过完滑块再看到「换 enc 失败」，
     *   不如在门口就说清楚：回学习通签。
     */
    if (Number(info.openCheckFaceFlag) === 1) {
      var fe = mk('这场要人脸识别 —— 本项目不做人脸，回学习通签吧', 'faceoff');
      fe.needFace = true;
      throw fe;
    }

    /* ① 滑块 */
    if (Number(info.ifNeedVCode) === 1 && !carry.validate) {
      S.busy = false;
      S.wait = { aid: act.id, kind: 'captcha' };
      S.scanMsg = '';
      paint();
      return startCaptcha(act, who).then(function () { return { wait: 'captcha' }; });
    }

    return Promise.resolve().then(function () {
      /* ③ 拍照。参考实现里 otherId="0" 有**两种签法**（PhotoSignScreen 那个
         开关）：`signByImage(objectId)` 带图、`signByClick()` 不带图直接签。
         对应到这儿：carry.click 为真就走「点击签到」，否则才等人选图。
         服务端有 `ifphoto == 1` 表示「必须拍照」，那种场次点签会回
         「请先拍照」—— 界面上照旧给两颗按钮，让服务端说话，别替它猜。 */
      if (act.kind === 'photo' && !carry.objectId && !carry.click) {
        S.busy = false;
        S.wait = { aid: act.id, kind: 'photo', need: Number(info.ifphoto) === 1 };
        S.scanMsg = '';
        paint();
        return { wait: 'photo' };
      }
      return submitAll(act, who, info, carry, refererUrl);
    });
  }

  /** 拉滑块拼图（图是 base64，直接当 dataURL 显示）。 */
  function startCaptcha(act, who) {
    var ref = preSignUrlOf(act, who);
    return captchaConf().then(function (t) {
      return captchaImage(t, ref).then(function (c) {
        S.cap = {
          aid: act.id,
          token: c.token,
          iv: c.iv,
          t: c.t,
          img: c.isUrl ? c.shade : ('data:image/png;base64,' + c.shade),
          /* 缺口块同样可能是地址或 base64 —— 服务端两种都回过（2026-12-07 实测
             拿到的是 https://captcha-b.chaoxing.com/slide/small/<hex>.jpg）。 */
          cut: c.cutout
            ? (/^https?:\/\//i.test(c.cutout) ? c.cutout : 'data:image/png;base64,' + c.cutout)
            : '',
          x: 0,
          hit: null,   /* 缺口块左边缘，原图像素坐标；null = 还没点 */
          w: 0
        };
        /* 点选坐标是相对**原图**的像素，不是屏幕像素 —— 量一下原图宽度 */
        var im = new Image();
        im.onload = function () {
          if (S.cap) { S.cap.w = im.naturalWidth || im.width; paint(); }
        };
        im.src = S.cap.img;
        paint();
      });
    });
  }

  /** ③ 按类型拼参数 + 提交（参数顺序逐条照抄参考仓库的五个 Signer）。 */
  function submitAll(act, who, info, carry, refererUrl) {
    carry = carry || {};
    var acct = curAcct();

    var needLoc = Number(info.ifopenAddress) === 1;
    if (needLoc) {
      act.pointLat = info.locationLatitude;
      act.pointLng = info.locationLongitude;
      act.pointRange = info.locationRange;
    }

    var loc = null;
    if (needLoc || act.kind === 'loc') {
      loc = locOf(act);
      if (!loc && act.kind === 'loc') {
        throw mk('这场要位置，但坐标还没有：学习通这次没给签到点，手填的也不合法（纬度 ±90 内、经度 ±180 内）—— 用「用当前位置」或「在地图上选」', 'loc');
      }
    }

    var dc = acctDeviceCode(acct);
    if (!dc) throw mk('这个账号的设备码取不到（签到用不了）', 'dev');

    /* 位置抖一下：同一个坐标每场都一模一样，比「在教室里」更像脚本。
       参考实现是 ±0.00005（约 5 米），撞过一次范围再收紧到 ±0.00001。 */
    var spread = carry.tight ? LOC_SPREAD_TIGHT : LOC_SPREAD;
    var pLat = loc ? (Number(loc.lat) + rand(spread)) : null;
    var pLng = loc ? (Number(loc.lng) + rand(spread)) : null;

    function locPairs(pairs, withLocation) {
      if (!loc) return pairs;
      if (withLocation) {
        pairs.push(['location', locJson(pLat, pLng, loc.address, false)]);
      }
      pairs.push(['locationResult', locJson(pLat, pLng, loc.address, true)]);
      return pairs;
    }

    /* 人脸那五个参数（顺序照抄 addFaceRecognitionParameter） */
    function facePairs(pairs, withCourseId) {
      if (!carry.face) return pairs;
      pairs.push(['currentFaceId', acct && acct.faceObjectId ? acct.faceObjectId : '']);
      pairs.push(['ifCFP', '0']);
      if (withCourseId) pairs.push(['courseId', act.courseId]);
      pairs.push(['faceEnc', carry.face.enc]);
      pairs.push(['faceCode', carry.face.code || '']);
      pairs.push(['faceFailConfirmed', carry.faceFail ? '1' : '0']);
      /* 重发时必须把上一次的失败码原样带回去 —— 参考实现只在这一步加它
         （ChaoxingSigner.kt:486-487），第一次不带。 */
      if (carry.faceFail && carry.faceFailCode) pairs.push(['faceFailCode', carry.faceFailCode]);
      return pairs;
    }

    var prep;

    if (act.kind === 'code') {
      var code = trim(carry.code || S.inputs[act.id + ':code']);
      if (!/^\d{3,6}$/.test(code)) throw mk('签到码是老师念的那串数字（3~6 位）', 'code');
      prep = checkCode(act.id, code).then(function (ok) {
        if (!ok) throw mk('这个签到码不对（老师可能又改了）', 'code');
        return code;
      });
    } else if (act.kind === 'gesture') {
      prep = gestureCode(act, who).then(function (g) {
        return checkCode(act.id, g).then(function (ok) {
          if (!ok) throw mk('手势码校验没过 —— 老师可能还没画完，等两秒再点一次', 'gesture');
          return g;
        });
      });
    } else if (act.kind === 'qr') {
      prep = Promise.resolve(parseQr(carry.qr || S.inputs[act.id + ':qr']))
        .then(function (qr) {
          return qrExpired(qr, act).then(function (dead) {
            if (dead === true) throw mk('这个二维码过期了 —— 让老师刷新一下再扫', 'qr');
            return qr;
          });
        });
    } else if (act.kind === 'photo') {
      prep = Promise.resolve(null);
    } else if (act.kind === 'loc') {
      prep = Promise.resolve(null);
    } else {
      throw mk('这一场的类型（otherId=' + (act.otherId || '空') + '）暂不支持', 'other');
    }

    return prep.then(function (extra) {
      var pairs = [];
      var lat = loc ? num6(pLat) : '-1';
      var lng = loc ? num6(pLng) : '-1';
      var fid = who.fid || act.fid || '';
      var validate = carry.validate || null;
      var enc2 = carry.enc2 || null;

      if (act.kind === 'loc') {
        /* 顺序照抄 ChaoxingLocationSigner.sign() */
        pairs.push(['name', who.name]);
        pairs.push(['address', loc.address]);
        pairs.push(['activeId', act.id]);
        pairs.push(['courseId', act.courseId]);
        pairs.push(['uid', who.puid]);
        pairs.push(['clientip', '']);
        pairs.push(['latitude', lat]);
        pairs.push(['longitude', lng]);
        pairs.push(['fid', fid]);
        pairs.push(['appType', '15']);
        pairs.push(['ifTiJiao', '1']);
        pairs.push(['validate', validate]);
        pairs.push(['deviceCode', dc]);
        pairs.push(['vpProbability', '-1']);
        pairs.push(['vpStrategy', '']);
        pairs.push(['enc2', enc2]);
        locPairs(pairs, false);      // 位置签到只带 locationResult（参考实现如此）
        facePairs(pairs, false);
      } else if (act.kind === 'code' || act.kind === 'gesture') {
        /* 顺序照抄 ChaoxingPasswordSigner / ChaoxingGestureSigner */
        pairs.push(['activeId', act.id]);
        pairs.push(['courseId', act.courseId]);
        pairs.push(['uid', who.puid]);
        pairs.push(['clientip', '']);
        pairs.push(['latitude', lat]);
        pairs.push(['longitude', lng]);
        pairs.push(['appType', '15']);
        pairs.push(['fid', fid]);
        pairs.push(['name', who.name]);
        pairs.push(['signCode', String(extra)]);
        pairs.push(['deviceCode', dc]);
        locPairs(pairs, true);
        pairs.push(['enc2', enc2]);
        pairs.push(['validate', validate]);
        facePairs(pairs, false);
      } else if (act.kind === 'qr') {
        /* 顺序照抄 ChaoxingQRCodeSigner.sign() */
        var qr = extra;
        if (qr.enc) pairs.push(['enc', qr.enc]);
        pairs.push(['name', who.name]);
        pairs.push(['activeId', qr.aid || act.id]);
        pairs.push(['uid', who.puid]);
        pairs.push(['clientip', '']);
        if (loc) pairs.push(['location', locJson(pLat, pLng, loc.address, false)]);
        pairs.push(['latitude', '-1']);
        pairs.push(['longitude', '-1']);
        pairs.push(['fid', fid]);
        pairs.push(['appType', '15']);
        pairs.push(['deviceCode', dc]);
        pairs.push(['vpProbability', '-1']);
        pairs.push(['vpStrategy', '']);
        pairs.push(['courseId', act.courseId]);
        pairs.push(['enc2', enc2]);
        pairs.push(['validate', validate]);
        if (loc) pairs.push(['locationResult', locJson(pLat, pLng, loc.address, true)]);
        facePairs(pairs, true);
      } else if (act.kind === 'photo') {
        /* 顺序照抄 ChaoxingPhotoSigner.addPhotoSignParameter。
           carry.click = 「点击签到」：参考实现的 signByClick() 就是**不带
           objectId** 的那一套（参数顺序与 signByImage 完全一样，只少一个），
           所以这里只需要把 oid 留空，别的不能动。 */
        var oid = carry.click ? '' : (carry.objectId || (acct && acct.faceObjectId) || '');
        pairs.push(['activeId', act.id]);
        pairs.push(['courseId', act.courseId]);
        pairs.push(['uid', who.puid]);
        pairs.push(['clientip', '']);
        pairs.push(['useragent', '']);
        pairs.push(['latitude', '-1']);
        pairs.push(['longitude', '-1']);
        pairs.push(['appType', '15']);
        pairs.push(['fid', fid]);
        if (oid) pairs.push(['objectId', oid]);
        pairs.push(['name', who.name]);
        pairs.push(['validate', validate]);
        pairs.push(['deviceCode', dc]);
        pairs.push(['enc2', enc2]);
        facePairs(pairs, true);
      }

      return submit(pairs, refererUrl).then(function (r) {
        return finish(act, r, who, info, carry, refererUrl);
      });
    });
  }

  /**
   * ④ 读结果。四种「再来一次」全在这里：
   *   位置差一点 → 收紧抖动重签；
   *   服务端要滑块 → 拉图给用户点，点完带着 validate 重签；
   *   人脸没过   → 带 faceFailConfirmed=1 重发一次；
   *   设备码撞了 → 给一颗按钮（不自动换：换码等于换手机）。
   */
  function finish(act, r, who, info, carry, refererUrl) {
    var res = judge(r.body);

    if (res.kind === 'loc' && !carry.tight && locOf(act)) {
      note(act, res.msg + '收紧坐标再试一次…', 'info');
      S.busy = false;
      return signOne(act, {
        code: carry.code, qr: carry.qr, tight: true, retryLoc: true,
        validate: carry.validate, face: carry.face, objectId: carry.objectId
      });
    }

    /* 提交时才说「要验证码」：拉一张新的拼图，等人点完再重签 */
    if (res.kind === 'captcha') {
      S.busy = false;
      S.wait = { aid: act.id, kind: 'captcha' };
      S.scanMsg = '';
      note(act, '服务端要滑块 —— 点一下图里的缺口', 'info');
      S.cap = null;
      paint();
      return startCaptcha(act, who).then(function () {
        /* `validate_` 后面那截是服务端给的新 enc2，重签时要一起带上 */
        if (S.cap && res.enc2) S.cap.enc2 = res.enc2;
        return null;
      });
    }

    /* 人脸没过：带 faceFailConfirmed=1 重发一次（参考实现也只重发一次） */
    if (res.kind === 'facefail' && !carry.faceFail) {
      note(act, '人脸没过（' + res.msg + '），用「已确认」再发一次…', 'info');
      S.busy = false;
      return signOne(act, {
        code: carry.code, qr: carry.qr, tight: carry.tight,
        validate: carry.validate, face: carry.face, objectId: carry.objectId,
        faceFail: true, faceFailCode: res.failCode || ''
      });
    }

    /* 服务端说「请先拍照」：说明这一场必须带图。把选择框重新挂回去，
       别只留一行红字让用户自己猜（参考实现是靠 ifphoto==1 事先拦下的，
       但有的学校这个字段不填，只有提交时才告诉你）。 */
    if (res.kind === 'photo' && !carry.objectId) {
      note(act, res.msg, 'info');
      S.busy = false;
      S.wait = { aid: act.id, kind: 'photo', need: true };
      S.scanMsg = '';
      paint();
      return null;
    }

    if (res.kind === 'device') S.deviceHit = act.id;

    note(act, res.msg, res.ok ? 'ok' : 'err');
    S.busy = false;
    S.wait = null;
    S.cap = null;
    S.scanMsg = '';
    if (res.ok) S.faceMsg = '';
    paint();

    /* 「您已签到过了」也是一种答案：不删条目，把它标成已签 ——
       删掉反而让人以为这一场不存在（列表是「这门课有什么」的镜子）。 */
    if (res.ok && res.kind === 'signed') {
      act.signed = true;
      if (S.signOut && S.signOut.id === act.id) S.signOut = null;
    }

    if (res.ok && res.kind === 'ok') {
      /* 签上了：把这一条从列表里去掉，别让人再点第二次。 */
      S.acts = S.acts.filter(function (x) { return x.id !== act.id; });
      /* 刚签的这条如果就是「去签退」那一下，卡片该收了 */
      if (S.signOut && S.signOut.id === act.id) S.signOut = null;
      /* 顺手看一眼老师有没有发签退（参考实现的 SignOutRedirectTips 就是干这个的） */
      else rememberSignOut(act, info);
      paint();
      showToast('签上了');
    }
    return null;
  }

  /**
   * 签完之后要不要提示「去签退」。
   *
   * 参考实现判定三态（`SignOutRedirectTips` + `SignRedirectStatus`）：
   *   signInId 存在          → 这条本身就是签退活动，指向主签到；
   *   signOutId 存在         → 签退已发布，点一下把 signOutId 当 activeId 重签；
   *   只有 signOutPublishTime → 已排期未发布，按钮 disabled + 「将在 … 发布」；
   *   signOutPublishTimeStamp == 4999（`NO_SIGN_OFF_EVENT`）→ 压根没有签退。
   *
   * 这里只做「有就提示」，不自动去签 —— 签退是另一个动作，替人做等于又替他按一次。
   */
  function rememberSignOut(act, info) {
    if (!info || !act) return;
    var raw = trim(info.signOutPublishTimeStamp);
    if (raw === '4999') { S.signOut = null; return; }
    var sid = trim(info.signOutId);
    if (sid && sid !== '0') {
      S.signOut = {
        aid: act.id, id: sid, course: act.course, courseId: act.courseId,
        classId: act.classId, fid: act.fid, title: act.title, at: nowSec(), publish: 0
      };
      return;
    }
    /* 只有发布时间：老师排了签退但还没到点。时间戳按位数猜单位（各家不一）。 */
    var pub = Number(raw) || 0;
    if (pub > 0) {
      if (pub > 1e12) pub = Math.floor(pub / 1000);
      if (pub > nowSec()) {
        S.signOut = {
          aid: act.id, id: '', course: act.course, courseId: act.courseId,
          classId: act.classId, fid: act.fid, title: act.title, at: nowSec(), publish: pub
        };
        return;
      }
    }
    S.signOut = null;
  }

  /** 签退卡：有就画，画在列表下面、结果上面。 */
  function renderSignOut() {
    var s = S.signOut;
    if (!s) return '';
    var h = ['<div class="cxm-card">'];
    h.push('<div class="cxm-act-h"><div class="cxm-act-t">' +
           '<div class="cxm-act-name">' + esc(s.course ? s.course + ' · ' : '') + '签退</div>' +
           '<div class="cxm-act-meta">' + esc(s.publish ? '已排期，还没到时间' : '已发布，可以签') + '</div>' +
           '</div><span class="cxm-chip">签退</span></div>');
    if (s.publish) {
      var t = new Date(s.publish * 1000);
      h.push('<div class="cxm-tip">老师发了签退，还没到发布时间（' +
             esc(patch2(t.getHours()) + ':' + patch2(t.getMinutes())) +
             '）。到点了再点一次「刷新列表」。</div>');
    } else {
      h.push('<div class="cxm-tip">「' + esc(s.title || '') +
             '」签完之后还发了签退。签退要单独点一下 —— ' +
             '点这一下会把签退加成列表里的一条（它可能是签到码、位置或二维码），' +
             '在那边按你平时签到的样子签。</div>');
      h.push('<div class="cxm-btns"><button class="cxm-btn primary" data-cx="signout"' +
             (S.busy ? ' disabled' : '') + '>把签退加到列表</button></div>');
    }
    h.push('</div>');
    return h.join('');
  }

  /* ==================================================================
   * 八、界面
   * ================================================================== */

  function showToast(msg) {
    try {
      if (typeof window.toast === 'function') { window.toast(msg); return; }
    } catch (e) { /* 掉到下面用 alert 之外的兜底 */ }
    S.scanMsg = msg;
    paint();
  }

  var CSS = [
    /* 面板 */
    /* 🔴 模块自己的两级文字色，不复用全局 --sub / --faint。
       全局那两档是按「白卡片」调的，而这个面板底下有 #E1E2E3 / #D9DADB 这种
       更暗的层（账号条、按钮 ghost 底），同一个 --sub 在上面只有 3.5:1。
       这里按最暗的底挑：#455068 在 #D9DADB 上 5.77:1，#3f4c62 在 #E1E2E3 上 6.69:1。 */
    '.cxm-mask{--cxm-sub:#455068;--cxm-faint:#3f4c62;',
    'position:fixed;inset:0;z-index:45;display:flex;align-items:flex-end;',
    'justify-content:center;background:rgba(8,16,30,.42);overscroll-behavior:contain;',
    '-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);}',
    '.cxm-mask[hidden]{display:none}',
    '.cxm-panel{width:100%;max-width:560px;max-height:82%;display:flex;flex-direction:column;',
    'background:var(--card);border-radius:var(--r-sheet) var(--r-sheet) 0 0;',
    'box-shadow:var(--shadow-raise);overflow:hidden}',
    '.cxm-grab{flex:none;width:36px;height:4px;border-radius:999px;background:var(--line-strong);',
    'margin:8px auto 6px}',
    '.cxm-head{flex:none;display:flex;align-items:flex-start;gap:10px;padding:0 16px 10px}',
    '.cxm-htext{min-width:0;flex:1}',
    '.cxm-title{font-size:17px;font-weight:600;color:var(--text);line-height:1.4}',
    '.cxm-badge{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:999px;',
    'font-size:11px;font-weight:600;color:var(--accent);background:var(--active);vertical-align:2px}',
    '.cxm-sub{font-size:13px;color:var(--cxm-sub);margin-top:2px;line-height:1.45;overflow-wrap:anywhere}',
    '.cxm-x{flex:none;width:44px;height:44px;margin:-6px -8px 0 0;border:0;background:transparent;',
    'color:var(--cxm-sub);font-size:17px;border-radius:50%}',
    '.cxm-x:active{background:var(--fill)}',
    '.cxm-body{flex:1;min-height:0;overflow-y:auto;padding:0 16px calc(18px + env(safe-area-inset-bottom));',
    '-webkit-overflow-scrolling:touch;overscroll-behavior:contain}',

    /* 卡片 / 行 */
    '.cxm-card{background:var(--row-bg);border-radius:var(--r-ctl);padding:10px 12px;margin:0 0 10px}',
    '.cxm-row{display:flex;align-items:center;gap:8px}',
    '.cxm-act{background:var(--card-grad);border:1px solid var(--card-line);border-radius:var(--r-ctl);',
    'margin:0 0 8px;overflow:hidden}',
    '.cxm-act-h{display:flex;align-items:center;gap:8px;padding:12px;cursor:pointer}',
    '.cxm-act-t{flex:1;min-width:0}',
    '.cxm-act-name{font-size:15px;color:var(--text);line-height:1.35;overflow-wrap:anywhere}',
    '.cxm-act-meta{font-size:12px;color:var(--cxm-sub);margin-top:2px;line-height:1.4;overflow-wrap:anywhere}',
    '.cxm-chip{flex:none;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;',
    'color:var(--accent);background:var(--active)}',
    '.cxm-chip.warn{color:#9a3a19;background:rgba(214,88,44,.14)}',
    /* 已签：绿。和 warn 的橙区分开 —— 一个是「注意」，一个是「成了」 */
    '.cxm-chip.ok{color:#146039;background:rgba(28,122,74,.13)}',
    '.cxm-act-b{padding:0 12px 12px;border-top:1px solid var(--rule)}',
    '.cxm-tip{font-size:13px;color:var(--cxm-sub);line-height:1.5;margin:10px 0}',
    '.cxm-f{display:flex;align-items:center;gap:8px;margin:8px 0}',
    '.cxm-f label{flex:none;width:52px;font-size:13px;color:var(--cxm-sub)}',
    '.cxm-in{flex:1;min-width:0;height:44px;padding:0 10px;border:1px solid var(--line-strong);',
    'border-radius:var(--r-ctl);background:var(--bg);color:var(--text);font-size:14px;font-family:inherit}',
    '.cxm-in:focus{outline:none;border-color:var(--accent)}',
    '.cxm-btns{display:flex;gap:8px;margin-top:10px}',
    '.cxm-btn{flex:1;height:44px;border:0;border-radius:var(--r-ctl);font-size:14.5px;font-weight:600;',
    'font-family:inherit;background:var(--fill);color:var(--text)}',
    '.cxm-btn:active{opacity:.72}',
    '.cxm-btn.primary{background:var(--accent-grad);color:#fff;box-shadow:var(--accent-glow)}',
    '.cxm-btn.ghost{flex:none;padding:0 14px;background:transparent;color:var(--accent);',
    'border:1px solid var(--line-strong)}',
    /* 账号条那颗「账号」：不许比 44 矮（项目里 .sheet-x / .sheet-input 都是 44） */
    '.cxm-btn-sm{height:44px;padding:0 14px}',
    '.cxm-btn[disabled]{opacity:.42}',

    /* 选位置（位置签到那一档）。药丸按钮，一行放两三个，
       点一下就把坐标填进去 —— 比让人对着 10 位数字敲一遍靠谱。 */
    '.cxm-crumb{display:flex;align-items:center;gap:8px;margin:0 0 10px}',
    '.cxm-crumb span{font-size:13px;color:var(--cxm-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.cxm-spots{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 2px}',
    '.cxm-spot{flex:none;height:44px;padding:0 14px;border-radius:999px;font-size:13px;',
    'font-family:inherit;color:var(--text);background:var(--row-bg);border:1px solid var(--line-strong)}',
    '.cxm-spot.on{color:#fff;background:var(--accent-grad);border-color:transparent}',
    '.cxm-tip.warn{color:#9a3a19}',

    /* 结果 */
    '.cxm-note{display:flex;gap:8px;padding:8px 0;border-bottom:1px solid var(--rule);font-size:13px;',
    'color:var(--cxm-sub);line-height:1.5}',
    '.cxm-note:last-child{border-bottom:0}',
    '.cxm-note b{flex:none;font-weight:600;color:var(--text)}',
    /* 这两个颜色是量过的：在 --row-bg（浅灰 #D8DADC 一带）上要 ≥ 4.5:1。
       原来的 #1c7a4a / #b4441f 只有 3.8:1 / 4.0:1 —— 13px 的小字不够看。 */
    '.cxm-note.ok b{color:#146039}',
    '.cxm-note.err b{color:#9a3a19}',
    '.cxm-empty{padding:26px 0;text-align:center;color:var(--cxm-faint);font-size:13px;line-height:1.6}',

    /* 扫码（自带一层，别动 app.js 那个 #wtScan —— 它按 mode 分流结果） */
    '.cxm-scan{position:fixed;inset:0;z-index:75;background:#000;display:flex;',
    'flex-direction:column;align-items:center;justify-content:center;gap:12px}',
    '.cxm-scan[hidden]{display:none}',
    '.cxm-scan video{width:100%;max-height:72%;object-fit:cover}',
    '.cxm-scan p{color:#fff;font-size:13px;margin:0 18px;text-align:center;line-height:1.5}',
    '.cxm-scan button{height:44px;padding:0 18px;border:0;border-radius:var(--r-ctl);',
    'background:rgba(255,255,255,.16);color:#fff;font-size:15px;font-family:inherit}',

    /* 账号条（签到面板顶部那一行） */
    '.cxm-acct{display:flex;align-items:center;gap:8px;padding:10px 12px;margin:2px 0 12px;',
    'background:var(--row-bg);border-radius:var(--r-ctl);font-size:13px;color:var(--cxm-sub);line-height:1.5}',
    '.cxm-acct b{flex:none;font-weight:600;color:var(--text)}',
    '.cxm-acct .cxm-aw{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',

    /* 滑块：图给人看，人点缺口（不搬模型） */
    '.cxm-cap{position:relative;margin:10px 0;border-radius:var(--r-ctl);overflow:hidden;',
    'background:var(--fill);line-height:0}',
    '.cxm-cap img{display:block;width:100%;height:auto;-webkit-user-select:none;user-select:none}',
    '.cxm-cap .cxm-capx{position:absolute;top:0;bottom:0;width:2px;background:var(--accent);',
    'box-shadow:0 0 6px var(--accent-glow)}',
    '.cxm-cap.tap{outline:2px solid var(--accent)}',
    /* 缺口那一块：跟着手指摆，靠它把「左边缘」对进缺口里。
       只给人看，不接事件（点了要落到下面那张大图上）。 */
    '.cxm-cap .cxm-capc{position:absolute;top:0;height:100%;width:auto;pointer-events:none;',
    'filter:drop-shadow(0 0 2px rgba(0,0,0,.45))}',

    /* 照片选择 */
    '.cxm-photo{display:flex;gap:10px;align-items:center;margin:10px 0}',
    '.cxm-photo img{width:60px;height:60px;border-radius:10px;object-fit:cover;background:var(--fill)}',
    /* 人脸备选：一排小图，点哪张就切到哪张。带「在用」的那张有边框。 */
    '.cxm-faces{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 4px}',
    '.cxm-face{width:60px;margin:0;padding:4px;border:1px solid var(--card-line);',
    'border-radius:10px;background:var(--fill);display:flex;flex-direction:column;',
    'align-items:center;gap:4px;cursor:pointer;font:inherit;color:inherit}',
    '.cxm-face.on{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-glow)}',
    '.cxm-face img{width:48px;height:48px;object-fit:cover;border-radius:6px;display:block;background:var(--fill)}',
    '.cxm-face .cxm-faceno{width:48px;height:48px;border-radius:6px;display:flex;',
    'align-items:center;justify-content:center;font-size:11px;color:var(--cxm-faint);',
    'background:rgba(0,0,0,.05)}',
    '.cxm-face b{font-size:11px;font-weight:600;color:var(--cxm-sub);line-height:1.2;white-space:nowrap}',
    '.cxm-face.on b{color:var(--accent)}',
    '.cxm-phono{width:60px;height:60px;border-radius:10px;background:var(--fill);' +
    'display:flex;align-items:center;justify-content:center;text-align:center;' +
    'font-size:11px;line-height:1.25;color:var(--cxm-faint);padding:4px;box-sizing:border-box}',

    /* ---- 独立账号管理页（整页，不是面板里的一块） ---- */
    '.cxm-pg{--cxm-sub:#455068;--cxm-faint:#3f4c62;',
    'position:fixed;inset:0;z-index:46;background:var(--bg);display:flex;flex-direction:column}',
    '.cxm-pg[hidden]{display:none}',
    '.cxm-pghead{flex:none;display:flex;align-items:center;gap:10px;padding:12px 14px;',
    'padding-top:calc(12px + env(safe-area-inset-top));border-bottom:1px solid var(--rule)}',
    '.cxm-pghead .cxm-title{flex:1;font-size:17px}',
    '.cxm-pgt{flex:none;height:44px;min-width:44px;padding:0 12px;border:0;border-radius:var(--r-ctl);',
    'background:var(--fill);color:var(--accent);font-size:13px;font-family:inherit}',
    '.cxm-pgbody{flex:1;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;',
    'overscroll-behavior:contain;padding:12px 14px calc(20px + env(safe-area-inset-bottom))}',
    '.cxm-arow{background:var(--card-grad);border:1px solid var(--card-line);border-radius:var(--r-ctl);',
    'padding:12px;margin:0 0 10px}',
    '.cxm-arow.on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent-glow)}',
    '.cxm-ah{display:flex;align-items:center;gap:8px}',
    '.cxm-aname{flex:1;min-width:0;font-size:15px;color:var(--text);overflow:hidden;',
    'text-overflow:ellipsis;white-space:nowrap}',
    '.cxm-ameta{font-size:12px;color:var(--cxm-faint);margin-top:2px;line-height:1.5}',
    '.cxm-tag{flex:none;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:600;',
    'background:var(--fill);color:var(--cxm-sub)}',
    '.cxm-tag.on{background:var(--accent);color:#fff}',
    '.cxm-kv{display:flex;gap:8px;align-items:baseline;font-size:12px;color:var(--cxm-sub);',
    'line-height:1.6;margin-top:8px;word-break:break-all}',
    '.cxm-kv i{flex:none;font-style:normal;color:var(--cxm-faint)}',
    '.cxm-sep{height:1px;background:var(--rule);margin:12px 0}',
    '.cxm-ahint{font-size:12px;color:var(--cxm-faint);line-height:1.55;margin-top:8px}',

    /* ---- 地图选点（整层，盖在面板上、扫码层之下） ---- */
    '.cxm-map{position:fixed;inset:0;z-index:74;background:#e9e6df;display:flex;',
    'flex-direction:column;touch-action:none;overflow:hidden}',
    '.cxm-map[hidden]{display:none}',
    '.cxm-mapview{position:relative;flex:1;min-height:0;overflow:hidden;background:#e9e6df}',
    '.cxm-mapview img{position:absolute;width:256px;height:256px;',
    '-webkit-user-drag:none;user-select:none;pointer-events:none}',
    '.cxm-cross{position:absolute;left:50%;top:50%;width:22px;height:22px;margin:-11px 0 0 -11px;',
    'pointer-events:none}',
    '.cxm-cross:before,.cxm-cross:after{content:"";position:absolute;background:#d6582c;',
    'box-shadow:0 0 3px rgba(0,0,0,.5)}',
    '.cxm-cross:before{left:10px;top:0;width:2px;height:22px}',
    '.cxm-cross:after{left:0;top:10px;width:22px;height:2px}',
    '.cxm-mapbar{flex:none;display:flex;align-items:center;gap:8px;padding:10px 12px;',
    'padding-top:calc(10px + env(safe-area-inset-top));background:var(--bg);',
    'border-bottom:1px solid var(--rule)}',
    '.cxm-mapbar .cxm-title{flex:1;min-width:0;font-size:15px}',
    '.cxm-mapfoot{flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 12px;',
    'padding-bottom:calc(18px + env(safe-area-inset-bottom));background:var(--bg);',
    'border-top:1px solid var(--rule)}',
    '.cxm-mapfoot .cxm-co{font-size:12px;color:var(--cxm-sub);line-height:1.45}',
    '.cxm-mapfoot .cxm-btns{margin:0}'
  ].join('');

  var D = null;      // 缓存的 DOM 引用

  function injectCss() {
    if (document.getElementById('cxmCss')) return;
    var st = document.createElement('style');
    st.id = 'cxmCss';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function ensureDom() {
    if (D) return D;
    injectCss();

    var mask = document.createElement('div');
    mask.className = 'cxm-mask';
    mask.id = 'cxmMask';
    mask.hidden = true;
    mask.innerHTML =
      '<div class="cxm-panel" role="dialog" aria-modal="true" aria-label="学习通签到">' +
        '<div class="cxm-grab"></div>' +
        '<div class="cxm-head">' +
          '<div class="cxm-htext">' +
            '<div class="cxm-title">签到<span class="cxm-badge">本地 ' + MOD + '</span></div>' +
            '<div class="cxm-sub" id="cxmSub">…</div>' +
          '</div>' +
          '<button class="cxm-x" id="cxmX" aria-label="关闭">✕</button>' +
        '</div>' +
        '<div class="cxm-body" id="cxmBody"></div>' +
      '</div>';

    var scan = document.createElement('div');
    scan.className = 'cxm-scan';
    scan.id = 'cxmScan';
    scan.hidden = true;
    scan.innerHTML =
      '<video id="cxmV" playsinline muted autoplay></video>' +
      '<p id="cxmScanTip">把老师那个二维码放进画面</p>' +
      '<button id="cxmScanX">取消</button>';

    /* 账号管理是**独立整页**：盖住整个屏幕（含面板），自己在最上面一层。
       为什么不做成面板里的抽屉 —— 抽屉一盖上，人就会以为「签到页面里也能管账号」，
       而这里的每个动作（登录、换设备码、换人脸照片）都会动 cookie 罐子，
       跟「我正在签的这一下」搅在一起最容易签成别人的名字。 */
    var pg = document.createElement('div');
    pg.className = 'cxm-pg';
    pg.id = 'cxmPg';
    pg.hidden = true;
    pg.innerHTML =
      '<div class="cxm-pghead">' +
        '<button class="cxm-pgt" id="cxmPgBack">返回</button>' +
        '<div class="cxm-title" id="cxmPgTitle">账号</div>' +
      '</div>' +
      '<div class="cxm-pgbody" id="cxmPgBody"></div>';

    /* 地图选点：整层，盖住面板、在扫码层之下（扫码时不该被地图压住）。 */
    var map = document.createElement('div');
    map.className = 'cxm-map';
    map.id = 'cxmMap';
    map.hidden = true;
    map.innerHTML =
      '<div class="cxm-mapbar">' +
        '<button class="cxm-pgt" id="cxmMapX">返回</button>' +
        '<div class="cxm-title">选个位置</div>' +
        '<button class="cxm-pgt" id="cxmMapIn">＋</button>' +
        '<button class="cxm-pgt" id="cxmMapOut">－</button>' +
      '</div>' +
      '<div class="cxm-mapview" id="cxmMapView"></div>' +
      '<div class="cxm-mapfoot">' +
        '<div class="cxm-co" id="cxmMapCo"></div>' +
        '<div class="cxm-btns">' +
          '<button class="cxm-btn ghost" id="cxmMapHere">用当前位置</button>' +
          '<button class="cxm-btn primary" id="cxmMapUse">用这里</button>' +
        '</div>' +
      '</div>';

    document.body.appendChild(mask);
    document.body.appendChild(scan);
    document.body.appendChild(pg);
    document.body.appendChild(map);

    D = {
      mask: mask,
      body: mask.querySelector('#cxmBody'),
      sub: mask.querySelector('#cxmSub'),
      scan: scan,
      video: scan.querySelector('#cxmV'),
      scanTip: scan.querySelector('#cxmScanTip'),
      pg: pg,
      pgBody: pg.querySelector('#cxmPgBody'),
      pgTitle: pg.querySelector('#cxmPgTitle'),
      map: map,
      mapView: map.querySelector('#cxmMapView'),
      mapCo: map.querySelector('#cxmMapCo')
    };

    mask.querySelector('#cxmX').addEventListener('click', close);
    mask.addEventListener('click', function (ev) {
      if (ev.target === mask) close();          // 点空白处退出
    });
    D.body.addEventListener('click', onBodyClick);
    D.body.addEventListener('input', onBodyInput);
    /* 这一个整页容器现在装两页：账号、地址库。返回键按当前页分流。 */
    pg.querySelector('#cxmPgBack').addEventListener('click', pgBack);
    D.pgBody.addEventListener('click', onAcctClick);
    D.pgBody.addEventListener('input', onAcctInput);
    D.pgBody.addEventListener('click', onSpotClick);
    D.pgBody.addEventListener('input', onSpotInput);
    scan.querySelector('#cxmScanX').addEventListener('click', function () { scanStop(); });

    map.querySelector('#cxmMapX').addEventListener('click', mapClose);
    map.querySelector('#cxmMapIn').addEventListener('click', function () { mapZoom(1); });
    map.querySelector('#cxmMapOut').addEventListener('click', function () { mapZoom(-1); });
    map.querySelector('#cxmMapUse').addEventListener('click', mapUseHere);
    map.querySelector('#cxmMapHere').addEventListener('click', mapHere);
    mapBindDrag();
    return D;
  }

  /* ---------------------------------------------------------------- 渲染 */

  function whoLine() {
    var a = curAcct();
    if (!a) return '账号：还没加（点右边「管理」）';
    var t = S.who || whoOf(a);
    var head = a.name || a.phone || '账号';
    if (!t || !t.puid) return '账号：' + head + ' · 还没取身份';
    /* 名字只写一遍：账号名和身份名通常一样，写两遍像手滑 */
    var extra = (t.name && t.name !== head) ? ' · ' + t.name : '';
    return '账号：' + head + extra + ' · puid ' + t.puid + (t.fid ? ' · 学校 ' + t.fid : '');
  }

  /** 展开条目里那块「等一下」的区域：滑块图 / 选照片 / 纯提示。 */
  function waitBox(act) {
    var w = S.wait;
    if (!w || w.aid !== act.id) return '';
    var h = [];
    if (w.kind === 'captcha') {
      var c = S.cap;
      var cwid = (c && c.w) || 320;
      /* 这里原来写的是「点图里缺口的位置」，点击值直接减 8 就交上去。
         实测（先用模板匹配求出缺口真实左边缘，再逐个试）服务端认的是缺口
         左边缘再往左 8 像素；而用户照字面「点缺口」点的是中间，差半个缺口
         宽，必然判错，还白烧掉一个 token（一图一 token，错了就得重拉）。
         所以改成参考实现那套：把缺口那一块画出来，让人把它的左边缘对进缺口，
         对准了点「就这里」。看得见的东西才对准得了。 */
      h.push('<div class="cxm-tip">' + esc(w.msg ||
        '点一下图里缺口的位置：这一块会出现在你点的地方，左右微调把它对进缺口，再点「就这里」') + '</div>');
      if (c && c.img) {
        var piece = '';
        if (c.hit != null && c.cut) {
          /* height:100% + width:auto 让它按原图比例缩，不跟容器拉伸。
             c.hit 是这一块的左边缘（原图像素），提交时再减 8。 */
          piece = '<img class="cxm-capc" src="' + esc(c.cut) + '" alt="" style="left:' +
                  (c.hit / cwid * 100) + '%">';
        }
        h.push('<div class="cxm-cap tap" data-cx="caphit" data-aid="' + esc(act.id) + '">' +
               '<img src="' + esc(c.img) + '" alt="滑块图">' + piece + '</div>');
        if (c.hit != null) {
          h.push('<div class="cxm-btns">' +
                 '<button class="cxm-btn ghost" data-cx="capn" data-aid="' + esc(act.id) + '" data-d="-4">← 一点</button>' +
                 '<button class="cxm-btn ghost" data-cx="capn" data-aid="' + esc(act.id) + '" data-d="4">一点 →</button>' +
                 '<button class="cxm-btn primary" data-cx="capgo" data-aid="' + esc(act.id) + '">就这里</button>' +
                 '</div>');
        }
      } else {
        h.push('<div class="cxm-tip" style="color:var(--cxm-faint)">正在取图…</div>');
      }
      return h.join('');
    }
    if (w.kind === 'face') {
      /* 这一档不是「失败」，是「还差一样东西」：这个账号没有可用的脸。
         给两条真出路 —— 去账号页设一张（本模块能用），或者用学习通 App
         签（那边的活体检测是它自己的，我们替代不了）。 */
      var fa = curAcct();
      h.push('<div class="cxm-tip">' +
             esc(w.msg || ('这一场要人脸：' + ((fa && fa.name) ? ('账号「' + fa.name + '」') : '当前账号') +
                           '还没设人脸照片 —— 去「账号」里设一张（用学习通里那张，或者自己传一张），设好再点一次签到')) +
             '</div>');
      h.push('<div class="cxm-btns">');
      h.push('<button class="cxm-btn primary" data-cx="acct">去「账号」设一张</button>');
      h.push('<button class="cxm-btn ghost" data-cx="app">用学习通签</button>');
      h.push('</div>');
      return h.join('');
    }
    if (w.kind === 'photo') {
      /* 这一档是参考实现那个开关的两半：带图（signByImage）或不带图（signByClick）。
         `w.need` 来自 signInfo 的 `ifphoto==1`（老师要求必须拍照）—— 那种场次
         点签会被服务端回「请先拍照」，所以直接把话说明白，别让人白点一次。 */
      h.push('<div class="cxm-tip">' +
             esc(w.msg || (w.need ? '这一场老师要求拍照，得选一张图' : '这一场可以拍照签，也可以直接点一下签')) +
             '</div>');
      h.push('<div class="cxm-photo">' +
             '<img src="' + esc(S.faceMsg || '') + '" alt=""' +
             (S.faceMsg ? '' : ' hidden') + '>' +
             '<span class="cxm-tip" style="margin:0">' +
             (S.faceMsg ? '就用这张' : '相册里挑一张，或者用账号里存的那张') + '</span></div>');
      h.push('<div class="cxm-btns">');
      h.push('<button class="cxm-btn primary" data-cx="photo" data-aid="' + esc(act.id) + '"' +
             (S.busy ? ' disabled' : '') + '>从相册选</button>');
      var acct = curAcct();
      if (acct && acct.faceObjectId) {
        h.push('<button class="cxm-btn ghost" data-cx="profilephoto" data-aid="' + esc(act.id) +
               '"' + (S.busy ? ' disabled' : '') + '>用账号里那张</button>');
      }
      /* 不强制拍照时才给「直接签」——强制的那种给了也只是让它回一句「请先拍照」 */
      if (!w.need) {
        h.push('<button class="cxm-btn ghost" data-cx="photoclick" data-aid="' + esc(act.id) +
               '"' + (S.busy ? ' disabled' : '') + '>直接签（不传图）</button>');
      }
      h.push('</div>');
      return h.join('');
    }
    h.push('<div class="cxm-tip">' + esc(w.msg || '稍等…') + '</div>');
    return h.join('');
  }

  /**
   * 展开「位置」时去问一次签到点坐标（一个请求，只在这一档发生）。
   *
   * 问到了才有「用签到点」和「离签到点多远」—— 这两个是选位置的全部依据。
   * 问不到也不吵：面板照旧能手填，只是少一行提示。
   */
  function loadPoint(act) {
    if (!act || act.loading) return;
    var acct = curAcct();
    if (!acct || !whoOf(acct)) return;
    act.loading = true;
    withAcct(acct, function () {
      return signInfo(act.id).then(function (info) {
        act.info = info;
        act.pointLat = info.locationLatitude;
        act.pointLng = info.locationLongitude;
        act.pointRange = info.locationRange;
      });
    }).catch(function (e) {
      /* 拿不到就记一句，不弹 toast：展开就能看见，别打断 */
      act.loadMsg = msgOf(e);
    }).then(function () {
      act.loading = false;
      if (S.page === 'sign') paint();
    });
  }

  /**
   * 位置那一档的「选位置」块。
   *
   * 三件事：存过的地点点一下就用、一键回到服务端给的签到点、以及
   * 告诉你现在这个点离签到点多远（这才是「我选得对不对」的唯一判据）。
   */
  function locSpot(act) {
    var aid = esc(act.id);
    var list = spotsLoad();
    var h = [];

    h.push('<div class="cxm-spots">');
    /* 服务端给的签到点永远排第一：它是最不会错的那一个。 */
    h.push('<button class="cxm-spot' + (act.pointLat && !trim(S.inputs[act.id + ':lat']) ? ' on' : '') +
           '" data-cx="spotuse" data-aid="' + aid + '">用签到点</button>');
    /* 面板上只摆前 8 个：再多就挤成一片，剩下的进「地址库」里挑。 */
    var showN = list.length > 8 ? 8 : list.length;
    for (var i = 0; i < showN; i++) {
      var s = list[i];
      var on = trim(S.inputs[act.id + ':lat']) === trim(s.lat) &&
               trim(S.inputs[act.id + ':lng']) === trim(s.lng);
      h.push('<button class="cxm-spot' + (on ? ' on' : '') + '" data-cx="spot" data-aid="' + aid +
             '" data-id="' + esc(s.id) + '" title="老师看到：' + esc(s.addr) + '">' +
             esc(s.label) + '</button>');
    }
    /* 不管摆了几个，都留一个进地址库的口子 —— 那里能改名、能改坐标、能删。 */
    h.push('<button class="cxm-spot" data-cx="spotbox" data-aid="' + aid + '">地址库' +
           (list.length ? '（' + list.length + '）' : '') + '…</button>');
    h.push('</div>');

    h.push('<div class="cxm-btns">');
    h.push('<button class="cxm-btn ghost cxm-btn-sm" data-cx="map" data-aid="' + aid + '">在地图上选</button>');
    h.push('<button class="cxm-btn ghost cxm-btn-sm" data-cx="loc" data-aid="' + aid + '">用当前位置</button>');
    h.push('</div>');

    h.push('<div class="cxm-btns">');
    h.push('<button class="cxm-btn ghost cxm-btn-sm" data-cx="spotsave" data-aid="' + aid + '">存进地址库</button>');
    h.push('</div>');

    /* 填反了就说一句：静默换位会让人以为「我填对了」，下次还这么填。 */
    if (act.swapped) {
      h.push('<div class="cxm-tip warn">这两个数看着像填反了（纬度不可能超过 90）—— 已按「纬度, 经度」自动换过来。</div>');
    }

    /* 距离：只有**两边都有**才说得出来。签到的坐标在 signInfo 里，
       点开条目时不一定已经取过，所以这里缺一边就只写一句提示。 */
    var loc = locOf(act);
    var manual = !!trim(S.inputs[act.id + ':lat']);
    if (loc && act.pointLat && act.pointLng) {
      var rng = Number(act.pointRange) || 0;
      if (!manual) {
        /* 没自己填 = 就在签到点上，说 0 米是废话，直接说范围。 */
        h.push('<div class="cxm-tip">用的是签到点本身' +
               (rng > 0 ? '（范围 ' + rng + ' 米）' : '') + '。</div>');
      } else {
        var d = distM(Number(loc.lat), Number(loc.lng), Number(act.pointLat), Number(act.pointLng));
        var far = rng > 0 && d > rng;
        h.push('<div class="cxm-tip' + (far ? ' warn' : '') + '">' +
               '离签到点 ' + (d < 1000 ? Math.round(d) + ' 米' : (d / 1000).toFixed(1) + ' 公里') +
               (rng > 0 ? '（范围 ' + rng + ' 米' + (far ? '，<b>超了</b>' : '，在里面') + '）' : '') +
               '</div>');
      }
    } else if (!loc) {
      h.push('<div class="cxm-tip">还没选位置。用签到点，或者下面填一组坐标。</div>');
    } else if (act.loadMsg) {
      /* 有坐标但没拿到签到点：说清是哪一步没成，不然「怎么没有距离」会像个 bug。 */
      h.push('<div class="cxm-tip warn">签到点没取到：' + esc(act.loadMsg) + '</div>');
    }
    return h.join('');
  }

  function renderAct(act) {
    var open = !!S.opened[act.id];
    var left = leftText(act);
    var h = [];
    h.push('<div class="cxm-act" data-aid="' + esc(act.id) + '">');
    h.push('<div class="cxm-act-h" data-cx="open" data-aid="' + esc(act.id) + '">');
    h.push('<div class="cxm-act-t">');
    h.push('<div class="cxm-act-name">' + escT(act.course ? act.course + ' · ' : '') + escT(act.title) + '</div>');
    h.push('<div class="cxm-act-meta">' + esc(stateText(act)) +
           (left && act.live !== false ? ' · ' + esc(left) : '') + '</div>');
    h.push('</div>');
    /* 已签的场次单独标一个 chip：位置签到没有 endTime 也会「进行中」，
       光看状态分不出「还能签」和「我签过了」，点进去才发现签不了。 */
    if (act.signed === true) {
      h.push('<span class="cxm-chip ok">已签</span>');
    }
    /* 要人脸的场次单独标一颗 chip：本项目不做人脸，这颗就是「别点」的信号。 */
    h.push('<span class="cxm-chip' + ((act.kind === 'photo' || act.needFace) ? ' warn' : '') + '">' +
           esc(act.needFace ? '人脸' : act.kindName) + '</span>');
    h.push('</div>');

    if (!open) { h.push('</div>'); return h.join(''); }

    h.push('<div class="cxm-act-b">');
    h.push('<div class="cxm-tip">' + esc(act.tip) + '</div>');
    h.push(waitBox(act));

    if (act.kind === 'code') {
      var v = esc(S.inputs[act.id + ':code'] || '');
      h.push('<div class="cxm-f"><label>签到码</label>' +
             '<input class="cxm-in" inputmode="numeric" data-in="code" data-aid="' + esc(act.id) +
             '" value="' + v + '" placeholder="老师念的数字"></div>');
    } else if (act.kind === 'qr') {
      var q = esc(S.inputs[act.id + ':qr'] || '');
      h.push('<div class="cxm-f"><label>二维码</label>' +
             '<input class="cxm-in" data-in="qr" data-aid="' + esc(act.id) +
             '" value="' + q + '" placeholder="扫一下，或粘贴内容"></div>');
    } else if (act.kind === 'loc') {
      var la = esc(S.inputs[act.id + ':lat'] || '');
      var ln = esc(S.inputs[act.id + ':lng'] || '');
      var ad = esc(S.inputs[act.id + ':addr'] || '');
      h.push('<div class="cxm-f"><label>纬度</label>' +
             '<input class="cxm-in" data-in="lat" data-aid="' + esc(act.id) +
             '" value="' + la + '" placeholder="留空就用签到点"></div>');
      h.push('<div class="cxm-f"><label>经度</label>' +
             '<input class="cxm-in" data-in="lng" data-aid="' + esc(act.id) +
             '" value="' + ln + '" placeholder="留空就用签到点"></div>');
      h.push('<div class="cxm-f"><label>地点</label>' +
             '<input class="cxm-in" data-in="addr" data-aid="' + esc(act.id) +
             '" value="' + ad + '" placeholder="三教 305（只是个名字）"></div>');
      h.push(locSpot(act));
    }

    h.push('<div class="cxm-btns">');
    if (act.kind === 'qr') {
      h.push('<button class="cxm-btn ghost" data-cx="scan" data-aid="' + esc(act.id) +
             '"' + (S.busy ? ' disabled' : '') + '>扫一下</button>');
    }
    /* 正在等用户操作（点滑块 / 选照片）时不再给「签到」：那一颗会重新走一遍
       预检，把服务端刚给的 enc2/validate 丢掉，等于让人白点一次。 */
    var waiting = !!(S.wait && S.wait.aid === act.id);

    /* 已结束的一律不给签：点了只会白花三次请求（preSign + 两次 analysis）
       换回一句「下次早点哦」。参考实现里这个判断在 UI 是分开的
       （CourseDetailScreen 只列「还能签的」），我们列表留着历史，就得在
       按钮这里拦。 */
    if (act.live === false) {
      h.push('<button class="cxm-btn" data-cx="app">已结束 · 回学习通看看</button>');
    } else if (act.signed === true) {
      /* 签过了也不给签：服务端会回「您已签到过了」，那不是成功，看着像失败。 */
      h.push('<button class="cxm-btn" data-cx="app">已签到 · 回学习通看看</button>');
    } else if (act.needFace) {
      /* 本项目不做人脸识别。这场的人在 WebView 里拿不到活体会话——实测
         check-face-result 对「照片 + 真签名」也一律回 CFR007，点了只会白费
         三次请求，所以直接把人送回学习通。 */
      h.push('<button class="cxm-btn" data-cx="app">人脸 · 回学习通签</button>');
    } else if (act.kind === 'other') {
      /* 未知类型（签到码以外的自定义活动）：不猜，直接送人回学习通。
         一颗永远失败的按钮比没有按钮更伤人 —— 会让人以为是网络问题。 */
      h.push('<button class="cxm-btn" data-cx="app">用学习通 App 签</button>');
    } else if (!waiting) {
      h.push('<button class="cxm-btn primary" data-cx="sign" data-aid="' + esc(act.id) + '"' +
             (S.busy ? ' disabled' : '') + '>签到</button>');
    }
    h.push('</div>');

    if (S.deviceHit === act.id) {
      h.push('<div class="cxm-btns"><button class="cxm-btn" data-cx="resetdev" data-aid="' +
             esc(act.id) + '">换设备码，再签一次</button></div>');
    }
    h.push('</div></div>');
    return h.join('');
  }

  function renderNotes() {
    if (!S.notes.length) return '';
    var h = ['<div class="cxm-card">'];
    for (var i = 0; i < S.notes.length; i++) {
      var n = S.notes[i];
      h.push('<div class="cxm-note ' + esc(n.kind) + '">' +
             '<b>' + (n.kind === 'ok' ? '成功' : (n.kind === 'err' ? '失败' : '说明')) + '</b>' +
             '<span>' + esc(n.title) + '：' + esc(n.msg) + '</span></div>');
    }
    h.push('</div>');
    return h.join('');
  }

  function paint() {
    var d = ensureDom();
    d.sub.textContent = whoLine();

    var h = [];
    var acct = curAcct();

    /* 账号条：这一行是「我在拿谁的身份操作」的唯一固定提示。
       签到请求带的是 cookie，不显示清楚，串号了也不会有人发现。 */
    h.push('<div class="cxm-acct">' +
           '<b>账号</b>' +
           '<span class="cxm-aw">' + esc(acct ? (acct.name || acct.phone || '账号') : '未添加') + '</span>' +
           '<button class="cxm-btn ghost cxm-btn-sm" data-cx="acct">账号</button>' +
           '</div>');

    /* 操作条 */
    h.push('<div class="cxm-btns" style="margin:4px 0 12px">');
    h.push('<button class="cxm-btn" data-cx="who"' + (S.busy ? ' disabled' : '') + '>取身份</button>');
    h.push('<button class="cxm-btn primary" data-cx="refresh"' + (S.busy ? ' disabled' : '') + '>' +
           (S.busy ? '请稍等…' : (S.cur ? '回课程列表' : '查课程')) + '</button>');
    /* 列表里没有的那一场（别的班、老师刚发）：直接扫老师的码。
       参考实现也是「码里的 aid 才算数」，不看自己的列表。 */
    h.push('<button class="cxm-btn ghost" data-cx="qrscan"' + (S.busy ? ' disabled' : '') + '>扫老师的码</button>');
    h.push('</div>');

    if (S.scanMsg) h.push('<div class="cxm-tip">' + esc(S.scanMsg) + '</div>');

    if (!S.who) {
      h.push('<div class="cxm-empty">先点「取身份」。<br>签到请求要带 uid/puid，' +
             '这份数据得先问一次学习通。</div>');
    } else if (S.cur) {
      /* ---- 第二层：这门课的签到 ---- */
      h.push('<div class="cxm-crumb">' +
             '<button class="cxm-btn ghost cxm-btn-sm" data-cx="back">‹ 课程</button>' +
             '<span>' + escT(trim(S.cur.title) || trim(S.cur.alias) || '这门课') + '</span>' +
             '</div>');
      if (S.actMsg) h.push('<div class="cxm-tip">' + esc(S.actMsg) + '</div>');
      if (!S.acts.length) {
        h.push('<div class="cxm-empty">' +
               (S.actsAt ? '这门课没有签到活动。<br>（老师发过、但学习通没给这一门）'
                         : '还没问。<br>点「回课程列表」再进来一次。') +
               '</div>');
      } else {
        for (var i2 = 0; i2 < S.acts.length; i2++) h.push(renderAct(S.acts[i2]));
      }
    } else {
      /* ---- 第一层：课程列表 ---- */
      if (!S.courses.length) {
        h.push('<div class="cxm-empty">' +
               (S.coursesAt ? '这个账号名下没有课。' : '还没查课。<br>点「查课程」把课拉回来。') +
               '</div>');
      } else {
        h.push('<div class="cxm-tip">共 ' + S.courses.length + ' 门课 —— 点一门看它的签到。' +
               (S.coursesAt ? '（' + agoText(S.coursesAt) + '查的）' : '') + '</div>');
        for (var i3 = 0; i3 < S.courses.length; i3++) h.push(renderCourse(S.courses[i3], i3));
      }
    }

    /* 地址库入口：常驻在面板底部。
       用户的原话是「提前配置好地址，到时候一键选择」——「提前」就意味着手上
       可能一个签到活动都没有，所以这个口子不能只挂在「位置签到」那一栏。 */
    var spotsLen = spotsLoad().length;

    /* 结果 */
    var so = renderSignOut();
    if (so) h.push(so);

    h.push(renderNotes());

    /* 兜底出口：未知类型 / 要真人脸的时候，唯一正确的动作是回学习通。
       把按钮放在这儿，别让人自己去翻桌面。 */
    h.push('<div class="cxm-btns" style="margin-top:12px">');
    h.push('<button class="cxm-btn ghost" data-cx="spotbox" data-aid="">地址库' +
           (spotsLen ? '（' + spotsLen + '）' : '') + '…</button>');
    h.push('<button class="cxm-btn" data-cx="app">打开学习通</button>');
    h.push('</div>');

    /* 底下那句免责说明：不写清楚就会有人以为它能挂机 */
    h.push('<div class="cxm-tip" style="margin-top:14px;color:var(--cxm-faint)">' +
           '只签你自己这一下：不挂后台、不定时。多账号要你自己在上面的「账号」里一个个加，' +
           '签哪个就在那儿选哪个。要「现拍一张脸」的那种，还是得回学习通。' +
           '</div>');

    d.body.innerHTML = h.join('');
  }

  /** 回到课程列表。已经拉到的课不再重拉 —— 回来通常是为了换一门看。 */
  function backToCourses() {
    S.cur = null;
    S.acts = [];
    S.actMsg = '';
    S.actsAt = 0;
    S.opened = {};
    S.dropdown = {};
    paint();
  }

  /** 课程行。只显示课名 + 老师/周次，不在这儿问签到 —— 点进去才问。 */
  function renderCourse(c, idx) {
    var t = unent(trim(c.title)) || unent(trim(c.alias)) || '（没名字）';
    var a2 = unent(trim(c.alias));
    var sub = a2 && a2 !== t ? a2 : '';
    var n = (c.classes && c.classes.length) || 1;
    /* 同一门课有多个教学班时，后面标「(x2)」—— 和参考项目一个口径。
       不标的话，两门同名的课合成一行，人看不出来「另一个班也在里面」。 */
    if (n > 1) t = t + ' (x' + n + ')';
    return '<div class="cxm-act" data-cx="course" data-i="' + idx + '">' +
           '<div class="cxm-act-h">' +
           '<div class="cxm-act-t">' +
           '<div class="cxm-act-name">' + esc(t) + '</div>' +
           (sub ? '<div class="cxm-act-meta">' + esc(sub) + '</div>' : '') +
           '</div>' +
           '<span class="cxm-chip">进</span>' +
           '</div></div>';
  }

  /* ---------------------------------------------------------------- 事件 */

  function onBodyInput(ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    var field = el.getAttribute('data-in');
    if (!field) return;
    var aid = el.getAttribute('data-aid') || '';
    S.inputs[aid + ':' + field] = el.value;
  }

  function actById(aid) {
    for (var i = 0; i < S.acts.length; i++) if (S.acts[i].id === aid) return S.acts[i];
    return null;
  }

  function onBodyClick(ev) {
    var el = ev.target;
    while (el && el !== D.body && !(el.getAttribute && el.getAttribute('data-cx'))) {
      el = el.parentNode;
    }
    if (!el || !el.getAttribute) return;
    var act = el.getAttribute('data-cx');
    var aid = el.getAttribute('data-aid') || '';

    if (act === 'who') {
      S.busy = true; S.scanMsg = '正在取身份…'; paint();
      withAcct(curAcct(), function () { return fetchWho(); }).then(function (w) {
        S.who = w;
        /* 身份落到当前账号上 —— 换了账号再点「取身份」，改的是那个账号 */
        var a = curAcct();
        if (a) {
          a.puid = w.puid; a.name = w.name || a.name; a.fid = w.fid || a.fid;
          a.uname = w.uname || a.uname; a.clientId = w.clientId || a.clientId;
          a.jarUid = jarUid(a.cookies) === a.puid ? '' : a.jarUid;
          a.at = nowSec();
          accountsSave();
          /* 全局身份缓存只为主账号留一份（它没有密码、靠这份缓存补名字）。 */
          if (a.main) saveWho(w);
        }
        note(null, '身份取到了：' + w.name + '（puid ' + w.puid + '）', 'ok');
      }).catch(function (e) {
        note(null, msgOf(e), 'err');
      }).then(function () {
        S.busy = false; S.scanMsg = ''; paint();
      });
      return;
    }

    if (act === 'refresh') {
      /* 在课程里点它 = 回课程列表（不是重扫这门课）：「刷新列表」在两层里
         指两件事，按当前位置决定按哪个意思办，比再加一颗按钮清楚。 */
      if (S.cur && !S.busy) { backToCourses(); return; }
      refresh();
      return;
    }

    if (act === 'back') { backToCourses(); return; }

    if (act === 'course') {
      var ci = Number(el.getAttribute('data-i'));
      var c = S.courses[ci];
      if (c) openCourse(c);
      return;
    }

    if (act === 'acct') { openAcct(); return; }

    if (act === 'app') {
      /* 人脸 / 滑块 / 拍照 / 未知类型都落到这里：那几件事只能在学习通里做。
         直接跳 App 比留一句「请自行打开学习通」有用得多。 */
      var r = '';
      try { r = String(window.Android.openApp('com.chaoxing.mobile') || ''); } catch (e) { r = 'fail'; }
      /* openApp 的返回值有四种（"ok" / "deny" / "notinstalled" / "fail: …"）：
         deny 是这个壳根本不给开（不在 ALLOWED_APPS），notinstalled 是设备上没装。
         只判 fail 会把这两种吞成静默失败 —— 点了一下什么也没发生。 */
      if (r.indexOf('notinstalled') === 0 || r.indexOf('deny') === 0 || r.indexOf('fail') === 0) {
        showToast('这台设备打不开学习通（没装，或者被壳挡住）');
      }
      return;
    }

    if (act === 'open') {
      S.opened[aid] = !S.opened[aid];
      paint();
      /* 展开「位置」这一档时才去问一次签到点坐标：列表刷新时每门课都问一遍
         会多出几十个请求（门数 × 活动数），而只有真要签的人才会展开它。 */
      if (S.opened[aid]) {
        var oa = actById(aid);
        if (oa && oa.kind === 'loc' && !oa.pointLat) loadPoint(oa);
      }
      return;
    }

    /* 签退：把 signOutId 当 activeId 再走一遍完整签到流程。
       参考实现的 getRedirectDestination 就是拿它去读一次 getPPTActiveInfo，
       拿到 otherId 之后按类型造 destination（extContent 传空串），然后走同一套
       Signer。

       这里不另写一套提交，而是**把签退当成列表里的一条活动插进去再展开** ——
       签退本身可能是签到码（要让老师念）、位置、二维码，哪一种都得有各自的
       输入框；再造一套界面等于把五套参数抄两遍，迟早抄歪。

       ⚠️ 这一段必须在下面那句 `var a = actById(aid); if (!a) return;` **之前**：
       签退卡不属于列表里的任何一条活动（它没有 data-aid），摆在后面会被
       `!a` 直接 return 掉 —— 点了毫无反应，正是最难查的那种。 */
    /* 地址库入口：面板级的，不属于任何一条活动（data-aid 为空）。
       ⚠️ 必须在下面那句 `var a = actById(aid); if (!a) return;` **之前** ——
       否则点了毫无反应（和签退卡同一个坑）。 */
    if (act === 'spotbox') { openSpots(); return; }

    if (act === 'signout') {
      var so = S.signOut;
      if (!so || !so.id) { showToast('这条签退还没发布'); return; }
      if (S.busy) return;
      S.busy = true;
      S.scanMsg = '正在读签退活动…';
      paint();
      withAcct(curAcct(), function () { return signInfo(so.id); }).then(function (info) {
        var oid = trim(info.otherId);
        var s = SIGNS[oid] || { k: 'other', n: '签退' };
        if (s.k === 'other') {
          throw mk('这条签退的类型（otherId=' + (oid || '空') + '）暂时签不了 —— 回学习通点一下', 'other');
        }
        /* 已有的就不重复插（老师的签退有时本身也会出现在自己的活动列表里） */
        var exists = actById(so.id);
        if (!exists) {
          S.acts.unshift({
            id: so.id, title: '签退', course: so.course, courseId: so.courseId,
            classId: so.classId, fid: so.fid, otherId: oid, kind: s.k,
            kindName: s.n, tip: s.tip, ext: '', state: '签退', startAt: so.at, endAt: 0,
            info: info
          });
        }
        S.opened[so.id] = true;
        S.signOut = null;          /* 卡片收掉，改成列表里的一条 */
        if (s.k === 'loc' && !exists) loadPoint(actById(so.id));
        note(null, '签退读出来了（' + s.n + '），在上面那条里签', 'info');
      }).catch(function (e) {
        note(null, msgOf(e), 'err');
      }).then(function () {
        S.busy = false;
        S.scanMsg = '';
        paint();
      });
      return;
    }

    /* 「扫老师的码」不针对列表里的某一条，所以必须摆在 `!a` 那道闸之前 */
    if (act === 'qrscan') { scanStart('', 'free'); return; }

    var a = actById(aid);
    if (!a) return;

    if (act === 'sign') {
      var cw = whoOf(curAcct());
      if (!cw) { showToast('这个账号还没有身份 —— 点「取身份」'); return; }
      S.who = cw;
      signOne(a, {});
      return;
    }

    if (act === 'scan') { scanStart(aid); return; }

    /* 滑块：点一下图里缺口的位置。服务端要的是**原图像素**的 x，
       所以按图片实际显示宽度换算，别用屏幕坐标。 */
    if (act === 'caphit') {
      var cap = S.cap;
      if (!cap || cap.aid !== aid) { showToast('图还没取到'); return; }
      var box = el.getBoundingClientRect();
      if (!box.width) return;
      var ratio = (ev.clientX - box.left) / box.width;
      if (ratio < 0) ratio = 0;
      if (ratio > 1) ratio = 1;
      /* 量一下原图宽度：服务端要的 x 是**原图像素**（320 宽那套），不是屏幕像素。 */
      var cwid2 = cap.w || 320;
      var hit = Math.round(ratio * cwid2);
      if (hit < 0) hit = 0;
      if (hit > cwid2 - 1) hit = cwid2 - 1;
      cap.hit = hit;
      paint();
      return;
    }

    /* 左右微调：手指在 320 宽的图上点，误差十几像素很正常，而服务端只认
       几像素的容差（实测偏 12 就判错）。给两颗按钮把块挪过去，比重新拉一张图快。 */
    if (act === 'capn') {
      var cn = S.cap;
      if (!cn || cn.aid !== aid || cn.hit == null) return;
      var d = Number(el.getAttribute('data-d')) || 0;
      var cwid3 = cn.w || 320;
      var nh = Math.round(cn.hit) + d;
      if (nh < 0) nh = 0;
      if (nh > cwid3 - 1) nh = cwid3 - 1;
      cn.hit = nh;
      paint();
      return;
    }

    /* 「就这里」：把块摆到的地方交上去。 */
    if (act === 'capgo') {
      var cp = S.cap;
      if (!cp || cp.aid !== aid || cp.hit == null) { showToast('先点一下图，把块摆上去'); return; }
      var cw4 = cp.w || 320;
      /* 提交的就是这张图的**画布左边缘**，不加不减。
       *
       * 2026-12-07 用真接口实测（答案一个 token 只能交一次，所以只能逐张试）：把
       * 缺口块贴在原图上、求出它该在的 x，直接交这个 x —— 四次吻合的图全部
       * result:true（x=223 / 186 / 121 / 155）；同一批里 x±2、±4、±8 一次都没过。
       * 所以服务端要的就是这个数，没有额外补偿。
       *
       * 参考实现那句 (sliderPosition / sliderMaxValue) * 280f - 8 里的 -8 不是坐标
       * 补偿，是**滑块的把手**宽度的视觉补偿（拿手去对左边缘，手本身有宽度）；
       * 我们这里是让人直接摆那块图，没有把手，就不该借这个 -8。早前那版借了，
       * 结果就是「怎么点都不对，还每次白烧一个 token」。 */
      var px = Math.round(cp.hit);
      if (px < 0) px = 0;
      if (px > cw4 - 1) px = cw4 - 1;
      S.busy = true;
      S.scanMsg = '正在对滑块…';
      paint();
      /* 交答案也要在**这个账号的罐子**里发：captcha 的 token 是和那次 preSign
         的 referer 绑在一起的，用主账号的 cookie 去交，服务端会当陌生人。 */
      withAcct(curAcct(), function () {
        return captchaAnswer(cp, px, preSignUrlOf(a, whoOf(curAcct()) || S.who));
      }).then(function (validate) {
        if (!validate) throw mk('滑块没过，再点一次', 'captcha');
        note(a, '滑块过了，继续签', 'info');
        /* 🔴 先把 busy 放掉再调 signOne —— signOne 开头有 if (S.busy) return，
           不放掉的话这一下会被静默吞掉（界面上什么都不发生，最难查的那种）。 */
        S.busy = false;
        S.scanMsg = '';
        return signOne(a, { validate: validate, enc2: cp.enc2 || null, skipPre: true });
      }).catch(function (e) {
        note(a, msgOf(e), 'err');
        S.busy = false;
        S.scanMsg = '';
        /* 一个 token 只能交一次答案：点歪之后原来那张图就作废了（拿同一个
           token 再交，服务端一律回 verification error[cc]，看着像「又点错了」）。
           所以这里必须重拉一张，不能把红字留着让人对着同一张图再点。 */
        S.cap = null;
        S.wait = { aid: a.id, kind: 'captcha' };
        paint();
        startCaptcha(a, whoOf(curAcct()) || S.who).catch(function (e2) {
          note(a, msgOf(e2), 'err');
          paint();
        });
      });
      return;
    }

    /* 拍照：挑一张 → 缩 → 传 → 拿 objectId 再签 */
    if (act === 'photo' || act === 'profilephoto') {
      S.busy = true;
      S.scanMsg = act === 'photo' ? '打开相册…' : '正在传账号里那张照片…';
      paint();
      var cpa = curAcct();
      var cpw = whoOf(cpa) || S.who || {};
      var p;
      if (act === 'profilephoto') {
        p = Promise.resolve(cpa && cpa.faceObjectId ? cpa.faceObjectId : '');
      } else {
        /* shrinkImage 交出来的是**纯 base64**（不带 data: 前缀），
           预览要自己补上前缀；uploadImage 内部会自己去取 _token。 */
        p = pickImage().then(function (dataUrl) {
          if (!dataUrl) return '';
          return shrinkImage(dataUrl, 1280).then(function (b64) {
            S.faceMsg = 'data:' + imgMime(b64) + ';base64,' + b64;
            paint();
            /* 上传要在**这个账号的罐子**里做：pan-yz 的 _token 是发给账号的，
               用主账号的 cookie 传上去，照片会挂在主账号名下。 */
            return withAcct(cpa, function () { return uploadImage(b64, cpw.puid); });
          });
        });
      }
      p.then(function (oid) {
        if (!oid) { S.busy = false; S.scanMsg = ''; paint(); return null; }
        S.busy = false;
        note(a, '照片传上去了，继续签', 'info');
        return signOne(a, { objectId: oid, skipPre: true });
      }).catch(function (e) {
        note(a, msgOf(e), 'err');
        S.busy = false;
        S.scanMsg = '';
        paint();
      });
      return;
    }

    /* 点击签到：otherId="0" 的另一半。
       参考实现里 `signByClick()` 与 `signByImage(objectId)` 参数完全一样，
       只差一个 objectId —— 所以这里只需要把 carry.click 打开，
       submitAll 那边就不会塞照片。 */
    if (act === 'photoclick') {
      var cka = curAcct();
      if (!whoOf(cka)) { showToast('这个账号还没有身份 —— 点「取身份」'); return; }
      S.busy = false;
      S.wait = null;
      signOne(a, { click: true, skipPre: true });
      return;
    }

    /* 签退的分支在上面（它没有 data-aid，不能挂在这句之后） */

    if (act === 'resetdev') {
      var nd = '';
      try { nd = String(window.Android.cxSignResetDeviceCode() || ''); } catch (e) { nd = ''; }
      if (!nd) { showToast('设备码换不了'); return; }
      S.deviceCode = nd;
      S.deviceHit = '';
      note(a, '换了设备码，再签一次…', 'info');
      signOne(a, {});
      return;
    }

    /* ---------------------------------------------------------- 选位置 */

    /* 「用签到点」：把两栏坐标清空 —— locOf 自然回落到服务端那个点。 */
    if (act === 'map') { var a0 = actById(aid); if (a0) mapOpen(a0); return; }

    if (act === 'loc') {
      var a1 = actById(aid);
      if (!a1) return;
      showToast('正在取定位…');
      locateOnce().then(function (j) {
        if (!j || !j.ok) { showToast((j && j.msg) || '取定位失败，用「在地图上选」'); return; }
        var g = wgs2gcj(Number(j.lat), Number(j.lng));
        var p2 = normLatLng(g.lat, g.lng);
        if (!p2) { showToast('定位结果不可用，用「在地图上选」'); return; }
        S.inputs[a1.id + ':lat'] = num6(p2.lat);
        S.inputs[a1.id + ':lng'] = num6(p2.lng);
        paint();
        showToast('填好了：' + num6(p2.lat) + ', ' + num6(p2.lng) +
                  (j.src === 'live' ? '（刚取的）' : '（上次的）') +
                  ' · 精度约 ' + Math.round(Number(j.acc) || 0) + ' 米');
      }).catch(function (e) {
        showToast(msgOf(e) || '取定位失败，用「在地图上选」');
      });
      return;
    }

    if (act === 'spotuse') {
      delete S.inputs[aid + ':lat'];
      delete S.inputs[aid + ':lng'];
      if (!trim(S.inputs[aid + ':addr'])) delete S.inputs[aid + ':addr'];
      if (!a.pointLat) {
        loadPoint(a);
        showToast('正在取签到点…');
      }
      paint();
      return;
    }

    /* 点一个存过的地点：坐标和名字一起填进去，人不用看数字。 */
    if (act === 'spot') {
      var sp = spotById(el.getAttribute('data-id'));
      if (!sp) { showToast('这个地点不在了'); return; }
      S.inputs[aid + ':lat'] = sp.lat;
      S.inputs[aid + ':lng'] = sp.lng;
      /* 填「地点」这一栏的是 addr（老师看到的那个），不是 label（自己看的别名）。 */
      S.inputs[aid + ':addr'] = sp.addr || sp.label;
      paint();
      return;
    }

    /* 把现在填的这一组存成常用（名字取「地点」那一栏，空着就用坐标）。 */
    /* 把现在填的这一组存进地址库（名字取「地点」那一栏，空着就用坐标）。 */
    if (act === 'spotsave') {
      var lat = trim(S.inputs[aid + ':lat']) || (a.pointLat ? num6(a.pointLat) : '');
      var lng = trim(S.inputs[aid + ':lng']) || (a.pointLng ? num6(a.pointLng) : '');
      if (!lat || !lng) { showToast('先有个坐标再存（用签到点，或者填一组）'); return; }
      var p3 = normLatLng(lat, lng);
      if (!p3) { showToast('这两个数不像是经纬度，先改一下'); return; }
      var name = trim(S.inputs[aid + ':addr']) || (num6(p3.lat) + ', ' + num6(p3.lng));
      /* 面板上只有一个「地点」栏，它是给老师看的那个名字；
         自己看的别名先照抄，想改就进地址库改。 */
      spotUpsert({ label: name, addr: name, lat: num6(p3.lat), lng: num6(p3.lng) });
      showToast('存进地址库了：' + name);
      paint();
      return;
    }

    /* 地址库的 openSpots() 在函数开头（那条守卫之前），别在这儿重复。 */
  }

  /* ---------------------------------------------------------------- 刷新 */

  /**
   * 查课。**只查课，不查签到** —— 这是原项目的流程：
   *   登录 → 课程列表 → 选中一门课 → 才问这门课的签到。
   *
   * 为什么不能一次扫完（以前就是那样）：
   *   · 一门课的活动列表要 0.4 秒（限流），49 门课就是 20 秒，中间只看到
   *     一句「正在问第 12/49 门」；用户以为卡住了，其实是正常。
   *   · 更要紧的是**口径**：一次扫完只能把「进行中」的挑出来，结果一门课
   *     361 条历史签到只显示 1 条 —— 打开课程什么都看不到，就以为「查不到」。
   *     原项目是「这门课有哪些签到（含已结束）」，我们照它来。
   */
  function refresh() {
    if (S.busy) return;
    var acct = curAcct();
    S.who = whoOf(acct);
    if (!S.who) { showToast('先取一次身份（或者去「账号」里加一个）'); return; }
    S.busy = true;
    /* 换设备码的提示只服务于「刚刚那一次」：重新扫一遍列表还挂在那儿，
       会让人以为这一场一律签不了。 */
    S.deviceHit = '';
    S.scanFail = '';
    /* 上一轮的签退卡跟着旧列表一起作废 —— 重扫之后该由新数据说话 */
    S.signOut = null;
    S.cur = null;
    S.acts = [];
    S.actMsg = '';
    S.scanMsg = '正在问课程列表…';
    paint();

    runCourses(acct).catch(function (e) {
      if (!isAuthError(e) || !canReLogin(acct)) throw e;
      S.scanMsg = '登录态过期了，正在用存下的密码重登一次…';
      paint();
      return reLogin(acct).then(function (ok) {
        if (!ok) throw e;
        return runCourses(acct);
      });
    }).catch(function (e) {
      S.busy = false;
      S.scanMsg = '';
      note(null, msgOf(e).replace(/点「重新连接」再试一次/, '去「账号」里重新登录一次'), 'err');
      if (isAuthError(e)) note(null, diagLine(), 'info');
      paint();
    });

    /* 课程列表。所有请求都在**这个账号的罐子**里跑：课程列表和活动列表都是
       「按 cookie 认人」的，罐子不对，读到的就是别人的课，而界面还写着
       「账号：某某」—— 那种错不会报，只会把别人的签到签成自己的。 */
    function runCourses(a) {
      return withAcct(a, function () {
        return verifyJar(S.who).then(function () {
          return N.courses(N.signHttp);
        }).then(function (list) {
          S.courses = groupCourses((list || []).filter(function (c) {
            return c && c.courseId && c.classId;
          })).slice(0, MAX_COURSE);
          if (!S.courses.length) {
            throw mk('这个账号名下没读到课 —— 登录态可能过期了，去「账号」里看它一眼', 'auth');
          }
          S.coursesAt = nowSec();
          S.busy = false;
          S.scanMsg = '';
          paint();
        });
      });
    }
  }

  /**
   * 选中一门课，问它的签到。
   *
   * 这里**不再按 status / 时间过滤**：原项目的课程详情页是把这门课的签到
   * 原样列完（已结束的也列，只是状态不同），点不点得动由 `live` 决定。
   * 之前按「进行中」筛，一门课 361 条只剩 1 条 —— 这就是「查不到签到」。
   */
  function openCourse(course) {
    if (S.busy) return;
    var acct = curAcct();
    S.who = whoOf(acct);
    if (!S.who) { showToast('先取一次身份（或者去「账号」里加一个）'); return; }
    S.busy = true;
    S.cur = course;
    S.acts = [];
    S.actMsg = '正在问「' + (trim(course.title) || trim(course.alias) || '这门课') + '」的签到…';
    paint();

    runActs(acct).catch(function (e) {
      if (!isAuthError(e) || !canReLogin(acct)) throw e;
      S.actMsg = '登录态过期了，正在用存下的密码重登一次…';
      paint();
      return reLogin(acct).then(function (ok) {
        if (!ok) throw e;
        return runActs(acct);
      });
    }).catch(function (e) {
      S.busy = false;
      S.actMsg = '';
      note(null, msgOf(e).replace(/点「重新连接」再试一次/, '去「账号」里重新登录一次'), 'err');
      if (isAuthError(e)) note(null, diagLine(), 'info');
      paint();
    });

    function runActs(a) {
      var classes = (course.classes && course.classes.length)
        ? course.classes : [{ classId: course.classId, cpi: course.cpi }];
      /* 串行问、按活动 id 合并：一场签到只会挂在某一个班级下，但「签退」
         那种会成对出现，去重是必要的（参考实现也是 distinctBy { id }）。 */
      var merged = [], seen = {};
      var chain = Promise.resolve();
      classes.forEach(function (cls, idx) {
        chain = chain.then(function () {
          if (classes.length > 1) {
            S.actMsg = '正在问第 ' + (idx + 1) + '/' + classes.length + ' 个班…';
            paint();
          }
          return activeList({
            courseId: course.courseId, classId: cls.classId,
            cpi: cls.cpi, schoolId: course.schoolId,
            title: course.title, alias: course.alias
          }, S.who).then(function (rows) {
            (rows || []).forEach(function (a2) {
              if (seen[a2.id]) return;
              seen[a2.id] = 1;
              merged.push(a2);
            });
          }, function (e) {
            /* 某一个班问不到不该毁掉整门课：记住原因，继续问下一个 */
            if (!S.actFail) S.actFail = String((e && e.message) || e);
            if (isAuthError(e)) throw e;
          });
        });
      });
      return withAcct(a, function () { return chain; }).then(function () {
        var list = merged;
        list.sort(function (x, y) { return y.startAt - x.startAt; });
        S.acts = list.slice(0, MAX_ACT);
        S.actsAt = nowSec();
        S.busy = false;
        S.actMsg = S.actFail
          ? ('有 ' + (classes.length - 1) + ' 个班没问出来（' + S.actFail + '）—— 这场可能就在那儿')
          : '';
        S.actFail = '';
        paint();
        /* 列表出来了再补一步「哪些已经签过了」：这一步要给每场发一次
           GET，不能挡着列表显示，也不能一次发十几发（风控）。所以放到
           后面串行补，补一条刷一次界面。 */
        probeSigned();
      });
    }
  }

  /**
   * 把同名/同 courseId 的多个班级合成一门课。
   *
   * 为什么必须合：真账号里「没招了」在课程列表里出现两次（两个 classId，
   * 同一个 courseId）。老师这次把签到开在**其中一份**上 —— 只点另一份就
   * 「查不到签到」。参考项目的课程详情页也是这个口径，标题后面写「(x2)」，
   * 说明「已将所有班级的签到活动合并显示」。
   *
   * 合并键用 courseId 优先、退化用标题：courseId 相同就是同一门课的不同
   * 教学班；只有 courseId 缺失时才拿标题兜底（宁可多合，也别让人漏签）。
   */
  function groupCourses(list) {
    var byKey = {}, out = [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      var key = trim(c.courseId) || ('t:' + trim(c.title));
      var g = byKey[key];
      if (!g) {
        g = byKey[key] = {
          courseId: c.courseId, title: c.title, alias: c.alias,
          schoolId: c.schoolId, cpi: c.cpi, classId: c.classId,
          classes: []
        };
        out.push(g);
      }
      /* 同一个 classId 只记一次 */
      var dup = false;
      for (var k = 0; k < g.classes.length; k++) {
        if (String(g.classes[k].classId) === String(c.classId)) { dup = true; break; }
      }
      if (!dup) g.classes.push({ classId: c.classId, cpi: c.cpi });
      /* fid 优先取真的那个：这门课的 belongSchoolId 在部分课上是 "0"
         （真账号里「没招了」就是 "0"），有真值就该用真值。 */
      var curFid = trim(g.schoolId), newFid = trim(c.schoolId);
      if ((!curFid || curFid === '0') && newFid && newFid !== '0') g.schoolId = c.schoolId;
    }
    return out;
  }

  /** 这条错误是不是「登录态过期」那一类。 */
  function isAuthError(e) {
    var k = e && e.kind;
    if (k === 'auth') return true;
    return /登录态|登录过期|重新登录|没认出这个账号/.test(String((e && e.message) || ''));
  }

  /** 这个账号能不能自己重登：得存了手机号密码（从「学习」拷来那份没有）。 */
  function canReLogin(acct) {
    if (!acct) return false;
    if (acct.phone && acct.pwd) return true;
    return !!acct.main;
  }

  /**
   * 一行现场，给「报了什么错、但看不出来为什么」的时候用。
   *
   * 只读，不改任何东西；不联网。它存在的理由：上一轮「登录态过期」查了半天，
   * 因为界面上只有一句报错，看不出罐子里到底有没有东西、走的是哪条通道。
   */
  function diagLine() {
    var parts = [];
    try {
      parts.push('通道 ' + (typeof window.Android.signReq2 === 'function' ? '签到罐' : '旧包/主罐'));
    } catch (e) { parts.push('通道 ?'); }
    var jar = '[]';
    try { jar = dumpCookies(); } catch (e) { jar = '[]'; }
    var n = 0;
    try { n = (JSON.parse(jar) || []).length; } catch (e) { n = -1; }
    parts.push('罐里 ' + (n < 0 ? '读不出' : n + ' 条'));
    var uid = jarUid(jar);
    parts.push('_uid ' + (uid ? uid : '没有'));
    try {
      parts.push('signHasLogin ' + (window.Android.cxSignHasLogin() ? '1' : '0'));
    } catch (e) { /* 老包没有这条 */ }
    return '现场：' + parts.join(' · ');
  }

  /* ==================================================================
   * 八点五、账号管理页（独立整页）
   * ==================================================================
   *
   * 为什么必须是一整页，而不是签到面板里的一块：
   *   · 这里每一个动作（登录、换设备码、换人脸照片）都牵扯「现在是哪个账号」；
   *   · 账号被换了而界面还显示「当前账号：张三」，人就会以为在给张三签；
   *   · 一整页会盖住签到面板，等于强制「管理」与「签」两件事互斥。
   *
   * （2026-12-07 起罐子已经隔离了：这里的动作只动签到罐子，不影响「学习」页。）
   *
   * 这一页不显示任何签到入口：进来就是管账号，退出才回去签。
   */

  function openAcct() {
    var d0 = ensureDom();
    if (d0.pgTitle) d0.pgTitle.textContent = '账号';
    S.page = 'acct';
    S.acctEdit = S.acctId || '';
    /* 🔴 把签到面板整个藏起来，而不是让它留在账号页底下当背景。
       账号页是不透明的整屏，底下那层既看不见、又会和账号页的行在无障碍树里
       并排出现（读屏会把两层一起念出来），留着没有任何好处。 */
    D.mask.hidden = true;
    D.pg.hidden = false;
    renderAcct();
  }

  function closeAcct() {
    S.page = 'sign';
    if (D) { D.pg.hidden = true; D.mask.hidden = false; }
    /* 回到签到面板时列表可能已经是「别人」的了 —— 清掉重扫，别让旧条目留在屏幕上 */
    S.acts = [];
    S.scanAt = 0;
    S.deviceHit = '';
    S.wait = null;
    S.cap = null;
    S.who = whoOf(curAcct());
    paint();
  }

  /* ------------------------------------------------------- 地址库（整页） */

  /**
   * 地址库：提前把常去的地点配好（名字 + 纬度 + 经度），签到的时候点一下就用。
   *
   * 为什么不复用面板里那排药丸：那排只能「用」和「存」，改名、改坐标、删都得
   * 先点进某一场签到才有地方做 —— 地址是**跟签到无关**的东西，该有自己的一页。
   */
  function openSpots() {
    var d = ensureDom();
    S.page = 'spots';
    S.spotEdit = '';
    S.spotDraft = { label: '', addr: '', lat: '', lng: '' };
    S.pgMsg = '';
    if (d.pgTitle) d.pgTitle.textContent = '地址库';
    /* 面板整块收起来（同账号页的道理：整屏不透明，留着只会两层一起被读屏念）。 */
    d.mask.hidden = true;
    d.pg.hidden = false;
    renderSpots();
  }

  function closeSpots() {
    S.page = 'sign';
    S.spotEdit = '';
    S.spotDraft = { label: '', addr: '', lat: '', lng: '' };
    if (D) {
      D.pg.hidden = true;
      D.mask.hidden = false;
      if (D.pgTitle) D.pgTitle.textContent = '账号';   // 下次进账号页还是「账号」
    }
    paint();
  }

  /* 整页容器的返回键：在哪一页，就从哪一页出去。 */
  function pgBack() {
    if (S.page === 'spots') { closeSpots(); return; }
    closeAcct();
  }

  /* 地址库里的一行（只读展示 + 改/删）。 */
  function spotRow(sp, on) {
    var h = [];
    h.push('<div class="cxm-arow' + (on ? ' on' : '') + '">');
    h.push('<div class="cxm-ah">');
    h.push('<div style="flex:1;min-width:0">');
    /* 「在改」跟着名字走：放在右边缘会和「改/删」两颗按钮挤在一起。 */
    h.push('<div class="cxm-aname">' + esc(sp.label) +
           (on ? '<span class="cxm-tag on" style="display:inline-block;margin-left:6px;vertical-align:2px">在改</span>' : '') +
           '</div>');
    h.push('<div class="cxm-ameta">老师看到：' + esc(sp.addr) + '</div>');
    h.push('<div class="cxm-ameta">' + esc(sp.lat) + ', ' + esc(sp.lng) + '</div>');
    h.push('</div>');

    /* 两颗小按钮挤在名字右边：每条地址占一行就够了。
       flex:none 是必需的 —— .cxm-btn 默认 flex:1，不写就会被拉成一整条。 */
    h.push('<button class="cxm-btn ghost cxm-btn-sm" style="flex:none;min-width:64px" data-sx="sedit" data-id="' +
           esc(sp.id) + '">改</button>');
    h.push('<button class="cxm-btn ghost cxm-btn-sm" style="flex:none;min-width:64px" data-sx="sdel" data-id="' +
           esc(sp.id) + '">删</button>');
    h.push('</div>');
    h.push('</div>');
    return h.join('');
  }

  /* 底部那张表单（新增和编辑共用，靠 S.spotEdit 区分）。 */
  function spotForm() {
    var dk = S.spotDraft || { label: '', addr: '', lat: '', lng: '' };
    var editing = !!trim(S.spotEdit);
    var h = [];
    /* 两个名字：label 给自己看（药丸上显示，短一点好点），
       addr 给老师看（提交时进 name/address，签到记录里显示）。 */
    h.push('<div class="cxm-f"><label>自己看的</label>' +
           '<input class="cxm-in" data-si="label" value="' + esc(dk.label) +
           '" placeholder="三教 305（药丸上显示这个）"></div>');
    h.push('<div class="cxm-f"><label>老师看的</label>' +
           '<input class="cxm-in" data-si="addr" value="' + esc(dk.addr) +
           '" placeholder="第一教学楼 302（签到记录里显示这个）"></div>');
    h.push('<div class="cxm-f"><label>纬度</label>' +
           '<input class="cxm-in" data-si="lat" inputmode="decimal" value="' + esc(dk.lat) +
           '" placeholder="46.6046"></div>');
    h.push('<div class="cxm-f"><label>经度</label>' +
           '<input class="cxm-in" data-si="lng" inputmode="decimal" value="' + esc(dk.lng) +
           '" placeholder="125.1568"></div>');
    h.push('<div class="cxm-btns">');
    h.push('<button class="cxm-btn ghost cxm-btn-sm" data-sx="smap">在地图上选</button>');
    h.push('<button class="cxm-btn ghost cxm-btn-sm" data-sx="sloc">用当前位置</button>');
    h.push('</div>');
    h.push('<div class="cxm-btns">');
    h.push('<button class="cxm-btn primary" data-sx="ssave">' +
           (editing ? '存下这一条' : '加进地址库') + '</button>');
    if (editing) {
      h.push('<button class="cxm-btn ghost" data-sx="scancel">不改了</button>');
    }
    h.push('</div>');
    h.push('<div class="cxm-ahint">纬度/经度填反了会自动换过来（纬度不可能超过 90）。' +
           '要精确到能签到，用「在地图上选」最稳 —— 十字准星对着楼门口。</div>');
    return h.join('');
  }

  function renderSpots() {
    var d = ensureDom();
    var list = spotsLoad();
    var editing = trim(S.spotEdit);
    var h = [];
    h.push('<div class="cxm-tip">这里配好的地点，签到的时候点一下就能用。' +
           '每条有两个名字：<b>自己看的</b>（药丸上显示，短一点好点）和' +
           '<b>老师看的</b>（提交上去、签到记录里显示的地点）。' +
           '最多存 ' + MAX_SPOT + ' 个，现在存了 ' + list.length + ' 个。</div>');
    if (S.pgMsg) h.push('<div class="cxm-tip">' + esc(S.pgMsg) + '</div>');
    if (!list.length) {
      h.push('<div class="cxm-empty">地址库还是空的。<br>' +
             '下面填一个，或者在签到面板点「在地图上选」再点「存进地址库」。</div>');
    }
    for (var i = 0; i < list.length; i++) h.push(spotRow(list[i], editing === list[i].id));
    h.push('<div class="cxm-sep"></div>');
    h.push('<div class="cxm-card">');
    h.push('<div class="cxm-tip" style="margin-top:0">' +
           (editing ? '改这一条' : '加一个地点') + '</div>');
    h.push(spotForm());
    h.push('</div>');
    d.pgBody.innerHTML = h.join('');
  }

  function onSpotClick(ev) {
    var el = ev.target;
    while (el && el !== D.pgBody && !(el.getAttribute && el.getAttribute('data-sx'))) {
      el = el.parentNode;
    }
    if (!el || !el.getAttribute) return;
    var act = el.getAttribute('data-sx');
    if (!act) return;
    var id = el.getAttribute('data-id') || '';
    var dk = S.spotDraft || { label: '', addr: '', lat: '', lng: '' };

    if (act === 'sedit') {
      var sp = spotById(id);
      if (!sp) { S.pgMsg = '这条不在了'; renderSpots(); return; }
      S.spotEdit = sp.id;
      S.spotDraft = { label: sp.label, addr: sp.addr, lat: sp.lat, lng: sp.lng };
      S.pgMsg = '在下面改「' + sp.label + '」，改完点「存下这一条」';
      renderSpots();
      return;
    }

    if (act === 'sdel') {
      var gone = spotRemove(id);
      if (S.spotEdit === id) { S.spotEdit = ''; S.spotDraft = { label: '', addr: '', lat: '', lng: '' }; }
      S.pgMsg = gone ? ('删了：' + gone) : '这条不在了';
      renderSpots();
      return;
    }

    if (act === 'scancel') {
      S.spotEdit = '';
      S.spotDraft = { label: '', addr: '', lat: '', lng: '' };
      S.pgMsg = '';
      renderSpots();
      return;
    }

    if (act === 'ssave') {
      var p = normLatLng(dk.lat, dk.lng);
      if (!trim(dk.lat) || !trim(dk.lng) || !p) {
        S.pgMsg = '纬度和经度都要填，而且得是数字';
        renderSpots();
        return;
      }
      var nm = trim(dk.label) || trim(dk.addr) || ('地点 ' + (spotsLoad().length + 1));
      var ad = trim(dk.addr) || nm;
      var rec = spotUpsert({ id: S.spotEdit, label: nm, addr: ad,
                             lat: num6(p.lat), lng: num6(p.lng) });
      S.spotEdit = '';
      S.spotDraft = { label: '', addr: '', lat: '', lng: '' };
      S.pgMsg = '存好了：' + rec.label + '（老师看到：' + rec.addr + '）' +
                (p.swapped ? ' · 两个数看着填反了，已自动换过来' : '');
      renderSpots();
      return;
    }

    if (act === 'smap') {
      var seed = normLatLng(dk.lat, dk.lng);
      mapOpen(null, seed || undefined);
      return;
    }

    if (act === 'sloc') {
      showToast('正在取定位…');
      locateOnce().then(function (j) {
        if (!j || !j.ok) { showToast((j && j.msg) || '取定位失败，用「在地图上选」'); return; }
        var g = wgs2gcj(Number(j.lat), Number(j.lng));
        var p2 = normLatLng(g.lat, g.lng);
        if (!p2) { showToast('定位结果不可用，用「在地图上选」'); return; }
        S.spotDraft.lat = num6(p2.lat);
        S.spotDraft.lng = num6(p2.lng);
        S.pgMsg = '定位填好了（精度约 ' + Math.round(Number(j.acc) || 0) + ' 米，' +
                  (j.src === 'live' ? '刚取的' : '上次的') + '）';
        renderSpots();
      }).catch(function (e) {
        showToast(msgOf(e) || '取定位失败，用「在地图上选」');
      });
      return;
    }
  }

  function onSpotInput(ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;
    var k = el.getAttribute('data-si');
    if (!k) return;
    if (!S.spotDraft) S.spotDraft = { label: '', addr: '', lat: '', lng: '' };
    if (k === 'label' || k === 'addr' || k === 'lat' || k === 'lng') S.spotDraft[k] = el.value;
  }
  function acctRow(a) {
    var on = a.id === S.acctId;
    var edit = a.id === S.acctEdit;
    var h = [];
    h.push('<div class="cxm-arow' + (on ? ' on' : '') + '">');
    h.push('<div class="cxm-ah" data-cx="aedit" data-id="' + esc(a.id) + '">');
    h.push('<div style="flex:1;min-width:0">');
    h.push('<div class="cxm-aname">' + esc(a.name || a.phone || '账号') +
           (a.id === MAIN_ID ? ' · 从「学习」拷来' : '') + '</div>');
    h.push('<div class="cxm-ameta">' + esc(a.uname || a.phone || '') +
           (a.puid ? ' · puid ' + esc(a.puid) : ' · 缺身份') + '</div>');
    h.push('</div>');
    h.push('<span class="cxm-tag' + (on ? ' on' : '') + '">' + (on ? '使用中' : '用这个') + '</span>');
    h.push('</div>');

    if (!edit) { h.push('</div>'); return h.join(''); }

    h.push('<div class="cxm-sep"></div>');

    /* 设备码：可以自己填。有人在别处已经有一枚认得的码（换机、或者想让
       两台机看起来是同一台），只能从这儿粘进来 —— 「换一枚」只会随机。 */
    h.push('<div class="cxm-f"><label>设备码</label>' +
           '<input class="cxm-in" data-ae="deviceCode" data-id="' + esc(a.id) + '" value="' +
           esc(a.deviceCode || '') + '" placeholder="' + esc(acctDeviceCode(a) ? '留空 = 用本机默认码' : '粘一串进来') +
           '"></div>');
    h.push('<div class="cxm-ahint">服务端靠它认「是不是同一台手机」。' +
           '留空就用本机默认那枚；同一场签到用两台设备签会被拦，那就换一枚。</div>');
    h.push('<div class="cxm-btns">');
    h.push('<button class="cxm-btn ghost" data-cx="adev" data-id="' + esc(a.id) + '">换一枚</button>');
    h.push('<button class="cxm-btn ghost" data-cx="asave" data-id="' + esc(a.id) + '">存下这一栏</button>');
    h.push('</div>');

    /* 身份（puid / 姓名 / 学校）**不做手填**：这三个决定「这条签到记在谁头上」，
       手填错了服务端不会报错，只会把记录算到别人名下。身份只有一个来源 ——
       「取身份」（`userLogin4Uname.do` + 设备信息 RSA），读不到就明说读不到。 */
    h.push('<div class="cxm-sep"></div>');
    h.push('<div class="cxm-kv"><i>身份</i><span>' +
           (a.puid ? esc(a.name || '') + '（puid ' + esc(a.puid) + '）' : '还没取到') +
           '</span></div>');
    if (a.jarUid && a.puid && a.jarUid !== a.puid) {
      h.push('<div class="cxm-tip warn">存的登录态属于 puid ' + esc(a.jarUid) +
             '，和记着的 ' + esc(a.puid) + ' 对不上 —— 这个账号的 cookie 是别人的，' +
             '重新登录一次就好。</div>');
    }
    if (a.seedConflict) {
      h.push('<div class="cxm-tip warn">「学习」页现在登录的是 puid ' + esc(a.seedConflict) +
             '，和这个账号对不上，所以没拿它的 cookie 覆盖。' +
             '要给这个账号续登录态，在下面填一次手机号密码。</div>');
    }

    h.push('<div class="cxm-sep"></div>');
    /* 这张图现在只给「拍照签到」用 —— 人脸识别这条本项目不做了，别再叫它人脸照片，
       否则用户会以为设好就能过人脸场次。 */
    h.push('<div class="cxm-kv"><i>照片</i><span>' + faceSummary(a) + '</span></div>');
    /* 一排备选小图：点哪张就切到哪张（不用重新上传）。 */
    var fList = faceImagesOf(a);
    if (fList.length) {
      h.push('<div class="cxm-faces">');
      for (var fj = 0; fj < fList.length; fj++) {
        var fIt = fList[fj];
        var fOn = fIt.objectId === a.faceObjectId;
        var fTh = faceThumbOf(a, fIt.objectId);
        h.push('<button class="cxm-face' + (fOn ? ' on' : '') + '"' +
               ' data-cx="afacesel" data-id="' + esc(a.id) + '"' +
               ' data-oid="' + esc(fIt.objectId) + '"' +
               ' aria-pressed="' + (fOn ? 'true' : 'false') + '">');
        if (fTh) h.push('<img src="' + esc(fTh) + '" alt="人脸备选">');
        else h.push('<span class="cxm-faceno">' + esc(fIt.objectId.slice(0, 4)) + '</span>');
        h.push('<b>' + (fOn ? '在用' : '用这张') + '</b>');
        h.push('</button>');
      }
      h.push('</div>');
      /* 只给「当前这张」自动取一次预览；别的小图等点过去再取，省请求。 */
      var curKey = a.id + ':' + a.faceObjectId;
      if (!faceThumbOf(a) && !S.faceThumbBusy[curKey] && !S.faceThumbTried[curKey]) {
        S.faceThumbTried[curKey] = 1;
        setTimeout(function () {
          loadFaceThumb(a).catch(function () { /* 取不到就把占位留在框里 */ });
        }, 0);
      }
    }
    h.push('<div class="cxm-btns">');
    h.push('<button class="cxm-btn ghost" data-cx="afaceup" data-id="' + esc(a.id) +
           '">自己传一张</button>');
    h.push('<button class="cxm-btn ghost" data-cx="afaceget" data-id="' + esc(a.id) +
           '">用学习通里那张</button>');
    h.push('</div>');
    h.push('<div class="cxm-btns">');
    if (a.faceObjectId) {
      h.push('<button class="cxm-btn ghost" data-cx="afaceimg" data-id="' + esc(a.id) +
             '">刷新预览</button>');
      h.push('<button class="cxm-btn ghost" data-cx="afacedel" data-id="' + esc(a.id) +
             '">删掉这张</button>');
    }
    h.push('</div>');
        h.push('<div class="cxm-ahint">最多存 ' + MAX_FACE + ' 张，点哪张就切到哪张 —— ' +
           '换一张不用重新传，也不会把旧的那张冲掉。这张只给「拍照签到」用：' +
           '要人脸识别的场次本项目签不了（回学习通签）。</div>');

    h.push('<div class="cxm-sep"></div>');
    h.push('<div class="cxm-btns">');
    h.push('<button class="cxm-btn primary" data-cx="ause" data-id="' + esc(a.id) + '">切换到这个账号</button>');
    /* 「重新登录」= 用这个账号自己存着的手机号密码真登一次，罐子清空重建。
       它和「切换到这个账号」不是一回事：那个只是把这罐旧 cookie 灌回去，
       过期了照样过期。之前没有这颗按钮，界面上写着「去「账号」里重新登录一次」，
       点进来却找不到能重登的地方 —— 那句提示等于骂人。 */
    h.push('<button class="cxm-btn ghost" data-cx="arelogin" data-id="' + esc(a.id) + '">重新登录</button>');
    if (a.id !== MAIN_ID) {
      h.push('<button class="cxm-btn" data-cx="adel" data-id="' + esc(a.id) + '">删除</button>');
    }
    h.push('</div>');
    if (a.main) {
      /* 旧版本可能已经把这个记录整个写成了别人（名字、puid、cookie 一起）。
         那种情况自动对账救不回来 —— 只能让人点一下「按「学习」页重设」，
         重新只读拷贝一次并重新取身份。 */
      h.push('<div class="cxm-btns">' +
             '<button class="cxm-btn ghost" data-cx="areseed" data-id="' + esc(a.id) + '">' +
             '按「学习」页重设</button></div>');
      h.push('<div class="cxm-ahint">记录整个对不上了（名字也错）时用这个：' +
             '按「学习」页现在登录的那个人重新拷一次，cookie 和身份一起换。</div>');
    }
    h.push('</div>');
    return h.join('');
  }

  function renderAcct() {
    var d = ensureDom();
    var h = [];

    if (!S.accounts.length) {
      h.push('<div class="cxm-empty">还没有账号。<br>下面用手机号密码登录一个，' +
             '它就只存在这台手机里。</div>');
    } else {
      h.push('<div class="cxm-tip">点一个账号展开它 —— 设备码、身份和人脸照片都是<b>每个账号各自一份</b>。</div>');
      /* 账号操作（换设备码/存身份/重设/换照片）的反馈写在这里。
         以前它写进「加一个账号」那块，展开的账号在很上面，回话却掉到页底，
         看不见，像是没反应。 */
      if (S.pgMsg) h.push('<div class="cxm-tip">' + esc(S.pgMsg) + '</div>');
      for (var i = 0; i < S.accounts.length; i++) h.push(acctRow(S.accounts[i]));
    }

    h.push('<div class="cxm-sep"></div>');
    h.push('<div class="cxm-card">');
    h.push('<div class="cxm-tip" style="margin-top:0">加一个账号</div>');
    h.push('<div class="cxm-f"><label>手机号</label>' +
           '<input class="cxm-in" data-ai="phone" value="' + esc(S.draft.phone || '') +
           '" inputmode="tel" placeholder="学习通登录用的手机号"></div>');
    h.push('<div class="cxm-f"><label>密码</label>' +
           '<input class="cxm-in" data-ai="pwd" type="password" value="' + esc(S.draft.pwd || '') +
           '" placeholder="只用来登录，加密后存本机"></div>');
    h.push('<div class="cxm-btns">' +
           '<button class="cxm-btn primary" data-cx="aadd"' + (S.loginBusy ? ' disabled' : '') + '>' +
           (S.loginBusy ? '正在登录…' : '登录并加入') + '</button></div>');
    if (S.loginMsg) h.push('<div class="cxm-tip">' + esc(S.loginMsg) + '</div>');
    h.push('<div class="cxm-ahint">为什么要单独登录：签到请求认的是 cookie。' +
           '要把每个账号的 cookie 都存在本机，才可能在它们之间切。' +
           '登录只在学习通自己的登录接口上做一次，密码用系统的密钥加密后存进 CredStore。</div>');
    h.push('</div>');

    d.pgBody.innerHTML = h.join('');
  }

  function acctByIdInPage(id) {
    for (var i = 0; i < S.accounts.length; i++) if (S.accounts[i].id === id) return S.accounts[i];
    return null;
  }

  function onAcctInput(ev) {
    var el = ev.target;
    if (!el || !el.getAttribute) return;

    /* data-ae：直接改账号记录上的字段（设备码 / puid / 姓名 / 学校）。
       不重绘 —— 一边打字一边重绘会把光标顶掉。存盘交给「存下这一栏」。 */
    var f = el.getAttribute('data-ae');
    if (f) {
      var a = acctByIdInPage(el.getAttribute('data-id') || '');
      if (a) a[f] = el.value;
      return;
    }

    var d = el.getAttribute('data-ai');
    if (!d) return;
    S.draft[d] = el.value;
  }

  function onAcctClick(ev) {
    var el = ev.target;
    while (el && el !== D.pgBody && !(el.getAttribute && el.getAttribute('data-cx'))) {
      el = el.parentNode;
    }
    if (!el || !el.getAttribute) return;
    var act = el.getAttribute('data-cx');
    var id = el.getAttribute('data-id') || '';
    var a = acctByIdInPage(id);

    if (act === 'aedit') {
      S.acctEdit = (S.acctEdit === id) ? '' : id;
      renderAcct();
      return;
    }

    if (act === 'ause' && a) {
      setAcct(a.id);
      S.who = whoOf(a);
      S.acts = [];
      S.scanAt = 0;
      S.pgMsg = '';
      S.loginMsg = '';
      renderAcct();
      showToast('切到「' + (a.name || a.phone) + '」了');
      return;
    }

    if (act === 'arelogin' && a) {
      /* 真登一次。注意不能顺手 syncCookies(a)：登录失败时罐子是空的，
         写回账号表就把这个账号的 cookie 抹了 —— 那比不登还糟。 */
      if (S.loginBusy) return;
      if (!canReLogin(a)) {
        showToast('这个账号没存手机号密码，没法重登 —— 在下面填一次再登');
        S.acctEdit = a.id;
        renderAcct();
        return;
      }
      S.loginBusy = true;
      S.pgMsg = '正在重新登录 ' + (a.name || a.phone || '这个账号') + '…';
      renderAcct();
      reLogin(a).then(function (ok) {
        S.loginBusy = false;
        if (!ok) {
          S.pgMsg = '重新登录没成功 —— 密码可能改了，或者这次要图形验证码';
          renderAcct();
          return;
        }
        return fetchWho().then(function (w) {
          if (w) {
            a.puid = String(w.puid || a.puid || '');
            a.name = trim(w.name) || a.name || '';
            a.fid = trim(w.fid) || a.fid || '';
            a.uname = trim(w.uname) || a.uname || '';
            a.clientId = trim(w.clientId) || a.clientId || '';
            a.seedConflict = '';
          }
          a.jarUid = '';
          a.at = nowSec();
          syncCookies(a);
          S.pgMsg = '重新登录好了' + (a.name ? '：' + a.name + '（puid ' + a.puid + '）' : '');
          S.acts = [];
          S.scanAt = 0;
          renderAcct();
        });
      }).catch(function (e) {
        S.loginBusy = false;
        S.pgMsg = '重新登录失败：' + msgOf(e);
        renderAcct();
      });
      return;
    }

    if (act === 'asave' && a) {
      /* 手填的只有设备码一栏。trim 一遍：输入框里的空格肉眼看不见，
         但会原样进请求，服务端当它是另一个设备码。 */
      a.deviceCode = trim(a.deviceCode);
      var juid0 = jarUid(a.cookies);
      if (juid0) a.jarUid = (a.puid && juid0 !== a.puid) ? juid0 : '';
      accountsSave();
      S.pgMsg = a.deviceCode ? '设备码存下了（' + a.deviceCode.slice(0, 8) + '…）'
                             : '清空了，这个账号改用本机默认设备码';
      renderAcct();
      showToast('存下了');
      return;
    }

    if (act === 'adev' && a) {
      S.loginBusy = true; S.pgMsg = '正在换设备码…'; renderAcct();
      /* 主账号用本机默认那枚（CredStore 的 cx.sign.device），别的账号各存一份 */
      var nd = '';
      try { nd = String(window.Android.cxSignNewDeviceCode() || ''); } catch (e) { nd = ''; }
      if (!nd) {
        S.loginBusy = false; S.pgMsg = '设备码换不了（原生侧没响应）'; renderAcct(); return;
      }
      a.deviceCode = nd;
      if (a.id === MAIN_ID) { /* 主账号也记住：之后如果换了默认码，这条记录仍然是最新的 */ }
      accountsSave();
      S.loginBusy = false; S.pgMsg = '换好了：' + nd; renderAcct();
      return;
    }

    if (act === 'areseed' && a) {
      /* 强制重拷：清掉 seeded/对账标记，按「学习」页现在那个人重新来一遍。 */
      S.loginBusy = true; S.pgMsg = '正在按「学习」页重设…'; renderAcct();
      a.seeded = false;
      a.seedConflict = '';
      a.jarUid = '';
      a.puid = '';
      a.cookies = '[]';
      seedMain(a);
      var juid0 = jarUid(a.cookies);
      if (!juid0) {
        S.loginBusy = false;
        S.pgMsg = '「学习」页那边没登录，重设不了 —— 先去「学习」页连一次';
        renderAcct();
        return;
      }
      a.puid = juid0;
      accountsSave();
      /* 顺手把名字也取回来（现在罐子里是这个人，取身份才对得上） */
      withAcct(a, function () { return fetchWho(); }).then(function (w) {
        a.puid = w.puid; a.name = w.name || a.name; a.fid = w.fid || a.fid;
        a.uname = w.uname || a.uname; a.clientId = w.clientId || a.clientId;
        a.seeded = true; a.jarUid = ''; a.seedConflict = ''; a.at = nowSec();
        accountsSave();
        S.loginBusy = false;
        S.pgMsg = '重设好了：' + (w.name || '') + '（puid ' + w.puid + '）';
        renderAcct();
      }, function (e) {
        S.loginBusy = false;
        S.pgMsg = '拷到了 cookie（puid ' + juid0 + '），但身份没取到：' + msgOf(e);
        renderAcct();
      });
      return;
    }

    /* 取学习通里那张：加进备选库，并切成当前这张。 */
    if (act === 'afaceget' && a) {
      S.loginBusy = true; S.pgMsg = '正在从学习通取那张照片…'; renderAcct();
      withAcct(a, function () { return fetchProfileFace(); }).then(function (oid) {
        faceAdd(a, oid);
        accountsSave();
        loadFaceThumb(a, oid).catch(function () { /* 占位会留在小图上 */ });
        /* 传完只是「云盘里有了这张图」；要让服务端认这张脸，还得登记一次
           （不登记的话 check-face-result 会一直不给 enc）。 */
        regFace(a, oid).then(function () {
          S.pgMsg = '取到了，已经切成这一张' + '，也登记好了（' + oid + '）';
        }, function (e) {
          S.pgMsg = '取到了，已经切成这一张' + '（' + oid + '），但登记没成功：' + msgOf(e);
        }).then(function () { S.loginBusy = false; renderAcct(); });
      }).catch(function (e) {
        S.loginBusy = false;
        S.pgMsg = msgOf(e);
        renderAcct();
      });
      return;
    }

    /* 自己传一张：上传成功就进备选库（最多 MAX_FACE 张），并切过去。 */
    if (act === 'afaceup' && a) {
      S.loginBusy = true; S.pgMsg = '选一张照片…'; renderAcct();
      pickImage().then(function (dataUrl) {
        if (!dataUrl) return '';
        return shrinkImage(dataUrl, 1280).then(function (b64) {
          return withAcct(a, function () { return uploadImage(b64, a.puid || ''); });
        });
      }).then(function (oid) {
        if (!oid) { S.loginBusy = false; S.pgMsg = ''; renderAcct(); return; }
        faceAdd(a, oid);
        accountsSave();
        loadFaceThumb(a, oid).catch(function () { /* 占位会留在小图上 */ });
        /* 传完只是「云盘里有了这张图」；要让服务端认这张脸，还得登记一次
           （不登记的话 check-face-result 会一直不给 enc）。 */
        regFace(a, oid).then(function () {
          S.pgMsg = '换好了，已经切成这一张' + '，也登记好了（' + oid + '）';
        }, function (e) {
          S.pgMsg = '换好了，已经切成这一张' + '（' + oid + '），但登记没成功：' + msgOf(e);
        }).then(function () { S.loginBusy = false; renderAcct(); });
      }).catch(function (e) {
        S.loginBusy = false;
        S.pgMsg = msgOf(e);
        renderAcct();
      });
      return;
    }

    /* 点一张备选：只是改「用哪张」，不重新上传，也不清掉别的。 */
    if (act === 'afacesel' && a) {
      var selOid = el.getAttribute('data-oid') || '';
      if (!selOid) return;
      if (selOid === a.faceObjectId) {
        S.pgMsg = '现在用的就是这一张';
        renderAcct();
        return;
      }
      faceSelect(a, selOid);
      S.pgMsg = '切到这一张了（' + selOid + '）';
      renderAcct();
      return;
    }

    /* 删一张（默认删当前这张）：删完顺位到第一张，不会把账号搞成「没有人脸」。 */
    if (act === 'afacedel' && a) {
      var delOid = el.getAttribute('data-oid') || a.faceObjectId;
      if (!faceImagesOf(a).length) return;
      faceDrop(a, delOid);
      accountsSave();
      S.pgMsg = '删了（还剩 ' + faceImagesOf(a).length + ' 张）';
      renderAcct();
      return;
    }

    if (act === 'afaceimg' && a) {
      if (!a.faceObjectId) return;
      a.faceThumb = '';
      delete S.faceThumbTried[a.id + ':' + (a.faceObjectId || '')];
      S.pgMsg = '正在取预览…';
      renderAcct();
      loadFaceThumb(a).then(function () {
        S.pgMsg = '';
        renderAcct();
      }, function (e) {
        S.pgMsg = msgOf(e);
        renderAcct();
      });
      return;
    }

    if (act === 'adel' && a) {
      removeAccount(a.id);
      S.acctEdit = '';
      if (S.acctId === a.id || !curAcct()) S.who = whoOf(curAcct());
      renderAcct();
      showToast('删了');
      return;
    }

    if (act === 'aadd') {
      if (S.loginBusy) return;
      var phone = trim(S.draft.phone);
      var pwd = String(S.draft.pwd || '');
      if (!phone || !pwd) { S.loginMsg = '手机号和密码都要填'; renderAcct(); return; }
      S.loginBusy = true;
      S.loginMsg = '正在登录…（要连学习通，可能几秒）';
      renderAcct();
      addAccount(phone, pwd).then(function (na) {
        S.draft = { phone: '', pwd: '' };
        S.loginBusy = false;
        S.loginMsg = '加好了：' + (na.name || na.phone);
        S.acctEdit = na.id;
        renderAcct();
      }).catch(function (e) {
        S.loginBusy = false;
        S.loginMsg = msgOf(e);
        renderAcct();
      });
      return;
    }
  }


  /**
   * 标出「已经签过、但这场还没结束」的条目。
   *
   * 依据：GET `newsign/preSign?...&activePrimaryId=<aid>` 返回的 HTML 里，
   * 签过的那一页有 `var signstatus = N;`（1/2/3/9 都算签过），没签过的那页
   * 没有这行 —— 参考实现 `checkAlreadySign` 就是认这两个模板。
   *
   * 🔴 为什么不看「签到成功」这几个字：签过和没签过两页模板里都带「签到成功」
   *    和「知道了」（未签那页是同一套样板），只看文字会把没签的判成签过了。
   *
   * 成本：每场一次 GET。所以只查还没结束的（live !== false）、一次最多
   * PROBE_MAX 条，串行、查完就记在 act.signed 上不再重复查。
   */
  var PROBE_MAX = 8;

  function probeSigned() {
    var who = S.who;
    if (!who) return;
    var todo = [];
    for (var i = 0; i < S.acts.length && todo.length < PROBE_MAX; i++) {
      var a = S.acts[i];
      if (a.live === false) continue;      // 已结束的查了也没意义
      if (a.signed !== undefined) continue; // 查过了
      todo.push(a);
    }
    if (!todo.length) return;

    var chain = Promise.resolve();
    todo.forEach(function (a) {
      chain = chain.then(function () {
        return http('GET', preSignUrlOf(a, who), '', K.REF,
                    { 'X-Requested-With': 'XMLHttpRequest' })
          .then(function (r) {
            /* 拿不到（网络/风控/换班）就记成 null：界面上什么都不标，
               而不是标成「没签」—— 那是猜。 */
            var was = a.signed;
            a.signed = (r && r.status === 200) ? signedInPage(String(r.body || '')) : null;
            /* 只在真的变了才重绘：每场都重绘一次会把用户正在填的坐标
               输入框连焦点一起刷掉（这一串探测是列表出来之后才跑的）。 */
            if (was !== a.signed && S.page === 'sign' && S.cur) paint();
          }, function () { a.signed = null; });
      });
    });
    return chain.catch(function () {});
  }

  /* ---------------------------------------------------------------- 地图选点
   *
   * 为什么自己拼瓦片、不用地图 SDK：
   *   参考项目用的是百度地图 SDK（MapView + LocationClient + GeoCoder），
   *   那是 Gradle 依赖 + apk 里几百 KB 的 so。这个工程没有 Gradle，
   *   请求闸（NativeBridge.allowedRequestUrl）也只放行学习通/慧生活/趣智校园
   *   那几个域名 —— 引不进 SDK，也不该为了选个坐标去加一堆域名。
   *   所以这里只做一件事：把高德的栅格瓦片当 <img> 铺上去，拖动平移、
   *   中心十字准星就是「选中的点」。瓦片是 https 图源，index.html 的 CSP
   *   本来就允许 img-src https:，不新增任何权限、不改请求闸。
   *
   * 坐标系：高德瓦片是 GCJ-02，签到要的也是 GCJ-02（学习通自己的地图用的是
   *   高德），所以「在瓦片上点的位置」可以直接用；手机 GPS 给的 WGS84
   *   要先 wgs2gcj 再拿来定位。
   */

  var MAP = {
    open: false, act: null,
    lat: 0, lng: 0, z: 17,
    cx: 0, cy: 0,
    drag: null
  };

  function mercX(lng, z) { return (lng + 180) / 360 * 256 * Math.pow(2, z); }
  function mercY(lat, z) {
    var r = lat * Math.PI / 180;
    return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 256 * Math.pow(2, z);
  }
  function invX(x, z) { return x / (256 * Math.pow(2, z)) * 360 - 180; }
  function invY(y, z) {
    var n = Math.PI - 2 * Math.PI * y / (256 * Math.pow(2, z));
    return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  /* 高德栅格瓦片。webrd0{1..4} 是同一个服务的四台机器，轮着用能少点排队；
     style=8 是「路网 + 注记」，比纯底图好认楼。 */
  function tileUrl(x, y, z) {
    var n = (x + y) % 4 + 1;
    return 'https://webrd0' + n + '.is.autonavi.com/appmaptile?lang=zh_cn' +
           '&size=1&scale=1&style=8&x=' + x + '&y=' + y + '&z=' + z;
  }

  function mapSync() {
    MAP.cx = mercX(MAP.lng, MAP.z);
    MAP.cy = mercY(MAP.lat, MAP.z);
  }

  function mapPaint() {
    if (!MAP.open || !D || !D.mapView) return;
    var v = D.mapView;
    var w = v.clientWidth || 360, h = v.clientHeight || 480;
    var left = MAP.cx - w / 2, top = MAP.cy - h / 2;
    var z = MAP.z, scale = Math.pow(2, z);
    var tx0 = Math.floor(left / 256), tx1 = Math.floor((left + w) / 256);
    var ty0 = Math.floor(top / 256), ty1 = Math.floor((top + h) / 256);
    var max = scale - 1, html = [], seen = {};

    for (var ty = ty0; ty <= ty1; ty++) {
      if (ty < 0 || ty > max) continue;
      for (var tx = tx0; tx <= tx1; tx++) {
        var k = ((tx % scale) + scale) % scale;
        var key = k + '_' + ty + '_' + z;
        if (seen[key]) continue;
        seen[key] = 1;
        html.push('<img src="' + tileUrl(k, ty, z) + '" style="left:' +
                  Math.round(tx * 256 - left) + 'px;top:' +
                  Math.round(ty * 256 - top) + 'px" alt="">');
      }
    }
    v.innerHTML = html.join('') + '<i class="cxm-cross"></i>';

    var co = D.mapCo;
    if (co) {
      co.innerHTML = '中心：' + num6(MAP.lat) + ', ' + num6(MAP.lng) +
        '<br>拖动地图挪动准星（GCJ-02，学习通认的那套）';
    }
  }

  function mapOpen(act, seed) {
    ensureDom();
    MAP.act = act || null;
    MAP.from = S.page;   // 关地图的时候回哪一页
    /* 🔴 判据是「谁打开的地图」，不是「有没有带坐标」：
       从地址库点「在地图上挑」时草稿多半还是空的，seed 是 undefined ——
       以前用 !!seed 判，就是从地址库进去也当成普通地图，点「用这里」什么都不做
       （act 是 null，直接 return），看着像按钮坏了。 */
    MAP.forSpot = (S.page === 'spots') || !!seed;
    /* 打开时站在哪儿：手填的 > 签到点 > 学校一带 —— 都没有也不白屏，
       瓦片铺出来就是一张能拖的地图。 */
    var loc = act ? locOf(act) : null;
    var spots = spotsLoad();
    var lat, lng;
    if (seed && isFinite(Number(seed.lat)) && isFinite(Number(seed.lng))) {
      lat = Number(seed.lat); lng = Number(seed.lng);
    } else {
      lat = loc ? Number(loc.lat) : (act && act.pointLat ? Number(act.pointLat)
            : (spots.length ? Number(spots[0].lat) : 46.6046));
      lng = loc ? Number(loc.lng) : (act && act.pointLng ? Number(act.pointLng)
            : (spots.length ? Number(spots[0].lng) : 125.1568));
    }
    var p = normLatLng(lat, lng) || { lat: 46.6046, lng: 125.1568 };
    MAP.lat = p.lat; MAP.lng = p.lng; MAP.z = 17; MAP.open = true;
    mapSync();
    /* 面板先收起来：地图是整屏不透明的一层，留着面板只会让它出现在
       无障碍树里（读屏两层一起念），视觉上也看不见 —— 和账号页一个道理。 */
    if (D.mask) D.mask.hidden = true;
    /* 底下的整页（地址库）也要收 —— 它是整屏不透明的，留着会跟地图一起进无障碍树。 */
    if (D.pg) D.pg.hidden = true;
    D.map.hidden = false;
    mapPaint();
    /* 首帧 clientWidth 可能还是 0（刚 hidden=false），下一帧再画一次 */
    setTimeout(mapPaint, 30);
  }

  function mapClose() {
    /* 🔴 was 这个前提不能少：没有它，close() 里那次「顺带收地图」会把刚藏好的
       面具又点亮，面板就永远关不掉（✕ 和点空白都像没反应）。 */
    var was = MAP.open;
    var from = MAP.from;
    MAP.open = false;
    MAP.drag = null;
    MAP.forSpot = false;
    if (D && D.map) D.map.hidden = true;
    /* 从地址库打开的地图，关掉要回到地址库页（面板先不露）。 */
    if (from === 'spots' && D && D.pg && S.page === 'spots') D.pg.hidden = false;
    if (was && D && D.mask && S.page === 'sign') D.mask.hidden = false;
  }

  function mapUseHere() {
    /* 地址库那一页打开的地图：结果写进草稿，回去接着改名字。 */
    if (MAP.forSpot) {
      S.spotDraft.lat = num6(MAP.lat);
      S.spotDraft.lng = num6(MAP.lng);
      mapClose();
      if (S.page === 'spots') renderSpots();
      showToast('填好了：' + S.spotDraft.lat + ', ' + S.spotDraft.lng);
      return;
    }
    var act = MAP.act;
    if (!act) return;
    S.inputs[act.id + ':lat'] = num6(MAP.lat);
    S.inputs[act.id + ':lng'] = num6(MAP.lng);
    mapClose();
    showToast('位置填好了：' + num6(MAP.lat) + ', ' + num6(MAP.lng));
    paint();
  }

  /**
   * 取一次定位（必要时先弹权限）。
   *
   * 安卓的定位是**危险权限**，第一次用得先问。原生那边弹框是异步的，
   * 结果从 `window.__cxLocPerm(0|1)` 回来 —— 这里包一层 Promise，
   * 谁调都只是 `.then`。
   *
   * 🔴 不给权限也**不算失败**：调用方要么退到「在地图上选」，
   *    要么就让人手动填坐标。签到本身从不依赖 GPS。
   */
  function locateOnce() {
    if (!N || !N.locate) {
      return Promise.reject(mk('这个版本还不会取定位，用「在地图上选」', 'loc'));
    }
    var needPerm = true;
    try {
      if (window.Android && typeof Android.cxHasLocPermission === 'function') {
        needPerm = String(Android.cxHasLocPermission()) !== '1';
      }
    } catch (e) { needPerm = true; }

    if (!needPerm) return N.locate();

    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        window.__cxLocPerm = null;
        reject(mk('权限弹框没等到结果 —— 去系统设置里给「东油通」位置权限，或者在地图上选', 'loc'));
      }, 60000);

      window.__cxLocPerm = function (ok) {
        if (done) return;
        done = true;
        window.__cxLocPerm = null;
        clearTimeout(timer);
        if (!ok) {
          reject(mk('没给位置权限 —— 用「在地图上选」也能填', 'loc'));
          return;
        }
        N.locate().then(resolve, reject);
      };

      try {
        Android.cxAskLocPermission();
      } catch (e) {
        if (done) return;
        done = true;
        window.__cxLocPerm = null;
        clearTimeout(timer);
        reject(mk('要权限失败：' + e, 'loc'));
      }
    });
  }

  /** 手机定位 → GCJ-02 → 地图挪过去（顺手把坐标填上）。 */
  function mapHere() {
    showToast('正在取定位…');
    locateOnce().then(function (j) {
      if (!j || !j.ok) {
        showToast((j && j.msg) || '取定位失败 —— 拖动地图选一个点');
        return;
      }
      var g = wgs2gcj(Number(j.lat), Number(j.lng));
      MAP.lat = g.lat; MAP.lng = g.lng; MAP.z = 18;
      mapSync(); mapPaint();
      showToast('定位到了（' + (j.src === 'live' ? '刚取的' : '上次的') + '，精度约 ' +
                Math.round(Number(j.acc) || 0) + ' 米）—— 不准就拖一下准星');
    }).catch(function (e) {
      showToast(msgOf(e) || '取定位失败 —— 拖动地图选一个点');
    });
  }

  /** 拖动：按下记起点，移动时按像素反推中心经纬度。 */
  function mapBindDrag() {
    var v = D.mapView;
    function start(x, y) { MAP.drag = { x: x, y: y }; }
    function move(x, y) {
      if (!MAP.drag) return;
      MAP.cx -= (x - MAP.drag.x);
      MAP.cy -= (y - MAP.drag.y);
      MAP.drag = { x: x, y: y };
      MAP.lng = invX(MAP.cx, MAP.z);
      MAP.lat = invY(MAP.cy, MAP.z);
      mapPaint();
    }
    function stop() { MAP.drag = null; }

    if (window.PointerEvent) {
      v.addEventListener('pointerdown', function (ev) { start(ev.clientX, ev.clientY); });
      v.addEventListener('pointermove', function (ev) {
        if (MAP.drag) ev.preventDefault();
        move(ev.clientX, ev.clientY);
      });
      v.addEventListener('pointerup', stop);
      v.addEventListener('pointercancel', stop);
      v.addEventListener('pointerleave', stop);
    } else {
      v.addEventListener('touchstart', function (ev) {
        var t = ev.touches[0]; if (t) start(t.clientX, t.clientY);
      }, { passive: true });
      v.addEventListener('touchmove', function (ev) {
        var t = ev.touches[0]; if (t) { ev.preventDefault(); move(t.clientX, t.clientY); }
      }, { passive: false });
      v.addEventListener('touchend', stop);
      v.addEventListener('touchcancel', stop);
      v.addEventListener('mousedown', function (ev) { ev.preventDefault(); start(ev.clientX, ev.clientY); });
      v.addEventListener('mousemove', function (ev) { move(ev.clientX, ev.clientY); });
      v.addEventListener('mouseup', stop);
      v.addEventListener('mouseleave', stop);
    }
  }

  function mapZoom(d) {
    var z = Math.min(19, Math.max(12, MAP.z + d));
    if (z === MAP.z) return;
    MAP.z = z;
    mapSync();
    mapPaint();
  }

  /* ---------------------------------------------------------------- 扫码 */

  var SCAN = { stream: null, timer: 0, canvas: null, ctx: null, aid: '', mode: '' };

  function scanStop() {
    if (SCAN.timer) { clearInterval(SCAN.timer); SCAN.timer = 0; }
    var s = SCAN.stream;
    SCAN.stream = null;
    if (s) { try { s.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} }
    var v = D && D.video;
    if (v) { try { v.pause(); } catch (e) {} try { v.srcObject = null; } catch (e) {} }
    if (D) D.scan.hidden = true;
  }

  /** 自己的扫码。**不复用 app.js 的 wtScanOpen** —— 那个按 mode 分流结果
   *  （water/qzxy/wash），加一个 mode 就要改 app.js，这个模块的约定是不动它。
   *  但 jsQR 是全局按需加载的（wtLoadJsQR），那一份照用。
   *
   *  两种用法：
   *    scanStart(aid)   —— 扫到的内容填进那条活动的二维码输入框；
   *    scanStart('', 'free') —— 「扫一下老师的码」：不看列表，直接照着码里
   *      的 aid 去问签到信息，问出类型再决定怎么签（参考实现
   *      `getScannedQRCodeDestination` 就是这么干的 —— 码里的 aid 才算数，
   *      活动不在自己列表里也能签）。 */
  function scanStart(aid, mode) {
    ensureDom();
    var load = window.wtLoadJsQR;
    if (typeof load !== 'function') {
      showToast('这台设备没有扫码组件，直接粘贴二维码内容');
      return;
    }
    SCAN.aid = aid || '';
    SCAN.mode = mode || '';
    D.scan.hidden = false;
    D.scanTip.textContent = '正在打开相机…';

    load().then(function (ok) {
      if (!ok || typeof window.jsQR !== 'function') {
        D.scanTip.textContent = '扫码组件没装上 —— 取消后直接粘贴二维码内容';
        return;
      }
      return navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } }, audio: false
      }).then(function (stream) {
        SCAN.stream = stream;
        D.video.srcObject = stream;
        D.scanTip.textContent = '把老师那个二维码放进画面';
        var p = D.video.play();
        if (p && p.catch) p.catch(function () { /* 静音自动播放，个别 WebView 会拒 */ });
        SCAN.timer = setInterval(scanTick, 170);
      });
    }).catch(function () {
      D.scanTip.textContent = '相机打不开（可能没给权限）—— 取消后直接粘贴二维码内容';
    });
  }

  function scanTick() {
    var v = D.video;
    if (!v || !v.videoWidth) return;
    var w = v.videoWidth, h = v.videoHeight;
    /* 缩到 640 宽再解：手机原图 jsQR 要扫全部像素，低端机会掉到个位数帧。 */
    var scale = Math.min(1, 640 / w);
    var cw = Math.round(w * scale), ch = Math.round(h * scale);
    if (!SCAN.canvas) {
      SCAN.canvas = document.createElement('canvas');
      SCAN.ctx = SCAN.canvas.getContext('2d', { willReadFrequently: true });
    }
    SCAN.canvas.width = cw;
    SCAN.canvas.height = ch;
    try {
      SCAN.ctx.drawImage(v, 0, 0, cw, ch);
      var img = SCAN.ctx.getImageData(0, 0, cw, ch);
      var got = window.jsQR(img.data, cw, ch);
      if (got && got.data) {
        if (SCAN.mode === 'free') {
          var text = got.data;
          scanStop();
          adoptQr(trim(text));
          return;
        }
        var aid = SCAN.aid;
        S.inputs[aid + ':qr'] = got.data;
        scanStop();
        paint();
        showToast('扫到了，点「签」');
      }
    } catch (e) {
      /* 单帧解不出来是常态，继续下一帧 */
    }
  }

  /**
   * 「扫一下老师的码」：不看列表，直接照码里的 aid 去问签到信息，问出
   * otherId 再决定怎么签。
   *
   * 参考实现 `getScannedQRCodeDestination` 是同一套口径 —— **码里的 aid 才
   * 算数**：活动不在自己的列表里（别的班的、列表还没刷出来、老师刚发的）也
   * 能签。这里把问到的类型当成列表里的一条插进去，后面的输入框、滑块、人脸
   * 全部复用，不另写一条提交路径。
   */
  function adoptQr(text) {
    if (S.busy) return;
    var qr;
    try { qr = parseQr(text); } catch (e) { note(null, msgOf(e), 'err'); paint(); return; }
    var aid = trim(qr.aid);
    if (!aid) {
      note(null, '这个码里没有活动 id —— 可能不是签到二维码，或者得用相册里那张原图', 'err');
      paint();
      return;
    }
    var cw = whoOf(curAcct());
    if (!cw) { showToast('这个账号还没有身份 —— 点「取身份」'); return; }
    S.who = cw;
    var had = actById(aid);
    if (had) {
      S.inputs[aid + ':qr'] = text;
      S.opened[aid] = true;
      note(had, '码填进去了 —— 点「签到」', 'info');
      paint();
      return;
    }
    S.busy = true;
    S.scanMsg = '正在问这个码是哪一场…';
    paint();
    withAcct(curAcct(), function () { return signInfo(aid); }).then(function (info) {
      var oid = trim(info.otherId);
      var s = SIGNS[oid];
      if (!s) {
        throw mk('这个码指向的签到类型（otherId=' + (oid || '空') + '）签不了 —— 回学习通点一下', 'other');
      }
      /* 列表里没有它：按 signInfo 里的课程信息造一条，剩下的流程一模一样 */
      var pseudo = {
        id: String(aid), title: trim(info.nameOne) || '扫码签到', course: '',
        courseId: trim(info.courseId), classId: trim(info.clazzid || info.classId),
        fid: cw.fid, otherId: oid, kind: s.k, kindName: s.n, tip: s.tip,
        ext: '', state: '扫码', startAt: nowSec(), endAt: 0, info: info
      };
      S.acts.unshift(pseudo);
      /* 按类型把扫到的东西填到对应的那一栏。只有「二维码签到」能吃这个码：
         它是实时码，enc 就在里面。别的类型（签到码/手势）码里那串不是老师
         要的那一位，填进去只会让人以为填好了，所以不填。 */
      if (s.k === 'qr') S.inputs[aid + ':qr'] = text;
      S.opened[aid] = true;
      if (s.k === 'loc') loadPoint(pseudo);
      note(null, '扫到一个' + s.n + '，在上面那条里签', 'info');
    }).catch(function (e) {
      note(null, msgOf(e), 'err');
    }).then(function () {
      S.busy = false;
      S.scanMsg = '';
      paint();
    });
  }

  /* ---------------------------------------------------------------- 开 / 关 */
  function open() {
    ensureDom();
    D.mask.hidden = false;
    S.open = true;

    /* ① 账号表（加密存在 CredStore 里）。「学习」页那个账号只做一次只读拷贝，
       拷完就是普通账号，之后所有切换都只动签到罐子。 */
    accountsLoad();
    var m = ensureMain();

    /* `_main` 第一次建出来的时候可能还没有身份。这里补一次，但**先认 cookie**：
       罐子里的 `_uid` 才是这份登录态真的属于谁；那个全局身份缓存（loadWho）
       是「最后一次取身份的人」，换了账号就会指向别人 —— 正是主账号变成马京奥
       的另一条路。所以缓存只在 puid 与之相符时才拿来补名字。 */
    if (m && !m.puid) {
      var juid = jarUid(m.cookies);
      var w0 = loadWho();
      if (juid) {
        m.puid = juid;
        m.jarUid = juid;
        if (w0 && w0.puid === juid) {
          m.name = w0.name || m.name;
          m.fid = w0.fid || m.fid;
          m.uname = w0.uname || m.uname;
          m.clientId = w0.clientId || m.clientId;
        }
        accountsSave();
      } else if (w0 && w0.puid) {
        m.puid = w0.puid; m.name = w0.name || m.name; m.fid = w0.fid || m.fid;
        m.uname = w0.uname || m.uname; m.clientId = w0.clientId || m.clientId;
        accountsSave();
      }
    }

    S.who = whoOf(curAcct());
    if (S.who) deviceCode();
    paint();
    /* 只有「知道是谁」且列表从来没扫过时才自动扫一次 —— 每次打开都扫会
       变成「进一次面板打十几个请求」，那正是风控认的那种节奏。 */
    if (S.who && !S.acts.length && !S.busy && nowSec() - S.scanAt > 60) refresh();
  }

  function close() {
    scanStop();
    /* 🔴 这里以前要把罐子「还给主账号」—— 因为那时罐子是全进程共用的，
       留在别人的罐子里会让「学习」页、桌面小组件全部按别人的身份发请求。
       现在签到走的是自己的罐子，不存在还不还的问题：关掉就是关掉，
       「学习」页那份从头到尾没被动过。 */
    S.wait = null;
    S.cap = null;
    S.faceMsg = '';
    /* 🔴 先收地图、再藏面具。mapClose 在「回到面板」时会把面具点亮，
       顺序反过来的话刚藏好又亮一次 —— 表现就是「弹窗召出来关不掉」。 */
    mapClose();
    if (D) { D.mask.hidden = true; D.pg.hidden = true; }
    S.page = 'sign';
    S.open = false;
  }

  /* ==================================================================
   * 九、暗门：功能页标题按住三秒
   * ================================================================== */

  function attachKnock() {
    var page = document.getElementById('page-campus');
    if (!page) return;
    var title = page.querySelector('.pagehead h1');
    if (!title) return;
    if (title.getAttribute('data-cxsign-knock')) return;
    title.setAttribute('data-cxsign-knock', '1');

    /* 长按会选中文字、弹系统菜单，那一排高亮等于把暗门写脸上。
       和 #updTitle 一样禁掉选中/长按菜单（见 app.css 里那段注释）。 */
    title.style.webkitUserSelect = 'none';
    title.style.userSelect = 'none';
    title.style.webkitTouchCallout = 'none';
    title.style.touchAction = 'manipulation';

    var timer = 0;
    var sx = 0;
    var sy = 0;

    function stop() {
      if (timer) { clearTimeout(timer); timer = 0; }
    }

    function start(x, y) {
      stop();
      sx = x; sy = y;
      timer = setTimeout(function () {
        timer = 0;
        /* 按住三秒手指会发麻，给一下震动回应「收到了」，否则人不知道
           自己是按够了还是没按够 —— 这个手势没有别的可见进度。 */
        try { if (navigator.vibrate) navigator.vibrate(14); } catch (e) { /* 不支持就算了 */ }
        open();
      }, HOLD_MS);
    }

    /* 手指一挪就当是在滑页面：取消。没有这条，单手划屏幕时压在标题上的
       那一下会照样计时，滑到一半面板自己弹出来。 */
    function move(x, y) {
      if (!timer) return;
      if (Math.abs(x - sx) > HOLD_SLOP || Math.abs(y - sy) > HOLD_SLOP) stop();
    }

    if (window.PointerEvent) {
      title.addEventListener('pointerdown', function (e) { start(e.clientX, e.clientY); });
      title.addEventListener('pointermove', function (e) { move(e.clientX, e.clientY); });
      title.addEventListener('pointerup', stop);
      title.addEventListener('pointercancel', stop);
      title.addEventListener('pointerleave', stop);
    } else {
      /* 老 WebView 没有 Pointer Events：触摸走一套，鼠标再走一套。 */
      title.addEventListener('touchstart', function (e) {
        var t = e.touches && e.touches[0];
        if (t) start(t.clientX, t.clientY);
      }, { passive: true });
      title.addEventListener('touchmove', function (e) {
        var t = e.touches && e.touches[0];
        if (t) move(t.clientX, t.clientY);
      }, { passive: true });
      title.addEventListener('touchend', stop);
      title.addEventListener('touchcancel', stop);
      title.addEventListener('mousedown', function (e) { start(e.clientX, e.clientY); });
      title.addEventListener('mousemove', function (e) { move(e.clientX, e.clientY); });
      title.addEventListener('mouseup', stop);
      title.addEventListener('mouseleave', stop);
    }

    /* 长按在部分 WebView 上还会弹「复制/搜索」菜单，直接掐掉。 */
    title.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    /* 页面被切走 / 锁屏时计时器不该继续跑 —— 回来会莫名其妙看见面板。 */
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', stop);
  }

  /* app.js 可能在这次 defer 执行之后才把页面结构挂好（不同版本不一样），
     所以既在 DOMContentLoaded 挂一次，也在 load 之后再补一次；attachKnock
     自己带幂等标记，重复调不会挂两次监听。 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachKnock);
  } else {
    attachKnock();
  }
  window.addEventListener('load', attachKnock);

  /* 给对拍/调试留一个口子（`_test` 那一套不在这个模块里，这里只是方便
     在 Chrome 里手验几个纯函数）。 */
  window.CxSign = {
    ver: MOD,
    open: open,
    close: close,
    _pure: {
      parseQr: parseQr,
      judge: judge,
      parseActives: parseActives,
      formOf: formOf,
      signedInPage: signedInPage,
      locJson: locJson,
      extBody: extBody,
      distM: distM,
      spotsLoad: spotsLoad,
      jarUid: jarUid,
      unent: unent,
      stateText: stateText,
      groupCourses: groupCourses,
      normLatLng: normLatLng,
      wgs2gcj: wgs2gcj,
      /* 这两个是「主账号被别人顶掉」那套对账逻辑的核心，纯函数式地依赖
         Android 的那三个接口，所以对拍脚本里能直接喂假罐子验它。 */
      seedMain: seedMain,
      auditMain: auditMain
    }
  };
})();
