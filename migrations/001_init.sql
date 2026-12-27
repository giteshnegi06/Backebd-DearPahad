-- Dear Pahad shop schema. Money is stored in paise (integer), times in timestamptz.
-- The existing table launch_subscribers belongs to the launch page and is never touched here.

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- ───────────── People and sign-in ─────────────
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  email         citext NOT NULL UNIQUE,
  name          text NOT NULL,
  phone         text CHECK (phone ~ '^[6-9][0-9]{9}$'),
  password_hash text NOT NULL,
  role          text NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','staff','admin')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  last_login_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_role_created_idx ON users (role, created_at DESC);
CREATE INDEX users_search_idx ON users USING gin ((name || ' ' || email::text || ' ' || coalesce(phone,'')) gin_trgm_ops);

-- One row per sign-up or password reset. The account data waits in "payload" until the code is confirmed.
CREATE TABLE verifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       citext NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('signup','reset_password')),
  code_hash   text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}',
  attempts    int NOT NULL DEFAULT 0,
  sends       int NOT NULL DEFAULT 1,
  sent_at     timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verifications_expires_idx ON verifications (expires_at);

-- One row per signed-in device. Only hashes of refresh tokens are kept.
CREATE TABLE sessions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  audience            text NOT NULL CHECK (audience IN ('store','admin')),
  token_hash          text NOT NULL,
  previous_token_hash text,
  rotated_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  revoked_at          timestamptz,
  user_agent          text,
  ip                  text,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE addresses (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  label      text NOT NULL DEFAULT 'Home',
  name       text NOT NULL,
  phone      text NOT NULL CHECK (phone ~ '^[6-9][0-9]{9}$'),
  line1      text NOT NULL,
  line2      text,
  landmark   text,
  city       text NOT NULL,
  state      text NOT NULL,
  pincode    text NOT NULL CHECK (pincode ~ '^[1-9][0-9]{5}$'),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX addresses_user_idx ON addresses (user_id);
CREATE UNIQUE INDEX addresses_one_default_idx ON addresses (user_id) WHERE is_default;

-- ───────────── Catalogue ─────────────
CREATE TABLE categories (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  name            text NOT NULL UNIQUE,
  slug            text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  description     text NOT NULL DEFAULT '',
  image           text,
  position        int NOT NULL DEFAULT 0,
  is_active       boolean NOT NULL DEFAULT true,
  seo_title       text,
  seo_description text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  category_id     uuid NOT NULL REFERENCES categories,
  slug            text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name            text NOT NULL,
  local_name      text,
  image           text,
  badges          text[] NOT NULL DEFAULT '{}',
  intro           text NOT NULL DEFAULT '',
  description     text NOT NULL DEFAULT '',
  usage_title     text NOT NULL DEFAULT '',
  usage_text      text NOT NULL DEFAULT '',
  not_food        boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','paused','archived')),
  position        int NOT NULL DEFAULT 0,
  search_keywords text NOT NULL DEFAULT '',
  seo_title       text,
  seo_description text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_category_idx ON products (category_id);
CREATE INDEX products_status_idx ON products (status, position);

-- A renamed product keeps its old address, so search engines and shared links still find it.
CREATE TABLE product_old_slugs (
  slug       text PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES products ON DELETE CASCADE
);

CREATE TABLE product_photos (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  product_id uuid NOT NULL REFERENCES products ON DELETE CASCADE,
  src        text NOT NULL,
  alt        text NOT NULL DEFAULT '',
  position   int NOT NULL DEFAULT 0
);
CREATE INDEX product_photos_product_idx ON product_photos (product_id, position);

-- One pack size of a product.
CREATE TABLE variants (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  product_id           uuid NOT NULL REFERENCES products ON DELETE CASCADE,
  label                text NOT NULL,
  sku                  citext NOT NULL UNIQUE,
  price_paise          int NOT NULL CHECK (price_paise > 0),
  original_price_paise int CHECK (original_price_paise > price_paise),
  position             int NOT NULL DEFAULT 0,
  is_active            boolean NOT NULL DEFAULT true,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX variants_active_label_idx ON variants (product_id, lower(label)) WHERE is_active;
CREATE INDEX variants_product_idx ON variants (product_id, position);

-- ───────────── Inventory ─────────────
-- on_hand   packs physically in the store room
-- reserved  packs of on_hand that belong to orders not shipped yet
-- waiting   packs customers ordered as backorder or pre-order that have not arrived yet
CREATE TABLE inventory (
  variant_id          uuid PRIMARY KEY REFERENCES variants ON DELETE CASCADE,
  on_hand             int NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved            int NOT NULL DEFAULT 0,
  waiting             int NOT NULL DEFAULT 0 CHECK (waiting >= 0),
  low_stock_threshold int NOT NULL DEFAULT 10 CHECK (low_stock_threshold >= 0),
  sale_policy         text NOT NULL DEFAULT 'deny' CHECK (sale_policy IN ('deny','backorder','preorder')),
  oversell_limit      int CHECK (oversell_limit > 0),
  expected_date       date,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reserved_within_stock CHECK (reserved >= 0 AND reserved <= on_hand),
  CONSTRAINT preorder_needs_date CHECK (sale_policy <> 'preorder' OR expected_date IS NOT NULL)
);

-- ───────────── Orders ─────────────
CREATE TABLE orders (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  number            text NOT NULL UNIQUE,
  user_id           uuid REFERENCES users ON DELETE SET NULL,
  replacement_for   uuid REFERENCES orders,
  email             citext NOT NULL,
  status            text NOT NULL CHECK (status IN
    ('pending_payment','confirmed','packed','on_the_way','out_for_delivery','delivered','cancelled','returned')),
  payment_method    text NOT NULL CHECK (payment_method IN ('cod','upi','card','netbanking','none')),
  payment_status    text NOT NULL DEFAULT 'pending' CHECK (payment_status IN
    ('pending','paid','refund_due','partly_refunded','refunded','not_needed')),
  subtotal_paise    int NOT NULL CHECK (subtotal_paise >= 0),
  shipping_paise    int NOT NULL CHECK (shipping_paise >= 0),
  total_paise       int NOT NULL CHECK (total_paise = subtotal_paise + shipping_paise),
  ship_name         text NOT NULL,
  ship_phone        text NOT NULL,
  ship_line1        text NOT NULL,
  ship_line2        text,
  ship_landmark     text,
  ship_city         text NOT NULL,
  ship_state        text NOT NULL,
  ship_pincode      text NOT NULL,
  is_remote         boolean NOT NULL DEFAULT false,
  customer_note     text,
  staff_note        text,
  courier           text,
  tracking_number   text,
  tracking_url      text,
  cancel_reason     text,
  idempotency_key   text,
  hold_expires_at   timestamptz,
  confirmed_at      timestamptz,
  packed_at         timestamptz,
  shipped_at        timestamptz,
  delivered_at      timestamptz,
  closed_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_status_created_idx ON orders (status, created_at DESC);
CREATE INDEX orders_created_idx ON orders (created_at DESC);
CREATE INDEX orders_user_idx ON orders (user_id, created_at DESC);
CREATE UNIQUE INDEX orders_idempotency_idx ON orders (user_id, idempotency_key) NULLS NOT DISTINCT WHERE idempotency_key IS NOT NULL;
CREATE INDEX orders_hold_idx ON orders (hold_expires_at) WHERE status = 'pending_payment';
CREATE INDEX orders_search_idx ON orders USING gin
  ((number || ' ' || ship_name || ' ' || ship_phone || ' ' || email::text || ' ' || coalesce(tracking_number,'')) gin_trgm_ops);

-- Names and prices are copied, so an old order never changes when the catalogue does.
CREATE TABLE order_items (
  id                        uuid PRIMARY KEY DEFAULT uuidv7(),
  order_id                  uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  variant_id                uuid NOT NULL REFERENCES variants,
  product_name              text NOT NULL,
  product_slug              text NOT NULL,
  variant_label             text NOT NULL,
  sku                       text NOT NULL,
  image                     text,
  unit_price_paise          int NOT NULL CHECK (unit_price_paise >= 0),
  original_unit_price_paise int,
  quantity                  int NOT NULL CHECK (quantity > 0),
  allocated                 int NOT NULL DEFAULT 0,
  kind                      text NOT NULL DEFAULT 'in_stock' CHECK (kind IN ('in_stock','backorder','preorder')),
  expected_date             date,
  CHECK (allocated >= 0 AND allocated <= quantity)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);
CREATE INDEX order_items_variant_idx ON order_items (variant_id);
CREATE INDEX order_items_waiting_idx ON order_items (variant_id) WHERE allocated < quantity;

CREATE TABLE order_events (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  order_id    uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  status      text NOT NULL,
  note        text,
  is_internal boolean NOT NULL DEFAULT false,
  actor_id    uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, created_at);

CREATE TABLE payments (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  order_id     uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('payment','refund')),
  method       text NOT NULL,
  amount_paise int NOT NULL CHECK (amount_paise > 0),
  reference    text,
  recorded_by  uuid REFERENCES users ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_order_idx ON payments (order_id);
CREATE INDEX payments_created_idx ON payments (created_at);

-- Every change of on_hand, in order. Rows are only ever added.
CREATE TABLE stock_movements (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  variant_id    uuid NOT NULL REFERENCES variants ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN ('received','sold','returned','damaged','expired','correction')),
  quantity      int NOT NULL CHECK (quantity <> 0),
  on_hand_after int NOT NULL CHECK (on_hand_after >= 0),
  note          text,
  order_id      uuid REFERENCES orders ON DELETE SET NULL,
  actor_id      uuid REFERENCES users ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX stock_movements_variant_idx ON stock_movements (variant_id, created_at DESC);
CREATE INDEX stock_movements_created_idx ON stock_movements (created_at DESC);

CREATE TABLE return_requests (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  order_id    uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  reason      text NOT NULL CHECK (reason IN ('damaged','spoiled','wrong_item','missing_item','not_as_described')),
  details     text NOT NULL,
  wanted      text NOT NULL CHECK (wanted IN ('replacement','refund')),
  status      text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','rejected','completed')),
  outcome     text CHECK (outcome IN ('replacement','refund')),
  staff_note  text,
  replacement_order_id uuid REFERENCES orders,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX return_requests_status_idx ON return_requests (status, created_at DESC);
CREATE INDEX return_requests_order_idx ON return_requests (order_id);

CREATE TABLE return_items (
  return_id     uuid NOT NULL REFERENCES return_requests ON DELETE CASCADE,
  order_item_id uuid NOT NULL REFERENCES order_items ON DELETE CASCADE,
  quantity      int NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (return_id, order_item_id)
);

CREATE TABLE return_photos (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id  uuid NOT NULL REFERENCES return_requests ON DELETE CASCADE,
  file       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX return_photos_return_idx ON return_photos (return_id);

-- ───────────── Shopping ─────────────
CREATE TABLE cart_items (
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES variants ON DELETE CASCADE,
  quantity   int NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, variant_id)
);

CREATE TABLE wishlist_items (
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);

-- "Tell me when it is back"
CREATE TABLE stock_alerts (
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES variants ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, variant_id)
);
CREATE INDEX stock_alerts_variant_idx ON stock_alerts (variant_id);

-- ───────────── Messages ─────────────
CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  type       text NOT NULL,
  title      text NOT NULL,
  body       text NOT NULL,
  link       text,
  data       jsonb NOT NULL DEFAULT '{}',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;

CREATE TABLE email_outbox (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  to_email   citext NOT NULL,
  subject    text NOT NULL,
  html       text NOT NULL,
  status     text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','skipped')),
  attempts   int NOT NULL DEFAULT 0,
  next_try_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz
);
CREATE INDEX email_outbox_queue_idx ON email_outbox (next_try_at) WHERE status = 'queued';

-- ───────────── Shop settings and history ─────────────
CREATE TABLE settings (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  data       jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO settings DEFAULT VALUES;

-- The longest matching prefix decides. No match means: we deliver, normal speed, cash on delivery allowed.
CREATE TABLE delivery_rules (
  prefix         text PRIMARY KEY CHECK (prefix ~ '^[1-9][0-9]{0,5}$'),
  label          text NOT NULL,
  is_serviceable boolean NOT NULL DEFAULT true,
  is_remote      boolean NOT NULL DEFAULT false,
  cod_allowed    boolean NOT NULL DEFAULT true
);

CREATE TABLE audit_logs (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  actor_id   uuid REFERENCES users ON DELETE SET NULL,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text,
  details    jsonb NOT NULL DEFAULT '{}',
  ip         text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['users','addresses','categories','products','variants','inventory','orders','return_requests','settings'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t || '_updated_at', t);
  END LOOP;
END $$;
