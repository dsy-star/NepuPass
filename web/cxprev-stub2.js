/* 预览壳共用的假原生层（只给 web/cxpreview.html 与 web/cxacct.html 用，
   不进 APK：这两个文件和它都不在 index.html 的引用链上）。 */
(function () {
  window.Android = {
    cxSignDeviceInfo: function () { return 'FAKE-CIPHER'; },
    cxSignDeviceCode: function () { return 'Dk3f9Qm2Lp7ZrT1xWc8VbN4hJy6GsA0e'; },
    cxSignNewDeviceCode: function () { return 'Nw9aB2cD4eF6gH8jK0lM2nP4qR6sT8uV'; },
    cxSignResetDeviceCode: function () { return 'Nw9aB2cD4eF6gH8jK0lM2nP4qR6sT8uV'; },
    cxSignFaceResult: function () { return '{"currentFaceId":"oid1"}'; },
    cxSignMd5: function () { return '0123456789abcdef0123456789abcdef'; },
    cxSignUpload: function () { return '{"status":200,"body":"{\\"objectId\\":\\"oid_up_1\\"}"}'; },
    cxSignAccountsLoad: function () { return window.__ACCTS__ || ''; },
    cxSignAccountsSave: function (j) { window.__ACCTS__ = j; return ''; },
    cxSignAccountsClear: function () { window.__ACCTS__ = ''; return ''; },
    cxDumpCookies: function () { return '[{"name":"UID","value":"1","domain":".chaoxing.com"}]'; },
    cxLoadCookies: function () { return 1; },
    cxClearCookies: function () { return 1; },
    cxHasLogin: function () { return true; },
    cxAes: function () { return 'ENC'; },
    openApp: function () { return 'ok'; }
  };

  var now = Math.floor(Date.now() / 1000);
  window.__ACCTS__ = JSON.stringify([
    { id: '_main', phone: '', pwd: '', puid: '71234567', name: '张同学', fid: '3014', uname: '13800000000',
      clientId: '', deviceCode: '', faceObjectId: '', cookies: '', at: now },
    { id: 'a1', phone: '13900001111', pwd: '', puid: '72345678', name: '李同学', fid: '3014',
      uname: '13900001111', clientId: '', deviceCode: 'Nw9aB2cD4eF6gH8jK0lM2nP4qR6sT8uV',
      faceObjectId: 'oid_face_1', cookies: '[]', at: now }
  ]);
  try { localStorage.setItem('cx.sign.acct', '_main'); } catch (e) { /* 忽略 */ }

  /* 画一张「拼图」当滑块背景图（服务端给的是 base64 PNG，这里现画一张） */
  window.__SHADE__ = function () {
    var c = document.createElement('canvas');
    c.width = 600; c.height = 180;
    var x = c.getContext('2d');
    var g = x.createLinearGradient(0, 0, 600, 180);
    g.addColorStop(0, '#cfe3f5'); g.addColorStop(1, '#9dbfd9');
    x.fillStyle = g; x.fillRect(0, 0, 600, 180);
    for (var i = 0; i < 40; i++) {
      x.fillStyle = 'rgba(255,255,255,' + (0.1 + Math.random() * 0.25) + ')';
      x.fillRect(Math.random() * 600, Math.random() * 180, 30, 30);
    }
    x.fillStyle = '#0b2540';
    x.fillRect(300, 80, 40, 40);
    return String(c.toDataURL('image/png')).split(',')[1];
  };

  var NOW = Math.floor(Date.now() / 1000);
  function act(id, oid, name, startAgo) {
    return { type: 2, status: '1', id: id, nameOne: name, otherId: oid,
             startTime: NOW - startAgo, endTime: NOW + 1500,
             courseId: 101, classId: 202,
             ext: JSON.stringify({ op: 'sign' }) };
  }

  window.NativeApi = {
    _sign: {
      courses: function () {
        return Promise.resolve([
          { courseId: 101, classId: 202, schoolId: 3014, title: '高等数学' },
          { courseId: 102, classId: 203, schoolId: 3014, title: '大学物理' }
        ]);
      },
      http: function (method, url, body) {
        function log(body) {
          (window.__TRACE2__ = window.__TRACE2__ || []).push(
            url.replace(/^https:\/\//, '').slice(0, 60) + ' → ' + String(body).slice(0, 80));
          return body;
        }
        if (url.indexOf('captcha/get/verification/image') >= 0) {
          return Promise.resolve({ status: 200, body: log('cx_captcha_function(' + JSON.stringify({
            imageVerificationVo: { shadeImage: window.__SHADE__(), cutoutImage: '' }
          }) + ')') });
        }
        if (url.indexOf('captcha/get/conf') >= 0) {
          return Promise.resolve({ status: 200, body: log('cx_captcha_function({"t":1700000000000})') });
        }
        if (url.indexOf('activelist') >= 0) {
          var list = url.indexOf('courseId=101&') >= 0
            ? [act('s1', '5', '第一节课签到', 60)]
            : [act('s2', '4', '实验课签到', 30), act('s3', '2', '晚自习签到', 20)];
          return Promise.resolve({ status: 200, body: log(JSON.stringify({ result: 1, data: { activeList: list } })) });
        }
        if (url.indexOf('getPPTActiveInfo') >= 0) {
          return Promise.resolve({ status: 200, body: log(JSON.stringify({ data: {
            ifNeedVCode: 1, openCheckFaceFlag: 0, ifopenAddress: 1,
            locationLatitude: 46.589, locationLongitude: 125.103, locationRange: 100 } })) });
        }
        if (url.indexOf('analysis') >= 0) {
          return Promise.resolve({ status: 200, body: log("code='+'abc123'") });
        }
        if (url.indexOf('preSign') >= 0) {
          return Promise.resolve({ status: 200, body: log('<html>ready</html>') });
        }
        if (url.indexOf('collectionfilephotoEnc') >= 0) {
          return Promise.resolve({ status: 200, body: log(JSON.stringify({ data: { oldObjectId: 'oid_profile' } })) });
        }
        if (url.indexOf('captcha/check/verification/result') >= 0) {
          return Promise.resolve({ status: 200, body: log(JSON.stringify({
            error: 0, result: true, extraData: '{"validate":"VAL123"}' })) });
        }
        if (url.indexOf('stuSignajax') >= 0) {
          var ok = String(body || '').indexOf('validate=VAL123') >= 0;
          return Promise.resolve({ status: 200, body: log(ok ? 'success' : 'validate') });
        }
        return Promise.resolve({ status: 200, body: log('{}') });
      },
      relink: function () { return Promise.resolve(false); },
      sleep: function () { return Promise.resolve(); },
      err: function (m, k) { var e = new Error(m); e.kind = k; return e; },
      form: function () { return ''; },
      hasLogin: function () { return true; }
    }
  };
})();
