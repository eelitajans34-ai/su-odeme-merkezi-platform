import { randomUUID } from 'node:crypto';
import type { StoreBillingAdapter, StoreSubscriptionState, VerifiedStoreSubscription } from './types.js';

/**
 * UYGULAMA İÇİ MAĞAZA SİMÜLATÖRÜ — GERÇEK SATIN ALMA YOKTUR.
 * Yalnızca geliştirme/test ortamında kullanılabilir (üretimde kayıt defteri reddeder).
 */
export class SandboxStoreAdapter implements StoreBillingAdapter {
  readonly code = 'SANDBOX';
  readonly isSimulator = true;
  readonly purchases = new Map<string, VerifiedStoreSubscription>();

  async testConnection() {
    return { ok: true, code: 'SIMULATOR_OK', message: 'Mağaza simülatörü erişilebilir (TEST — gerçek Google Play değildir).' };
  }

  /** Test için satın alma oluşturur ve belirteci döndürür. */
  simulatePurchase(input: { productId: string; basePlanId: string; months: number; now?: Date; state?: StoreSubscriptionState; linkedPurchaseToken?: string | null; accountId?: string | null }) {
    const now = input.now ?? new Date();
    const expiresAt = new Date(now);
    expiresAt.setMonth(expiresAt.getMonth() + input.months);
    const token = `SIMTOKEN-${randomUUID()}`;
    this.purchases.set(token, {
      state: input.state ?? 'ACTIVE',
      productId: input.productId,
      basePlanId: input.basePlanId,
      startsAt: now,
      expiresAt,
      autoRenewing: true,
      orderId: `GPA.SIM-${randomUUID().slice(0, 8)}`,
      acknowledged: false,
      isTestPurchase: true,
      linkedPurchaseToken: input.linkedPurchaseToken ?? null,
      obfuscatedAccountId: input.accountId ?? null,
    });
    return token;
  }

  update(token: string, patch: Partial<VerifiedStoreSubscription>) {
    const p = this.purchases.get(token);
    if (!p) throw new Error('Simülatör satın alması bulunamadı');
    Object.assign(p, patch);
  }

  async getSubscription(_ctx: unknown, purchaseToken: string) {
    const p = this.purchases.get(purchaseToken);
    return p ? { ...p } : null;
  }

  async acknowledge(_ctx: unknown, input: { purchaseToken: string }) {
    const p = this.purchases.get(input.purchaseToken);
    if (p) p.acknowledged = true;
  }
}
