/* ==========================================================================
   ОБЛАКО  —  учётная запись, синхронизация записей и хранилище фото.

   Работает через Supabase (auth + таблица + файлы). Включается сама, как
   только заполнен photos-config.js.

   Если Firebase уже настроен в sync-config.js — главным остаётся он,
   а этот файл тихо молчит.
   ========================================================================== */
(function () {
  'use strict';

  /* номер версии — чтобы страница могла отличить свежий файл от старой копии в кэше */
  window.__CLOUD_VERSION = 'cloud-v24-2026-12-13';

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
  /* самое позднее время, которое мы видели в облаке. служит точкой опоры,
     если на устройстве сбиты часы: иначе «будущее» устройство навсегда
     считается самым свежим и правки второго устройства не применяются */
  var cloudMaxTs = 0, clockSkew = 0;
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
    /* Content-Type только когда есть тело запроса.
       Раньше он ставился и на чтение: браузер из-за этого обязан
       спрашивать разрешение отдельным служебным запросом — и именно он рвался. */
    opt.headers = Object.assign({ 'apikey': KEY }, opt.headers || {});
    if(opt.body && !opt.headers['Content-Type']) opt.headers['Content-Type'] = 'application/json';
    var url = BASE + path;
    function once(ms){
      return new Promise(function(resolve, reject){
        var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        var done = false;
        var timer = setTimeout(function(){
          if(done) return;
          done = true;
          try{ if(ctl) ctl.abort(); }catch(e){}
          reject(new Error('сеть не ответила за ' + Math.round(ms/1000) + ' с'));
        }, ms);
        var o = {};
        for(var k in opt){ if(k !== 'signal') o[k] = opt[k]; }
        if(ctl) o.signal = ctl.signal;
        fetch(url, o).then(function(r){
          return r.text().then(function(t){
            if(done) return;
            done = true;
            clearTimeout(timer);
            var b = null;
            try{ b = t ? JSON.parse(t) : null; }catch(e){ b = { raw: t }; }
            resolve({ ok: r.ok, code: r.status, body: b });
          });
        }).catch(function(e){
          if(done) return;
          done = true;
          clearTimeout(timer);
          reject(e);
        });
      });
    }
    /* первый заход 8 с, если оборвалось — ещё один, до 20 с.
       Раньше таймаута не было: если сеть виснет, кнопка молчит вечно. */
    return once(8000).catch(function(){ return once(20000); });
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
    if(/permission denied for table/i.test(m)) return 'сервер не разрешает запись в таблицу — нужен один раз SQL в Supabase (см. инструкцию)';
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
      if(!r.ok){
        /* 400/401 — токен отозван, сессию надо выбросить, иначе она вечно мёртвая.
           Прочие коды (техработы, 5xx) сессию НЕ трогают — выйти из-за них было бы глупо. */
        if(r.code === 400 || r.code === 401){ signOut(); }
        throw new Error('сессия устарела — войди почтой и паролем заново (' + r.code + ')');
      }
      return take(r.body);
    }).catch(function(e){
      /* ТОКЕН ОБНОВЛЕНИЯ МЁРТВ: Supabase ротирует их при каждом обновлении.
         Если ответ оборвался (а такое было 12.12 в 22:08), старый токен больше
         не примут НИКОГДА. Раньше код оставлял такую сессию в памяти и пробовал
         снова вечно — каждый запрос падал с одной и той же ошибкой и из этого
         состояния нельзя было выбраться, кроме как очистить хранилище. */
      throw e;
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
    /* если часы устройства убежали вперёд, не пускаем их «в будущее»:
       иначе второе устройство никогда не догонит и будет вечно проигрывать */
    /* ЧАСЫ УСТРОЙСТВА ВПЕРЕДИ: запоминаем расхождение, но в облако пишем реальное
       время. Раньше сюда прибавлялось 5 минут — отметка уезжала в будущее, и второе
       устройство переставало принимать правки насовсем. */
    var real = now();
    if(ts > real + 60000){ clockSkew = ts - real; ts = real; }
    /* ОТМЕТКА ДОЛЖНА СТРОГО РАСТИ. Сравнение в pull() идёт по «больше»:
       если записать то же или меньшее значение, второе устройство новость не заметит. */
    if(cloudMaxTs && ts <= cloudMaxTs) ts = cloudMaxTs + 1;
    if(ts > cloudMaxTs) cloudMaxTs = ts;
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

  function pull(force){
    if(!ses) return Promise.resolve(false);
    /* приложение ещё не готово принимать данные — подождём следующего круга */
    if(typeof window.syncApplyRaw !== 'function') return Promise.resolve(false);
    var uid = jwtSub(ses.access_token);
    return freshToken().then(function(s){
      /* ШАГ 1: спрашиваем только время — это несколько байт.
         Раньше здесь каждые 30 секунд скачивалось ВСЁ состояние целиком:
         при крупном кабинете это десятки мегабайт мобильного трафика в час,
         хотя в 99 случаях из 100 ничего нового нет. */
      return api('/rest/v1/cabinets?select=ts&user_id=eq.' + encodeURIComponent(uid),
                 { headers: authHeaders(s) })
        .then(function(r){
          if(!r.ok) throw new Error(authError(r.body));
          /* сервер ответил — сверка состоялась, даже если тянуть нечего */
          markSynced();
          if(status !== 'connecting' && status !== 'error') setStatus('on');
          var tiny = (r.body && r.body[0]) || null;
          if(!tiny) return false;
          var remoteTs = Number(tiny.ts || 0);
          if(remoteTs > cloudMaxTs) cloudMaxTs = remoteTs;
          var seen = markerFor(uid);
          /* МЕТКА ВПЕРЕДИ ОБЛАКА = устройство застряло: раньше такие правки
             не приезжали уже никогда, а статус при этом показывал «сверено».
             Теперь лечим сами и в этом же круге читаем данные. */
          var healed = false;
          if(remoteTs && seen > remoteTs){ setMarker(remoteTs); seen = remoteTs; healed = true; }
          if(!force && !healed && remoteTs && remoteTs <= seen) return false;
          /* ШАГ 2: время новее — вот теперь качаем данные */
          return api('/rest/v1/cabinets?select=state,ts,device&user_id=eq.' + encodeURIComponent(uid),
                     { headers: authHeaders(s) })
            .then(function(r2){
              if(!r2.ok) throw new Error(authError(r2.body));
              var row = (r2.body && r2.body[0]) || null;
              if(!row || !row.state) return false;
              var ts2 = Number(row.ts || 0);
              if(!force && !healed && ts2 && ts2 <= markerFor(uid)) return false;
              return applyRemote(row.state, ts2);
            });
        });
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
      if(!raw || raw.length <= 40) return;
      var list = [];
      try{ list = JSON.parse(localStorage.getItem(BACK) || '[]') }catch(e){ list = [] }
      if(!Array.isArray(list)) list = [];            /* старый формат — начинаем заново */
      if(list[0] && list[0].raw === raw) return;      /* не дублируем одно и то же */
      list.unshift({ raw: raw, at: now() });
      list = list.slice(0, 3);                        /* три последние копии */
      localStorage.setItem(BACK, JSON.stringify(list));
    }catch(e){}
  }
  function hasBackup(){
    try{ return !!localStorage.getItem(BACK); }catch(e){ return false; }
  }
  function restoreBackup(){
    var raw;
    try{
      raw = JSON.parse(localStorage.getItem(BACK) || 'null');
      /* теперь хранятся три копии — берём самую свежую */
      if(Array.isArray(raw)) raw = raw[0] || null;
    }catch(e){ raw = null; }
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


  /* ---------- самопроверка: показывает, на каком шаге всё ломается ---------- */
  function doctor(){
    var lines = [];
    function add(ok, t){ lines.push({ ok: !!ok, t: String(t) }); }
    return Promise.resolve().then(function(){
      add(ON, ON ? ('облако настроено: ' + BASE.replace(/^https?:\/\//, ''))
                 : 'облако не настроено — пусто в photos-config.js');
      if(!ON) return lines;
      add(!!ses, ses ? ('вход выполнен: ' + (ses.email || 'аккаунт'))
                     : 'вход не выполнен — почта или пароль не приняты');
      if(!ses) return lines;
      var uid = jwtSub(ses.access_token);
      add(!!uid, uid ? 'пользователь опознан'
                     : 'не удалось прочитать пользователя из сессии — войди заново');
      if(!uid) return lines;
      var mt = markerFor(uid);
      return freshToken().then(function(s){
        return api('/rest/v1/cabinets?select=ts,device&user_id=eq.' + encodeURIComponent(uid),
                   { headers: authHeaders(s) });
      }).then(function(r){
        if(!r.ok){ add(false, 'чтение базы: HTTP ' + r.code + ' — ' + authError(r.body)); return lines; }
        add(true, 'чтение базы: ок (код ' + r.code + ')');
        var row = (r.body && r.body[0]) || null;
        if(!row){
          add(false, 'в облаке ещё нет записи — она появится после первой правки');
          return lines;
        }
        var rt = Number(row.ts || 0);
        add(true, 'в облаке запись от ' + (rt ? new Date(rt).toLocaleString('ru-RU') : 'неизвестно')
              + (row.device ? (' · устройство «' + row.device + '»') : ''));
        if(mt > rt){
          add(false, 'метка этого устройства была впереди облака — приём был заблокирован, исправила');
          setMarker(rt);
        } else {
          add(true, 'метка этого устройства в порядке');
        }
        var raw = window.syncGetRaw ? window.syncGetRaw() : '';
        add(true, 'размер записей здесь: ' + Math.round((raw.length || 0) / 1024) + ' КБ');
        return lines;
      }).catch(function(e){
        add(false, 'ошибка: ' + String((e && e.message) || e));
        return lines;
      });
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

  /* ждём, пока применится чужое. отправка во время применения молча
     отменялась — из-за этого правки «не уходили» */
  function waitIdle(n){
    n = n || 0;
    if(!applying) return Promise.resolve(true);
    if(n > 15) return Promise.resolve(true);
    return new Promise(function(r){ setTimeout(r, 120); }).then(function(){ return waitIdle(n+1); });
  }

  function noteDirty(){
    if(!ON || !ses) return;
    /* во время применения чужих данных не отправляем, но правку НЕ ТЕРЯЕМ —
       откладываем и вернёмся к ней */
    if(window.__syncQuiet){
      if(pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(function(){ pushTimer = null; noteDirty(); }, 1300);
      return;
    }
    if(pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function(){
      pushTimer = null;
      /* СНАЧАЛА ЧИТАЕМ, ПОТОМ ПИШЕМ.
         Раньше отправка шла вслепую: если за это время на другом устройстве
         что-то изменили, его правка затиралась в облаке нашим состоянием. */
      pull().catch(function(){ return false; })
        .then(function(){ return waitIdle(0); })
        .then(function(){ return push(); })
        .catch(function(e){ setStatus('error', String(e.message || e)); });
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

  /* ПРЯМАЯ ЗАПИСЬ. Никаких предварительных склеек и проверок: берём ровно то,
     что лежит сейчас в этом устройстве, и отправляем с новым временем.
     Возвращает время, которое сервер реально сохранил — чтобы можно
     было показать число, а не поверить на слово. */
  function pushRaw(raw, ts){
    if(!ON) return Promise.reject(new Error('облако не подключено'));
    if(!ses) return Promise.reject(new Error('нужно войти'));
    var uid = jwtSub(ses.access_token);
    if(!uid) return Promise.reject(new Error('войди почтой и паролем заново'));
    var t = Number(ts) || now();
    var real = now();
    if(t > real + 60000) t = real;
    if(cloudMaxTs && t <= cloudMaxTs) t = cloudMaxTs + 1;
    return freshToken().then(function(s){
      return api('/rest/v1/cabinets?on_conflict=user_id', {
        method: 'POST',
        headers: Object.assign({
          'Prefer': 'resolution=merge-duplicates,return=representation'
        }, authHeaders(s)),
        body: JSON.stringify([{ user_id: uid, state: raw, ts: t, device: deviceName() }])
      });
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      var saved = t;
      if(r.body && r.body[0] && r.body[0].ts) saved = Number(r.body[0].ts);
      cloudMaxTs = Math.max(cloudMaxTs, saved);
      setMarker(saved); markSynced(); setStatus('on');
      return saved;
    });
  }

  window.CloudSync = {
    version: 'cloud-v24-2026-12-13',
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
    syncNow: function(){ return manual(function(){ return pull(true).then(function(){ return push(); }); }); },
    upload: function(){ return manual(push); },
    pushRaw: pushRaw,
    download: function(){ return manual(function(){ return pull(true); }); },
    restoreBackup: restoreBackup,
    hasBackup: hasBackup,
    peek: peek,
    clockSkew: function(){ return clockSkew; },
    doctor: doctor
  };
})();
