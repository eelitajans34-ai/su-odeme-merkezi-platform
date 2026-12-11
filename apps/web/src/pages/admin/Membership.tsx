import { useState } from 'react';
import { api, dt, tl } from '../../api';
import { Loading, Msg, useAction, useLoad } from '../../components/ui';
import { AdminError, SecretMeta } from './common';

const blankPlan = { id: '', code: '', name: '', description: '', periodMonths: '1', price: '', googlePlayProductId: '', googlePlayBasePlanId: '', isActive: false, sortOrder: '0' };

/**
 * Üyelik ve paketler (süper yönetici).
 * Sözleşmeye bağlı tüm değerler (paket fiyatları, Google Play kimlikleri, hizmet hesabı) buradan girilir.
 */
export function MembershipAdmin() {
  const o = useLoad<any>('/api/admin/membership/overview');
  const a = useAction();
  const d = o.data;
  return (
    <>
      <h1>Üyelik ve Paketler</h1>
      <div className="alert">Platformun geliri yalnızca uygulama üyeliğidir. Kart yükleme ve fatura ödemelerinde para doğrudan su idaresinin tahsilat hesabına gider; hizmet bedeli/komisyon alınmaz.</div>
      <AdminError error={a.error ?? o.error} onVerified={o.reload} /><Msg message={a.message} />
      <Loading loading={o.loading}>
        {d && (
          <>
            <div className="grid">
              <div className="card"><div className="muted">Geçerli üyeliği olan</div><strong>{d.counts.active_members}</strong></div>
              <div className="card"><div className="muted">Google Play ile ödeyen</div><strong>{d.counts.paying_members}</strong></div>
              <div className="card"><div className="muted">Denemede</div><strong>{d.counts.trial_members}</strong></div>
              <div className="card"><div className="muted">Son 30 günde süresi dolan</div><strong>{d.counts.expired_30d}</strong></div>
            </div>
            {!d.readiness.ok && <div className="alert warn"><strong>Satışa başlamadan önce tamamlanacaklar:</strong><ul>{d.readiness.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul></div>}
            <Settings s={d.settings} a={a} reload={o.reload} />
            <Store st={d.store} a={a} reload={o.reload} />
            <Plans plans={d.plans} a={a} reload={o.reload} />
            <Members a={a} plans={d.plans} />
          </>
        )}
      </Loading>
    </>
  );
}

type Act = ReturnType<typeof useAction>;

function Settings({ s, a, reload }: { s: any; a: Act; reload: () => void }) {
  const [f, setF] = useState({ required: s.required, trialDays: String(s.trialDays) });
  return (
    <div className="card">
      <h2>Erişim kuralı</h2>
      <form onSubmit={async (e) => { e.preventDefault(); if (await a.run(() => api('/api/admin/membership/settings', { method: 'PUT', body: { required: f.required, trialDays: Number(f.trialDays) } }), 'Kaydedildi.')) reload(); }}>
        <label className="row" style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: 'auto' }} checked={f.required} onChange={(e) => setF({ ...f, required: e.target.checked })} /> Üyelik zorunlu (süresi dolan kullanıcı kart yükleme, fatura ödeme ve abonelik işlemlerini kullanamaz)</label>
        <label htmlFor="td">Yeni kullanıcıya ücretsiz deneme (gün, 0 = yok)</label>
        <input id="td" inputMode="numeric" value={f.trialDays} onChange={(e) => setF({ ...f, trialDays: e.target.value })} style={{ maxWidth: 120 }} />
        <button style={{ marginTop: 8 }} disabled={a.busy}>Kaydet</button>
      </form>
    </div>
  );
}

function Store({ st, a, reload }: { st: any; a: Act; reload: () => void }) {
  const [f, setF] = useState({ adapterCode: st.adapterCode, packageName: st.packageName ?? '' });
  const [secret, setSecret] = useState<{ kind: 'SERVICE_ACCOUNT' | 'RTDN_TOKEN'; value: string } | null>(null);
  return (
    <div className="card">
      <h2>Google Play Faturalandırma</h2>
      <dl className="kv">
        <dt>Adaptör</dt><dd>{st.adapterCode}{st.adapterCode === 'NONE' && ' (Kurulum bekleniyor)'}</dd>
        <dt>Paket adı</dt><dd>{st.packageName ?? '—'}</dd>
        <dt>Hizmet hesabı anahtarı</dt><dd><SecretMeta m={st.serviceAccount} /></dd>
        <dt>Bildirim (RTDN) belirteci</dt><dd><SecretMeta m={st.rtdnToken} /></dd>
        <dt>Pub/Sub push adresi</dt><dd><code>{st.rtdnEndpoint}</code></dd>
        <dt>Bağlantı testi</dt><dd>{st.lastConnectionTestOk == null ? 'Yapılmadı' : st.lastConnectionTestOk ? `Başarılı (${dt(st.lastConnectionTestAt)})` : `Başarısız: ${st.lastConnectionError}`}</dd>
        <dt>Son bildirim</dt><dd>{dt(st.lastNotificationAt)}</dd>
      </dl>
      <form onSubmit={async (e) => { e.preventDefault(); if (await a.run(() => api('/api/admin/membership/store', { method: 'PUT', body: { adapterCode: f.adapterCode, packageName: f.packageName || null } }), 'Kaydedildi. Bağlantı testini yeniden yapın.')) reload(); }}>
        <label htmlFor="sa">Adaptör</label>
        <select id="sa" value={f.adapterCode} onChange={(e) => setF({ ...f, adapterCode: e.target.value })}>
          {st.availableAdapters.map((x: any) => <option key={x.code} value={x.code}>{x.code}{x.isSimulator ? ' (simülatör — yalnızca test)' : x.code === 'NONE' ? ' (kurulum bekleniyor)' : ''}</option>)}
        </select>
        <label htmlFor="pk">Uygulama paket adı (Play Console'daki, ör. com.firma.suodeme)</label>
        <input id="pk" value={f.packageName} onChange={(e) => setF({ ...f, packageName: e.target.value.trim() })} />
        <div className="row" style={{ marginTop: 8 }}>
          <button disabled={a.busy}>Kaydet</button>
          <button type="button" className="secondary" onClick={() => setSecret({ kind: 'SERVICE_ACCOUNT', value: '' })}>Hizmet hesabı anahtarı gir</button>
          <button type="button" className="secondary" onClick={() => setSecret({ kind: 'RTDN_TOKEN', value: '' })}>Bildirim belirteci gir</button>
          <button type="button" className="secondary" onClick={async () => { const r = await a.run(() => api('/api/admin/membership/store/test', { method: 'POST' })); if (r) a.setError(r.ok ? null : { message: `Bağlantı testi başarısız: ${r.message}` }); reload(); }}>Bağlantı testi</button>
        </div>
      </form>
      {secret && (
        <form className="card" onSubmit={async (e) => { e.preventDefault(); if (await a.run(() => api('/api/admin/membership/store/secrets', { method: 'PUT', body: { kind: secret.kind, value: secret.value } }), 'Kaydedildi. Değer bir daha gösterilmez.')) { setSecret(null); reload(); } }}>
          {secret.kind === 'SERVICE_ACCOUNT' ? (
            <>
              <label htmlFor="sj">Hizmet hesabı JSON anahtarı (Google Cloud → IAM → Hizmet hesapları → Anahtar → JSON). Hesap Play Console → Kullanıcılar ve izinler'de davet edilmiş olmalı.</label>
              <textarea id="sj" rows={6} autoComplete="off" spellCheck={false} value={secret.value} onChange={(e) => setSecret({ ...secret, value: e.target.value })} />
            </>
          ) : (
            <>
              <label htmlFor="rt">Bildirim belirteci (en az 24 karakter; Pub/Sub push adresindeki ?token= değeriyle aynı olmalı)</label>
              <input id="rt" type="password" autoComplete="off" value={secret.value} onChange={(e) => setSecret({ ...secret, value: e.target.value })} />
            </>
          )}
          <div className="row" style={{ marginTop: 8 }}><button>Kaydet</button><button type="button" className="secondary" onClick={() => setSecret(null)}>Vazgeç</button></div>
        </form>
      )}
    </div>
  );
}

function Plans({ plans, a, reload }: { plans: any[]; a: Act; reload: () => void }) {
  const [f, setF] = useState<typeof blankPlan | null>(null);
  return (
    <div className="card">
      <h2>Üyelik paketleri</h2>
      <p className="muted">Fiyat Google Play Console'daki temel plan fiyatıyla aynı girilmelidir; kullanıcıdan tahsil edilen tutarı Google belirler. Taslak paket (satışa kapalı) eksik bilgiyle kaydedilebilir.</p>
      <div className="table-wrap"><table>
        <thead><tr><th>Paket</th><th>Süre</th><th>Fiyat</th><th>Google Play ürün / temel plan</th><th>Durum</th><th></th></tr></thead>
        <tbody>
          {plans.length === 0 && <tr><td colSpan={6} className="muted">Henüz paket yok.</td></tr>}
          {plans.map((p) => (
            <tr key={p.id}>
              <td>{p.name} <span className="muted">({p.code})</span></td><td>{p.periodMonths} ay</td><td>{p.priceMinor == null ? '—' : tl(p.priceMinor)}</td>
              <td>{p.googlePlayProductId ?? '—'} / {p.googlePlayBasePlanId ?? '—'}</td>
              <td>{p.isActive ? <span className="badge ok">Satışta</span> : <span className="badge warn">Taslak</span>}</td>
              <td><button className="secondary" onClick={() => setF({ id: p.id, code: p.code, name: p.name, description: p.description ?? '', periodMonths: String(p.periodMonths), price: p.priceMinor == null ? '' : String(p.priceMinor / 100), googlePlayProductId: p.googlePlayProductId ?? '', googlePlayBasePlanId: p.googlePlayBasePlanId ?? '', isActive: p.isActive, sortOrder: String(p.sortOrder) })}>Düzenle</button></td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {!f && <button style={{ marginTop: 8 }} onClick={() => setF({ ...blankPlan })}>Paket ekle</button>}
      {f && (
        <form onSubmit={async (e) => {
          e.preventDefault();
          const price = f.price.trim() ? Math.round(Number(f.price.replace(',', '.')) * 100) : null;
          const body = { code: f.code, name: f.name, description: f.description || null, periodMonths: Number(f.periodMonths), priceMinor: price, googlePlayProductId: f.googlePlayProductId || null, googlePlayBasePlanId: f.googlePlayBasePlanId || null, isActive: f.isActive, sortOrder: Number(f.sortOrder) || 0 };
          const ok = await a.run(() => (f.id ? api(`/api/admin/membership/plans/${f.id}`, { method: 'PUT', body }) : api('/api/admin/membership/plans', { body })), 'Paket kaydedildi.');
          if (ok) { setF(null); reload(); }
        }}>
          {([['code', 'Kod (küçük harf, ör. aylik)'], ['name', 'Görünen ad (ör. Aylık paket)'], ['description', 'Açıklama'], ['periodMonths', 'Süre (ay)'], ['price', 'Fiyat (TL, ör. 49,99)'], ['googlePlayProductId', 'Google Play abonelik ürün kimliği'], ['googlePlayBasePlanId', 'Google Play temel plan kimliği'], ['sortOrder', 'Sıra']] as const).map(([k, l]) => (
            <div key={k}><label htmlFor={`p-${k}`}>{l}</label><input id={`p-${k}`} value={(f as any)[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></div>
          ))}
          <label className="row" style={{ fontWeight: 400 }}><input type="checkbox" style={{ width: 'auto' }} checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} /> Satışa açık</label>
          <div className="row" style={{ marginTop: 8 }}><button disabled={a.busy}>Kaydet</button><button type="button" className="secondary" onClick={() => setF(null)}>Vazgeç</button></div>
        </form>
      )}
    </div>
  );
}

function Members({ a, plans }: { a: Act; plans: any[] }) {
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const m = useLoad<any[]>(`/api/admin/membership/members${search ? `?email=${encodeURIComponent(search)}` : ''}`, [search]);
  const users = useLoad<any>(search ? `/api/admin/users?search=${encodeURIComponent(search)}` : null, [search]);
  const [grant, setGrant] = useState<{ userId: string; email: string; days: string; planId: string; note: string } | null>(null);
  const userList: any[] = Array.isArray(users.data) ? users.data : users.data?.items ?? [];
  return (
    <div className="card">
      <h2>Kullanıcı üyelikleri</h2>
      <form className="row" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
        <input aria-label="E-posta ile ara" placeholder="E-posta ile ara" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 320 }} />
        <button className="secondary">Ara</button>
      </form>
      {search && userList.length > 0 && (
        <p>Üyelik tanımla: {userList.slice(0, 10).map((u: any) => <button key={u.id} className="secondary" style={{ marginRight: 6 }} onClick={() => setGrant({ userId: u.id, email: u.email, days: '30', planId: '', note: '' })}>{u.email}</button>)}</p>
      )}
      {grant && (
        <form className="card" onSubmit={async (e) => { e.preventDefault(); if (await a.run(() => api(`/api/admin/membership/users/${grant.userId}/grant`, { body: { days: Number(grant.days), planId: grant.planId || null, note: grant.note } }), 'Üyelik tanımlandı.')) { setGrant(null); m.reload(); } }}>
          <strong>{grant.email}</strong>
          <label htmlFor="gd">Süre (gün)</label><input id="gd" value={grant.days} onChange={(e) => setGrant({ ...grant, days: e.target.value })} style={{ maxWidth: 120 }} />
          <label htmlFor="gp">Paket (isteğe bağlı)</label>
          <select id="gp" value={grant.planId} onChange={(e) => setGrant({ ...grant, planId: e.target.value })}><option value="">—</option>{plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
          <label htmlFor="gn">Gerekçe (denetim kaydına yazılır)</label><input id="gn" value={grant.note} onChange={(e) => setGrant({ ...grant, note: e.target.value })} />
          <div className="row" style={{ marginTop: 8 }}><button>Tanımla</button><button type="button" className="secondary" onClick={() => setGrant(null)}>Vazgeç</button></div>
        </form>
      )}
      <Loading loading={m.loading}>
        <div className="table-wrap"><table>
          <thead><tr><th>Kullanıcı</th><th>Kaynak</th><th>Paket</th><th>Durum</th><th>Bitiş</th><th></th></tr></thead>
          <tbody>{m.data?.map((x) => (
            <tr key={x.id}>
              <td>{x.email}</td><td>{({ GOOGLE_PLAY: 'Google Play', ADMIN_GRANT: 'Yönetici', TRIAL: 'Deneme' } as any)[x.source]}{x.is_test_purchase && <span className="badge test">TEST</span>}</td>
              <td>{x.plan_name ?? '—'}</td><td>{x.status}{x.auto_renewing ? ' · otomatik yenileme' : ''}</td><td>{dt(x.expires_at)}</td>
              <td>
                {x.source === 'GOOGLE_PLAY'
                  ? <button className="secondary" onClick={async () => { await a.run(() => api(`/api/admin/membership/memberships/${x.id}/refresh`, { method: 'POST' }), 'Mağazadan güncellendi.'); m.reload(); }}>Mağazadan yenile</button>
                  : x.status === 'ACTIVE' && <button className="secondary" onClick={async () => { const note = window.prompt('Geri alma gerekçesi'); if (note) { await a.run(() => api(`/api/admin/membership/memberships/${x.id}/revoke`, { body: { note } }), 'Geri alındı.'); m.reload(); } }}>Geri al</button>}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      </Loading>
    </div>
  );
}
