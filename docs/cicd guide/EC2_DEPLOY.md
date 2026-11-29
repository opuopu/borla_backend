# Deploying the API and the admin dashboard to EC2

How it works: a push to `main` in each repository builds a Docker image, pushes
it to GitHub Container Registry (GHCR), then connects to the EC2 host over SSH
and restarts that one service. The host's nginx handles TLS and proxies:

| Domain | nginx proxies to | Repository workflow | Folder on host |
| --- | --- | --- | --- |
| `api.borlaborla.com` | `127.0.0.1:5000` (API + Socket.IO + Redis) | server `.github/workflows/deploy.yml` | `/opt/borla/api` |
| `dashboard.borlaborla.com` | `127.0.0.1:5071` (Next.js) | dashboard `.github/workflows/deploy.yml` | `/opt/borla/admin` |

Containers bind to `127.0.0.1` only, so they can only be reached through nginx.

## 1. One-time host setup (EC2 `15.240.53.92`)

```bash
# Docker Engine + compose plugin (Ubuntu)
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER     # log out and back in
sudo mkdir -p /opt/borla/api /opt/borla/admin
sudo chown -R $USER:$USER /opt/borla
timedatectl status                # "System clock synchronized: yes" is required for 2FA
```

- Security group: open 22 (your IP only), 80 and 443. Do not open 5000 or 5071.
- MongoDB Atlas → Network Access: add `15.240.53.92`.
- Create a deploy SSH key: `ssh-keygen -t ed25519 -f borla-deploy -N ""`, add
  `borla-deploy.pub` to `~/.ssh/authorized_keys` on the host, and put the private
  key in the GitHub secret `EC2_SSH_KEY`.

## 2. `/opt/backend.env` (created by hand, never committed)

Start from the server `.env.example` and set the production values. The ones
that matter for login and 2FA:

```env
NODE_ENV=production
SERVER_URL=https://api.borlaborla.com
CLIENT_URL=https://dashboard.borlaborla.com
CORS_ORIGINS=https://dashboard.borlaborla.com
# MUST be the same value as the environment where staff enrolled 2FA
# (the database is shared). A different key means stored 2FA secrets cannot
# be decrypted and every enrolled admin is locked out.
TWO_FACTOR_ENC_KEY=<copy the existing value>
JWT_ACCESS_SECRET=<long random>
JWT_REFRESH_SECRET=<long random>
```

`REDIS_URL`, `TRUST_PROXY`, `PORT` and `IP` are set by `deploy/compose.prod.yml`;
leave them out. `sudo chown ubuntu:ubuntu /opt/backend.env && chmod 600 /opt/backend.env`.

## 3. GitHub settings (both repositories)

Secrets: `EC2_HOST` = `15.240.53.92`, `EC2_USER` (e.g. `ubuntu`), `EC2_SSH_KEY`.
Create an environment named `production` (optionally with required reviewers so
each deploy needs a click).

Dashboard repository variables (built into the JS bundle, so not secret):

| Variable | Value |
| --- | --- |
| `NEXT_PUBLIC_BASE_URL` | `https://api.borlaborla.com/api/v1` |
| `NEXT_PUBLIC_SOCKET_API` | `https://api.borlaborla.com` |
| `NEXT_PUBLIC_FILE_URL` | `https://api.borlaborla.com` |
| `NEXT_PUBLIC_GOOGLE_MAP_KEY` | browser Maps key restricted to `dashboard.borlaborla.com` |

Changing a variable needs a new dashboard build (re-run the workflow).

## 4. nginx

TLS certificates via certbot as already set up. The proxy blocks must pass the
WebSocket upgrade and the client IP:

```nginx
server {
    server_name api.borlaborla.com;
    client_max_body_size 20m;
    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }
    # listen 443 ssl; ssl_certificate ... (certbot)
}

server {
    server_name dashboard.borlaborla.com;
    location / {
        proxy_pass http://127.0.0.1:5071;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    # listen 443 ssl; ssl_certificate ... (certbot)
}
```

If a load balancer or Cloudflare sits in front of nginx, change `TRUST_PROXY` in
`deploy/compose.prod.yml` to `2`.

## 5. Pipeline, deploying, schema changes and rollback

Flow: branch -> pull request -> CI green -> merge to `main` -> test -> build
image -> deploy (waits for approval) -> health check.

| Repository | Pull request check (required) | Deploy workflow stages | Rollback workflow |
| --- | --- | --- | --- |
| server | `server-ci.yml` job `test`: `tsc --noEmit` + jest | `deploy-api`: test -> build -> deploy | `rollback-api` |
| dashboard | `ci.yml` job `build-check`: `next build` | `deploy-admin`: check -> build -> deploy | `rollback-admin` |

- Deploy: merge a pull request into `main` (or Actions -> deploy-* -> Run
  workflow). The deploy job waits until a reviewer approves the `production`
  environment. Deploy the API first the first time.
- A red test or build stops the pipeline before any image is pushed.
- Schema changes are not applied by CI. Run `npm run prisma:migrate` against
  the production database as a deliberate step before deploying the code.
- Rollback: Actions -> `rollback-api` (or `rollback-admin`) -> Run workflow ->
  the full commit SHA of an earlier good deploy. Nothing is rebuilt; the same
  health check decides success. Run the deploy workflow again to return to the
  latest code.
- Logs: `docker compose -f compose.prod.yml logs -f api`.

GitHub settings for this flow (each repository):

- Settings -> Environments -> `production` -> Required reviewers: the owner.
- Settings -> Branches -> branch protection rule for `main`: require a pull
  request before merging; require status checks to pass (`test` on the
  server, `build-check` on the dashboard); do not allow force pushes.

## 6. Why 2FA keeps working after the move

- TOTP secrets, recovery codes, replay guard and login challenges are all in
  MongoDB, so restarts and redeploys do not reset them.
- The secrets are encrypted with `TWO_FACTOR_ENC_KEY`; keep it identical (see 2).
- Codes are time-based: the host clock must be synced (EC2 uses Amazon Time
  Sync by default; check with `timedatectl`).
- The refresh cookie is `Secure; SameSite=None` in production, so the site
  must be served over **HTTPS**. Testing over `http://15.240.53.92` lets you
  log in, but the session is lost on page reload. `api.` and `dashboard.` on the
  same parent domain count as same-site, so browsers do not block the cookie.
- `CORS_ORIGINS` must list exactly `https://dashboard.borlaborla.com` (no trailing slash).
- `TRUST_PROXY=1` makes the login/2FA rate limits count each user's IP rather
  than nginx's single IP.

Smoke test after the first deploy: log in as an admin with 2FA enrolled → enter
the authenticator code → reload the page (still logged in) → log out and back in
with a recovery code.
