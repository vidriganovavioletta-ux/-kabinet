/* ==========================================================================
   СИНХРОНИЗАЦИЯ МЕЖДУ УСТРОЙСТВАМИ
   Работает через REST API Firebase — без SDK, без сборки, без зависимостей.
   Если sync-config.js пустой, весь файл тихо выключается: кабинет продолжает
   работать локально, как раньше.
   ========================================================================== */
(function () {
  'use strict';

  /* Ключи можно задать двумя способами:
     1) window.FIREBASE_CONFIG = {...}   — как в sync-config.js по умолчанию
     2) const firebaseConfig = {...}     — блок, скопированный из консоли Firebase
        как есть, без правок                                                  */
  var cfg = window.FIREBASE_CONFIG ||
            (typeof firebaseConfig !== 'undefined' ? firebaseConfig : null);
  var ON = !!(cfg && cfg.apiKey && cfg.projectId);
  var KEY = ON ? cfg.apiKey : '';
  var PID = ON ? cfg.projectId : '';
  var DOC = 'https://firestore.googleapis.com/v1/projects/' + PID +
            '/databases/(default)/documents/cabinets/';
  var AUTH = 'https://identitytoolkit.googleapis.com/v1/accounts:';
  var TOKEN = 'https://securetoken.googleapis.com/v1/token';
  var STORE = 'vi_sync_session';   // здесь только refresh-токен, не пароль
  var MARK = 'vi_sync_marker';     // до какого момента это устройство в курсе
  var BACK = 'vi_sync_backup';     // копия прежних записей перед первой заливкой

  var ses = null;                  // { idToken, refreshToken, uid, email, exp }
  var status = ON ? 'idle' : 'off';
  var err = '';
  var lastSync = 0;
  var applying = false;
  var pushTimer = null;
  var pollTimer = null;
  var subs = [];

  /* ---------- служебное ---------- */
  function now() { return Date.now(); }
  function emit() { subs.forEach(function (f) { try { f(info()); } catch (e) {} }); }
  function setStatus(s, e) { status = s; err = e || ''; emit(); }

  function info() {
    return {
      configured: ON,
      signedIn: !!(ses && ses.idToken),
      email: ses ? ses.email : '',
      status: status,
      error: err,
      lastSync: lastSync,
      hasBackup: hasBackup()
    };
  }

  function deviceName() {
    var p = (navigator.userAgentData && navigator.userAgentData.platform) ||
            navigator.platform || '';
    if (/iphone|ipad|android/i.test(navigator.userAgent)) return 'телефон';
    if (/mac/i.test(p)) return 'Mac';
    if (/win/i.test(p)) return 'Windows';
    if (/linux/i.test(p)) return 'Linux';
    return 'браузер';
  }

  /* ---------- запросы ---------- */
  function api(url, opt) {
    return fetch(url, opt).then(function (r) {
      return r.text().then(function (t) {
        var body = null;
        try { body = t ? JSON.parse(t) : null; } catch (e) { body = { raw: t }; }
        return { ok: r.ok, code: r.status, body: body };
      });
    });
  }

  function authError(body) {
    var m = (body && body.error && body.error.message) || '';
    if (/EMAIL_EXISTS/.test(m)) return 'такой адрес уже занят — нажми «войти»';
    if (/EMAIL_NOT_FOUND/.test(m)) return 'адрес не найден — сначала «создать аккаунт»';
    if (/INVALID_PASSWORD|INVALID_LOGIN_CREDENTIALS/.test(m)) return 'неверный пароль';
    if (/WEAK_PASSWORD/.test(m)) return 'пароль слишком короткий — минимум 6 знаков';
    if (/INVALID_EMAIL/.test(m)) return 'проверь адрес почты';
    if (/TOO_MANY_ATTEMPTS/.test(m)) return 'слишком много попыток, подожди минуту';
    if (/OPERATION_NOT_ALLOWED/.test(m)) return 'в Firebase не включён вход по почте и паролю';
    if (/API_KEY_INVALID|API key not valid/.test(m)) return 'ключ в sync-config.js не подошёл';
    if (/PERMISSION_DENIED|Missing or insufficient permissions/.test(m))
      return 'правила доступа не пропускают — проверь firestore.rules';
    return m || 'нет связи с сервером';
  }

  function saveSession(data) {
    ses = {
      idToken: data.idToken || data.id_token,
      refreshToken: data.refreshToken || data.refresh_token,
      uid: data.localId || data.userId || data.user_id || (ses && ses.uid),
      email: data.email || (ses && ses.email) || '',
      exp: now() + (Number(data.expiresIn || data.expires_in || 3600) - 60) * 1000
    };
    try {
      localStorage.setItem(STORE, JSON.stringify({
        refreshToken: ses.refreshToken, uid: ses.uid, email: ses.email
      }));
    } catch (e) {}
  }

  function restoreSession() {
    var raw;
    try { raw = localStorage.getItem(STORE); } catch (e) { return null; }
    if (!raw) return null;
    try {
      var d = JSON.parse(raw);
      if (!d || !d.refreshToken) return null;
      ses = { idToken: '', refreshToken: d.refreshToken, uid: d.uid, email: d.email, exp: 0 };
      return ses;
    } catch (e) { return null; }
  }

  function refreshToken() {
    if (!ses || !ses.refreshToken) return Promise.reject(new Error('нет входа'));
    return api(TOKEN + '?key=' + KEY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(ses.refreshToken)
    }).then(function (r) {
      if (!r.ok) { throw new Error(authError(r.body)); }
      saveSession(r.body);
      return ses;
    });
  }

  function freshToken() {
    if (ses && ses.idToken && now() < ses.exp) return Promise.resolve(ses);
    return refreshToken();
  }

  /* ---------- Firestore ---------- */
  function parseDoc(body) {
    if (!body || !body.fields) return null;
    var f = body.fields;
    return {
      raw: f.state && f.state.stringValue != null ? f.state.stringValue : '',
      ts: Number(f.ts && f.ts.integerValue || 0),
      device: (f.device && f.device.stringValue) || ''
    };
  }

  function pull() {
    return freshToken().then(function (s) {
      return api(DOC + s.uid, { headers: { Authorization: 'Bearer ' + s.idToken } });
    }).then(function (r) {
      if (r.code === 404) return null;
      if (r.code === 401) {
        return refreshToken().then(function (s) {
          return api(DOC + s.uid, { headers: { Authorization: 'Bearer ' + s.idToken } });
        }).then(function (r2) {
          if (r2.code === 404) return null;
          if (!r2.ok) throw new Error(authError(r2.body));
          return parseDoc(r2.body);
        });
      }
      if (!r.ok) throw new Error(authError(r.body));
      return parseDoc(r.body);
    });
  }

  function push(force) {
    if (!ses) return Promise.reject(new Error('нет входа'));
    if (applying && !force) return Promise.resolve(false);
    var raw = window.syncGetRaw();
    var ts = window.syncLocalTs() || now();
    return freshToken().then(function (s) {
      return api(DOC + s.uid + '?updateMask.fieldPaths=state&updateMask.fieldPaths=ts&updateMask.fieldPaths=device',
        {
          method: 'PATCH',
          headers: { Authorization: 'Bearer ' + s.idToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              state: { stringValue: raw },
              ts: { integerValue: String(ts) },
              device: { stringValue: deviceName() }
            }
          })
        });
    }).then(function (r) {
      if (r.code === 409) {   // документа ещё нет — создаём
        return freshToken().then(function (s) {
          return api(DOC + s.uid, {
            method: 'PATCH',
            headers: { Authorization: 'Bearer ' + s.idToken, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields: { state: { stringValue: raw }, ts: { integerValue: String(ts) } } })
          });
        });
      }
      if (!r.ok) throw new Error(authError(r.body));
      return true;
    }).then(function (ok) {
      lastSync = now();
      setMarker(ts);
      setStatus('on');
      return ok;
    });
  }

  function applyRemote(remote) {
    if (!remote || !remote.raw) return false;
    applying = true;
    try {
      window.syncApplyRaw(remote.raw);
      lastSync = now();
      setStatus('on');
      return true;
    } finally {
      setTimeout(function () { applying = false; }, 400);
    }
  }

  /* ---------- согласование ---------- */
  function markerFor(uid) {
    try {
      var d = JSON.parse(localStorage.getItem(MARK) || '{}');
      return Number(d[uid] || 0);
    } catch (e) { return 0; }
  }

  function setMarker(ts) {
    if (!ses) return;
    try {
      var d = JSON.parse(localStorage.getItem(MARK) || '{}');
      d[ses.uid] = Number(ts || now());
      localStorage.setItem(MARK, JSON.stringify(d));
    } catch (e) {}
  }

  function backupLocal() {
    try {
      localStorage.setItem(BACK, JSON.stringify({ raw: window.syncGetRaw(), at: now() }));
    } catch (e) {}
  }

  function hasBackup() {
    try { return !!localStorage.getItem(BACK); } catch (e) { return false; }
  }

  function restoreBackup() {
    var raw;
    try { raw = localStorage.getItem(BACK); } catch (e) { return Promise.reject(new Error('нет резерва')); }
    if (!raw) return Promise.reject(new Error('нет резерва'));
    var d = JSON.parse(raw);
    var rawState = d.raw;
    return manual(function () {
      applying = true;
      try {
        window.syncApplyRaw(rawState);
      } finally {
        setTimeout(function () { applying = false; }, 400);
      }
      try { localStorage.removeItem(BACK); } catch (e) {}
      /* возврат — осознанное действие: помечаем как самую свежую правку */
      if (window.syncBumpTs) window.syncBumpTs();
      return push(true).then(function () { setMarker(window.syncLocalTs()); return true; });
    });
  }

  /* сколько записей на этом устройстве. null — посчитать не смогли,
     тогда ведём себя как раньше и ничего не блокируем */
  function localRecords() {
    try {
      if (typeof window.syncCount === 'function') {
        var raw = window.syncGetRaw ? window.syncGetRaw() : '';
        return window.syncCount(JSON.parse(raw || '{}'));
      }
    } catch (e) {}
    return null;
  }

  function reconcile(silent) {
    if (!ses) return Promise.resolve();
    return pull().then(function (remote) {
      var localTs = window.syncLocalTs() || 0;
      var mark = markerFor(ses.uid);
      var localN = localRecords();

      /* первый вход: серверного документа нет — заливаем своё */
      if (!remote || !remote.raw) {
        /* но пустое устройство не должно создавать пустой документ:
           иначе оно навсегда «закрепит» пустоту на сервере */
        if (localN === 0) { setStatus('on'); return false; }
        return push(true).then(function (ok) { setMarker(window.syncLocalTs()); return ok; });
      }

      /* первый вход, а на сервере уже есть записи: сервер главный,
         но здешние записи не теряем — кладём в резерв */
      if (!mark) {
        backupLocal();
        applyRemote(remote);
        setMarker(remote.ts);
        if (!silent) setStatus('on');
        return true;
      }

      if (remote.ts > localTs && remote.ts !== mark) {
        applyRemote(remote);
        setMarker(remote.ts);
        if (!silent) setStatus('on');
        return true;
      }

      if (localTs > remote.ts) {
        /* здесь записи новее — но отправлять себя «как есть» нельзя:
           в облаке может лежать то, чего тут нет, и оно бы стёрлось.
           поэтому сначала вливаем облако в себя (это только добавляет),
           и лишь потом отправляем объединённое наверх */
        if (remote.raw) applyRemote(remote);
        if (!silent) setStatus('on');
        return push(true).then(function (ok) { setMarker(window.syncLocalTs()); return ok; });
      }

      setMarker(remote.ts);
      lastSync = now();
      setStatus('on');
      return false;
    }).catch(function (e) {
      setStatus('error', String(e.message || e));
      throw e;
    });
  }

  function poll() {
    if (!ses || applying) return;
    pull().then(function (remote) {
      var localTs = window.syncLocalTs() || 0;
      if (remote && remote.raw && remote.ts > localTs) {
        applyRemote(remote);
      }
    }).catch(function () {});
  }

  function startLoop() {
    stopLoop();
    pollTimer = setInterval(poll, 20000);
    document.addEventListener('visibilitychange', onVisible);
  }

  function onVisible() {
    if (document.visibilityState === 'visible') poll();
  }

  function stopLoop() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    document.removeEventListener('visibilitychange', onVisible);
  }

  /* ---------- вход и выход ---------- */
  function credential(body) {
    return api(AUTH + body.endpoint + '?key=' + KEY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: body.email, password: body.password, returnSecureToken: true })
    }).then(function (r) {
      if (!r.ok) throw new Error(authError(r.body));
      saveSession(r.body);
      ses.email = body.email;
      setStatus('connecting');
      return reconcile(false).then(function () {
        startLoop();
        setStatus('on');
        return info();
      });
    }).catch(function (e) {
      setStatus('error', String(e.message || e));
      throw e;
    });
  }

  function signIn(email, password) {
    return credential({ endpoint: 'signInWithPassword', email: email, password: password });
  }

  function signUp(email, password) {
    return credential({ endpoint: 'signUp', email: email, password: password });
  }

  function signOutUser() {
    try { localStorage.removeItem(STORE); } catch (e) {}
    ses = null;
    stopLoop();
    setStatus('idle');
    return Promise.resolve(info());
  }

  /* ---------- то, что зовёт приложение ---------- */
  function noteChange() {
    if (!ses || applying) return;
    if (window.__syncQuiet) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      /* не пишем вслепую: сначала сверяемся, чтобы не затереть чужую правку */
      reconcile(true).catch(function (e) { setStatus('error', String(e.message || e)); });
    }, 1600);
  }

  function manual(fn) {
    if (!ses) return Promise.reject(new Error('сначала войди'));
    setStatus('connecting');
    return fn().then(function (v) {
      setStatus('on');
      return v;
    }).catch(function (e) {
      setStatus('error', String(e.message || e));
      throw e;
    });
  }

  /* прочитать облако и вернуть, что там лежит — НИЧЕГО не применяя.
     нужно, чтобы показать «в облаке: N записей» до нажатия кнопок */
  function peek() { return pull().catch(function () { return null; }); }

  function syncNow() { return manual(function () { return reconcile(false); }); }
  function upload() { return manual(function () { return push(true); }); }
  function download() {
    return manual(function () {
      return pull().then(function (remote) {
        if (!remote || !remote.raw) return false;
        return applyRemote(remote);
      });
    });
  }

  function boot() {
    if (!ON) { setStatus('off'); return; }
    var s = restoreSession();
    if (!s) { setStatus('idle'); return; }
    setStatus('connecting');
    refreshToken()
      .then(function () { return reconcile(true); })
      .then(function () { startLoop(); setStatus('on'); })
      .catch(function (e) { setStatus('error', String(e.message || e)); });
  }

  window.SyncEngine = {
    info: info,
    subscribe: function (f) { subs.push(f); return function () { subs = subs.filter(function (x) { return x !== f; }); }; },
    signIn: signIn,
    signUp: signUp,
    signOut: signOutUser,
    syncNow: syncNow,
    upload: upload,
    download: download,
    restoreBackup: restoreBackup,
    peek: peek,
    noteChange: noteChange
  };
  window.syncDirty = noteChange;
  window.syncBoot = boot;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
