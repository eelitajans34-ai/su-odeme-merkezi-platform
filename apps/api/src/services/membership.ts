import type { Actor, Deps } from '../context.js';
import type { DbClient } from '../db.js';
import { withTransaction } from '../db.js';
import { decrypt, encrypt, hmacSha256Hex, safeEqualStr, sha256Hex } from '../lib/crypto.js';
import { AppError, badRequest, conflict, notFound, unavailable } from '../lib/errors.js';
import type { StoreBillingAdapter, StoreContext, VerifiedStoreSubscription } from '../integrations/store/types.js';
import { audit } from './audit.js';

/**
 * Uygulama üyeliği (platformun tek gelir kaynağı).
 * Erişim kuralı: süresi dolmamış ACTIVE / CANCELED (yenileme kapalı ama süre bitmedi) / GRACE (mağaza ek süresi) kayıt.
 * Personel (destek, finans, süper yönetici) üyelikten muaftır.
 */
export const ACCESS_STATUSES = ['ACTIVE', 'CANCELED', 'GRACE'] as const;

export interface MembershipSettings {
  required: boolean;
  trialDays: number;
}

export async function membershipSettings(db: DbClient): Promise<MembershipSettings> {
  const { rows } = await db.query(`SELECT key, value FROM system_settings WHERE key IN ('membership_required','membership_trial_days')`);
  const m = Object.fromEntries(rows.map((r: any) => [r.key, r.value]));
  return { required: m.membership_required !== false, trialDays: Number(m.membership_trial_days ?? 0) };
}

/** Mağazaya bildirilen hesap kimliği: kullanıcı kimliğini ifşa etmeyen, sunucuya özgü özet (Google sınırı 64 karakter). */
export function storeAccountId(deps: Deps, userId: string) {
  return hmacSha256Hex(deps.config.AUTH_SECRET, `store-account:${userId}`);
}

export async function storeRuntime(deps: Deps): Promise<{ config: any; adapter: StoreBillingAdapter; ctx: StoreContext }> {
  const config = (await deps.db.query(`SELECT * FROM store_billing_configs WHERE store = 'GOOGLE_PLAY'`)).rows[0];
  const adapter = deps.registry.getStore(config?.adapter_code);
  return {
    config,
    adapter,
    ctx: { packageName: config?.package_name ?? null, serviceAccountJson: await deps.secrets.reveal(deps.db, config?.service_account_secret_ref) },
  };
}

function present(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    source: row.source,
    status: row.status,
    planName: row.plan_name ?? null,
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    autoRenewing: row.auto_renewing,
    isTestPurchase: row.is_test_purchase,
  };
}

async function currentAccessRow(db: DbClient, userId: string, now: Date) {
  const { rows } = await db.query(
    `SELECT m.*, p.name AS plan_name FROM user_memberships m LEFT JOIN membership_plans p ON p.id = m.plan_id
      WHERE m.user_id = $1 AND m.status = ANY($2) AND m.starts_at <= $3 AND m.expires_at > $3
      ORDER BY m.expires_at DESC LIMIT 1`,
    [userId, ACCESS_STATUSES, now],
  );
  return rows[0] ?? null;
}

/** Deneme süresi ayarlıysa ve kullanıcı daha önce hiç üyelik almadıysa bir kez deneme verir. */
async function maybeGrantTrial(deps: Deps, userId: string, s: MembershipSettings) {
  if (s.trialDays <= 0) return;
  const now = deps.now();
  await deps.db.query(
    `INSERT INTO user_memberships (user_id, source, status, starts_at, expires_at, note)
     SELECT $1, 'TRIAL', 'ACTIVE', $2, $2::timestamptz + make_interval(days => $3), 'Ücretsiz deneme'
      WHERE NOT EXISTS (SELECT 1 FROM user_memberships WHERE user_id = $1)
     ON CONFLICT DO NOTHING`,
    [userId, now, s.trialDays],
  );
}

export async function membershipStatus(deps: Deps, user: { userId: string; isStaff: boolean }) {
  const s = await membershipSettings(deps.db);
  if (s.required && !user.isStaff) await maybeGrantTrial(deps, user.userId, s);
  const now = deps.now();
  const current = await currentAccessRow(deps.db, user.userId, now);
  const last = current ?? (await deps.db.query(
    `SELECT m.*, p.name AS plan_name FROM user_memberships m LEFT JOIN membership_plans p ON p.id = m.plan_id WHERE m.user_id = $1 ORDER BY m.expires_at DESC LIMIT 1`,
    [user.userId],
  )).rows[0];
  const exempt = !s.required || user.isStaff;
  return {
    required: s.required,
    exempt,
    hasAccess: exempt || !!current,
    current: present(current),
    last: current ? null : present(last),
    storeAccountId: storeAccountId(deps, user.userId),
  };
}

export async function assertMembership(deps: Deps, user: { userId: string; isStaff: boolean }) {
  const st = await membershipStatus(deps, user);
  if (!st.hasAccess) {
    throw new AppError(402, 'MEMBERSHIP_REQUIRED', 'Bu özelliği kullanmak için geçerli bir üyelik paketiniz olmalı. Üyeliğinizin süresi dolduysa paket satın alarak devam edebilirsiniz.', {
      expiredAt: st.last?.expiresAt ?? null,
    });
  }
}

export async function listPlans(db: DbClient, onlyActive: boolean) {
  const { rows } = await db.query(
    `SELECT * FROM membership_plans ${onlyActive ? 'WHERE is_active' : ''} ORDER BY sort_order, period_months, created_at`,
  );
  return rows.map((p: any) => ({
    id: p.id,
    code: p.code,
    name: p.name,
    description: p.description,
    periodMonths: p.period_months,
    priceMinor: p.price_minor == null ? null : Number(p.price_minor),
    currency: p.currency,
    googlePlayProductId: p.google_play_product_id,
    googlePlayBasePlanId: p.google_play_base_plan_id,
    isActive: p.is_active,
    sortOrder: p.sort_order,
    updatedAt: p.updated_at,
  }));
}

function tokenKey(deps: Deps) {
  return Buffer.from(deps.config.SECRETS_ENCRYPTION_KEY, 'base64');
}

/**
 * Google Play satın almasını sunucu tarafında doğrular ve üyeliği kaydeder/günceller.
 * - Belirteç mağazanın API'sinden sorgulanır; istemcinin bildirdiği durum dikkate alınmaz.
 * - Aynı belirteç başka bir hesaba bağlanamaz.
 * - Mağaza hesabı kimliği (obfuscatedAccountId) bu kullanıcıya ait değilse reddedilir.
 */
export async function verifyStorePurchase(deps: Deps, actor: Actor, input: { productId: string; purchaseToken: string }) {
  const rt = await storeRuntime(deps);
  if (rt.adapter.code === 'NONE') throw unavailable('Uygulama içi satın alma henüz etkin değil (Google Play kurulumu bekleniyor).', 'STORE_NOT_CONFIGURED');
  let sub: VerifiedStoreSubscription | null;
  try {
    sub = await rt.adapter.getSubscription(rt.ctx, input.purchaseToken);
  } catch {
    throw unavailable('Satın alma şu anda doğrulanamadı. Ödemeniz alındıysa üyeliğiniz kısa süre içinde otomatik olarak etkinleşir.', 'STORE_VERIFY_FAILED');
  }
  if (!sub || sub.productId !== input.productId) throw badRequest('Satın alma doğrulanamadı.', 'INVALID_PURCHASE');
  if (sub.obfuscatedAccountId && !safeEqualStr(sub.obfuscatedAccountId, storeAccountId(deps, actor.userId))) {
    throw badRequest('Bu satın alma başka bir hesaba ait.', 'PURCHASE_ACCOUNT_MISMATCH');
  }
  const row = await upsertFromStore(deps, actor.userId, input.purchaseToken, sub);
  await audit(deps.db, { actorUserId: actor.userId, actorType: 'USER', action: 'membership.store_purchase_verified', targetType: 'user_membership', targetId: row.id, ip: actor.ip, details: { productId: sub.productId, state: sub.state, test: sub.isTestPurchase } });
  await acknowledgeIfNeeded(deps, rt, row.id, input.purchaseToken, sub);
  return membershipStatus(deps, { userId: actor.userId, isStaff: false });
}

async function upsertFromStore(deps: Deps, userId: string, purchaseToken: string, sub: VerifiedStoreSubscription) {
  const hash = sha256Hex(purchaseToken);
  return withTransaction(deps.db, async (c) => {
    const plan = (await c.query(
      `SELECT id FROM membership_plans WHERE google_play_product_id = $1 AND ($2::text IS NULL OR google_play_base_plan_id = $2)
       ORDER BY is_active DESC LIMIT 1`,
      [sub.productId, sub.basePlanId],
    )).rows[0];
    if (!plan) throw badRequest('Satın alınan ürün tanımlı bir üyelik paketiyle eşleşmiyor.', 'UNKNOWN_PRODUCT');
    const existing = (await c.query('SELECT id, user_id FROM user_memberships WHERE purchase_token_hash = $1 FOR UPDATE', [hash])).rows[0];
    if (existing && existing.user_id !== userId) throw conflict('Bu satın alma başka bir hesaba bağlı.', 'PURCHASE_ALREADY_LINKED');
    const startsAt = sub.startsAt < sub.expiresAt ? sub.startsAt : new Date(sub.expiresAt.getTime() - 1000);
    let row;
    if (existing) {
      row = (await c.query(
        `UPDATE user_memberships SET plan_id = $2, status = $3, starts_at = $4, expires_at = $5, auto_renewing = $6, store_product_id = $7,
           store_base_plan_id = $8, store_order_id = $9, is_test_purchase = $10, last_verified_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [existing.id, plan.id, sub.state, startsAt, sub.expiresAt, sub.autoRenewing, sub.productId, sub.basePlanId, sub.orderId, sub.isTestPurchase],
      )).rows[0];
    } else {
      row = (await c.query(
        `INSERT INTO user_memberships (user_id, plan_id, source, status, starts_at, expires_at, auto_renewing, store_product_id, store_base_plan_id,
           store_order_id, purchase_token_hash, purchase_token_ciphertext, is_test_purchase, last_verified_at)
         VALUES ($1,$2,'GOOGLE_PLAY',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now()) RETURNING *`,
        [userId, plan.id, sub.state, startsAt, sub.expiresAt, sub.autoRenewing, sub.productId, sub.basePlanId, sub.orderId, hash,
          encrypt(purchaseToken, tokenKey(deps), `store-token:${hash}`), sub.isTestPurchase],
      )).rows[0];
    }
    // Paket değişikliği / yeniden abonelik: önceki belirteç artık geçersizdir
    if (sub.linkedPurchaseToken) {
      await c.query(
        `UPDATE user_memberships SET status = 'EXPIRED', auto_renewing = false, note = 'Yeni satın almayla değiştirildi', updated_at = now()
          WHERE purchase_token_hash = $1 AND user_id = $2 AND id <> $3`,
        [sha256Hex(sub.linkedPurchaseToken), userId, row.id],
      );
    }
    return row;
  });
}

async function acknowledgeIfNeeded(deps: Deps, rt: Awaited<ReturnType<typeof storeRuntime>>, id: string, token: string, sub: VerifiedStoreSubscription) {
  if (sub.acknowledged || !(ACCESS_STATUSES as readonly string[]).includes(sub.state)) {
    if (sub.acknowledged) await deps.db.query('UPDATE user_memberships SET acknowledged_at = COALESCE(acknowledged_at, now()) WHERE id = $1', [id]);
    return;
  }
  try {
    await rt.adapter.acknowledge(rt.ctx, { productId: sub.productId, purchaseToken: token });
    await deps.db.query('UPDATE user_memberships SET acknowledged_at = now() WHERE id = $1', [id]);
  } catch {
    // Onay başarısızsa çalışan (worker) yeniden dener; Google 3 gün içinde onay ister.
  }
}

/** Kayıtlı bir satın alma belirtecini mağazadan yeniden sorgular (bildirim veya periyodik kontrol). */
export async function refreshStoreMembership(deps: Deps, membershipId: string) {
  const rt = await storeRuntime(deps);
  const row = (await deps.db.query(`SELECT * FROM user_memberships WHERE id = $1 AND source = 'GOOGLE_PLAY'`, [membershipId])).rows[0];
  if (!row) throw notFound();
  const token = decrypt(row.purchase_token_ciphertext, tokenKey(deps), `store-token:${row.purchase_token_hash}`);
  const sub = await rt.adapter.getSubscription(rt.ctx, token);
  if (!sub) {
    await deps.db.query(`UPDATE user_memberships SET status = 'REVOKED', auto_renewing = false, last_verified_at = now(), updated_at = now() WHERE id = $1`, [row.id]);
    return;
  }
  await upsertFromStore(deps, row.user_id, token, sub);
  await acknowledgeIfNeeded(deps, rt, row.id, token, sub);
}

/**
 * Google Play gerçek zamanlı geliştirici bildirimi (RTDN, Pub/Sub push).
 * Bildirim içeriğine güvenilmez: yalnızca hangi belirtecin yeniden sorgulanacağını söyler.
 * Uç nokta, panelde tanımlanan gizli belirteçle (`?token=`) korunur.
 */
export async function handleStoreNotification(deps: Deps, body: any, providedToken: string | undefined): Promise<{ status: number }> {
  const rt = await storeRuntime(deps);
  const expected = await deps.secrets.reveal(deps.db, rt.config?.rtdn_token_secret_ref);
  if (!expected || !providedToken || !safeEqualStr(providedToken, expected)) return { status: 401 };
  const messageId = String(body?.message?.messageId ?? body?.message?.message_id ?? '');
  const dataB64 = body?.message?.data;
  if (!messageId || typeof dataB64 !== 'string') return { status: 400 };
  let data: any;
  try {
    data = JSON.parse(Buffer.from(dataB64, 'base64').toString('utf8'));
  } catch {
    return { status: 400 };
  }
  if (rt.config?.package_name && data.packageName && data.packageName !== rt.config.package_name) return { status: 400 };
  const n = data.subscriptionNotification;
  const token: string | undefined = n?.purchaseToken;
  const hash = token ? sha256Hex(token) : null;
  const ins = await deps.db.query(
    `INSERT INTO store_notifications (store, message_id, notification_type, purchase_token_hash) VALUES ('GOOGLE_PLAY',$1,$2,$3)
     ON CONFLICT (store, message_id) DO NOTHING RETURNING id`,
    [messageId, n ? String(n.notificationType) : data.testNotification ? 'TEST' : 'OTHER', hash],
  );
  await deps.db.query(`UPDATE store_billing_configs SET last_notification_at = now() WHERE store = 'GOOGLE_PLAY'`);
  if (!ins.rows[0]) return { status: 200 }; // tekrar teslim
  const notifId = ins.rows[0].id;
  if (!token) {
    await deps.db.query('UPDATE store_notifications SET processed_ok = true WHERE id = $1', [notifId]);
    return { status: 200 };
  }
  try {
    const existing = (await deps.db.query('SELECT id FROM user_memberships WHERE purchase_token_hash = $1', [hash])).rows[0];
    if (existing) {
      await refreshStoreMembership(deps, existing.id);
    } else {
      // Uygulama doğrulamayı göndermeden kapandıysa: mağaza hesabı kimliğinden kullanıcı bulunur
      const sub = await rt.adapter.getSubscription(rt.ctx, token);
      const userId = sub?.obfuscatedAccountId ? await userByStoreAccountId(deps, sub.obfuscatedAccountId) : null;
      if (sub && userId) {
        const row = await upsertFromStore(deps, userId, token, sub);
        await acknowledgeIfNeeded(deps, rt, row.id, token, sub);
      }
    }
    await deps.db.query('UPDATE store_notifications SET processed_ok = true WHERE id = $1', [notifId]);
    return { status: 200 };
  } catch (e: any) {
    await deps.db.query('UPDATE store_notifications SET error = $2 WHERE id = $1', [notifId, String(e?.message ?? 'hata').slice(0, 300)]);
    // 5xx: Pub/Sub yeniden dener — ancak mesaj kimliği kaydedildiği için ikinci teslimde işlem yapılmaz;
    // bu nedenle kayıt silinir ki yeniden deneme işlensin.
    await deps.db.query('DELETE FROM store_notifications WHERE id = $1', [notifId]);
    return { status: 500 };
  }
}

async function userByStoreAccountId(deps: Deps, accountId: string): Promise<string | null> {
  // Kullanıcı sayısı büyüdüğünde bu eşleme ayrı bir sütunda saklanmalıdır; ilk sürüm için yeterlidir.
  const { rows } = await deps.db.query(`SELECT id FROM users WHERE status = 'ACTIVE'`);
  for (const r of rows) if (storeAccountId(deps, r.id) === accountId) return r.id;
  return null;
}

/** Çalışan (worker): süresi yaklaşan/geçen otomatik yenilenen üyelikleri ve onaylanmamış satın almaları yeniden sorgular. */
export async function refreshDueStoreMemberships(deps: Deps, limit = 50) {
  const rt = await storeRuntime(deps);
  if (rt.adapter.code === 'NONE') return 0;
  const { rows } = await deps.db.query(
    `SELECT id FROM user_memberships
      WHERE source = 'GOOGLE_PLAY' AND status NOT IN ('EXPIRED','REVOKED')
        AND ((auto_renewing AND expires_at < now() + interval '1 hour') OR expires_at < now() OR acknowledged_at IS NULL)
        AND (last_verified_at IS NULL OR last_verified_at < now() - interval '30 minutes')
      ORDER BY expires_at LIMIT $1`,
    [limit],
  );
  let n = 0;
  for (const r of rows) {
    try {
      await refreshStoreMembership(deps, r.id);
      n++;
    } catch {
      await deps.db.query('UPDATE user_memberships SET last_verified_at = now() WHERE id = $1', [r.id]);
    }
  }
  return n;
}

/** Süper yönetici: kullanıcıya elle üyelik tanımlar (ör. kampanya, destek telafisi). */
export async function grantMembership(deps: Deps, adminId: string, input: { userId: string; days: number; planId?: string | null; note: string }, ip?: string) {
  const user = (await deps.db.query('SELECT id FROM users WHERE id = $1', [input.userId])).rows[0];
  if (!user) throw notFound('Kullanıcı bulunamadı.');
  const now = deps.now();
  // Mevcut geçerli üyelik varsa yeni süre onun bitişinden başlar
  const cur = await currentAccessRow(deps.db, input.userId, now);
  const start = cur ? new Date(cur.expires_at) : now;
  const row = (await deps.db.query(
    `INSERT INTO user_memberships (user_id, plan_id, source, status, starts_at, expires_at, granted_by, note)
     VALUES ($1,$2,'ADMIN_GRANT','ACTIVE',$3,$3::timestamptz + make_interval(days => $4),$5,$6) RETURNING id`,
    [input.userId, input.planId ?? null, start, input.days, adminId, input.note],
  )).rows[0];
  await audit(deps.db, { actorUserId: adminId, actorType: 'ADMIN', action: 'membership.grant', targetType: 'user', targetId: input.userId, ip, details: { days: input.days, note: input.note } });
  return row;
}

export async function revokeMembership(deps: Deps, adminId: string, membershipId: string, note: string, ip?: string) {
  const r = await deps.db.query(
    `UPDATE user_memberships SET status = 'REVOKED', auto_renewing = false, note = $2, updated_at = now() WHERE id = $1 AND source <> 'GOOGLE_PLAY' RETURNING user_id`,
    [membershipId, note],
  );
  if (!r.rowCount) throw badRequest('Kayıt bulunamadı ya da mağaza satın alması (mağaza aboneliği Google Play Console\'dan iptal/iade edilir).');
  await audit(deps.db, { actorUserId: adminId, actorType: 'ADMIN', action: 'membership.revoke', targetType: 'user_membership', targetId: membershipId, ip, details: { note } });
}
