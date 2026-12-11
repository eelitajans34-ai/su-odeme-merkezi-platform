/**
 * Ücretli üyelik modeli ve doğrudan su idaresine tahsilat.
 */
import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GooglePlayAdapter } from '../src/integrations/store/google-play.js';
import { storeAccountId } from '../src/services/membership.js';
import { createUser, idemKey, login, resetData, seedSandbox, setupApp, superAdmin, teardown, userWithCard, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => {
  t = await setupApp();
});
afterAll(async () => teardown(t));
beforeEach(async () => {
  await resetData(t);
  await seedSandbox(t);
  t.clock.offsetMs = 0;
});

const inject = (method: string, url: string, headers: Record<string, string>, payload?: unknown) =>
  t.app.inject({ method: method as any, url, headers, payload: payload as any });

async function plainUser(email: string) {
  const id = await createUser(t, email);
  return login(t, email, id);
}

async function setupStore(admin: Session) {
  expect((await inject('PUT', '/api/admin/membership/store', admin.headers, { adapterCode: 'SANDBOX', packageName: 'com.test.suodeme' })).statusCode).toBe(200);
  const r = await inject('POST', '/api/admin/membership/plans', admin.headers, {
    code: 'aylik', name: 'Aylık paket', periodMonths: 1, priceMinor: 4999, googlePlayProductId: 'uyelik', googlePlayBasePlanId: 'aylik', isActive: true,
  });
  expect(r.statusCode).toBe(200);
  return r.json().id as string;
}

describe('Üyelik zorunluluğu', () => {
  it('üyeliği olmayan kullanıcı abonelik ekleyemez ve işlem başlatamaz; geçmişini görebilir', async () => {
    const s = await plainUser('nomember@test.invalid');
    const utilityId = (await t.deps.db.query(`SELECT id FROM water_utilities WHERE code = 'TEST_SIM'`)).rows[0].id;
    const r = await inject('POST', '/api/subscriptions', s.headers, { utilityId, subscriberNo: 'TEST-1' });
    expect(r.statusCode).toBe(402);
    expect(r.json().error.code).toBe('MEMBERSHIP_REQUIRED');
    expect((await inject('GET', '/api/transactions', s.headers)).statusCode).toBe(200);
    const m = (await inject('GET', '/api/membership', s.headers)).json();
    expect(m.hasAccess).toBe(false);
    expect(m.required).toBe(true);
  });

  it('süresi dolan üyelik erişimi keser', async () => {
    const { session, cardId } = await userWithCard(t, 'expiring@test.invalid');
    const ok = await inject('POST', '/api/topups/quote', session.headers, { waterCardId: cardId, amountMinor: 5000 });
    expect(ok.statusCode).toBe(200);
    t.clock.offsetMs = 31 * 86400_000;
    const r = await inject('POST', '/api/topups', { ...session.headers, 'idempotency-key': idemKey() }, { waterCardId: cardId, amountMinor: 5000 });
    expect(r.statusCode).toBe(402);
  });

  it('personel üyelikten muaftır; ayar kapatılınca herkes kullanabilir', async () => {
    const admin = await superAdmin(t);
    expect((await inject('GET', '/api/membership', admin.headers)).json().hasAccess).toBe(true);
    const s = await plainUser('free@test.invalid');
    expect((await inject('PUT', '/api/admin/membership/settings', admin.headers, { required: false, trialDays: 0 })).statusCode).toBe(200);
    expect((await inject('GET', '/api/membership', s.headers)).json().hasAccess).toBe(true);
  });

  it('deneme süresi yalnızca bir kez verilir', async () => {
    const admin = await superAdmin(t);
    await inject('PUT', '/api/admin/membership/settings', admin.headers, { required: true, trialDays: 7 });
    const s = await plainUser('trial@test.invalid');
    const m = (await inject('GET', '/api/membership', s.headers)).json();
    expect(m.hasAccess).toBe(true);
    expect(m.current.source).toBe('TRIAL');
    t.clock.offsetMs = 8 * 86400_000;
    const m2 = (await inject('GET', '/api/membership', s.headers)).json();
    expect(m2.hasAccess).toBe(false);
    const n = (await t.deps.db.query(`SELECT count(*) FROM user_memberships WHERE user_id = $1`, [s.userId])).rows[0].count;
    expect(Number(n)).toBe(1);
  });

  it('süper yönetici elle üyelik tanımlayabilir ve geri alabilir', async () => {
    const admin = await superAdmin(t);
    const s = await plainUser('gift@test.invalid');
    const g = await inject('POST', `/api/admin/membership/users/${s.userId}/grant`, admin.headers, { days: 30, note: 'Destek telafisi' });
    expect(g.statusCode).toBe(200);
    expect((await inject('GET', '/api/membership', s.headers)).json().hasAccess).toBe(true);
    expect((await inject('POST', `/api/admin/membership/memberships/${g.json().id}/revoke`, admin.headers, { note: 'Hatalı tanım' })).statusCode).toBe(200);
    expect((await inject('GET', '/api/membership', s.headers)).json().hasAccess).toBe(false);
  });

  it('normal kullanıcı üyelik yönetimine erişemez', async () => {
    const s = await plainUser('user@test.invalid');
    expect((await inject('GET', '/api/admin/membership/overview', s.headers)).statusCode).toBe(403);
    expect((await inject('POST', `/api/admin/membership/users/${s.userId}/grant`, s.headers, { days: 30, note: 'kendime' })).statusCode).toBe(403);
  });
});

describe('Paketler ve Google Play satın alma doğrulaması', () => {
  it('fiyat ve mağaza kimlikleri olmadan paket satışa açılamaz', async () => {
    const admin = await superAdmin(t);
    const r = await inject('POST', '/api/admin/membership/plans', admin.headers, { code: 'yillik', name: 'Yıllık', periodMonths: 12, isActive: true });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('PLAN_INCOMPLETE');
    // Taslak olarak kaydedilebilir; değerler sözleşme sonrası girilir
    expect((await inject('POST', '/api/admin/membership/plans', admin.headers, { code: 'yillik', name: 'Yıllık', periodMonths: 12 })).statusCode).toBe(200);
    const u = await plainUser('plans@test.invalid');
    expect((await inject('GET', '/api/membership', u.headers)).json().plans).toHaveLength(0);
  });

  it('mağaza kurulmadan satın alma doğrulanmaz', async () => {
    const s = await plainUser('nostore@test.invalid');
    const r = await inject('POST', '/api/membership/google-play/verify', s.headers, { productId: 'uyelik', purchaseToken: 'x'.repeat(20) });
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe('STORE_NOT_CONFIGURED');
  });

  it('geçerli satın alma üyeliği açar, onaylanır; sahte belirteç reddedilir', async () => {
    const admin = await superAdmin(t);
    await setupStore(admin);
    const s = await plainUser('buyer@test.invalid');
    const token = t.deps.registry.sandboxStore.simulatePurchase({ productId: 'uyelik', basePlanId: 'aylik', months: 1, accountId: storeAccountId(t.deps, s.userId) });
    const bad = await inject('POST', '/api/membership/google-play/verify', s.headers, { productId: 'uyelik', purchaseToken: 'SIMTOKEN-uydurma-belirtec' });
    expect(bad.statusCode).toBe(400);
    const r = await inject('POST', '/api/membership/google-play/verify', s.headers, { productId: 'uyelik', purchaseToken: token });
    expect(r.statusCode).toBe(200);
    expect(r.json().hasAccess).toBe(true);
    expect(r.json().current.planName).toBe('Aylık paket');
    expect(t.deps.registry.sandboxStore.purchases.get(token)!.acknowledged).toBe(true);
    // Belirteç düz metin saklanmaz
    const row = (await t.deps.db.query('SELECT purchase_token_ciphertext, purchase_token_hash FROM user_memberships WHERE user_id = $1', [s.userId])).rows[0];
    expect(row.purchase_token_ciphertext).not.toContain(token);
  });

  it('bir satın alma başka hesaba bağlanamaz', async () => {
    const admin = await superAdmin(t);
    await setupStore(admin);
    const a = await plainUser('a@test.invalid');
    const b = await plainUser('b@test.invalid');
    const token = t.deps.registry.sandboxStore.simulatePurchase({ productId: 'uyelik', basePlanId: 'aylik', months: 1, accountId: storeAccountId(t.deps, a.userId) });
    const r1 = await inject('POST', '/api/membership/google-play/verify', b.headers, { productId: 'uyelik', purchaseToken: token });
    expect(r1.json().error.code).toBe('PURCHASE_ACCOUNT_MISMATCH');
    expect((await inject('POST', '/api/membership/google-play/verify', a.headers, { productId: 'uyelik', purchaseToken: token })).statusCode).toBe(200);
    const anon = t.deps.registry.sandboxStore.simulatePurchase({ productId: 'uyelik', basePlanId: 'aylik', months: 1 });
    expect((await inject('POST', '/api/membership/google-play/verify', a.headers, { productId: 'uyelik', purchaseToken: anon })).statusCode).toBe(200);
    const r2 = await inject('POST', '/api/membership/google-play/verify', b.headers, { productId: 'uyelik', purchaseToken: anon });
    expect(r2.statusCode).toBe(409);
  });

  it('Google Play bildirimi belirteçsiz reddedilir; geçerli bildirimle durum mağazadan güncellenir', async () => {
    const admin = await superAdmin(t);
    await setupStore(admin);
    const rtdn = 'rtdn_test_token_abcdefghijklmnop';
    expect((await inject('PUT', '/api/admin/membership/store/secrets', admin.headers, { kind: 'RTDN_TOKEN', value: rtdn })).statusCode).toBe(200);
    const s = await plainUser('rtdn@test.invalid');
    const token = t.deps.registry.sandboxStore.simulatePurchase({ productId: 'uyelik', basePlanId: 'aylik', months: 1, accountId: storeAccountId(t.deps, s.userId) });
    await inject('POST', '/api/membership/google-play/verify', s.headers, { productId: 'uyelik', purchaseToken: token });
    t.deps.registry.sandboxStore.update(token, { state: 'EXPIRED', expiresAt: new Date(Date.now() - 1000), autoRenewing: false });
    const body = (id: string) => ({
      message: { messageId: id, data: Buffer.from(JSON.stringify({ packageName: 'com.test.suodeme', subscriptionNotification: { notificationType: 13, purchaseToken: token, subscriptionId: 'uyelik' } })).toString('base64') },
      subscription: 'projects/x/subscriptions/y',
    });
    expect((await t.app.inject({ method: 'POST', url: '/api/webhooks/google-play/rtdn', payload: body('m1') })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: '/api/webhooks/google-play/rtdn?token=yanlis-belirtec-yanlis-belirtec', payload: body('m1') })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: `/api/webhooks/google-play/rtdn?token=${rtdn}`, payload: body('m1') })).statusCode).toBe(200);
    expect((await inject('GET', '/api/membership', s.headers)).json().hasAccess).toBe(false);
  });

  it('uygulama doğrulamayı gönderemediyse bildirim kullanıcıyı mağaza hesap kimliğinden bulur', async () => {
    const admin = await superAdmin(t);
    await setupStore(admin);
    const rtdn = 'rtdn_test_token_abcdefghijklmnop';
    await inject('PUT', '/api/admin/membership/store/secrets', admin.headers, { kind: 'RTDN_TOKEN', value: rtdn });
    const s = await plainUser('lost@test.invalid');
    const token = t.deps.registry.sandboxStore.simulatePurchase({ productId: 'uyelik', basePlanId: 'aylik', months: 1, accountId: storeAccountId(t.deps, s.userId) });
    const payload = { message: { messageId: 'm2', data: Buffer.from(JSON.stringify({ subscriptionNotification: { notificationType: 4, purchaseToken: token } })).toString('base64') } };
    expect((await t.app.inject({ method: 'POST', url: `/api/webhooks/google-play/rtdn?token=${rtdn}`, payload })).statusCode).toBe(200);
    expect((await inject('GET', '/api/membership', s.headers)).json().hasAccess).toBe(true);
  });
});

describe('Doğrudan tahsilat (aracı yok, komisyon yok)', () => {
  it('kullanıcıdan hizmet bedeli alınmaz', async () => {
    const { session, cardId } = await userWithCard(t, 'fee@test.invalid');
    const q = (await inject('POST', '/api/topups/quote', session.headers, { waterCardId: cardId, amountMinor: 5000 })).json();
    expect(q.feeMinor).toBe(0);
    expect(q.totalMinor).toBe(5000);
  });

  it('komisyonlu tarife tanımlanamaz', async () => {
    const admin = await superAdmin(t);
    const r = await inject('POST', '/api/admin/payment-service/fees', admin.headers, {
      transactionType: 'TOPUP', feeType: 'FIXED', fixedFeeMinor: 150, percentBps: 0, minFeeMinor: 0, maxFeeMinor: null, minAmountMinor: 100, maxAmountMinor: 500000, userFacingDescription: 'Komisyon', isSample: true, effectiveFrom: new Date().toISOString(),
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('COMMISSION_NOT_ALLOWED');
  });

  it('canlıya geçiş: tahsilat hesabı idareye bağlanmadan ve Google Play kurulmadan engellenir', async () => {
    const blockers = await t.deps.integrations.liveBlockers(t.deps.db);
    expect(blockers).toContain('Etkin tahsilat hesabının hangi su idaresine ait olduğu tanımlanmadı.');
    expect(blockers).toContain('Üyelik satışı için Google Play faturalandırması seçilmedi.');
    expect(blockers).toContain('Satışa açık üyelik paketi tanımlanmadı.');
  });

  it('tahsilat hesabı su idaresine bağlanabilir', async () => {
    const admin = await superAdmin(t);
    const { utilityId, providerId } = (await t.deps.db.query(`SELECT (SELECT id FROM water_utilities LIMIT 1) AS "utilityId", (SELECT id FROM payment_providers LIMIT 1) AS "providerId"`)).rows[0];
    expect((await inject('PUT', `/api/admin/payment-service/providers/${providerId}/merchant-utility`, admin.headers, { merchantUtilityId: utilityId })).statusCode).toBe(200);
    const blockers = await t.deps.integrations.liveBlockers(t.deps.db);
    expect(blockers).not.toContain('Etkin tahsilat hesabının hangi su idaresine ait olduğu tanımlanmadı.');
  });
});

describe('Google Play adaptörü', () => {
  it('hizmet hesabıyla OAuth belirteci alır ve subscriptionsv2 yanıtını çözer', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sa = JSON.stringify({ type: 'service_account', client_email: 'svc@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
    const calls: string[] = [];
    const fake = async (url: string, init?: any) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('oauth2')) {
        expect(init.body).toContain('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer');
        return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.test', expires_in: 3600 }), text: async () => '' };
      }
      expect(init.headers.authorization).toBe('Bearer ya29.test');
      return {
        ok: true, status: 200, text: async () => '',
        json: async () => ({
          subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', startTime: '2026-12-01T10:00:00Z', testPurchase: {},
          acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
          externalAccountIdentifiers: { obfuscatedExternalAccountId: 'abc' },
          lineItems: [{ productId: 'uyelik', expiryTime: '2027-01-01T10:00:00Z', autoRenewingPlan: { autoRenewEnabled: true }, offerDetails: { basePlanId: 'aylik' }, latestSuccessfulOrderId: 'GPA.1' }],
        }),
      };
    };
    const gp = new GooglePlayAdapter(fake as any);
    const sub = await gp.getSubscription({ packageName: 'com.test.suodeme', serviceAccountJson: sa }, 'tok');
    expect(sub).toMatchObject({ state: 'GRACE', productId: 'uyelik', basePlanId: 'aylik', autoRenewing: true, acknowledged: true, isTestPurchase: true, orderId: 'GPA.1', obfuscatedAccountId: 'abc' });
    expect(sub!.expiresAt.toISOString()).toBe('2027-01-01T10:00:00.000Z');
    expect(calls[1]).toContain('/applications/com.test.suodeme/purchases/subscriptionsv2/tokens/tok');
    // belirteç önbellekten kullanılır
    await gp.getSubscription({ packageName: 'com.test.suodeme', serviceAccountJson: sa }, 'tok');
    expect(calls.filter((c) => c.includes('oauth2'))).toHaveLength(1);
  });
});

