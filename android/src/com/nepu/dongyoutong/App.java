package com.nepu.dongyoutong;

import android.app.Application;
import android.content.Context;

import app.appglance.AppGlance;

/** 只为给 CredStore 一个稳定的 Context —— 存凭据的代码不该依赖 Activity 生命周期。 */
public class App extends Application {

    private static Context ctx;

    @Override
    public void onCreate() {
        super.onCreate();
        ctx = getApplicationContext();
        startGlance();
    }

    /**
     * 统计上报。失败一律吞掉：这是个附属功能，它出任何问题都不该影响开 App。
     *
     * 三个约定：
     * - GlanceKey.VALUE 是构建时生成的（build_apk.py 的 write_glance_key）。
     *   空串表示这次构建没配写键，直接不初始化 —— 没有统计，但功能一切照常。
     * - 只发会话/在线/自定义事件，不调 identify()，也不调 setUserProperties()：
     *   面板第 1 步那两项是关着的，保持纯匿名 install id。
     * - DEBUG 只有在 --debug 构建里才是 true。正式包是 false，事件进 Live；
     *   测试包传 true 才会真的发（否则 SDK 认为你在调试，一条都不发）。
     */
    private void startGlance() {
        if (GlanceKey.VALUE.isEmpty()) {
            return;
        }
        try {
            AppGlance.configure(this, GlanceKey.VALUE, GlanceKey.DEBUG);
        } catch (Throwable t) {
            // SDK 内部已经兜住大部分情况，这里只防 class 加载层面的意外。
            // 🔴 2026-12-04 改：正式包也打日志（只进 logcat，界面上一个字都没有）。
            //    原来只在调试包里打，理由是「用户看不到也不该看到」—— 但 0.4.0 那次
            //    ArchTaskExecutor 缺失正是被这个 catch 吞掉的：包能开、功能全对，
            //    只是永远不上报，从外面和「没人用」一模一样。真出了事，用户导一份
            //    日志过来就有话可查，比什么都不留强。
            android.util.Log.e("AppGlanceBoot", "configure failed", t);
        }
    }

    public static Context ctx() {
        return ctx;
    }
}
