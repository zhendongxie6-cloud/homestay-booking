CREATE TABLE IF NOT EXISTS rooms (
  id SERIAL PRIMARY KEY,
  code VARCHAR(32) UNIQUE NOT NULL,
  name VARCHAR(100) NOT NULL,
  room_type VARCHAR(32) NOT NULL, -- 'double_balcony', 'quad', 'driver'
  floor INT NOT NULL,
  base_capacity INT NOT NULL,
  max_capacity INT NOT NULL,
  weekday_price INT NOT NULL,
  weekend_price INT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  booking_code VARCHAR(32) UNIQUE NOT NULL,
  guest_name VARCHAR(100) NOT NULL,
  guest_phone VARCHAR(30) NOT NULL,
  guest_line_user_id VARCHAR(100),
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  is_whole_house BOOLEAN NOT NULL DEFAULT FALSE,
  total_guests INT NOT NULL,
  total_amount INT NOT NULL,
  deposit_amount INT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending_deposit', -- pending_deposit, confirmed, cancelled
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS booking_rooms (
  id SERIAL PRIMARY KEY,
  booking_id INT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  room_id INT NOT NULL REFERENCES rooms(id),
  stay_date DATE NOT NULL,
  extra_guest_fee INT NOT NULL DEFAULT 0,
  nightly_price INT NOT NULL,
  UNIQUE (room_id, stay_date)
);

-- 獨棟規格：2 間兩人房（陽台）、3 間四人房（含 1 樓 1 間）、2 間司機房
INSERT INTO rooms (code, name, room_type, floor, base_capacity, max_capacity, weekday_price, weekend_price)
VALUES
  ('D201', '陽台雙人房 A', 'double_balcony', 2, 2, 2, 2600, 3200),
  ('D202', '陽台雙人房 B', 'double_balcony', 2, 2, 2, 2600, 3200),
  ('Q101', '一樓四人房', 'quad', 1, 4, 4, 4200, 5200),
  ('Q301', '三樓四人房 A', 'quad', 3, 4, 4, 4400, 5400),
  ('Q302', '三樓四人房 B', 'quad', 3, 4, 4, 4400, 5400),
  ('DR01', '司機房 A', 'driver', 1, 1, 2, 800, 1000),
  ('DR02', '司機房 B', 'driver', 1, 1, 2, 800, 1000)
ON CONFLICT (code) DO NOTHING;
