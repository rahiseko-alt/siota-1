import { authorizedFetch, createAuthClient, fetchSession } from './supabase-auth.js';
import {
  hydrateAssetReferences,
  removeUnregisteredAssets,
  replaceDataUrlAssets,
  uploadReportAssets,
} from './supabase-storage.js';
import { renderMagazine } from './magazine-view.js';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const STAFF_ROUTES = [
  { name: 'owners', pattern: /^\/edit\/?$/i },
  { name: 'owner', pattern: new RegExp(`^/edit/o/(${UUID})/?$`, 'i') },
  { name: 'pet', pattern: new RegExp(`^/edit/p/(${UUID})/?$`, 'i') },
  { name: 'report', pattern: new RegExp(`^/edit/p/(${UUID})/(${UUID})/?$`, 'i') },
];
let activeMembership = null;
let activeObjectUrls = [];

/* いま画面を移ろうとしているか。移動中に打ち切られた通信を「故障」と
   取り違えて人を驚かせないための印（`boot()` の失敗表示で使う）。 */
let leavingPage = false;
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('pagehide', () => { leavingPage = true; });
  globalThis.addEventListener('beforeunload', () => { leavingPage = true; });
}

export function parseStaffRoute(pathname) {
  for (const route of STAFF_ROUTES) {
    const match = pathname.match(route.pattern);
    if (!match) continue;
    return {
      name: route.name,
      ownerId: route.name === 'owner' ? match[1] : null,
      petId: route.name === 'pet' || route.name === 'report' ? match[1] : null,
      reportId: match[2] || null,
    };
  }
  return null;
}

function reportMonth(report) {
  return {
    monthKey: String(report.report_date || '').slice(0, 7),
    reportId: report.id,
    date: report.report_date,
    status: report.status,
  };
}

export function mapPet(pet) {
  return {
    id: pet.id,
    slug: pet.id,
    petName: pet.name,
    /* 犬種（`N-48`）。/api/pets（listPetsWithOwner）だけが返す。無ければ空。 */
    breed: pet.breed || '',
    ownerId: pet.owner_id,
    ownerSlug: pet.owner_id,
    /* /api/pets（listPetsWithOwner）が owners(name) を embed しているときだけ入る。
       PostgREST は多対一の embed をオブジェクトで返す（配列ではない）。 */
    ownerName: (pet.owners && pet.owners.name) || undefined,
    template: pet.template,
    months: (pet.reports || []).map(reportMonth),
    /* 「次回のおすすめご来店時期」のこの犬だけの上書き（マスター指示 2026-08-29・
       D-20260829-58）。null = 上書き無し（店舗の既定日数を使う）。 */
    revisitDaysOverride: pet.revisit_days_override ?? null,
  };
}

export function mapOwner(owner) {
  return {
    id: owner.id,
    ownerSlug: owner.id,
    ownerName: owner.name,
    petCount: Array.isArray(owner.pets) ? owner.pets.length : undefined,
    pets: (owner.pets || []).map(mapPet),
  };
}

export function buildInvitationUrl(origin, token) {
  if (!/^[0-9a-f]{64}$/i.test(token || '')) throw new TypeError('invalid invitation token');
  return `${new URL(origin).origin}/my?invite=${encodeURIComponent(token.toLowerCase())}`;
}

async function readJson(client, path, options) {
  const response = await authorizedFetch(client, path, options);
  if (!response.ok) {
    const error = new Error(response.status === 401 ? 'authentication required' : 'not available');
    error.status = response.status;
    /* Worker は失敗の理由を `{ error: "…" }` で返しているのに、ここで捨てていたため
       呼び出し側は「何かに失敗した」しか分からなかった。トリマーに原因を出すには
       status だけでは足りない（429 と 413 と HEIC はどれも「公開失敗」になる）ので、
       本文も載せて渡す。表示に使うかどうかは呼び出し側が決める。 */
    try {
      const body = await response.clone().json();
      if (body && typeof body.error === 'string') error.reason = body.error;
    } catch (_) { /* 本文が JSON でないことは失敗時に普通に起きる。status だけで進む */ }
    throw error;
  }
  return response.json();
}

function ensureDialogStyles() {
  if (document.getElementById('supabase-management-styles')) return;
  const style = document.createElement('style');
  style.id = 'supabase-management-styles';
  style.textContent = '.supabase-dialog{max-width:560px;width:calc(100% - 32px);border:0;border-radius:20px;padding:24px;box-shadow:0 20px 70px rgba(50,30,70,.28);font-family:inherit}.supabase-dialog::backdrop{background:rgba(30,20,40,.45)}.supabase-dialog img{display:block;max-width:320px;width:100%;margin:16px auto}.supabase-dialog input[type="text"]{box-sizing:border-box;width:100%;padding:10px}.supabase-dialog-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}.supabase-dialog button{padding:10px 14px;border-radius:10px;border:1px solid #c9b8dc;background:#fff;cursor:pointer}.supabase-dialog button[data-primary]{background:#72518c;color:#fff}.supabase-staff-row{display:grid;grid-template-columns:1fr auto auto auto;gap:8px;align-items:center;padding:10px 0;border-bottom:1px solid #eee}.supabase-staff-row code{overflow:hidden;text-overflow:ellipsis}';
  document.head.append(style);
}

function newDialog(title) {
  ensureDialogStyles();
  const dialog = document.createElement('dialog');
  dialog.className = 'supabase-dialog';
  const heading = document.createElement('h2');
  heading.textContent = title;
  dialog.append(heading);
  document.body.append(dialog);
  return dialog;
}

function appendCloseButton(dialog, actions) {
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '閉じる';
  close.onclick = () => {
    dialog.querySelectorAll('input').forEach((input) => { input.value = ''; });
    dialog.close();
    dialog.remove();
  };
  actions.append(close);
}

async function createInvitationArtifact(body) {
  const response = await globalThis.TrimmerStaffApi.request('/api/invitations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const invitation = response.invitation;
  const url = buildInvitationUrl(location.origin, invitation.token);
  const qrDataUrl = await globalThis.TrimmerSupabaseVendor.QRCode.toDataURL(url, {
    errorCorrectionLevel: 'M', width: 320, margin: 2,
  });
  return { ...invitation, url, qrDataUrl };
}

async function showInvitationDialog(body, label) {
  const artifact = await createInvitationArtifact(body);
  const dialog = newDialog(`${label}の初回登録`);
  const explanation = document.createElement('p');
  /* **「新しく出すと前のが使えなくなる」ことを、渡す前に言う**
     （マスター指示 2026-09-13・放置リスト `#61`）。以前は何枚出しても全部有効で、
     渡し間違えた古いQRが生き続けていた。いまは新しく出した時点で前のが無効になる
     （`create_invitation` が入れる直前に取り消す）。 */
  explanation.textContent = '初回登録用です。有効期限24時間・1回のみ使用できます。'
    + '新しく発行すると、前のQR・URLは使えなくなります。'
    + '毎日の閲覧には、登録後の「マイカルテ」をブックマークしてください。';
  const expiry = document.createElement('p');
  expiry.textContent = `有効期限: ${new Date(artifact.expiresAt).toLocaleString('ja-JP')}`;
  const qr = document.createElement('img');
  qr.src = artifact.qrDataUrl;
  qr.alt = `${label}の初回登録QRコード`;
  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.readOnly = true;
  urlInput.value = artifact.url;
  urlInput.setAttribute('aria-label', '初回登録URL');
  const status = document.createElement('p');
  const actions = document.createElement('div');
  actions.className = 'supabase-dialog-actions';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.dataset.primary = 'true';
  copy.textContent = 'URLをコピー';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(artifact.url);
      status.textContent = 'コピーしました。';
    } catch {
      urlInput.focus();
      urlInput.select();
      status.textContent = 'URLを選択しました。端末のコピー操作をご利用ください。';
    }
  };
  const revoke = document.createElement('button');
  revoke.type = 'button';
  revoke.textContent = 'この招待を取消';
  revoke.onclick = async () => {
    revoke.disabled = true;
    try {
      await globalThis.TrimmerStaffApi.request(`/api/invitations/${encodeURIComponent(artifact.id)}/revoke`, {
        method: 'POST',
      });
      urlInput.value = '';
      qr.removeAttribute('src');
      status.textContent = '招待を取り消しました。このQRとURLは使用できません。';
      copy.disabled = true;
    } catch {
      revoke.disabled = false;
      status.textContent = '取消に失敗しました。もう一度お試しください。';
    }
  };
  actions.append(copy, revoke);
  appendCloseButton(dialog, actions);
  dialog.append(explanation, expiry, qr, urlInput, status, actions);
  /* 飼い主招待のときだけ、いま紐付いているアカウントを出す。
     招待リンクは**最初にクリックした Google アカウント**に結び付くので、
     誤送信・転送で第三者が先に開くと、その人が飼い主のカルテを永久に読める。
     外す手段がアプリのどこにも無く、復旧は飼い主ごと削除しかなかった
     ——それは犬もカルテも写真も道連れにする（D-20260824-30 の 9）。 */
  if (body.invitationType === 'owner' && body.ownerId) {
    dialog.append(await buildOwnerLinkSection(body.ownerId, label));
  }
  dialog.showModal();
}

/**
 * buildOwnerLinkSection(ownerId, label)
 * 「このカルテを見られるアカウント」と、その解除ボタン。
 * 解除された相手はその瞬間から /my で何も見られなくなる（RLS が link を要求する）。
 */
async function buildOwnerLinkSection(ownerId, label) {
  const section = document.createElement('div');
  section.className = 'supabase-owner-links';
  const heading = document.createElement('h3');
  heading.textContent = 'このカルテを見られるアカウント';
  section.append(heading);

  let links = [];
  try {
    const response = await globalThis.TrimmerStaffApi.request(`/api/owners/${encodeURIComponent(ownerId)}/links`);
    links = response.links || [];
  } catch {
    const failed = document.createElement('p');
    failed.textContent = '紐付きを読み取れませんでした。';
    section.append(failed);
    return section;
  }

  if (links.length === 0) {
    const none = document.createElement('p');
    none.textContent = 'まだ誰も登録していません。上のQR・URLを渡してください。';
    section.append(none);
    return section;
  }

  for (const link of links) {
    const row = document.createElement('div');
    row.className = 'supabase-staff-row';
    const who = document.createElement('code');
    who.textContent = link.user_id;
    const since = document.createElement('span');
    since.textContent = link.created_at ? new Date(link.created_at).toLocaleDateString('ja-JP') : '';
    const cut = document.createElement('button');
    cut.type = 'button';
    cut.textContent = '解除';
    cut.onclick = async () => {
      if (!globalThis.confirm(
        `${label} 様のカルテを、このアカウントから見られないようにします。\n`
        + '間違えて別の人が登録してしまったときに使ってください。\n\nよろしいですか？',
      )) return;
      cut.disabled = true;
      try {
        await globalThis.TrimmerStaffApi.request(
          `/api/owners/${encodeURIComponent(ownerId)}/links/${encodeURIComponent(link.user_id)}/revoke`,
          { method: 'POST' },
        );
        row.replaceChildren(Object.assign(document.createElement('span'), {
          textContent: '解除しました。このアカウントからは見られません。',
        }));
      } catch {
        cut.disabled = false;
        globalThis.alert('解除できませんでした。もう一度お試しください。');
      }
    };
    row.append(who, since, cut);
    section.append(row);
  }
  return section;
}


async function bootStaffPortal(PonchiApp) {
  const client = await createAuthClient();
  globalThis.TrimmerAuth = {
    client,
    setSession: (session) => client.auth.setSession(session),
  };
  globalThis.TrimmerStaffApi = {
    request: (path, options) => readJson(client, path, options),
  };

  const { data, error } = await client.auth.getSession();
  if (error || !data.session) {
    /* **入口は `/` の1本**（マスター指示 2026-09-04「そもそも管理者と顧客の入口を
       分けるな。認証で振り分ける経路にしろ」）。ここは長らく `/my`（飼い主の画面）へ
       送っていたが、**スタッフが自分の画面の URL を開いて飼い主の画面に着く**のは
       役割と食い違う。戻り先は積んであるので、ログインすれば元の URL に戻る。 */
    sessionStorage.setItem('post_auth_return', location.pathname + location.search);
    location.replace('/');
    return;
  }
  /* 1回だけ断られても入口へ戻さない（`fetchSession`・マスター報告 2026-11-30「最初、2回グーグルログインになる」）。 */
  const sessionResponse = await fetchSession(client);
  if (!sessionResponse.ok) {
    const failed = new Error(sessionResponse.status === 401 ? 'authentication required' : 'not available');
    failed.status = sessionResponse.status;
    throw failed;
  }
  const session = await sessionResponse.json();
  if ((session.memberships || []).length === 0) {
    /* スタッフ権限が無い人は飼い主の画面へ。

       **役割で行き先を決める場所は3つある**（数え落とすと、次に触る人が
       3つ目を開かない・サブ検証 2026-09-04 の指摘）:
         1. `backend/js/supabase-auth.js`  ログイン直後の振り分け（`/` と `/my`）
         2. ここ                            スタッフ権限が無い人を `/my` へ
         3. `backend/js/supabase-admin.js`  お店の人でない人を `/my` へ
       判定はすべて `memberships` の有無だけで揃える（`D-20260904-66`）。
       `worker/src/index.js` は**意図的に見ない**（器を配るだけの経路に認可を
       書くと、二重に判定する場所ができて食い違う）。 */
    location.replace('/my');
    return;
  }
  activeMembership = (session.memberships || [])[0] || null;

  /* 入口の道具（`01 ログイン` タブ・`HOME`・`screen-1`）は、**Worker が配る時点で
     落としている**（`worker/src/index.js` の `stripEntryMarkup`）。
     ここで実行時に隠していたが、**起動の途中で 401 に当たると隠す処理まで進めず、
     死んだログイン画面が復活した**——マスターが最初に報告した画面そのもの。
     文書に無ければ、どの失敗経路でも復活しない。 */

  /* **ログアウトを出す。** これが無かったので、`/edit` に着いた人は
     別のアカウントに切り替える手段が1つも無かった（`/` に戻っても送り返される）。
     押したら入口へ戻す——次に来る人は、そこからログインし直せる。 */
  const signOut = document.querySelector('[data-sign-out]');
  if (signOut) {
    signOut.hidden = false;
    signOut.onclick = async () => {
      try { await client.auth.signOut(); } catch { /* 消せなくても入口へは戻す */ }
      location.replace('/');
    };
  }

  /* **お店の人には全員、管理画面への入口を出す**（マスター判断 2026-09-06・`D-20260906-68`
     「管理者とスタッフは同一で良い」）。以前は `role === 'admin'` の人にだけ出していたが、
     その区別は DB ごと削除した。ここへ来るのはスタッフ権限を持つ人だけ（上で振り分け済み）。 */
  const adminLink = document.querySelector('[data-admin-link]');
  if (adminLink) adminLink.hidden = false;

  const route = parseStaffRoute(location.pathname);
  if (!route) {
    location.replace('/edit');
    return;
  }
  if (route.name === 'owners') {
    /* /edit — 犬を直接一覧する（F2）。「飼い主を選ぶ」層を挟まない。 */
    const body = await readJson(client, '/api/pets');
    PonchiApp.show('owner', { petListFlat: (body.pets || []).map(mapPet) });
    return;
  }
  if (route.name === 'owner') {
    const body = await readJson(client, `/api/owners/${encodeURIComponent(route.ownerId)}`);
    PonchiApp.show('owner', { owner: mapOwner(body.owner) });
    return;
  }

  const petBody = await readJson(client, `/api/pets/${encodeURIComponent(route.petId)}`);
  const pet = mapPet(petBody.pet);
  globalThis.__REPORT_CONTEXT__ = Object.freeze({
    petId: pet.id,
    ownerId: pet.ownerId,
    petName: pet.petName,
  });
  if (route.name === 'pet') {
    /* 使用オプション（マスター指示・2026-08-31で復活）を④カルテ作成に出すため、
       店舗の一覧を先読みしておく。読めなくても犬の画面自体は出す
       ——欄が空（選べるオプション無し）になるだけにする。

       **ただし「読めなかった」と「1件も登録が無い」を同じ空にしない。**
       以前は `.catch(() => null)` で失敗を丸ごと握り潰していたため、401 でも
       409（2店舗に所属していて店舗を1つに決められない）でも 502 でも、画面は
       どれも「帯が消えた④」になり、**どこを直せばよいか誰にも分からなかった**。
       実際この形で5セッション原因を外し続けている。失敗したことだけは持ち回り、
       トリマーの画面に出す（`D-2`「保存しましたと出たのに保存できていない」の型）。 */
    let shopBody = null;
    let shopUnavailable = null;
    try {
      shopBody = await readJson(client, '/api/shop');
    } catch (error) {
      shopUnavailable = error.status === 409
        ? 'この端末のアカウントが複数の店舗に所属しているため、店舗を1つに決められません。'
        : `店舗の設定を読み込めませんでした（${error.status || '通信できません'}）。`;
    }
    PonchiApp.show('archive', {
      ...pet,
      shopGroomingOptions: (shopBody && shopBody.shop && shopBody.shop.grooming_options) || [],
      shopOptionsUnavailable: shopUnavailable,
    });
    return;
  }

  const [reportBody, shopBody] = await Promise.all([
    readJson(
      client,
      `/api/pets/${encodeURIComponent(route.petId)}/reports/${encodeURIComponent(route.reportId)}`,
    ),
    /* 「次回のおすすめご来店時期」の既定日数・使用オプション一覧（マスター指示
       2026-08-29・D-20260829-58 / 2026-08-31）。読めなくても⑤の他の項目は表示する
       ——欄が空になるだけにする。 */
    readJson(client, '/api/shop').catch(() => null),
  ]);
  activeObjectUrls.forEach((url) => URL.revokeObjectURL(url));
  const hydrated = await hydrateAssetReferences(
    reportBody.report.data,
    reportBody.report.assets || [],
    client,
  );
  activeObjectUrls = hydrated.objectUrls;
  /* **原本も一緒に持っておく**（マスター指示 2026-09-13「直せるものを先に治せ」）。
     `hydrateAssetReferences` は `asset://{id}` を `blob:` の一時的な住所に置き換える。
     絵を出すにはそれが要るが、**その住所はこのタブの中でしか通じず、閉じれば消える**。
     「② カルテ修正」はこの中身を④の入力画面に流し込むので、原本を渡さないと
     `blob:` が写真の値として確定され、**飼い主の画面で写真が出なくなる**。
     文字だけ直したときにも起きる（`F-20260913-86`）。
     ここは絵のための `hydrated`、`__stored` は保存のための原本。 */
  globalThis.__REPORT__ = {
    ...hydrated.data,
    reportId: reportBody.report.id,
    __stored: reportBody.report.data,
  };
  PonchiApp.show('report', {
    ...pet,
    reportId: route.reportId,
    shopDefaultRevisitDays: shopBody && shopBody.shop ? shopBody.shop.default_revisit_days : null,
    shopGroomingOptions: (shopBody && shopBody.shop && shopBody.shop.grooming_options) || [],
    /* 体重の推移（マスター指示 2026-09-03）。⑤確認と⑥飼い主は同一レンダラなので、
       同じものを渡さないと**スタッフの画面だけ点1つ**になる。 */
    weightHistory: reportBody.report.weightHistory || null,
  });
  if (globalThis.SaltyDogPonchi) globalThis.SaltyDogPonchi.applyReport(globalThis.__REPORT__);
}

/**
 * saveReport(petId, reportData) — ④保存・確定（`plan.md` 4-1 の結線表）
 *
 * 画面が作った中身を、飼い主に届く形にして残す。順序に意味がある:
 *
 *   1. `replaceDataUrlAssets` … 中身に混ざっている `data:image/…` を `asset://{id}` に置き換え、
 *      実体（Blob）を取り出す。**JSONB に画像そのものを入れない**
 *   2. `POST /api/pets/{petId}/reports` … まず `draft` として作る。この時点では飼い主に見えない
 *   3. `uploadReportAssets` … 実体を Storage へ上げ、`report_assets` に登録する
 *   4. `POST …/finalize` … `finalize_report` RPC。**写真が1枚でも登録されていなければ
 *      サーバが 409 `storage_incomplete` を返す**（`supabase-data-store.js:255`）。
 *      `D-2`「`null` 返却は必ず失敗として扱う」はサーバ側で既に守られている
 *
 * **握りつぶさない。** どの段で落ちても投げる。ここで黙ると
 * 「保存しました」と出たのに残っていない、が起きる（`D-2`・`bad-scenarios-F3` #1）。
 *
 * 戻り値は確定したカルテ。呼び出し側は**その id で画面を開き直す**こと——
 * 手元の値をそのまま出すと、届いたかどうかを見ないまま「届いた」と言うことになる
 * （`D-12`「押せた ではなく 同じ値で届いた で見る」）。
 */
/**
 * saveDraft(petId, reportId, reportData, reportDate) — 記入を下書きとして残す
 *
 * `bad-scenarios-F3.md` #15。トリマーの記入は DOM とメモリにしか無く、サーバに残るのは
 * 「確定」を押した後だけだった。カルテ画面の「戻る」は確認なしで遷移するので、
 * **誤タップ1回で数十分の記入が消える**。施術中のスリープ・着信・引っぱって更新でも
 * 同じで、しかも消えたことに気づけない（`D-20260824-30` の 1 と 7）。
 *
 * 下書きは `status = 'draft'` のまま置く。**飼い主には見えない**——
 * 見えたら「存在しない履歴」になる（`#16` がそれを毎回確かめる）。
 *
 * 写真は下書きの時点では Storage へ上げない。上げると、下書きを捨てたときに
 * 誰も回収できない孤児が残る（`#2` と同じ形）。`data:` のまま JSONB に置き、
 * **確定のときにまとめて上げる**。
 *
 * 戻り値は下書きの id。呼び出し側は次回からそれを渡すこと。
 */
async function saveDraft(petId, reportId, reportData, reportDate) {
  return (await putDraft(petId, reportId, reportData, reportDate)).id;
}

/* 下書きを書き、**カルテ1枚まるごと**（店・犬・番号）を返す。確定（`saveReport`）は写真の置き場を
   組み立てるのにこれが要る。 */
async function putDraft(petId, reportId, reportData, reportDate) {
  const api = globalThis.TrimmerStaffApi && globalThis.TrimmerStaffApi.request;
  if (typeof api !== 'function') throw new Error('下書きを保存できません');
  /* **作る前に、この犬の下書きが既に在るかを見る**（レビュー 2026-11-25 R3）。
     作った応答だけが途中で切れると、画面は番号を知らないまま次の保存でもう1枚作り、
     次に開いたとき古いほうが「前回の続き」として出る。下書きは犬1頭に1枚
     （`findDraft()` も1枚目を続きとして開く）なので、在ればそれに書く。 */
  if (!reportId) reportId = await findDraftId(api, petId);
  if (reportId) {
    const updated = await api(
      `/api/pets/${encodeURIComponent(petId)}/reports/${encodeURIComponent(reportId)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: reportData }) },
    );
    if (!updated || !updated.report || !updated.report.id) throw new Error('下書きを保存できませんでした');
    return updated.report;
  }
  const created = await api(`/api/pets/${encodeURIComponent(petId)}/reports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId, reportDate, data: reportData }),
  });
  if (!created || !created.report || !created.report.id) throw new Error('下書きを作れませんでした');
  return created.report;
}

/** その犬の下書きの番号を1つ返す（無ければ null）。`findDraft()` と同じく1枚目を採る。 */
async function findDraftId(api, petId) {
  const body = await api(`/api/pets/${encodeURIComponent(petId)}/reports`);
  const draft = (body.reports || []).find((report) => report.status === 'draft');
  return draft ? draft.id : null;
}

/** そのカルテが**もう確定している**なら、そのカルテを返す（下書きのまま・読めないなら null）。 */
async function finalReportOrNull(api, petId, reportId) {
  const body = await api(
    `/api/pets/${encodeURIComponent(petId)}/reports/${encodeURIComponent(reportId)}`,
  );
  return body && body.report && body.report.id && body.report.status === 'final' ? body.report : null;
}

/* この画面で `saveReport` が作ったカルテの番号（犬ごと）。作った応答は届いたが確定の応答が
   切れたとき、押し直しで**2枚目を作らない**ために覚えておく。確定できたら捨てる。 */
const CREATED_REPORTS = new Map();

/** その犬の、確定していない下書きを1件返す（無ければ null）。 */
async function findDraft(petId) {
  const api = globalThis.TrimmerStaffApi && globalThis.TrimmerStaffApi.request;
  if (typeof api !== 'function') return null;
  const body = await api(`/api/pets/${encodeURIComponent(petId)}/reports`);
  const draft = (body.reports || []).find((report) => report.status === 'draft');
  if (!draft) return null;
  const full = await api(
    `/api/pets/${encodeURIComponent(petId)}/reports/${encodeURIComponent(draft.id)}`,
  );
  return { id: draft.id, data: (full.report && full.report.data) || {} };
}

/** その犬の、いちばん新しい確定カルテを1件返す（1枚も無ければ null）。

    6枚目のカルテを「前回の続き」から書き始めるために使う（マスター指示 2026-09-03）。
    `findDraft()` と同じ形——一覧で1件に絞ってから、その id で全文を取り直す。

    **`asset://` は解決しない。** 引き継ぐのは爪・耳・歯・BCS・体格・犬体図の印だけで、
    写真は引き継がない（撮り直さずに確定すると、前回の写真が今回のカルテとして
    飼い主に届く）。見える URL へ直す必要が無いので、余計な往復もしない。 */
async function findLastFinalReport(petId) {
  const api = globalThis.TrimmerStaffApi && globalThis.TrimmerStaffApi.request;
  if (typeof api !== 'function' || !petId) return null;
  const body = await api(`/api/pets/${encodeURIComponent(petId)}/reports`);
  /* 日付の新しい順。同じ日に2枚あるときは、後から作られた方（id の大きい方）を採る
     ——一覧の並び順に頼らない（`D-9`「見た目の順に依存しない」）。 */
  const finals = (body.reports || [])
    .filter((report) => report.status === 'final')
    .sort((a, b) => String(b.report_date || '').localeCompare(String(a.report_date || ''))
      || String(b.id || '').localeCompare(String(a.id || '')));
  const latest = finals[0];
  if (!latest) return null;
  const full = await api(
    `/api/pets/${encodeURIComponent(petId)}/reports/${encodeURIComponent(latest.id)}`,
  );
  return {
    id: latest.id,
    date: latest.report_date || '',
    data: (full.report && full.report.data) || {},
  };
}

/* 同じカルテの再試行で、写真の番号と「上げた／登録した」の印を引き継ぐ置き場（`replaceDataUrlAssets` の `cache`）。
   カルテ1枚ごと。確定が済んだら捨てる。 */
const ASSET_CACHES = new Map();
function assetCacheFor(key) {
  if (!key) return null;
  if (!ASSET_CACHES.has(key)) ASSET_CACHES.set(key, new Map());
  return ASSET_CACHES.get(key);
}

/* onDraftSaved(id) — 下書きの番号が決まったら呼ぶ。呼ぶ側はそれを持ち、やり直しのときに渡す
   （渡さないと、やり直すたびに下書きがもう1枚できる）。 */
async function saveReport(petId, reportData, reportDate, draftId, onDraftSaved) {
  const client = globalThis.TrimmerAuth && globalThis.TrimmerAuth.client;
  const api = globalThis.TrimmerStaffApi && globalThis.TrimmerStaffApi.request;
  if (!client || typeof api !== 'function') throw new Error('保存できません（ログインし直してください）');

  /* 番号が分からないときも、まず既に在るものを使う（レビュー 2026-11-25 R2・R3）。
     この画面で作ったカルテ → この犬の下書き（`putDraft` が探す）の順。どちらも無いときだけ新しく作る。 */
  const targetId = draftId || CREATED_REPORTS.get(petId) || null;
  /* **写真を上げる前に、書いたものをそのまま（写真は `data:` のまま）下書きに残す**（`N-52`）。
     以前は先に下書きを `asset://…`（まだ上がっていない写真の番号）で上書きしていたので、
     写真の途中で電波が切れてタブを閉じると、下書きの写真は「どこにも無い番号」だけになり、
     次に開いたとき写真が消えていた。下書きが在ればそれを使い、**新しく作らない**——作ると
     下書きが残り、次に開いたときに古い記入が蘇る（`#15` の 3）。 */
  let report;
  try {
    report = await putDraft(petId, targetId, reportData, reportDate);
  } catch (error) {
    /* **前の1回で確定まで済んでいたら、それを成功として返す**（レビュー 2026-11-25 R2）。
       確定の応答だけが切れると、押し直しの書き込みは「下書きでない」ので 404 で断られ、
       実際は飼い主に届いているのに「保存できませんでした」と出ていた。
       確定済みかどうかは**サーバに読み直して**決める（推測で成功にしない・`D-2`）。 */
    const already = targetId && error.status === 404
      ? await finalReportOrNull(api, petId, targetId)
      : null;
    if (!already) throw error;
    ASSET_CACHES.delete(`${petId}:${targetId}`);
    CREATED_REPORTS.delete(petId);
    return already;
  }
  CREATED_REPORTS.set(petId, report.id);
  if (typeof onDraftSaved === 'function') onDraftSaved(report.id);
  const reportPath = `/api/pets/${encodeURIComponent(petId)}/reports/${encodeURIComponent(report.id)}`;

  /* 写真の番号は「このカルテ × この写真」で決まる（`reportId`）。別のタブ・次の日にやり直しても
     同じ番号になるので、前回もう上がって登録された写真は送り直さない。 */
  const cacheKey = `${petId}:${report.id}`;
  const { data, assets } = await replaceDataUrlAssets(reportData, { cache: assetCacheFor(cacheKey), reportId: report.id });

  /* 前に閉じたタブが上げたまま登録しなかった写真を先に片付ける。残っていると確定が必ず断られる
     （放置リスト `#75`）。今回の写真（同じ番号のものを含む）は残す。
     `putDraft` が既にある下書きを見つけて使うこともあるので、毎回見る（新しいカルテなら置き場は空）。 */
  await removeUnregisteredAssets({ client, report, petId, keepIds: assets.map((asset) => asset.id) });

  if (assets.length > 0) {
    const current = await api(reportPath);
    const registered = (current && current.report && current.report.assets) || [];
    await uploadReportAssets({ client, api, report: { ...report, assets: registered }, petId, assets });
    /* 写真が全部そろってから、下書きの中身を `asset://…` に差し替える（確定は `data:` が残っていると断る）。 */
    await putDraft(petId, report.id, data, reportDate);
  }

  const finalized = await api(
    `${reportPath}/finalize`,
    { method: 'POST' },
  );
  /* **器だけでなく番号まで見る。** 作る段（上の `!report.id`）と揃えた。
     番号が欠けたまま返すと、呼ぶ側が URL に `encodeURIComponent(null)` を
     埋めて**文字列 `"null"`** を作り、例外も出ないまま `/edit/p/{id}/null` へ
     進む（`F-20260828-59`）。`D-2` を塞いだのは「空が返る」場合だけだった。 */
  if (!finalized || !finalized.report || !finalized.report.id) throw new Error('カルテを確定できませんでした');
  ASSET_CACHES.delete(cacheKey);
  CREATED_REPORTS.delete(petId);
  return finalized.report;
}

/**
 * reviseReport(petId, reportId, reportData) — 確定済みカルテの上書き（管理者画面「カルテ修正」）
 *
 * `saveReport` との違いは**作らないこと**。すでに飼い主に届いているカルテの
 * 中身だけを差し替える。`reports_staff_update_draft` は draft しか許さないので、
 * 直接 PATCH ではなく `revise`（`revise_report` RPC）を通す。
 *
 * 写真は `saveReport` と同じで、先に実体を上げてから中身を差し替える——
 * 上げる前に `asset://` を書き込むと、参照先の無い印を飼い主に届けることになる。
 *
 * `uploadReportAssets` は保存先を組み立てるのに `report.pet_id` / `report.shop_id`
 * を見る（`buildAssetPath`）。`saveReport` は作った直後の応答（実物の行）をそのまま
 * 渡せるが、直しは新しく作らないので手元に行が無い——**ここで一度だけ取得する**。
 * 前は `{ id: reportId }` だけの器を渡しており、両方 `undefined` のまま
 * `buildAssetPath` の UUID 検証で毎回 `invalid asset context` に落ちていた
 * （犬体図に印がある回は確定のたびに絵を再生成するので、②③④の写真を
 * 一切触らなくても踏む——「直そうとすると保存できない」の実体）。
 */
async function reviseReport(petId, reportId, reportData) {
  const client = globalThis.TrimmerAuth && globalThis.TrimmerAuth.client;
  const api = globalThis.TrimmerStaffApi && globalThis.TrimmerStaffApi.request;
  if (!client || typeof api !== 'function') throw new Error('保存できません（ログインし直してください）');

  const cacheKey = `${petId}:revise:${reportId}`;
  const { data, assets } = await replaceDataUrlAssets(reportData, { cache: assetCacheFor(cacheKey) });
  /* 元のカルテは写真が無い回も取る。置き忘れの写真があると、写真を触らない直しでも
     `revise_report` が断るので、毎回片付ける必要がある（放置リスト `#75`）。 */
  const existing = await api(`/api/pets/${encodeURIComponent(petId)}/reports/${encodeURIComponent(reportId)}`);
  const report = existing && existing.report;
  if (!report || !report.id) throw new Error('直す元のカルテが見つかりませんでした');
  await removeUnregisteredAssets({ client, report, petId, keepIds: assets.map((asset) => asset.id) });
  if (assets.length > 0) {
    await uploadReportAssets({ client, api, report, petId, assets });
  }
  const revised = await api(
    `/api/pets/${encodeURIComponent(petId)}/reports/${encodeURIComponent(reportId)}/revise`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data }) },
  );
  if (!revised || !revised.report || !revised.report.id) throw new Error('カルテを直せませんでした');
  ASSET_CACHES.delete(cacheKey);
  return revised.report;
}

globalThis.TrimmerSupabaseStaff = {
  /* ⑤確認 と ⑥顧客ページ は同一のレンダラを使う（マスター指定）。
     `ui.js` は古典スクリプトで ES モジュールを import できないので、
     backend 側が globalThis に載せて渡す（`bad-scenarios-F3` #10 で固定した繋ぎ方）。 */
  renderMagazine,
  saveReport,
  reviseReport,
  saveDraft,
  findDraft,
  findLastFinalReport,
  showOwnerInvitation: (ownerId, ownerName) => showInvitationDialog(
    { invitationType: 'owner', ownerId }, ownerName || '飼い主',
  ),
  boot(PonchiApp) {
    /* **失敗を、必ず人に見える形で出す。**
       ここは長らく `.owner-list` を探して書き込んでいたが、その名前の要素は
       `src/index.html` に**1つも存在しない**（`grep -c owner-list src/index.html` → 0）。
       つまり起動に失敗しても画面には何も出ず、トリマーには「犬が1頭も出ない」
       「オプションの帯が無い」だけが見えていた。原因を5セッション追えなかったのは、
       ここが黙っていたからでもある（`D-7`「気をつけるでは守れない」）。
       器の名前に頼らず、必ず出るもので知らせる。 */
    bootStaffPortal(PonchiApp).catch((error) => {
      /* **画面を移っている最中の打ち切りで驚かせない。**
         次の画面へ進むと、まだ返ってきていない通信は `Failed to fetch` で
         中断される。これは故障ではない。実測（`verify:admin` の 9）で
         カルテ修正の正常な流れでも出ることを確認したので、移動中は黙る。 */
      if (leavingPage) return;
      /* **ログインが切れているなら、入口へ返す。**
         ここが無かったので、起動の途中で 401 に当たると
         `/edit` の起動が途中で止まり、**ログアウトも出ないまま人が取り残されて**いた
         （2026-09-05・サブ検証で実機再現）。自力で抜ける手はアドレスバーに `/` を
         打つことしか無かった。
         （入口の器そのものは、いまは Worker が配る前に落としている。）

         **鍵を捨ててから返す。** 捨てずに返すと、入口が「セッションが在る」と見て
         送り返し、往復になる（`supabase-auth.js` の `catch` と同じ形）。
         `signOut()` は既定で他の端末のセッションも失効させるので、
         **店で iPad とスマホを併用していれば日常的に起きる**経路である。 */
      if (/authentication required|401/.test((error && error.message) || '')) {
        sessionStorage.setItem('post_auth_return', location.pathname + location.search);
        const auth = globalThis.TrimmerAuth && globalThis.TrimmerAuth.client;
        Promise.resolve(auth ? auth.auth.signOut() : null)
          .catch(() => { /* 消せなくても入口へは返す */ })
          .then(() => { location.replace('/'); });
        return;
      }
      globalThis.alert(
        'お店の画面を読み込めませんでした。\n\n'
        + '通信が届いていないか、ログインが切れています。\n'
        + '画面を上から下へ引いて読み込み直すか、一度ログインし直してください。\n\n'
        + `（${(error && error.message) || '理由不明'}）`,
      );
    });
  },
};
