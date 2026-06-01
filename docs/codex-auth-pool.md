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

The OVH runner bootstrap script creates the protected pool directory, pre-creates
slots, and mounts it into Docker executor containers:

```bash
GITLAB_RUNNER_TOKEN=... CODEX_AUTH_POOL_SIZE=3 ./scripts/setup-gitlab-runner-ovh.sh
```

When `GITLAB_RUNNER_TOKEN` is a modern GitLab runner authentication token
(`glrt-*`), configure tags, locked state, untagged-job behavior, and access level
on the GitLab runner record before running the script. GitLab Runner 19 rejects
those reserved options during `gitlab-runner register` for authentication-token
registrations. The bootstrap script detects `glrt-*` tokens and only sends the
local Docker executor settings in that mode. It also clears reserved
`REGISTER_*` and `RUNNER_*` registration environment variables before invoking
`gitlab-runner register`, because GitLab Runner treats those the same as the
rejected command-line options for authentication-token registrations.

By default it mounts `/var/lib/shipshape-codex-auth-pool` on the host to
`/codex-auth-pool` in CI containers, registers the runner with the dedicated
`shipshape-codex-auth` tag, locks it to this project, and disables untagged jobs.
Do not reuse the `shipshape-audit` tag or any general-purpose runner tag for this
runner. Docker executor volumes are runner-wide, so every job that lands on this
runner can read the mounted auth pool. Only Codex jobs should carry the
`shipshape-codex-auth` tag.

If the GitLab project accepts pipelines from untrusted users or forks, set
`RUNNER_ACCESS_LEVEL=ref_protected` and restrict auth-pool-backed jobs to
protected refs/schedules. Use `RUNNER_ACCESS_LEVEL=not_protected` only when
pipeline authors with access to the `shipshape-codex-auth` tag are trusted.

For an existing runner, either re-run the bootstrap script or make the equivalent
host changes manually. Create a protected pool directory:

```bash
sudo mkdir -p /var/lib/shipshape-codex-auth-pool
sudo chmod 700 /var/lib/shipshape-codex-auth-pool
```

Mount it into the Docker executor containers, for example:

```toml
locked = true
run_untagged = false
tag_list = ["shipshape-codex-auth"]

volumes = [
  "/cache",
  "/var/lib/shipshape-codex-auth-pool:/codex-auth-pool"
]
```

If an auth-pool runner was previously registered as `shipshape-audit` or allowed
untagged jobs, unregister or reconfigure that runner before enabling the pool.
Reseed or rotate every slot if any non-Codex job may have run while the pool was
mounted.

Then set CI variables:

```text
CODEX_AUTH_POOL_DIR=/codex-auth-pool
CODEX_AUTH_POOL_SIZE=3
CODEX_AUTH_POOL_WAIT_SECONDS=1200
CODEX_AUTH_POOL_POLL_SECONDS=2
CODEX_AUTH_POOL_RUNNER_ENABLED=true
```

Leave `CODEX_AUTH_POOL_RUNNER_ENABLED=false` until the dedicated
`shipshape-codex-auth` runner is registered and online. This prevents Codex jobs
from sitting pending on a tag that GitLab cannot currently schedule.

## Seeding Slots

Seed each slot with a separate ChatGPT Codex login. Do not copy the same `auth.json` into multiple slots, because that duplicates the same rotating refresh token.

Use the seeding helper from the runner host:

```bash
CODEX_AUTH_POOL_HOST_DIR=/var/lib/shipshape-codex-auth-pool \
CODEX_AUTH_POOL_SIZE=3 \
./scripts/codex-auth-pool-seed.sh
```

The helper validates existing `auth.json` files and skips seeded slots. Set
`CODEX_AUTH_POOL_RESEED=true` to force a fresh login for every slot.

You can also seed a single slot manually by running Codex with `CODEX_HOME`
pointed at that slot:

```bash
sudo mkdir -p /var/lib/shipshape-codex-auth-pool/slot-1
sudo chown "$USER":"$USER" /var/lib/shipshape-codex-auth-pool/slot-1
chmod 700 /var/lib/shipshape-codex-auth-pool/slot-1
CODEX_HOME=/var/lib/shipshape-codex-auth-pool/slot-1 codex login
```

Repeat for `slot-2`, `slot-3`, and any additional pool slots.

Only set the project-level `CODEX_AUTH_POOL_DIR` CI variable after at least one
slot has been seeded. If it is enabled before seeding, Codex jobs will correctly
fail while waiting for a healthy slot instead of falling back to stale static
auth.

## Failure Behavior

The issue worker preflights Codex auth before claiming an issue. If every pool slot is busy or unhealthy, the job fails without moving an issue from `codex:ready` to `codex:blocked`.

The legacy `CODEX_AUTH_JSON_B64` path still exists for rollback, but it should not be used for concurrent ChatGPT-authenticated Codex jobs because static auth files become stale after token rotation.
