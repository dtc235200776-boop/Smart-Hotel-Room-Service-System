const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { hotelDay } = require('../hotel-folio');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = path.resolve(__dirname, '..');
const roles = { receptionist: 'letan', cashier: 'thungan', kitchen: 'bep', housekeeping: 'buongphong', manager: 'quanly' };

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function run() {
  const temporary = path.resolve(os.tmpdir());
  const workspace = await fs.mkdtemp(path.join(temporary, 'golden-haven-smoke-'));
  let server;
  try {
    for (const name of ['server.js', 'hotel-folio.js', 'hotel-assistant.js']) {
      await fs.copyFile(path.join(root, name), path.join(workspace, name));
    }
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const renderUrl = 'https://golden-haven-smoke.example.invalid';
    const passwords = Object.fromEntries(Object.keys(roles).map(role => [role, `smoke-test-only-${role}`]));
    const passwordKeys = Object.keys(roles).map(role => `HOTEL_STAFF_${role.toUpperCase()}_PASSWORD`);
    async function request(url, { method = 'GET', cookie = '', body } = {}) {
      const response = await fetch(base + url, {
        method, headers: { 'Content-Type': 'application/json', cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000)
      });
      return { status: response.status, data: response.status === 204 ? null : await response.json(), setCookie: response.headers.get('set-cookie') };
    }
    async function expected(url, options, status = 200) {
      const response = await request(url, options);
      assert.equal(response.status, status, `${options?.method || 'GET'} ${url} · ${JSON.stringify(response.data)}`);
      return response.data;
    }
    async function startRender(passwordValues, bankEnv = {}) {
      const passwordEnv = Object.fromEntries(passwordKeys.map((key, index) => [key, passwordValues[index] || '']));
      server = spawn(process.execPath, ['server.js'], {
        cwd: workspace,
        env: { ...process.env, ...passwordEnv, PORT: String(port), RENDER: 'true', RENDER_EXTERNAL_URL: renderUrl,
          NODE_ENV: 'production', HOTEL_AI_ENDPOINT: '', HOTEL_BANK_ID: '', HOTEL_BANK_ACCOUNT: '', HOTEL_BANK_NAME: '',
          ...bankEnv },
        windowsHide: true, stdio: ['ignore', 'ignore', 'inherit']
      });
      for (let attempt = 0; attempt < 30; attempt++) {
        const health = await request('/api/health').catch(() => null);
        if (health?.data.service === 'hotel-room-service') return;
        await wait(100);
      }
      assert.fail('Server did not start');
    }

    async function stopServer() {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }

    const signIn = (role, password) => ({ method: 'POST', body: { role, username: roles[role], password } });
    await startRender([]);
    await expected('/api/login', signIn('manager', '123456'), 503);
    await stopServer();
    await startRender(Object.values(passwords));
    const withoutBank = await request('/api/login', signIn('receptionist', passwords.receptionist));
    assert.equal(withoutBank.status, 200);
    const withoutBankCookie = withoutBank.setCookie.split(';')[0];
    assert.deepEqual(await expected('/api/payment-info', { cookie: withoutBankCookie }), { bank: null });
    await stopServer();

    await startRender(Object.values(passwords), {
      HOTEL_BANK_ID: '970415', HOTEL_BANK_ACCOUNT: '0000000000000', HOTEL_BANK_NAME: 'TAI KHOAN MAU'
    });
    assert.deepEqual(await expected('/api/network'), {
      address: 'golden-haven-smoke.example.invalid', addresses: [], url: `${renderUrl}/khach-hang.html`
    });
    await expected('/api/login', signIn('manager', '123456'), 401);
    await expected('/api/login', signIn('manager', passwords.cashier), 401);
    const loggedIn = {};
    for (const [role, password] of Object.entries(passwords)) {
      const login = await request('/api/login', signIn(role, password));
      assert.equal(login.status, 200);
      assert.match(login.setCookie, /; Secure\b/);
      assert.match(login.setCookie, /; HttpOnly\b/);
      loggedIn[role] = login.setCookie.split(';')[0];
    }
    const { receptionist, cashier, kitchen, housekeeping, manager } = loggedIn;
    await expected('/api/payment-info', {}, 401);
    await expected('/api/payment-info', { cookie: kitchen }, 403);
    assert.deepEqual(await expected('/api/payment-info', { cookie: receptionist }), {
      bank: { bankId: '970415', account: '0000000000000', accountName: 'TAI KHOAN MAU' }
    });
    const today = hotelDay();
    const tomorrow = hotelDay(new Date(Date.now() + 86400000));
    const booking = (index, roomType, guests = 2) => request('/api/reservations', {
      method: 'POST', body: { guestName: `Demo ${index}`, phone: `090000000${index}`,
        email: `demo${index}@example.invalid`, roomType, checkIn: today, checkOut: tomorrow, guests }
    });
    const catalog = (await expected('/api/room-types')).types;
    assert.deepEqual(catalog.map(room => [room.type, room.area, room.maxGuests]), [
      ['standard', 22, 2], ['deluxe', 32, 3], ['suite', 48, 4]
    ]);
    assert.equal(new Set(catalog.map(room => room.image)).size, 3);
    assert.equal((await booking(6, 'standard', 3)).status, 400);
    assert.equal((await booking(7, 'deluxe', 4)).status, 400);
    const suiteBooking = await booking(8, 'suite', 4);
    assert.equal(suiteBooking.status, 201);
    const suiteReservation = suiteBooking.data.reservation;
    const deluxe = await Promise.all(Array.from({ length: 5 }, (_, index) => booking(index, 'deluxe')));
    const accepted = deluxe.filter(result => result.status === 201);
    assert.equal(accepted.length, 4);
    assert.equal(deluxe.filter(result => result.status === 409).length, 1);
    assert.equal((await booking(5, 'standard')).status, 201);
    const [first, second] = accepted.map(result => result.data.reservation);
    const bookingPath = reservation => `/api/reservations/${reservation.id}`;
    const accessService = (reservation, pin, status = 200) => expected(`${bookingPath(reservation)}/service-access`, {
      method: 'POST', body: { pin }
    }, status);
    const beforeCheckIn = (await expected(bookingPath(first))).reservation;
    assert.equal(beforeCheckIn.serviceAccessAvailable, false);
    assert.equal(beforeCheckIn.serviceUrl, undefined);
    await accessService(first, '0000', 409);
    const receive = (reservation, roomNumber) => request(`/api/reservations/${reservation.id}/check-in`, {
      method: 'POST', cookie: receptionist, body: { roomNumber }
    });
    assert.equal((await receive(first, 101)).status, 409, 'Wrong room class must be rejected');
    const competing = await Promise.all([receive(first, 105), receive(second, 105)]);
    assert.deepEqual(competing.map(result => result.status).sort(), [200, 409]);
    const winner = competing.find(result => result.status === 200).data.room;
    const alternate = await receive(competing[0].status === 200 ? second : first, 106);
    assert.equal(alternate.status, 200);
    const guests = [winner, alternate.data.room];
    assert.ok(guests.every(room => room.checkedInAt && room.stayToken));
    const winnerBooking = [first, second].find(row => row.id === winner.reservationId);
    const checkedIn = (await expected(bookingPath(winnerBooking))).reservation;
    assert.equal(checkedIn.serviceAccessAvailable, true);
    assert.equal(checkedIn.serviceUrl, undefined);
    assert.equal(checkedIn.roomNumber, undefined);
    await accessService(winnerBooking, '', 400);
    const otherBooking = [first, second].find(row => row.id === alternate.data.room.reservationId);
    for (let attempt = 0; attempt < 5; attempt++) await accessService(otherBooking, '0000', 403);
    await expected(`/api/room-auth?room=${alternate.data.room.number}&pin=0000`, {}, 403);
    await accessService(otherBooking, alternate.data.room.pin, 429);
    await expected(`/api/room-auth?room=${alternate.data.room.number}&token=${alternate.data.room.stayToken}`);
    await accessService(otherBooking, alternate.data.room.pin);
    const { serviceUrl } = await accessService(winnerBooking, winner.pin);
    const serviceLink = new URL(serviceUrl, base);
    assert.equal(serviceLink.pathname, '/khach-hang.html');
    assert.equal(serviceLink.searchParams.get('room'), String(winner.number));
    assert.equal(serviceLink.searchParams.get('token'), winner.stayToken);
    const guestRoom = await expected(`/api/room-auth${serviceLink.search}`);
    assert.equal(guestRoom.profile.type, 'deluxe');
    assert.equal(guestRoom.profile.maxGuests, 3);

    const sendOrder = (room, id) => request('/api/orders', {
      method: 'POST', body: { table: `Phòng ${room.number}`, token: room.stayToken, items: [{ id, qty: 1 }] }
    });
    await expected('/api/inventory/beef', { method: 'PATCH', cookie: manager, body: { quantity: 1 } });
    const competingStock = await Promise.all(guests.map(room => sendOrder(room, 10)));
    assert.deepEqual(competingStock.map(result => result.status).sort(), [201, 409]);
    const reservedOrder = competingStock.find(result => result.status === 201).data.order;
    await expected(`/api/orders/${reservedOrder.id}/cancel`, { method: 'POST', cookie: cashier });
    await expected(`/api/orders/${reservedOrder.id}/cancel`, { method: 'POST', cookie: cashier });
    const restored = (await expected('/api/inventory', { cookie: manager })).items.find(item => item.id === 'beef');
    assert.equal(restored.quantity, 1);
    const food = (await sendOrder(guests[0], 10)).data.order;
    const linen = (await sendOrder(guests[1], 2)).data.order;
    assert.ok(food && linen);

    const ordersLink = (room, token) => `/api/orders?${new URLSearchParams({ table: `Phòng ${room.number}`, token })}`;
    await expected(ordersLink(guests[1], guests[0].stayToken), {}, 403);
    const guestOrders = (await expected(ordersLink(guests[1], guests[1].stayToken))).orders;
    assert.ok(guestOrders.every(order => order.table === 'Phòng 106'));
    assert.ok((await expected('/api/orders', { cookie: kitchen })).orders.every(order => order.items.every(item => item.section === 'dining')));
    assert.ok((await expected('/api/orders', { cookie: housekeeping })).orders.every(order => order.items.every(item => item.section === 'housekeeping')));
    await expected('/api/folios', { cookie: kitchen }, 403);
    const billPath = room => `/api/rooms/${room.number}/bill`;
    const pay = (room, folio) => ({ method: 'POST', cookie: cashier, body: {
      stayId: folio.stayId, expectedAmount: folio.amountDue, paymentMethod: 'cash'
    } });
    const pending = await expected(billPath(guests[0]), { cookie: cashier });
    await expected(billPath(guests[0]), pay(guests[0], pending), 409);
    async function finish(order, station, cookie) {
      for (const status of ['cooking', 'ready']) {
        await expected(`/api/orders/${order.id}/station`, { method: 'PATCH', cookie, body: { station, status } });
      }
    }
    await Promise.all([finish(food, 'dining', kitchen), finish(linen, 'housekeeping', housekeeping)]);
    const bill = await Promise.all(guests.map(room => expected(billPath(room), { cookie: cashier })));
    assert.deepEqual(bill.map(row => row.amountDue), [809000, 750000]);
    const receipts = await Promise.all(guests.map((room, i) => expected(billPath(room), pay(room, bill[i]), 201)));
    assert.notEqual(receipts[0].receipt.id, receipts[1].receipt.id);
    assert.equal((await expected(billPath(guests[0]), pay(guests[0], bill[0]))).receipt.id, receipts[0].receipt.id);
    for (const [i, room] of guests.entries()) {
      const result = await expected(`/api/rooms/${room.number}`, {
        method: 'PATCH', cookie: receptionist, body: { action: 'check_out', stayId: bill[i].stayId }
      });
      assert.equal(result.room.status, 'cleaning');
      assert.ok(result.receipt.checkedOutAt && result.receipt.paidAt);
      await expected(ordersLink(room, room.stayToken), {}, 403);
      const reservation = [first, second].find(row => row.id === room.reservationId);
      const completed = (await expected(bookingPath(reservation))).reservation;
      assert.equal(completed.serviceAccessAvailable, false);
      assert.equal(completed.serviceUrl, undefined);
      await accessService(reservation, room.pin, 409);
      await expected(`/api/rooms/${room.number}`, { method: 'PATCH', cookie: housekeeping, body: { action: 'cleaned' } });
    }
    const history = await expected('/api/folios', { cookie: manager });
    assert.equal(history.receipts.length, 2);
    assert.equal(history.active.length, 0);

    const suiteCheckIn = await receive(suiteReservation, 109);
    assert.equal(suiteCheckIn.status, 200);
    const suite = suiteCheckIn.data.room;
    const suiteService = await accessService(suiteReservation, suite.pin);
    const suiteToken = new URL(suiteService.serviceUrl, base).searchParams.get('token');
    await expected('/api/inventory/beef', { method: 'PATCH', cookie: manager, body: { quantity: 4 } });
    const suiteOrder = (await expected('/api/orders', {
      method: 'POST', body: { table: 'Phòng 109', token: suiteToken, items: [{ id: 11, qty: 2 }, { id: 6, qty: 1 }] }
    }, 201)).order;
    await finish(suiteOrder, 'dining', kitchen);
    await finish(suiteOrder, 'housekeeping', housekeeping);
    await expected(`/api/orders/${suiteOrder.id}/pay`, { method: 'POST', cookie: cashier, body: {} });
    const due = await expected(billPath(suite), { cookie: receptionist });
    assert.equal(due.servicesPaid, 343000);
    assert.equal(due.grandTotal, 1543000);
    assert.equal(due.amountDue, 1200000);
    assert.equal(due.id, undefined);
    const checkout = (amount, settleAll = true) => ({
      method: 'PATCH', cookie: receptionist, body: {
        action: 'check_out', stayId: due.stayId, settleAll, expectedAmount: amount, paymentMethod: 'transfer'
      }
    });
    await expected('/api/rooms/109', checkout(due.amountDue, false), 409);
    await expected('/api/rooms/109', checkout(due.grandTotal), 409);
    const transferred = await expected('/api/rooms/109', checkout(due.amountDue));
    assert.equal(transferred.receipt.paymentMethod, 'transfer');
    assert.equal(transferred.receipt.amountReceived, 1200000);
    assert.equal(transferred.receipt.servicesPaid, 343000);
    assert.equal(transferred.room.status, 'cleaning');
    await accessService(suiteReservation, suite.pin, 409);
    await expected(ordersLink(suite, suiteToken), {}, 403);

    const ask = (question, conversation) => expected('/api/assistant', { method: 'POST', body: { question, conversation } });
    const greeting = await ask('trợ lý có ở đây ko');
    assert.match(greeting.text, /Mình đây/);
    assert.doesNotMatch(greeting.text, /Rượu vang/);
    const intro = await ask('giới thiệu tiếp đi', greeting.conversation);
    assert.match(intro.text, /Tiêu chuẩn/i);
    assert.match(intro.text, /Suite/);
    const services = await ask('giới thiệu tiếp đi', intro.conversation);
    assert.match(services.text, /quét QR dịch vụ/i);
    const detail = await ask('Deluxe có gì?');
    assert.match(detail.text, /32 m²/);
    assert.match((await ask('Vậy 2 đêm bao nhiêu?', detail.conversation)).text, /1\.500\.000/);
    const availability = await ask('Phòng đó còn trống không?', detail.conversation);
    assert.match(availability.text, /ngày nào/);
    assert.match((await ask(`${today} đến ${tomorrow}`, availability.conversation)).text, /Deluxe/i);
    const dishes = await ask('Còn phở bò không?', detail.conversation);
    assert.match(dishes.text, /Phở bò/);
    assert.doesNotMatch(dishes.text, /phòng trống/);
    const unknown = await ask('kích thước sao hỏa');
    assert.match(unknown.text, /chưa hiểu/);
    const logout = await request('/api/logout', { method: 'POST', cookie: manager });
    assert.equal(logout.status, 204);
    assert.match(logout.setCookie, /Max-Age=0; Secure\b/);
    assert.equal((await expected('/api/session', { cookie: manager })).staff, false);
    console.log('PASS: Render login, booking PIN and stay expiry, room capacity, stock conflicts, roles, VietQR configuration, prior payments, transfer checkout, cash receipts, and chat follow-ups.');
  } finally {
    if (server && server.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    if (path.dirname(path.resolve(workspace)) === temporary && path.basename(workspace).startsWith('golden-haven-smoke-')) {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
