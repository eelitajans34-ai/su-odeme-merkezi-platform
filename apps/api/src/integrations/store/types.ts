/**
 * Uygulama mağazası faturalandırma (üyelik satışı) adaptör arayüzü.
 *
 * Platformun tek geliri uygulama üyeliğidir. Satın alma mağazada (Google Play) yapılır; sunucu,
 * istemcinin bildirdiği satın alma belirtecini her zaman mağazanın sunucu API'sinden doğrular.
 * İstemciden gelen "ödendi" bilgisine asla güvenilmez.
 */
export type StoreSubscriptionState = 'PENDING' | 'ACTIVE' | 'CANCELED' | 'GRACE' | 'ON_HOLD' | 'PAUSED' | 'EXPIRED' | 'REVOKED';

export interface StoreContext {
  packageName: string | null;
  /** Google Cloud hizmet hesabı JSON anahtarı — yalnızca bellekte; asla günlüğe yazılmaz */
  serviceAccountJson: string | null;
}

export interface VerifiedStoreSubscription {
  state: StoreSubscriptionState;
  productId: string;
  basePlanId: string | null;
  startsAt: Date;
  expiresAt: Date;
  autoRenewing: boolean;
  orderId: string | null;
  acknowledged: boolean;
  isTestPurchase: boolean;
  /** Yükseltme/yeniden abonelikte önceki satın alma belirteci (eski kayıt geçersiz kılınır) */
  linkedPurchaseToken: string | null;
  /** Satın alma sırasında uygulamanın mağazaya ilettiği hesap kimliği (obfuscatedAccountId) */
  obfuscatedAccountId: string | null;
}

export interface StoreBillingAdapter {
  readonly code: string;
  readonly isSimulator: boolean;
  testConnection(ctx: StoreContext): Promise<{ ok: boolean; code: string; message: string }>;
  /** Mağazadan aboneliğin güncel durumunu getirir. Belirteç geçersizse `null`. */
  getSubscription(ctx: StoreContext, purchaseToken: string): Promise<VerifiedStoreSubscription | null>;
  /** Satın almayı onaylar (Google Play: 3 gün içinde onaylanmayan satın alma iade edilir). */
  acknowledge(ctx: StoreContext, input: { productId: string; purchaseToken: string }): Promise<void>;
}

export class StoreNotConfiguredError extends Error {
  readonly code = 'STORE_BILLING_NOT_CONFIGURED';
  constructor(message = 'Mağaza faturalandırması yapılandırılmadı (Kurulum bekleniyor).') {
    super(message);
  }
}
