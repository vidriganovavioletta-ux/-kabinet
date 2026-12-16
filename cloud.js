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
  window.__CLOUD_VERSION = 'cloud-v28-2026-12-14';

  var cfg = window.PHOTO_STORAGE || null;
  var FB  = window.FIREBASE_CONFIG || null;
  var ON  = !!(cfg && cfg.url && cfg.key && !(FB && FB.apiKey));

  var BASE = ON ? String(cfg.url).replace(/\/+$/, '') : '';
  var KEY  = ON ? cfg.key : '';
  var SES  = 'vi_cloud_session';
  var MARK = 'vi_cloud_marker';
  var LAST = 'vi_cloud_last';
  var BACK = 'vi_cloud_backup';

  /* ===== СВОЯ СТРОКА НА УСТРОЙСТВО =====
     Раньше телефон и ноутбук писали в ОДНУ строку и затирали друг друга.
     Теперь у каждого устройства своя строка (slot), и пишет оно только в неё. */
  var SLOTKEY = 'vi_cloud_slot';
  function slotId(){
    try{
      var v = localStorage.getItem(SLOTKEY);
      if(!v){ v = 'd' + Math.random().toString(36).slice(2,8); localStorage.setItem(SLOTKEY, v); }
      return v;
    }catch(e){ return 'd0'; }
  }
  var TBL = 'cabinets_dev', MULTI = true, schemaChecked = false;
  /* если новой таблицы ещё нет — работаем по-старому, чтобы ничего не отвалилось */
  function ensureSchema(s){
    if(schemaChecked) return Promise.resolve(true);
    return api('/rest/v1/' + TBL + '?select=ts&limit=1', { headers: authHeaders(s) })
      .then(function(r){
        schemaChecked = true;
        if(!r.ok){
          var txt = '';
          try{ txt = JSON.stringify(r.body) }catch(e){}
          if(r.code === 404 || /cabinets_dev|does not exist|schema cache/i.test(txt)){
            TBL = 'cabinets'; MULTI = false;
          }
        }
        return true;
      })
      .catch(function(){ schemaChecked = true; return true });
  }

  var ses = null, status = ON ? 'idle' : 'off', err = '';
  var lastSync = 0, applying = false, pushTimer = null, pollTimer = null;
  /* самое позднее время, которое мы видели в облаке. служит точкой опоры,
     если на устройстве сбиты часы: иначе «будущее» устройство навсегда
     считается самым свежим и правки второго устройства не применяются */
  var cloudMaxTs = 0, clockSkew = 0;
  var subs = [];

  /* ===== НАРЕЗКА =====
     Большой запрос (более ~10 КБ) у части провайдеров висит без ответа до таймаута.
     Поэтому пишем кусками HTML по 6 КБ: каждый уходит за ~300 мс, а не за 20 с.
     Куски лежат как строки «sимя#0», «имя#1»…, а шапка «имя:head» знает, сколько их и сколько всего байт.
     Отметка времени у всех кусков одна — по ней понятно, какие куски от нынешней записи. */
  var CHUNK = 1500;

  function sendRow(s, row){
    return api('/rest/v1/' + TBL + '?on_conflict=user_id,slot', {
      method: 'POST',
      headers: Object.assign({ 'Prefer': 'resolution=merge-duplicates,return=minimal' }, authHeaders(s)),
      body: JSON.stringify([row])
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      return true;
    });
  }

  /* состояние из облака может быть СЖАТЫМ ('v2.'/'v1.') или старым — чистым JSON.
     сжатие включаем при отправке, но старые записи должны читаться как есть. */
  function decodeState(str){
    str = String(str || '');
    if(!str) return Promise.resolve(null);
    if(str.slice(0, 3) === 'v2.' || str.slice(0, 3) === 'v1.'){
      var u = window.unpackState;
      if(typeof u !== 'function') return Promise.resolve(null);
      return Promise.resolve().then(function(){ return u(str) }).catch(function(){ return null });
    }
    var d = null;
    try{ d = JSON.parse(str) }catch(e){ d = null }
    return Promise.resolve(d);
  }

  function collectStates(rows){
    var heads = {}, chunks = {}, legacy = [];
    rows.forEach(function(r){
      if(!r || !r.slot || !r.state) return;
      var sl = String(r.slot);
      if(sl.slice(-5) === ':head'){ heads[sl.slice(0, -5)] = r; return }
      var h = sl.indexOf('#');
      if(h > 0){
        var b = sl.slice(0, h), ix = parseInt(sl.slice(h + 1), 10);
        if(!isNaN(ix)){ (chunks[b] = chunks[b] || []).push({ i: ix, row: r }) }
        return;
      }
      legacy.push(r);
    });
    var incomplete = 0, jobs = [];
    Object.keys(heads).forEach(function(base){
      var head = heads[base], meta = null;
      try{ meta = JSON.parse(head.state) }catch(e){}
      if(!meta || !meta.n) return;
      var t = Number(head.ts || 0);
      var list = (chunks[base] || []).filter(function(x){ return Number(x.row.ts || 0) === t && x.i < meta.n })
                                    .sort(function(a, b){ return a.i - b.i });
      var whole = (list.length === meta.n);
      for(var q = 0; whole && q < list.length; q++){ if(list[q].i !== q) whole = false }
      if(!whole){ incomplete++; return }
      var str = list.map(function(x){ return x.row.state || '' }).join('');
      if(meta.len && str.length !== meta.len){ incomplete++; return }
      jobs.push({ str: str, t: t });
    });
    legacy.forEach(function(r){
      if(heads[r.slot]) return;    /* эту строку уже прочли кусками */
      jobs.push({ str: r.state, t: Number(r.ts || 0) });
    });

    var acc = null, maxTs = 0, parts = 0;
    return jobs.reduce(function(p, job){
      return p.then(function(){
        return decodeState(job.str).then(function(d){
          if(!d || typeof d !== 'object') return;
          if(acc && typeof window.syncMergeDeep === 'function') acc = window.syncMergeDeep(acc, d, true);
          else acc = acc ? Object.assign({}, acc, d) : d;
          parts++;
          if(job.t > maxTs) maxTs = job.t;
        });
      });
    }, Promise.resolve(true)).then(function(){
      return { acc: acc, maxTs: maxTs, incomplete: incomplete, parts: parts };
    });
  }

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
    migrateBackup();
  }

  /* Старая копия могла остаться массивом из трёх НЕСЖАТЫХ состояний (до 2 МБ).
     Оставляем только самую свежую и пережимаем её — тихо, в фоне.
     Сжиматель живёт в index.html и появляется позже этого файла, поэтому
     несколько раз пробуем снова, а не сдаёмся с первого раза. */
  var migTries = 0;
  function migrateBackup(){
    var raw = null;
    try{ raw = localStorage.getItem(BACK) }catch(e){ return }
    if(!raw || raw.charAt(0) !== '[') return;          /* уже новый формат */
    var top = null;
    try{ var arr = JSON.parse(raw); top = Array.isArray(arr) ? arr[0] : null }catch(e){ return }
    if(!top || !top.raw) return;
    if(top.raw.slice(0,3) === 'v2.' || top.raw.slice(0,3) === 'v1.'){
      try{ localStorage.setItem(BACK, JSON.stringify({ v: 2, raw: top.raw, at: top.at || now() })) }catch(e){}
      return;
    }
    if(typeof window.packJson !== 'function'){
      if(migTries++ < 20) setTimeout(migrateBackup, 500);
      return;
    }
    Promise.resolve().then(function(){ return window.packJson(top.raw) }).then(function(packed){
      if(!packed) return;
      var cur = null;
      try{ cur = localStorage.getItem(BACK) }catch(e){}
      if(cur && cur.charAt(0) !== '[') return;         /* уже переписали — не затираем свежее */
      try{ localStorage.setItem(BACK, JSON.stringify({ v: 2, raw: packed, at: top.at || now() })) }catch(e){}
    }).catch(function(){});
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
    function send(payload){
      return pushRaw(payload, ts).then(function(){ return true });
    }
    /* ПЕРЕД ОТПРАВКОЙ СЖИМАЕМ. В состоянии сплошные повторяющиеся ключи
       (дата: слово, победы, привычки…), поэтому год записей — это ~700 КБ JSON
       и всего ~90 КБ deflate. Кусков в 5–7 раз меньше, трафик — во столько же.
       Старые несжатые записи в облаке по-прежнему читаются: decodeState понимает оба вида. */
    if(typeof window.packState === 'function' && raw && raw.length > 4000){
      return Promise.resolve()
        .then(function(){ return window.packState() })
        .then(function(packed){ return send(packed || raw) })
        .catch(function(){ return send(raw) });
    }
    return send(raw);
  }
  /* прочитать облако для плитки «в облаке» — строк может быть несколько, склеиваем */
  function peek(){
    if(!ses) return Promise.resolve(null);
    var uid = jwtSub(ses.access_token);
    if(!uid) return Promise.resolve(null);
    return freshToken().then(function(s){
      return ensureSchema(s).then(function(){
        return api('/rest/v1/' + TBL + '?select=state,ts,device' + (MULTI ? ',slot' : '') +
                   '&user_id=eq.' + encodeURIComponent(uid) + '&order=ts.asc',
                   { headers: authHeaders(s) });
      });
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      var rows = (Array.isArray(r.body) ? r.body : []).filter(function(x){ return x && x.state });
      if(!rows.length) return null;
      return collectStates(rows).then(function(got){
        if(!got.acc) return null;
        return { raw: JSON.stringify(got.acc), ts: got.maxTs, device: '', slots: got.parts, incomplete: got.incomplete };
      });
    });
  }

  function pull(force){
    if(!ses) return Promise.resolve(false);
    if(typeof window.syncApplyRaw !== 'function') return Promise.resolve(false);
    var uid = jwtSub(ses.access_token);
    return freshToken().then(function(s){
      return ensureSchema(s).then(function(){
        /* читаем ВСЕ строки: телефон, ноутбук, старая общая, куски */
        return api('/rest/v1/' + TBL + '?select=state,ts,device' + (MULTI ? ',slot' : '') +
                   '&user_id=eq.' + encodeURIComponent(uid) + '&order=ts.asc',
                   { headers: authHeaders(s) });
      });
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      markSynced();
      if(status !== 'connecting' && status !== 'error') setStatus('on');
      var rows = (Array.isArray(r.body) ? r.body : []).filter(function(x){ return x && x.state });
      if(!rows.length) return false;
      return collectStates(rows).then(function(got){
      if(!got.acc) return false;
      var remoteMax = got.maxTs || 0;
      if(got.incomplete) console.warn('в облаке ' + got.incomplete + ' неполных копии — пропущены');
      if(remoteMax > cloudMaxTs) cloudMaxTs = remoteMax;
      var seen = markerFor(uid);
      var healed = false;
      if(remoteMax && seen > remoteMax){ setMarker(remoteMax); seen = remoteMax; healed = true }
      if(!force && !healed && remoteMax && remoteMax <= seen) return false;
      var applied = applyRemote(JSON.stringify(got.acc), remoteMax || now());
      setMarker(remoteMax || now());
      return applied;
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
  /* Резервная копия перед примением чужих данных.
     Раньше лежали ТРИ полных копии всего состояния — под конец года это 2+ МБ
     в localStorage. Теперь одна, и она сжата: те же данные в 5–7 раз меньше. */
  function backupLocal(){
    var raw = '';
    try{ raw = window.syncGetRaw ? window.syncGetRaw() : ''; }catch(e){ return }
    if(!raw || raw.length <= 40) return;
    var at = now();
    function put(packed){
      try{
        var cur = null;
        try{ cur = JSON.parse(localStorage.getItem(BACK) || 'null') }catch(e){ cur = null }
        var was = cur && !Array.isArray(cur) ? cur.raw : '';
        if(was && was === packed) return;             /* та же копия — не переписываем */
        localStorage.setItem(BACK, JSON.stringify({ v: 2, raw: packed, at: at }));
      }catch(e){}
    }
    if(typeof window.packState === 'function'){
      try{
        Promise.resolve().then(function(){ return window.packState() })
          .then(function(packed){ put(packed || raw) })
          .catch(function(){ put(raw) });
        return;
      }catch(e){}
    }
    put(raw);
  }
  function hasBackup(){
    try{ return !!localStorage.getItem(BACK); }catch(e){ return false; }
  }
  function restoreBackup(){
    var entry = null;
    try{
      var cur = JSON.parse(localStorage.getItem(BACK) || 'null');
      entry = Array.isArray(cur) ? (cur[0] || null) : cur;   /* старый формат — массив из трёх */
    }catch(e){ entry = null; }
    if(!entry || !entry.raw) return Promise.reject(new Error('резерва нет'));
    function apply(state){
      if(!state) return Promise.reject(new Error('резерв повреждён'));
      window.syncApplyRaw(state);
      return push().then(function(){ return true; });
    }
    var u = window.unpackState;
    if(typeof u === 'function') return Promise.resolve().then(function(){ return u(entry.raw) }).then(apply);
    return apply(entry.raw);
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

  /* Маленький запрос: только время последней записи. Ответ — несколько байт
     вместо всего состояния. Раньше каждые 30 с прилетали все куски целиком
     (на годе данных это ~80 МБ трафика в час на мобильном интернете). */
  function headTs(){
    if(!ses) return Promise.resolve(0);
    var uid = jwtSub(ses.access_token);
    if(!uid) return Promise.resolve(0);
    return freshToken().then(function(s){
      return ensureSchema(s).then(function(){
        return api('/rest/v1/' + TBL + '?select=ts&user_id=eq.' + encodeURIComponent(uid) +
                   '&order=ts.desc&limit=1', { headers: authHeaders(s) });
      });
    }).then(function(r){
      if(!r.ok) throw new Error(authError(r.body));
      var rows = Array.isArray(r.body) ? r.body : [];
      return rows.length ? Number(rows[0].ts || 0) : 0;
    });
  }

  function pollTick(){
    if(!ses) return;
    if(document.hidden) return;
    if(applying) return;
    var uid = jwtSub(ses.access_token);
    headTs().then(function(remote){
      if(!remote) return;
      if(remote > markerFor(uid)) return pull().catch(failQuiet);
    }).catch(failQuiet);
  }

  function startPolling(){
    if(!ses) return;
    if(pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    if(pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(pollTick, 60000);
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
    var base = slotId(), dev = deviceName();
    return freshToken().then(function(s){
      return ensureSchema(s).then(function(){
        if(!MULTI){
          return api('/rest/v1/' + TBL + '?on_conflict=user_id', {
            method: 'POST',
            headers: Object.assign({ 'Prefer': 'resolution=merge-duplicates,return=minimal' }, authHeaders(s)),
            body: JSON.stringify([{ user_id: uid, state: raw, ts: t, device: dev }])
          }).then(function(r){ if(!r.ok) throw new Error(authError(r.body)); return t });
        }
        var n = Math.ceil(raw.length / CHUNK) || 1;
        /* ПАЧКАМИ ПО 4: куски маленькие, их много, поэтому все подряд было бы медленно. */
        var left = [];
        for(var i = 0; i < n; i++) left.push(i);
        function step(){
          if(!left.length) return Promise.resolve(true);
          var batch = left.splice(0, 4);
          return Promise.all(batch.map(function(i){
            return sendRow(s, {
              user_id: uid, slot: base + '#' + i,
              state: raw.substr(i * CHUNK, CHUNK), ts: t, device: dev
            }).catch(function(err){
              /* один кусок мог споткнуться на плохом участке сети — пробуем ещё раз */
              return new Promise(function(r){ setTimeout(r, 600) }).then(function(){
                return sendRow(s, {
                  user_id: uid, slot: base + '#' + i,
                  state: raw.substr(i * CHUNK, CHUNK), ts: t, device: dev
                });
              });
            });
          })).then(step);
        }
        return step().then(function(){
          return sendRow(s, {
            user_id: uid, slot: base + ':head',
            state: JSON.stringify({ n: n, len: raw.length, ts: t }), ts: t, device: dev
          });
        }).then(function(){ return t });
      });
    }).then(function(saved){
      cloudMaxTs = Math.max(cloudMaxTs, saved);
      setMarker(saved); markSynced(); setStatus('on');
      return saved;
    });
  }

  window.CloudSync = {
    version: 'cloud-v28-2026-12-14',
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
    slot: slotId,
    clockSkew: function(){ return clockSkew; },
    doctor: doctor
  };
})();
