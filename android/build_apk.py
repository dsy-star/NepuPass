"""Build a local Dongyou Tong APK. No release upload or update manifest is generated."""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
WEB = ROOT / "web"
BUILD = HERE / "build"
DIST = HERE / "dist"
# 手工摊平的第三方 jar（没有 Gradle，见 libs/README.md）。只在有文件时才算数，
# 空目录 = 不带 AppGlance 构建，App.java 那边见 GlanceKey.VALUE 为空会跳过初始化。
LIBS = HERE / "libs"
def first_dir(candidates):
    paths = [Path(p) for p in candidates if p]
    return next((p for p in paths if p.is_dir()), paths[-1])


def version_key(path):
    return tuple(int(n) for n in re.findall(r"\d+", path.name))


def newest_dir(parent, marker, fallback):
    choices = [p for p in parent.glob("*") if (p / marker).is_file()
               and not p.name.endswith(".disabled")]
    return max(choices, key=version_key) if choices else fallback


SDK = Path(os.environ["DONGYOU_SDK"]) if os.environ.get("DONGYOU_SDK") else first_dir((
    os.environ.get("ANDROID_SDK_ROOT"), os.environ.get("ANDROID_HOME"),
    ROOT / "_lab" / "out" / "sdk",
    Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))) / "Android" / "Sdk"))
_javac = shutil.which("javac")
JDK = Path(os.environ["DONGYOU_JDK"]) if os.environ.get("DONGYOU_JDK") else first_dir((
    os.environ.get("JAVA_HOME"), Path(_javac).parent.parent if _javac else None,
    SDK / "zulu17.60.17-ca-jdk17.0.16-win_x64"))
BT = Path(os.environ["DONGYOU_BUILD_TOOLS"]) if os.environ.get("DONGYOU_BUILD_TOOLS") else newest_dir(
    SDK / "build-tools", "aapt2.exe", SDK / "android-14")
ANDROID_JAR = Path(os.environ["DONGYOU_ANDROID_JAR"]) if os.environ.get("DONGYOU_ANDROID_JAR") else (
    newest_dir(SDK / "platforms", "android.jar", SDK / "android-13") / "android.jar")
JAVA = JDK / "bin" / "java.exe"
JAVAC = JDK / "bin" / "javac.exe"
KEYTOOL = JDK / "bin" / "keytool.exe"
PKG = "com.nepu.dongyoutong"
# 🔴 版本号不在这里写：一律从 web/app.js 读（见 read_version）。
#    以前是这边写一份、app.js 写一份，再由 check_version_consistency 核对 ——
#    核对只能抓「不一致」，抓不住「两边一起改错」。现在只剩一个源头。
def read_version():
    """从 web/app.js 读出 (name, code, channel, seq)。

    返回的 code 是**这次真要写进 APK 的那个 versionCode**：
    正式版就是 APP_CODE；测试版是「版号带 - 10 + 序号」。
    它必须和 App 里 APP_VER_CODE 用同一套算法 —— 那个数决定 App 认为
    「对方是不是更新」，而 APK 的 versionCode 决定系统让不让覆盖安装。
    两边算错任意一个，症状分别是「下了装不上」和「装上了还提示更新」。
    """
    js = (WEB / "app.js").read_text(encoding="utf-8")

    def grab(pattern, label):
        m = re.search(pattern, js, re.M)
        if not m:
            raise SystemExit("web/app.js 里突然找不到 %s 了，版本号那段被改过？" % label)
        return m.group(1)

    name = grab(r"^const APP_VERSION = '([^']+)';", "APP_VERSION")
    code = int(grab(r"^const APP_CODE = (\d+);", "APP_CODE"))
    channel = grab(r"^const APP_CHANNEL = '([^']+)';", "APP_CHANNEL")
    seq = int(grab(r"^const APP_BETA_SEQ = (\d+);", "APP_BETA_SEQ"))

    if channel == "stable":
        if seq:
            raise SystemExit(
                "APP_CHANNEL='stable' 但 APP_BETA_SEQ=%d；正式版必须归零。\n"
                "否则同一版号下的正式包和测试包在清单里分不清谁是谁。" % seq)
        # 整十规则只管测试版号怎么算，不该反过来卡住正式版构建：
        # 202 是已经发出去的历史号，改它就等于把老用户挡在升级链外。
        # 只提醒一句，真发 beta 时下面那段会拦住（它要求 band 整十）。
        if code % 10:
            # 纯 ASCII 前缀：GBK 控制台打不出 ⚠，会 UnicodeEncodeError 直接崩构建。
            print("[warn] 正式版 APP_CODE=%d 不是 10 的倍数：这是 0.1.11 及以前"
                  "的历史号，能用；但这一版不能发测试版。" % code)
        return name, code, channel, 0
    if channel != "beta":
        raise SystemExit(
            "APP_CHANNEL=%r 不是 'stable' 也不是 'beta'。\n"
            "旧值 'local' 已经作废：通道决定读哪份清单，猜错就会\n"
            "把测试包推给正式用户，这种事发出去收不回来。" % channel)
    if not 1 <= seq <= 9:
        raise SystemExit(
            "测试版 APP_BETA_SEQ 必须在 1..9（当前 %d）。\n"
            "到 10 就撞进下一个正式版的号段了，该发正式版了。" % seq)
    band = code // 10 * 10
    if code != band:
        raise SystemExit(
            "测试版的 APP_CODE 本身必须是 10 的倍数（当前 %d）：\n"
            "它是这一版的 band，beta 号由 band-10+seq 算出来。" % code)
    return name, band - 10 + seq, channel, seq


VERSION_NAME, VERSION_CODE, VERSION_CHANNEL, VERSION_SEQ = read_version()
MIN_SDK = 23
TARGET_SDK = 33
KEY_ALIAS = os.environ.get("DONGYOU_KEY_ALIAS", "dongyoutong")
KEYSTORE = Path(os.environ.get("DONGYOU_KEYSTORE", str(HERE / ".local" / "dongyoutong.keystore")))
# The default key is only for local development; custom keys require a password.
KS_PASS = os.environ.get("DONGYOU_KS_PASS", "" if os.environ.get("DONGYOU_KEYSTORE") else "android")

# AppGlance 的写键。仓库是 public 的，所以不写进源码：CI 从
# secrets.DONGYOU_GLANCE_KEY 灌进来，本地跑的时候自己 export 一个。
# 空着也能构建 —— 只是不上报（App.java 见空串会跳过 configure）。
GLANCE_KEY = os.environ.get("DONGYOU_GLANCE_KEY", "").strip()


def run(args):
    # Some Windows Android tools reject non-ASCII absolute paths.
    cmd = [str(x.relative_to(ROOT)) if isinstance(x, Path) and x.is_relative_to(ROOT)
           else str(x) for x in args]
    p = subprocess.run(cmd, cwd=ROOT, text=True, encoding="utf-8", errors="replace", stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if p.returncode:
        raise SystemExit("命令失败 (%d): %s\n%s" % (p.returncode, " ".join("<redacted>" if i and cmd[i - 1] in
                ("-storepass", "-keypass", "--ks-pass", "--key-pass") else v
                for i, v in enumerate(cmd)), p.stdout))
    return p.stdout


def check_env():
    required = (JAVA, JAVAC, KEYTOOL, BT / "aapt2.exe", BT / "zipalign.exe",
                BT / "lib" / "d8.jar", BT / "lib" / "apksigner.jar", ANDROID_JAR)
    missing = [str(p) for p in required if not p.is_file()]
    if missing:
        raise SystemExit("缺少 Android 构建工具：\n" + "\n".join(missing) +
                         "\n安装 JDK 17 与 Android build-tools/platform，或设置 DONGYOU_SDK。")
    # R8 在 build-tools 35 上认不了 Kotlin 2.2 的 metadata（会刷一堆
    # "malformed kotlin.Metadata ... maximum supported version is 2.1.0"，
    # 并伴随 "Should never be called" 的 R8 内部异常）。36.0.0 干净。
    if version_key(BT) < (36,):
        raise SystemExit("build-tools %s 太旧：R8 读不了 kotlin-stdlib 2.2 的 metadata，"
                         "请装 build-tools 36.0.0 或更新。" % BT.name)



# UA 尾巴里那个完整字符串。测试版要带 -betaN：日志和求助截图里一眼能看出
# 「这是测试包」，不用再去「我的 → 版本」对照。
UA_TAG_VALUE = "DongYouTong/%s%s" % (
    VERSION_NAME, "-beta%d" % VERSION_SEQ if VERSION_SEQ else "")


def check_version_consistency():
    """核 APK 外壳里那几处写死的版本，别让「装上去的」和「显示的」对不上。

    和 app.js 的比对已经没了 —— 版本号现在只有 app.js 一个源头，
    read_version() 直接读它，再说「两边要一致」是句空话。
    剩下的都是 app.js 管不到的地方：包名、桌面上的名字、UA 串。
    """
    manifest = (HERE / "AndroidManifest.xml").read_text(encoding="utf-8")
    if 'package="%s"' % PKG not in manifest:
        raise SystemExit("AndroidManifest application ID 不一致")
    label = (HERE / "res" / "values" / "strings.xml").read_text(encoding="utf-8")
    if 'name="app_name">东油通<' not in label:
        raise SystemExit("Android 应用名称不是东油通")
    java = (HERE / "src" / "com" / "nepu" / "dongyoutong" / "MainActivity.java").read_text(encoding="utf-8")
    if UA_TAG_VALUE not in java:
        raise SystemExit(
            "MainActivity 的 UA_TAG 不对，应该是 %s。\n"
            "位置：android/src/com/nepu/dongyoutong/MainActivity.java 第 46 行附近。"
            % UA_TAG_VALUE)


def stage_assets():
    dst = BUILD / "assets" / "web"
    if dst.exists():
        shutil.rmtree(dst)
    dst.mkdir(parents=True)
    for source in WEB.iterdir():
        if source.is_file():
            shutil.copy2(source, dst / source.name)
    required = ("index.html", "app.js", "app.css", "native.js", "icon-180.png")
    missing = [name for name in required if not (dst / name).is_file()]
    if missing:
        raise SystemExit("Web 资源缺失：" + ", ".join(missing))


def compile_res(debug=False):
    gen = BUILD / "gen"
    if gen.exists():
        shutil.rmtree(gen)
    gen.mkdir(parents=True)
    res_zip = BUILD / "res.zip"
    if res_zip.exists():
        res_zip.unlink()
    run((BT / "aapt2.exe", "compile", "--dir", HERE / "res", "-o", res_zip))
    base = BUILD / "base.apk"
    link = [BT / "aapt2.exe", "link", "-o", base, "-I", ANDROID_JAR,
         "--manifest", HERE / "AndroidManifest.xml", "-A", BUILD / "assets",
         "--java", gen, "--min-sdk-version", str(MIN_SDK),
         "--target-sdk-version", str(TARGET_SDK), "--version-code", str(VERSION_CODE),
         # 测试包的 versionName 带序号（0.1.12 v2），和「我的 -> 版本」显示的一致。
         "--version-name", VERSION_NAME + (" v%d" % VERSION_SEQ if VERSION_SEQ else ""),
         res_zip]
    if debug:
        link.append("--debug-mode")
    run(link)
    return base, gen


def lib_jars():
    """android/libs 下的 jar，排序固定（R8 输入顺序影响产出，要可复现）。"""
    return sorted(LIBS.glob("*.jar")) if LIBS.is_dir() else []


def write_glance_key(gen, debug=False):
    """把写键生成成一个 Java 常量类，而不是写死在源码里。

    仓库是 public 的：写键虽然只能写不能反读，但公开之后谁都能拿它往我们的
    面板里灌假数据。所以放进 build/gen（javac 会一起编译），CI 用 secret 灌。
    为空时生成空串，App.java 见到空串就不初始化 —— 没配就静默不上报。

    DEBUG 同理在这里定：debug 包（build_apk.py --debug）要显式传 debug=true
    才会真的发数据 —— SDK 默认只发 PRODUCTION/BETA 环境，debuggable 的包
    属于 debug 环境，不传就一条都不发（面板截图第 3 步「等第一个事件」会一直等）。
    """
    pkg = gen / "com" / "nepu" / "dongyoutong"
    pkg.mkdir(parents=True, exist_ok=True)
    (pkg / "GlanceKey.java").write_text(
        "package com.nepu.dongyoutong;\n"
        "\n"
        "/** 构建时生成，别手改。VALUE 为空 = 这次构建不上报。 */\n"
        "final class GlanceKey {\n"
        "    static final String VALUE = %s;\n"
        "    static final boolean DEBUG = %s;\n"
        "    private GlanceKey() {}\n"
        "}\n" % (json.dumps(GLANCE_KEY), "true" if debug else "false"),
        encoding="utf-8")


def compile_java(gen):
    classes = BUILD / "classes"
    if classes.exists():
        shutil.rmtree(classes)
    classes.mkdir(parents=True)
    srcs = sorted((HERE / "src").rglob("*.java")) + sorted(gen.rglob("*.java"))
    # 依赖 jar 挂进 classpath。AppGlance 自己是 Java 17 字节码（major 61），
    # 但 --release 8 的 javac 读 v61 的 classpath 是允许的（已实测），
    # 所以这里不用放宽 --release。
    cp = os.pathsep.join([str(ANDROID_JAR)] + [str(j) for j in lib_jars()])
    run([JAVAC, "--release", "8", "-nowarn", "-encoding", "utf-8",
         "-classpath", cp, "-d", classes] + srcs)
    return classes


def add_dex(apk, classes):
    out = BUILD / "dex"
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    class_files = sorted(classes.rglob("*.class"))
    if not class_files:
        raise SystemExit("javac 没产出任何 class")
    jars = lib_jars()
    if jars:
        # 有第三方依赖 → 走 R8（收缩 + 内联）。不收缩直接 D8 会是 3.3 MB dex，
        # R8 之后约 269 KB；方法数 1,981，离 65,536 还很远，仍然单 dex。
        # R8 的 --output 只认 jar/class 文件，不认目录，所以先打包。
        app_jar = BUILD / "app.jar"
        with zipfile.ZipFile(app_jar, "w", zipfile.ZIP_DEFLATED) as zf:
            for f in class_files:
                zf.write(f, f.relative_to(classes).as_posix())
        run([JAVA, "-cp", BT / "lib" / "d8.jar", "com.android.tools.r8.R8",
             "--release", "--min-api", str(MIN_SDK), "--lib", ANDROID_JAR,
             "--pg-conf", HERE / "proguard-rules.pro",
             "--output", out, app_jar] + jars)
    else:
        run([JAVA, "-cp", BT / "lib" / "d8.jar", "com.android.tools.r8.D8",
             "--release", "--min-api", str(MIN_SDK), "--lib", ANDROID_JAR,
             "--output", out] + class_files)
    dex = out / "classes.dex"
    if not dex.is_file():
        raise SystemExit("%s 没产出 classes.dex" % ("R8" if jars else "d8"))
    with zipfile.ZipFile(apk, "a", zipfile.ZIP_DEFLATED) as zf:
        zf.write(dex, "classes.dex")


def check_signing():
    if not KS_PASS:
        raise SystemExit("请设置非空 DONGYOU_KS_PASS；默认本地开发密钥使用 android。")
    if not KEYSTORE.exists() and len(KS_PASS) < 6:
        raise SystemExit("新建本地密钥需要至少 6 位 DONGYOU_KS_PASS。")


def sign(apk, debug=False):
    if not KEYSTORE.exists():
        KEYSTORE.parent.mkdir(parents=True, exist_ok=True)
        run([KEYTOOL, "-genkeypair", "-keystore", KEYSTORE, "-alias", KEY_ALIAS,
             "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000",
             "-storepass", KS_PASS, "-keypass", KS_PASS,
             "-dname", "CN=DongYouTong, OU=Android, O=NEPU, C=CN"])
    aligned = BUILD / "aligned.apk"
    run([BT / "zipalign.exe", "-f", "4", apk, aligned])
    DIST.mkdir(parents=True, exist_ok=True)
    # 测试包的文件名带上序号：dongyoutong-0.1.12-v2.apk。
    # 必须和 App 里 updName() 拼出的那个名字一致 —— 更新器按清单里的文件名
    # 去下载，两边对不上就 404，或者下到一份不是这个版的包。
    stem = VERSION_NAME + ("-v%d" % VERSION_SEQ if VERSION_SEQ else "")
    output = DIST / ("dongyoutong-%s%s.apk" % (stem, "-debug" if debug else ""))
    run([JAVA, "-jar", BT / "lib" / "apksigner.jar", "sign", "--ks", KEYSTORE,
         "--ks-key-alias", KEY_ALIAS, "--ks-pass", "pass:" + KS_PASS,
         "--key-pass", "pass:" + KS_PASS, "--min-sdk-version", str(MIN_SDK),
         "--out", output, aligned])
    return output


def verify(apk):
    run([JAVA, "-jar", BT / "lib" / "apksigner.jar", "verify", "--verbose", apk])
    badging = run([BT / "aapt2.exe", "dump", "badging", apk])
    if "package: name='%s'" % PKG not in badging:
        raise SystemExit("APK package ID 校验失败")
    if "application-label:'东油通'" not in badging:
        raise SystemExit("APK label 校验失败")
    with zipfile.ZipFile(apk) as zf:
        names = set(zf.namelist())
        for name in ("classes.dex", "assets/web/index.html", "assets/web/app.js", "assets/web/native.js"):
            if name not in names:
                raise SystemExit("APK 内缺少 %s" % name)
        dex = zf.read("classes.dex")
    # 🔴 这条断言是 0.4.0-v3 那次事故换来的。
    #
    # WebView 的 addJavascriptInterface 靠反射读 @JavascriptInterface 注解来决定
    # 哪些方法暴露给 JS。R8 默认把注解属性整个丢掉，注解一没，window.Android 还在
    # 但上面一个方法都调不到 —— App 能启动、界面正常，可是「账号连接全是空的」
    # 「此功能需在东油通 Android 版使用」，看起来像学校接口挂了，其实和网络无关。
    #
    # 打包能过、签名能过、装上能开，唯独功能全废，而且只有 R8 会这样（D8 不裁）。
    # 所以放在打包最后一步拦一下：注解不在就直接失败，别产出这种包。
    if lib_jars() and b"Landroid/webkit/JavascriptInterface;" not in dex:
        raise SystemExit(
            "dex 里没有 @JavascriptInterface 注解：R8 把注解属性裁掉了，"
            "打出来的包 WebView 桥会全废（界面正常、功能全空）。"
            "检查 android/proguard-rules.pro 是否还有 -keepattributes *Annotation*。"
        )
    # 🔴 这条断言是 0.4.1 那次事故换来的。
    #
    # 构建时给了写键，dex 里就必须真的有它。0.4.1 是「环境变量/secret 都没给 →
    # GlanceKey.VALUE 编译成空串 → startGlance 直接 return」：包能装能跑、界面
    # 全对，只是永远不上报，面板上「在线状态」「版本」两栏一直是空的，从外面
    # 完全看不出来。链路上任何一环把键弄丢（yml 引用了不存在的 secret、shell
    # 里忘了 export、变量名写错），都靠这一句当场抓住。
    if GLANCE_KEY and b"glance_live_" not in dex:
        raise SystemExit(
            "给了 DONGYOU_GLANCE_KEY 但 dex 里没有它：统计是废的（面板不会有在线状态和版本）。"
            "检查 write_glance_key() 是否真的拿到键、GlanceKey 是否被编译进 dex。"
        )
    print("APK 校验通过：%s" % apk)


def main():
    parser = argparse.ArgumentParser(description="本地编译并签名东油通 APK")
    parser.add_argument("--clean", action="store_true", help="清理本地 build 目录")
    parser.add_argument("--debug", action="store_true", help="生成可调试 APK")
    parser.add_argument("--no-stats", action="store_true",
                        help="故意出一版不带 AppGlance 统计的包（不给 DONGYOU_GLANCE_KEY 时用）")
    args = parser.parse_args()
    # 🔴 2026-12-04 加：0.4.1 就是这么发出去的 —— 本地没设 DONGYOU_GLANCE_KEY，
    #    生成的 GlanceKey.VALUE 是空串，App.startGlance() 直接 return，
    #    统计模块从未启动（dex 里连 glance_live_ 这个串都没有），面板上自然
    #    「没有在线状态、没有版本」。包能装能跑，只是永远不上报，所以没人发现。
    #    现在改成硬失败：要出无统计的包必须显式写 --no-stats。
    if not GLANCE_KEY and not args.no_stats:
        raise SystemExit(
            "没有 DONGYOU_GLANCE_KEY：本包不会有任何统计（面板看不到在线状态和版本）。\n"
            "  要带统计：DONGYOU_GLANCE_KEY=glance_live_... 再跑一次（Windows 用 set 或 $env:）。\n"
            "  确实想要无统计包：加 --no-stats。"
        )
    check_env()
    check_signing()
    check_version_consistency()
    if args.clean and BUILD.exists():
        shutil.rmtree(BUILD)
    BUILD.mkdir(parents=True, exist_ok=True)
    stage_assets()
    base, gen = compile_res(args.debug)
    write_glance_key(gen, args.debug)
    try:
        classes = compile_java(gen)
        add_dex(base, classes)
    finally:
        shutil.rmtree(BUILD / "classes", ignore_errors=True)
    output = sign(base, args.debug)
    verify(output)


if __name__ == "__main__":
    main()
