#!/usr/bin/env python3
"""把一次发版要用的东西摊到一个目录里：更新清单 + 安装包 + 发布页。

App 的「检查更新」（web/app.js 的 checkUpdate / fetchOne）读的是**一份静态 JSON**，
它必须能从 https 直接取到、且带 `Access-Control-Allow-Origin: *`。
所以这里不碰任何接口，只把一遍算好的结果写成文件，交给 CI 推上 gh-pages。

产物（默认 ./pub）：
    version.json      更新清单，App 读的就是它
    dongyoutong-<ver>.apk   安装包本体（Pages 和 jsDelivr 一起当 CDN 用）
    notes.md          这一版改了什么，给 `gh release create -F` 用
    index.html        打开发布页时看到的东西（否则根路径是个 404）
    .nojekyll         Pages 别拿 Jekyll 过一遍，否则带下划线的文件会被吃掉
    beta/            测试通道的清单和安装包（只有测试版那次才会生成）

用法：
    python tools/make_update_json.py                # 正式版，出到 ./pub
    python tools/make_update_json.py --out _pub     # 换目录
    eval "$(python tools/make_update_json.py)"      # 给 shell 用的 KEY=VALUE（CI 里就用这个）

🔴 通道由 web/app.js 的 APP_CHANNEL 决定，不是命令行参数：本脚本读的是
   「那个正在构建的包是什么通道」，输出就跟着是那个通道的清单。正式版写
   到 --out 根目录，测试版写到 --out/beta/ —— 两份清单必须永远并存，
   因为正式版用户和测试版用户读的是不同的 version.json。
🔴 版本号不在这里写：一律从 web/app.js 的 APP_VERSION / APP_CODE /
   APP_CHANNEL / APP_BETA_SEQ 读。改版本只改那一处，这和 build_apk.py 一致。
🔴 清单里的 apk / apk_cn 必须是**同一个文件的两个入口**，只是线路不同：
   cn 那条走 ghproxy 反代 GitHub Release（实测校网能连、字节一致），
   主站走我们自己的 Pages。两根都断才真没辙。
"""

import argparse
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent

APP_JS = ROOT / "web" / "app.js"
NOTES_MD = ROOT / "RELEASE-NOTES.md"
DIST = ROOT / "android" / "dist"

# 发布地址。仓库换了就改这两行（web/app.js 的 UPD_STABLE 也要跟着改）。
PAGES_BASE = "https://dsy-star.github.io/NepuPass"
REPO_URL = "https://github.com/dsy-star/NepuPass"
# 🔴 国内线路 = CNB 制品库（腾讯云）。选它是因为国内直连、不用备案、
#    公开制品库匿名就能下（`公开制品库制品 拉取 任何人都可以拉取，无需登录鉴权`）。
#    ⚠️ Maven 制品库**归属组织**，不在代码仓库的「制品」页里 —— 那里只有
#       Docker/Helm/OCI（它们归属代码仓库）。建库去「头像 → 我的制品库」
#       或制品页面右上角的「+」，建好之后这里才填得出地址。
#    地址形态：
#      https://maven.cnb.cool/<owner>/<pkg>/-/packages/<group>/<artifact>/<版本>/<文件名>
#    owner = 账号/组织名；pkg = 组织级 Maven 制品库名；group/artifact = Maven 坐标，
#    只决定路径长短。测试版用 <版本>-v<序号> 当版本目录，跟正式版天然分开。
#    🔴 这个地址必须稳定：制品库按路径存文件，不是签名链接 —— 航院通 0.27.0
#       那个包挂了一年多，2026-12-06 实测还是 200。
CNB_OWNER = "aduyyds"
CNB_PKG = "apk"
CNB_GROUP = "app"
CNB_ARTIFACT = "dongyoutong"
CNB_BASE = "https://maven.cnb.cool/%s/%s/-/packages/%s/%s" % (
    CNB_OWNER, CNB_PKG, CNB_GROUP, CNB_ARTIFACT)


def die(msg):
    print("✗ " + msg, file=sys.stderr)
    raise SystemExit(1)


def read_version():
    """从 web/app.js 读出版本、code、通道、序号。

    返回的 code 是**清单里、也是 APK 里**那个拿来比大小的数：
    正式版是 APP_CODE，测试版是「band - 10 + seq」。两边必须一致 ——
    清单说 2021、包里写着 2029 的话，装上去之后 App 认为自己比清单还新，
    于是永远不再提示更新，而且没人会觉得这是个 bug。
    """
    try:
        src = APP_JS.read_text(encoding="utf-8")
    except OSError as e:
        die("读不到 %s：%s" % (APP_JS, e))

    def grab(pattern, label):
        m = re.search(pattern, src, re.M)
        if not m:
            die("web/app.js 里没找到 %s" % label)
        return m.group(1)

    version = grab(r"^const APP_VERSION = '([^']+)';", "APP_VERSION")
    code = int(grab(r"^const APP_CODE = (\d+);", "APP_CODE"))
    channel = grab(r"^const APP_CHANNEL = '([^']+)';", "APP_CHANNEL")
    seq = int(grab(r"^const APP_BETA_SEQ = (\d+);", "APP_BETA_SEQ"))

    if channel == "stable":
        if seq:
            die("app.js 里 APP_CHANNEL='stable' 但 APP_BETA_SEQ=%d，正式版必须归零" % seq)
        # 和 build_apk.py 保持同一条口径：整十规则是为了让测试版号能塞进
        # band 下面，不该反过来把已经发出去的历史号（202）判成非法。
        # 真去发 beta 时，下面的 beta 分支还会再拦一次。
        if code % 10:
            print("[warn] 正式版 APP_CODE=%d 不是 10 的倍数：历史号，能用；"
                  "但这一版不能发测试版。" % code)
        return version, code, channel, 0
    if channel != "beta":
        die("app.js 里 APP_CHANNEL=%r，只能是 'stable' 或 'beta'" % channel)
    if not 1 <= seq <= 9:
        die("测试版 APP_BETA_SEQ 必须在 1..9（当前 %d）" % seq)
    if code % 10:
        die("测试版的 APP_CODE 本身必须是 10 的倍数（当前 %d）：它是这一版的 band" % code)
    return version, code - 10 + seq, channel, seq


def read_api():
    """从 web/app.js 读 APP_API（更新协议号）。

    它不是版本号，是「我这一版认到第几版清单」的说法。
    清单里的 api 比本包的 APP_API 大，App 就锁屏要求先更新 ——
    所以只有真的旧版不能用（接口换了、数据结构改了）时才 +1 再发版。
    平时它和清单里的 api 一样，谁都拦不到谁。

    为什么不拿版本号当门槛：号段有正式版（整十）和测试版（band 下面）
    两套，拿 code 比大小会把功能一样的测试版一起拦掉。
    """
    try:
        app = APP_JS.read_text(encoding="utf-8")
    except OSError as e:
        die("读不到 %s：%s" % (APP_JS, e))

    m = re.search(r"^const APP_API = (\d+);", app, re.M)
    if not m:
        die("web/app.js 里没找到 APP_API —— 强制更新靠它，别删")
    api = int(m.group(1))
    if api < 1:
        die("APP_API 必须是正整数（当前 %d）" % api)
    return api


def apk_name(version, seq):
    """安装包文件名。必须和 build_apk.py 的 sign() 拼出来的完全一致 ——
    清单里的 apk / apk_cn 就是这个文件在网上的两个名字。"""
    return "dongyoutong-%s%s.apk" % (version, "-v%d" % seq if seq else "")


def tag_of(version, seq):
    """GitHub Release 的 tag。测试版单独一个 tag，别跟正式版抢 v<版本>。"""
    return "v%s-beta%d" % (version, seq) if seq else "v%s" % version


def label_of(version, seq):
    """对人显示的版本写法，和 App 里 updLabel() 一致：`0.1.12 v2`。"""
    return "%s v%d" % (version, seq) if seq else version



def cnb_ver_of(version, seq):
    """制品库里的「版本」目录名。测试版带 -v<序号>，和正式版各占一格。"""
    return "%s-v%d" % (version, seq) if seq else version


def cnb_url_of(version, seq):
    """国内线路的完整下载地址。tools/push_cnb.py 和 main() 都走这里 ——
    上传和清单写同一个字符串，否则传上去的文件和用户下的地址对不上。"""
    return "%s/%s/%s" % (CNB_BASE, cnb_ver_of(version, seq), apk_name(version, seq))


def read_notes(version):
    """RELEASE-NOTES.md 里 `## <version>` 下面以「- 」开头的行。

    没有这一节不算错（可以发一个纯修问题的包），但要有就原样抄进去 ——
    App 的弹窗是当纯文本/li 显示的，这里不做任何 Markdown 加工。
    """
    try:
        lines = NOTES_MD.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    head = "## " + version
    out, inside = [], False
    for raw in lines:
        line = raw.strip()
        if line.startswith("## "):
            if inside:
                break                      # 上一节结束
            inside = (line == head)
            continue
        if inside and line.startswith("- "):
            out.append(line[2:].strip())
    return [n for n in out if n]


def apk_info(path):
    """大小 + sha256。App 在原生下载器里会拿 sha256 复核（见 updVerify），
    这条留着是为了将来接回原生下载时不用改清单格式。"""
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return path.stat().st_size, h.hexdigest()


def page_html(version, code, channel, seq):
    """发布页。不是给用户看的落地页（那是 site/index.html），
    只是别让 `/` 或 `/beta/` 变成一个 404 —— 有人手抖点到清单根目录时，
    至少能看到这是什么东西、安装包在哪、以及**这是不是测试版**。"""
    if channel == "beta":
        head = "东油通 · 测试版更新服务"
        note = ("<p>这是<b>测试版</b>清单。只有主动打开「接收测试版」的用户会读到它；"
                "正式版用户读的是上一层目录的 version.json。</p>")
    else:
        head = "东油通 · 更新服务"
        note = ""
    return """<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>%(head)s</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font: 16px/1.7 -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
         background: #edf6ff; color: #0e1522; }
  .box { width: min(88vw, 30rem); padding: 28px 26px; background: #fff; border-radius: 18px;
         box-shadow: 0 14px 34px -10px rgba(31, 72, 142, .18); }
  h1 { margin: 0 0 6px; font-size: 19px; }
  p { margin: 8px 0 0; font-size: 14px; color: #5a6b85; }
  code { font-size: 13px; }
  a { color: #2f6bee; text-decoration: none; }
</style></head>
<body><div class="box">
  <h1>%(head)s</h1>
  <p>这里只放 App 的更新清单和安装包，不是官网。</p>
  %(note)s
  <p>当前版本：<code>%(label)s</code>（code %(code)d）</p>
  <p><a href="version.json">version.json</a> ·
     <a href="%(apk)s">下载安装包</a> ·
     <a href="%(repo)s">源码</a></p>
</div></body></html>
""" % {"head": head, "note": note, "label": label_of(version, seq), "code": code,
       "apk": apk_name(version, seq), "repo": REPO_URL}



def main():
    ap = argparse.ArgumentParser(description="生成东油通的更新清单和发布目录")
    ap.add_argument("--out", default=str(ROOT / "pub"),
                    help="输出根目录（默认 ./pub）；测试版会写进其中的 beta/ 子目录")
    ap.add_argument("--apk", default=None,
                    help="安装包路径（默认 android/dist/dongyoutong-<版本>[-vN].apk）")
    ap.add_argument("--min-note", default="",
                    help="强制更新时给用户看的一句理由（没升级 APP_API 就别填）")
    args = ap.parse_args()

    version, code, channel, seq = read_version()
    api = read_api()
    name = apk_name(version, seq)
    cnb_url = cnb_url_of(version, seq)
    apk = Path(args.apk) if args.apk else DIST / name
    if not apk.is_file():
        die("找不到安装包 %s —— 先跑 `py android/build_apk.py`，或用 --apk 指过去" % apk)
    size, sha = apk_info(apk)
    notes = read_notes(version)
    tag = tag_of(version, seq)

    if CNB_OWNER == "CHANGE_ME":
        print("[warn] tools/make_update_json.py 的 CNB_OWNER 还是 CHANGE_ME："
              "清单里的国内线路会指向一个不存在的地址。", file=sys.stderr)

    # 🔴 测试版写进 --out 下面的 beta/ 子目录，不跟正式清单抢同一个 version.json。
    #    两份清单必须永远并存：正式版用户读根目录那份，测试版用户读 beta/ 那份。
    #    合成一份、靠字段区分的话，正式版用户会收到 beta —— 那是事故，不是功能。
    out = Path(args.out) / ("beta" if channel == "beta" else "")
    out.mkdir(parents=True, exist_ok=True)

    # 🔴 先清掉这个目录里上一次留下的旧包（2026-11-26）。不清的话反复跑会攒一堆
    #    历史 APK —— 工作流是 `git add -A` 整个推上去，等于每版安装包都留在下载站上。
    #    只删本通道的 `dongyoutong-*.apk`，别碰目录里别的东西（尤其别碰隔壁通道的）。
    for old in out.glob("dongyoutong-*.apk"):
        if old.name != name:
            try:
                old.unlink()
            except OSError:
                pass
    shutil.copyfile(apk, out / name)

    # 测试版清单的地址带 /beta 前缀；正式版在根。
    base = PAGES_BASE + ("/beta" if channel == "beta" else "")
    manifest = {
        "name": "东油通",
        "version": version,
        "code": code,
        # 清单说的「认到第几版协议」。App 的 APP_API 比它小就锁屏（强制更新）。
        # 缺这个字段 = 没有要求，老清单和老包都照旧。
        "api": api,
        "size": size,
        "sha256": sha,
        # 🔴 两个入口指向同一个文件。cn 那条排在前面（web/app.js 的 UPD_LINES
        #    默认选 'cn'），因为校网直连 CNB 比连 GitHub 稳得多。
        "apk_cn": cnb_url,
        "apk": "%s/%s" % (base, name),
        "page": base + "/",
        "notes": notes,
    }
    # 测试版多两个字段。App 侧 updKey/updLabel 已经在读 seq（2026-11-07 就有），
    # 这里终于有东西喂给它了；channel 让「这到底是哪条线的包」在清单里可查。
    if channel == "beta":
        manifest["seq"] = seq
        manifest["channel"] = "beta"
    # 给用户看的「为什么现在非更不可」。只有 APP_API 真升了一级才写，
    # 平时空着 —— 没理由的强制更新比不更新还气人。
    if args.min_note:
        manifest["minNote"] = args.min_note
    # 缩进 2 是为了让人 git diff 得下去；ensure_ascii=False 让中文原样存，
    # 别变成 \u4e1c 那种谁也看不懂的东西。
    (out / "version.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (out / "index.html").write_text(page_html(version, code, channel, seq), encoding="utf-8")
    (out / ".nojekyll").write_bytes(b"")
    (out / "notes.md").write_text(
        "## 东油通 %s%s\n\n" % (label_of(version, seq), "（测试版）" if seq else "")
        + ("\n".join("- " + n for n in notes) if notes else "- 这一版没有写更新内容")
        + "\n\n安装包：%s/%s\n" % (base, name),
        encoding="utf-8")

    # Human-readable diagnostics go to stderr so callers may safely eval stdout.
    print("%s %s（code %d），%d 条更新内容，安装包 %.1f KB"
          % ("测试版" if seq else "正式版", label_of(version, seq), code,
             len(notes), size / 1024.0), file=sys.stderr)
    print("清单：%s" % (out / "version.json"), file=sys.stderr)
    # 给 CI 的 eval 用：值都是版本号/路径，不会有空格。
    print("CHANNEL=%s" % channel)
    print("VERSION=%s" % version)
    print("SEQ=%d" % seq)
    print("CODE=%d" % code)
    print("API=%d" % api)
    print("TAG=%s" % tag)
    print("APK=%s" % name)
    # 🔴 用 as_posix() 而不是 str()（2026-11-30 撞过）：Windows 上
    #    `Path("pub") / "beta"` 拼出来是 `pub\beta`，CI 里 `eval` 成 bash 变量时
    #    反斜杠被吃掉，变成 `pubbeta` —— 下一步 `cp -r "$OUT"/.` 就报
    #    "cannot stat 'pubbeta/.'"。KEY=VALUE 这一组是给 shell 吃的，只能是正斜杠。
    print("OUT=%s" % out.as_posix())
    print("CNB_URL=%s" % cnb_url)
    print("NOTES=%s" % (out / "notes.md").as_posix())

if __name__ == "__main__":
    main()
