package com.nepu.dongyoutong;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.media.MediaDrm;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;
import android.util.DisplayMetrics;

import java.io.ByteArrayOutputStream;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.spec.X509EncodedKeySpec;
import java.util.Locale;
import java.util.UUID;

import javax.crypto.Cipher;
import javax.crypto.spec.SecretKeySpec;

import java.security.PublicKey;

/**
 * 签到模块（{@code web/cxsign.js}）唯一要原生帮它做的两件小事。
 *
 * <p>为什么这两件事不能留在网页里：
 *
 * <ul>
 *   <li><b>设备信息 + RSA</b>：学习通换「我是谁」的那个接口（
 *       {@code sso.chaoxing.com/apis/login/userLogin4Uname.do}）不认账号密码，
 *       只认一段用学习通自己的公钥加密的设备指纹。公钥是写死在客户端里的
 *       1024 位 RSA，要按 117 字节一段手动分段加密 —— WebView 里的
 *       {@code crypto.subtle} 只能做 RSA-OAEP / PKCS1-v1_5 且不能控制分段，
 *       出来的密文服务端解不了。</li>
 *   <li><b>设备码（deviceCode）</b>：签到请求必须带一个「这台机器」的标识。
 *       它是随机的、**一台机器一份**，第一次用就固定下来 —— 每次现生成会被
 *       服务端当成新设备，连签两场就撞「同一设备不允许重复签到」。</li>
 * </ul>
 *
 * <p>这个文件里没有一行解析逻辑，也没有一处自己发请求：加密好的设备信息会原样
 * 交回 JS，由 {@code native.js} 的限流通道（{@code cxHttp}）发出去 —— 这样
 * 请求节奏、风控退避、cookie 罐子和「学习」页共用同一套，不会出现两套频率。
 *
 * <p>算法和字段全部照抄 ChaoxingSignFaker 的
 * {@code api/ChaoxingDeviceInfoHelper.kt}（AGPL-3.0），字段顺序也一致：
 * 服务端解出来是个 JSON，顺序有没有关系没人验证过，那就别赌。
 */
public final class CxSign {

    /** 学习通客户端的包名。装没装只影响「设备信息里报的版本号」。 */
    private static final String CX_PKG = "com.chaoxing.mobile";

    /** 学习通客户端里写死的公钥（X.509，Base64）。 */
    private static final String DEVICE_INFO_PUBLIC_KEY =
            "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC79d8Ot0hCbxxSISC6x8SCwTBspFSz"
            + "lLKHJUYqoFNu1TSRaw4hEYkOnvEaL1VyoxV6HXcDrzwYvaFZaZaPQPFnfCHZy5dQw"
            + "xcmifgSHqS+oKXw40Ys4cVIqnU5d90S7EWSRdBglX489jlqVaNcQSkDx2TYmC+DbA"
            + "q9FV/BU09ISQIDAQAB";

    /** 1024 位 RSA 一次最多塞 117 字节明文（128 − 11 的 PKCS#1 填充）。 */
    private static final int RSA_PLAIN_BLOCK = 117;

    /**
     * 学习通装没装都不该影响我们能不能签到，所以「没装」时用的这几个默认值
     * 不是随手编的：它们就是学习通 6.7.5（versionCode 10941）的真实取值，
     * 也就是参考实现里写的那一份。
     */
    private static final String DEFAULT_APP_VER = "6.7.5";
    private static final String DEFAULT_VERSION_CODE = "10941";
    private static final String DEFAULT_SIGNATURES =
            "1e27068798b6697821abbeb44a17da5483c4fb7fad7b9ce7890465ed04d0cbe0";

    private CxSign() {
    }

    /* ------------------------------------------------------------------ 设备信息 */

    /**
     * 加密好的设备信息（Base64）。JS 拿到以后原样放进
     * {@code POST sso.chaoxing.com/apis/login/userLogin4Uname.do} 的 {@code data=}。
     *
     * @return 出错了返回空串（JS 那边会把它说成「这台机器生成不了设备信息」，
     *         而不是拿半个密文去撞服务端）
     */
    public static String encryptDeviceInfo(Context context) {
        try {
            return encryptByRsa(deviceInfoJson(context).getBytes("UTF-8"));
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * 把设备指纹拼成 JSON 文本。
     *
     * <p>手写字符串而不是用 {@code org.json.JSONObject}：那个底层是 HashMap，
     * 键的顺序不稳定。顺序对服务端有没有影响没人验证过，所以按参考实现的
     * 字段顺序一个字一个字地拼 —— 这样同一台机器每次发出去的东西才完全一样。
     */
    private static String deviceInfoJson(Context context) {
        String androidId = "";
        try {
            androidId = Settings.Secure.getString(
                    context.getContentResolver(), Settings.Secure.ANDROID_ID);
        } catch (Throwable ignored) {
            androidId = "";
        }
        if (androidId == null) androidId = "";

        final String uniqueId = sha256(CX_PKG + ":" + androidId + ":" + Build.FINGERPRINT);

        PackageInfo cx = cxPackageInfo(context);
        String appVer = cx == null ? DEFAULT_APP_VER : nz(cx.versionName, DEFAULT_APP_VER);
        String versionCode = cx == null ? DEFAULT_VERSION_CODE : String.valueOf(
                Build.VERSION.SDK_INT >= 28 ? cx.getLongVersionCode() : legacyVersionCode(cx));
        String signatures = cx == null ? DEFAULT_SIGNATURES : signatureDigest(cx);
        if (signatures.isEmpty()) signatures = DEFAULT_SIGNATURES;

        DisplayMetrics m = context.getResources().getDisplayMetrics();

        StringBuilder sb = new StringBuilder(512);
        sb.append('{');
        str(sb, "deviceUniqueId", uniqueId).append(',');
        str(sb, "cdid", uniqueId).append(',');
        str(sb, "device_id", uniqueId).append(',');
        str(sb, "android_id", androidId).append(',');
        str(sb, "mediaDrmId", mediaDrmId()).append(',');
        // 学习通要 oaid 这一格，但 OAID 只能问厂商 SDK 要（参考实现用友盟）。
        // 东油通一个第三方 SDK 都没有，就按参考实现在「拿不到」时的做法给空串。
        str(sb, "oaid", "").append(',');
        str(sb, "platform", "android").append(',');
        str(sb, "os_name", "android").append(',');
        str(sb, "os_ver", nz(Build.VERSION.RELEASE, "")).append(',');
        str(sb, "os_lang", osLang()).append(',');
        str(sb, "brand", nz(Build.BRAND, "")).append(',');
        str(sb, "board", nz(Build.BOARD, "")).append(',');
        str(sb, "hardware", nz(Build.HARDWARE, "")).append(',');
        str(sb, "model", nz(Build.MODEL, "")).append(',');
        str(sb, "cpu_ar", cpuArch()).append(',');
        // 🔴 app_name 在这里报的是**我们自己**的包名（参考实现也是这么写的）。
        //    它只用来让服务端把这次登录归到某个客户端，不影响「谁在签」。
        str(sb, "app_name", context.getPackageName()).append(',');
        str(sb, "app_ver", appVer).append(',');
        str(sb, "versionCode", versionCode).append(',');
        str(sb, "signatures", signatures).append(',');
        str(sb, "resolution", m.widthPixels + "*" + m.heightPixels).append(',');
        str(sb, "dpi", String.valueOf(m.density)).append(',');
        // 服务端靠它把这个账号和这台机器对上，单位是**毫秒**（参考实现也是毫秒）。
        sb.append("\"time_stamp\":").append(System.currentTimeMillis());
        sb.append('}');
        return sb.toString();
    }

    /** 一次装一个键值对，值一律按 JSON 字符串转义（这些字段全是文本）。 */
    private static StringBuilder str(StringBuilder sb, String key, String value) {
        sb.append('"').append(key).append("\":\"");
        String v = value == null ? "" : value;
        for (int i = 0; i < v.length(); i++) {
            char c = v.charAt(i);
            switch (c) {
                case '"':  sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n");  break;
                case '\r': sb.append("\\r");  break;
                case '\t': sb.append("\\t");  break;
                default:
                    if (c < 0x20) sb.append(String.format(Locale.US, "\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append('"');
    }

    /** 学习通自己写的 OAEP-free PKCS#1 v1.5，按 117 字节段切。 */
    private static String encryptByRsa(byte[] plain) throws Exception {
        PublicKey pub = KeyFactory.getInstance("RSA").generatePublic(
                new X509EncodedKeySpec(Base64.decode(DEVICE_INFO_PUBLIC_KEY, Base64.DEFAULT)));
        Cipher cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding");
        cipher.init(Cipher.ENCRYPT_MODE, pub);
        ByteArrayOutputStream out = new ByteArrayOutputStream(plain.length * 2);
        for (int offset = 0; offset < plain.length; offset += RSA_PLAIN_BLOCK) {
            int size = Math.min(RSA_PLAIN_BLOCK, plain.length - offset);
            out.write(cipher.doFinal(plain, offset, size));
        }
        return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP);
    }

    private static PackageInfo cxPackageInfo(Context context) {
        try {
            PackageManager pm = context.getPackageManager();
            if (Build.VERSION.SDK_INT >= 33) {
                return pm.getPackageInfo(CX_PKG, PackageManager.PackageInfoFlags.of(0));
            }
            return pm.getPackageInfo(CX_PKG, 0);
        } catch (Throwable t) {
            return null;                       // 没装学习通：走默认值
        }
    }

    @SuppressWarnings("deprecation")
    private static int legacyVersionCode(PackageInfo info) {
        return info.versionCode;
    }

    /** 学习通 APK 的签名证书摘要，逗号分隔。取不到返回空串。 */
    @SuppressWarnings("deprecation")
    private static String signatureDigest(PackageInfo info) {
        Signature[] sigs = null;
        try {
            if (Build.VERSION.SDK_INT >= 28) {
                SigningInfo si = info.signingInfo;
                if (si != null) {
                    sigs = si.hasMultipleSigners()
                            ? si.getApkContentsSigners()
                            : si.getSigningCertificateHistory();
                }
            }
            if (sigs == null) sigs = info.signatures;
        } catch (Throwable t) {
            return "";
        }
        if (sigs == null || sigs.length == 0) return "";
        StringBuilder sb = new StringBuilder();
        for (Signature s : sigs) {
            if (sb.length() > 0) sb.append(',');
            sb.append(sha256(s.toByteArray()));
        }
        return sb.toString();
    }

    /** Widevine 的 DRM 设备 id。拿不到（模拟器 / 老机器）就是空串，不阻断。 */
    private static String mediaDrmId() {
        if (Build.VERSION.SDK_INT < 18) return "";
        MediaDrm drm = null;
        try {
            UUID widevine = new UUID(-0x121074568629b532L, -0x5c37d8232ae2de13L);
            drm = new MediaDrm(widevine);
            byte[] id = drm.getPropertyByteArray(MediaDrm.PROPERTY_DEVICE_UNIQUE_ID);
            return id == null ? "" : Base64.encodeToString(id, Base64.NO_WRAP);
        } catch (Throwable t) {
            return "";
        } finally {
            if (drm != null) {
                try { drm.release(); } catch (Throwable ignored) { }
                try { drm.close(); } catch (Throwable ignored) { }
            }
        }
    }

    @SuppressWarnings("deprecation")
    private static String cpuArch() {
        try {
            if (Build.VERSION.SDK_INT >= 21) {
                String[] abis = Build.SUPPORTED_ABIS;
                if (abis != null && abis.length > 0) {
                    StringBuilder sb = new StringBuilder();
                    for (String a : abis) {
                        if (sb.length() > 0) sb.append(',');
                        sb.append(a);
                    }
                    return sb.toString();
                }
            }
            return nz(Build.CPU_ABI, "");
        } catch (Throwable t) {
            return "";
        }
    }

    private static String osLang() {
        try {
            if (Build.VERSION.SDK_INT >= 21) return Locale.getDefault().toLanguageTag();
            return Locale.getDefault().toString().replace('_', '-');
        } catch (Throwable t) {
            return "zh-CN";
        }
    }

    /* ------------------------------------------------------------------ 设备码 */

    /**
     * 签到要带的 {@code deviceCode}。
     *
     * <p>第一次调用时随机生成并存进本机，之后一直用同一个 —— 这是「同一台手机」
     * 的凭据，换了就等于换了台机器（学习通允许换，但换完那一场可能就被判
     * 「同一设备不允许重复签到」，见 {@link #resetDeviceCode}）。
     *
     * <p>参考实现这一步是「拿 OAID 做 AES」，东油通拿不到 OAID，所以走它的另一条
     * 分支：SHA-256(两段随机 UUID) 拼两遍再 Base64 —— 同样是 44 字节的稳定串。
     */
    public static String deviceCode(Context context) {
        String saved = CredStore.loadCxSignDevice();
        if (saved != null && saved.length() > 0) return saved;
        return resetDeviceCode(context);
    }

    /** 换一个设备码（只有在撞上「同一设备不允许重复签到」时才该调）。 */
    public static String resetDeviceCode(Context context) {
        String generated = randomDeviceCode();
        CredStore.saveCxSignDevice(generated);
        return generated;
    }

    private static String randomDeviceCode() {
        try {
            SecureRandom r = new SecureRandom();
            byte[] a = new byte[16];
            byte[] b = new byte[16];
            r.nextBytes(a);
            r.nextBytes(b);
            byte[] seed = (hex(a) + hex(b)).getBytes("UTF-8");
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(seed);
            byte[] doubled = new byte[digest.length * 2];
            System.arraycopy(digest, 0, doubled, 0, digest.length);
            System.arraycopy(digest, 0, doubled, digest.length, digest.length);
            return Base64.encodeToString(doubled, Base64.NO_WRAP);
        } catch (Throwable t) {
            // 理论上到不了这里；到了也别返回空串 —— 空设备码等于告诉服务端
            // 「我用的是脚本」，宁可给一个只是不够随机的串。
            return Base64.encodeToString(
                    ("dy" + System.currentTimeMillis()).getBytes(), Base64.NO_WRAP);
        }
    }

    /** 换一个**新的**设备码（账号管理里给某个账号单独换码用，不写本机默认值）。 */
    public static String newDeviceCode() {
        return randomDeviceCode();
    }

    /* ------------------------------------------------------------ 人脸（2026-12-07）
     *
     * 学习通的人脸签到分两步：
     *
     *   ① 把「我要用这张照片」这件事说清楚 —— 一段叫 faceResult 的 JSON，
     *      里面除了照片 id，还有一枚 signToken。那枚 token 是拿设备指纹里
     *      **解出来的一半密钥**（clientId → {cid, sc}）算的：字段按 key 的
     *      字典序拼成 "keyvalue" 再接 sc，取 md5。
     *   ② 拿 faceResult 去换一次性 enc，再把 enc 塞进签到参数。
     *
     * 🔴 两件事都在 Java 侧做，因为 ① 要 RSA 公钥解 clientId（BigInteger.modPow），
     *    WebView 里没有现成的、又不想为它引一个纯粹的 JS 大数库；
     *    ② 的 md5 顺手一起做了。请求一个都不在这里发 —— 那是 JS 的活。
     */

    /**
     * 拼 faceResult。{@code clientId} 是登录时 SSO 给的那串（{@code accountInfo.imAccount.clientId}）。
     *
     * <p>解不开 clientId 不算失败：参考实现也是 {@code runCatching} 吞掉，
     * 只是少 signToken / cxcid 两个字段 —— 有些版本的签到认，有些不认，
     * 认不认由服务端决定，这里不替它猜。
     */
    public static String faceResult(String objectId, String clientId) {
        if (objectId == null || objectId.length() == 0) return "";
        String cxtime = String.valueOf(System.currentTimeMillis());
        StringBuilder sb = new StringBuilder(160);
        sb.append('{');
        kv(sb, "currentFaceId", objectId).append(',');
        sb.append("\"LiveDetectionStatus\":1,");
        sb.append("\"collectStatus\":1,");
        kv(sb, "cxtime", cxtime);

        String cid = "";
        String sc = "";
        String plain = decryptClientId(clientId);
        if (plain != null && plain.length() > 0) {
            try {
                org.json.JSONObject o = new org.json.JSONObject(plain);
                cid = nz(o.optString("cid", ""), "");
                sc = nz(o.optString("sc", ""), "");
            } catch (Throwable ignored) {
                cid = "";
                sc = "";
            }
        }
        if (cid.length() > 0 && sc.length() > 0) {
            /* 字典序：collectStatus < currentFaceId < cxcid < cxtime < LiveDetectionStatus
               （大写字母排在前面 —— 参考实现用 TreeMap，字符串比较就是这个顺序） */
            java.util.TreeMap<String, String> fields = new java.util.TreeMap<String, String>();
            fields.put("currentFaceId", objectId);
            fields.put("LiveDetectionStatus", "1");
            fields.put("collectStatus", "1");
            fields.put("cxtime", cxtime);
            fields.put("cxcid", cid);
            StringBuilder raw = new StringBuilder(128);
            for (java.util.Map.Entry<String, String> e : fields.entrySet()) {
                raw.append(e.getKey()).append(e.getValue());
            }
            raw.append(sc);
            sb.append(',');
            kv(sb, "cxcid", cid).append(',');
            kv(sb, "signToken", md5(raw.toString()));
        }
        sb.append('}');
        return sb.toString();
    }

    /**
     * 解 clientId（RSA 公钥反向当解密用：{@code c = m^e mod n}，PKCS#1 v1.5 的填充
     * 就是 {@code 00 01 FF..FF 00 payload}，所以拼回来能直接读出明文）。
     *
     * <p>返回明文 JSON 串；解不开返回空串（不抛 —— 这只是「有没有 signToken」的差别）。
     */
    public static String decryptClientId(String clientId) {
        if (clientId == null || clientId.length() == 0) return "";
        try {
            byte[] encrypted = Base64.decode(clientId, Base64.DEFAULT);
            java.security.PublicKey pub = java.security.KeyFactory.getInstance("RSA")
                    .generatePublic(new java.security.spec.X509EncodedKeySpec(
                            Base64.decode(DEVICE_INFO_PUBLIC_KEY, Base64.DEFAULT)));
            java.security.interfaces.RSAPublicKey rsa =
                    (java.security.interfaces.RSAPublicKey) pub;
            int blockSize = (rsa.getModulus().bitLength() + 7) / 8;
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            for (int off = 0; off < encrypted.length; off += blockSize) {
                int end = Math.min(off + blockSize, encrypted.length);
                byte[] chunk = new byte[blockSize];
                System.arraycopy(encrypted, off, chunk, 0, end - off);
                byte[] block = new java.math.BigInteger(1, chunk)
                        .modPow(rsa.getPublicExponent(), rsa.getModulus())
                        .toByteArray();
                block = fixedBlock(block, blockSize);
                if (block.length <= 2 || block[0] != 0 || block[1] != 1) return "";
                int sep = 2;
                while (sep < block.length && block[sep] != 0) sep++;
                if (sep <= 2 || sep + 1 >= block.length) return "";
                out.write(block, sep + 1, block.length - sep - 1);
            }
            return new String(out.toByteArray(), "UTF-8");
        } catch (Throwable t) {
            return "";
        }
    }

    /** BigInteger 会去掉前导 0（正数最高位是 1 时还会多给一个 0），按块长补齐/截断。 */
    private static byte[] fixedBlock(byte[] src, int size) {
        if (src.length == size) return src;
        byte[] out = new byte[size];
        if (src.length > size) {
            System.arraycopy(src, src.length - size, out, 0, size);
        } else {
            System.arraycopy(src, 0, out, size - src.length, src.length);
        }
        return out;
    }

    private static String md5(String value) {
        try {
            byte[] d = MessageDigest.getInstance("MD5").digest(value.getBytes("UTF-8"));
            return hex(d);
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * md5 十六进制（滑块验证码的 captchaKey / token / iv 全要 md5）。
     *
     * <p>为什么不在 JS 里算：WebView 的 {@code crypto.subtle} 在 http/file 上下文里
     * 常常直接是 undefined，而这里只差三个 md5，为此引一个 JS 大数/摘要库不划算。
     */
    public static String md5Hex(String value) {
        return md5(value == null ? "" : value);
    }

    /* ------------------------------------------------------------------ 小工具 */

    private static StringBuilder kv(StringBuilder sb, String key, String value) {
        return str(sb, key, value);
    }

    private static String sha256(String value) {
        try {
            return sha256(value.getBytes("UTF-8"));
        } catch (Throwable t) {
            return "";
        }
    }

    private static String sha256(byte[] value) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(value);
            return hex(d);
        } catch (Throwable t) {
            return "";
        }
    }

    private static String hex(byte[] bytes) {
        char[] map = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xff;
            out[i * 2] = map[v >>> 4];
            out[i * 2 + 1] = map[v & 0x0f];
        }
        return new String(out);
    }

    private static String nz(String v, String fallback) {
        return (v == null || v.length() == 0) ? fallback : v;
    }
}
