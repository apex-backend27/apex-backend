(function () {
  'use strict';
  if (window.__apexNetworkSaverInstalled) return;
  window.__apexNetworkSaverInstalled = true;

  var originalFetch = window.fetch.bind(window);
  var cache = new Map();
  var inFlight = new Map();

  function ttlFor(url) {
    if (/\/api\/verify(?:\?|$)/i.test(url)) return 20000;
    if (/\/api\/admin\/users(?:\?|$)/i.test(url)) return 20000;
    if (/\/api\/plans\/catalog|\/api\/config\//i.test(url)) return 60000;
    if (/\/api\/admin\/notifications|\/api\/user\/login-notice/i.test(url)) return 60000;
    if (/\/api\/tasks\//i.test(url)) return 30000;
    return 15000;
  }

  function isCacheable(input, init) {
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'GET') return false;
    var url = typeof input === 'string' ? input : input && input.url;
    return !!url && /\/api\//i.test(url);
  }

  window.fetch = function (input, init) {
    if (!isCacheable(input, init)) { var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase(); return originalFetch(input, init).then(function (response) { if (method !== 'GET' && response && response.ok) cache.clear(); return response; }); }
    var url = typeof input === 'string' ? input : input.url;
    var key = url;
    var now = Date.now();
    var ttl = ttlFor(url);
    var saved = cache.get(key);
    if (saved && now - saved.at < ttl) {
      return Promise.resolve(new Response(saved.body, { status: saved.status, statusText: saved.statusText, headers: saved.headers }));
    }
    if (inFlight.has(key)) return inFlight.get(key).then(function (x) {
      return new Response(x.body, { status: x.status, statusText: x.statusText, headers: x.headers });
    });

    var request = originalFetch(input, init).then(function (response) {
      if (!response || !response.ok) return response;
      return response.clone().text().then(function (body) {
        var record = { at: Date.now(), body: body, status: response.status, statusText: response.statusText, headers: response.headers };
        cache.set(key, record);
        return response;
      });
    }).finally(function () { inFlight.delete(key); });
    inFlight.set(key, request.then(function (response) {
      return response.clone().text().then(function (body) {
        var savedResponse = cache.get(key);
        return { body: body, status: response.status, statusText: response.statusText, headers: savedResponse ? savedResponse.headers : response.headers };
      });
    }));
    return request;
  };

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    cache.forEach(function (entry, key) {
      if (Date.now() - entry.at > ttlFor(key) * 3) cache.delete(key);
    });
  });
})();
