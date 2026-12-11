import type { FastifyInstance } from 'fastify';
import type { Deps } from '../context.js';
import { actorOf, type makeGuards } from '../auth/guards.js';
import { badRequest, notFound } from '../lib/errors.js';
import { maskEmail } from '../lib/mask.js';
import { parse, z } from '../lib/validate.js';
import { audit } from '../services/audit.js';
import {
  grantMembership, handleStoreNotification, listPlans, membershipSettings, membershipStatus, refreshStoreMembership, revokeMembership, storeAccountId, storeRuntime, verifyStorePurchase,
} from '../services/membership.js';

type Guards = ReturnType<typeof makeGuards>;
const A = '/api/admin/membership';
const SA_REF = 'billing/live/google-play-service-account';
const RTDN_REF = 'billing/live/google-play-rtdn-token';

const planBody = z.object({
  code: z.string().regex(/^[a-z0-9_-]{2,40}$/),
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).nullable().optional(),
  periodMonths: z.number().int().min(1).max(12),
  priceMinor: z.number().int().positive().max(100_000_00).nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).default('TRY'),
  googlePlayProductId: z.string().regex(/^[a-z0-9][a-z0-9._]{0,39}$/).nullable().optional(),
  googlePlayBasePlanId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).nullable().optional(),
  isActive: z.boolean().default(false),
  sortOrder: z.number().int().min(0).max(1000).default(0),
}).strict();

export async function membershipRoutes(app: FastifyInstance, { deps, guards }: { deps: Deps; guards: Guards }) {
  const db = deps.db;
  const authed = { preHandler: guards.requireAuth() };

  // ---------- Kullanıcı ----------
  app.get('/api/membership', authed, async (req) => {
    const status = await membershipStatus(deps, { userId: req.auth!.userId, isStaff: req.auth!.isStaff });
    const rt = await storeRuntime(deps);
    return {
      ...status,
      plans: (await listPlans(db, true)).map(({ id, name, description, periodMonths, priceMinor, currency, googlePlayProductId, googlePlayBasePlanId }) => ({ id, name, description, periodMonths, priceMinor, currency, googlePlayProductId, googlePlayBasePlanId })),
      store: { name: 'GOOGLE_PLAY', enabled: rt.adapter.code !== 'NONE', isSimulator: rt.adapter.isSimulator, packageName: rt.config?.package_name ?? null },
      notice: 'Üyelik ücreti uygulama kullanım bedelidir. Su kartı yükleme ve fatura ödemelerinizin tamamı doğrudan su idaresine aktarılır; ek hizmet bedeli veya komisyon alınmaz.',
    };
  });

  app.post('/api/membership/google-play/verify', { ...authed, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const b = parse(z.object({ productId: z.string().min(1).max(100), purchaseToken: z.string().min(10).max(2048) }).strict(), req.body);
    return verifyStorePurchase(deps, actorOf(req), b);
  });

  // Yalnızca üretim dışı: mağaza simülatörüyle satın alma (web/test cihazında Google Play olmadan deneme için)
  if (deps.config.allowSandboxAdapters) {
    app.post('/api/sandbox/store/purchase', authed, async (req) => {
      const { planId } = parse(z.object({ planId: z.uuid() }).strict(), req.body);
      const rt = await storeRuntime(deps);
      if (rt.adapter.code !== 'SANDBOX') throw badRequest('Mağaza adaptörü SANDBOX değil.');
      const plan = (await db.query('SELECT * FROM membership_plans WHERE id = $1 AND is_active', [planId])).rows[0];
      if (!plan) throw notFound('Paket bulunamadı.');
      const token = deps.registry.sandboxStore.simulatePurchase({
        productId: plan.google_play_product_id, basePlanId: plan.google_play_base_plan_id, months: plan.period_months, now: deps.now(), accountId: storeAccountId(deps, req.auth!.userId),
      });
      return verifyStorePurchase(deps, actorOf(req), { productId: plan.google_play_product_id, purchaseToken: token });
    });
  }

  // ---------- Google Play gerçek zamanlı bildirimleri (Pub/Sub push) ----------
  app.post('/api/webhooks/google-play/rtdn', { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = parse(z.object({ token: z.string().max(200).optional() }), req.query);
    const r = await handleStoreNotification(deps, req.body, q.token);
    return reply.status(r.status).send(r.status === 200 ? { ok: true } : { error: 'rejected' });
  });

  // ---------- Süper yönetici ----------
  const read = { preHandler: guards.requirePermission('membership.read') };
  const manage = { preHandler: guards.requirePermission('membership.manage', { fresh: true }) };

  app.get(`${A}/overview`, read, async () => {
    const rt = await storeRuntime(deps);
    const c = rt.config;
    const counts = (await db.query(
      `SELECT
         (SELECT count(DISTINCT user_id) FROM user_memberships WHERE status IN ('ACTIVE','CANCELED','GRACE') AND starts_at <= now() AND expires_at > now()) AS active_members,
         (SELECT count(DISTINCT user_id) FROM user_memberships WHERE source = 'GOOGLE_PLAY' AND status IN ('ACTIVE','CANCELED','GRACE') AND expires_at > now()) AS paying_members,
         (SELECT count(DISTINCT user_id) FROM user_memberships WHERE source = 'TRIAL' AND status = 'ACTIVE' AND expires_at > now()) AS trial_members,
         (SELECT count(*) FROM user_memberships WHERE source = 'GOOGLE_PLAY' AND expires_at > now() - interval '30 days' AND expires_at <= now()) AS expired_30d`,
    )).rows[0];
    const readiness: string[] = [];
    if (rt.adapter.code === 'NONE') readiness.push('Google Play adaptörü seçilmedi (Kurulum bekleniyor).');
    if (rt.adapter.isSimulator) readiness.push('Mağaza simülatörü etkin — gerçek satın alma yapılmaz.');
    if (!c?.package_name) readiness.push('Uygulama paket adı (ör. com.firma.suodeme) girilmedi.');
    if (!c?.service_account_secret_ref) readiness.push('Google Cloud hizmet hesabı anahtarı girilmedi.');
    if (!c?.rtdn_token_secret_ref) readiness.push('Gerçek zamanlı bildirim (RTDN) doğrulama belirteci girilmedi.');
    if (c?.last_connection_test_ok !== true) readiness.push('Google Play bağlantı testi başarılı değil veya yapılmadı.');
    const plans = await listPlans(db, false);
    if (!plans.some((p) => p.isActive)) readiness.push('Satışa açık (etkin) üyelik paketi yok.');
    return {
      settings: await membershipSettings(db),
      plans,
      store: {
        adapterCode: c?.adapter_code ?? 'NONE',
        packageName: c?.package_name ?? null,
        serviceAccount: await deps.secrets.meta(db, c?.service_account_secret_ref),
        rtdnToken: await deps.secrets.meta(db, c?.rtdn_token_secret_ref),
        rtdnEndpoint: `${deps.config.API_PUBLIC_URL}/api/webhooks/google-play/rtdn?token=<RTDN belirteci>`,
        lastConnectionTestAt: c?.last_connection_test_at ?? null,
        lastConnectionTestOk: c?.last_connection_test_ok ?? null,
        lastConnectionError: c?.last_connection_error ?? null,
        lastNotificationAt: c?.last_notification_at ?? null,
        availableAdapters: deps.registry.availableStoreAdapters(),
      },
      counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)])),
      readiness: { ok: readiness.length === 0, reasons: readiness },
    };
  });

  app.put(`${A}/settings`, manage, async (req) => {
    const b = parse(z.object({ required: z.boolean(), trialDays: z.number().int().min(0).max(90) }).strict(), req.body);
    await db.query(`UPDATE system_settings SET value = $2, updated_by = $3, updated_at = now() WHERE key = $1`, ['membership_required', JSON.stringify(b.required), req.auth!.userId]);
    await db.query(`UPDATE system_settings SET value = $2, updated_by = $3, updated_at = now() WHERE key = $1`, ['membership_trial_days', JSON.stringify(b.trialDays), req.auth!.userId]);
    await audit(db, { actorUserId: req.auth!.userId, actorType: 'ADMIN', action: 'membership.settings', targetType: 'system_setting', targetId: 'membership', ip: req.ip, details: b });
    return { ok: true };
  });

  async function savePlan(id: string | null, b: z.infer<typeof planBody>, userId: string) {
    if (b.isActive && (!b.priceMinor || !b.googlePlayProductId || !b.googlePlayBasePlanId)) {
      throw badRequest('Paketi satışa açmak için fiyat, Google Play ürün kimliği ve temel plan kimliği zorunludur.', 'PLAN_INCOMPLETE');
    }
    const vals = [b.code, b.name, b.description ?? null, b.periodMonths, b.priceMinor ?? null, b.currency, b.googlePlayProductId ?? null, b.googlePlayBasePlanId ?? null, b.isActive, b.sortOrder, userId];
    try {
      if (!id) {
        return (await db.query(
          `INSERT INTO membership_plans (code, name, description, period_months, price_minor, currency, google_play_product_id, google_play_base_plan_id, is_active, sort_order, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING id`, vals)).rows[0];
      }
      const r = await db.query(
        `UPDATE membership_plans SET code=$1, name=$2, description=$3, period_months=$4, price_minor=$5, currency=$6, google_play_product_id=$7,
           google_play_base_plan_id=$8, is_active=$9, sort_order=$10, updated_by=$11, updated_at=now() WHERE id=$12 RETURNING id`, [...vals, id]);
      if (!r.rowCount) throw notFound();
      return r.rows[0];
    } catch (e: any) {
      if (e?.code === '23505') throw badRequest('Bu kod veya Google Play ürün/temel plan kimliği başka bir pakette kullanılıyor.', 'PLAN_DUPLICATE');
      throw e;
    }
  }

  app.post(`${A}/plans`, manage, async (req) => {
    const b = parse(planBody, req.body);
    const r = await savePlan(null, b, req.auth!.userId);
    await audit(db, { actorUserId: req.auth!.userId, actorType: 'ADMIN', action: 'membership.plan_create', targetType: 'membership_plan', targetId: r.id, ip: req.ip, details: b });
    return r;
  });
  app.put(`${A}/plans/:id`, manage, async (req) => {
    const { id } = parse(z.object({ id: z.uuid() }), req.params);
    const b = parse(planBody, req.body);
    const r = await savePlan(id, b, req.auth!.userId);
    await audit(db, { actorUserId: req.auth!.userId, actorType: 'ADMIN', action: 'membership.plan_update', targetType: 'membership_plan', targetId: id, ip: req.ip, details: b });
    return r;
  });

  app.put(`${A}/store`, manage, async (req) => {
    const b = parse(z.object({ adapterCode: z.string().regex(/^[A-Z_]{2,30}$/), packageName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/).nullable() }).strict(), req.body);
    if (!deps.registry.availableStoreAdapters().some((a) => a.code === b.adapterCode)) throw badRequest('Bu ortamda kullanılamayan adaptör.');
    await db.query(
      `UPDATE store_billing_configs SET adapter_code = $1, package_name = $2, last_connection_test_ok = NULL, last_connection_test_at = NULL, updated_by = $3, updated_at = now() WHERE store = 'GOOGLE_PLAY'`,
      [b.adapterCode, b.packageName, req.auth!.userId],
    );
    await audit(db, { actorUserId: req.auth!.userId, actorType: 'ADMIN', action: 'membership.store_config', targetType: 'store', targetId: 'GOOGLE_PLAY', ip: req.ip, details: b });
    return { ok: true };
  });

  app.put(`${A}/store/secrets`, { preHandler: guards.requirePermission('secrets.write', { fresh: true }) }, async (req) => {
    const b = parse(z.object({ kind: z.enum(['SERVICE_ACCOUNT', 'RTDN_TOKEN']), value: z.string().min(8).max(16_000).optional(), externalRef: z.string().max(300).optional() }).strict(), req.body);
    if (b.kind === 'SERVICE_ACCOUNT' && b.value) {
      let j: any;
      try {
        j = JSON.parse(b.value);
      } catch {
        throw badRequest('Hizmet hesabı anahtarı JSON biçiminde olmalıdır (Google Cloud > IAM > Hizmet hesapları > Anahtar oluştur > JSON).');
      }
      if (j?.type !== 'service_account' || !j.client_email || !j.private_key) throw badRequest('JSON dosyası bir hizmet hesabı anahtarı değil (type/client_email/private_key eksik).');
    }
    if (b.kind === 'RTDN_TOKEN' && b.value && !/^[A-Za-z0-9_-]{24,200}$/.test(b.value)) throw badRequest('Bildirim belirteci en az 24 karakter olmalı; yalnızca harf, rakam, - ve _ içerebilir.');
    const ref = b.kind === 'SERVICE_ACCOUNT' ? SA_REF : RTDN_REF;
    const meta = await deps.secrets.put(db, { ref, environment: 'LIVE', value: b.value, externalRef: b.externalRef, actorId: req.auth!.userId });
    await db.query(
      `UPDATE store_billing_configs SET ${b.kind === 'SERVICE_ACCOUNT' ? 'service_account_secret_ref' : 'rtdn_token_secret_ref'} = $1, updated_by = $2, updated_at = now() WHERE store = 'GOOGLE_PLAY'`,
      [ref, req.auth!.userId],
    );
    await audit(db, { actorUserId: req.auth!.userId, actorType: 'ADMIN', action: 'membership.store_secret', targetType: 'secret', targetId: ref, ip: req.ip, details: { kind: b.kind, fingerprint: meta.fingerprint } });
    return meta;
  });

  app.post(`${A}/store/test`, manage, async (req) => {
    const rt = await storeRuntime(deps);
    const r = await rt.adapter.testConnection(rt.ctx);
    await db.query(`UPDATE store_billing_configs SET last_connection_test_at = now(), last_connection_test_ok = $1, last_connection_error = $2 WHERE store = 'GOOGLE_PLAY'`, [r.ok, r.ok ? null : r.message]);
    await audit(db, { actorUserId: req.auth!.userId, actorType: 'ADMIN', action: 'membership.store_test', targetType: 'store', targetId: 'GOOGLE_PLAY', ip: req.ip, details: { ok: r.ok, code: r.code } });
    return r;
  });

  app.get(`${A}/members`, read, async (req) => {
    const q = parse(z.object({ email: z.string().max(200).optional() }).strict(), req.query);
    const { rows } = await db.query(
      `SELECT m.id, m.user_id, u.email, m.source, m.status, m.starts_at, m.expires_at, m.auto_renewing, m.is_test_purchase, m.store_order_id, m.note, p.name AS plan_name, m.created_at
         FROM user_memberships m JOIN users u ON u.id = m.user_id LEFT JOIN membership_plans p ON p.id = m.plan_id
        WHERE ($1::text IS NULL OR u.email_normalized LIKE '%' || lower($1) || '%')
        ORDER BY m.created_at DESC LIMIT 200`,
      [q.email ?? null],
    );
    return rows.map((r: any) => ({ ...r, email: maskEmail(r.email), user_id: r.user_id }));
  });

  app.post(`${A}/users/:id/grant`, manage, async (req) => {
    const { id } = parse(z.object({ id: z.uuid() }), req.params);
    const b = parse(z.object({ days: z.number().int().min(1).max(366), planId: z.uuid().nullable().optional(), note: z.string().trim().min(3).max(300) }).strict(), req.body);
    return grantMembership(deps, req.auth!.userId, { userId: id, ...b }, req.ip);
  });

  app.post(`${A}/memberships/:id/revoke`, manage, async (req) => {
    const { id } = parse(z.object({ id: z.uuid() }), req.params);
    const { note } = parse(z.object({ note: z.string().trim().min(3).max(300) }).strict(), req.body);
    await revokeMembership(deps, req.auth!.userId, id, note, req.ip);
    return { ok: true };
  });

  app.post(`${A}/memberships/:id/refresh`, manage, async (req) => {
    const { id } = parse(z.object({ id: z.uuid() }), req.params);
    await refreshStoreMembership(deps, id);
    return { ok: true };
  });
}
