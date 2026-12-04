# R8 规则。build_apk.py 的 add_dex() 会把这个文件传给 R8 的 --pg-conf。
#
# 为什么自有代码一行都不能混淆：
# WebView 里的 JS 是通过 addJavascriptInterface 注册的桥按**方法名字符串**
# 反射调回来的（Android.req / Android.wake / Android.storageInfo ……），
# 方法一改名就是运行时 no such method，整个 App 的联网、存储、分享全哑。
# 组件类还被 AndroidManifest.xml 按类名引用，改了名连启动都启动不了。

-keep class com.nepu.dongyoutong.** { *; }

# AppGlance：只保公开入口。内部实现（Client / EventCoding / HttpTransport
# 等）允许 R8 收缩和内联 —— 它自己的 proguard.txt 声明了
# "uses no reflection and no serialization by name"，所以裁掉是安全的。
-keep class app.appglance.AppGlance { public static *; }

# 不混淆全局：自有代码必须保名（上面第一条已经保住类名，但成员名靠这条兜底，
# 免得以后谁不小心把 -keep 的 -- 范围改窄了才发现桥坏了）。
-dontobfuscate

# 依赖里引用了一些只在测试/桌面上才有的类（比如 coroutines 的
# sun.misc.SignalHandler、java.lang.instrument.ClassFileTransformer），
# Android 上根本不存在，不警告。
-dontwarn **
