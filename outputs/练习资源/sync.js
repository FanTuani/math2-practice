(() => {
  'use strict';
  const loopback = location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname);
  const labels = {M: '掌握', P: '不熟练', N: '不会', u: '未标记'};
  let session = {connected: false, canWrite: false, connectionId: null};
  let available = false;
  let cooldown = 0;
  let refreshing = false;
  let foregroundRefreshPending = false;
  let foregroundTimer;
  let syncPanel;
  let globalError = '';
  let expiredId = null;
  let sessionRequest;
  const pendingOps = new Map();
  const observations = new Map();
  const presentations = new Map();
  const current = key => window.getPracticeQuestion?.(key) ||
    (window.getOpenPracticeQuestion?.()?.key === key ? window.getOpenPracticeQuestion() : null);
  const emit = detail => window.dispatchEvent(new CustomEvent('daguan:state', {detail}));
  const stylesheet = document.createElement('link');
  stylesheet.rel = 'stylesheet';
  stylesheet.href = '练习资源/sync.css';
  document.head.append(stylesheet);

  function button(label, action) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'dg-btn';
    element.textContent = label;
    element.addEventListener('click', action);
    return element;
  }
  function show(key, message, actions = []) {
    presentations.set(key, {message, actions});
    paint(key);
  }
  function paint(key) {
    const view = presentations.get(key);
    if (!view) return;
    const fields = Array.from(document.querySelectorAll('[data-sync-message], [data-sync-actions]'));
    for (const field of fields) {
      const forKey = field.closest('[data-sync-key]')?.dataset.syncKey || window.getOpenPracticeQuestion?.()?.key;
      if (forKey !== key) continue;
      if (field.hasAttribute('data-sync-message')) field.textContent = view.message;
      else field.replaceChildren(...view.actions.map(([name, action]) => button(name, action)));
    }
  }
  const favoritePrefix = 'math2.practice.favorite.v1.';
  const favoriteMessages = new Map();
  const favoriteChanges = new Map();
  let favoriteSequence = 0;
  function favoriteRecord(key) {
    try {
      const item = JSON.parse(localStorage.getItem(favoritePrefix + key));
      if (item && typeof item.value === 'boolean') return item;
    } catch { /* Storage can be disabled for file URLs. */ }
    return {value:false, pending:false, revision:null};
  }
  function paintFavorite(key) {
    const note = favoriteMessages.get(key);
    const fields = document.querySelectorAll('[data-sync-key="' + CSS.escape(key) + '"] [data-favorite-message]');
    for (const field of fields) {
      if (!note) field.replaceChildren();
      else field.replaceChildren(note.message, ...note.actions.map(([name, act]) => button(name, act)));
    }
  }
  function favoriteFeedback(key, message = '', actions = []) {
    if (message) favoriteMessages.set(key, {message,actions});
    else favoriteMessages.delete(key);
    paintFavorite(key);
  }
  function notifyFavorite(key) {
    favoriteChanges.set(key, ++favoriteSequence);
    const value = favoriteRecord(key).value;
    window.dispatchEvent(new CustomEvent('practice:favorite-change', {detail:{key,value}}));
    paintFavorite(key);
  }
  const markPrefix = 'math2.practice.mark.v1.';
  const accountKey = 'math2.practice.last-connection';
  const recordKey = (key,field) => (field === 'mastery' ? markPrefix : favoritePrefix) + key;
  function stored(key,field) {
    try { return JSON.parse(localStorage.getItem(recordKey(key,field))); } catch { return null; }
  }
  window.daguanEdit = (key,field,previous) => {
    const account = session.connectionId || localStorage.getItem(accountKey);
    const prior = stored(key,field);
    const expected = prior?.pending && prior.sync?.account === account ? prior.sync.expected : previous;
    return {account,expected};
  };
  function postpone(key,field,revision,blocked=false) {
    const r = stored(key,field);
    if (!r?.pending || (r.version || r.revision) !== revision || !r.sync) return;
    r.sync.blocked = blocked;
    r.sync.after = Date.now() + 30000;
    localStorage.setItem(recordKey(key,field),JSON.stringify(r));
  }
  function saveFavorite(key, value, pending) {
    const sync = pending ? window.daguanEdit(key,'favorite',favoriteRecord(key).value) : undefined;
    const record = {value, pending, revision:crypto.randomUUID(), sync};
    try { localStorage.setItem(favoritePrefix + key, JSON.stringify(record)); }
    catch { favoriteFeedback(key,'收藏保存失败，请检查浏览器存储空间'); return null; }
    notifyFavorite(key);
    return record;
  }
  function currentConnection(state) {
    return session.connected && (!state.connectionId || state.connectionId === session.connectionId);
  }
  // Store the operation ID before sending: a timeout can hide a successful write.
  function attemptKey(key, field) { return 'math2.practice.sync-attempt.v1.' + field + '.' + key; }
  function matchingAttempt(key, field, revision, state, target) {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(attemptKey(key,field))); } catch {}
    const expected = field === 'mastery' ? state.status : state.favorite;
    return saved?.revision === revision && saved.connectionId === session.connectionId &&
      saved.id === state.id && saved.expected === expected && saved.target === target ? saved : null;
  }
  function storeAttempt(key, field, record) {
    try { localStorage.setItem(attemptKey(key,field),JSON.stringify(record)); } catch {}
  }
  function startAttempt(key, field, revision, state, target, explicit) {
    const prior = matchingAttempt(key,field,revision,state,target);
    if (prior) return prior;
    const record = {revision,connectionId:session.connectionId,id:state.id,target,
      expected:field === 'mastery' ? state.status : state.favorite,
      operationId:explicit ? crypto.randomUUID() : revision};
    storeAttempt(key,field,record);
    return record;
  }
  function finishAttempt(key, field, revision, state, target, record, error) {
    if (matchingAttempt(key,field,revision,state,target)?.operationId !== record.operationId) return;
    if (error && error.status !== 409) {
      storeAttempt(key,field,{...record,message:error.message});
    } else {
      try { localStorage.removeItem(attemptKey(key,field)); } catch {}
    }
  }
  function canSaveFavorite(state) { return session.canWrite && (state.canWriteFavorite ?? session.canWriteFavorite) !== false; }
  function receiveFavorite(key, state) {
    if (typeof state.favorite !== 'boolean' || !currentConnection(state)) return;
    const local = favoriteRecord(key);
    if (local.pending && local.sync?.account && local.sync.account !== session.connectionId) {
      favoriteFeedback(key,'收藏修改来自另一条授权连接', canSaveFavorite(state) ? [
        ['同步到当前账号',()=>enqueue(key,()=>sendFavorite(key,local,state,state.connectionId,true),favoriteError(key))]
      ] : []);
      return;
    }
    if (local.pending && local.value !== state.favorite) {
      const account = session.connectionId;
      const isCurrent = () => favoriteRecord(key).revision === local.revision && session.connectionId === account;
      const actions = [];
      const attempt = matchingAttempt(key,'favorite',local.revision,state,local.value);
      if (canSaveFavorite(state)) actions.push([attempt ? '重试同步收藏' : '同步本机收藏', () => {
        if (isCurrent()) enqueue(key, () => sendFavorite(key, local, state, account, true), favoriteError(key));
      }]);
      actions.push(['使用大观园收藏', () => enqueue(key, async () => {
        if (!isCurrent()) return;
        const live = await request('question', readArgs(current(key)));
        if (!isCurrent() || !currentConnection(live)) return;
        if (!live.matched) return candidates(current(key), live);
        if (typeof live.favorite !== 'boolean') return;
        if (saveFavorite(key,live.favorite,false)) favoriteFeedback(key,'收藏状态已同步');
      }, favoriteError(key))]);
      favoriteFeedback(key, attempt?.message ? '收藏已存本机 · ' + attempt.message : '大观园' + (state.favorite ? '已收藏' : '未收藏'), actions);
      return;
    }
    if (local.pending || local.value !== state.favorite) {
      if (saveFavorite(key, state.favorite, false)) favoriteFeedback(key, local.pending ? '收藏状态已同步' : '');
    }
  }
  const favoriteError = key => err => favoriteFeedback(key, '收藏已存本机 · ' + err.message,
    [['检查同步', () => enqueue(key, () => read(current(key)), favoriteError(key))]]);
  async function sendFavorite(key, local, observed, connectionId, explicit = false) {
    if (favoriteRecord(key).revision !== local.revision || !session.connected || session.connectionId !== connectionId) return;
    if (!canSaveFavorite(observed)) {
      await read(current(key));
      return;
    }
    if (Date.now() < cooldown) throw new Error('大观园限流，请稍后再试');
    const attempt = startAttempt(key,'favorite',local.revision,observed,local.value,explicit);
    try {
      const result = await request('favorite', {key,id:observed.id,expected:observed.favorite,favorite:local.value,connectionId,operationId:attempt.operationId});
      if (!currentConnection(result) || connectionId !== session.connectionId) return;
      if (!result.matched || result.favorite !== local.value) throw new Error('大观园尚未确认收藏状态');
      finishAttempt(key,'favorite',local.revision,observed,local.value,attempt);
      observations.set(key,result);
      if (favoriteRecord(key).revision === local.revision) {
        if (explicit && local.sync?.account && local.sync.account !== connectionId) {
          if (saveFavorite(key,result.favorite,false)) favoriteFeedback(key,'收藏状态已同步');
        } else receiveFavorite(key,result);
      }
    } catch (err) {
      postpone(key,'favorite',local.revision,err.status === 409);
      finishAttempt(key,'favorite',local.revision,observed,local.value,attempt,err);
      if (err.status === 409) { await read(current(key)); return; }
      throw err;
    }
  }
  function toggleFavorite(key) {
    const q = current(key);
    if (!q) return;
    const previous = favoriteRecord(key).value;
    const local = saveFavorite(key,!previous,true);
    if (!local) return;
    favoriteFeedback(key, local.value ? '已收藏到本机' : '已在本机取消收藏');
    const account = session.connectionId;
    if (!available || !session.connected) return;
    return enqueue(key, async () => {
      if (account !== session.connectionId || favoriteRecord(key).revision !== local.revision) return;
      let state = observations.get(key);
      if (typeof state?.favorite !== 'boolean') state = await request('question',readArgs(q));
      if (!currentConnection(state) || account !== session.connectionId) return;
      if (!state.id) return candidates(q,state);
      if (typeof state.favorite !== 'boolean') throw new Error('当前连接未返回收藏状态');
      if (state.favorite === local.value || state.favorite !== local.sync.expected) return receiveFavorite(key,state);
      await sendFavorite(key,local,state,account);
    }, favoriteError(key));
  }
  window.practiceFavorites = {get:key=>favoriteRecord(key).value, toggle:toggleFavorite, paint:paintFavorite};
  window.addEventListener('storage', event => {
    if (event.key?.startsWith(favoritePrefix)) {
      const key = event.key.slice(favoritePrefix.length);
      favoriteMessages.delete(key);
      notifyFavorite(key);
    } else if (event.key === null) {
      favoriteMessages.clear();
      document.querySelectorAll('[data-sync-key]').forEach(el=>notifyFavorite(el.dataset.syncKey));
    }
  });

  function enqueue(key, work, onError = err => show(key, err.message || '同步暂不可用')) {
    const ready = pendingOps.get(key) || Promise.resolve();
    const task = ready.then(work).catch(onError);
    pendingOps.set(key, task);
    task.finally(() => { if (pendingOps.get(key) === task) pendingOps.delete(key); });
    return task;
  }
  async function request(path, data) {
    const options = {cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(40000)};
    if (data !== undefined) Object.assign(options, {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf || ''},
      body: JSON.stringify(data)
    });
    let response;
    try { response = await fetch('/api/' + path, options); }
    catch { throw new Error('本机同步服务暂时无法连接'); }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 && session.connectionId) {
        expiredId = session.connectionId; session = {...session, connected:false, canWrite:false}; renderConnect();
      }
      if (response.status === 429) cooldown = Date.now() + Math.max(5, Number(payload.retryAfter) || 60) * 1000;
      const err = new Error(payload.error || '大观园同步请求失败');
      err.status = response.status;
      throw err;
    }
    return payload;
  }
  function renderConnect() {
    const slot = document.querySelector('#daguan-connect');
    if (!slot) return;
    const name = !available ? '本机练习' : !session.connected ? '连接大观园' : session.canWrite ? '大观园已连接' : '大观园只读';
    const trigger = button(name, () => { renderPanel(); syncPanel.showModal(); });
    trigger.classList.add('dg-connect');
    slot.replaceChildren(trigger);
  }
  async function loadSession() {
    if (!loopback) { renderConnect(); return; }
    if (sessionRequest) return sessionRequest;
    sessionRequest = (async () => {
      try {
        const next = await request('session');
        if (typeof next.csrf !== 'string') throw new Error('同步服务未启动');
        if (session.connectionId !== next.connectionId) { window.dispatchEvent(new CustomEvent('daguan:bank-progress',{detail:{marks:{},more:false}})); observations.clear(); presentations.clear(); favoriteMessages.clear(); }
        session = next.connectionId && next.connectionId === expiredId ? {...next,connected:false,canWrite:false} : next;
        available = true; globalError = '';
        if (session.connected) localStorage.setItem(accountKey,session.connectionId);
        else localStorage.removeItem(accountKey);
      } catch (error) { available = false; globalError = error.message; }
      finally { renderConnect(); sessionRequest = null; }
    })();
    return sessionRequest;
  }
  function renderPanel() {
    if (!syncPanel) {
      syncPanel = document.createElement('dialog');
      syncPanel.className = 'dg-panel';
      syncPanel.setAttribute('aria-labelledby', 'dg-title');
      document.body.append(syncPanel);
    }
    const title = document.createElement('h2'); title.id = 'dg-title'; title.textContent = '大观园同步';
    const text = document.createElement('p');
    const actions = document.createElement('div'); actions.className = 'dg-actions';
    if (!available) {
      text.textContent = '在成品文件夹双击「启动数二练习.command」，即可在浏览器中连接大观园。当前浏览器会保存你的本地标记。';
      if (location.protocol === 'file:') {
        const link = document.createElement('a');
        link.href = 'http://127.0.0.1:17846/';
        link.textContent = '打开已启动的练习站'; link.className = 'dg-btn'; actions.append(link);
      }
    } else {
      text.textContent = session.connected
        ? session.canWrite ? '掌握标记和收藏会同步到大观园。返回页面后会检查近期的进度变化。' : '已授权读取学习进度。允许写入后，可以直接在这里标记大观园的题目。'
        : '连接你自己的大观园账号，在这里同步每道题的掌握情况和收藏。';
      const connect = write => async () => {
        actions.querySelectorAll('button').forEach(el => el.disabled = true);
        try {
          const {url} = await request('connect', {write});
          const destination = new URL(url);
          if (destination.origin !== 'https://cxyonly.fans') throw new Error('授权地址无效');
          location.assign(destination.href);
        } catch (error) { globalError = error.message; renderPanel(); }
      };
      if (!session.connected || !session.canWrite) actions.append(button('授权读写进度', connect(true)));
      if (!session.connected) actions.append(button('只读连接', connect(false)));
      if (session.connected) actions.append(button('断开连接', async () => {
        try { await request('disconnect', {connectionId: session.connectionId}); await loadSession(); }
        catch (error) { globalError = error.message; }
        renderPanel();
      }));
    }
    const close = button('关闭', () => syncPanel.close());
    const error = document.createElement('p'); error.className = 'dg-error'; error.textContent = globalError;
    const status = document.createElement('p'); status.dataset.feedStatus = '';
    syncPanel.replaceChildren(title, text, status, ...(globalError ? [error] : []), actions, close);
    displaySyncStatus();
  }
  const readArgs = q => ({key:q.key, number:String(q.number), stem:String(q.stem || '').replace(/!\[[^\]]*\]\(data:image\/[^)]+\)/g, '').slice(0,12000)});
  const wire = value => Object.hasOwn(labels, value);
  function synced(q, state) {
    observations.set(q.key,state);
    receiveFavorite(q.key,state);
    emit({key:q.key,status:state.status,version:q.version,confirmed:true,message:'已同步'});
    show(q.key, '已同步 · 大观园 #' + state.id);
  }
  function resolveDifference(q, state) {
    const active = current(q.key);
    if (!active?.pending || active.version !== q.version) return;
    if (q.status === state.status) { synced(q, state); return; }
    const actions = [];
    const account = session.connectionId;
    const attempt = matchingAttempt(q.key,'mastery',q.version,state,q.status);
    if (session.canWrite) actions.push([attempt ? '重试同步' : '同步本机标记', () => {
      if (account !== session.connectionId || current(q.key)?.version !== q.version) return;
      enqueue(q.key, () => write(q, state, true));
    }]);
    actions.push(['使用大观园标记', () => enqueue(q.key, async () => {
      if (account !== session.connectionId || current(q.key)?.version !== q.version) return;
      const live = await request('question', readArgs(q));
      if (account !== session.connectionId || !currentConnection(live) || current(q.key)?.version !== q.version) return;
      if (!live.matched) return candidates(q, live);
      if (live.status !== state.status) return resolveDifference(q, live);
      // Explicit choice is required to replace a locally pending mark.
      emit({key:q.key,status:live.status,version:q.version,confirmed:true,adopt:true,message:'已同步'});
      observations.set(q.key, live);
      show(q.key, '已同步 · 大观园 #' + live.id);
    })]);
    show(q.key, attempt?.message ? '已存本机 · ' + attempt.message : '已存本机 · 大观园为「' + labels[state.status] + '」', actions);
  }
  function candidates(q, result) {
    const action = () => candidatePicker(q, result);
    show(q.key, '已存本机 · ' + (result.message || '尚未关联大观园题目'), [['匹配题目', action]]);
  }
  function candidatePicker(q, result) {
    const panel = document.createElement('dialog'); panel.className = 'dg-panel';
    panel.setAttribute('aria-label','关联大观园题目');
    const title = document.createElement('h2'); title.textContent = '关联大观园题目';
    panel.append(title);
    for (const entry of result.candidates || []) {
      const source = document.createElement('strong'); source.textContent = '#' + entry.id + ' ' + (entry.source || '');
      const preview = document.createElement('p');
      preview.innerHTML = window.renderPracticeMarkdown(String(entry.stem || '').slice(0,1400));
      panel.append(source, preview, button('关联这道题', () => {
        panel.close();
        enqueue(q.key, async () => {
          const state = await request('link', {key:q.key,id:entry.id,connectionId:session.connectionId});
          const active = current(q.key);
          if (active && state.matched) reconcile(active,state);
        });
      }));
    }
    const label = document.createElement('label'); label.textContent = '输入大观园题目 ID';
    const field = document.createElement('input'); field.type = 'number'; field.min = '1'; label.append(field);
    panel.append(label, button('查找', async () => {
      const id = Number(field.value);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      try {
        const lookup = await request('question',{...readArgs(q),id});
        panel.close();
        if (lookup.matched) reconcile(q,lookup);
        else candidatePicker(q,lookup);
      } catch (e) { field.setCustomValidity(e.message); field.reportValidity(); field.setCustomValidity(''); }
    }), button('取消', () => panel.close()));
    panel.addEventListener('close',()=>panel.remove(),{once:true});
    document.body.append(panel); panel.showModal();
  }
  function reconcile(q, state) {
    if (!state.matched) return candidates(q, state);
    receiveFavorite(q.key,state);
    if (!wire(state.status)) return show(q.key, '大观园返回了未知的掌握状态');
    observations.set(q.key, state);
    const active = current(q.key);
    if (!active || active.version !== q.version) return;
    if (active.pending) {
      const owner = stored(q.key,'mastery')?.sync?.account;
      if (owner && owner !== session.connectionId) {
        show(q.key,'本机标记来自另一条授权连接，请核对后再选择', [
          ['核对标记',()=>resolveDifference(active,state)]
        ]);
        return;
      }
      return resolveDifference(active,state);
    }
    emit({key:q.key,status:state.status,version:q.version,message:'已同步'});
    show(q.key, '已同步 · 大观园 #' + state.id);
  }
  async function read(q) {
    if (!q || !available || !session.connected || Date.now() < cooldown) return;
    const connection = session.connectionId;
    const state = await request('question', readArgs(q));
    if (session.connectionId === connection && (!state.connectionId || state.connectionId === connection)) reconcile(q,state);
  }
  async function write(q, observed, explicit = false) {
    if (!available || !session.canWrite || !session.connected || current(q.key)?.version !== q.version) return;
    if (!currentConnection(observed)) return;
    if (Date.now() < cooldown) return show(q.key, '已存本机 · 大观园限流，稍后可重试',
      [['重试同步',()=>enqueue(q.key,()=>write(q,observed,explicit))]]);
    const connectionId = session.connectionId;
    const attempt = startAttempt(q.key,'mastery',q.version,observed,q.status,explicit);
    show(q.key,'正在同步到大观园…');
    try {
      const result = await request('mark',{key:q.key,id:observed.id,expected:observed.status,status:q.status,connectionId,operationId:attempt.operationId});
      if (connectionId !== session.connectionId || (result.connectionId && result.connectionId !== connectionId)) return;
      if (!result.matched || result.status !== q.status) throw new Error('大观园尚未确认该标记');
      finishAttempt(q.key,'mastery',q.version,observed,q.status,attempt);
      observations.set(q.key,result);
      if (current(q.key)?.version === q.version) synced(q,result);
    } catch (err) {
      if (session.connectionId !== connectionId || current(q.key)?.version !== q.version) return;
      postpone(q.key,'mastery',q.version,err.status === 409);
      finishAttempt(q.key,'mastery',q.version,observed,q.status,attempt,err);
      if (err.status === 409) { await read(q); return; }
      resolveDifference(q,observed);
    }
  }
  window.addEventListener('daguan:open', event => {
    const q = event.detail;
    paint(q.key);
    if (!session.connected) { show(q.key, q.pending ? '已存本机' : '本机进度'); return; }
    enqueue(q.key, () => read(q));
  });
  window.addEventListener('daguan:mark', event => {
    const q = event.detail;
    show(q.key, '已存本机');
    const connection = session.connectionId;
    if (!available || !session.connected) return;
    enqueue(q.key, async () => {
      if (connection !== session.connectionId || current(q.key)?.version !== q.version) return;
      let state = observations.get(q.key);
      if (!state) state = await request('question', readArgs(q));
      if (connection !== session.connectionId || (state.connectionId && state.connectionId !== connection)) return;
      if (!state.id) return candidates(q,state);
      if (!wire(state.status)) return;
      if (state.status === q.status) return synced(q,state);
      if (state.status !== q.previous || !session.canWrite) return resolveDifference(q,state);
      await write(q,state);
    });
  });
  function pendingEdits() {
    const result = [];
    for (const name of Object.keys(localStorage)) {
      const prefix = name.startsWith(markPrefix) ? markPrefix : name.startsWith(favoritePrefix) ? favoritePrefix : null;
      if (!prefix) continue;
      const field = prefix === markPrefix ? 'mastery' : 'favorite', key = name.slice(prefix.length);
      const record = stored(key,field);
      if (record?.pending) result.push({field,key,record});
    }
    return result;
  }
  async function drainEdits(account) {
    if (!session.canWrite) return;
    let budget = 3;
    for (const {field,key,record} of pendingEdits()) {
      const sync = record.sync, revision = record.version || record.revision;
      if (budget <= 0 || account !== session.connectionId || Date.now() < cooldown) break;
      if (!sync?.account || sync.account !== account || sync.blocked || sync.after > Date.now() || pendingOps.has(key)) continue;
      const q = current(key);
      if (!q) continue;
      budget--;
      await enqueue(key, async () => {
        const state = await request('question',readArgs(q));
        const latest = stored(key,field);
        if (!latest?.pending || (latest.version || latest.revision) !== revision || account !== session.connectionId || !currentConnection(state)) return;
        const remote = field === 'mastery' ? state.status : state.favorite;
        const target = field === 'mastery' ? record.status : record.value;
        if (!state.matched || remote !== sync.expected || remote === target || (field === 'favorite' && !canSaveFavorite(state))) {
          postpone(key,field,revision,remote !== target);
          reconcile(q,state);
          return;
        }
        if (field === 'mastery') await write(q,state);
        else await sendFavorite(key,record,state,account);
      }, error => {
        postpone(key,field,revision);
        show(key,'已存本机 · ' + error.message);
      });
    }
  }
  let feedStatus = '', catchupTimer;
  function displaySyncStatus() {
    const box = syncPanel?.querySelector('[data-feed-status]');
    if (!box) return;
    const edits = pendingEdits();
    const held = edits.filter(({record})=>!record.sync?.account || record.sync.account !== session.connectionId || record.sync.blocked);
    box.textContent = [feedStatus, edits.length ? '本机待同步 ' + edits.length + ' 项' : '',
      held.length ? '需在题卡核对：' + [...new Set(held.map(e=>e.key))].join('、') : ''].filter(Boolean).join(' · ');
  }
  async function poll(fresh) {
    await loadSession();
    if (!available || !session.connected) return;
    const account = session.connectionId;
    await drainEdits(account);
    if (account !== session.connectionId) return;
    const focused = window.getOpenPracticeQuestion?.();
    if (focused && !pendingOps.has(focused.key)) enqueue(focused.key,()=>read(focused));
    const connection = session.connectionId;
    const stamp = window.getPracticeVersions?.();
    const favoriteStamp = favoriteSequence;
    try {
      const updates = await request('updates',{connectionId:connection,fresh});
      if (connection !== session.connectionId || updates.connectionId !== connection) return;
      window.dispatchEvent(new CustomEvent('daguan:bank-progress',{detail:{marks:updates.displayMarks || {},more:updates.more}}));
      feedStatus = updates.more ? '正在补齐云端变更' : '已检查云端变更';
      if (updates.unmatched?.length) feedStatus += ' · 待核对的大观园题号：' + updates.unmatched.map(id=>'#'+id).join('、');
      clearTimeout(catchupTimer);
      if (updates.more) catchupTimer = setTimeout(() => refresh(false), 3500);
      for (const item of updates.items || []) {
        const q = current(item.key);
        if (!q || pendingOps.has(item.key) || q.key === focused?.key) continue;
        if ((favoriteChanges.get(item.key) || 0) > favoriteStamp) continue;
        if (stamp && stamp[q.key] !== q.version) continue;
        const state = {...item,connectionId:connection,matched:true};
        // Journal snapshots are for display. Only a fresh per-question read can confirm a pending write.
        if (q.pending || favoriteRecord(q.key).pending) continue;
        if (item.status !== q.status) reconcile(q,state);
        else {
          observations.set(q.key,state);
          receiveFavorite(q.key,state);
        }
      }
    } catch (error) { feedStatus = '云端检查未完成 · ' + error.message; }
    displaySyncStatus();
  }
  async function refresh(fresh) {
    if (document.hidden || !loopback || Date.now() < cooldown) return;
    if (refreshing) {
      if (fresh) foregroundRefreshPending = true;
      return;
    }
    refreshing = true;
    try { await poll(fresh); }
    finally {
      refreshing = false;
      if (foregroundRefreshPending) {
        foregroundRefreshPending = false;
        refresh(true);
      }
    }
  }
  function onForeground() {
    if (document.hidden) return;
    // A single return to the app can fire both visibilitychange and focus.
    clearTimeout(foregroundTimer);
    foregroundTimer = setTimeout(() => refresh(true), 120);
  }
  document.addEventListener('DOMContentLoaded', () => { renderConnect(); onForeground(); });
  document.addEventListener('visibilitychange',onForeground);
  window.addEventListener('focus',onForeground);
  window.addEventListener('online',onForeground);
  setInterval(() => refresh(false),15000);
})();
