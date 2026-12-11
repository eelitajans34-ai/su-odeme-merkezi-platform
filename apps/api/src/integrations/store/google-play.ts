import { createSign } from 'node:crypto';
import type { StoreBillingAdapter, StoreContext, StoreSubscriptionState, VerifiedStoreSubscription } from './types.js';
import { StoreNotConfiguredError } from './types.js';

/**
 * Google Play Developer API (androidpublisher v3) ile abonelik doğrulama.
 *
 * - Kimlik doğrulama: Google Cloud hizmet hesabı (JSON anahtar) → OAuth 2.0 JWT bearer akışı,
 *   kapsam `https://www.googleapis.com/auth/androidpublisher`. Hizmet hesabı Play Console'da
 *   "Finansal verileri görüntüleme / siparişleri yönetme" izinleriyle davet edilmiş olmalıdır.
 * - Durum: `purchases.subscriptionsv2.get`
 * - Onay: `purchases.subscriptions.acknowledge` (onaylanmayan satın alma 3 gün sonra iade edilir)
 *
 * Belgeler: https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.subscriptionsv2
 */
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3';

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const STATE_MAP: Record<string, StoreSubscriptionState> = {
  SUBSCRIPTION_STATE_PENDING: 'PENDING',
  SUBSCRIPTION_STATE_ACTIVE: 'ACTIVE',
  SUBSCRIPTION_STATE_PAUSED: 'PAUSED',
  SUBSCRIPTION_STATE_IN_GRACE_PERIOD: 'GRACE',
  SUBSCRIPTION_STATE_ON_HOLD: 'ON_HOLD',
  SUBSCRIPTION_STATE_CANCELED: 'CANCELED',
  SUBSCRIPTION_STATE_EXPIRED: 'EXPIRED',
  SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: 'EXPIRED',
};

export class GooglePlayAdapter implements StoreBillingAdapter {
  readonly code = 'GOOGLE_PLAY';
  readonly isSimulator = false;
  private token: { value: string; exp: number; key: string } | null = null;

  constructor(private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike, private readonly nowMs: () => number = Date.now) {}

  async testConnection(ctx: StoreContext) {
    try {
      const { pkg, sa } = this.require(ctx);
      const access = await this.accessToken(sa);
      // Abonelik ürünlerini listelemek hem yetkiyi hem paket adını doğrular
      const r = await this.fetchImpl(`${API}/applications/${encodeURIComponent(pkg)}/subscriptions?pageSize=1`, { headers: { authorization: `Bearer ${access}` } });
      if (!r.ok) return { ok: false, code: `HTTP_${r.status}`, message: `Google Play API isteği reddetti (HTTP ${r.status}). Paket adını ve hizmet hesabı izinlerini kontrol edin.` };
      return { ok: true, code: 'OK', message: 'Google Play Developer API erişilebilir.' };
    } catch (e: any) {
      return { ok: false, code: e?.code ?? 'ERROR', message: String(e?.message ?? 'Bağlantı kurulamadı').slice(0, 300) };
    }
  }

  async getSubscription(ctx: StoreContext, purchaseToken: string): Promise<VerifiedStoreSubscription | null> {
    const { pkg, sa } = this.require(ctx);
    const access = await this.accessToken(sa);
    const r = await this.fetchImpl(`${API}/applications/${encodeURIComponent(pkg)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`, {
      headers: { authorization: `Bearer ${access}` },
    });
    if (r.status === 404 || r.status === 410 || r.status === 400) return null;
    if (!r.ok) throw new Error(`Google Play abonelik sorgusu başarısız (HTTP ${r.status})`);
    return parseSubscriptionV2(await r.json());
  }

  async acknowledge(ctx: StoreContext, input: { productId: string; purchaseToken: string }) {
    const { pkg, sa } = this.require(ctx);
    const access = await this.accessToken(sa);
    const r = await this.fetchImpl(
      `${API}/applications/${encodeURIComponent(pkg)}/purchases/subscriptions/${encodeURIComponent(input.productId)}/tokens/${encodeURIComponent(input.purchaseToken)}:acknowledge`,
      { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' }, body: '{}' },
    );
    // Zaten onaylanmış satın almada Google 400 dönebilir; durum bir sonraki sorguda doğrulanır.
    if (!r.ok && r.status !== 400) throw new Error(`Google Play onay isteği başarısız (HTTP ${r.status})`);
  }

  private require(ctx: StoreContext): { pkg: string; sa: ServiceAccount } {
    if (!ctx.packageName || !ctx.serviceAccountJson) throw new StoreNotConfiguredError('Google Play paket adı veya hizmet hesabı anahtarı tanımlı değil.');
    let sa: ServiceAccount;
    try {
      sa = JSON.parse(ctx.serviceAccountJson);
    } catch {
      throw new StoreNotConfiguredError('Hizmet hesabı anahtarı geçerli bir JSON değil.');
    }
    if (!sa.client_email || !sa.private_key) throw new StoreNotConfiguredError('Hizmet hesabı anahtarında client_email/private_key yok.');
    return { pkg: ctx.packageName, sa };
  }

  private async accessToken(sa: ServiceAccount): Promise<string> {
    const now = Math.floor(this.nowMs() / 1000);
    if (this.token && this.token.key === sa.client_email && this.token.exp - 60 > now) return this.token.value;
    const tokenUri = sa.token_uri ?? 'https://oauth2.googleapis.com/token';
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600 }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const sig = signer.sign(sa.private_key).toString('base64url');
    const r = await this.fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${sig}` }).toString(),
    });
    if (!r.ok) throw Object.assign(new Error(`Google OAuth erişim belirteci alınamadı (HTTP ${r.status}).`), { code: 'OAUTH_FAILED' });
    const j = await r.json();
    this.token = { value: j.access_token, exp: now + Number(j.expires_in ?? 3600), key: sa.client_email };
    return j.access_token;
  }
}

/** subscriptionsv2 yanıtını iç modele çevirir. En geç biten satır kalemi esas alınır. */
export function parseSubscriptionV2(j: any): VerifiedStoreSubscription {
  const items: any[] = Array.isArray(j?.lineItems) ? j.lineItems : [];
  if (!items.length) throw new Error('Google Play yanıtında abonelik kalemi yok');
  const item = items.reduce((a, b) => (new Date(b.expiryTime).getTime() > new Date(a.expiryTime).getTime() ? b : a));
  const expiresAt = new Date(item.expiryTime);
  if (Number.isNaN(expiresAt.getTime())) throw new Error('Google Play yanıtında bitiş zamanı geçersiz');
  return {
    state: STATE_MAP[j.subscriptionState] ?? 'PENDING',
    productId: String(item.productId),
    basePlanId: item.offerDetails?.basePlanId ?? null,
    startsAt: j.startTime ? new Date(j.startTime) : new Date(),
    expiresAt,
    autoRenewing: !!item.autoRenewingPlan?.autoRenewEnabled,
    orderId: item.latestSuccessfulOrderId ?? j.latestOrderId ?? null,
    acknowledged: j.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
    isTestPurchase: !!j.testPurchase,
    linkedPurchaseToken: j.linkedPurchaseToken ?? null,
    obfuscatedAccountId: j.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
  };
}

const b64url = (s: string) => Buffer.from(s).toString('base64url');
