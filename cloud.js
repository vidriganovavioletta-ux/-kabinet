/* ==========================================================================
   ОБЛАКО  —  учётная запись, синхронизация записей и хранилище фото.

   Работает через Supabase (auth + таблица + файлы). Включается сама, как
   только заполнен photos-config.js.

   Если Firebase уже настроен в sync-config.js — главным остаётся он,
   а этот файл тихо молчит.
   ========================================================================== */
(function () {
  'use strict';

  var cfg = window.PHOTO_STORAGE || null;
  var FB  = window.FIREBASE_CONFIG || null;
  var ON  = !!(cfg && cfg.url && cfg.key && !(FB && FB.apiKey));

  var BASE = ON ? String(cfg.url).replace(/\/+$/, '') : '';
  var KEY  = ON ? cfg.key : '';
  var SES  = 'vi_cloud_session';
  var MARK = 'vi_cloud_marker';
  var LAST = 'vi_cloud_last';
  var BACK = 'vi_cloud_backup';

  var ses = null, status = ON ? 'idle' : 'off', err = '';
  var lastSync = 0, applying = false, pushTimer = null, pollTimer = null;
  var subs = [];

  function now(){ return Date.now(); }

  /* время последней удачной сверки переживает перезагрузку страницы:
     иначе после каждого обновления кружок снова пишет «ещё не было» */
  function markSynced(){
    lastSync = now();
    try{ localStorage.setItem(LAST, String(lastSync)); }catch(e){}
  }
  function loadLast(){
    try{ var v = Number(localStorage.getItem(LAST) || 0); if(v > 0) lastSync = v; }catch(e){}
  }
  function emit(){ subs.forEach(function(f){ try{ f(info()); }catch(e){} }); }
  function setStatus(s,e){ status=s; err=e||''; emit(); }

  function info(){
    return {
      configured: ON,
      signedIn: !!(ses && ses.access_token),
      email: ses ? ses.email : '',
      status: status, error: err,
      lastSync: lastSync,
      hasBackup: hasBackup()
    };
  }

  function deviceName(){
    var p=(navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    if(/iphone|ipad|android/i.test(navigator.userAgent)) return 'телефон';
    if(/mac/i.test(p)) return 'Mac';
    if(/win/i.test(p)) return 'Windows';
    if(/linux/i.test(p)) return 'Linux';
    return 'браузер';
  }

  function load(){
    try{
      var d = JSON.parse(localStorage.getItem(SES) || 'null');
      if(d && d.access_token) ses = d;
    }catch(e){ ses = null; }
    loadLast();
    if(ses) setStatus('idle');
  }
  function saveSes(){
    try{
      if(ses) localStorage.setItem(SES, JSON.stringify(ses));
      else localStorage.removeItem(SES);
    }catch(e){}
  }

  function jwtSub(t){
    try{
      var p = t.split('.')[1].replace(/-/g,'+').replace(/_/g,'/');
      return JSON.parse(atob(p)).sub || '';
    }catch(e){ return ''; }
  }

  function api(path, opt){
    opt = opt || {};
    opt.headers = Object.assign({
      'apikey': KEY,
      'Content-Type': 'application/json'
    }, opt.headers || {});
    return fetch(BASE + path, opt).then(function(r){
      return r.text().then(function(t){
        var b = null;
        try{ b = t ? JSON.parse(t) : null; }catch(e){ b = { raw: t }; }
        return { ok: r.ok, code: r.status, body: b };
      });
    });
  }

  function authError(b){
    var m = (b && (b.error_description || b.msg || b.message)) ||
            (b && b.error && (b.error.message || b.error)) || '';
    m = String(m);
    if(/Invalid login credentials/i.test(m)) return 'неверная почта или пароль';
    if(/already registered|User already registered/i.test(m)) return 'такая почта уже занята — нажми «войти»';
    if(/Password should be at least/i.test(m)) return 'пароль короткий — нужно минимум 6 знаков';
    if(/Email not confirmed/i.test(m)) return 'почта не подтверждена — в настройках Supabase отключи подтверждение писем';
    if(/rate limit|too many/i.test(m)) return 'слишком много попыток — подожди минуту';
    if(/permission denied/i.test(m)) return 'у таблицы нет прав — запусти в SQL Editor строки с GRANT из инструкции';
    if(/Could not find the table|42P01/i.test(m)) return 'таблица не создана — запусти SQL из инструкции';
    if(/Failed to fetch|NetworkError/i.test(m)) return 'нет связи с сервером';
    return m || 'не получилось';
  }

  function take(body){
    ses = {
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      email: (body.user && body.user.email) || (ses && ses.email) || '',
      exp: now() + (Number(body.expires_in || 3600) - 60) * 1000
    };
    saveSes();
    setStatus('on');
    return ses;
  }

  function signUp(email, password){
    return api('/auth/v1/signup', {
      method: 'POST',
      body: JSON.stringify({ email: email, password: password })
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      if(!r.body || !r.body.access_token){
        throw new Error('почта зарегистрирована — проверь письмо или отключи подтверждение в Supabase');
      }
      take(r.body);
      return afterAuth();
    });
  }

  function signIn(email, password){
    return api('/auth/v1/token?grant_type=password', {
      method: 'POST',
      body: JSON.stringify({ email: email, password: password })
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      take(r.body);
      return afterAuth();
    });
  }

  function signOut(){
    ses = null; saveSes();
    if(pushTimer){ clearTimeout(pushTimer); pushTimer = null; }
    if(pollTimer){ clearInterval(pollTimer); pollTimer = null; }
    status = ON ? 'idle' : 'off'; err = '';
    emit();
    return Promise.resolve();
  }

  function freshToken(){
    if(!ses) return Promise.reject(new Error('нужно войти'));
    if(ses.exp && now() < ses.exp) return Promise.resolve(ses);
    if(!ses.refresh_token) return Promise.reject(new Error('сессия истекла — войди заново'));
    return api('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: ses.refresh_token })
    }).then(function(r){
      if(!r.ok) throw new Error('сессия истекла — войди заново');
      return take(r.body);
    });
  }

  function authHeaders(s){
    return { 'Authorization': 'Bearer ' + s.access_token };
  }

  /* ---------- записи ---------- */
  function push(){
    if(!ses) return Promise.reject(new Error('нужно войти'));
    if(applying) return Promise.resolve(false);
    var raw = window.syncGetRaw ? window.syncGetRaw() : '';
    var ts  = (window.syncLocalTs && window.syncLocalTs()) || now();
    var uid = jwtSub(ses.access_token);
    if(!uid) return Promise.reject(new Error('нужно войти заново'));
    return freshToken().then(function(s){
      return api('/rest/v1/cabinets?on_conflict=user_id', {
        method: 'POST',
        headers: Object.assign({
          'Prefer': 'resolution=merge-duplicates,return=minimal'
        }, authHeaders(s)),
        body: JSON.stringify([{ user_id: uid, state: raw, ts: ts, device: deviceName() }])
      });
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      markSynced(); setMarker(ts); setStatus('on');
      return true;
    });
  }

  /* прочитать облако, НЕ применяя к себе — для плитки «в облаке» */
  function peek(){
    if(!ses) return Promise.resolve(null);
    var uid = jwtSub(ses.access_token);
    if(!uid) return Promise.resolve(null);
    return freshToken().then(function(s){
      return api('/rest/v1/cabinets?select=state,ts,device&user_id=eq.' + encodeURIComponent(uid),
                 { headers: authHeaders(s) });
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      var row = (r.body && r.body[0]) || null;
      if(!row || !row.state) return null;
      return { raw: row.state, ts: Number(row.ts || 0), device: row.device || '' };
    });
  }

  function pull(){
    if(!ses) return Promise.resolve(false);
    /* приложение ещё не готово принимать данные — подождём следующего круга */
    if(typeof window.syncApplyRaw !== 'function') return Promise.resolve(false);
    var uid = jwtSub(ses.access_token);
    return freshToken().then(function(s){
      return api('/rest/v1/cabinets?select=state,ts,device&user_id=eq.' + encodeURIComponent(uid),
                 { headers: authHeaders(s) });
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      /* сервер ответил — значит сверка состоялась, даже если применять нечего */
      markSynced();
      if(status !== 'connecting') setStatus('on');
      var row = (r.body && r.body[0]) || null;
      if(!row || !row.state) return false;
      var remoteTs = Number(row.ts || 0);
      var seen = markerFor(uid);
      /* применяем всё, чего ещё не видели. раньше здесь стояло сравнение
         с местным временем — из-за него чужие правки не доезжали, если
         это устройство что-то записало последним */
      if(remoteTs && remoteTs <= seen) return false;
      return applyRemote(row.state, remoteTs);
    });
  }

  function applyRemote(raw, ts){
    if(!raw) return false;
    applying = true;
    try{
      backupLocal();
      window.syncApplyRaw(raw);
      markSynced(); setStatus('on');
      setMarker(ts || now());
      return true;
    } finally {
      setTimeout(function(){ applying = false; }, 500);
    }
  }

  function markerFor(uid){
    try{ return Number((JSON.parse(localStorage.getItem(MARK) || '{}'))[uid] || 0); }
    catch(e){ return 0; }
  }
  function setMarker(ts){
    if(!ses) return;
    var uid = jwtSub(ses.access_token);
    try{
      var d = JSON.parse(localStorage.getItem(MARK) || '{}');
      if(uid) d[uid] = Number(ts || now());
      localStorage.setItem(MARK, JSON.stringify(d));
    }catch(e){}
  }
  function backupLocal(){
    try{
      var raw = window.syncGetRaw ? window.syncGetRaw() : '';
      if(raw && raw.length > 40) localStorage.setItem(BACK, JSON.stringify({ raw: raw, at: now() }));
    }catch(e){}
  }
  function hasBackup(){
    try{ return !!localStorage.getItem(BACK); }catch(e){ return false; }
  }
  function restoreBackup(){
    var raw;
    try{ raw = JSON.parse(localStorage.getItem(BACK) || 'null'); }catch(e){ raw = null; }
    if(!raw || !raw.raw) return Promise.reject(new Error('резерва нет'));
    window.syncApplyRaw(raw.raw);
    return push().then(function(){ return true; });
  }

  function manual(fn){
    return Promise.resolve().then(fn).then(function(v){
      emit();
      return v;
    }).catch(function(e){
      setStatus('error', String(e.message || e));
      throw e;
    });
  }

  function afterAuth(){
    startPolling();
    return pull().catch(function(){ return false; });
  }

  /* телефон держит страницу в фоне — при возврате сверяемся, не дожидаясь таймера */
  function failQuiet(e){ setStatus('error', String((e && e.message) || e)); }

  function onVisiblePull(){
    if(document.visibilityState === 'visible' && ses) pull().catch(failQuiet);
  }

  function startPolling(){
    if(!ses) return;
    if(pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    if(pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function(){
      if(!ses) return;
      if(document.hidden) return;
      pull().catch(failQuiet);
    }, 30000);
    document.removeEventListener('visibilitychange', onVisiblePull);
    document.addEventListener('visibilitychange', onVisiblePull);
  }

  /* ---------- общее ---------- */
  load();
  if(ses){
    /* не ждём полминуты до первого круга: сверяемся, как только приложение готово */
    setTimeout(function(){ if(!ses) return; startPolling(); pull().catch(failQuiet); }, 1500);
  }

  function noteDirty(){
    if(!ON || !ses) return;
    if(pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function(){
      pushTimer = null;
      push().catch(function(e){ setStatus('error', String(e.message || e)); });
    }, 1400);
  }

  /* sync.js назначает window.syncDirty поверх нашего — перехватываем присваивание,
     чтобы работали оба движка, а не последний подключённый */
  if(ON){
    var chained = null;
    try{
      Object.defineProperty(window, 'syncDirty', {
        configurable: true,
        get: function(){
          return function(){ noteDirty(); if(chained) try{ chained(); }catch(e){} };
        },
        set: function(fn){ chained = (typeof fn === 'function') ? fn : null; }
      });
    }catch(e){
      window.syncDirty = noteDirty;
    }
  } else {
    window.syncDirty = window.syncDirty || function(){};
  }

  window.CloudSync = {
    info: info,
    configure: function(){ ON = true; return true; },
    token: function(){ return ses ? ses.access_token : ''; },
    active: function(){ return ON; },
    subscribe: function(f){ subs.push(f); return function(){}; },
    signUp: function(e,p){ return manual(function(){ return signUp(e,p); }); },
    signIn: function(e,p){ return manual(function(){ return signIn(e,p); }); },
    signOut: function(){
      if(pushTimer){ clearTimeout(pushTimer); pushTimer = null; }
      if(pollTimer){ clearInterval(pollTimer); pollTimer = null; }
      return signOut();
    },
    syncNow: function(){ return manual(function(){ return pull().then(function(){ return push(); }); }); },
    upload: function(){ return manual(push); },
    download: function(){ return manual(pull); },
    restoreBackup: restoreBackup,
    hasBackup: hasBackup,
    peek: peek
  };
})();
