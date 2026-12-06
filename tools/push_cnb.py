#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""把一个安装包推到 CNB 制品库（国内线路）。

    py tools/push_cnb.py                          # 推当前 app.js 里的那一版
    py tools/push_cnb.py --apk some.apk           # 指定文件
    py tools/push_cnb.py --version 0.5.0 --seq 6  # 补推某个测试版
    py tools/push_cnb.py --dry-run                # 只算地址，不联网

令牌从环境变量 CNB_TOKEN 读，或用 --token 传：
    set CNB_TOKEN=xxxx && py tools/push_cnb.py          (cmd)
    export CNB_TOKEN=xxxx && py tools/push_cnb.py       (bash)

🔴 必须**先传 `.pom` 再传安装包**。CNB 的 Maven 制品库要看到 pom 才算建了版本；
   只传 apk 时服务端照样回 201 Created，但文件会被丢掉，之后下载 404 ——
   这个坑踩过一次，别把这段顺序改了。

推完会把自己下回来比一次 sha256：CNB 是分块传输，长度和签名都靠不住，
唯一能证明「传上去的还是那个包」的就是哈希。
"""
import argparse
import hashlib
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import make_update_json as M  # noqa: E402  版本号/地址算法只留一份

POM_TMPL = """<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>%s</groupId>
  <artifactId>%s</artifactId>
  <version>%s</version>
  <packaging>apk</packaging>
  <description>dongyoutong android package</description>
</project>
"""


def die(msg):
    print("[x] " + msg, file=sys.stderr)
    raise SystemExit(1)


def sha256_of(path):
    d = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            d.update(chunk)
    return d.hexdigest()


def put(url, data, token, ctype="application/octet-stream"):
    req = urllib.request.Request(url, data=data, method="PUT")
    req.add_header("Content-Type", ctype)
    req.add_header("Authorization", "Basic " + _basic(token))
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            return r.status, b""
    except urllib.error.HTTPError as e:
        return e.code, e.read()[:400]
    except urllib.error.URLError as e:
        die("连不上 CNB：%s" % e.reason)


def _basic(token):
    import base64
    return base64.b64encode(("cnb:" + token).encode()).decode()


def get(url, token=None):
    req = urllib.request.Request(url)
    if token:
        req.add_header("Authorization", "Basic " + _basic(token))
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()[:400]
    except urllib.error.URLError as e:
        die("连不上 CNB：%s" % e.reason)


def main():
    ap = argparse.ArgumentParser(description="把安装包推到 CNB 制品库（国内线路）")
    ap.add_argument("--apk", default=None,
                    help="安装包路径（默认 android/dist/dongyoutong-<版本>[-vN].apk）")
    ap.add_argument("--version", default=None, help="覆盖版本号（补推旧版时用）")
    ap.add_argument("--seq", type=int, default=None, help="覆盖测试版序号（补推旧版时用）")
    ap.add_argument("--token", default=None, help="访问令牌；不传则读环境变量 CNB_TOKEN")
    ap.add_argument("--dry-run", action="store_true", help="只打印地址，不上传")
    ap.add_argument("--no-verify", action="store_true", help="跳过上传后的回读校验")
    args = ap.parse_args()

    if args.version is None:
        version, _code, _channel, seq = M.read_version()
    else:
        version = args.version
        seq = args.seq or 0
    if args.seq is not None:
        seq = args.seq

    name = M.apk_name(version, seq)
    url = M.cnb_url_of(version, seq)
    pom_url = "%s/%s" % (url.rsplit("/", 1)[0], name[:-4] + ".pom")
    apk = Path(args.apk) if args.apk else M.DIST / name

    print("版本   : %s%s" % (version, " v%d" % seq if seq else ""))
    print("安装包 : %s" % apk)
    print("地址   : %s" % url)
    if args.dry_run:
        return
    if not apk.is_file():
        die("找不到安装包 %s —— 先跑 `py android/build_apk.py`，或用 --apk 指过去" % apk)

    token = args.token or os.environ.get("CNB_TOKEN") or ""
    if not token:
        die("没有令牌：先设置环境变量 CNB_TOKEN，或用 --token 传进来")

    data = apk.read_bytes()
    local_sha = hashlib.sha256(data).hexdigest()
    print("大小   : %d 字节" % len(data))
    print("sha256 : %s" % local_sha)

    # 1) pom —— 顺序不能换，见文件头
    pom = (POM_TMPL % (M.CNB_GROUP, M.CNB_ARTIFACT, M.cnb_ver_of(version, seq))).encode()
    code, body = put(pom_url, pom, token, "application/xml")
    print("pom    : %s -> %d" % (pom_url.rsplit("/", 1)[-1], code))
    if code not in (200, 201, 204):
        _explain(code, body)
        die("pom 上传失败（%d）" % code)

    # 2) 安装包
    print("上传中…（%d 字节，可能要十几秒）" % len(data))
    code, body = put(url, data, token)
    print("apk    : %d" % code)
    if code not in (200, 201, 204):
        _explain(code, body)
        die("安装包上传失败（%d）" % code)

    if args.no_verify:
        print("[ok] 传完了（没做回读校验）")
        return

    # 3) 回读校验
    print("回读校验…")
    code, back = get(url)
    if code != 200:
        _explain(code, back)
        die("传完了但下载不到（%d）—— 先确认 pom 是同一版本目录、制品库允许公开拉取" % code)
    if hashlib.sha256(back).hexdigest() != local_sha:
        die("回读的字节和本地不一致 —— 别发版，先重传")
    print("[ok] 已就绪：%d 字节，sha256 一致" % len(back))
    print("[ok] 国内线路：%s" % url)


def _explain(code, body):
    text = (body or b"").decode("utf-8", "replace")
    if code == 401:
        print("[!] 401：令牌不对或没有这个制品库的权限（常见场景选「制品库」）", file=sys.stderr)
    elif code == 403:
        print("[!] 403：令牌能登录但不能写这个库", file=sys.stderr)
    elif code == 409:
        print("[!] 409：这个路径已经有文件，且制品库禁止覆盖 —— "
              "制品库设置 → 策略管理 → 允许覆盖全部已有版本", file=sys.stderr)
    if text:
        print("    响应：" + text, file=sys.stderr)


if __name__ == "__main__":
    main()
