'use strict';
// Accounts: device accounts, guests, legacy data, and cloud accounts against
// a small in-memory stand-in for the Supabase Auth and REST endpoints.
const assert = require('assert');
const { webcrypto } = require('crypto');
const ACC = require('../web/accounts.js');
const C = require('../web/coach.js');

function memoryStorage(seed) {
  const map = new Map(Object.entries(seed || {}));
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    keys: () => [...map.keys()],
    map
  };
}
const rejects = (promise, code, label) => promise.then(
  () => assert.fail(label + ': expected a rejection'),
  e => assert.strictEqual(e.code, code, label + ': ' + e.message));

/* ---------- fake Supabase ---------- */
function fakeSupabase(options) {
  options = options || {};
  const users = new Map(), profiles = new Map(), tokens = new Map(), log = [], recoveries = [];
  let clock = 1700000000000, counter = 0;
  const issue = user => {
    const access = 'access-' + (++counter), refresh = 'refresh-' + counter;
    tokens.set(access, { user: user.id, expires: clock + 3600e3 });
    tokens.set(refresh, { user: user.id, refresh: true });
    return { access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(clock / 1000) + 3600,
      user: { id: user.id, email: user.email, user_metadata: { username: user.username } } };
  };
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve(body === undefined ? '' : JSON.stringify(body)) });
  const who = headers => {
    const t = tokens.get(String(headers.Authorization || '').replace(/^Bearer /, ''));
    return t && !t.refresh && t.expires > clock ? t.user : null;
  };
  function fetch(url, init) {
    if (options.offline) return Promise.reject(new TypeError('Failed to fetch'));
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : null, path = u.pathname + u.search;
    log.push(init.method + ' ' + path);
    assert.strictEqual(init.headers.apikey, 'anon-key', 'every request carries the public key');
    if (path === '/rest/v1/rpc/username_available') {
      return Promise.resolve(reply(200, ![...profiles.values()].some(p => p.username.toLowerCase() === body.name.toLowerCase())));
    }
    if (path === '/auth/v1/signup') {
      if ([...users.values()].some(x => x.email === body.email)) return Promise.resolve(reply(422, { code: 422, error_code: 'user_already_exists', msg: 'User already registered' }));
      if (body.password.length < 6) return Promise.resolve(reply(422, { msg: 'Password should be at least 6 characters.' }));
      const user = { id: 'uuid-' + (users.size + 1), email: body.email, password: body.password, username: body.data.username, confirmed: !options.confirmEmail };
      users.set(user.id, user);
      // The schema's trigger creates the profile row.
      profiles.set(user.id, { id: user.id, username: user.username, data: {}, is_admin: false, updated_at: null });
      if (options.confirmEmail) return Promise.resolve(reply(200, { id: user.id, email: user.email, user_metadata: { username: user.username } }));
      return Promise.resolve(reply(200, issue(user)));
    }
    if (path === '/auth/v1/token?grant_type=password') {
      const user = [...users.values()].find(x => x.email === body.email && x.password === body.password);
      if (!user) return Promise.resolve(reply(400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }));
      if (!user.confirmed) return Promise.resolve(reply(400, { error_code: 'email_not_confirmed', msg: 'Email not confirmed' }));
      return Promise.resolve(reply(200, issue(user)));
    }
    if (path === '/auth/v1/token?grant_type=refresh_token') {
      const t = tokens.get(body.refresh_token);
      if (!t || !t.refresh) return Promise.resolve(reply(400, { msg: 'Invalid Refresh Token: Refresh Token Not Found' }));
      tokens.delete(body.refresh_token);
      return Promise.resolve(reply(200, issue(users.get(t.user))));
    }
    if (path === '/auth/v1/logout') return Promise.resolve(reply(204));
    if (path === '/auth/v1/recover') { recoveries.push(body.email); return Promise.resolve(reply(200, {})); }
    if (path === '/auth/v1/user') {
      const uid = who(init.headers);
      if (!uid) return Promise.resolve(reply(401, { msg: 'invalid JWT' }));
      const user = users.get(uid);
      if (init.method === 'PUT') { if (body.password) user.password = body.password; }
      return Promise.resolve(reply(200, { id: user.id, email: user.email, user_metadata: { username: user.username } }));
    }
    const m = path.match(/^\/rest\/v1\/profiles\?(.*)$/);
    if (m) {
      const uid = who(init.headers);
      if (!uid) return Promise.resolve(reply(401, { message: 'JWT expired' }));
      const id = new URLSearchParams(m[1]).get('id').replace(/^eq\./, '');
      if (id !== uid) return Promise.resolve(reply(200, [])); // row-level security hides other rows
      const row = profiles.get(id);
      if (init.method === 'GET') return Promise.resolve(reply(200, row ? [row] : []));
      if (init.method === 'PATCH') {
        assert(!('is_admin' in body), 'the client never writes is_admin');
        Object.assign(row, body);
        return Promise.resolve(reply(204));
      }
    }
    return Promise.resolve(reply(404, { message: 'no route ' + path }));
  }
  // What a confirmation or recovery email link carries back to the site.
  function emailLink(email, type) {
    const user = [...users.values()].find(x => x.email === email);
    user.confirmed = true;
    const t = issue(user);
    return '#access_token=' + t.access_token + '&expires_at=' + t.expires_at + '&expires_in=3600&refresh_token=' + t.refresh_token + '&token_type=bearer&type=' + type;
  }
  return { fetch, users, profiles, log, recoveries, emailLink, advance: ms => { clock += ms; }, now: () => clock, setOffline: v => { options.offline = v; } };
}

async function deviceAccounts() {
  const legacyProfile = Object.assign(C.newProfile(), { rating: 1111, games: 4 });
  const storage = memoryStorage({
    'arbiter.profile.v1': JSON.stringify(legacyProfile),
    'arbiter.games.v1': JSON.stringify([{ id: 'g1', moves: ['e2e4'], date: 1 }]),
    'arbiter.settings.v1': JSON.stringify({ theme: 'ocean' })
  });
  const acc = ACC.create({ storage, crypto: webcrypto, config: {} });
  assert.strictEqual(acc.mode, 'device');
  assert.strictEqual(await acc.restore(), null, 'no saved session');
  assert.deepStrictEqual(acc.legacySummary(), { rating: 1111, ratedGames: 4, games: 1 });

  await rejects(acc.signUp({ username: 'ab', password: 'secret1' }), 'invalid', 'short username');
  await rejects(acc.signUp({ username: 'bad name', password: 'secret1' }), 'invalid', 'space in username');
  await rejects(acc.signUp({ username: 'logan', password: '123' }), 'invalid', 'short password');

  const logan = await acc.signUp({ username: 'Logan', password: 'secret1', keepExisting: true });
  assert.strictEqual(logan.username, 'Logan');
  assert.strictEqual(logan.kind, 'device');
  assert.strictEqual(acc.load('profile', null).rating, 1111, 'legacy rating moved into the account');
  assert.strictEqual(acc.load('games', []).length, 1);
  assert.strictEqual(storage.getItem('arbiter.profile.v1'), null, 'legacy copy removed');
  assert.strictEqual(storage.getItem('arbiter.settings.v1'), JSON.stringify({ theme: 'ocean' }), 'settings stay per browser');
  assert.strictEqual(acc.legacySummary(), null);
  // The password is not stored, only a salted hash.
  const stored = storage.getItem('arbiter.accounts.v1');
  assert(!stored.includes('secret1'));
  assert(JSON.parse(stored).users.logan.hash.length >= 40);

  acc.save('setup', { bot: 'viktor' });
  await acc.signOut();
  assert.strictEqual(acc.user(), null);
  assert.strictEqual(acc.load('profile', 'none'), 'none', 'nothing is readable when signed out');
  await rejects(acc.signIn({ login: 'logan', password: 'nope123' }), 'credentials', 'wrong password');
  await rejects(acc.signIn({ login: 'nobody', password: 'secret1' }), 'unknown', 'unknown user');
  await rejects(acc.signUp({ username: 'LOGAN', password: 'another1' }), 'taken', 'usernames are case-insensitive');

  const second = await acc.signUp({ username: 'Sam', password: 'hunter22', keepExisting: true });
  assert.strictEqual(acc.load('profile', null), null, 'a new account starts empty');
  assert.notStrictEqual(second.id, logan.id);
  acc.save('profile', C.newProfile());

  const again = await acc.signIn({ login: 'LOGAN', password: 'secret1' });
  assert.strictEqual(again.id, logan.id, 'sign-in is case-insensitive');
  assert.strictEqual(acc.load('profile', null).rating, 1111, 'accounts keep separate data');
  assert.deepStrictEqual(acc.load('setup', null), { bot: 'viktor' });
  assert.deepStrictEqual(acc.deviceUsernames().sort(), ['Logan', 'Sam']);

  // A new page load resumes the session.
  const reopened = ACC.create({ storage, crypto: webcrypto, config: {} });
  assert.strictEqual((await reopened.restore()).username, 'Logan');
  assert.strictEqual(reopened.load('profile', null).rating, 1111);

  // Guests keep data in memory only and are not resumed.
  reopened.signInGuest();
  reopened.save('profile', Object.assign(C.newProfile(), { rating: 1500 }));
  assert.strictEqual(reopened.load('profile', null).rating, 1500);
  assert(!storage.keys().some(k => k.includes('guest')), 'guest data never reaches storage');
  assert.strictEqual(await ACC.create({ storage, crypto: webcrypto, config: {} }).restore(), null);

  // Without Web Crypto, device accounts refuse instead of storing weak hashes.
  const noCrypto = ACC.create({ storage: memoryStorage(), crypto: null, config: {} });
  await rejects(noCrypto.signUp({ username: 'Pat', password: 'secret1' }), 'crypto', 'no Web Crypto');
}

async function cloudAccounts() {
  const server = fakeSupabase();
  const storage = memoryStorage({ 'arbiter.profile.v1': JSON.stringify(Object.assign(C.newProfile(), { rating: 1200, games: 12 })) });
  const config = { supabaseUrl: 'https://example.supabase.co/', supabaseKey: 'anon-key' };
  const make = () => ACC.create({ storage, crypto: webcrypto, fetch: server.fetch, config, now: server.now });
  const acc = make();
  assert.strictEqual(acc.mode, 'cloud');
  assert.strictEqual(await acc.restore(), null);
  await rejects(acc.signUp({ username: 'Logan', email: 'not-an-email', password: 'secret1' }), 'invalid', 'email checked');

  const user = await acc.signUp({ username: 'Logan', email: 'logan@example.com', password: 'secret1', keepExisting: true });
  assert.strictEqual(user.kind, 'cloud');
  assert.strictEqual(user.username, 'Logan');
  assert.strictEqual(acc.load('profile', null).rating, 1200, 'legacy data kept locally');
  assert(server.log.includes('POST /rest/v1/rpc/username_available'));

  const pushed = await acc.push({ version: 1, profile: acc.load('profile', null), games: [] });
  assert.strictEqual(pushed, true);
  assert.strictEqual(server.profiles.get(user.id).data.profile.rating, 1200);

  // Same username, different email: refused before an auth user is created.
  const other = make();
  await rejects(other.signUp({ username: 'logan', email: 'x@example.com', password: 'secret1' }), 'taken', 'username taken');
  await rejects(other.signUp({ username: 'Logan2', email: 'logan@example.com', password: 'secret1' }), 'taken', 'email taken');
  await rejects(other.signIn({ login: 'logan@example.com', password: 'wrong12' }), 'credentials', 'wrong password');

  // Another device signs in and pulls the same data.
  const storage2 = memoryStorage();
  const phone = ACC.create({ storage: storage2, crypto: webcrypto, fetch: server.fetch, config, now: server.now });
  await phone.signIn({ login: 'logan@example.com', password: 'secret1' });
  const remote = await phone.pull();
  assert.strictEqual(remote.username, 'Logan');
  assert.strictEqual(remote.data.profile.rating, 1200);
  assert.strictEqual(remote.admin, false);

  // Tokens refresh after they expire; the session survives a reload.
  server.advance(2 * 3600e3);
  const reopened = ACC.create({ storage: storage2, crypto: webcrypto, fetch: server.fetch, config, now: server.now });
  assert.strictEqual((await reopened.restore()).username, 'Logan');
  assert(server.log.filter(l => l.startsWith('POST /auth/v1/token?grant_type=refresh_token')).length >= 1);
  assert.strictEqual((await reopened.pull()).data.profile.rating, 1200);

  // Offline: a saved session is kept, and errors say what happened.
  server.advance(2 * 3600e3);
  server.setOffline(true);
  const offline = ACC.create({ storage: storage2, crypto: webcrypto, fetch: server.fetch, config, now: server.now });
  assert.strictEqual((await offline.restore()).username, 'Logan', 'offline keeps the local session');
  await rejects(offline.pull(), 'network', 'offline pull');
  server.setOffline(false);

  // A refresh token the server no longer knows ends the session.
  const revoked = ACC.create({ storage: memoryStorage({ 'arbiter.session.v1': JSON.stringify({ kind: 'cloud', id: user.id, username: 'Logan', access: 'x', refresh: 'gone', expires: 0 }) }),
    crypto: webcrypto, fetch: server.fetch, config, now: server.now });
  assert.strictEqual(await revoked.restore(), null);

  await reopened.signOut();
  assert.strictEqual(reopened.user(), null);
  assert(server.log.includes('POST /auth/v1/logout'));

  // Projects that require email confirmation.
  const confirming = fakeSupabase({ confirmEmail: true });
  const c = ACC.create({ storage: memoryStorage(), crypto: webcrypto, fetch: confirming.fetch, config, now: confirming.now });
  assert.deepStrictEqual(await c.signUp({ username: 'Jo', email: 'jo@example.com', password: 'secret1' }).catch(e => e.code), 'invalid', 'username too short');
  assert.deepStrictEqual(await c.signUp({ username: 'Joanne', email: 'jo@example.com', password: 'secret1' }), { confirm: true, email: 'jo@example.com' });
  assert.strictEqual(c.user(), null);
  await rejects(c.signIn({ login: 'jo@example.com', password: 'secret1' }), 'confirm', 'unconfirmed email');

  // The confirmation link signs the player in and finishes the takeover they asked for.
  const linkStorage = memoryStorage({ 'arbiter.profile.v1': JSON.stringify(Object.assign(C.newProfile(), { rating: 1333, games: 2 })) });
  const signup = ACC.create({ storage: linkStorage, crypto: webcrypto, fetch: confirming.fetch, config, now: confirming.now });
  assert.deepStrictEqual(await signup.signUp({ username: 'Riley', email: 'riley@example.com', password: 'secret1', keepExisting: true }), { confirm: true, email: 'riley@example.com' });
  assert.strictEqual(signup.load('profile', null), null, 'nothing taken over before confirming');
  const landing = ACC.create({ storage: linkStorage, crypto: webcrypto, fetch: confirming.fetch, config, now: confirming.now,
    urlHash: confirming.emailLink('riley@example.com', 'signup') });
  const riley = await landing.restore();
  assert.strictEqual(riley.username, 'Riley');
  assert.deepStrictEqual(landing.linkInfo(), { type: 'signup' });
  assert.strictEqual(landing.load('profile', null).rating, 1333, 'takeover finished after the email link');
  assert.strictEqual(linkStorage.getItem('arbiter.profile.v1'), null);
  // ...and the session is remembered for the next visit.
  assert.strictEqual((await ACC.create({ storage: linkStorage, crypto: webcrypto, fetch: confirming.fetch, config, now: confirming.now }).restore()).username, 'Riley');

  // An expired link explains itself and falls back to the saved session.
  const expired = ACC.create({ storage: memoryStorage(), crypto: webcrypto, fetch: confirming.fetch, config, now: confirming.now,
    urlHash: '#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired' });
  assert.strictEqual(await expired.restore(), null);
  assert(/expired/.test(expired.linkInfo().error));

  // Forgotten password: request an email, follow the link, choose a new password.
  await rejects(landing.requestPasswordReset('nope'), 'invalid', 'reset needs an email');
  assert.strictEqual(await landing.requestPasswordReset('riley@example.com'), true);
  assert.deepStrictEqual(confirming.recoveries, ['riley@example.com']);
  const recovering = ACC.create({ storage: memoryStorage(), crypto: webcrypto, fetch: confirming.fetch, config, now: confirming.now,
    urlHash: confirming.emailLink('riley@example.com', 'recovery') });
  await recovering.restore();
  assert.deepStrictEqual(recovering.linkInfo(), { type: 'recovery' });
  await rejects(recovering.updatePassword('123'), 'invalid', 'new password too short');
  assert.strictEqual(await recovering.updatePassword('brandnew1'), true);
  await rejects(c.signIn({ login: 'riley@example.com', password: 'secret1' }), 'credentials', 'old password no longer works');
  assert.strictEqual((await c.signIn({ login: 'riley@example.com', password: 'brandnew1' })).username, 'Riley');
  await rejects(ACC.create({ storage: memoryStorage(), crypto: webcrypto, config: {} }).requestPasswordReset('a@b.co'), 'unsupported', 'device accounts');

  // A device session is not resumed by a cloud-configured page, and vice versa.
  const mixed = memoryStorage({ 'arbiter.session.v1': JSON.stringify({ kind: 'device', id: 'd1', username: 'X' }) });
  assert.strictEqual(await ACC.create({ storage: mixed, crypto: webcrypto, fetch: server.fetch, config, now: server.now }).restore(), null);
}

function merging() {
  const local = { profile: Object.assign(C.newProfile(), { games: 3, rating: 1050 }), games: [{ id: 'a', date: 3, moves: [], review: { complete: true } }, { id: 'b', date: 1, moves: [] }] };
  const remote = { profile: Object.assign(C.newProfile(), { games: 5, rating: 980 }), games: [{ id: 'a', date: 3, moves: [], review: { complete: false } }, { id: 'c', date: 2, moves: [] }, { id: 'bad' }] };
  const merged = ACC.mergeData(local, remote, C.validProfile, 40);
  assert.strictEqual(merged.profile.rating, 980, 'the copy with more rated games wins');
  assert.deepStrictEqual(merged.games.map(g => g.id), ['a', 'c', 'b'], 'union by id, newest first, invalid entries dropped');
  assert.strictEqual(merged.games[0].review.complete, true, 'the local record is preferred');
  const kept = ACC.mergeData(local, { profile: Object.assign(C.newProfile(), { games: 3 }), games: [] }, C.validProfile, 1);
  assert.strictEqual(kept.profile.rating, 1050, 'ties keep the local profile');
  assert.strictEqual(kept.games.length, 1, 'limit applies');
  assert.strictEqual(ACC.mergeData(local, null, C.validProfile).profile, local.profile);
}

(async () => {
  await deviceAccounts();
  await cloudAccounts();
  merging();
  console.log('ok accounts: device and guest sessions, legacy data, cloud sign-in, sync and merging');
})().catch(e => { console.error(e); process.exit(1); });
