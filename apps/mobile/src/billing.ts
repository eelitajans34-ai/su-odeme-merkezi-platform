import { Platform } from 'react-native';

/**
 * Google Play Faturalandırma (üyelik satışı) — expo-iap (OpenIAP) üzerinden.
 *
 * - Satın alma Google Play'in kendi ekranında yapılır; ödeme bilgisi uygulamaya gelmez.
 * - Satın alma sonucu (purchaseToken) sunucuya gönderilir; sunucu Google Play Developer API ile doğrular.
 *   Uygulama tarafında "satın alındı" bilgisine güvenilmez.
 * - Sunucu doğruladıktan sonra işlem kapatılır (finishTransaction). Google 3 gün içinde onay ister.
 * - expo-iap yerel modül gerektirir: Expo Go'da çalışmaz, EAS geliştirme/yayın derlemesi gerekir.
 *   Modül yoksa (Expo Go / iOS) satın alma kapalı gösterilir.
 */
let iap: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  iap = Platform.OS === 'android' ? require('expo-iap') : null;
} catch {
  iap = null;
}

export const billingAvailable = () => !!iap;

export interface StoreOffer {
  productId: string;
  basePlanId: string;
  offerToken: string;
  displayPrice: string | null;
}

let connected = false;
async function connect() {
  if (!iap) throw new Error('Uygulama içi satın alma bu sürümde kullanılamıyor.');
  if (!connected) connected = !!(await iap.initConnection());
  if (!connected) throw new Error('Google Play bağlantısı kurulamadı.');
}

/** Paketlerin Play Console'daki temel planlarını (fiyat ve teklif belirteci) getirir. */
export async function loadOffers(productIds: string[]): Promise<StoreOffer[]> {
  await connect();
  const products: any[] = (await iap.fetchProducts({ skus: [...new Set(productIds)], type: 'subs' })) ?? [];
  const out: StoreOffer[] = [];
  for (const p of products) {
    for (const o of p.subscriptionOffers ?? []) {
      if (!o.offerTokenAndroid || !o.basePlanIdAndroid) continue;
      out.push({ productId: p.id, basePlanId: o.basePlanIdAndroid, offerToken: o.offerTokenAndroid, displayPrice: o.displayPrice ?? p.displayPrice ?? null });
    }
  }
  return out;
}

/**
 * Satın alma akışını başlatır; sonuç dinleyiciyle gelir.
 * `accountId` sunucunun verdiği hesap özetidir: satın alma bu hesaba bağlanır, başka hesaba aktarılamaz.
 */
export async function purchase(offer: StoreOffer, accountId: string, onToken: (productId: string, purchaseToken: string) => Promise<void>) {
  await connect();
  return new Promise<void>((resolve, reject) => {
    const ok = iap.purchaseUpdatedListener(async (p: any) => {
      if (p.productId !== offer.productId || !p.purchaseToken) return;
      cleanup();
      try {
        await onToken(p.productId, p.purchaseToken);
        await iap.finishTransaction({ purchase: p, isConsumable: false }).catch(() => undefined);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
    const err = iap.purchaseErrorListener((e: any) => {
      cleanup();
      reject(new Error(e?.code === 'user-cancelled' ? 'Satın alma iptal edildi.' : e?.message ?? 'Satın alma tamamlanamadı.'));
    });
    function cleanup() {
      ok?.remove?.();
      err?.remove?.();
    }
    iap
      .requestPurchase({
        type: 'subs',
        request: { google: { skus: [offer.productId], subscriptionOffers: [{ sku: offer.productId, offerToken: offer.offerToken }], obfuscatedAccountId: accountId.slice(0, 64) } },
      })
      .catch((e: any) => {
        cleanup();
        reject(e);
      });
  });
}
