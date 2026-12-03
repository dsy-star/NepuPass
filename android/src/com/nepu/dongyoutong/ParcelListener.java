package com.nepu.dongyoutong;

import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

/**
 * 收短信 / 微信 / 快递 App 的通知，把里面的取件码抄下来。
 *
 * 由用户在系统设置里打开「通知使用权」之后，系统才把这个服务绑起来
 * （NotificationManagerService 负责），所以清单里 exported="false" 是对的。
 *
 * ================================================================
 * 这个类只做一件事
 * ================================================================
 * 判断包名是不是取件来源（{@link ParcelCapture#isParcelSource}），命中就交给
 * {@link ParcelCapture}；不命中**一个字段都不碰**，直接返回。
 *
 * 🔴 顺序不能调：先比包名，再碰任何字段。
 *    这个权限能看到全机的通知（微信私聊、短信验证码、银行到账），系统会把
 *    每一条都送进这个方法。`if (!ParcelCapture.isParcelSource(pkg)) return;`
 *    是整条隐私边界的全部实现 —— 挪到读 extras 之后，就等于先把别人的
 *    短信正文读进内存了。
 *
 * 🔴 整个方法包在 try 里，异常一律吞掉：这里是系统的通知分发路径，
 *    我们抛一个异常有可能让**别的 App 的通知也不显示**。宁可少记一条。
 *
 * ================================================================
 * 为什么没有第二个服务
 * ================================================================
 * 用户开一次「通知使用权」就够了。再声明一个服务的话系统设置里会多出一项，
 * 而且两个服务同时绑定时哪条通知进哪个服务并不保证 —— 见 ParcelCapture 的类注释。
 */
public class ParcelListener extends NotificationListenerService {

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        try {
            if (sbn == null) return;
            String pkg = sbn.getPackageName();
            if (!ParcelCapture.isParcelSource(pkg)) return;
            ParcelCapture.capture(getApplicationContext(), sbn);
        } catch (Throwable t) {
            // 见类注释：这里的异常不能往系统那边冒。
        }
    }

    /**
     * 用户取消授权 / 服务被系统解绑。
     *
     * 除了调 super 什么都不做：授权状态是每次现查系统设置的
     * （见 NativeBridge 的 parcelNotifOn），在这里再存一个「已断开」的标记，
     * 只会和真实状态打架 —— 用户重新勾上之后那个标记还在，界面就一直显示「没开」。
     */
    @Override
    public void onListenerDisconnected() {
        try {
            super.onListenerDisconnected();
        } catch (Throwable t) {
            // 部分 ROM 上这个方法内部会抛（服务已经被解绑），吞掉。
        }
    }
}
