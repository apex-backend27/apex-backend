(function () {
  'use strict';
  if (window.__apexNetworkSaverInstalled) return;
  window.__apexNetworkSaverInstalled = true;

  var originalFetch = window.fetch.bind(window);
  var memory = new Map();
  var inFlight = new Map();
  var STORAGE_PREFIX = 'apex_api_cache_v2:';
  var MAX_PERSISTED_BYTES = 260000;
  var HIDDEN_MAX_AGE = 300000;

  function token() {
    return localStorage.getItem('apex_token') || sessionStorage.getItem('apex_token') || '';
  }
  function userScope() {
    try {
      var part = token().split('.')[1];
      var data = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
      return String(data.userId || data.id || data.sub || 'anon');
    } catch (_) { return 'anon'; }
  }
  function ttlFor(url) {
    if (/\/api\/verify(?:\?|$)/i.test(url)) return 20000;
    if (/\/api\/plans\/catalog|\/api\/config\//i.test(url)) return 120000;
    if (/\/api\/user\/login-notice/i.test(url)) return 120000;
    if (/\/api\/tasks\//i.test(url)) return 60000;
    if (/\/api\/admin\/users(?:\?|$)/i.test(url)) return 30000;
    if (/\/api\/admin\//i.test(url)) return 20000;
    return 30000;
  }
  function isCacheable(input, init) {
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'GET') return false;
    var url = typeof input === 'string' ? input : input && input.url;
    return !!url && /\/api\//i.test(url);
  }
  function cacheKey(url) {
    try {
      var parsed = new URL(url, window.location.href);
      ['t','ts','_','general','purchase','sync','authority','access'].forEach(function (name) { parsed.searchParams.delete(name); });
      return parsed.toString();
    } catch (_) { return url; }
  }
  function persistable(key) {
    return !/\/api\/(admin\/|verify(?:\?|$))/i.test(key);
  }
  function storageKey(key) { return STORAGE_PREFIX + userScope() + ':' + key; }
  function responseFrom(record) {
    return new Response(record.body, { status: record.status || 200, statusText: record.statusText || 'OK', headers: record.headers || {'Content-Type':'application/json'} });
  }
  function readPersisted(key) {
    if (!persistable(key)) return null;
    try {
      var raw = localStorage.getItem(storageKey(key));
      if (!raw) return null;
      var record = JSON.parse(raw);
      return record && typeof record.body === 'string' ? record : null;
    } catch (_) { return null; }
  }
  function savePersisted(key, record) {
    if (!persistable(key) || record.body.length > MAX_PERSISTED_BYTES) return;
    try { localStorage.setItem(storageKey(key), JSON.stringify(record)); } catch (_) { pruneStorage(); }
  }
  function pruneStorage() {
    try {
      var rows = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf(STORAGE_PREFIX) === 0) rows.push({key:k, at:(JSON.parse(localStorage.getItem(k)||'{}').at||0)});
      }
      rows.sort(function(a,b){return a.at-b.at;});
      rows.slice(0, Math.max(1, rows.length - 8)).forEach(function(x){localStorage.removeItem(x.key);});
    } catch (_) {}
  }
  function clearCache() {
    memory.clear();
    try {
      var prefix = STORAGE_PREFIX + userScope() + ':';
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var k = localStorage.key(i);
        if (k && k.indexOf(prefix) === 0) localStorage.removeItem(k);
      }
    } catch (_) {}
    window.dispatchEvent(new CustomEvent('apex:data-changed'));
  }

  window.fetch = function (input, init) {
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (!isCacheable(input, init)) {
      return originalFetch(input, init).then(function (response) {
        if (method !== 'GET' && response && response.ok) clearCache();
        return response;
      });
    }
    var url = typeof input === 'string' ? input : input.url;
    var key = cacheKey(url);
    var now = Date.now();
    var ttl = ttlFor(url);
    var saved = memory.get(key) || readPersisted(key);
    var age = saved ? now - saved.at : Infinity;
    if (saved && (age < ttl || (document.hidden && age < HIDDEN_MAX_AGE))) {
      memory.set(key, saved);
      return Promise.resolve(responseFrom(saved));
    }
    if (inFlight.has(key)) return inFlight.get(key).then(responseFrom);

    var request = originalFetch(input, init).then(function (response) {
      if (!response || !response.ok) return response;
      return response.clone().text().then(function (body) {
        var record = {at:Date.now(), body:body, status:response.status, statusText:response.statusText, headers:{'Content-Type':response.headers.get('Content-Type') || 'application/json'}};
        memory.set(key, record);
        savePersisted(key, record);
        return response;
      });
    }).finally(function () { inFlight.delete(key); });
    inFlight.set(key, request.then(function (response) {
      return response.clone().text().then(function (body) {
        var current = memory.get(key) || {at:Date.now(),body:body,status:response.status,statusText:response.statusText,headers:{'Content-Type':'application/json'}};
        return current;
      });
    }));
    return request;
  };

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    var now = Date.now();
    memory.forEach(function (entry, key) { if (now - entry.at > ttlFor(key) * 4) memory.delete(key); });
  });
})();
