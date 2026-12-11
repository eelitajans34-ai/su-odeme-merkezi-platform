import { notConfiguredPaymentAdapter } from './payment/not-configured.js';
import { SandboxPaymentAdapter } from './payment/sandbox.js';
import type { PaymentProviderAdapter } from './payment/types.js';
import { notConfiguredUtilityAdapter } from './utility/not-configured.js';
import { SandboxUtilityAdapter } from './utility/sandbox.js';
import type { WaterUtilityAdapter } from './utility/types.js';
import { GooglePlayAdapter } from './store/google-play.js';
import { notConfiguredStoreAdapter } from './store/not-configured.js';
import { SandboxStoreAdapter } from './store/sandbox.js';
import type { StoreBillingAdapter } from './store/types.js';

/**
 * Adaptör kayıt defteri.
 * Gerçek sağlayıcı/kurum adaptörleri, resmî doküman ve sözleşme geldikten sonra buraya eklenir.
 * Bu sürümde gerçek adaptör YOKTUR; bu nedenle LIVE işlemler sistem tarafından başlatılamaz.
 */
export class AdapterRegistry {
  readonly sandboxPayment = new SandboxPaymentAdapter();
  readonly sandboxUtility = new SandboxUtilityAdapter();
  readonly sandboxStore = new SandboxStoreAdapter();
  private readonly store = new Map<string, StoreBillingAdapter>();
  private readonly payment = new Map<string, PaymentProviderAdapter>();
  private readonly utility = new Map<string, WaterUtilityAdapter>();

  constructor(private readonly allowSimulators: boolean) {
    this.payment.set('NONE', notConfiguredPaymentAdapter);
    this.utility.set('NONE', notConfiguredUtilityAdapter);
    this.store.set('NONE', notConfiguredStoreAdapter);
    this.store.set('GOOGLE_PLAY', new GooglePlayAdapter());
    if (allowSimulators) {
      this.payment.set('SANDBOX', this.sandboxPayment);
      this.utility.set('SANDBOX', this.sandboxUtility);
      this.store.set('SANDBOX', this.sandboxStore);
    }
  }

  registerPayment(adapter: PaymentProviderAdapter) {
    if (adapter.isSimulator && !this.allowSimulators) throw new Error('Simülatör adaptörleri üretimde kaydedilemez');
    this.payment.set(adapter.code, adapter);
  }

  registerUtility(adapter: WaterUtilityAdapter) {
    if (adapter.isSimulator && !this.allowSimulators) throw new Error('Simülatör adaptörleri üretimde kaydedilemez');
    this.utility.set(adapter.code, adapter);
  }

  getPayment(code: string | null | undefined): PaymentProviderAdapter {
    return this.payment.get(code ?? 'NONE') ?? notConfiguredPaymentAdapter;
  }

  getUtility(code: string | null | undefined): WaterUtilityAdapter {
    return this.utility.get(code ?? 'NONE') ?? notConfiguredUtilityAdapter;
  }

  registerStore(adapter: StoreBillingAdapter) {
    if (adapter.isSimulator && !this.allowSimulators) throw new Error('Simülatör adaptörleri üretimde kaydedilemez');
    this.store.set(adapter.code, adapter);
  }

  getStore(code: string | null | undefined): StoreBillingAdapter {
    return this.store.get(code ?? 'NONE') ?? notConfiguredStoreAdapter;
  }

  availableStoreAdapters() {
    return [...this.store.values()].map((a) => ({ code: a.code, isSimulator: a.isSimulator }));
  }

  availablePaymentAdapters() {
    return [...this.payment.values()].map((a) => ({ code: a.code, isSimulator: a.isSimulator }));
  }

  availableUtilityAdapters() {
    return [...this.utility.values()].map((a) => ({ code: a.code, isSimulator: a.isSimulator }));
  }
}
