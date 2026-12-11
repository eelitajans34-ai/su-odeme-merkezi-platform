import { type StoreBillingAdapter, StoreNotConfiguredError } from './types.js';

/** Google Play hesabı ve hizmet hesabı tanımlanana kadar: hiçbir satın alma doğrulanmaz. */
export const notConfiguredStoreAdapter: StoreBillingAdapter = {
  code: 'NONE',
  isSimulator: false,
  async testConnection() {
    return { ok: false, code: 'NOT_CONFIGURED', message: 'Mağaza faturalandırması tanımlı değil. Kurulum bekleniyor.' };
  },
  async getSubscription() {
    throw new StoreNotConfiguredError();
  },
  async acknowledge() {
    throw new StoreNotConfiguredError();
  },
};
