package com.nepu.dongyoutong;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Bundle;
import android.os.Looper;

/**
 * 取一次本机位置（0.6.0 v6）。
 *
 * 为什么需要它：「位置签到」的服务端**只给地址和半径，不给坐标**
 * （getPPTActiveInfo 里 `locationLatitude`/`locationLongitude` 是空串、
 * `latitude` 是 -1、只留 `locationRange: "1000"` 和一句 `locationText`）。
 * 也就是说提交时那对经纬度必须由我们产生 —— 要么取本机定位，要么在地图上选。
 *
 * 🔴 只有这一个类碰定位。网页那边通过 `Android.cxLocate(id)` 拿结果，
 *    结果里带 `acc`（精度，米）和 `src`（哪个 provider），
 *    位置签到判超范围时这两个数字是唯一能解释原因的线索。
 *
 * 🔴 不引入任何第三方定位 SDK（本工程没有 Gradle，也拒绝为此加依赖）：
 *    系统 LocationManager 的 GPS / 网络定位够用，而且不出网、不上报。
 *    代价是没有坐标系转换 —— 系统给的是 WGS84，转 GCJ-02 的活交给网页
 *    （见 cxsign.js 的 wgs2gcj），因为地图瓦片是高德的（GCJ-02）。
 */
final class CxLoc {

    private CxLoc() { }

    /** 定位权限给了没有。没给不该崩，退化成「在地图上自己选点」。 */
    static boolean hasPermission(Context c) {
        if (c == null) return false;
        try {
            return c.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED
                    || c.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
                    == PackageManager.PERMISSION_GRANTED;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 要一次位置，最多等 {@code timeoutMs} 毫秒。
     *
     * 顺序：先看「上次已知位置」（通常瞬间就有，且精度够用 —— 校园里走动
     * 几十米不影响签到）；没有再听一次实时更新。
     * 返回 JSON，拿不到时 `{"ok":0,"msg":"…"}`，调用方照常降级。
     */
    static String once(Context ctx, long timeoutMs) {
        if (ctx == null) return err("没有上下文");
        if (!hasPermission(ctx)) return err("没给定位权限");

        LocationManager lm;
        try {
            lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        } catch (Throwable t) {
            return err("这台设备没有定位服务");
        }
        if (lm == null) return err("这台设备没有定位服务");

        /* ① 上次已知位置：按「谁更新、谁的精度高」挑一个 */
        Location best = null;
        String[] ps = new String[]{
                LocationManager.GPS_PROVIDER,
                LocationManager.NETWORK_PROVIDER,
                LocationManager.PASSIVE_PROVIDER
        };
        for (int i = 0; i < ps.length; i++) {
            Location l = null;
            try {
                l = lm.getLastKnownLocation(ps[i]);
            } catch (Throwable t) {
                /* 有的机型在 provider 关着时直接抛，跳过 */
            }
            if (l == null) continue;
            if (best == null || l.getTime() > best.getTime()) best = l;
        }
        /* 太旧的位置不如没有：一小时前的点可能已经在另一个区了。
           但也不能太严 —— 室内 GPS 经常整节课都是同一个缓存点。 */
        if (best != null && System.currentTimeMillis() - best.getTime() < 30 * 60 * 1000L) {
            return ok(best, ps[0]);
        }

        /* ② 听一次实时更新。这里必须用 Looper：没有 Looper 的线程收不到回调。 */
        final Object lock = new Object();
        final Location[] got = new Location[1];
        final String[] src = new String[1];
        LocationListener li = new LocationListener() {
            @Override public void onLocationChanged(Location l) {
                synchronized (lock) {
                    if (got[0] == null) { got[0] = l; src[0] = "live"; }
                    lock.notifyAll();
                }
            }
            @Override public void onStatusChanged(String p, int s, Bundle b) { }
            @Override public void onProviderEnabled(String p) { }
            @Override public void onProviderDisabled(String p) { }
        };

        int asked = 0;
        try {
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 0L, 0f, li,
                        Looper.getMainLooper());
                asked++;
            }
        } catch (Throwable t) { /* 没网络定位就算了 */ }
        if (asked == 0) {
            try {
                if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                    lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 0L, 0f, li,
                            Looper.getMainLooper());
                    asked++;
                }
            } catch (Throwable t) { /* 同上 */ }
        }
        if (asked == 0) return err("手机的定位开关是关着的（去系统设置里打开）");

        try {
            synchronized (lock) {
                if (got[0] == null) lock.wait(timeoutMs);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            try { lm.removeUpdates(li); } catch (Throwable t) { /* 已经没了 */ }
        }

        if (got[0] != null) return ok(got[0], src[0] == null ? "live" : src[0]);
        /* 听不到就给上次那个（哪怕旧），总比让用户对着空输入框强 */
        if (best != null) return ok(best, "stale");
        return err("等了 " + (timeoutMs / 1000) + " 秒没拿到位置（室内先走到窗边试试）");
    }

    private static String ok(Location l, String src) {
        return "{\"ok\":1,\"lat\":" + l.getLatitude()
                + ",\"lng\":" + l.getLongitude()
                + ",\"acc\":" + (l.hasAccuracy() ? Math.round(l.getAccuracy()) : -1)
                + ",\"at\":" + l.getTime()
                + ",\"src\":\"" + src + "\"}";
    }

    private static String err(String msg) {
        return "{\"ok\":0,\"msg\":\"" + CxNet.jsonStr(msg) + "\"}";
    }
}
