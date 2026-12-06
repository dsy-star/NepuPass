# 东油通

面向东北石油大学学生的本地校园助手：课表、成绩、考试、教务公告、饮水，全部在手机本地处理，没有中间服务器。

- 免费、无广告，学生自己维护，和学校没有隶属关系
- 学号密码经 Android Keystore 加密后只存在这台手机上，不上传
- 教务数据只读，不代提交任何东西
- 网页界面 + 原生 WebView 外壳，没有 Gradle、没有前端构建步骤

## 能做什么

| 板块 | 内容 |
|---|---|
| 课表 | 周/日视图、校历、空教室、隐藏或自建课程、桌面小组件、上课提醒 |
| 学习 | 学习通作业与截止时间、考试安排、成绩、学分与绩点趋势 |
| 校园 | 教务公告（近三个月）、学校服务入口 |
| 功能 | 直饮水余额/消费记录/扫码加水机、积分与每日任务 |
| 我的 | 账号管理、作息与提醒、权限引导、配色、检查更新、使用说明 |

教务数据通过学校 WebVPN 登录后，在 App 内的 WebView 会话里读取，再用 `web/nepu.js` 归一成界面结构。

## 安装

从[发布页](https://dsy-star.github.io/NepuPass/)或 [Releases](https://github.com/dsy-star/NepuPass/releases) 下载最新的 `dongyoutong-<版本>.apk`，用系统安装器装即可。要求 Android 6.0 及以上。

已经装过旧版本的机器可以直接覆盖安装（签名一致），数据都保留。**不要**卸载重装，卸载会清掉本机缓存的课表和已加密的账号。

App 内「我的 → 检查更新」也能查到新版并下载安装包，下载完成后会核对 SHA-256 再交给系统安装器。

## 从源码构建

需要 Python 3、JDK 17，以及 Android SDK 的 platform 与 build-tools。构建脚本会自己找 `%LOCALAPPDATA%\Android\Sdk`；也可以用环境变量指定：

| 变量 | 作用 |
|---|---|
| `DONGYOU_SDK` | Android SDK 根目录 |
| `DONGYOU_JDK` | JDK 目录 |
| `DONGYOU_ANDROID_JAR` | platform 的 `android.jar` |
| `DONGYOU_BUILD_TOOLS` | build-tools 版本目录 |
| `DONGYOU_KEYSTORE` / `DONGYOU_KEY_ALIAS` / `DONGYOU_KS_PASS` | 发布签名 |

在仓库根目录执行：

```bash
py android/build_apk.py --clean        # Windows
python3 android/build_apk.py --clean   # 其他平台
```

产物在 `android/dist/dongyoutong-<版本>.apk`，中间文件在 `android/build/`，两个目录都不进仓库。

脚本会编译资源、编译 `android/src` 下全部 Java、打 dex、签名并验证，同时校验 `web/app.js` 里的版本号与 `build_apk.py`、`MainActivity.java` 是否一致 —— 对不上就直接拒绝出包。

发版前的整体体检：

```bash
py tools/check_release_tree.py
```

它检查构建必需文件是否齐全、`web/index.html` 引用的本地资源是否都在、以及这些文件有没有被 git 跟踪。

## 改版本号

版本号只在 `web/app.js` 里写一处，其余地方都从它读：

1. `web/app.js`：`APP_VERSION` / `APP_CODE` / `APP_CHANNEL` / `APP_BETA_SEQ`
2. `android/src/com/nepu/dongyoutong/MainActivity.java`：`UA_TAG` 的版本后缀

`android/build_apk.py` 和 `tools/make_update_json.py` 都直接读 `web/app.js`，不再各存一份。原来那两个文件里的 `VERSION_NAME` / `VERSION_CODE` 已经删掉了 —— 两边各写一遍时，「核对」只能抓住不一致，抓不住「两边一起改错」。

涨号规则：有新功能才动第二位，末位归零（0.1.x → 0.2.0）；只修问题就动末位（0.1.6 → 0.1.7）。`APP_CODE` 只增不减，更新检查比的是它，不是版本号字符串。

本版改了什么写在 `RELEASE-NOTES.md` 对应版本下，以「- 」开头的行会被抄进清单，显示在更新弹层里。

### 测试版

`APP_CHANNEL` 决定这个包走哪条通道，`APP_BETA_SEQ` 是同一版号下的第几个测试版：

| 要发的包 | `APP_VERSION` | `APP_CODE` | `APP_CHANNEL` | `APP_BETA_SEQ` | tag |
| --- | --- | --- | --- | --- | --- |
| 正式版 0.2.2 | `0.2.2` | `2040` | `'stable'` | `0` | `v0.2.2` |
| 0.2.2 测试版 v2 | `0.2.2` | `2040` | `'beta'` | `2` | `v0.2.2-beta2` |

**`APP_CODE` 的号码段**：正式版必须是 10 的倍数（这个数叫 band），测试版占 band 下面那九个号（`band - 10 + 序号`）。表里那行测试版实际写进 APK 的 versionCode 是 **2032**，同时满足两件事：比已装的 0.2.1（2030）新，比同版正式版（2040）旧。写成 `band + 序号` 就会得到 2041~2049，反而比自己的正式版大 —— 正式版发出去没人升级，更新器还会把正式版用户往回推。

序号只能是 1~9；要 v10 说明这一轮改动该发正式版了。

**用户怎么切**：设置 →「检查更新」→ **在标题「检查更新」上连点五次**（一秒内），多出来一排「更新通道」，两档：正式版 / 测试版。正式版包里可以选「测试版」（会先收到还没正式发布的包），选回「正式版」就只收正式版本。测试版包不给切 —— 它的版本码就排在测试段里，切了也会被同版正式版判成「有新版本」。

**测试版能升到正式版**：测试通道会**同时**读测试清单和正式清单，按 `code` 取大的那份。所以 `0.2.2 v1`（2031）在 `0.2.3`（2050）发出来的当天就会收到升级提示，不用手装 APK、也不用等 `beta/` 被清掉。要回正式版，直接装那一版的正式包即可（2031 → 2050 是升级，同一把签名，覆盖安装不丢数据）。

这条通道默认是**藏着的**，界面上没有任何入口、提示或箭头。解锁一次之后永久记住（存在 `CFG.updChannelShown`），以后打开就直接显示。

### 强制更新（默认关闭）

平时不用管它。清单里没有 `api` 字段时，任何版本都不会被拦 —— 这条是默认状态，也是绝大多数时候的状态。

要注意的是**两个数**：

| 在哪 | 叫什么 | 意思 |
| --- | --- | --- |
| `web/app.js` | `APP_API` | 这个包认到第几版协议 |
| 更新清单 | `api` | 发布者要求装到第几版协议才继续用 |

清单的 `api` 比包里的 `APP_API` 大，App 就盖一层全屏的「需要先更新东油通」。

**怎么用**：旧版真的不能用了（接口换了、数据结构改了、老包会写坏数据），把 `web/app.js` 的 `APP_API` 加一，然后照常发一版正式版。清单会自动写成 `api: 2`，刚发的这个包自己 `APP_API=2` 不被拦，还停在 `APP_API=1` 的旧包被锁。

**为什么非得发一版**：`api` 是清单说的、`APP_API` 是包里写的。只改已发布的那份 `version.json`（不重新出包），会把手上最新的包一起锁在门外 —— 那就没人进得去了。所以生成器只从 `web/app.js` 读 `APP_API`，不给命令行留改的余地。

**这层锁长什么样**：全屏、背景不透明、没有「以后再说」、不写 `updSkip`，只有「立即更新」和「用浏览器下载」两个出口。下载/续传/切线路/sha256/去开安装权限这一整套和普通更新弹层共用同一份代码，不是另写的一套。

**三道熔断**（任何一条不满足就不锁）：

1. 清单里确实有 `api`，且比本包 `APP_API` 高；
2. 清单里有比手上新的包 —— 没有可升级的目标还把门锁上，等于关在门外还找不到门；
3. 清单里有下载入口（`apk` / `apk_cn` / `page` 任一）。

**离线不锁**：拿不到清单就维持原样。断网、被墙、GitHub 抽风都不会把人锁在外面，代价是躲开网络也能绕过 —— 这是刻意的取舍：宁可漏掉一个不更新的人，不能让一个正常在用的用户在流量卡住时连课表都打不开。

**暗门**：锁屏标题「需要先更新东油通」上连点五次（一秒内），放行**当前这一版**。清单换成下一版会重新锁上。和「更新通道」是同一套手势，全程没有提示。

**理由文案**：锁屏上那句「为什么现在非更不可」来自仓库变量 `UPDATE_MIN_NOTE`（Settings → Secrets and variables → Actions → Variables）。填一句人话，比如「旧版登录接口已停用，需要更新后才能登录」。不填就只有版本号和更新内容 —— 没理由的强制更新比不更新还气人。

## 发版与自动更新

打 tag 推上去，`.github/workflows/release.yml` 会构建、签名、推清单、建 Release：

| tag | 清单写到 | Release |
| --- | --- | --- |
| `v0.2.2` | gh-pages 根目录 | 正常发布 |
| `v0.2.2-beta2` | gh-pages 的 `beta/` 目录 | 标 `prerelease`（`/releases/latest` 会跳过） |

两条通道的清单**永远并存**：正式版用户读根目录的 `version.json`，测试版用户读 `beta/version.json`。工作流每次发版都把另一条通道整套搬过来，只换自己那份。tag 和包里算出的通道/版本对不上就直接停。

仓库需要 `DONGYOU_KEYSTORE_B64`、`DONGYOU_KS_PASS` 两个 Secrets，可选 `DONGYOU_KEY_ALIAS`。**签名证书必须和已发布的一致**，换了签名用户就没法覆盖升级 —— 测试版和正式版共用同一把钥匙，否则测试版用户装不回正式版。

国内线路走 CNB 制品库（腾讯云，匿名可下）。注意 **Maven 制品库归属「组织」，不在代码仓库的「制品」页里**（那里只有 Docker/Helm/OCI），建库去头像 → 「我的制品库」。地址由 `tools/make_update_json.py` 顶部的 `CNB_OWNER` / `CNB_PKG` / `CNB_GROUP` / `CNB_ARTIFACT` 决定，要和你建的那个库对得上。上传由 `tools/push_cnb.py` 负责（**先传 `.pom` 再传安装包**，只传 apk 时 CNB 也回 201 但文件会被丢掉）；它从环境变量 `CNB_TOKEN` 读令牌，发版时从 Secret 里拿。不配令牌也不影响发版，只是国内线路会指向一个不存在的地址，App 8 秒后自己降级到主站 —— 之后本机 `py tools/push_cnb.py` 补推一次即可，清单不用改。

完整流程、线路选择、注意事项见 [`docs/GITHUB-UPDATE.md`](docs/GITHUB-UPDATE.md)。

## 目录

```
android/                原生外壳、桥接、构建脚本
  build_apk.py          资源/Java 编译、打包、签名、校验
  src/com/nepu/dongyoutong/
  res/                  图标、字符串、主题、桌面小组件
web/                    界面资源（打进 APK 的 assets/web）
  index.html  app.js  app.css  native.js  nepu.js
tools/                  发版辅助脚本
tests/                  nepu 数据归一的断言测试
docs/                   发版与更新说明
.github/workflows/      发版流水线
```

## 许可

MIT，见 [LICENSE](LICENSE)。界面规范见 [DESIGN.md](DESIGN.md)，更新历史见 [RELEASE-NOTES.md](RELEASE-NOTES.md)。