import React from 'react';
import { ScrollView } from 'react-native';
import { api, setToken } from '../api';
import { Button, Card, H, P, Screen, useLoad } from '../ui';

export function HomeScreen({ navigation, onSignedOut }: { navigation: any; onSignedOut: () => void }) {
  async function logout() {
    await api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
    await setToken(null);
    onSignedOut();
  }
  const m = useLoad<{ hasAccess: boolean; current: { expiresAt: string } | null }>('/api/membership');
  return (
    <Screen>
      <ScrollView>
        {m.data && !m.data.hasAccess && (
          <Card>
            <P>Üyeliğiniz yok veya süresi doldu. Kart yükleme ve fatura ödeme için bir paket seçin.</P>
            <Button title="Paketleri gör" onPress={() => navigation.navigate('Membership')} />
          </Card>
        )}
        <Card>
          <H>Su Ödeme Merkezi</H>
          <P muted>Su kartı yükleme ve fatura ödeme. Ödemenin tamamı doğrudan su idaresine aktarılır; ek hizmet bedeli alınmaz. Kart bilgileriniz bu uygulamada saklanmaz.</P>
          <Button title="Üyeliğim" onPress={() => navigation.navigate('Membership')} />
          <Button title="Aboneliklerim" onPress={() => navigation.navigate('Subscriptions')} />
          <Button title="Kart yükle" onPress={() => navigation.navigate('Topup')} />
          <Button title="Fatura öde" onPress={() => navigation.navigate('Bills')} />
          <Button title="İşlem geçmişi" onPress={() => navigation.navigate('Transactions')} />
          <Button title="Bildirimler" onPress={() => navigation.navigate('Notifications')} />
          <Button title="Çıkış yap" kind="secondary" onPress={logout} />
        </Card>
      </ScrollView>
    </Screen>
  );
}
