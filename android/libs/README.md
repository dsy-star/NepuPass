# 手工下载的依赖 jar（没有 Gradle）

这个项目是 `build_apk.py` 直接调 aapt2 / javac / d8 的手工流水线，没有依赖解析器，
所以第三方库只能这样摊平放进来。**升级任何一个都要连它整条依赖链一起换**，
照下面的坐标重新下载、重新比对 `appglance-1.3.0.aar` 里 `META-INF/` 的 POM 再说。

## AppGlance 1.3.0 及其闭包

```bash
G=https://dl.google.com/dl/android/maven2      # 只有 Google Maven 有 JVM 变体
M=https://repo1.maven.org/maven2
```

| 文件 | 来源坐标 | 原始大小 |
|---|---|---|
| `appglance-1.3.0.jar` | `$M/app/appglance/appglance/1.3.0/appglance-1.3.0.aar` 里的 `classes.jar` | 113,383（aar） |
| `lifecycle-common-jvm-2.8.7.jar` | `$G/androidx/lifecycle/lifecycle-common-jvm/2.8.7/lifecycle-common-jvm-2.8.7.jar` | 57,238 |
| `lifecycle-runtime-android-2.8.7.jar` | `$G/androidx/lifecycle/lifecycle-runtime-android/2.8.7/lifecycle-runtime-android-2.8.7.aar` 里的 `classes.jar` | 82,180（aar） |
| `lifecycle-process-2.8.7.jar` | `$G/androidx/lifecycle/lifecycle-process/2.8.7/lifecycle-process-2.8.7.aar` 里的 `classes.jar` | 15,241（aar） |
| `kotlin-stdlib-2.2.10.jar` | `$M/org/jetbrains/kotlin/kotlin-stdlib/2.2.10/kotlin-stdlib-2.2.10.jar` | 1,750,374 |
| `kotlinx-coroutines-core-jvm-1.7.3.jar` | `$M/org/jetbrains/kotlinx/kotlinx-coroutines-core-jvm/1.7.3/kotlinx-coroutines-core-jvm-1.7.3.jar` | 1,551,152 |
| `kotlinx-coroutines-android-1.7.3.jar` | `$M/org/jetbrains/kotlinx/kotlinx-coroutines-android/1.7.3/kotlinx-coroutines-android-1.7.3.jar` | 20,637 |
| `annotation-jvm-1.8.0.jar` | `$G/androidx/annotation/annotation-jvm/1.8.0/annotation-jvm-1.8.0.jar` | 56,126 |
| `core-common-2.2.0.jar` | `$G/androidx/arch/core/core-common/2.2.0/core-common-2.2.0.jar` | 11,657 |
| `core-runtime-2.2.0.jar` | `$G/androidx/arch/core/core-runtime/2.2.0/core-runtime-2.2.0.aar` 里的 `classes.jar` | 6,270 |

## 三个容易踩的坑

1. **`lifecycle-common` 必须取 `-jvm` 那个坐标。**
   Maven Central 上的 `androidx.lifecycle:lifecycle-common:2.8.7` 是 KMP 空壳
   （8,235 B，里面只有 `commonMain/default/linkdata/*.knm`，**零 class**），
   拿它会得到 `Type 'androidx.lifecycle.Lifecycle' was not found` 之类的 d8 报错。
   真类在 `lifecycle-common-jvm` 里，而且只在 Google Maven。

2. **`annotation` / `core-common` 同理。**
   `androidx.annotation:annotation:1.8.0` 是空壳，要 `annotation-jvm`；
   `core-common` 要 `.jar`，`.aar` 那个地址 404。

3. **`kotlinx-coroutines-android` 只有 jar，没有 aar。**
   `.../kotlinx-coroutines-android/1.7.3/kotlinx-coroutines-android-1.7.3.aar` 是 404。

4. **`core-runtime` 必须带（和 3 不同，这条是实测踩出来的）。**
   `LifecycleRegistry` 做「必须在主线程」检查时会调
   `androidx.arch.core.executor.ArchTaskExecutor`，那个类在 `core-runtime` 里，
   不在 `core-common` 里。漏了它的表现很隐蔽：`AppGlance.configure()` 抛
   `NoClassDefFoundError: Failed resolution of: Landroidx/arch/core/executor/ArchTaskExecutor;`，
   被 `App.java` 的 catch 吞掉，于是 SDK 只打印 `debug mode on` 那两行、
   一条事件都不发（`install.pending` 永远 true、`no_backup/` 永远空）。
   排查方法：把 `catch (Throwable ignored)` 临时改成打日志。

## 不需要的

`androidx.startup:startup-runtime` 和 `androidx.profileinstaller` 不用带。
它们是 `lifecycle-process` 的可选优化，AppGlance 的 `LifecycleBridge` 检测不到
`androidx.startup.InitializationProvider` 时会自己
`registerActivityLifecycleCallbacks` 兜底，sessions 和「active right now」照常工作 ——
logcat 里会出现一行 `androidx.startup's InitializationProvider isn't in this app's manifest…`
作为提示，这是**正常的**，不是错误。
（这也正是我们不往 manifest 里写那个 provider 的原因：aapt2 没有 manifest merge，
`${applicationId}` 占位符不会被替换，写进去反而会让 APK 一启动就崩。）

## 第 5 条坑（最贵的一条，会毁掉整个 App）

**换成 R8 之后必须写 `-keepattributes *Annotation*`，否则 `@JavascriptInterface` 全没。**

R8 默认会把注解属性整个裁掉（`-keep` 只保住类和方法，不保 attributes），而
WebView 的 `addJavascriptInterface` 是**靠反射读注解**决定哪些方法暴露给 JS 的。
注解一没：`window.Android` 这个对象还在（所以 `!!window.Android` 是 true，
不报错也不崩），但上面一个方法都调不到。于是 `web/native.js` 开头的守卫
`typeof window.Android.req !== 'function'` 直接 return，整个数据层不加载 ——
表现是「此功能需在东油通 Android 版使用」「请在东油通 App 内打开教务登录」、
账号连接全是空的、课表同步不了。看着像学校接口挂了，其实和网络无关。

用 D8 时默认保留，换 R8 之后才踩到，所以第一次出包没发现。

验法（现在是 `build_apk.py` 的 `verify()` 自动做的，不合格直接不出包）：

```bash
dexdump classes.dex | grep -c 'Landroid/webkit/JavascriptInterface;'   # 必须 >= 1
```

或直接数字节：

```python
zipfile.ZipFile("x.apk").read("classes.dex").count(b"Landroid/webkit/JavascriptInterface;")
```

正确写法见 `android/proguard-rules.pro`：

```
-keepattributes *Annotation*
-keepattributes Signature, InnerClasses, EnclosingMethod
-keepattributes Exceptions, SourceFile, LineNumberTable
```

## 体积

R8 之后 dex 从 191 KB 涨到约 302 KB，方法数 1,437 → 约 2,160。
离 65,536 还很远，所以 `build_apk.py` 仍然只产一个 `classes.dex`，不需要 multidex。
