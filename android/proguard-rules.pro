# R8 规则。build_apk.py 的 add_dex() 会把这个文件传给 R8 的 --pg-conf。
#
# 为什么自有代码一行都不能混淆：
# WebView 里的 JS 是通过 addJavascriptInterface 注册的桥按**方法名字符串**
# 反射调回来的（Android.req / Android.wake / Android.storageInfo ……），
# 方法一改名就是运行时 no such method，整个 App 的联网、存储、分享全哑。
# 组件类还被 AndroidManifest.xml 按类名引用，改了名连启动都启动不了。

-keep class com.nepu.dongyoutong.** { *; }

# 🔴 不写这条，App 会是「能启动但所有原生功能都没了」的样子。
#
# R8 默认会把**注解属性整体丢掉**（-keep 只保类和方法，不保 attributes）。
# 而 WebView 的 addJavascriptInterface 是**靠反射读 @JavascriptInterface 注解**
# 来决定哪些方法能暴露给 JS 的 —— 注解一没，window.Android 这个对象还在，
# 但上面一个方法都调不到。表现就是 native.js 的入口守卫
# `typeof window.Android.req !== 'function'` 直接 return，整个数据层不加载，
# 于是「此功能需在东油通 Android 版使用」「请在东油通 App 内打开教务登录」，
# 账号连接全是空的。看起来像学校接口挂了，其实是这一个 attribute 没了。
#
# 验法是数 dex 里的注解字符串：
#   dexdump classes.dex | grep -c 'Landroid/webkit/JavascriptInterface;'   # 必须 >= 1
# 用 D8 时默认保留，换成 R8 之后才踩到，所以第一次出包没有发现。
-keepattributes *Annotation*

# 顺带把调试和反射常用的一起保住：崩溃栈要有行号、注解处理器和 Gson 那类
# 库要 Signature，Kotlin 元数据在依赖里，保住免得以后加库再踩。
-keepattributes Signature, InnerClasses, EnclosingMethod
-keepattributes Exceptions, SourceFile, LineNumberTable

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
