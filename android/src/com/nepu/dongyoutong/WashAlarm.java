package com.nepu.dongyoutong;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONObject;

/**
 * 「洗衣机洗完了」这一条闹钟。2026-12-02 加。
 *
 * 为什么不并进 {@link Remind}：Remind 的那份清单是**整体替换**的 —— app.js
 * 每次同步课表、改作息都会 `apply()` 一整个新清单，`clear()` 更是直接清空
 * 整张 K_LIST。洗衣机这条是用户自己扫码下单、付完钱才有的，不能被「今天
 * 没课」这种同步顺手抹掉。所以它自己一份 SharedPreferences，自己一条闹钟。
 *
 * 🔴 必须在**系统闹钟**里排，不能在 JS 里 setTimeout：
 *    用户付完钱大概率就把应用划掉了 —— 页面一销毁 setTimeout 就没了，
 *    而那时候衣服还在洗，用户还以为会有提醒。这正是 {@link Remind} 类
 *    注释里反复强调的那个坑，这里原样适用。
 *
 * 🔴 只存一条：同时洗两桶衣服的人极少，而多存会带来「哪条该显示在卡片上」
 *    的问题。真需要多条的时候再加，别提前把复杂度写进来。
 */
final class WashAlarm {

    private static final String SP = "hyt_wash_alarm";
    private static final String K_AT = "at";        // 到点的毫秒时间戳
    private static final String K_TITLE = "title";
    private static final String K_BODY = "body";
    private static final String K_NAME = "name";    // 机器名，卡片上要写
    private static final String K_ORDER = "order";  // 订单号，用来判断是不是同一单

    /** 通知里点进来要落的页面名（{@code MainActivity.EXTRA_PAGE}，只收小写字母）。 */
    static final String PAGE = "wash";

    private static final int REQ = 3001;

    private WashAlarm() {
    }

    /**
     * 排一条（或换掉现有的那条）。
     *
     * @param json `{"at":<毫秒>,"title":"…","body":"…","name":"…","order":"…"}`
     * @return 空串 = 排好了；否则是给用户看的原因（界面原样说出来）。
     */
    static String set(Context c, String json) {
        long at = 0;
        String title = "";
        String body = "";
        String name = "";
        String order = "";
        try {
            JSONObject o = new JSONObject(json == null ? "{}" : json);
            at = o.optLong("at", 0L);
            title = clip(o.optString("title", ""), 40);
            body = clip(o.optString("body", ""), 80);
            name = clip(o.optString("name", ""), 40);
            order = clip(o.optString("order", ""), 40);
        } catch (Throwable t) {
            return "提醒内容读不懂";
        }
        long now = System.currentTimeMillis();
        // 已经过去的不排：那不是「提醒」，是骚扰。超过 2 天的也不排 ——
        // 洗一次衣服不会洗两天，那多半是服务端时间读歪了。
        if (at <= now) return "到点时间已经过去了";
        if (at > now + 2L * 24 * 3600 * 1000) return "到点时间太远了，没排";

        if (!Notify.allowed(c)) {
            // 先照样排上（用户去开了权限、或者系统本来只是暂时关着，到点还能响），
            // 只是把实情告诉界面。返回空串会让界面以为一定能响。
            save(c, at, title, body, name, order);
            arm(c);
            return "通知权限没开，到时候可能不响";
        }
        save(c, at, title, body, name, order);
        arm(c);
        return "";
    }

    /** 取消（用户洗完了、或者退了这单）。 */
    static void clear(Context c) {
        try {
            prefs(c).edit().clear().apply();
        } catch (Throwable ignored) {
        }
        try {
            AlarmManager am = am(c);
            if (am != null) am.cancel(pending(c));
        } catch (Throwable ignored) {
        }
    }

    /** 开机 / 升级之后重排。闹钟不写磁盘，不重排就等于静默消失。 */
    static void rearm(Context c) {
        try {
            if (at(c) > System.currentTimeMillis()) arm(c);
        } catch (Throwable ignored) {
        }
    }

    /**
     * 当前实情，给界面判断「要不要显示倒计时卡」。
     *
     * 返回 `{"on":true,"at":1699…,"name":"…","order":"…","notify":true}`；
     * `on:false` 表示没有排着的提醒。
     */
    static String state(Context c) {
        try {
            long at = at(c);
            boolean on = at > System.currentTimeMillis();
            JSONObject o = new JSONObject();
            o.put("on", on);
            o.put("at", at);
            o.put("name", prefs(c).getString(K_NAME, ""));
            o.put("order", prefs(c).getString(K_ORDER, ""));
            o.put("notify", Notify.allowed(c));
            return o.toString();
        } catch (Throwable t) {
            return "{\"on\":false,\"at\":0,\"notify\":false}";
        }
    }

    /** 到点了：弹通知，然后把这条清掉（下一条由下次下单重新排）。 */
    static void fire(Context c) {
        try {
            SharedPreferences p = prefs(c);
            String title = p.getString(K_TITLE, "衣服洗好了");
            String body = p.getString(K_BODY, "");
            Notify.show(c, Notify.CH_WASH, Notify.ID_WASH,
                    title == null || title.isEmpty() ? "衣服洗好了" : title,
                    body, PAGE);
            p.edit().clear().apply();
        } catch (Throwable ignored) {
        }
    }

    // ---------------------------------------------------------------- 内部

    private static void save(Context c, long at, String title, String body,
                             String name, String order) {
        prefs(c).edit()
                .putLong(K_AT, at)
                .putString(K_TITLE, title)
                .putString(K_BODY, body)
                .putString(K_NAME, name)
                .putString(K_ORDER, order)
                .apply();
    }

    private static void arm(Context c) {
        AlarmManager am = am(c);
        if (am == null) return;
        long at = at(c);
        if (at <= 0) return;
        PendingIntent pi = pending(c);
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                // 精确闹钟被系统收走时 setExactAndAllowWhileIdle 会抛
                // SecurityException —— 退到不精确的那一档，晚几分钟响，
                // 总比根本不响强（同 Remind.armAll 的做法）。
                try {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                } catch (SecurityException se) {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
                }
            } else {
                am.set(AlarmManager.RTC_WAKEUP, at, pi);
            }
        } catch (Throwable ignored) {
            // 排不上就排不上，界面那边会按 state() 说真话。
        }
    }

    private static PendingIntent pending(Context c) {
        Intent it = new Intent(c, WashAlarmReceiver.class);
        it.setAction(WashAlarmReceiver.ACTION);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(c, REQ, it, flags);
    }

    private static long at(Context c) {
        try {
            return prefs(c).getLong(K_AT, 0L);
        } catch (Throwable t) {
            return 0L;
        }
    }

    private static AlarmManager am(Context c) {
        try {
            return (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        } catch (Throwable t) {
            return null;
        }
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(SP, Context.MODE_PRIVATE);
    }

    private static String clip(String s, int max) {
        String v = s == null ? "" : s;
        return v.length() <= max ? v : v.substring(0, max);
    }
}
