# 把 ChaoxingSignFaker 的签到能力搬进东油通 —— 实施方案

> 状态：**设计稿**。本文件只写方案，`web/`、`android/` 里一行代码都没动。
> 参考实现：[aquamarine5/ChaoxingSignFaker](https://github.com/aquamarine5/ChaoxingSignFaker)（AGPL-3.0，Kotlin + Compose + OkHttp）。
> 本地样本：`/tmp/csf_ref`（`git clone --depth 1` 浅克隆，只读参考）。

---

## 0. 一句话结论

**「嵌入」不可能，「重写协议层」可行。**

参考仓库是 Kotlin/Compose 应用，东油通是「Java 壳 + 纯 JS 前端、无 Gradle、构建靠 `android/build_apk.py` 手工 javac/d8」的网页应用。两个工程之间没有可复用的二进制或源码模块（Kotlin 运行时、OkHttp、fastjson2、Compose、DataStore 一个都不能引进来）。

但参考仓库真正值钱的部分是**协议**：签到链路的 URL、参数、返回值判定表、绕过镜像域名的手法、以及它踩过的坑（403 要重登一次、`ext` 必须原样回放、`deviceCode` 撞了会报「同一设备不允许重复签到」）。这部分逐条都能用「`cxHttp` + 字符串处理」在东油通现有的 JS 层里重写出来。

**结论：可做，工作量集中在 4 件事**——补齐 `ext/otherId`、拿到 `puid/name/fid`、把签到请求串成一条能自我解释的状态机、以及一条新的 `deviceCode` 生命周期。

---

## 1. 两个工程的差异（决定了落地形态）

| 维度 | ChaoxingSignFaker | 东油通 | 影响 |
|---|---|---|---|
| 语言 | Kotlin（120 个 `.kt`） | Java 壳 ~30 个类 + JS（`app.js` 22952 行 / `native.js` 8752 行） | 只能重写，不能链接 |
| 构建 | Gradle + AndroidX + Compose | `py android/build_apk.py`，`javac`+`d8`，**无依赖管理** | 任何第三方 jar 都要人工塞 `android/libs/` 并改构建脚本 |
| HTTP | OkHttp3 + 自定义 Interceptor | `HttpURLConnection`，JS 侧 `Android.req2` → `NativeBridge.doReq` | **镜像域名回落要靠 JS 自己判断**（没有 Interceptor） |
| JSON | fastjson2 | 手写正则 / `JSON.parse` | 判定表要改成字符串/正则匹配 |
| 状态 | DataStore(protobuf) | `CredStore`（SharedPreferences）+ `localStorage` | `deviceCode`/`puid` 存哪要说清 |
| 定位/相机 | 系统 API 直调 | 无定位权限（`AndroidManifest.xml` 只有 INTERNET/CAMERA/NFC 等 8 项） | 位置签到要新加权限与运行时申请 |
| 账号模型 | 多账号池 | 单账号（学号+密码） | 多账号整块砍掉 |

**架构分层硬规矩（`CxNet.java` 注释）**：「Java 只管发请求和带 cookie，解析全在 JS」。
⇒ 签到逻辑**主体写在 `web/native.js`**，Java 只加三样非它不可的东西：请求闸放行、设备信息 RSA、定位取值。

---

## 2. 参考实现到底做了什么（协议层事实清单）

### 2.1 一次签到的完整请求序列

```
① GET  .../v2/apis/active/student/activelist      ← 东油通已有（cxActiveList）
       拿 data[].ext / otherId / id(=activeId)
② POST .../newsign/preSign                        ← 新增（预签，服务端开闸）
       query: courseId classId activePrimaryId general=1 sys=1 ls=1 appType=15 uid=puid isTeacherViewOpen=0
       form : ext=<①拿到的 ext 原文>
       403 → 重新登录一次再试一遍；再 403 = 会话废了
       302 或含「校验失败，未查询到活动数据」= 没权限
③ GET  .../pptSign/analysis?vs=1&DB_STRATEGY=RANDOM&aid=<activeId>    ← 新增（埋点，缺了它提交不可能成）
       正则 code='\+'([a-f0-9]+)' 取出 code
④ GET  .../pptSign/analysis2?DB_STRATEGY=RANDOM&code=<code>           ← 新增，不读 body
⑤ [可选] GET .../v2/apis/active/getPPTActiveInfo?activeId=            ← 新增
       ifNeedVCode / openCheckFaceFlag / ifopenAddress / otherId / ifrefreshewm
⑥ [可选] 按 otherId 取「钥匙」
       5 签到码 → 用户输入；checkSignCode 预校验
       3 手势   → GET mobilewx.../stuSignController/preSign?activeId=&puid=
                  正则 id="signCode"\s+value="([^"]+)" 直接拿到手势码（**不用看老师屏幕**）
       2 二维码 → 扫（东油通已有 jsqr.js）/ 或解析老师发的链接
       4 位置   → 取 GPS 或手选坐标
       0 拍照   → 传图到 pan-yz.chaoxing.com/upload 换 objectId
⑦ POST .../pptSign/stuSignajax                    ← 新增（唯一真正提交的一步）
       原 query 参数整体搬进 form body
       header: Content-Type: application/x-www-form-urlencoded; charset=UTF-8
               X-Requested-With: XMLHttpRequest
       Referer: ②的 URL（去 query）
```

### 2.2 `stuSignajax` 公共参数

`activeId, courseId, classId, uid=puid, clientip='', appType=15, ifTiJiao=1,
fid=<configuredFid>, name=<真实姓名>, deviceCode, enc2=<signEnc2>,
vpProbability=-1, vpStrategy='', validate=<验证码>`

- `location` = `{"result":1,"latitude":"%.6f","longitude":"%.6f","address":"…"}`
- `locationResult` = 同结构，但带 `"mockData":"{\"strategy\":0,\"probability\":-1}"`
- 人脸（不做）：`currentFaceId, ifCFP=0, faceEnc, faceCode, faceFailConfirmed=0`

### 2.3 返回值判定表（`checkSignResult`，**这是整套东西的灵魂**）

| 响应体 | 含义 | 东油通该怎么说 |
|---|---|---|
| `success` | 成功 | 「已签到」 |
| `success2` | 迟到 / 已结束 | 「这场已经结束了」 |
| `您已签到过了` | 重复 | 「你早就签过了」 |
| `同一设备不允许重复签到` | deviceCode 撞了 | 换 deviceCode 重试一次 |
| `validate` / `validate_xxx` | 要滑动验证码 | **转人工**（见 §7.4） |
| `errorLocation_<距离>` | 超出范围 | 「离教室还有 X 米」 |
| `checkFace_xxx` | 要人脸 | 转人工 |
| `[face]…` | 人脸失败 | 转人工 |
| `fail-need-qrcode` | 要二维码 enc | 弹扫码 |
| `签到失败，请重新扫描。` | 二维码过期 | 「码过期了，重扫」 |
| 其它任意串 | 解析不了 | **把原文原样显示**，不要编一句话 |

`preSign` 阶段的三个判定：
- 含「下次早点哦」→ 这场已过期；
- 正则 `"primaryAttend"\s*:\s*\{[^{}]*?"status"\s*:\s*(\d+)`（退化 `signstatus\s*=\s*(\d+)`），值 ∈ `{1,2,3,9}` → 已签；
- 否则＝可签。

### 2.4 域名镜像（最关键的一条“脏”技巧）

`data-xxt.aichaoxing.com` 与 `mobilelearn.chaoxing.com` 互为镜像，同一个路径两边都在，请求时**URL 换 host 但保留 `Host: mobilelearn.chaoxing.com` 头**；镜像失败（IOException）或 404 就回落原域名（`ChaoxingSignRoute.kt`，50 行，全文已读）。

东油通的闸门（见 §3.2）只放行 `*.chaoxing.com`，`aichaoxing.com` 在闸外。两条路：

- **方案 A（推荐，零闸门改动）**：直接请求 `https://mobilelearn.chaoxing.com/newsign/preSign`。镜像那层是「提高成功率」的优化，不是必需。
- **方案 B**：在 `NativeBridge.allowedRequestUrl` 加 `aichaoxing.com`（按项目规矩须写日期 + 理由），JS 侧自己实现「换 host 保留 Host 头，失败回落」。

先按 A 做；如果实测 `mobilelearn` 那边 preSign 稳定 404 再上 B。

---

## 3. 东油通侧的现状与三个硬约束

### 3.1 已有的、可以直接用的东西

| 位置 | 能力 |
|---|---|
| `web/native.js:3535` `cxHttp()` | 统一出口，走 `Android.req2`，**自带全局限流 `CX_REQ_GAP`≈0.45s** |
| `web/native.js:4621` `cxActiveList()` | 活动列表已能拉，含 `courseId/classId/fid` |
| `web/native.js:3780` `cxParseActive()` | 已解析签到活动 |
| `web/native.js:4735` `cxScanAll()` / `5233` `cxLiveCheck()` | 两级扫描（全量 / 快查） |
| `web/native.js:3708` `cxSignState()` | 「已签/未签/不知道」 |
| `web/app.js:10397` `cxSignCardHtml()` | 签到卡片 + 「去签到」箭头 |
| `android/.../CxNet.java` | `AES_KEY="u2oh6Vu^HWe4_AES"`，AES/CBC/PKCS5Padding，**和参考仓库 `encryptByAES` 是同一个算法** |
| `web/jsqr.js` | 扫二维码，二维码签到不用另做扫码器 |

### 3.2 约束一：请求闸

`android/src/com/nepu/dongyoutong/NativeBridge.java:50` `allowedRequestUrl()` 只放行 https/443 + `chaoxing.com`、`ilife798.com`、`china-qzxy.cn`、`qiekj.com` 及其子域。注释原话：「这个名单不能动 —— 它是凭据外流的最后一道门」。

⇒ 签到链路用到的 `sso.` / `mobilelearn.` / `mobilewx.` / `captcha.` / `pan-yz.` **全在 `.chaoxing.com` 底下，天然通过**。只有 `data-xxt.aichaoxing.com` 在外面 —— 按 §2.4 方案 A 绕开。

### 3.3 约束二：没有 `puid` / `name` / 账号级 `fid`

签到表单必须带 `uid=puid`、`name`（真实姓名）、`fid`。东油通现在**三个都没有**：`cxParseCourses` 只拿得到每门课的 `belongSchoolId`（当 `fid` 用），没有任何「我是谁」的信息。

唯一来源是 `POST https://sso.chaoxing.com/apis/login/userLogin4Uname.do`，form 只有一项 `data=<RSA 加密的设备信息 JSON>`，返回 `msg.name / msg.puid / msg.fid / msg.uid`。

设备信息 JSON 的字段（`ChaoxingDeviceInfoHelper.buildDeviceInfo`，已核对全文，**没有外部 SDK 依赖**，能纯 Java 移植）：

```
deviceUniqueId, cdid, device_id  = sha256("com.chaoxing.mobile:<ANDROID_ID>:<Build.FINGERPRINT>")
android_id, mediaDrmId, oaid=""
platform="android", os_name="android", os_ver, os_lang
brand, board, hardware, model, cpu_ar
app_name, app_ver(默认"6.7.5"), versionCode(默认"10941"),
signatures(取不到就用固定的 1e270687…cbe0)
resolution="宽*高", dpi, time_stamp
```

加密：`RSA/ECB/PKCS1Padding`，固定 1024 位公钥（`MIGfMA0GCSqGSIb3DQEB…`），**按 117 字节分段**，最后 `Base64.NO_WRAP`。≈120 行 Java，无依赖。

> ⚠️ 这一条是整个方案**最需要先验证**的一步：如果 sso 这个接口对「非学习通官方包名的设备信息」也认，方案就通了；不认，就只能退回「让用户自己填一次姓名 + 让用户在学习通里点一次签到」。开工前先写一个一次性探针脚本打这一枪（见 §12）。

### 3.4 约束三：`deviceCode`

`stuSignajax` 带 `deviceCode`。东油通**从来没有过这个值**。
规则：Base64(SHA256(uuid+uuid) 的 raw data 拼两次)；参考仓库还提供 `randomizedDeviceCode()`，专门用来化解「同一设备不允许重复签到」——即这个值被服务端当**设备标识**用，一台设备（一个 deviceCode）对同一场只能签一次。

⇒ 东油通要有一条明确的策略：**一个安装一个 `deviceCode`，永久固定**（存 `CredStore`）。撞到「同一设备不允许重复签到」时再一次性重生（这本身就是个信号：说明本机以前签过）。**不要**每次请求随机，那是把「同一设备」判据彻底废掉，属于另一件事。

---

## 4. 目标方案总览

```
┌──────────────────────── web/app.js ────────────────────────┐
│ cxSignCardHtml  签到卡：多一个「签」按钮（cxSignOpen 才亮）  │
│ cxSignSheet     半浮层：显示活动信息 / 输签到码 / 选位置      │
│                 每一步只显示「下一步做什么」，不显示内部状态  │
└───────────────────────────┬────────────────────────────────┘
                            │ api('/api/cx/sign/pre', {...})
┌───────────────────────────▼──── web/native.js ─────────────┐
│ cxSignPre(act)       ②③⑤ 预签 + 埋点 + 探需求 → {need: ...} │
│ cxSignSubmit(act, opt) ⑥⑦ 提交 → {ok|kind|msg}              │
│ cxSignGoods(act)     otherId→类型 + 取手势码 / 校验签到码     │
│ cxSignParams(act,opt) 纯函数：拼 form（可单测、可对拍）        │
│ cxSignResult(text)    纯函数：判定表 → {kind, msg}           │
└───────────────────────────┬────────────────────────────────┘
                            │ Android.req2 / Android.cxSign*（新增 2 个）
┌───────────────────────────▼──── Java ──────────────────────┐
│ NativeBridge.allowedRequestUrl   不变（方案 A）              │
│ CxSign.deviceInfo()   RSA 设备信息 → sso 换 puid/name/fid    │
│ CxSign.deviceCode()   deviceCode 生成/持久化（CredStore）    │
│ CxSign.location()     [P2] 取一次定位，超时给 null            │
└─────────────────────────────────────────────────────────────┘
```

**为什么把「拼参数」和「判结果」抽成纯函数**：项目里 `native.js` 的 `_test` 已经把 `cxParseActive`、`cxSignState`、`cxActiveUrl` 这些纯函数导出来给对拍脚本了（`native.js:8731` 附近）。签到表单拼错一个参数的表现是「服务端返回 success2」或「您已签到过了」——**不报错，只是判成另一件事**，正是最该被钉死的那类逻辑。

---

## 5. 改动清单（逐文件）

### 5.1 Java 层（3 个文件 + 1 个新文件）

**新建 `android/src/com/nepu/dongyoutong/CxSign.java`**（约 220 行）
```java
public final class CxSign {
    // 设备信息（照抄 ChaoxingDeviceInfoHelper.buildDeviceInfo 的字段表）
    static String deviceInfoJson(Context c);          // 纯拼 JSON，无网
    static String rsaEncrypt(String plainB64);        // RSA/ECB/PKCS1Padding, 117 byte 分段
    // deviceCode：一个安装一个，CredStore 里存
    static String deviceCode(Context c);              // 有就返回，没有就生成并存
    static String resetDeviceCode(Context c);         // 「同一设备不允许重复签到」后重生一次
    // [P2] 定位：一次定位，5 秒超时，失败返回 null（绝不抛）
    static String location(Context c);
}
```
- 依赖：只用 `android.*` 与 `javax.crypto`，**不加任何 jar**。
- `CredStore.java` 加两个字段：`cx.device`（deviceCode）、`cx.who`（`{puid,name,fid,uid}` 的 JSON 缓存）。

**改 `NativeBridge.java`**
- 新增 `@JavascriptInterface String cxSignDeviceInfo()` → `CxSign.deviceInfoJson + rsaEncrypt`（给 JS 拼 sso 请求），或直接在 Java 里发 sso 请求（更省一次往返，但违反「解析在 JS」——**建议前者**）。
- 新增 `@JavascriptInterface String cxSignCode()` / `cxSignResetCode()`。
- [P2] 新增 `@JavascriptInterface String cxSignLoc()`。
- `allowedRequestUrl` **不动**。

**改 `AndroidManifest.xml` + `MainActivity.java`（仅 P2 位置签到）**
- 加 `ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION`；
- 首次点「位置签到」时申请一次，拒绝就退回「手填坐标 / 去学习通签」。

### 5.2 `web/native.js`（主体，约 +450 行）

1. **`CXS` 常量表（3041 行起）加 6 个键**
   ```js
   PRE_SIGN:  'https://mobilelearn.chaoxing.com/newsign/preSign',
   ANALYSIS:  'https://mobilelearn.chaoxing.com/pptSign/analysis?vs=1&DB_STRATEGY=RANDOM',
   ANALYSIS2: 'https://mobilelearn.chaoxing.com/pptSign/analysis2?DB_STRATEGY=RANDOM',
   SIGN_INFO: 'https://mobilelearn.chaoxing.com/v2/apis/active/getPPTActiveInfo',
   SIGN:      'https://mobilelearn.chaoxing.com/pptSign/stuSignajax',
   SIGN_PRE_WX:'https://mobilewx.chaoxing.com/widget/weixin/sign/stuSignController/preSign',
   CHECK_CODE:'https://mobilelearn.chaoxing.com/widget/sign/pcStuSignController/checkSignCode',
   SSO_INFO:  'https://sso.chaoxing.com/apis/login/userLogin4Uname.do',
   ```

2. **`cxParseActive()`（3780）补字段** —— 不改现有语义，只加：
   ```js
   otherId: String(a.otherId == null ? '' : a.otherId),   // 签到类型分派靠它
   ext:     (a.ext && typeof a.ext === 'object') ? a.ext : null,  // ②必用，原样回放
   activeType: a.activeType,
   courseId: course && course.cid, classId: course && course.clid, fid: course && course.schoolId,
   startedAt: a.startTime
   ```
   ⚠️ `ext` 必须**原样字符串回放**（参考仓库是 `jsonResult.getJSONObject("ext").toString()`）。JS 侧用 `JSON.stringify(act.ext)` 即可，但键序会变——若实测服务端对键序敏感，就保留原始子串（在解析阶段存 `_extRaw`）。

3. **`cxSignParams(act, opt)` 纯函数**：拼 `stuSignajax` 的 form（§2.2 全表），返回 `{url, body, referer, headers}`。
4. **`cxSignResult(text)` 纯函数**：§2.3 判定表 → `{kind:'ok'|'ended'|'dup'|'device'|'vcode'|'loc'|'face'|'qrcode'|'expired'|'unknown', msg}`。
5. **`cxSignPre(act)`**：
   - 先 `cxWho()` 确保 `puid/name/fid` 在（没有就调 sso，缓进 `localStorage` 键 `cx.who`）；
   - ② `POST preSign` → 403 时 `cxLogin` 一次再试（**只一次**，与现有「失败不重试」纪律一致：重登不算重试，重复撞密码才算）；
   - ②的 body 判定 → `{state:'ready'|'signed'|'expired'|'nogrant'}`；
   - ③④ 埋点；
   - ⑤ `getPPTActiveInfo` → `{needVcode, needFace, needLoc, otherId, ifrefreshewm}`；
   - 按 `otherId` 决定 `{need: 'code'|'gesture'|'qrcode'|'loc'|'photo'}` 并**顺手把手势码/二维码状态取回来**。
6. **`cxSignSubmit(act, opt)`**：⑦ 一次提交 + `cxSignResult`；`kind==='device'` 时 `cxSignResetCode()` 后**再提交一次**（仅一次）；`kind==='vcode'` 直接放弃并给出人工路径。
7. **`cxSignGoods(act)`**：`checkSignCode`（签到码/手势预校验）、`mobilewx` 取手势码、`signDetail` 判二维码过期。
8. **`handle()` 路由（8060~8360 行区间）加 4 条**：
   ```
   /api/cx/sign/who     → {ok, name, puid, fid, needLogin}
   /api/cx/sign/pre     → {ok, state, need, info}
   /api/cx/sign/submit  → {ok, kind, msg}
   /api/cx/sign/code    → {ok, valid}   （签到码/手势预校验，供输入时边打边验）
   ```
   契约与既有 `/api/cx/*` 完全一致（`{ok, ...}` + `kind`），`app.js` 只写一套分支。
9. **`_test` 导出（8731 附近）加** `cxSignParams / cxSignResult / cxSignType`，给对拍用。

### 5.3 `web/app.js`（约 +300 行，改 3 处）

1. **改注释（10384-10393）** —— 现在是「只**看**，不代签 / 为什么不做一键签到」的设计声明。**这一段必须改写**，否则代码和行为互相打脸。建议新文案见 §8。
2. **`cxSignCardHtml` / `cxSignRow`（10397 起）**：`cxSignOpen(it)===true` 时把「去签到」箭头换成「签」按钮，点了开浮层；同时保留「详情」入口。
3. **新增 `cxSignSheet(act)`（约 200 行）**：
   - 打开即调 `/api/cx/sign/pre`，显示一句人话（「可以签，是位置签到」/「你已经签过了」/「这场结束了」）；
   - 按 `need` 给控件：输入框（4 位签到码）/ 扫码（复用 `jsqr.js`）/ 「用当前位置签到」/ 「用这张照片签到」；
   - 提交后按 `kind` 显示结果；`unknown` 时**把服务端的原文贴出来**。
4. **设置项（可选）**：「签到失败时自动打开学习通」= 一键退回人工，比任何提示都实用。

---

## 6. 分阶段实施

| 阶段 | 内容 | 验收 | 估时 |
|---|---|---|---|
| **P0 探针**（不写产品代码） | 一次性脚本验证：① sso 换 puid 能不能通；② `mobilelearn` 的 preSign 直连是否 200 | 拿到真实 `puid/name/fid`，preSign 返回可解析页 | 0.5 天 |
| **P1 数据层** | `cxParseActive` 补 `otherId/ext`；`cxWho` + sso 拉取 + 缓存；`deviceCode` 落地 | 签到卡能显示「位置/签到码/手势/二维码/拍照」五类标签 | 1 天 |
| **P2 位置签到 + 签到码签到** | `preSign→analysis→stuSignajax` 全链路；判定表；浮层 UI | 真机两类各签成一次，且重复/超范围/过期三种错都能正确说人话 | 2 天 |
| **P3 手势 + 二维码** | `mobilewx` 取手势码；`signDetail` 判过期；扫 `SIGNIN:` 码 | 手势签到不需要用户看老师屏幕；二维码过期能重扫 | 1.5 天 |
| **P4 拍照 + 签退（可选）** | `pan-yz` 上传 / `signOut` | — | 1.5 天 |
| **P5 后台自动（可选，默认关）** | 见 §7 | — | 2 天 |

**P2 之后就能用**；P3 是「体验质变」（手势签到是唯一能全自动的一类）；P4/P5 看取舍。

### 6.1 一次性可用性评估（口径：只问「现在能不能跑通」，不问「以后会不会被改版打掉」）

把「长期抗改版」这条剔除之后，分项概率整体上移，因为参考仓库的算法本身就是**当前版本可用**的现成答案：

| 功能 | 一次性做通 | 依据 |
|---|---|---|
| 签到码（5） | 96% | 纯参数传递 |
| 自定义位置 | 95% | 坐标就是字符串 |
| 位置签到（4） | 92% | 权限 + `location/locationResult` 格式 |
| 二维码（2） | 90% | `jsqr.js` 已有 |
| 手势（3） | 88% | `mobilewx` 页面正则抠码 |
| 拍照（0） | 75% | `pan-yz` 上传拿 objectId，需试错 token 流程 |
| 签退 | 75% | 提交口未文档化，靠试 |
| 自动滑块 | 60% | `ChaoxingCaptchaPredictor` 135 行可移植成 Java Bitmap 版 |
| 人脸（伪造活体） | 55% | `clientId` 能从 sso 拿到（`accountInfo.clientId`），`decryptClientId` 是纯 RSA 运算，Java 能做；`signToken` 算法已可从源码照抄 |
| 多账号 + 扫码导入会话 | 60% | 纯工程改造，风险是串号 bug |
| 群聊挖签到（IM） | 25% | 长连接 + 消息结构，东油通零基建 |

- **加权平均（按项）≈ 75%**
- **「每一项都各自签成一笔」的联合概率 ≈ 50%**（不是 11 个数相乘——那算的是「一次试就全通」，不现实）
- **真正的瓶颈不在代码，在实验场次**：每种签到都要老师真开一次，五种凑齐可能得大半个学期。所以「做出来」≈ 75%，「验证全类别」远低于此。

建议：一次性版本把「失败原样显示 + 一键打开学习通」做到位（见 §8），它能把剩下那 25% 的不确定性成本压到零——签不成时用户 3 秒内能自己签完，比多写 1500 行对抗代码划算。

---

## 7. 风控与频率

一条签到的请求数是 **4~6**（preSign / analysis / analysis2 / signInfo / stuSignajax，加类型相关 1~2 条）。东油通现在的扫描是「一门课一次 activelist」，签到是「一场活动一串」，量级完全不同。

方案：

1. **复用 `CX_REQ_GAP`**（0.45s）不够 —— 签到链路单独一条 `CX_SIGN_GAP`（建议 1.2s）+ **每场签到全局限一次**（`sessionStorage` 记已尝试过的 activeId，5 分钟内不重复试）。
2. **`202` = 风控信号**（现有注释已认定）：遇到立刻停整条链路，进 60 秒全局冷却，把「歇一会儿再点」显示出来，**不重试**。
3. **不并发**：签到链路全程串行 `await`，不进 `cxScanAll` 的线程池。
4. **只在用户按下去的时候跑**（P2/P3 版本没有后台触发）。
5. **`deviceCode` 固定**（§3.4），不做随机化。

### 7.4 验证码（滑动）明确不做自动识别

`validate` / `validate_xxx` 出现时 → 直接 `kind:'vcode'`，文案：「这场要滑块，在这儿做不了，点『打开学习通』去签」。
`ChaoxingCaptchaPredictor` 那套缺口识别（135 行 Kotlin + 图像处理 + 硬编码 `captchaId`）**不进这个项目**：它既是最容易随服务端改版失效的一块，也是「越界感」最强的一块，而它换来的只是「少点一下」。

---

## 8. 与「只读」定位的冲突：三档取舍

这是本方案**唯一需要你拍板**的地方。`web/app.js:10384-10393` 和 `native.js` 头部都白纸黑字写着「学习通只读。不签到、不刷课、不自动答题、不代交」，README 也写着「教务数据只读，不代提交任何东西」。

| 档 | 行为 | 对现有承诺的冲击 | 我的建议 |
|---|---|---|---|
| **A 助手** | 看到签到 → 用户点「签」→ 一次提交 | 只推翻「不代签」这一条，`不刷课/不答题/不代交` 全部保留 | ✅ 推荐 |
| **B 助手 + 后台提醒** | A + 有签到就提醒，仍要人点 | 同 A，但轮询频率上升 | 可选，P5 前 |
| **C 挂机** | 后台发现就自动签（参考仓库的默认形态） | 「不代提交」彻底不成立；风控暴露面最大；「同一设备」判据被反复触发 | 做可以，但要单独开关 + 单独文案 |

**无论选哪档，文案必须同步改**，否则下一个人读代码会以为坏了。建议把 10384-10393 那段改成：

```
「签到」卡 —— 看，也能签，但每次都要你自己按下去。
为什么不做「挂着自动签」：五种签到里，三种的钥匙在老师屏幕上（签到码/手势/二维码），
两种要用你手机上的东西（定位/拍照）。真正能替你做决定的只有「什么时候按」这一下，
而那一下按错了，代价是你的考勤记录。
所以这里给的是「看清了、按一下就成」，不是「替你签到」。
```

---

## 9. 测试方案

1. **纯函数单测**：`cxSignParams` / `cxSignResult` / `cxSignType` 走 `_test` 导出，加进 `tests/`（可直接 require `native.js` 的桩环境，或沿用现有 `check_cx_js.py` 对拍思路）；判定表 11 个分支每条一个用例，**尤其是 `success2` vs `success`**。
2. **夹具对拍**：把参考仓库 `checkSignResult` 的判定表逐条抄成 fixture，JS 实现必须同样分类。
3. **真机清单**（P2 验收）：
   - 一场位置签到：正常签成 / 重复签 / 超范围 / 迟到（`success2`）；
   - 一场签到码：码对 / 码错 / 过期；
   - 会话过期（403 → 重登一次 → 成功）；
   - 断网 / 202 冷却 / 服务端改版（返回怪串 → 原文显示）。
4. **发版体检**：`py tools/check_release_tree.py` 只查 `REQUIRED` 列表里的文件，新增 `CxSign.java` 不在其中（不需要也不该加）。
   `android/build_apk.py:249` 是 `srcs = sorted((HERE / "src").rglob("*.java"))` —— **自动收集**，新类无需改构建脚本；
   `android/libs/*.jar` 会被自动加进 classpath，但本方案**不需要任何 jar**。

---

## 10. 风险清单

| 风险 | 概率 | 处理 |
|---|---|---|
| sso 不认东油通的设备信息（§3.3） | 中 | P0 先探；不通则退「用户手填姓名 + puid 从 course 页兜底」或整块砍掉 |
| `preSign` 直连 `mobilelearn` 404 | 中 | §2.4 方案 B：闸门加 `aichaoxing.com` + JS 侧做镜像回落 |
| 服务端改版（参数/判定串） | 高，长期 | 判定表集中一个纯函数；`unknown` 原文直出；不改版不发版 |
| `ext` 键序敏感 | 低 | 保留原始子串而非 `JSON.stringify` |
| 风控（202 / 频次） | 中 | §7 全套；宁可失败也不重试 |
| AGPL 传染 | — | **不复制任何 Kotlin 源码**，只按协议事实重写；本文件记录的是请求形状，不是代码 |
| 定位权限被拒 | 高 | 位置签到退「手填坐标」或「去学习通签」 |
| 考勤被判异常（同一设备/异地） | 中 | 文案里写清楚；不做 GPS 伪造，不做随机 deviceCode |

**明确不做**：滑动验证码自动识别、人脸签到、群聊挖签到（IM）、多账号代签、校园定制版。

---

## 11. 工作量

| 层 | 行数 | 说明 |
|---|---|---|
| `CxSign.java`（新） | ~220 | RSA + deviceCode + 定位 |
| `NativeBridge.java` | +40 | 3 个 `@JavascriptInterface` |
| `CredStore.java` | +20 | 两个字段 |
| `web/native.js` | +450 | 常量、解析、4 个 API、2 个纯函数 |
| `web/app.js` | +300 / 改 10 | 浮层、按钮、文案 |
| `AndroidManifest` + `MainActivity` | +30 | 定位权限（仅 P2） |
| 文档/发布说明 | — | README、DESIGN.md、RELEASE-NOTES |

**合计约 1050 行，P0~P2 5 天可上线可用版本，P3 再加 1.5 天。**

---

## 12. 开工前必须先打的那一枪（P0 探针）

在写任何产品代码之前，用一次性的本地脚本（不进仓库，放 `work/`）确认两件事：

1. **sso 能不能换出 `puid`**
   `POST https://sso.chaoxing.com/apis/login/userLogin4Uname.do`
   `data=<RSA(设备信息 JSON)>`，带正式登录后的 `.chaoxing.com` cookie。
   成功标志：`msg.puid` 是非空数字、`msg.name` 是中文姓名、`msg.fid` 是学校 id。
   失败（返回「用户未登录」/ `msg` 为空）→ 方案降级，先别动 `native.js`。

2. **`preSign` 直连是否可用**
   `POST https://mobilelearn.chaoxing.com/newsign/preSign?courseId=…&classId=…&activePrimaryId=…&general=1&sys=1&ls=1&appType=15&uid=<puid>&isTeacherViewOpen=0`，form `ext=<activelist 里的 ext 原文>`。
   成功标志：HTTP 200 且 body 里有 `primaryAttend` 或 `signstatus`（即进了签到页），而不是 404/302。
   404 → 走 §2.4 方案 B。

**这两枪打完，方案就从「设计稿」变成「施工图」。**
