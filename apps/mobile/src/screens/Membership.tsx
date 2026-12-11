import React from 'react';
import { Linking, ScrollView } from 'react-native';
import { api, tl } from '../api';
import { billingAvailable, loadOffers, purchase, type StoreOffer } from '../billing';
import { Button, Card, ErrorText, H, P, Row, Screen, dt, useLoad } from '../ui';

type Plan = { id: string; name: string; description: string | null; periodMonths: number; priceMinor: number; googlePlayProductId: string; googlePlayBasePlanId: string };
type Status = {
  required: boolean; exempt: boolean; hasAccess: boolean; storeAccountId: string; notice: string;
  current: { source: string; status: string; planName: string | null; expiresAt: string; autoRenewing: boolean } | null;
  last: { expiresAt: string } | null;
  plans: Plan[];
  store: { enabled: boolean; isSimulator: boolean; packageName: string | null };
};

/** Üyelik: aylık/çok aylık paketler Google Play üzerinden satın alınır; erişim sunucu doğrulamasıyla açılır. */
export function MembershipScreen() {
  const m = useLoad<Status>('/api/membership');
  const [offers, setOffers] = React.useState<StoreOffer[]>([]);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [done, setDone] = React.useState(false);
  const d = m.data;

  React.useEffect(() => {
    if (!d?.store.enabled || d.store.isSimulator || !billingAvailable() || !d.plans.length) return;
    loadOffers(d.plans.map((p) => p.googlePlayProductId)).then(setOffers).catch(setError);
  }, [d]);

  async function buy(p: Plan) {
    setBusy(p.id); setError(null); setDone(false);
    try {
      if (d!.store.isSimulator) {
        await api('/api/sandbox/store/purchase', { body: { planId: p.id } });
      } else {
        const offer = offers.find((o) => o.productId === p.googlePlayProductId && o.basePlanId === p.googlePlayBasePlanId);
        if (!offer) throw new Error('Paket Google Play\'de bulunamadı. Lütfen daha sonra tekrar deneyin.');
        await purchase(offer, d!.storeAccountId, async (productId, purchaseToken) => {
          await api('/api/membership/google-play/verify', { body: { productId, purchaseToken } });
        });
      }
      setDone(true);
      await m.reload();
    } catch (e) { setError(e); } finally { setBusy(null); }
  }

  const canBuy = !!d?.store.enabled && (d.store.isSimulator || billingAvailable());
  return (
    <Screen>
      <ScrollView>
        <ErrorText error={error ?? m.error} />
        {done && <Card><P>Üyeliğiniz etkinleştirildi. Teşekkürler!</P></Card>}
        {d && (
          <>
            <Card>
              <H>Üyelik durumu</H>
              {d.current ? (
                <>
                  <Row k="Paket" v={d.current.planName ?? (d.current.source === 'TRIAL' ? 'Ücretsiz deneme' : 'Üyelik')} />
                  <Row k="Bitiş" v={dt(d.current.expiresAt)} />
                  <Row k="Yenileme" v={d.current.autoRenewing ? 'Otomatik' : 'Kapalı'} />
                  {d.current.source === 'GOOGLE_PLAY' && d.store.packageName && (
                    <Button kind="secondary" title="Google Play'de aboneliği yönet" onPress={() => Linking.openURL(`https://play.google.com/store/account/subscriptions?package=${d.store.packageName}`)} />
                  )}
                </>
              ) : d.exempt ? (
                <P>Şu anda üyelik gerekmiyor.</P>
              ) : (
                <P>{d.last ? `Üyeliğinizin süresi ${dt(d.last.expiresAt)} tarihinde doldu.` : 'Henüz üyeliğiniz yok.'} Kart yükleme ve fatura ödeme için bir paket seçin.</P>
              )}
            </Card>
            {d.plans.map((p) => {
              const offer = offers.find((o) => o.productId === p.googlePlayProductId && o.basePlanId === p.googlePlayBasePlanId);
              return (
                <Card key={p.id}>
                  <H>{p.name}</H>
                  <P>{offer?.displayPrice ?? tl(p.priceMinor)} / {p.periodMonths === 1 ? 'ay' : `${p.periodMonths} ay`}</P>
                  {p.description ? <P muted>{p.description}</P> : null}
                  <Button title={d.store.isSimulator ? 'TEST satın al' : 'Satın al'} disabled={!canBuy} busy={busy === p.id} onPress={() => buy(p)} />
                </Card>
              );
            })}
            {!d.plans.length && <Card><P muted>Paketler yakında burada olacak.</P></Card>}
            {!canBuy && d.plans.length > 0 && <Card><P muted>Uygulama içi satın alma şu anda kullanılamıyor.</P></Card>}
            <P muted>{d.notice}</P>
          </>
        )}
      </ScrollView>
    </Screen>
  );
}
