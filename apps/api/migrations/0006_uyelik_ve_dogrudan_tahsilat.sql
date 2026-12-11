-- 0006: Ücretli üyelik (aylık paketler, Google Play Faturalandırma) ve doğrudan su idaresine tahsilat
--
-- İş modeli:
--  * Platformun tek geliri uygulama üyeliğidir (aylık/çok aylık paketler, Google Play üzerinden).
--  * Kart yükleme ve fatura ödemelerinde para doğrudan su idaresinin (ör. BUSKİ) kendi sanal POS'una /
--    tahsilat hesabına gider. Platform aracı değildir, hizmet bedeli veya komisyon almaz.
--  * Sözleşmeye bağlı tüm değerler (paket fiyatları, Google Play ürün kimlikleri, hizmet hesabı anahtarı,
--    idarenin sanal POS bilgileri) süper yönetici tarafından panelden girilir; kodda sabit değer yoktur.

-- ---------- Üyelik paketleri ----------
CREATE TABLE membership_plans (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                     text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_-]{2,40}$'),
  name                     text NOT NULL,
  description              text,
  period_months            integer NOT NULL CHECK (period_months BETWEEN 1 AND 12),
  -- Gösterim fiyatı. Asıl tahsil edilen fiyat Google Play Console'da tanımlıdır; ikisi aynı tutulmalıdır.
  price_minor              bigint CHECK (price_minor IS NULL OR price_minor > 0),
  currency                 char(3) NOT NULL DEFAULT 'TRY',
  google_play_product_id   text,                 -- Play Console > Abonelik ürün kimliği
  google_play_base_plan_id text,                 -- Play Console > Temel plan kimliği
  is_active                boolean NOT NULL DEFAULT false,
  sort_order               integer NOT NULL DEFAULT 0,
  created_by               uuid REFERENCES users(id),
  updated_by               uuid REFERENCES users(id),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  -- Etkin paket satışa açıktır: fiyat ve mağaza kimlikleri olmadan etkinleştirilemez
  CHECK (NOT is_active OR (price_minor IS NOT NULL AND google_play_product_id IS NOT NULL AND google_play_base_plan_id IS NOT NULL))
);
CREATE UNIQUE INDEX membership_plans_store_ids ON membership_plans(google_play_product_id, google_play_base_plan_id)
  WHERE google_play_product_id IS NOT NULL;

-- ---------- Kullanıcı üyelikleri (satın alma / yönetici tanımı / deneme) ----------
CREATE TABLE user_memberships (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id                  uuid REFERENCES membership_plans(id) ON DELETE SET NULL,
  source                   text NOT NULL CHECK (source IN ('GOOGLE_PLAY','ADMIN_GRANT','TRIAL')),
  -- ACTIVE: geçerli · CANCELED: otomatik yenileme kapalı, süre sonuna kadar geçerli · GRACE: ödeme sorunu, mağaza ek süresi
  -- ON_HOLD / PAUSED / PENDING: erişim yok · EXPIRED / REVOKED: bitti
  status                   text NOT NULL CHECK (status IN ('PENDING','ACTIVE','CANCELED','GRACE','ON_HOLD','PAUSED','EXPIRED','REVOKED')),
  starts_at                timestamptz NOT NULL DEFAULT now(),
  expires_at               timestamptz NOT NULL,
  auto_renewing            boolean NOT NULL DEFAULT false,
  store_product_id         text,
  store_base_plan_id       text,
  store_order_id           text,
  purchase_token_hash      text UNIQUE,          -- SHA-256(purchaseToken); tekrar kullanım ve eşleştirme için
  purchase_token_ciphertext text,                -- mağazaya yeniden sorgu için şifreli (AES-256-GCM) belirteç
  is_test_purchase         boolean NOT NULL DEFAULT false,
  acknowledged_at          timestamptz,
  last_verified_at         timestamptz,
  granted_by               uuid REFERENCES users(id),
  note                     text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > starts_at),
  CHECK (source <> 'GOOGLE_PLAY' OR (purchase_token_hash IS NOT NULL AND purchase_token_ciphertext IS NOT NULL))
);
CREATE INDEX user_memberships_user_idx ON user_memberships(user_id, expires_at DESC);
CREATE UNIQUE INDEX user_memberships_one_trial ON user_memberships(user_id) WHERE source = 'TRIAL';

-- ---------- Mağaza faturalandırma ayarları (Google Play) ----------
CREATE TABLE store_billing_configs (
  store                      text PRIMARY KEY CHECK (store IN ('GOOGLE_PLAY')),
  adapter_code               text NOT NULL DEFAULT 'NONE',  -- NONE | GOOGLE_PLAY | SANDBOX (yalnızca üretim dışı)
  package_name               text CHECK (package_name IS NULL OR package_name ~ '^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$'),
  service_account_secret_ref text REFERENCES secret_values(ref),  -- Google Cloud hizmet hesabı JSON anahtarı
  rtdn_token_secret_ref      text REFERENCES secret_values(ref),  -- Gerçek zamanlı bildirim (Pub/Sub push) doğrulama belirteci
  last_connection_test_at    timestamptz,
  last_connection_test_ok    boolean,
  last_connection_error      text,
  last_notification_at       timestamptz,
  updated_by                 uuid REFERENCES users(id),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);
INSERT INTO store_billing_configs (store) VALUES ('GOOGLE_PLAY');

CREATE TABLE store_notifications (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store              text NOT NULL,
  message_id         text NOT NULL,
  notification_type  text,
  purchase_token_hash text,
  processed_ok       boolean NOT NULL DEFAULT false,
  error              text,
  received_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store, message_id)
);

-- ---------- Üyelik ayarları ----------
INSERT INTO system_settings (key, value, description) VALUES
  ('membership_required', 'true'::jsonb, 'Açıkken geçerli üyeliği olmayan kullanıcılar kart yükleme, fatura ödeme ve abonelik işlemlerini kullanamaz (personel hariç)'),
  ('membership_trial_days', '0'::jsonb, 'Yeni kullanıcıya bir kez verilen ücretsiz deneme süresi (gün). 0 = deneme yok');

-- ---------- Yetkiler ----------
INSERT INTO permissions (code, description, requires_mfa) VALUES
  ('membership.read',   'Üyelik paketlerini ve kullanıcı üyeliklerini görüntüleme', true),
  ('membership.manage', 'Üyelik paketleri, Google Play ayarları ve üyelik tanımlama', true);
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code IN ('membership.read','membership.manage') WHERE r.code = 'SUPER_ADMIN';
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code = 'membership.read' WHERE r.code IN ('SUPPORT','FINANCE');

-- ---------- Doğrudan tahsilat: ödeme hesabı su idaresine aittir ----------
-- Tahsilat hesabı (sanal POS) hangi su idaresine ait? Canlı işlemde idare ile eşleşmesi zorunludur.
ALTER TABLE payment_providers
  ADD COLUMN merchant_utility_id uuid REFERENCES water_utilities(id) ON DELETE RESTRICT;

-- Hizmet bedeli/komisyon alınmaz: yeni tarifeler yalnızca tutar limiti tanımlar
ALTER TABLE fee_schedules
  ADD CONSTRAINT fee_schedules_no_commission CHECK (fee_type = 'NONE' AND fixed_fee_minor = 0 AND percent_bps = 0 AND min_fee_minor = 0) NOT VALID;

-- Yayın öncesi kontrol listesi yeni modele göre
UPDATE golive_checklist_items
   SET title = 'Su idaresinin sanal POS / tahsilat hesabı sözleşmesi imzalandı (ödemeler doğrudan idare hesabına)'
 WHERE code = 'PAYMENT_CONTRACT_LEGAL';
INSERT INTO golive_checklist_items (code, title, is_automated, sort_order) VALUES
  ('GOOGLE_PLAY_BILLING', 'Google Play abonelik ürünleri, hizmet hesabı ve gerçek zamanlı bildirimler kuruldu', false, 11);
