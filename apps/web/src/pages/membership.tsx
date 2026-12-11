import { Link } from 'react-router-dom';
import { api, dt, tl } from '../api';
import { useAuth } from '../auth';
import { ErrorBox, Loading, Msg, useAction, useLoad } from '../components/ui';

const SOURCE: Record<string, string> = { GOOGLE_PLAY: 'Google Play', ADMIN_GRANT: 'Hediye / yönetici tanımı', TRIAL: 'Ücretsiz deneme' };

/** Üyelik durumu ve paketler. Satın alma Android uygulamasında Google Play ile yapılır; üyelik hesaba bağlıdır, web'de de geçerlidir. */
export function Membership() {
  const m = useLoad<any>('/api/membership');
  const a = useAction();
  const d = m.data;
  return (
    <>
      <h1>Üyeliğim</h1>
      <ErrorBox error={a.error ?? m.error} /><Msg message={a.message} />
      <Loading loading={m.loading}>
        {d && (
          <>
            {d.exempt && !d.required && <div className="alert">Şu anda üyelik zorunlu değil; tüm özellikleri kullanabilirsiniz.</div>}
            {d.current ? (
              <div className="card">
                <h2 style={{ marginTop: 0 }}>{d.current.planName ?? SOURCE[d.current.source]} <span className="badge ok">Geçerli</span> {d.current.isTestPurchase && <span className="badge test">TEST</span>}</h2>
                <p>Bitiş: <strong>{dt(d.current.expiresAt)}</strong>{d.current.autoRenewing ? ' · otomatik yenilenir' : d.current.source === 'GOOGLE_PLAY' ? ' · otomatik yenileme kapalı' : ''}</p>
                {d.current.source === 'GOOGLE_PLAY' && <p className="muted">İptal veya paket değişikliği Google Play → Ödemeler ve abonelikler bölümünden yapılır.</p>}
              </div>
            ) : !d.exempt && (
              <div className="alert warn" role="status">
                {d.last ? <>Üyeliğinizin süresi {dt(d.last.expiresAt)} tarihinde doldu.</> : <>Henüz bir üyeliğiniz yok.</>} Kart yükleme, fatura ödeme ve abonelik işlemleri için bir paket seçin. Geçmiş işlemlerinizi ve makbuzlarınızı görmeye devam edebilirsiniz.
              </div>
            )}
            <h2>Paketler</h2>
            {d.plans.length === 0 && <p className="muted">Paketler yakında burada olacak.</p>}
            <div className="grid">
              {d.plans.map((p: any) => (
                <div className="card" key={p.id}>
                  <h3 style={{ marginTop: 0 }}>{p.name}</h3>
                  <p><strong>{tl(p.priceMinor)}</strong> / {p.periodMonths === 1 ? 'ay' : `${p.periodMonths} ay`}</p>
                  {p.description && <p className="muted">{p.description}</p>}
                  {d.store.isSimulator ? (
                    <button disabled={a.busy} onClick={async () => { if (await a.run(() => api('/api/sandbox/store/purchase', { body: { planId: p.id } }), 'TEST satın alması tamamlandı (gerçek ödeme alınmadı).')) m.reload(); }}>TEST satın al</button>
                  ) : (
                    <p className="muted">Satın almak için Android uygulamasında Üyeliğim ekranını açın.</p>
                  )}
                </div>
              ))}
            </div>
            <p className="muted">{d.notice}</p>
          </>
        )}
      </Loading>
    </>
  );
}

/** Üyeliği olmayan kullanıcıya üstte gösterilen uyarı. */
export function MembershipBanner() {
  const { me } = useAuth();
  const m = useLoad<any>(me ? '/api/membership' : null, [me?.id]);
  if (!me || !m.data || m.data.hasAccess) return null;
  return <div className="mode-banner" role="status">Üyeliğiniz yok veya süresi doldu. <Link to="/uyelik">Paketleri görün</Link></div>;
}
