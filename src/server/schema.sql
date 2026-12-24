-- Every statement is idempotent: this file runs on each boot.
CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  email         text UNIQUE,                 -- null for eval users, who cannot log in
  password_hash text,
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id      text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet         text NOT NULL CHECK (diet IN ('jain','veg','eggetarian','nonveg')),
  allergens    text[] NOT NULL DEFAULT '{}',
  city         text NOT NULL,
  address_line text NOT NULL,
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  budget       integer CHECK (budget > 0)    -- rupees, null = no default budget
);

-- Bearer tokens. Only the SHA-256 is stored, so a database leak does not leak sessions.
CREATE TABLE IF NOT EXISTS tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('session','mcp')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  city        text NOT NULL,
  cuisine     text NOT NULL,
  description text NOT NULL,                 -- UNTRUSTED: never leaves the database, see catalog.ts
  lat         double precision NOT NULL,
  lng         double precision NOT NULL,
  rating      double precision NOT NULL,
  open_hours  text NOT NULL,
  is_open     boolean NOT NULL,
  price_band  integer NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id            text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  name          text NOT NULL,
  veg_type      text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly boolean NOT NULL,
  spice_level   integer NOT NULL,
  allergens     text[] NOT NULL,
  price         integer NOT NULL CHECK (price > 0),
  prep_minutes  integer NOT NULL,
  rating        double precision NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);

-- One cart per user, one restaurant per cart.
CREATE TABLE IF NOT EXISTS carts (
  user_id       text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text REFERENCES restaurants(id)
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id  text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id  text NOT NULL REFERENCES dishes(id),
  added_by text NOT NULL DEFAULT '',         -- friend's name for group orders, '' = the owner
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dish_id, added_by)
);

CREATE TABLE IF NOT EXISTS orders (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  status        text NOT NULL CHECK (status IN
                ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  total         integer NOT NULL,
  address_line  text NOT NULL,
  eta_minutes   integer NOT NULL,
  placed_at     timestamptz NOT NULL DEFAULT now(),
  next_at       timestamptz                  -- when the simulator moves it on, null = terminal
);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_due ON orders(next_at) WHERE next_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_items (
  order_id   text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id    text NOT NULL REFERENCES dishes(id),
  added_by   text NOT NULL DEFAULT '',
  name       text NOT NULL,                  -- name and price as they were when ordered
  unit_price integer NOT NULL,
  quantity   integer NOT NULL,
  PRIMARY KEY (order_id, dish_id, added_by)
);

CREATE TABLE IF NOT EXISTS order_events (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   text NOT NULL,
  at       timestamptz NOT NULL,
  PRIMARY KEY (order_id, status)
);

-- Issued by preview_order, consumed once by place_order.
CREATE TABLE IF NOT EXISTS confirmations (
  id               text PRIMARY KEY,
  user_id          text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash        text NOT NULL,            -- any change to cart, prices or address voids the id
  total            integer NOT NULL,
  reasons          text[] NOT NULL,          -- why a second yes is needed, empty = one is enough
  reconfirmation_id text,
  expires_at       timestamptz NOT NULL,
  order_id         text REFERENCES orders(id) -- set when used
);

CREATE TABLE IF NOT EXISTS conversations (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  constraints jsonb NOT NULL DEFAULT '{}',   -- limits the user stated in this chat
  messages    jsonb NOT NULL DEFAULT '[]',   -- model messages, for multi-turn context
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS group_links (
  code       text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
