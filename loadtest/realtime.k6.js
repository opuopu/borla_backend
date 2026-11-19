// RT-S4: realtime load test for k6 (https://k6.io, external binary, no npm).
// Speaks Socket.IO v4 / Engine.IO v4 by hand over k6/ws, websocket transport only.
//
// NOT for production and not for the shared database. See loadtest/README.md.
//
// Scenarios (each 0 = off):
//   riders_job   RIDERS_JOB   riders on a job: booking:location:update every 5 s
//   riders_idle  RIDERS_IDLE  idle riders:    rider:location:update every 60 s
//   customers    CUSTOMERS    connect and count received booking:location:update
//   admins       ADMINS       connect and count rider.location.batch (+ items)
//
// Env: ACCOUNTS_FILE (required), BASE_WS_URL (default ws://localhost:5000),
//      SOCKET_PATH (default /socket.io/), DURATION (session length after the
//      socket is connected, e.g. 5m; default 2m), RAMP_UP (seconds over which
//      connects are spread, default 30), plus the four sizes above.
//      Optional: JOB_INTERVAL_S (5), IDLE_INTERVAL_S (60), SPEED_MPS (7).
//
// Accounts file: {"riders":[{"token","bookingId"?}], "customers":[{"token"}],
//                 "admins":[{"token"}]}. Riders with a bookingId feed the job
// scenario, riders without one feed the idle scenario. Tokens come from the file
// only; none are hard-coded and none are logged.

import ws from 'k6/ws';
import { sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { SharedArray } from 'k6/data';
import execution from 'k6/execution';

// ---------------------------------------------------------------- config ----

const envInt = (name, def) => {
  const raw = __ENV[name];
  if (raw === undefined || raw === '') return def;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
};

const parseDurationS = (raw, def) => {
  if (raw === undefined || raw === '') return def;
  const m = /^(\d+)(s|m|h)$/.exec(String(raw).trim());
  if (!m) throw new Error('DURATION must look like 90s, 5m or 1h');
  return parseInt(m[1], 10) * { s: 1, m: 60, h: 3600 }[m[2]];
};

const RIDERS_JOB = envInt('RIDERS_JOB', 10);
const RIDERS_IDLE = envInt('RIDERS_IDLE', 5);
const CUSTOMERS = envInt('CUSTOMERS', 10);
const ADMINS = envInt('ADMINS', 1);
const DURATION_S = parseDurationS(__ENV.DURATION, 120);
const RAMP_S = envInt('RAMP_UP', 30);
const JOB_INTERVAL_MS = envInt('JOB_INTERVAL_S', 5) * 1000;
const IDLE_INTERVAL_MS = envInt('IDLE_INTERVAL_S', 60) * 1000;
const SPEED_MPS = envInt('SPEED_MPS', 7); // about 25 km/h, a tricycle in traffic
const ACK_TIMEOUT_MS = 5000;

const BASE = (__ENV.BASE_WS_URL || 'ws://localhost:5000').replace(/\/+$/, '');
const SOCKET_PATH = ('/' + (__ENV.SOCKET_PATH || '/socket.io/').replace(/^\/+|\/+$/g, '')) + '/';
const WS_URL = `${BASE}${SOCKET_PATH}?EIO=4&transport=websocket`;

const ACCOUNTS_FILE = __ENV.ACCOUNTS_FILE;
if (!ACCOUNTS_FILE) {
  throw new Error('ACCOUNTS_FILE is required (see loadtest/README.md); tokens are never hard-coded');
}

// Loaded once and shared by all VUs.
const readAccounts = pick => pick(JSON.parse(open(ACCOUNTS_FILE)));
const list = v => (Array.isArray(v) ? v : []);
const jobRiders = new SharedArray('riders_job', () =>
  readAccounts(d => list(d.riders).filter(r => r && r.token && r.bookingId)),
);
const idleRiders = new SharedArray('riders_idle', () =>
  readAccounts(d => list(d.riders).filter(r => r && r.token && !r.bookingId)),
);
const customers = new SharedArray('customers', () =>
  readAccounts(d => list(d.customers).filter(c => c && c.token)),
);
const admins = new SharedArray('admins', () =>
  readAccounts(d => list(d.admins).filter(a => a && a.token)),
);

const need = (label, wanted, have) => {
  if (wanted > have) {
    throw new Error(`${label}: ${wanted} requested but the accounts file has ${have}`);
  }
};
need('RIDERS_JOB (riders with bookingId)', RIDERS_JOB, jobRiders.length);
need('RIDERS_IDLE (riders without bookingId)', RIDERS_IDLE, idleRiders.length);
need('CUSTOMERS', CUSTOMERS, customers.length);
need('ADMINS', ADMINS, admins.length);

// --------------------------------------------------------------- metrics ----

const connectTime = new Trend('connect_time_ms', true); // ws open -> Socket.IO connect packet
const ackSuccess = new Trend('ack_success_latency_ms', true); // send -> <event>:success
const ackFailure = new Trend('ack_failure_latency_ms', true); // send -> <event>:failure
const relayAge = new Trend('relay_age_ms', true); // server receivedAt -> local clock (needs synced clocks)
const batchItems = new Trend('admin_batch_items'); // items per rider.location.batch
const messagesReceived = new Counter('messages_received'); // k6 also prints the per-second rate
const customerUpdates = new Counter('customer_location_updates');
const adminBatches = new Counter('admin_batches');
const adminItems = new Counter('admin_batch_items_total');
const ackFailures = new Counter('ack_failures'); // tagged by event and server code
const ackMissing = new Counter('ack_missing'); // no ack within 5 s or before the next send
const sessionEvents = new Counter('session_events'); // session:expired, session:revoked, server:shutdown
const errorRate = new Rate('error_rate'); // connect errors, ws errors, failure acks, missing acks, drops

// ------------------------------------------------------------ route (Accra) ----

// A closed loop of about 1.5 km around Osu / Ridge. Riders start at different
// points along it; steps are far below the server's 50 m/s jump limit.
const LOOP = [
  [5.6037, -0.187],
  [5.606, -0.184],
  [5.6085, -0.1815],
  [5.607, -0.178],
  [5.6045, -0.1795],
  [5.6025, -0.184],
];
const M_LAT = 110574;
const M_LNG = 111320 * Math.cos((5.6037 * Math.PI) / 180);
const SEGMENTS = LOOP.map((a, i) => {
  const b = LOOP[(i + 1) % LOOP.length];
  const dLat = b[0] - a[0];
  const dLng = b[1] - a[1];
  return {
    a,
    dLat,
    dLng,
    len: Math.hypot(dLat * M_LAT, dLng * M_LNG),
    heading: (((Math.atan2(dLng * M_LNG, dLat * M_LAT) * 180) / Math.PI) + 360) % 360,
  };
});
const LOOP_LEN = SEGMENTS.reduce((s, x) => s + x.len, 0);

const makeWalker = idx => {
  let s = (idx * 137) % LOOP_LEN;
  const latOffset = (idx % 20) * 0.00004; // spreads riders by a few metres
  return {
    next(dtMs) {
      s = (s + (SPEED_MPS * dtMs) / 1000) % LOOP_LEN;
      let left = s;
      let seg = SEGMENTS[0];
      for (const x of SEGMENTS) {
        seg = x;
        if (left <= x.len) break;
        left -= x.len;
      }
      const f = seg.len > 0 ? Math.min(left / seg.len, 1) : 0;
      return {
        latitude: seg.a[0] + seg.dLat * f + latOffset,
        longitude: seg.a[1] + seg.dLng * f,
        heading: Math.round(seg.heading),
      };
    },
  };
};

const fix = (walker, dtMs) => ({
  ...walker.next(dtMs),
  speed: SPEED_MPS,
  accuracy: 5 + Math.round(Math.random() * 10),
  timestamp: new Date().toISOString(),
});

// ----------------------------------------------------------------- options ----

const scenarios = {};
const addScenario = (name, fn, count) => {
  if (count <= 0) return;
  scenarios[name] = {
    executor: 'shared-iterations',
    exec: fn,
    vus: count,
    iterations: count, // one session per VU; iterationInTest picks the account
    maxDuration: `${DURATION_S + RAMP_S + 120}s`,
  };
};
addScenario('riders_job', 'ridersJob', RIDERS_JOB);
addScenario('riders_idle', 'ridersIdle', RIDERS_IDLE);
addScenario('customers', 'customersWatch', CUSTOMERS);
addScenario('admins', 'adminsWatch', ADMINS);
if (Object.keys(scenarios).length === 0) {
  throw new Error('Nothing to run: set at least one of RIDERS_JOB, RIDERS_IDLE, CUSTOMERS, ADMINS');
}

// Starting points, to be tuned after the first runs.
const thresholds = {
  error_rate: ['rate<0.01'],
  connect_time_ms: ['p(95)<2000'],
};
if (RIDERS_JOB + RIDERS_IDLE > 0) thresholds.ack_success_latency_ms = ['p(95)<300'];

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

// ---------------------------------------------------- socket.io session core ----

const KNOWN_EVENTS = [
  'booking:location:update',
  'rider.location.batch',
  'socket:connection:success',
  'booking:location:update:success',
  'booking:location:update:failure',
  'rider:location:update:success',
  'rider:location:update:failure',
  'realtime:rider:offline',
];
const eventTag = name => (KNOWN_EVENTS.indexOf(name) >= 0 ? name : 'other');

/**
 * One socket for one account. `hooks.onReady(ctx)` runs when the Socket.IO
 * connect packet arrives; `hooks.onEvent(ctx, name, payload)` for every event.
 * The session closes `DURATION_S` after it is connected.
 */
function runSession(role, token, index, total, hooks) {
  // Spread connects so the handshake (one user lookup each) is not a spike.
  if (RAMP_S > 0 && total > 1) sleep((RAMP_S * index) / total);

  const tags = { role };
  const startedAt = Date.now();
  let connected = false;
  let finished = false;
  const pending = {}; // event -> send time of the last unacked emit

  const res = ws.connect(WS_URL, { tags }, socket => {
    const send = text => socket.send(text);
    const ctx = {
      role,
      emit(name, payload) {
        if (pending[name] !== undefined) {
          ackMissing.add(1, { ...tags, event: name });
          errorRate.add(true, tags);
        }
        pending[name] = Date.now();
        send('42' + JSON.stringify([name, payload]));
      },
      // First call after a random delay (de-syncs riders), then every intervalMs.
      every(intervalMs, fn) {
        socket.setTimeout(() => {
          if (finished) return;
          fn();
          socket.setInterval(fn, intervalMs);
        }, Math.floor(Math.random() * intervalMs));
      },
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      for (const name of Object.keys(pending)) {
        if (Date.now() - pending[name] > ACK_TIMEOUT_MS) {
          ackMissing.add(1, { ...tags, event: name });
          errorRate.add(true, tags);
        }
      }
      socket.close();
    };

    socket.on('message', raw => {
      if (typeof raw !== 'string' || raw.length === 0) return;
      const kind = raw.charAt(0);

      if (kind === '0') {
        // Engine.IO open; now the Socket.IO CONNECT packet with the auth object.
        send('40' + JSON.stringify({ token }));
        return;
      }
      if (kind === '2') {
        send('3'); // answer the server's ping
        return;
      }
      if (kind !== '4') return;

      const sub = raw.charAt(1);
      if (sub === '0') {
        connected = true;
        connectTime.add(Date.now() - startedAt, tags);
        errorRate.add(false, tags);
        socket.setTimeout(finish, DURATION_S * 1000);
        if (hooks.onReady) hooks.onReady(ctx);
        return;
      }
      if (sub === '4') {
        // CONNECT_ERROR: bad or expired token, blocked account, rider not approved...
        errorRate.add(true, tags);
        ackFailures.add(1, { ...tags, event: 'connect', code: 'connect_error' });
        finished = true;
        socket.close();
        return;
      }
      if (sub === '1') {
        errorRate.add(true, tags);
        finished = true;
        socket.close();
        return;
      }
      if (sub !== '2') return;

      let packet;
      try {
        packet = JSON.parse(raw.slice(2));
      } catch (_e) {
        return;
      }
      if (!Array.isArray(packet) || typeof packet[0] !== 'string') return;
      const name = packet[0];
      const payload = packet[1];
      messagesReceived.add(1, { ...tags, event: eventTag(name) });

      if (name === 'session:expired' || name === 'session:revoked' || name === 'server:shutdown') {
        sessionEvents.add(1, { ...tags, event: name });
        if (name !== 'server:shutdown') errorRate.add(true, tags);
        return;
      }

      // <event>:success / <event>:failure acks for the events this script sent.
      const ack = /^(.*):(success|failure)$/.exec(name);
      if (ack && pending[ack[1]] !== undefined) {
        const latency = Date.now() - pending[ack[1]];
        delete pending[ack[1]];
        if (ack[2] === 'success') {
          ackSuccess.add(latency, tags);
          errorRate.add(false, tags);
        } else {
          ackFailure.add(latency, tags);
          errorRate.add(true, tags);
          const code = payload && typeof payload.code === 'string' ? payload.code : 'other';
          ackFailures.add(1, { ...tags, event: ack[1], code });
        }
        return;
      }

      if (hooks.onEvent) hooks.onEvent(ctx, name, payload);
    });

    socket.on('error', () => {
      errorRate.add(true, tags);
    });
    socket.on('close', () => {
      // A close we did not ask for (server drop, network, expired token).
      if (!finished) errorRate.add(true, tags);
      finished = true;
    });

    // The server never answers a socket that does not complete the handshake.
    socket.setTimeout(() => {
      if (!connected && !finished) {
        errorRate.add(true, tags);
        ackFailures.add(1, { ...tags, event: 'connect', code: 'connect_timeout' });
        finished = true;
        socket.close();
      }
    }, 15000);
  });

  if (!res || (res.status !== 101 && res.status !== 0)) {
    errorRate.add(true, tags);
    ackFailures.add(1, { ...tags, event: 'connect', code: 'upgrade_failed' });
  }
}

const ageOf = isoString => {
  const t = Date.parse(isoString);
  return Number.isFinite(t) ? Math.max(Date.now() - t, 0) : null;
};

// ---------------------------------------------------------------- scenarios ----

export function ridersJob() {
  const idx = execution.scenario.iterationInTest;
  const acct = jobRiders[idx];
  const walker = makeWalker(idx);
  runSession('rider_job', acct.token, idx, RIDERS_JOB, {
    onReady(ctx) {
      ctx.every(JOB_INTERVAL_MS, () => {
        ctx.emit('booking:location:update', {
          bookingId: acct.bookingId,
          ...fix(walker, JOB_INTERVAL_MS),
        });
      });
    },
  });
}

export function ridersIdle() {
  const idx = execution.scenario.iterationInTest;
  const acct = idleRiders[idx];
  const walker = makeWalker(idx + 1000);
  runSession('rider_idle', acct.token, idx, RIDERS_IDLE, {
    onReady(ctx) {
      ctx.every(IDLE_INTERVAL_MS, () => {
        ctx.emit('rider:location:update', fix(walker, IDLE_INTERVAL_MS));
      });
    },
  });
}

export function customersWatch() {
  const idx = execution.scenario.iterationInTest;
  const acct = customers[idx];
  runSession('customer', acct.token, idx, CUSTOMERS, {
    onEvent(_ctx, name, payload) {
      if (name !== 'booking:location:update') return;
      customerUpdates.add(1);
      const age = payload ? ageOf(payload.receivedAt) : null;
      if (age !== null) relayAge.add(age, { role: 'customer' });
    },
  });
}

export function adminsWatch() {
  const idx = execution.scenario.iterationInTest;
  const acct = admins[idx];
  runSession('admin', acct.token, idx, ADMINS, {
    onEvent(_ctx, name, payload) {
      if (name !== 'rider.location.batch') return;
      const items = payload && Array.isArray(payload.items) ? payload.items : [];
      adminBatches.add(1);
      adminItems.add(items.length);
      batchItems.add(items.length);
      const age = items.length ? ageOf(items[0].receivedAt) : null;
      if (age !== null) relayAge.add(age, { role: 'admin' });
    },
  });
}
