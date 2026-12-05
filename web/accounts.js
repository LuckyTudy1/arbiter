/* Arbiter accounts: sign-up, sign-in and storage kept per account.
 *
 * One interface, two back ends:
 *   device  Accounts live in this browser's localStorage, with passwords
 *           stored as salted PBKDF2-SHA-256 hashes. No server is needed, but
 *           an account exists only in the browser that created it.
 *   cloud   Supabase Auth plus a `profiles` table (supabase/schema.sql), used
 *           when ArbiterConfig has a project URL and public key. The rating and
 *           game list sync across devices; the browser keeps a local copy.
 * A guest session keeps its data in memory only.
 *
 * No DOM access: the app supplies storage, fetch and Web Crypto, which lets
 * the Node tests run this file with fakes. */
(function (root) {
  'use strict';

  var USERNAME = /^[A-Za-z0-9_-]{3,20}$/;
  var EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var MIN_PASSWORD = 6;
  var ITERATIONS = 150000;
  // Per-player data keys, and where they lived before accounts existed.
  var LEGACY = { profile: 'arbiter.profile.v1', games: 'arbiter.games.v1', setup: 'arbiter.setup.v1', current: 'arbiter.current.v1' };
  var ACCOUNTS_KEY = 'arbiter.accounts.v1', SESSION_KEY = 'arbiter.session.v1', PENDING_KEY = 'arbiter.pendingTakeover.v1';

  function AccountError(message, code) {
    var e = new Error(message);
    e.code = code || 'error';
    return e;
  }

  function validateUsername(name) {
    if (!name) return 'Choose a username.';
    if (!USERNAME.test(name)) return 'Usernames are 3–20 letters, numbers, - or _.';
    return null;
  }
  function validatePassword(pw) {
    if (!pw || pw.length < MIN_PASSWORD) return 'Passwords need at least ' + MIN_PASSWORD + ' characters.';
    return null;
  }
  function validateEmail(email) {
    if (!email || !EMAIL.test(email)) return 'Enter a valid email address.';
    return null;
  }

  function toBase64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return (typeof btoa === 'function' ? btoa(s) : Buffer.from(s, 'binary').toString('base64'));
  }
  function randomId(cryptoApi, bytes) {
    var a = new Uint8Array(bytes || 12);
    cryptoApi.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function parseFragment(hash) {
    var out = {};
    String(hash).replace(/^#/, '').split('&').forEach(function (pair) {
      if (!pair) return;
      var i = pair.indexOf('='), key = i < 0 ? pair : pair.slice(0, i), value = i < 0 ? '' : pair.slice(i + 1);
      try { out[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' ')); } catch (e) { /* ignore malformed pairs */ }
    });
    return out;
  }

  function create(opts) {
    var storage = opts.storage, cryptoApi = opts.crypto, fetchFn = opts.fetch, config = opts.config || {};
    var now = opts.now || function () { return Date.now(); };
    // Links in Supabase emails (confirm sign-up, reset password) return to the
    // site with the session, or an error, in the URL fragment.
    var linkParams = parseFragment(opts.urlHash || '');
    var linkInfo = null;
    var cloud = !!(config.supabaseUrl && config.supabaseKey);
    var base = cloud ? String(config.supabaseUrl).replace(/\/+$/, '') : '';
    var session = null;   // { kind: 'device'|'cloud'|'guest', id, username, email?, admin?, access?, refresh?, expires? }
    var memory = {};      // guest data

    function read(key, fallback) {
      try { var v = storage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
    }
    function write(key, value) {
      try { if (value === null || value === undefined) storage.removeItem(key); else storage.setItem(key, JSON.stringify(value)); return true; }
      catch (e) { return false; }
    }

    /* ---------- per-account data ---------- */
    function userKey(name) { return 'arbiter.u.' + session.id + '.' + name; }
    function load(name, fallback) {
      if (!session) return fallback;
      if (session.kind === 'guest') return Object.prototype.hasOwnProperty.call(memory, name) ? JSON.parse(memory[name]) : fallback;
      return read(userKey(name), fallback);
    }
    function save(name, value) {
      if (!session) return false;
      if (session.kind === 'guest') { if (value === null || value === undefined) delete memory[name]; else memory[name] = JSON.stringify(value); return true; }
      return write(userKey(name), value);
    }

    // Data saved before accounts existed, which the first account can keep.
    function legacySummary() {
      var profile = read(LEGACY.profile, null), games = read(LEGACY.games, null);
      var count = Array.isArray(games) ? games.length : 0;
      if (!(profile && profile.games > 0) && !count) return null;
      return { rating: profile ? profile.rating : null, ratedGames: profile ? profile.games : 0, games: count };
    }
    function adoptLegacy() {
      Object.keys(LEGACY).forEach(function (name) {
        var value = read(LEGACY[name], null);
        if (value !== null) save(name, value);
        write(LEGACY[name], null);
      });
    }

    function publicUser() {
      if (!session) return null;
      return { kind: session.kind, id: session.id, username: session.username, email: session.email || null, admin: !!session.admin };
    }
    function remember() {
      if (session && session.kind !== 'guest') write(SESSION_KEY, session);
      else write(SESSION_KEY, null);
    }

    /* ---------- device accounts ---------- */
    function hashPassword(password, saltBytes, iterations) {
      var enc = new TextEncoder();
      return cryptoApi.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']).then(function (key) {
        return cryptoApi.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: iterations }, key, 256);
      }).then(function (bits) { return toBase64(new Uint8Array(bits)); });
    }
    function fromBase64(text) {
      var s = typeof atob === 'function' ? atob(text) : Buffer.from(text, 'base64').toString('binary');
      var out = new Uint8Array(s.length);
      for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return out;
    }
    function deviceAccounts() {
      var all = read(ACCOUNTS_KEY, null);
      return all && all.version === 1 && all.users ? all : { version: 1, users: {} };
    }
    function cryptoReady() {
      if (!cryptoApi || !cryptoApi.subtle || typeof TextEncoder === 'undefined')
        return Promise.reject(AccountError('This browser cannot create secure accounts here. Open the site over https.', 'crypto'));
      return Promise.resolve();
    }
    function deviceSignUp(form) {
      var err = validateUsername(form.username) || validatePassword(form.password);
      if (err) return Promise.reject(AccountError(err, 'invalid'));
      return cryptoReady().then(function () {
        var all = deviceAccounts(), lower = form.username.toLowerCase();
        if (all.users[lower]) throw AccountError('That username is taken on this device.', 'taken');
        var salt = new Uint8Array(16);
        cryptoApi.getRandomValues(salt);
        return hashPassword(form.password, salt, ITERATIONS).then(function (hash) {
          var record = { id: 'd' + randomId(cryptoApi, 9), username: form.username, salt: toBase64(salt), hash: hash, iterations: ITERATIONS, created: now() };
          all = deviceAccounts();
          if (all.users[lower]) throw AccountError('That username is taken on this device.', 'taken');
          all.users[lower] = record;
          if (!write(ACCOUNTS_KEY, all)) throw AccountError('This browser would not save the account. Is storage full or blocked?', 'storage');
          session = { kind: 'device', id: record.id, username: record.username };
          if (form.keepExisting) adoptLegacy();
          remember();
          return publicUser();
        });
      });
    }
    function deviceSignIn(form) {
      var name = String(form.login || '').trim();
      if (!name || !form.password) return Promise.reject(AccountError('Enter your username and password.', 'invalid'));
      return cryptoReady().then(function () {
        var record = deviceAccounts().users[name.toLowerCase()];
        if (!record) throw AccountError('No account with that username on this device.', 'unknown');
        return hashPassword(form.password, fromBase64(record.salt), record.iterations || ITERATIONS).then(function (hash) {
          if (hash !== record.hash) throw AccountError('Wrong password.', 'credentials');
          session = { kind: 'device', id: record.id, username: record.username };
          remember();
          return publicUser();
        });
      });
    }
    function deviceUsernames() {
      var users = deviceAccounts().users;
      return Object.keys(users).map(function (k) { return users[k].username; });
    }

    /* ---------- cloud accounts (Supabase) ---------- */
    function friendly(data, status) {
      var raw = data && (data.error_description || data.msg || data.message || data.error) || '';
      var text = String(raw);
      if (/invalid login credentials/i.test(text)) return AccountError('Wrong email or password.', 'credentials');
      if (/already registered|already exists/i.test(text)) return AccountError('An account with that email already exists. Try signing in.', 'taken');
      if (/email not confirmed/i.test(text)) return AccountError('Confirm your email first: open the link we sent you, then sign in.', 'confirm');
      if (/rate limit|too many/i.test(text) || status === 429) return AccountError('Too many attempts. Wait a minute and try again.', 'rate');
      if (/username/i.test(text) && /taken|duplicate|unique/i.test(text)) return AccountError('That username is taken.', 'taken');
      if (/database error saving new user/i.test(text)) return AccountError('That username is taken.', 'taken');
      if (/password/i.test(text)) return AccountError(text, 'invalid');
      return AccountError(text || ('The account server answered ' + status + '.'), 'server');
    }
    function request(path, init) {
      init = init || {};
      // A signed-in request carries the player's token. Anonymous requests send
      // the project key, and also as a bearer token when it is a legacy JWT
      // "anon" key; newer "publishable" keys go in the apikey header only.
      var headers = { apikey: config.supabaseKey, 'Content-Type': 'application/json' };
      if (init.token) headers.Authorization = 'Bearer ' + init.token;
      else if (/^eyJ/.test(config.supabaseKey)) headers.Authorization = 'Bearer ' + config.supabaseKey;
      Object.keys(init.headers || {}).forEach(function (k) { headers[k] = init.headers[k]; });
      return Promise.resolve().then(function () {
        return fetchFn(base + path, { method: init.method || 'GET', headers: headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
      }).then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { data = { message: text }; }
          if (!res.ok) throw friendly(data, res.status);
          return data;
        });
      }, function () { throw AccountError('Could not reach the account server. Check your connection.', 'network'); });
    }
    function takeSession(tokens) {
      var user = tokens.user || {}, meta = user.user_metadata || {};
      session = {
        kind: 'cloud', id: user.id, email: user.email || null, username: meta.username || (user.email || 'player').split('@')[0],
        access: tokens.access_token, refresh: tokens.refresh_token,
        expires: tokens.expires_at ? tokens.expires_at * 1000 : now() + (tokens.expires_in || 3600) * 1000, admin: false
      };
      remember();
    }
    function token() {
      if (!session || session.kind !== 'cloud') return Promise.reject(AccountError('Not signed in to a cloud account.', 'signed-out'));
      if (session.expires - now() > 60000) return Promise.resolve(session.access);
      return request('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refresh } }).then(function (tokens) {
        var keep = { username: session.username, admin: session.admin };
        takeSession(tokens);
        session.username = keep.username || session.username; session.admin = keep.admin;
        remember();
        return session.access;
      }, function (e) {
        if (e.code !== 'network') { session = null; remember(); }
        throw e;
      });
    }
    function cloudSignUp(form) {
      var err = validateUsername(form.username) || validateEmail(form.email) || validatePassword(form.password);
      if (err) return Promise.reject(AccountError(err, 'invalid'));
      return request('/rest/v1/rpc/username_available', { method: 'POST', body: { name: form.username } }).then(function (free) {
        if (free === false) throw AccountError('That username is taken.', 'taken');
        return request('/auth/v1/signup', { method: 'POST', body: { email: form.email, password: form.password, data: { username: form.username } } });
      }).then(function (res) {
        if (!res || !res.access_token) {
          // Finish the takeover when the player comes back from the email link.
          if (form.keepExisting) write(PENDING_KEY, { email: form.email.toLowerCase() });
          return { confirm: true, email: form.email };
        }
        takeSession(res);
        session.username = form.username;
        if (form.keepExisting) adoptLegacy();
        remember();
        return publicUser();
      });
    }
    function cloudSignIn(form) {
      var email = String(form.login || '').trim();
      if (validateEmail(email) || !form.password) return Promise.reject(AccountError('Enter your email and password.', 'invalid'));
      return request('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: email, password: form.password } }).then(function (tokens) {
        takeSession(tokens);
        return publicUser();
      });
    }
    // The account's stored data: { username, admin, data: { profile, games }, updated }.
    function pull() {
      if (!session || session.kind !== 'cloud') return Promise.resolve(null);
      var id = session.id;
      return token().then(function (t) {
        return request('/rest/v1/profiles?select=username,data,is_admin,updated_at&id=eq.' + encodeURIComponent(id), { token: t });
      }).then(function (rows) {
        var row = Array.isArray(rows) ? rows[0] : null;
        if (!row || !session || session.id !== id) return null;
        session.username = row.username || session.username;
        session.admin = !!row.is_admin;
        remember();
        return { username: row.username, admin: !!row.is_admin, data: row.data || {}, updated: row.updated_at || null };
      });
    }
    function push(data) {
      if (!session || session.kind !== 'cloud') return Promise.resolve(false);
      var id = session.id;
      return token().then(function (t) {
        return request('/rest/v1/profiles?id=eq.' + encodeURIComponent(id), { method: 'PATCH', token: t, headers: { Prefer: 'return=minimal' },
          body: { data: data, updated_at: new Date(now()).toISOString() } });
      }).then(function () { return true; });
    }
    // A session handed over in an email link: look up its user, then keep it.
    function linkSession() {
      if (linkParams.error || linkParams.error_description) {
        linkInfo = { error: /expired|invalid/i.test(linkParams.error_code + ' ' + linkParams.error_description)
          ? 'That link has expired or was already used. Sign in, or ask for a new one.' : String(linkParams.error_description || linkParams.error) };
        return Promise.resolve(null);
      }
      if (!linkParams.access_token || !linkParams.refresh_token) return Promise.resolve(null);
      var type = linkParams.type || 'link';
      return request('/auth/v1/user', { token: linkParams.access_token }).then(function (user) {
        takeSession({ access_token: linkParams.access_token, refresh_token: linkParams.refresh_token, expires_at: +linkParams.expires_at || 0,
          expires_in: +linkParams.expires_in || 3600, user: user });
        linkInfo = { type: type };
        var pending = read(PENDING_KEY, null);
        if (pending && session.email && pending.email === session.email.toLowerCase()) { adoptLegacy(); write(PENDING_KEY, null); }
        return publicUser();
      }, function () {
        linkInfo = { error: 'That link has expired or was already used. Sign in, or ask for a new one.' };
        return null;
      });
    }
    function requestPasswordReset(email) {
      email = String(email || '').trim();
      if (validateEmail(email)) return Promise.reject(AccountError('Enter the email address you signed up with.', 'invalid'));
      return request('/auth/v1/recover', { method: 'POST', body: { email: email } }).then(function () { return true; });
    }
    function updatePassword(password) {
      var err = validatePassword(password);
      if (err) return Promise.reject(AccountError(err, 'invalid'));
      return token().then(function (t) {
        return request('/auth/v1/user', { method: 'PUT', token: t, body: { password: password } });
      }).then(function () { return true; });
    }
    function cloudSignOut() {
      var t = session && session.kind === 'cloud' ? session.access : null;
      session = null; remember();
      if (!t) return Promise.resolve();
      return request('/auth/v1/logout', { method: 'POST', token: t }).catch(function () {});
    }

    // Resume the session saved in this browser, if any.
    function restoreSaved() {
      var saved = read(SESSION_KEY, null);
      if (!saved || !saved.id || (saved.kind !== 'device' && saved.kind !== 'cloud') || (saved.kind === 'cloud') !== cloud) { write(SESSION_KEY, null); return Promise.resolve(null); }
      if (saved.kind === 'device') {
        var exists = Object.keys(deviceAccounts().users).some(function (k) { return deviceAccounts().users[k].id === saved.id; });
        if (!exists) { write(SESSION_KEY, null); return Promise.resolve(null); }
        session = { kind: 'device', id: saved.id, username: saved.username };
        return Promise.resolve(publicUser());
      }
      session = saved;
      return token().then(publicUser, function (e) {
        // Offline: keep using the local copy until the server is reachable.
        if (e.code === 'network' && session) return publicUser();
        session = null; remember();
        return null;
      });
    }

    /* ---------- public interface ---------- */
    return {
      mode: cloud ? 'cloud' : 'device',
      user: publicUser,
      // Resume a session from an email link or from this browser, if any.
      restore: function () {
        if (cloud && (linkParams.access_token || linkParams.error || linkParams.error_description)) {
          return linkSession().then(function (user) { return user || restoreSaved(); });
        }
        return restoreSaved();
      },
      // What an email link did on this page load: { type } or { error }, else null.
      linkInfo: function () { return linkInfo; },
      requestPasswordReset: function (email) { return cloud ? requestPasswordReset(email) : Promise.reject(AccountError('Only cloud accounts can reset a password by email.', 'unsupported')); },
      updatePassword: function (password) { return cloud ? updatePassword(password) : Promise.reject(AccountError('Only cloud accounts can change a password here.', 'unsupported')); },
      signUp: function (form) { return cloud ? cloudSignUp(form) : deviceSignUp(form); },
      signIn: function (form) { return cloud ? cloudSignIn(form) : deviceSignIn(form); },
      signInGuest: function () { session = { kind: 'guest', id: 'guest', username: 'Guest' }; memory = {}; remember(); return publicUser(); },
      signOut: function () {
        if (session && session.kind === 'cloud') return cloudSignOut();
        session = null; memory = {}; remember();
        return Promise.resolve();
      },
      load: load,
      save: save,
      legacySummary: legacySummary,
      deviceUsernames: deviceUsernames,
      pull: pull,
      push: push
    };
  }

  // Combine this browser's copy of an account with the server's copy.
  // The profile with more rated games wins (ties keep the local one); games
  // are merged by id, newest first, preferring the local record, which may
  // hold a full review.
  function mergeData(local, remote, validProfile, limit) {
    var out = { profile: local.profile, games: (local.games || []).slice() };
    if (remote && remote.profile && validProfile(remote.profile) && (!validProfile(local.profile) || remote.profile.games > local.profile.games)) out.profile = remote.profile;
    var seen = {};
    out.games.forEach(function (g) { seen[g.id] = true; });
    ((remote && remote.games) || []).forEach(function (g) { if (g && g.id && !seen[g.id] && Array.isArray(g.moves)) { seen[g.id] = true; out.games.push(g); } });
    out.games.sort(function (a, b) { return (b.date || 0) - (a.date || 0); });
    out.games = out.games.slice(0, limit || 40);
    return out;
  }

  var api = { create: create, mergeData: mergeData, validateUsername: validateUsername, validatePassword: validatePassword,
    validateEmail: validateEmail, LEGACY: LEGACY, MIN_PASSWORD: MIN_PASSWORD };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ArbiterAccounts = api;
})(typeof self !== 'undefined' ? self : this);
