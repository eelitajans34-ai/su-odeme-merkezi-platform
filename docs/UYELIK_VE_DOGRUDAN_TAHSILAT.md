# Ücretli üyelik ve doğrudan su idaresine tahsilat

## İş modeli

- Uygulama **ücretlidir**: kullanıcılar aylık (veya çok aylık) paket satın alır. Satış Android'de **Google Play Faturalandırma** ile yapılır.
- Üyeliği olmayan ya da süresi dolan kullanıcı **kart yükleme, fatura sorgulama/ödeme, abonelik ve kart ekleme** işlemlerini yapamaz (API `402 MEMBERSHIP_REQUIRED` döner). Geçmiş işlemler, makbuzlar, bildirimler, destek ve profil açık kalır.
- Kart yükleme ve fatura ödemelerinde para **doğrudan su idaresinin (ör. BUSKİ) kendi sanal POS'una / tahsilat hesabına** gider. Platform aracı değildir; **hizmet bedeli veya komisyon alınmaz** (sunucu ücret hesabı her zaman 0, komisyonlu tarife veritabanı kısıtıyla da engellidir).
- Platformun tek geliri üyelik ücretidir.
- Personel (destek, finans, süper yönetici) üyelikten muaftır.

## Sözleşmeler tamamlandığında süper yöneticinin dolduracağı alanlar

Hiçbir değer kodda sabit değildir; hepsi web panelinden girilir.

### 1. Yönetim → Üyelik ve Paketler

| Alan | Nereden alınır |
|---|---|
| Üyelik zorunlu / deneme süresi (gün) | İş kararı |
| Adaptör | `GOOGLE_PLAY` (üretim dışında test için `SANDBOX`) |
| Uygulama paket adı | Play Console'daki uygulama kimliği (ör. `com.firma.suodeme`; `apps/mobile/app.json` → `android.package` ile aynı olmalı) |
| Hizmet hesabı anahtarı (JSON) | Google Cloud → IAM → Hizmet hesapları → Anahtar oluştur → JSON. Hesap Play Console → Kullanıcılar ve izinler'e davet edilip "Finansal verileri görüntüleme" ve "Siparişleri ve abonelikleri yönetme" izinleri verilmeli |
| Bildirim (RTDN) belirteci | Kendiniz üretin (en az 24 karakter). Google Cloud Pub/Sub'da push aboneliği oluşturup adresi panelde gösterilen `…/api/webhooks/google-play/rtdn?token=<belirteç>` yapın; Play Console → Para kazanma ayarları → Gerçek zamanlı geliştirici bildirimleri'ne konu adını girin |
| Paketler | Her paket için: kod, ad, süre (ay), fiyat (Play Console'daki fiyatla aynı), **Google Play abonelik ürün kimliği** ve **temel plan kimliği**. Bu üç bilgi olmadan paket satışa açılamaz |

Kaydettikten sonra **Bağlantı testi** düğmesine basın.

### 2. Yönetim → Güvenli Ödeme Hizmeti (su idaresinin tahsilat hesabı)

1. Sağlayıcı ekle: su idaresinin sanal POS'u / ödeme API'si (ör. "BUSKİ Sanal POS"). Gerçek adaptör, idarenin/bankanın resmî teknik dokümanı geldiğinde yazılır (`docs/ENTEGRASYON_REHBERI.md`).
2. **Tahsilat hesabının sahibi** olarak ilgili su idaresini seçin. Seçilmezse işlem başlatılamaz ve canlıya geçiş engellenir.
3. API adresi, iş yeri (merchant) numarası, API anahtarı ve webhook sırrını girin; bağlantı testini yapın.
4. "İşlem Limitleri" sekmesinde yalnızca asgari/azami tutar tanımlanır (ücret türü her zaman "Yok").

### 3. Yönetim → Su İdaresi Entegrasyonu

Mevcut ekran: idarenin entegrasyon adresi, kimlik bilgileri, sözleşme ve yetki durumu.

## Akış

1. Mobil uygulama `/api/membership` ile paketleri ve kullanıcıya özgü `storeAccountId` değerini alır.
2. Kullanıcı Google Play ekranında satın alır (`expo-iap`; `obfuscatedAccountId = storeAccountId`).
3. Uygulama `purchaseToken`'ı `POST /api/membership/google-play/verify` ile gönderir. Sunucu Google Play Developer API (`purchases.subscriptionsv2.get`) ile doğrular, satın almayı onaylar (`acknowledge`) ve üyeliği açar. Belirteç başka bir hesaba bağlanamaz; veritabanında yalnızca özet ve şifreli hâli tutulur.
4. Yenileme, iptal, ödeme sorunu (ek süre/askı), iade gibi değişiklikler Google'ın gerçek zamanlı bildirimiyle gelir; sunucu her bildirimde durumu yeniden Google'dan sorgular (bildirim içeriğine güvenilmez).
5. Bildirim kaçarsa çalışan (worker) süresi yaklaşan/dolan ve onaylanmamış satın almaları periyodik olarak yeniden doğrular.

Erişim açan durumlar: `ACTIVE`, `CANCELED` (yenileme kapalı, süre bitene kadar), `GRACE` (Google ek süresi). `ON_HOLD`, `PAUSED`, `EXPIRED`, `REVOKED` erişimi kapatır.

## Bilinen sınırlamalar

- iOS (App Store) satışı henüz yok; Android'de satın alınan üyelik hesaba bağlı olduğu için web'de de geçerlidir.
- `expo-iap` yerel modül gerektirir: Expo Go'da satın alma çalışmaz, EAS ile geliştirme/yayın derlemesi gerekir.
- Şu an tek bir etkin tahsilat hesabı vardır (tek su idaresi: BUSKİ). Birden çok il eklendiğinde idare başına tahsilat hesabı seçimi eklenmelidir.
- Kullanıcıların Google Play aboneliğini iptal/iade işlemi Play Console'dan yapılır; panel yalnızca mağazadan yeniden sorgular.
