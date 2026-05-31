# Codex ChatGPT Auth Pool

Codex CI jobs can use a persistent ChatGPT auth pool instead of copying a static `auth.json` into every ephemeral job. This avoids `refresh_token_reused` failures while still allowing concurrent Codex jobs.

## How It Works

Set `CODEX_AUTH_POOL_DIR` to a persistent directory mounted into the GitLab runner containers. The directory contains numbered slots:

```text
/codex-auth-pool/
  slot-1/
    auth.json
  slot-2/
    auth.json
  slot-3/
    auth.json
```

Each Codex job:

1. Finds an unlocked healthy slot.
2. Locks that slot with `flock`.
3. Runs with `CODEX_HOME` set to the slot directory.
4. Lets Codex update `auth.json` in place when ChatGPT tokens rotate.
5. Releases the lock when the job exits.

Concurrency equals `CODEX_AUTH_POOL_SIZE`. Jobs only wait when all slots are busy or unhealthy.

## Runner Setup

On the runner host, create a protected pool directory:

```bash
sudo mkdir -p /var/lib/shipshape-codex-auth-pool
sudo chmod 700 /var/lib/shipshape-codex-auth-pool
```

Mount it into the Docker executor containers, for example:

```toml
volumes = [
  "/cache",
  "/var/lib/shipshape-codex-auth-pool:/codex-auth-pool"
]
```

Then set CI variables:

```text
CODEX_AUTH_POOL_DIR=/codex-auth-pool
CODEX_AUTH_POOL_SIZE=3
CODEX_AUTH_POOL_WAIT_SECONDS=1200
CODEX_AUTH_POOL_POLL_SECONDS=2
```

## Seeding Slots

Seed each slot with a separate ChatGPT Codex login. Do not copy the same `auth.json` into multiple slots, because that duplicates the same rotating refresh token.

One way to seed a slot is to run Codex with `CODEX_HOME` pointed at that slot:

```bash
sudo mkdir -p /var/lib/shipshape-codex-auth-pool/slot-1
sudo chown "$USER":"$USER" /var/lib/shipshape-codex-auth-pool/slot-1
chmod 700 /var/lib/shipshape-codex-auth-pool/slot-1
CODEX_HOME=/var/lib/shipshape-codex-auth-pool/slot-1 codex login
```

Repeat for `slot-2`, `slot-3`, and any additional pool slots.

## Failure Behavior

The issue worker preflights Codex auth before claiming an issue. If every pool slot is busy or unhealthy, the job fails without moving an issue from `codex:ready` to `codex:blocked`.

The legacy `CODEX_AUTH_JSON_B64` path still exists for rollback, but it should not be used for concurrent ChatGPT-authenticated Codex jobs because static auth files become stale after token rotation.
