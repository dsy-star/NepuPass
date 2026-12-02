package com.nepu.dongyoutong;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 洗衣机倒计时到点了。2026-12-02 加。
 *
 * 只认自己那一条 action；整个包在 try/catch 里 —— 闹钟响的时候应用多半
 * 不在内存，任何异常都会变成系统日志里一行看不懂的 FATAL，而用户只看到
 * 「它又没提醒我」。
 */
public class WashAlarmReceiver extends BroadcastReceiver {

    static final String ACTION = "com.nepu.dongyoutong.WASH_ALARM";

    @Override
    public void onReceive(Context c, Intent it) {
        if (c == null || it == null) return;
        if (!ACTION.equals(it.getAction())) return;
        try {
            WashAlarm.fire(c);
        } catch (Throwable ignored) {
        }
    }
}
