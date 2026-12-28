require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function enumerateDates(checkInStr, checkOutStr) {
  const dates = [];
  const start = new Date(`${checkInStr}T00:00:00`);
  const end = new Date(`${checkOutStr}T00:00:00`);
  for (let d = new Date(start); d < end; d.setDate(d.getDate() + 1)) {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    dates.push(`${yyyy}-${mm}-${dd}`);
  }
  return dates;
}

function isWeekend(dateStr) {
  // 週五 (5)、週六 (6) 視為假日，可依民宿規則調整
  const day = new Date(`${dateStr}T00:00:00`).getDay();
  return day === 5 || day === 6;
}

async function sendLinePush(to, text) {
  const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!token || !to) return;
  try {
    await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        to,
        messages: [{ type: 'text', text }],
      }),
    });
  } catch (err) {
    console.error('LINE push failed:', err?.message || err);
  }
}

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/availability', async (req, res) => {
  const { checkIn, checkOut } = req.query;
  if (!checkIn || !checkOut || checkIn >= checkOut) {
    return res.status(400).json({ error: '日期區間不正確' });
  }
  try {
    const dates = enumerateDates(checkIn, checkOut);
    const roomsRes = await pool.query(
      'SELECT * FROM rooms WHERE is_active = TRUE ORDER BY id'
    );
  const bookedRes = await pool.query(
      `SELECT br.room_id, br.stay_date
       FROM booking_rooms br
       JOIN bookings b ON b.id = br.booking_id
       WHERE b.status != 'cancelled' AND br.stay_date = ANY($1::date[])`,
      [dates]
    );

const bookedSet = new Set(
  bookedRes.rows.map(function (r) {
    const day = new Date(r.stay_date).toISOString().slice(0, 10);
    return String(r.room_id) + '_' + day;
  })
);
   const rooms = roomsRes.rows.map(function (room) {
  const available = dates.every(function (dt) {
    return !bookedSet.has(String(room.id) + '_' + dt);
  });
  return Object.assign({}, room, { available: available });
});

    const wholeHouseAvailable = rooms
      .filter((r) => r.room_type !== 'driver')
      .every((r) => r.available);

    res.json({ dates, rooms, wholeHouseAvailable });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/bookings', async (req, res) => {
  const {
    guestName,
    guestPhone,
    guestLineUserId,
    checkIn,
    checkOut,
    roomIds = [],
    isWholeHouse = false,
    totalGuests,
    notes = '',
  } = req.body;

  if (!guestName || !guestPhone || !checkIn || !checkOut || checkIn >= checkOut) {
    return res.status(400).json({ error: '請填寫完整的訂房資訊和正確日期' });
  }

  const guests = Number(totalGuests || 0);
  if (guests <= 0 || guests > 16) {
    return res.status(400).json({ error: '包棟與入住人數上限為16人' });
  }

  const dates = enumerateDates(checkIn, checkOut);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const roomsRes = await client.query(
      'SELECT * FROM rooms WHERE is_active = TRUE ORDER BY id'
    );
    const allRooms = roomsRes.rows;

    const selectedRooms = isWholeHouse
      ? allRooms.filter((r) => r.room_type !== 'driver')
      : allRooms.filter((r) => roomIds.includes(r.id));

    if (selectedRooms.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '請至少選擇一間房或一個包棟' });
    }

    // 檢查並寫入每日房況（利用 UNIQUE (room_id, stay_date) 交易鎖定重疊）
    const bookingCode = `HM${Date.now().toString().slice(-8)}`;
    let totalAmount = 0;

    const bookingInsert = await client.query(
      `INSERT INTO bookings (
        booking_code, guest_name, guest_phone, guest_line_user_id,
        check_in, check_out, is_whole_house, total_guests, total_amount, deposit_amount, notes
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING id`,
      [
        bookingCode,
        guestName,
        guestPhone,
        guestLineUserId || null,
        checkIn,
        checkOut,
        Boolean(isWholeHouse),
        guests,
        0,
        0,
        notes,
      ]
    );
    const bookingId = bookingInsert.rows[0].id;

for (const dt of dates) {
        const weekend = isWeekend(dt);
        const perPerson = weekend ? 1000 : 800;
        const hasQuadRoom = selectedRooms.some((r) => r.room_type === 'quad');
        const applyQuadLowOccupancyFee =
          !isWholeHouse &&
          hasQuadRoom &&
          selectedRooms.length === 1 &&
          guests === 2;

        // 平日 800/人、假日 1000/人；單訂四人房且僅 2 人入住時，每晚加收 $500
        const nightBaseTotal = perPerson * guests + (applyQuadLowOccupancyFee ? 500 : 0);
        const perRoomBase = Math.floor(nightBaseTotal / selectedRooms.length);
        const remainder = nightBaseTotal - perRoomBase * selectedRooms.length;

        for (let i = 0; i < selectedRooms.length; i++) {
          const room = selectedRooms[i];
          const extraFee = (applyQuadLowOccupancyFee && i === 0) ? 500 : 0;
          const nightlyPrice = perRoomBase + (i === 0 ? remainder : 0);

          await client.query(
            `INSERT INTO booking_rooms (booking_id, room_id, stay_date, extra_guest_fee, nightly_price)
             VALUES ($1,$2,$3,$4,$5)`,
            [bookingId, room.id, dt, extraFee, nightlyPrice]
          );
          totalAmount += nightlyPrice;
        }
      }

    if (isWholeHouse) {
      // 包棟優惠範例：以客房總價 85 折計算，可依實際規則調整
      totalAmount = Math.round(totalAmount * 0.85);
    }

    const depositAmount = Math.round(totalAmount * 0.3);

    await client.query(
      'UPDATE bookings SET total_amount = $1, deposit_amount = $2 WHERE id = $3',
      [totalAmount, depositAmount, bookingId]
    );

    await client.query('COMMIT');

    const summary = [
      `【新房通知】${bookingCode}`,
      `姓名：${guestName}（${guestPhone}）`,
      `日期：${checkIn}~${checkOut}（${dates.length}晚）`,
      `房型：${isWholeHouse ? '獨家包棟' : selectedRooms.map((r) => r.name).join('、')}`,
      `人數：${guests}人`,
      `總金額：$${totalAmount}（30% 訂金：$${depositAmount}）`,
      `判斷：風等不可抗力因素方可退訂`,
    ].join('\n');

    await sendLinePush(process.env.ADMIN_LINE_USER_ID, summary);
   if (guestLineUserId) {
      await sendLinePush(
        guestLineUserId,
        '已收到您的訂房申請（' + bookingCode + '），30% 訂金為$' + depositAmount + '，完成款項後將為您確認保留；'
      );
    }

    res.status(201).json({
      bookingCode,
      checkIn,
      checkOut,
      nights: dates.length,
      totalAmount,
      depositAmount,
      status: 'pending_deposit',
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(409).json({ error: '所選日期已有其他客人搶先訂走，請重新查詢房間情況' });
    }
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post('/webhook/line', (req, res) => {
  res.status(200).send('OK');
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});


function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (!process.env.ADMIN_TOKEN || token !== process.env.ADMIN_TOKEN) {
    return res.status(401).json({ error: '未授權的操作' });
  }
  next();
}

// 確認接收訂單
app.post('/api/bookings/:code/confirm', requireAdmin, async (req, res) => {
  const { code } = req.params;
  try {
    const result = await pool.query(
      `UPDATE bookings
       SET status = 'confirmed'
       WHERE booking_code = $1 AND status != 'cancelled'
       RETURNING id, booking_code, status`,
      [code]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: '找不到訂單或訂單已取消' });
    }
    res.json({ ok: true, booking: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 取消訂單並釋放房間
app.post('/api/bookings/:code/cancel', requireAdmin, async (req, res) => {
  const { code } = req.params;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE bookings
       SET status = 'cancelled'
       WHERE booking_code = $1 AND status != 'cancelled'
       RETURNING id, booking_code, status`,
      [code]
    );
    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '找不到訂單或已取消' });
    }
    const bookingId = result.rows[0].id;
    await client.query('DELETE FROM booking_rooms WHERE booking_id = $1', [bookingId]);
    await client.query('COMMIT');
    res.json({ ok: true, booking: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});
});
    await client.query('COMMIT');
    res.json({ ok: true, booking: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});
    await client.query('DELETE FROM booking_nights WHERE booking_id = $1', [bookingId]);
    await client.query('COMMIT');
    res.json({ ok: true, booking: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// 管理者查詢最近 50 筆訂單
app.get('/api/bookings', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT booking_code, guest_name, guest_phone, check_in, check_out,
              total_guests, total_amount, deposit_amount, status, created_at
       FROM bookings
       ORDER BY id DESC
       LIMIT 50`
    );
    res.json({ bookings: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
