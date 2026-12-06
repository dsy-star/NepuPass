# 用 GitHub 发版 / 检查更新

东油通的「检查更新」接的是**这个 GitHub 仓库**，不连任何自建服务。
本文只写怎么用、怎么配、坑在哪；代码在 `web/app.js` 的更新那一段和
`.github/workflows/release.yml`。

## 它是怎么跑起来的

```
我的 → 版本 → [检查更新]
      ↓  web/app.js  checkUpdate(true)
      ↓  UPD_STABLE 里的四条地址（同一份文件，四条线路）
gh-pages 分支 / version.json      ← .github/workflows/release.yml 每次发版重写
      ↓  比 code（整数，比版本号字符串可靠）
比当前大 → 弹层「发现新版本」+ 更新内容
      ↓  [立即更新]
安装包地址（version.json 里的 apk / apk_cn）
```

四条清单地址（`web/app.js` 的 `UPD_STABLE`）:

1. `https://dsy-star.github.io/NepuPass/version.json` —— GitHub Pages，排第一，更新最快
2. `https://fastly.jsdelivr.net/gh/dsy-star/NepuPass@gh-pages/version.json` —— jsDelivr 的 fastly 域名
3. `https://cdn.jsdelivr.net/gh/dsy-star/NepuPass@gh-pages/version.json` —— jsDelivr 默认域名（2026-11-25 实测在移动网会直接 TLS 失败，留着兜底）
4. `https://raw.githubusercontent.com/dsy-star/NepuPass/gh-pages/version.json` —— 备用

主源成功时备源根本不会发出去（见 `fetchManifest`），所以第 2～4 条只在 Pages 连不上时才用。
**四条必须是同一个分支上的同一份文件**，否则备源可能拿到上一次发版的清单，被判成
「已是最新」——那等于把更新吃掉，而且不报错。

## 第 0 步：先自查这棵树能不能出包

```bash
py tools/check_release_tree.py        # 文件在不在、进没进 git
```

它会抓两类问题：

- **文件根本不在** —— CI 在这棵树上一定失败；
- **文件在磁盘上、但没进 git** —— 最常见的一种：`web/nepu.js` 一旦漏掉，
  `web/index.html` 引用的脚本在 APK 里就是 404，页面看着能开、功能却是残的。

本地调试用的目录（`_diag/`、`work/`、`design/`）和构建产物（`android/build/`、
`android/dist/`、`pub/`）都在 `.gitignore` 里，别强行加进去。

仓库的 `main` 只有东油通这一套代码，历史从东油通第一版开始，与上一代软件无关。
发版前推到 `github` 远端即可，普通 `git push github main` 就够，不需要强推，也不需要
先把别的历史搬过来。

## 一次性配置（三道）

### ① 签名密钥进 Secrets

发版包必须是**同一把钥匙**签的，否则 Android 不让覆盖安装（用户只能卸载重装）。
本地开发那把 `android/.local/dongyoutong.keystore` 就能用；也可以新生成一把，
但**第一次发出去之后就不能再换**。

导出成 base64，贴进仓库 Settings → Secrets and variables → Actions：

| Secret | 内容 |
| --- | --- |
| `DONGYOU_KEYSTORE_B64` | keystore 文件的 base64（必需） |
| `DONGYOU_KS_PASS` | keystore 密码（必需） |
| `DONGYOU_KEY_ALIAS` | 别名，不填默认 `dongyoutong` |

```bash
# Git Bash / macOS / Linux
base64 -w 0 android/.local/dongyoutong.keystore
```

```powershell
# PowerShell（注意：输出要一行，别带换行）
[Convert]::ToBase64String([IO.File]::ReadAllBytes("android\.local\dongyoutong.keystore"))
```

### ② 打开 Pages

仓库 Settings → Pages → Build and deployment：

- Source: **Deploy from a branch**
- Branch: **gh-pages** / **/(root)**

`gh-pages` 分支是第一次发版时工作流建的，所以顺序是：先发一次版，再回来把它选上。
没开 Pages 也不会坏 —— 请求会 404，然后落到 jsDelivr 那条。

### ③ 不用配 jsDelivr

它直接读仓库分支，不需要注册、不需要 token。分支刚更新时可能有分钟级缓存，
`fetchOne` 会带 `?t=时间戳` 绕开。

## 发一版

1. 改版本号 —— 版本号只在 `web/app.js` 写一处，脚本都从那里读（见 `RELEASE-NOTES.md` 开头）：
   - `web/app.js`：`APP_VERSION` / `APP_CODE` / `APP_CHANNEL` / `APP_BETA_SEQ`（`code` 只增不减）
   - `android/src/com/nepu/dongyoutong/MainActivity.java`：`UA_TAG` 后缀
   - 另外在 `RELEASE-NOTES.md` 加一节 `## <版本>`，更新内容写成 `- ` 开头的行
     （这一条不进构建校验，但不写就没东西显示在更新弹层里）
2. 提交，然后打 tag 推上去：

```bash
git add -A && git commit -m "0.1.9"
git tag v0.1.9 && git push github HEAD --tags
```

3. 工作流自动：出包 → 生成 `version.json` → 推 gh-pages → 建 Release。
   Tag 和包里算出的通道/版本对不上会**直接失败**（清单里的安装包地址是按 tag
   和版本号拼的，对不上就是发一份指向 404 的清单）。

### 发测试版

同样的流程，四件事不同：

```bash
# web/app.js 里：APP_CHANNEL = 'beta';  APP_BETA_SEQ = 2;
# APP_CODE 保持这一版的 band（2040），不手动加序号
git add -A && git commit -m "0.2.2 beta2"
git tag v0.2.2-beta2 && git push github HEAD --tags
```

| | 正式版 | 测试版 |
| --- | --- | --- |
| `APP_CHANNEL` | `'stable'` | `'beta'` |
| `APP_BETA_SEQ` | `0` | `1`~`9` |
| `APP_CODE` | `2040`（10 的倍数） | `2040`（还是 band，别加序号） |
| 实际 versionCode | `2040` | `2040 - 10 + 2` = **2032** |
| tag | `v0.2.2` | `v0.2.2-beta2` |
| 清单落在 gh-pages | 根目录 | `beta/` 子目录 |
| Release | 正常 | 标 `prerelease` |

**为什么测试版的 versionCode 是 2032 而不是 2042**：它得同时满足
「比用户手上已装的所有版新」和「比同一版号的正式版旧」。把号段按版号分带之后，
测试版占 band 下面那九个，正式版占 band 本身，一个整数比较就够，
`updNewer()` 一个字都没改。写成 `band + seq` 就会得到 2041~2049 —— 比正式版还大，
于是正式版发出去没人升级，更新器还会把正式版用户往回推。

**两条通道互不覆盖**：工作流每次发版都先把现有 gh-pages 取回来，把另一条通道
整套搬过来，再放上自己那份。发测试版不会抹掉正式清单，反之亦然。

**序号只能 1~9**。到 10 说明这一轮攒的改动该发正式版了 —— 那是个信号，不是限制。

## 测试通道在 App 里怎么表现

- **通道默认是藏着的。** 设置 →「检查更新」，弹层里只有标题、当前版本、自动检查开关、
  间隔和「立即检查」—— 没有任何「更新通道」的入口、提示、箭头或「高级」字样。
- **解锁方式：在标题「检查更新」上连点五次**（间隔要在一秒内）。点完这一层会当场重画，
  多出一排「更新通道」两档按钮。**没有任何提示**（没有 toast、没有日志、没有震动）——
  它就是不想被普通用户发现。
- 解锁一次就永久记住（`CFG.updChannelShown`，存在本地设置里），之后每次打开都直接显示。
  想回到隐藏状态只能清应用数据。关掉面板会清空这一次的连点计数，重新打开要从头数。
- 这个开关只在正式版包里能点；测试版包显示「测试版 vN · 正式版和测试版都会检查」，
  不给切 —— 它的 versionCode 排在测试段里，切了也会被同版正式版判成「有新版本」。
- 切通道会清掉「以后再说」的记录并丢掉 30 秒的清单缓存，所以点完不用等。
- 走测试通道时，`updTracks()` 返回 **两份线路（测试 + 正式），两份都真的抓**，
  然后按 `code` 取大的那份 —— 不是「测试为主、正式垫后」。这一点 2026-11-30 改过：
  原来是拍平成一个数组走备胎链，只要 `beta/version.json` 还在就永远不读正式清单，
  于是装了 `0.2.2 v1`（2031）的人在 `0.2.3`（2050）发出来之后仍显示「已是最新」。
  现在两条都读，取 max，所以测试版能被下一版正式版正常接回去。
  测试清单 404（`beta/` 被删、这一轮测试结束）时也自然落到正式清单。
- 我的页版本号显示成 `0.2.2 v2`（正式版是 `0.2.1`），和清单里的 `seq` 对得上。
  UA 里也会带通道，`v0.2.2-beta2` 的包在启动日志里是 `code 2032 ch beta`。

## 强制更新（默认关闭）

平时不用碰。清单里没有 `api` 字段，就没有任何版本会被拦。

### 什么时候才用

旧版**真的不能用**了：接口改了、数据结构改了、老包继续跑会写坏数据、或者有必须修掉的安全问题。

「想让大家尽快升级」不算 —— 那用普通更新弹层就够了，它本来就会提示。

### 怎么发

1. `web/app.js` 里 `APP_API` 加一（`1` → `2`）。
2. 照常发一版正式版：改 `APP_VERSION` / `APP_CODE`，打 `v<版本>` tag。
3. （可选）仓库变量 `UPDATE_MIN_NOTE` 写一句理由，会显示在锁屏上。

清单会自动带上 `"api": 2`，`APP_API=2` 的这个包自己不被拦；还停在 `APP_API=1` 的旧包下次检查更新时被锁。

### 为什么必须重新出包

`api` 是清单里的、`APP_API` 是包里写死的。只去改 gh-pages 上那份 `version.json`，会把已经是最新的包一起锁住 —— 包括你手上正准备发的那一版，结果谁都进不去。所以 `tools/make_update_json.py` 只从 `web/app.js` 读，不提供命令行覆盖。

### 手动验证清单

```bash
# 看清单写出来的 api
curl -s https://dsy-star.github.io/NepuPass/version.json | grep '"api"'
```

要撤回强制更新：把 `APP_API` 降回去、或把清单里的 `api` 删掉，重新发版。已经在锁屏上的用户，下一次检查更新（启动时、或手动点）会把锁撤掉，不用重装。

### 锁屏上有什么

- 标题「需要先更新东油通」
- 一行「当前 v0.4.2 · 需要更新到 0.5.0」
- 理由（只有写了 `UPDATE_MIN_NOTE` 才有）
- 更新内容（就是 `RELEASE-NOTES.md` 里那一版的行）
- 下载进度、线路切换（卡住时能换国内线路）
- 「立即更新」「用浏览器下载」

没有「以后再说」，没有关闭按钮。

### 暗门

锁屏标题上连点五次（一秒内）放行当前这一版。只对这一版有效：清单换成下一版会重新锁上。和「更新通道」是同一套手势，没有提示。

### 它拦不住什么

断网启动、把更新域名指到本机、改包重签 —— 都能绕过。这层锁是「劝」不是「拦」：真拦要靠服务端校验，而本项目的口号是离线可用，那条路走不通。取舍写在 `web/app.js` 强制更新那一段注释里。

## 本地先验一遍

```bash
py android/build_apk.py --clean          # 会先校验上面那几个版本号是否一致
py tools/make_update_json.py --out pub   # 生成清单，顺便打印版本/哈希
cat pub/version.json
```

`pub/` 是本地产物（已 gitignore），线上那份在 gh-pages 分支上。

想在本机点一遍按钮，把 `web/` 起个带 CORS 的静态服务就行 —— 清单必须带
`Access-Control-Allow-Origin: *`，因为 APK 里页面源是 `https://app.local`、
网页版是 `http://127.0.0.1:8788`，跨域少了这个头会静默失败、表现成「永远是最新」。

## 这一版接的是什么、没接什么

- **手动检查**：我的页版本旁点「检查更新」，有新版就弹更新内容；无新版或请求失败会提示结果。
- **自动检查已启用**：启动 5 秒后运行 `updAutoCheck()`，默认每天检查一次；遵守
  `CFG.updOn/updFreq/updLast`，成功获取清单才记录检查时间。自动失败保持安静，
  点过「以后再说」的版本不再自动弹；手动检查仍可查看。这里只在启动时检查，不是后台常驻任务。
- **仓库里没有 `version.json`**：清单只在 `tools/make_update_json.py` 生成时落到 `pub/`，
  再由工作流推到 gh-pages。别在仓库根目录再放一份「手改版」，两份会各说各话。

## 坑

- **别把安装包直接放 Release 当主下载**：`github.com` 在国内时通时断。
  `apk` 走 Pages、`apk_cn` 走 CNB 制品库（同一份文件的两个入口，字节一致，App 侧再核 SHA-256）。
  Release 里仍挂一份，那是留档，不是下载线路。
- **国内线路默认选中**：`UPD_LINES` 里 `cn` 排前面，所以默认走 `apk_cn`。
  2026-12-06 之前 `apk_cn` 指 ghproxy 反代 Release 资产，那批反代全挂了
  （实测 8 个域名 15 秒 0 字节），表现就是「每次点下载都白等 8 秒才降级」。
- **应用内下载已恢复**：从旧 worktree 找回 `UpdateDownloader.java` 和 `ApkProvider.java`，
  迁移到 `com.nepu.dongyoutong`，注册 `AndroidUpdate`，并把 `NativeApi.update` 接回
  `UpdApi`（此前此出口仍是返回 false 的占位对象）。APK 内直接下载到应用私有目录，
  显示进度、核对清单 SHA-256，然后通过 content URI 拉起系统安装器。
  Android 8.0+ 首次更新要打开「允许从此来源安装应用」，最终安装由用户在系统界面确认。
  网页版没有原生桥，保留系统浏览器下载的回退路径。
- **CNB 已接上**（2026-12-06）：`apk_cn` 现在指 CNB 制品库，不再指 ghproxy。
  下面一节是配置和维护它需要知道的全部。

## 国内线路（CNB 制品库）

`tools/make_update_json.py` 顶部四个常量决定 `apk_cn` 指向哪里：

```python
CNB_OWNER    = "aduyyds"      # 账号 / 组织名
CNB_PKG      = "apk"          # 组织级 Maven 制品库的名字
CNB_GROUP    = "app"          # Maven groupId（只影响路径长短）
CNB_ARTIFACT = "dongyoutong"  # Maven artifactId
```

拼出来的地址：

```
https://maven.cnb.cool/<owner>/<pkg>/-/packages/<group>/<artifact>/<版本>/<文件名>
```

**正式版和测试版连版本目录都不一样**：正式版是 `0.5.1`，测试版是 `0.5.1-v2`，
所以两条通道各占一格，不可能互相覆盖。

### 一次性准备（网页上点几下）

> ⚠️ **在建库这件事上有一步很容易撞墙**：代码仓库的「制品」页里只有
> Docker / Helm / OCI 三种。这不是漏做了 —— CNB 的层级是
> 「组织」下面挂 npm / maven / pypi 等，`代码仓库` 下面才挂 docker / helm / oci
> （见 [制品库介绍](https://docs.cnb.cool/zh/artifact/intro.html)）。
> 所以 Maven 库要去**组织级**建，别在仓库页里找。

1. 右上角头像 →「我的制品库」，或制品页右上角的「+」→ 新建，类型选 **Maven**，
   名字填 `apk`（对上 `CNB_PKG`）。
2. 进这个 Maven 制品库 →「制品库设置」→「策略管理」→ 选 **允许覆盖全部已有版本**。
   不选的话同一路径第二次上传会 409，发版直接失败。
3. 「制品库设置」→「基础设置」里确认地址是
   `https://maven.cnb.cool/aduyyds/apk/-/packages/`。
4. 头像 →「个人设置」→「访问令牌」→ 新建，「常见场景」选 **制品库**
   （默认就带 `registry-package` 读写）。令牌可以只给这一个制品库，
   也可以只给公开仓库/制品库。
5. 把令牌存进 GitHub 仓库的 Secret：`CNB_TOKEN`；或者干脆不配，改成手工 `curl -T` 上传
   （见下方「不配 Secret 也可以」）。

### 发版时发生什么

上传逻辑全在 `tools/push_cnb.py`，工作流只负责调用它：

```bash
python tools/push_cnb.py --apk "$OUT/$APK_FILE" --version "$VERSION" --seq "$SEQ"
```

它做三件事，顺序不能换：

1. 先 `PUT` 一个 `<artifact>-<version>.pom`；
2. 再 `PUT` 安装包；
3. 把自己刚传的包下回来，比 sha256。

> 🔴 **为什么必须先传 pom**：CNB 的 Maven 库要看到 pom 才算建了版本。
> 只传 apk 时服务端照样回 `201 Created`，但文件会被丢掉，之后下载 404 ——
> 2026-12-06 第一次接的时候就是这么被坑的：PUT 三次全是 201，包里 `count: 0`、
> `last_pusher: unknown`，下载 `{"errcode":5,"errmsg":"proxy get not found"}`。
> 补上 pom 之后 `count: 1`、`last_artifact_name: 0.5.0`，同一个地址立刻 200。
> 这个顺序锁在脚本里，不要改成只传安装包。

第 3 步不能省：CNB 是分块传输，长度和签名都靠不住，唯一能证明「传上去的还是
那个包」的就是哈希。

### 手工推（不配 Secret 也可以）

不想要一个长期有效的令牌躺在 GitHub 上，就留空 `CNB_TOKEN` —— 这一步只
`::warning::` 不失败，gh-pages 那份照常发布。然后在本机补一条命令：

```bash
set CNB_TOKEN=<你的令牌>          # cmd；bash 用 export
py tools/push_cnb.py                             # 推 app.js 里的当前版本
py tools/push_cnb.py --apk x.apk --version 0.5.0 --seq 6   # 补推某个测试版
py tools/push_cnb.py --dry-run                   # 只算地址，不联网
```

`apk_cn` 是**静态路径**，谁在什么时候传上去都一样，清单不用跟着改。
代价是每次发版多一条命令；好处是不用把令牌交给 GitHub。
没传的时候 App 会先走国内线路空等 8 秒，再自动降级到主站。

### 实测（2026-12-06，本机，3.06 MB 安装包）

| 线路 | 结果 |
| --- | --- |
| CNB 制品库 | 200，首字节 0.44s，1.6 MB 包 1.98s（≈830 KB/s），`chunked`、无 `Content-Length` |
| GitHub Pages | 200，首字节 1.09s，3.06 MB 包 3.34s（≈961 KB/s） |
| `ghproxy.net` 等一批反代 | 全部 0 字节（这是换掉它们的原因） |

CNB 的绝对值不比 Pages 快，它的价值是**不吃 GitHub 的路由**：
校园网到 `github.io` 经常被墙或极慢，到 `cnb.cool`（腾讯云）稳定。

### 技术边界（实测，2026-12-06）

- **不支持 Range**：带 `Range: bytes=0-99` 请求回的仍是 `200` 整包，不是 `206`。
  ⇒ 不能断点续传，也不能分块并发加速，只能单连接拉到底。
- **没有 `Content-Length`**（`Transfer-Encoding: chunked`）：进度条只能显示
  「已下载 X」。`UpdateDownloader.java` 的 `lenOf` 允许 -1、`updPaint` 有 `.indet`
  不确定态分支，所以这不是问题。
- **有限流**：响应头 `X-Ratelimit-Limit: 200`。别在客户端做高频测速。
- 公开制品库匿名可下，客户端不需要任何凭据；只有上传要令牌。
