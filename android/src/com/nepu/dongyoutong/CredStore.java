package com.nepu.dongyoutong;

import android.content.Context;
import android.content.SharedPreferences;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;

import java.security.KeyStore;
import java.security.SecureRandom;
import java.security.spec.KeySpec;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 学号密码的落盘方式。
 *
 * 做法和 Windows 端的 DPAPI 一个思路：**密钥由系统保管，文件里只有密文**。
 * 这里用 Android Keystore 生成一把 AES-256 密钥（永不出 Keystore），
 * 每次加密现生成一个随机 IV，存成 base64(iv):base64(密文)。
 *
 * 效果：把 App 私有目录里的这个文件拷出来，在别的机器/别的应用里解不开。
 * 局限：root 过的机器、或者能在这个 App 进程里跑代码的攻击者，照样能解 ——
 *       所以它不是「绝对安全」，只是「拷走文件没用」。
 *
 * 🔴 2026-10-19 加了「备用方式」和「说清楚为什么没存上」。
 *    原因：用户反馈「每次打开都要重输密码」，而旧代码里 save() 失败只返回 false，
 *    界面上只有一句「密码没能加密保存」，既不知道是哪一步坏的，也没有任何补救。
 *    现在分两层：
 *      第一层  Keystore（最强，密钥由系统保管）
 *      第二层  ANDROID_ID + 随机盐 派生密钥（弱一档：拿到文件和这台机器的
 *              ANDROID_ID 就能解，但比「明文躺在 xml 里」好得多，
 *              更比「每次都让人重输」好得多）
 *    两层都失败时返回**具体原因**，界面必须原样告诉用户。
 *
 *    存下来的格式带前缀，读的时候按前缀选解密方式：
 *      k1:<iv>:<密文>                Keystore
 *      s1:<盐>:<iv>:<密文>           备用方式
 *      <iv>:<密文>（无前缀，旧版本）   当作 k1 处理
 */
public final class CredStore {

    /* 🔴 这个字符串是**已经装在用户手机上的数据的家**，不是品牌名。
     *    改名等于把所有人的已存凭据（教务密码、学习通 cookie、饮水状态）
     *    全丢掉：读的时候找不到文件，用户看到的是「要重新输一次密码」。
     *    所以包名早就从 com.hobson.hangyuantong 改成 com.nepu.dongyoutong 了，
     *    这里和下面的 KEY_ALIAS / PBEKeySpec 盐都保持原样，永远别动。 */
    private static final String PREFS = "hangyuantong";
    /**
     * 学习通存的是 **cookie**，不是密码。
     *
     * 为什么不存密码：学习通登录一次能管很久，存 cookie 就够用了；
     * 而且超星风控分级（首次警告 → 冻结 24 小时 → 灰名单人工申诉），
     * 少存一份密码就少一次「拿旧密码反复去撞」的机会。
     */
    private static final String FIELD_CX = "cx.cookies";
    /**
     * 学习通的**账号密码**（用户 2026-10-22 要求存的）。
     *
     * 为什么之前只存 cookie：登录一次能管很久，少存一份密码就少一次
     * 「拿旧密码反复去撞」触发风控的机会。但 cookie 会过期，一过期就得
     * 重新翻密码 —— 用户明确说不要这样。折中做法：
     *   · 密码加密存本机（和门户同一套 Keystore）
     *   · **只在用户点「重新连接」时用**，绝不后台自动去撞
     *   · 服务端明确说账号密码不对 ⇒ 立刻删掉这份，不拿错的密码反复试
     */
    private static final String FIELD_CX_PWD = "cx.pwd";
    /**
     * 签到用的**设备码**（`deviceCode`，见 {@link CxSign}）。
     *
     * 为什么它必须落在本机而不能每次现算：学习通把 deviceCode 当「哪台手机」认。
     * 每场签到换一个，服务端看到的就是「不同设备在轮流替同一个人签」——
     * 现象是第二场开始回「同一设备不允许重复签到」，而且这个错**不会**说清原因。
     * 所以：第一次随机生成 → 加密存这里（和 cookie 同一套 Keystore）→ 之后一直用。
     *
     * 🔴 它不是凭据，但也不该明文躺在 SharedPreferences 里：它是「这台机器」
     *    的指纹，和 cookie 一起泄漏的后果是别人能拿它把签到刷到你这台机器的名下。
     */
    private static final String FIELD_CX_SIGN_DEVICE = "cx.sign.device";
    /**
     * 慧生活798（宿舍接水）：整段 JSON（token + 手机号 + 设备列表）。
     *
     * 🔴 和 cookie 一样走 {@link #savePlain} —— 只有一份加解密实现。
     *    另抄一份的话，两边的前缀（k1/s1）和备用方式迟早漂移。
     * 🔴 这里面有**登录凭据**（token 等同于一张长期门票），必须加密存。
     */
    private static final String FIELD_WATER = "water.state";
    /**
     * 趣智校园（洗澡热水）：整段 JSON（loginCode + userId/accountId/projectId +
     * 手机号 + 绑过的设备列表）。
     *
     * 🔴 `loginCode` 就是一张长期门票，另外还有**明文密码的 MD5 后 10 位**
     *    要一起存（改密码时才用得上）—— 所以和 water.state 同样必须加密存，
     *    走同一份 savePlain，别另抄一份加解密。
     */
    private static final String FIELD_QZXY = "qzxy.state";
    /**
     * 胖乖生活（洗衣机/洗鞋机）：整段 JSON（token + 手机号 + 最近的订单）。
     *
     * 🔴 `token` 就是一张长期门票（服务端只认 `code:2` = 过期），
     *    必须和 water/qzxy 一样走 savePlain，别另抄一份加解密。
     */
    private static final String FIELD_WASH = "wash.state";
    private static final String SALT = "cred.salt";
    private static final String KEY_ALIAS = "hangyuantong.cred.v1";
    private static final String TRANSFORM = "AES/GCM/NoPadding";
    private static final int TAG_BITS = 128;
    private static final int PBKDF2_ROUNDS = 20000;

    private CredStore() {}

    // ------------------------------------------------------------ 存取入口

    /** 学习通的 cookie 罐子（整段 JSON）。空串表示成功，其余为 soft 或 fail: 原因。 */
    public static String saveCx(String cookiesJson) {
        if (cookiesJson == null || cookiesJson.isEmpty()) return "fail: 没有可存的 cookie";
        return savePlain(FIELD_CX, cookiesJson);
    }

    /** 取回 cookie JSON。解不开返回空串。 */
    public static String loadCx() {
        return loadPlain(FIELD_CX);
    }

    public static String cxState() {
        if (readBlob(FIELD_CX).isEmpty()) return "none";
        return loadPlain(FIELD_CX).isEmpty() ? "broken" : "ok";
    }

    public static void clearCx() {
        clearField(FIELD_CX);
    }

    /** 学习通账号密码。返回值和 savePlain 同构（'' 成功 / 'soft' / 'fail: 原因'）。 */
    public static String saveCxPwd(String user, String pass) {
        return saveInto(FIELD_CX_PWD, user, pass);
    }

    public static String loadCxPwd() {
        return loadFrom(FIELD_CX_PWD);
    }

    public static String cxPwdState() {
        return stateOf(FIELD_CX_PWD);
    }

    public static void clearCxPwd() {
        clearField(FIELD_CX_PWD);
    }

    /** 签到设备码。空串表示没存过（调用方会去生成一个）。 */
    public static String loadCxSignDevice() {
        return loadPlain(FIELD_CX_SIGN_DEVICE);
    }

    /** 存设备码。返回值和 savePlain 同构（'' 成功 / 'soft' / 'fail: 原因'）。 */
    public static String saveCxSignDevice(String code) {
        return savePlain(FIELD_CX_SIGN_DEVICE, code == null ? "" : code);
    }

    /**
     * 签到模块的**多账号表**：整段 JSON 数组。
     *
     * <pre>
     * [{"id":"…","phone":"…","pwd":"…","puid":"…","name":"…","fid":"…",
     *   "school":"…","uname":"…","clientId":"…","deviceCode":"…",
     *   "faceObjectId":"…","faceImages":[{"objectId":"…","at":…}],
     *   "cookies":"[…]","at":…}]
     * </pre>
     *
     * 🔴 里面同时有**密码明文**和**整份 cookie**（等价于已登录的票据），
     *    所以和其它凭据一样走 savePlain（k1/s1 前缀、Keystore 优先）。
     *    绝不写 localStorage：`cx.sign.who` 那种只放昵称和 puid 的可以，
     *    这个不行。
     */
    private static final String FIELD_CX_SIGN_ACCOUNTS = "cx.sign.accounts";

    /** 账号表原文（解不开返回空串）。 */
    public static String loadCxSignAccounts() {
        return loadPlain(FIELD_CX_SIGN_ACCOUNTS);
    }

    /** 存账号表。返回值和 savePlain 同构（'' 成功 / 'soft' / 'fail: 原因'）。 */
    public static String saveCxSignAccounts(String json) {
        if (json == null || json.isEmpty()) return clearCxSignAccounts();
        return savePlain(FIELD_CX_SIGN_ACCOUNTS, json);
    }

    /** 清掉账号表（「全部删除」用）。返回值同 savePlain。 */
    public static String clearCxSignAccounts() {
        return savePlain(FIELD_CX_SIGN_ACCOUNTS, "");
    }

    // ---- 慧生活798（宿舍接水）----
    // 存的是整段 JSON：token、手机号、设备列表、上次同步时间。
    // 和 cookie 同一套（savePlain），不另起一份加解密。

    /** 空串表示成功，其余为 soft 或 fail: 原因。 */
    public static String saveWater(String json) {
        if (json == null || json.isEmpty()) return "fail: 没有可存的数据";
        return savePlain(FIELD_WATER, json);
    }

    /** 取回 JSON。解不开返回空串（当作没登录），绝不把异常抛给 JS。 */
    public static String loadWater() {
        return loadPlain(FIELD_WATER);
    }

    /** "none" / "ok" / "broken"，给界面区分「没登录」和「存着但解不开」。 */
    public static String waterState() {
        if (readBlob(FIELD_WATER).isEmpty()) return "none";
        return loadPlain(FIELD_WATER).isEmpty() ? "broken" : "ok";
    }

    public static void clearWater() {
        clearField(FIELD_WATER);
    }

    // ---- 趣智校园（宿舍洗澡热水）----
    // 和慧生活同一套：存整段 JSON，走 savePlain（Keystore → 软件密钥两级）。

    /** 空串表示成功，其余为 soft 或 fail: 原因。 */
    public static String saveQzxy(String json) {
        if (json == null || json.isEmpty()) return "fail: 没有可存的数据";
        return savePlain(FIELD_QZXY, json);
    }

    /** 取回 JSON。解不开返回空串（当作没登录），绝不把异常抛给 JS。 */
    public static String loadQzxy() {
        return loadPlain(FIELD_QZXY);
    }

    /** "none" / "ok" / "broken"，给界面区分「没登录」和「存着但解不开」。 */
    public static String qzxyState() {
        if (readBlob(FIELD_QZXY).isEmpty()) return "none";
        return loadPlain(FIELD_QZXY).isEmpty() ? "broken" : "ok";
    }

    public static void clearQzxy() {
        clearField(FIELD_QZXY);
    }

    // ---- 胖乖生活（共享洗衣机）----
    // 和上面两套同一套：存整段 JSON，走 savePlain。

    /** 空串表示成功，其余为 soft 或 fail: 原因。 */
    public static String saveWash(String json) {
        if (json == null || json.isEmpty()) return "fail: 没有可存的数据";
        return savePlain(FIELD_WASH, json);
    }

    /** 取回 JSON。解不开返回空串（当作没登录），绝不把异常抛给 JS。 */
    public static String loadWash() {
        return loadPlain(FIELD_WASH);
    }

    /** "none" / "ok" / "broken"，给界面区分「没登录」和「存着但解不开」。 */
    public static String washState() {
        if (readBlob(FIELD_WASH).isEmpty()) return "none";
        return loadPlain(FIELD_WASH).isEmpty() ? "broken" : "ok";
    }

    public static void clearWash() {
        clearField(FIELD_WASH);
    }

    private static String saveInto(String field, String user, String pass) {
        String json;
        try {
            JSONObject o = new JSONObject();
            o.put("u", user);
            o.put("p", pass);
            json = o.toString();
        } catch (Throwable t) {
            return "fail: 组装数据出错（" + brief(t) + "）";
        }
        return savePlain(field, json);
    }

    /**
     * 存一段任意文本（自己保证里面是什么）。学习通那边存的是 cookie JSON。
     *
     * 抽出来是为了**只有一份加解密实现** —— 以前只有账号密码走这里，
     * 再抄一份给 cookie 的话，两边的前缀/备用方式迟早会漂移。
     */
    private static String savePlain(String field, String plain) {
        // 第一层：Keystore
        String whyKeystore = null;
        try {
            String blob = "k1:" + encryptWithKeystore(plain);
            if (prefs().edit().putString(field, blob).commit()) return "";
            whyKeystore = "写文件失败";
        } catch (Throwable t) {
            whyKeystore = brief(t);
        }

        // 第二层：软件密钥
        try {
            String blob = "s1:" + encryptWithSoftware(plain);
            if (prefs().edit().putString(field, blob).commit()) return "soft";
            return "fail: 写文件失败（Keystore：" + whyKeystore + "）";
        } catch (Throwable t) {
            return "fail: 系统密钥库不可用（" + whyKeystore + "），备用方式也失败（" + brief(t) + "）";
        }
    }

    private static String stateOf(String field) {
        if (readBlob(field).isEmpty()) return "none";
        return loadFrom(field).isEmpty() ? "broken" : "ok";
    }

    private static void clearField(String field) {
        try {
            prefs().edit().remove(field).apply();
        } catch (Throwable ignored) {
            // Keep the bridge responsive if storage is unavailable.
        }
    }

    private static String loadFrom(String field) {
        String json = loadPlain(field);
        if (json.isEmpty()) return "";
        try {
            JSONObject o = new JSONObject(json);
            String u = o.optString("u", "");
            String p = o.optString("p", "");
            if (u.isEmpty() || p.isEmpty()) return "";
            JSONObject out = new JSONObject();
            out.put("u", u);
            out.put("p", p);
            return out.toString();
        } catch (Throwable t) {
            return "";
        }
    }

    /** 解一段密文。解不开一律返回空串（当作没存），绝不把异常抛给 JS。 */
    private static String loadPlain(String field) {
        String blob = readBlob(field);
        if (blob.isEmpty()) return "";
        try {
            if (blob.startsWith("s1:")) return decryptWithSoftware(blob.substring(3));
            if (blob.startsWith("k1:")) return decryptWithKeystore(blob.substring(3));
            return decryptWithKeystore(blob);            // 旧版本没有前缀
        } catch (Throwable t) {
            return "";
        }
    }

    // ------------------------------------------------------------ Keystore

    private static SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            try {
                return ((KeyStore.SecretKeyEntry) ks.getEntry(KEY_ALIAS, null)).getSecretKey();
            } catch (Throwable stale) {
                /* 🔴 2026-12-01：条目在册、钥匙取不出来。
                 *
                 * 系统更新、恢复出厂、厂商 ROM 重置硬件保护密钥、或者指纹/锁屏
                 * 口令变更让密钥失效之后，就会长期停在这个状态 —— 而
                 * `containsAlias` 仍然是 true，所以下面的「重新生成」那一支
                 * **永远走不到**。结果是这台机器每一次保存都掉进软密钥
                 * （返回 'soft'），一辈子只有弱加密。
                 *
                 * 删掉这个坏别名再重建：老 k1 密文本来就已经解不开了
                 * （loadPlain 会返回空串，界面显示「存着但解不开」，重登一次就好），
                 * 而 s1 那层的密文只跟 ANDROID_ID + 盐有关，不受影响。 */
                try { ks.deleteEntry(KEY_ALIAS); } catch (Throwable ignored) { }
            }
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        kg.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return kg.generateKey();
    }

    private static String encryptWithKeystore(String plain) throws Exception {
        byte[] iv = newIv();
        Cipher c = Cipher.getInstance(TRANSFORM);
        c.init(Cipher.ENCRYPT_MODE, key(), new GCMParameterSpec(TAG_BITS, iv));
        byte[] ct = c.doFinal(plain.getBytes("UTF-8"));
        return b64(iv) + ":" + b64(ct);
    }

    private static String decryptWithKeystore(String body) throws Exception {
        int i = body.indexOf(':');
        if (i <= 0) throw new IllegalArgumentException("格式不对");
        byte[] iv = unB64(body.substring(0, i));
        byte[] ct = unB64(body.substring(i + 1));
        Cipher c = Cipher.getInstance(TRANSFORM);
        c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(TAG_BITS, iv));
        return new String(c.doFinal(ct), "UTF-8");
    }

    // ------------------------------------------------------------ 备用方式

    /**
     * 盐只在第一次生成，之后复用 —— 换了盐旧密文就解不开了。
     */
    private static byte[] salt() {
        SharedPreferences p = prefs();
        String s = p.getString(SALT, "");
        if (s != null && !s.isEmpty()) {
            try {
                return unB64(s);
            } catch (Throwable ignored) {
                // 盐坏了就只能换一个（旧密文随之作废，等于让用户重输一次）
            }
        }
        byte[] fresh = new byte[16];
        new SecureRandom().nextBytes(fresh);
        p.edit().putString(SALT, b64(fresh)).commit();
        return fresh;
    }

    private static SecretKey softwareKey(byte[] salt) throws Exception {
        Context ctx = App.ctx();
        if (ctx == null) throw new IllegalStateException("应用上下文为空");
        String id = Settings.Secure.getString(ctx.getContentResolver(), Settings.Secure.ANDROID_ID);
        if (id == null) id = "";
        KeySpec spec = new PBEKeySpec((id + "|hangyuantong.cred").toCharArray(),
                salt, PBKDF2_ROUNDS, 256);
        SecretKeyFactory f = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA1");
        return new SecretKeySpec(f.generateSecret(spec).getEncoded(), "AES");
    }

    private static String encryptWithSoftware(String plain) throws Exception {
        byte[] s = salt();
        byte[] iv = newIv();
        Cipher c = Cipher.getInstance(TRANSFORM);
        c.init(Cipher.ENCRYPT_MODE, softwareKey(s), new GCMParameterSpec(TAG_BITS, iv));
        byte[] ct = c.doFinal(plain.getBytes("UTF-8"));
        return b64(s) + ":" + b64(iv) + ":" + b64(ct);
    }

    private static String decryptWithSoftware(String body) throws Exception {
        String[] parts = body.split(":");
        if (parts.length != 3) throw new IllegalArgumentException("格式不对");
        byte[] s = unB64(parts[0]);
        byte[] iv = unB64(parts[1]);
        byte[] ct = unB64(parts[2]);
        Cipher c = Cipher.getInstance(TRANSFORM);
        c.init(Cipher.DECRYPT_MODE, softwareKey(s), new GCMParameterSpec(TAG_BITS, iv));
        return new String(c.doFinal(ct), "UTF-8");
    }

    // ------------------------------------------------------------ 小工具

    private static SharedPreferences prefs() {
        Context ctx = App.ctx();
        if (ctx == null) throw new IllegalStateException("应用上下文为空");
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static String readBlob(String field) {
        try {
            String b = prefs().getString(field, "");
            return b == null ? "" : b;
        } catch (Throwable t) {
            return "";
        }
    }

    private static byte[] newIv() {
        byte[] iv = new byte[12];
        new SecureRandom().nextBytes(iv);
        return iv;
    }

    private static String b64(byte[] b) {
        return Base64.encodeToString(b, Base64.NO_WRAP);
    }

    private static byte[] unB64(String s) {
        return Base64.decode(s, Base64.NO_WRAP);
    }

    /** 异常压成一行短话，别把整段堆栈塞进界面。也绝不带出密码。 */
    private static String brief(Throwable t) {
        String m = t.getMessage();
        String s = t.getClass().getSimpleName() + (m == null ? "" : ": " + m);
        return s.length() > 80 ? s.substring(0, 80) + "…" : s;
    }
}
