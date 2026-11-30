import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  AUTH_FAILURE_LIMIT,
  AUTH_FAILURE_WINDOW_MS,
  AuthError,
  looksLikeLiveJwt,
  readBearer,
  resolveAuthContext,
  safeReturnPath,
} from '../worker/src/auth-context.js';
import {
  captureInvitationToken,
  parseProtectedRoute,
  restoreProtectedRoute,
  safeReturnPath as safeBrowserReturnPath,
} from '../backend/js/supabase-auth.js';
import { buildInvitationUrl, mapOwner, parseStaffRoute } from '../backend/js/supabase-staff.js';

/* 偽のアクセストークンは JWT の形（`ヘッダ.中身.署名`・中身は {"exp":4102444800}＝2100年）にしてある。
   Worker は Supabase に問い合わせる前に形と期限を見て、崩れたものを弾く（review R6）。 */

test('readBearer accepts only a non-empty Bearer token', () => {
  assert.equal(readBearer(new Request('https://test.local')), null);
  assert.equal(readBearer(new Request('https://test.local', { headers: { Authorization: 'Basic abc' } })), null);
  assert.equal(readBearer(new Request('https://test.local', { headers: { Authorization: 'Bearer   ' } })), null);
  assert.equal(readBearer(new Request('https://test.local', { headers: { Authorization: 'Bearer e30.eyJleHAiOjQxMDI0NDQ4MDB9.user-jwt' } })), 'e30.eyJleHAiOjQxMDI0NDQ4MDB9.user-jwt');
});

test('safeReturnPath permits only protected internal routes', () => {
  assert.equal(safeReturnPath('/my'), '/my');
  assert.equal(safeReturnPath('/my/pets/40000000-0000-0000-0000-0000000000a1?tab=history'), '/my/pets/40000000-0000-0000-0000-0000000000a1?tab=history');
  assert.equal(safeReturnPath('//evil.example/x'), '/my');
  assert.equal(safeReturnPath('/admin'), '/my');
  assert.equal(safeReturnPath('https://evil.example/my'), '/my');
});

/* スタッフの画面（/edit）も戻り先として保持する。ここを /my だけに戻すと、
   スタッフかつ飼い主のアカウント（D-20260823-06 = マスター自身）が未ログインで
   /edit を開いたとき、ログイン後に飼い主画面へ着いてトリマー画面に戻れなくなる。
   ブラウザ側（supabase-auth.js）と Worker 側（auth-context.js）は同じ契約。 */
test('safeReturnPath keeps the staff route so trimmers land back on /edit', () => {
  for (const fn of [safeReturnPath, safeBrowserReturnPath]) {
    assert.equal(fn('/edit'), '/edit');
    assert.equal(fn('/edit/p/40000000-0000-0000-0000-0000000000a1'), '/edit/p/40000000-0000-0000-0000-0000000000a1');
    assert.equal(fn('/editorial'), '/my', '前方一致で通してはいけない');
    assert.equal(fn('//evil.example/edit'), '/my');
  }
});

test('resolveAuthContext validates the bearer with Supabase Auth', async () => {
  const calls = [];
  const context = await resolveAuthContext(
    new Request('https://test.local/api/session', { headers: { Authorization: 'Bearer e30.eyJleHAiOjQxMDI0NDQ4MDB9.user-jwt' } }),
    { SUPABASE_URL: 'https://project.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'publishable-key' },
    async (url, init) => {
      calls.push({ url, init });
      return Response.json({ id: '20000000-0000-0000-0000-0000000000a1', email: 'owner-a@local.test' });
    },
  );
  assert.equal(context.userId, '20000000-0000-0000-0000-0000000000a1');
  assert.equal(context.accessToken, 'e30.eyJleHAiOjQxMDI0NDQ4MDB9.user-jwt');
  assert.equal(calls[0].url, 'https://project.supabase.co/auth/v1/user');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer e30.eyJleHAiOjQxMDI0NDQ4MDB9.user-jwt');
  assert.equal(calls[0].init.headers.apikey, 'publishable-key');
});

test('resolveAuthContext rejects missing and invalid sessions generically', async () => {
  await assert.rejects(
    () => resolveAuthContext(new Request('https://test.local/api/session'), { SUPABASE_URL: 'https://project.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pk' }),
    (error) => error instanceof AuthError && error.status === 401 && error.message === 'authentication required',
  );
  /* 形の合った鍵を Supabase が断ったとき。中身（internal details）を外へ出さない。 */
  let asked = 0;
  await assert.rejects(
    () => resolveAuthContext(
      new Request('https://test.local/api/session', { headers: { Authorization: 'Bearer e30.eyJleHAiOjQxMDI0NDQ4MDB9.invalid' } }),
      { SUPABASE_URL: 'https://project.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pk' },
      async () => { asked += 1; return new Response('internal details', { status: 401 }); },
    ),
    (error) => error instanceof AuthError && error.status === 401 && !error.message.includes('internal details'),
  );
  assert.equal(asked, 1);
});

/* ██ review R6: Supabase に問い合わせる前の足切り ██
   以前は Bearer を1本残らず `/auth/v1/user` へ回していた。でたらめな鍵を送り続けるだけで、
   1回ごとに Supabase への往復を払わせられた。 */
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const AUTH_ENV = { SUPABASE_URL: 'https://project.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'pk' };

test('R6: 形の崩れた鍵・期限の切れた鍵は Supabase に問い合わせずに 401', async () => {
  const now = Math.floor(Date.now() / 1000);
  const bad = [
    'random-garbage',
    'a.b',
    'a.b.c.d',
    `${b64({ alg: 'HS256' })}.not-json.sig`,
    `${b64({ alg: 'HS256' })}.${b64({ sub: 'x' })}.sig`,
    `${b64({ alg: 'HS256' })}.${b64({ exp: now - 3600 })}.sig`,
    `${b64({ alg: 'HS256' })}.${b64({ exp: now + 3600, pad: 'x'.repeat(9000) })}.sig`,
  ];
  for (const token of bad) {
    assert.equal(looksLikeLiveJwt(token), false, token.slice(0, 40));
    let asked = 0;
    await assert.rejects(
      () => resolveAuthContext(
        new Request('https://test.local/api/session', { headers: { Authorization: `Bearer ${token}` } }),
        AUTH_ENV,
        async () => { asked += 1; return Response.json({ id: '20000000-0000-0000-0000-0000000000a1' }); },
      ),
      (error) => error instanceof AuthError && error.status === 401,
    );
    assert.equal(asked, 0, `Supabase に回してはいけない: ${token.slice(0, 40)}`);
  }
  /* 形が合い期限内なら、今までどおり Supabase が決める（中身はここで信用しない）。 */
  assert.equal(looksLikeLiveJwt(`${b64({ alg: 'HS256' })}.${b64({ exp: now + 3600 })}.sig`), true);
});

test('R6: 同じ IP から認証に失敗し続けたら、Supabase に回さず 429 と Retry-After', async () => {
  const ip = '198.51.100.77';
  const forged = `${b64({ alg: 'HS256' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.forged`;
  let asked = 0;
  const reject = async () => { asked += 1; return new Response('{}', { status: 401 }); };
  const request = (token, from = ip) => new Request('https://test.local/api/session', {
    headers: { Authorization: `Bearer ${token}`, 'CF-Connecting-IP': from },
  });
  for (let i = 0; i < AUTH_FAILURE_LIMIT; i += 1) {
    await assert.rejects(() => resolveAuthContext(request(forged), AUTH_ENV, reject), (error) => error.status === 401);
  }
  assert.equal(asked, AUTH_FAILURE_LIMIT);
  await assert.rejects(
    () => resolveAuthContext(request(forged), AUTH_ENV, reject),
    (error) => error instanceof AuthError && error.status === 429
      && error.retryAfterSeconds > 0 && error.retryAfterSeconds <= AUTH_FAILURE_WINDOW_MS / 1000,
  );
  assert.equal(asked, AUTH_FAILURE_LIMIT, '締め出したあとは Supabase に回さない');
  /* 別の IP は巻き込まない。 */
  const context = await resolveAuthContext(
    request(forged, '198.51.100.78'),
    AUTH_ENV,
    async () => Response.json({ id: '20000000-0000-0000-0000-0000000000a1' }),
  );
  assert.equal(context.userId, '20000000-0000-0000-0000-0000000000a1');
});

test('R6: Supabase 側の不調（5xx）は送り手の失敗として数えない', async () => {
  const ip = '198.51.100.79';
  const token = `${b64({ alg: 'HS256' })}.${b64({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  for (let i = 0; i < AUTH_FAILURE_LIMIT + 5; i += 1) {
    await assert.rejects(
      () => resolveAuthContext(
        new Request('https://test.local/api/session', { headers: { Authorization: `Bearer ${token}`, 'CF-Connecting-IP': ip } }),
        AUTH_ENV,
        async () => new Response('down', { status: 502 }),
      ),
      (error) => error.status === 401,
    );
  }
});

test('browser return path and protected route parser reject external or malformed routes', () => {
  const reportPath = '/my/pets/40000000-0000-0000-0000-0000000000a1/reports/50000000-0000-0000-0000-0000000000a1';
  assert.equal(safeBrowserReturnPath(reportPath), reportPath);
  assert.equal(safeBrowserReturnPath('//evil.example/my'), '/my');
  assert.deepEqual(parseProtectedRoute('/my'), { name: 'pets', petId: null, reportId: null });
  assert.deepEqual(parseProtectedRoute(reportPath), {
    name: 'report',
    petId: '40000000-0000-0000-0000-0000000000a1',
    reportId: '50000000-0000-0000-0000-0000000000a1',
  });
  assert.equal(parseProtectedRoute('/my/pets/not-a-uuid'), null);
});

test('session restoration returns directly to a protected bookmark', async () => {
  const storage = new Map([['post_auth_return', '/my/pets/40000000-0000-0000-0000-0000000000a1']]);
  const result = await restoreProtectedRoute(
    { auth: { getSession: async () => ({ data: { session: { access_token: 'jwt' } }, error: null }) } },
    {
      pathname: '/my',
      search: '',
      storage: {
        getItem: (key) => storage.get(key) || null,
        removeItem: (key) => storage.delete(key),
      },
    },
  );
  assert.deepEqual(result, {
    state: 'signed-in',
    target: '/my/pets/40000000-0000-0000-0000-0000000000a1',
    accessToken: 'jwt',
  });
  assert.equal(storage.has('post_auth_return'), false);
});

test('signed-out bookmark is preserved for Google login', async () => {
  const result = await restoreProtectedRoute(
    { auth: { getSession: async () => ({ data: { session: null }, error: null }) } },
    { pathname: '/my/pets/40000000-0000-0000-0000-0000000000a1', search: '?tab=history', storage: null },
  );
  assert.deepEqual(result, {
    state: 'signed-out',
    returnPath: '/my/pets/40000000-0000-0000-0000-0000000000a1?tab=history',
  });
});

test('staff routes and owner mapping preserve A to X Y Z without adding a selector', () => {
  const owner = mapOwner({
    id: '30000000-0000-0000-0000-0000000000a1',
    name: 'A',
    pets: [
      { id: '40000000-0000-0000-0000-0000000000a1', owner_id: '30000000-0000-0000-0000-0000000000a1', name: 'X', reports: [] },
      { id: '40000000-0000-0000-0000-0000000000a2', owner_id: '30000000-0000-0000-0000-0000000000a1', name: 'Y', reports: [] },
      { id: '40000000-0000-0000-0000-0000000000a3', owner_id: '30000000-0000-0000-0000-0000000000a1', name: 'Z', reports: [] },
    ],
  });
  assert.deepEqual(owner.pets.map((pet) => pet.petName), ['X', 'Y', 'Z']);
  assert.deepEqual(parseStaffRoute('/edit/p/40000000-0000-0000-0000-0000000000a1'), {
    name: 'pet', ownerId: null, petId: '40000000-0000-0000-0000-0000000000a1', reportId: null,
  });
  assert.equal(parseStaffRoute('/edit/p/not-a-pet'), null);
});

test('invitation token moves out of browser history into temporary session storage', () => {
  const stored = new Map();
  let replaced = null;
  const token = 'a'.repeat(64);
  assert.equal(captureInvitationToken(`?invite=${token}&tab=history`, {
    pathname: '/my',
    storage: { setItem: (key, value) => stored.set(key, value) },
    history: { replaceState: (_state, _title, url) => { replaced = url; } },
  }), token);
  assert.equal(stored.get('pending_invitation'), token);
  assert.equal(replaced, '/my?tab=history');

  replaced = null;
  assert.equal(captureInvitationToken('?invite=not-valid', {
    pathname: '/my',
    storage: { setItem: (key, value) => stored.set(key, value) },
    history: { replaceState: (_state, _title, url) => { replaced = url; } },
  }), null);
  assert.equal(replaced, '/my');
});

test('invitation URL is first-registration-only and contains only the raw token', () => {
  const token = 'b'.repeat(64);
  assert.equal(
    buildInvitationUrl('https://dev.example.test/edit', token),
    `https://dev.example.test/my?invite=${token}`,
  );
  assert.throws(() => buildInvitationUrl('https://dev.example.test', 'short'));
});

/* ここから下は src/my.html（飼い主のマイページ）の結線検査。
   フックが1つでも欠けると bootProtectedPortal() は無反応になるか、
   loginButton.onclick で落ちる。実際に data-portal="customer" が消えていて
   ポータルが一度も起動していなかった期間がある（統合 plan のリスク#3）。
   Supabase 未有効化のため実機では確かめられないので、静的に押さえる。 */

const portalHtml = fs.readFileSync(new URL('../src/my.html', import.meta.url), 'utf8');
const authSource = fs.readFileSync(new URL('../backend/js/supabase-auth.js', import.meta.url), 'utf8');
const bootSource = authSource.slice(
  authSource.indexOf('export async function bootProtectedPortal'),
  authSource.indexOf('async function bootLoginPage'),
);

/** 属性名がそのまま出現しているか。`data-portal` が `data-portal-status` に当たらないようにする。 */
function hasAttribute(html, name) {
  return new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(html);
}

test('my.html carries every DOM hook bootProtectedPortal looks up', () => {
  assert.ok(bootSource.length > 0, 'bootProtectedPortal の本文を切り出せていない');
  const hooks = [...bootSource.matchAll(/document\.querySelector\('\[([\w-]+)\]'\)/g)].map((m) => m[1]);
  assert.deepEqual(
    hooks,
    /* 落としたもの2つ:
       - `data-staff-link`（兼務者にだけ出したトリマー画面への入口）——`D-20260904-66`
         で1アカウント＝1役割になり、スタッフ権限を持つ人はここへ来なくなった
       - `data-login-panel` / `data-google-login`（自前のログイン）——**入口を1つに
         した**（`D-20260905-67`）。押せば本当にログインが始まる画面だったので、
         これは飾りではなく2つ目の入口だった。未ログインの人は入口へ送る */
    ['data-portal-status', 'data-portal-content', 'data-sign-out'],
  );
  for (const hook of hooks) {
    assert.ok(hasAttribute(portalHtml, hook), `src/my.html に ${hook} が無い`);
  }
});

test('my.html declares the portal flavor bootProtectedPortal branches on', () => {
  const [, flavor] = authSource.match(/document\.body\?\.dataset\.portal === '([\w-]+)'/);
  assert.equal(flavor, 'customer');
  assert.match(portalHtml, new RegExp(`<body[^>]*\\sdata-portal="${flavor}"`));
});

/* 置き場所は F1 で `src/js/` → `backend/js/` へ移った（6685df5）。
   見ている中身は移設前と同じ——**vendor が先・portal は type="module"**。
   `createAuthClient` は `vendor?.createClient` を使うので、順序が逆だと必ず落ちる。 */
test('my.html loads the Supabase vendor before the portal module', () => {
  const vendorAt = portalHtml.indexOf('src="/backend/js/supabase-vendor.js"');
  const moduleAt = portalHtml.indexOf('src="/backend/js/supabase-auth.js"');
  assert.ok(vendorAt >= 0, 'vendor を読んでいない。createAuthClient が vendor?.createClient で必ず落ちる');
  assert.ok(moduleAt >= 0, 'supabase-auth.js を読んでいない。ポータルが起動しない');
  assert.ok(vendorAt < moduleAt, 'vendor は supabase-auth.js より前に置くこと');
  assert.match(portalHtml, /<script type="module" src="\/backend\/js\/supabase-auth\.js"><\/script>/);
});

test('my.html hides the content and the sign-out until boot decides', () => {
  /* `data-login-panel` は器ごと外した（入口は `/` の1つだけ・`D-20260905-67`）。 */
  for (const hook of ['data-portal-content', 'data-sign-out']) {
    assert.match(
      portalHtml,
      new RegExp(`${hook}[^>]*\\shidden`),
      `${hook} が初期表示で出ている。ログイン前の飼い主に中身の枠が見えてしまう`,
    );
  }
});

/* D-10: 飼い主に見せる画面に見本・デモ・既定文を出さない（F-14 / F-15）。
   my.html は 2026-08-21 まで、架空の犬・架空の日付・他所の犬の写真が入った
   静的モックだった。カルテの中身は renderReport() が実データから作る。 */
test('my.html ships no sample report content of its own', () => {
  assert.doesNotMatch(portalHtml, /<img\b/, 'カルテ画像を静的に埋めている');
  assert.doesNotMatch(portalHtml, /\/assets\/(photo|guide)-/, '見本写真を参照している');
  assert.doesNotMatch(portalHtml, /20\d\d[.\-/]\d\d[.\-/]\d\d/, '架空の来店日が埋まっている');
  assert.doesNotMatch(portalHtml, /\d+(\.\d+)?\s*kg/i, '架空の体重が埋まっている');
});

/* ══════════════════════════════════════════════════════════════
   ここに在った 12件を、この復元では**戻していない**（削っていい、ではない）

   `6685df5`「古いUIをはがし、正しいUIだけにする」が、この検査が見張っていた
   実体そのものを消した——`src/js/publish-client-ponchi.js` / `ponchi-app.js` /
   `ponchi-engine.js`。**無いものは検査できない**ので、戻すと即座に ENOENT で落ちる。

   **失われた知見のうち、いま効くもの2つを引き継ぎ先に置いた:**

   1. **`img.src`（プロパティ）を読んではいけない。** `<img src="">` の状態で
      プロパティを読むと、ブラウザは空文字ではなく**現在のページURL**を返す。
      使わなかった写真スロット全部にページURLが入り、飼い主に壊れた画像が届く。
      → いま同じ形が `backend/js/magazine-view.js:322`（`img.src = has ? src : ''`）に
        在る。`docs/deferred.md` #16 に登録済み。**⑥を結線する前に直す。**

   2. **削除の順序**（`beforeDelete()` が `method: 'DELETE'` より**前**にあること・
      その間に `.catch(` を挟まないこと・削除導線3つ全部に片付けが付いていること）。
      → いま `scripts/guard/delete-order.mjs` が引き継いでいる。ただし現状は
        **同じファイルに片付けの呼び出しが在るか**しか見ておらず、**順序までは見ていない**
        （`docs/ops/solved-F3.md` #2 の「限界」に記載）。ここに在った版のほうが強い。
        ④の削除導線を書くときに、順序と `.catch` の検査まで引き上げること。

   残りは、はがした UI の内部仕様（写真の縮小・下書きの離脱確認・deleting の再試行導線）で、
   作り直すときに `git show 6685df5^:test/supabase-auth.test.mjs` から読み直す。
   ══════════════════════════════════════════════════════════════ */


/* ══════════════════════════════════════════════════════════════
   スタッフかつ飼い主のアカウントが、トリマー画面へ行けなかった（D-20260824-37）

   `memberships > 0 && ownerLinks === 0` のときだけ /edit へ自動で飛ばす作りで、
   **両方持っている人**（D-20260823-06 でそう決めた本番のマスター自身）は
   /my に留まる。ところが / にも /my にも /edit へのリンクが1つも無く、
   URL を手打ちしない限り仕事を始められなかった。
   ══════════════════════════════════════════════════════════════ */
/* **振り分けは「スタッフ権限を持つか / 持たないか」の1本**
   （マスター判断 2026-09-04・`D-20260904-66`「レアケースだから想定する必要なし。
     別のアカウントを発行するから仕組みとして用意しない」）。

   前はここが「スタッフかつ飼い主なら `/my` に留めて入口を出す」を要求していた。
   その救済が在ったせいで**着く先が人によって変わり**、しかも `/edit` には
   ログアウトが無かったので、そこに着いた人は**別のアカウントに切り替えられなかった**
   （2026-09-04・実機で再現）。条件を1つに減らす。 */
test('ログイン後の振り分けは、スタッフ権限の有無だけで決まる', () => {
  const auto = bootSource.indexOf("location.replace('/edit')");
  assert.ok(auto > 0, 'スタッフを作業画面へ送る分岐が無い');
  const guard = bootSource.slice(bootSource.lastIndexOf('if (', auto), auto);
  assert.match(guard, /memberships \|\| \[\]\)\.length > 0/, 'スタッフ判定になっていない');
  assert.doesNotMatch(guard, /ownerLinks/,
    '飼い主かどうかを条件に混ぜている（着く先が人によって変わる・D-20260904-66）');
});

test('兼務アカウントの救済（/my にトリマー画面への入口）は残っていない', () => {
  /* **土台**: 本文を読めていなければ、以下の「無いこと」は何も見ていない。 */
  assert.ok(bootSource.length > 0, 'bootProtectedPortal の本文を切り出せていない');
  assert.doesNotMatch(bootSource, /data-staff-link/,
    '救済が残っている（`D-20260904-66` で仕組みごと無くした）');
  assert.doesNotMatch(portalHtml, /data-staff-link/, 'src/my.html に器が残っている');
});

/* **作業画面（`/edit`）から出られること。**
   ログアウトが無かったので、`/edit` に着いた人は `/` に戻っても
   `location.replace('/edit')` で送り返され、**ログイン画面に永久に戻れなかった**。
   マスターの「スタッフ用→ログインできない」「Home に戻るとその後ログインできない」の
   両方がこれ（2026-09-04・実機で再現）。 */
test('作業画面にログアウトが在り、押すと入口へ戻す', () => {
  const staffSource = fs.readFileSync(new URL('../backend/js/supabase-staff.js', import.meta.url), 'utf8');
  assert.match(staffSource, /\[data-sign-out\]/, 'スタッフ画面がログアウトを探していない');
  assert.match(staffSource, /signOut\.hidden = false/, 'ログアウトを出していない');
  assert.match(staffSource, /auth\.signOut\(\)/, '押しても実際にサインアウトしない');
  const editHtml = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(editHtml, /data-sign-out/, 'src/index.html にログアウトの器が無い');
});

/* **押しても何も起きない入口を、作業画面に置かない。**
   `/edit` には「01 ログイン」タブと screen-1 が残っており、「Google でログイン」まで
   見えるのに `bootLoginPage()` は `__ENTRY__` が無いと起動しないので**配線されて
   いなかった**（実測: 押す前後で URL が変わらない）。 */
/* **入口の道具は、隠すのではなく配る前に落とす。**
   ここは長く「画面側が実行時に隠していること」を見ていたが、
   **起動が途中で 401 に当たると隠す処理まで進まず、死んだログイン画面が復活した**
   ——マスターが最初に報告した画面そのもの（2026-09-05・サブ検証で実機再現）。
   マスター指示「ふさぐというか、削除しろよ」に従い、Worker が配る時点で落とす形にした。
   **見る対象が「隠しているか」から「配っていないか」に変わった。** */
test('作業画面に配る HTML から、入口の道具を落としている', () => {
  const workerSource = fs.readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
  assert.match(workerSource, /function stripEntryMarkup\(/, '落とす仕組みが無い');
  assert.match(workerSource, /stripEntryMarkup\(templateHtml\)/,
    '作業画面を組み立てるときに使っていない');
  /* **画面側で隠す形に戻していないこと。** 戻すと同じ穴が開く。 */
  const staffSource = fs.readFileSync(new URL('../backend/js/supabase-staff.js', import.meta.url), 'utf8');
  assert.doesNotMatch(staffSource, /querySelectorAll\('\[data-entry-only\]'\)/,
    '実行時に隠す形に戻っている（起動が失敗すると復活する）');
  /* 落とす目印が、器の側に付いていること。 */
  const editHtml = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(editHtml, /data-step="1"[^>]*data-entry-only|data-entry-only[^>]*data-step="1"/,
    '「01 ログイン」タブに入口専用の印が付いていない');
  assert.match(editHtml, /class="btn-home"[^>]*data-entry-only/,
    'HOME に入口専用の印が付いていない（押すと白紙になる）');
});

test('検査用の fixture に「スタッフかつ飼い主」が居る', async () => {
  const seed = fs.readFileSync(new URL('../supabase/seed.sql', import.meta.url), 'utf8');
  const stack = fs.readFileSync(new URL('../scripts/lib/local-stack.mjs', import.meta.url), 'utf8');
  /* この組み合わせの fixture が無かったので、検査5本すべてが穴を素通りした。 */
  assert.match(seed, /staff-owner@local\.test/, 'seed にスタッフかつ飼い主のアカウントが無い');
  assert.match(stack, /staffOwnerEmail/, 'FIXTURE から参照できない');
  const userId = '20000000-0000-0000-0000-0000000000c1';
  assert.ok(
    new RegExp(`shop_memberships[\\s\\S]*${userId}`).test(seed),
    'そのアカウントがスタッフになっていない',
  );
  assert.ok(
    new RegExp(`owner_users[\\s\\S]*${userId}`).test(seed),
    'そのアカウントが飼い主になっていない',
  );
});

/* **ログイン直後に1回だけ断られても、Google へ戻さない。**（マスター報告 2026-11-30「最初、2回グーグルログインになる」）
   本番の記録: Google から戻った2秒後、Supabase は同じ通行証を `/auth/v1/user` では通したのに、
   データベースの窓口（`/rest/v1/owner_users`）は 401 で断った。画面はそれを「ログイン切れ」と見て
   ログアウトさせ、入口へ返していた——2回目の Google ログインはそこから来る。
   通行証を取り直して1回だけやり直す。取り直せない（本当にログアウトしている）ときは今までどおり。 */
test('fetchSession: 401 のときは通行証を取り直して1回だけやり直す', async () => {
  const { fetchSession } = await import('../backend/js/supabase-auth.js');
  let token = 'first-token';
  let refreshed = 0;
  const supabase = {
    auth: {
      getSession: async () => ({ data: { session: { access_token: token } }, error: null }),
      refreshSession: async () => { refreshed += 1; token = 'second-token'; return { data: {}, error: null }; },
    },
  };
  const seen = [];
  const fetchImpl = async (path, options) => {
    const auth = new Headers(options.headers).get('Authorization');
    seen.push(auth);
    return new Response('{}', { status: auth === 'Bearer first-token' ? 401 : 200 });
  };
  const response = await fetchSession(supabase, fetchImpl);
  assert.equal(response.status, 200);
  assert.equal(refreshed, 1);
  assert.deepEqual(seen, ['Bearer first-token', 'Bearer second-token']);
});

test('fetchSession: 取り直せないとき（本当にログアウト）は 401 のまま返し、やり直さない', async () => {
  const { fetchSession } = await import('../backend/js/supabase-auth.js');
  const supabase = {
    auth: {
      getSession: async () => ({ data: { session: { access_token: 'gone' } }, error: null }),
      refreshSession: async () => ({ data: {}, error: new Error('refresh_token_not_found') }),
    },
  };
  let calls = 0;
  const response = await fetchSession(supabase, async () => { calls += 1; return new Response('{}', { status: 401 }); });
  assert.equal(response.status, 401);
  assert.equal(calls, 1);
});
