package com.nepu.dongyoutong;

import android.content.Context;
import android.webkit.JavascriptInterface;

/**
 * 「洗衣机洗完了」的提醒，对网页的那一面。2026-12-02 加。
 *
 * 单独一个对象（`AndroidWash`），理由和 {@link Reminder} 一样：排闹钟这件事
 * 不属于 HTTP 通道，塞进 NativeBridge 会让那个已经八百多行的类更难读。
 * 和 Reminder 的区别是它只持 Context（不需要向系统要权限那么重的动作，
 * 页面已经能通过 AndroidRemind.ask() 要到通知权限）。
 *
 * 分工同 Reminder：**网页算什么时候该响**（它有订单和倒计时），算完把
 * 一个时间点推过来；这里只负责交给系统闹钟。
 */
public class WashReminder {

    private final Context ctx;

    public WashReminder(Context c) {
        this.ctx = c;
    }

    /**
     * 排一条到点提醒。空串 = 排好了；否则是原因（界面原样说出来）。
     *
     * 入参 JSON：`{"at":<毫秒时间戳>,"title":"…","body":"…","name":"…","order":"…"}`
     * 重复调用就是换掉现有那条（同一台机器只会有一条）。
     */
    @JavascriptInterface
    public String set(String json) {
        try {
            return WashAlarm.set(ctx, json);
        } catch (Throwable t) {
            return "排提醒失败：" + String.valueOf(t.getMessage());
        }
    }

    /** 取消（用户洗完、或者这单退了）。 */
    @JavascriptInterface
    public void clear() {
        try {
            WashAlarm.clear(ctx);
        } catch (Throwable ignored) {
        }
    }

    /** 现在有没有排着的提醒、到点是什么时候、能不能响。给界面判断要不要画倒计时卡。 */
    @JavascriptInterface
    public String state() {
        try {
            return WashAlarm.state(ctx);
        } catch (Throwable t) {
            return "{\"on\":false,\"at\":0,\"notify\":false}";
        }
    }
}
