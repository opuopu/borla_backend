# Realtime load test (k6)

`realtime.k6.js` drives the Socket.IO server the way the apps and the dashboard do. It needs only the [k6](https://k6.io) binary; there is no npm dependency. It speaks Socket.IO v4 / Engine.IO v4 by hand over `k6/ws` (websocket transport only, default path `/socket.io/`).

**This script has not been run yet (task RT-S4 only wrote it).** Run it against staging only. Never against production, and never against the shared development database without the owner's OK: it creates real socket sessions and makes the server write rider locations (`user.location`, `onlineStatus`) and, for job riders, movement evidence.

## What it measures

| Scenario | Env size | Behaviour |
|---|---|---|
| `riders_job` | `RIDERS_JOB` | Rider on an active job: `booking:location:update` with its `bookingId` every 5 s along a small loop in Accra (about 7 m/s, well under the server's 50 m/s jump limit). |
| `riders_idle` | `RIDERS_IDLE` | Available rider without a job: `rider:location:update` every 60 s. |
| `customers` | `CUSTOMERS` | Connects, counts received `booking:location:update` (the relay of the rider's position). |
| `admins` | `ADMINS` | Connects, counts `rider.location.batch` events and the items in them. |

Metrics (all tagged by `role`):

- `connect_time_ms`: WebSocket open to the Socket.IO connect packet (includes the handshake user lookup).
- `ack_success_latency_ms` / `ack_failure_latency_ms`: send to `<event>:success` / `<event>:failure`. A failure ack carries the server `code` (`ON_JOB`, `OFFLINE`); it is counted in `ack_failures{event,code}`.
- `ack_missing`: no ack before the next send or by the end. A packet dropped by the server's throttle gets no ack by design, so a few can be normal; many means overload or wrong accounts.
- `messages_received` (k6 prints the total and the per-second rate; tagged by event), `customer_location_updates`, `admin_batches`, `admin_batch_items_total`, `admin_batch_items` (items per batch).
- `relay_age_ms`: the server's `receivedAt` to the load generator's clock. Only meaningful when the generator's clock is synced (NTP); treat it as indicative.
- `session_events`: `session:expired`, `session:revoked`, `server:shutdown` seen.
- `error_rate`: connect errors, socket errors, unexpected closes, failure acks, missing acks, expired or revoked sessions.

Thresholds (starting points, tune after the first runs): `error_rate < 1%`, `ack_success_latency_ms p(95) < 300 ms`, `connect_time_ms p(95) < 2000 ms`.

## Preparing accounts (staging only)

1. Use a staging database and a staging server (own Redis, own Mongo). Do not point this at the shared database or production.
2. Seed demo data on staging with `npm run seed:demo` (dry run), then `npm run seed:demo -- --apply` (demo records use `@demo.borla.test`; remove them with `-- --clean --apply`). The load test needs far more accounts than the seed creates; extend the seed or generate extra riders, customers and staff on staging.
3. Requirements the server enforces at the handshake: verified account, not blocked or deleted, riders `riderVerified`. One account per virtual user (the server throttles a rider that sends faster than once per second, so do not share a token).
   - Job riders: assigned to a booking whose status is one of `accepted ... awaiting_payment`; put that booking id in `bookingId`. The matching customer (the booking's owner) should be in `customers` so the relay has a listener.
   - Idle riders: `riderAvailability` available (or legacy `onlineStatus` online), and no active job.
   - Admins: any `admin`, `sub_admin` or `super_admin` account (they join the realtime-monitor room).
4. Obtain access tokens (login against staging) and write the file. Never commit it; keep it outside the repository or git-ignored.

```json
{
  "riders": [
    { "token": "<access token>", "bookingId": "<24-hex booking id>" },
    { "token": "<access token>" }
  ],
  "customers": [{ "token": "<access token>" }],
  "admins": [{ "token": "<access token>" }]
}
```

Riders with a `bookingId` feed `riders_job`, riders without feed `riders_idle`. The script stops at start-up if a requested size exceeds the accounts available. Tokens must outlive the run: the server disconnects a socket when its access token expires (`session:expired`, counted as an error). Use `ACCOUNTS_FILE` as an absolute path, or relative to the script.

## Running

Common variables: `ACCOUNTS_FILE`, `BASE_WS_URL` (for example `wss://staging.example.com`, scheme `ws` or `wss`, no path), `DURATION` (session length once connected, default `2m`), `RAMP_UP` (seconds over which connects are spread, default 30; use about one second per 50 sockets so the handshake is not a spike), `SOCKET_PATH` (default `/socket.io/`). Optional: `JOB_INTERVAL_S` (5), `IDLE_INTERVAL_S` (60), `SPEED_MPS` (7).

Smoke (a few sockets, to check accounts and wiring):

```
k6 run -e ACCOUNTS_FILE=./accounts.json -e BASE_WS_URL=wss://staging.example.com \
  -e RIDERS_JOB=5 -e RIDERS_IDLE=5 -e CUSTOMERS=5 -e ADMINS=1 -e DURATION=2m loadtest/realtime.k6.js
```

Stepped loads. Run one step, let the server settle and read the dashboards before the next. The ratios below follow a guess of mostly idle riders; the real numbers are still an open client item (RT-D4).

```
# step 1: 500 riders (150 on a job, 350 idle), 150 customers, 3 admins
k6 run -e ACCOUNTS_FILE=./accounts.json -e BASE_WS_URL=wss://staging.example.com \
  -e RIDERS_JOB=150 -e RIDERS_IDLE=350 -e CUSTOMERS=150 -e ADMINS=3 \
  -e DURATION=10m -e RAMP_UP=60 loadtest/realtime.k6.js

# step 2: 2000 riders
k6 run ... -e RIDERS_JOB=600 -e RIDERS_IDLE=1400 -e CUSTOMERS=600 -e ADMINS=5 \
  -e DURATION=15m -e RAMP_UP=120 loadtest/realtime.k6.js

# step 3: 5000 riders
k6 run ... -e RIDERS_JOB=1500 -e RIDERS_IDLE=3500 -e CUSTOMERS=1500 -e ADMINS=10 \
  -e DURATION=20m -e RAMP_UP=300 loadtest/realtime.k6.js
```

Watch the load generator too: if k6 itself is above about 80% CPU or the machine runs out of file descriptors, the latencies are the generator's, not the server's. Run it close to the server (same region) and split larger steps over several k6 machines, each with its own accounts file.

## What to watch on the server

- CPU per pod and Node event-loop lag (the ingest handler runs zod, a Redis write and an adapter publish per accepted packet).
- Redis: ops per second, memory, pub/sub traffic (the adapter publishes every customer emit and admin batch), and connection count.
- Mongo: writes per second on `users` (location and `onlineStatus`) and on movement evidence, plus the handshake reads (`users` lookup per connect, `bookings` reads for the job cache).
- Sockets per pod, outbound bandwidth (admin batches are the large messages), and any `server:shutdown` or restarts during the run.
- Logs: the server logs no payloads; watch for `Location jump rejected`, `Location cache failed`, `Presence refresh failed` and Prisma errors.

## Estimates to confirm

Derived from the code and `documentation/docs/04-proposed-workflows/realtime-architecture.md` section 9 (build values in `src/app/utils/riderLocation.ts`). They are arithmetic, not measurements; the run should confirm or correct them.

- Inbound packets: job riders 0.2/s each (5 s), idle riders 1/60 per second each. At 5000 riders (1500 job, 3500 idle) that is about 300 + 58 = about 360 packets/s.
- Customer relay: one `booking:location:update` per accepted job packet, so about 300/s at 1500 job riders (one adapter publish each).
- Mongo `user.update` for location: at most once per rider per 30 s on a job and per 60 s idle, so about 50 + 58 = about 110 writes/s at the 5000 step, not one per packet (the docs say no per-packet writes).
- Admin map: one `rider.location.batch` every 2 s per pod (`ADMIN_MAP_BATCH_MS`) with the latest position of each rider that sent since the last flush, so a batch holds at most one item per rider. At 5000 riders it is on the order of 1 MB or less per batch per admin, so 10 admins is about 5 MB/s outbound. If this is the bottleneck, zone rooms (still open) are the planned fix.
- Handshake: each connect does one `users` lookup; a reconnect storm after a deploy is a connection and Mongo spike, which `RAMP_UP` mimics at a gentle rate (drop `RAMP_UP` to test the worst case on staging).
- Acks: p95 under 300 ms and error rate under 1% at the 2000 step is the working target; the 5000 step is exploratory until the client gives real concurrent-rider numbers (RT-D4).

Record results (date, step, pod count, k6 summary, peak CPU, Redis ops, Mongo writes) in the Handoff log or the realtime page when you run it.
