# Self-hosting without npm on the server

[简体中文](./SELF-HOST.md) · [Team workflow platform guide](./TEAM-AGENT.EN.md)

Build the Tidu container image on a development machine, then transfer the image and configuration to a Linux server. The server needs Docker and Compose, not Node.js, npm, source code, or an npm registry. By default, the bundle starts the SQLite-backed team workflow platform, `tidu-team-server`, without a server model. Enable `full` for the Tidu runtime and PostgreSQL. Members install either the official npm package or a customized one from [internal npm](./TEAM-AGENT.EN.md#option-2-customize-the-source-and-publish-to-internal-npm) with the team's service URL already set.

The ANPA shared tool library uses a separate `tidu-anpa serve` process and managed tool directory. The bundle’s backup and recovery instructions cover the team workflow platform and full-mode data volumes. [Shared tool library deployment](./ANPA-EVOLUTION.EN.md#shared-tool-library)

## Deploy from a development machine

1. From the repository root, choose `linux/amd64` or `linux/arm64` to match the server and use a new tag for each delivery. Append `full` to the bundle command to include the PostgreSQL image.

   ```bash
   BUNDLE_DIR="$HOME/tidu-release-1.1.2"
   sh scripts/bundle-self-host.sh linux/amd64 1.1.2 "$BUNDLE_DIR"
   ssh operator@server 'install -d -m 700 "$HOME/tidu-deploy"'
   scp -r "$BUNDLE_DIR" operator@server:tidu-deploy/
   ```

2. On the server, enter `~/tidu-deploy/tidu-release-1.1.2`. On first setup, copy the example to `../team.json` and fill in the project and separate member and verifier credentials. Generate each token with `openssl rand -hex 32`. Keep credentials out of Git. Keep the parent directory at mode `0700` and make the file readable to the non-root container user, for example with `chmod 0444 ../team.json` inside this restricted directory. Point `TIDU_TEAM_CONFIG_FILE` at this same file during upgrades.

   ```bash
   sha256sum -c SHA256SUMS
   docker load -i images.tar
   export TIDU_TEAM_CONFIG_FILE="$HOME/tidu-deploy/team.json"
   docker compose -p tidu-self-host --env-file release.env run --rm --no-deps team tidu-team-server --check-config
   docker compose -p tidu-self-host --env-file release.env up -d --no-build --pull never --wait
   curl -fsS http://127.0.0.1:9650/health
   ```

3. For full mode, use the bundle built with PostgreSQL. Inject `TIDU_POSTGRES_PASSWORD` through a protected environment (a random hexadecimal password works). Add `--profile full` before `up` and check `127.0.0.1:9639/health` as well. The runtimes use separate data volumes, and PostgreSQL is not published on the host. For remote team access, point an existing HTTPS reverse proxy at `127.0.0.1:9650`, preserve `Authorization`, and exclude credentials and request bodies from logs.

The Tidu health response in full mode should report `deployment: "enterprise"`. Before enabling employee model requests, configure a dedicated gateway token, trusted identity proxy, and request quota. [Enterprise deployment guide](./REMOTE-DEPLOYMENT.EN.md#employee-access-and-quotas)

## SQLite configuration

Edit `storage.path` and `storage.sqlite` in `team.json`. `storage.path` is an absolute SQLite file path. In a container it must be on a writable persistent volume (default: `/var/lib/tidu-team`) with an existing parent directory. `TIDU_TEAM_DATABASE` overrides the path, not the SQLite settings. Run `--check-config` to validate the file, then recreate the team container to apply it. Validation does not open the database; check startup separately.

| `storage.sqlite` key | Supported values and purpose |
| --- | --- |
| `busyTimeoutMs` | `0`–`60000` milliseconds; defaults to `5000`, the write-lock wait |
| `journalMode` | `wal` / `delete`; omission leaves the journal mode unchanged; the example uses `wal` |
| `synchronous` | `normal` / `full` / `extra`; the example uses `full`, trading write cost for durability |
| `walAutoCheckpointPages` | `1`–`100000` pages; requires explicit `wal` |
| `journalSizeLimitBytes` | `-1`, or `0`–`1073741824`; controls retained journal size after cleanup, not a hard disk limit |
| `cacheKiB`, `mmapBytes` | Suggested cache `1`–`1048576` KiB; mapping `0`–`1073741824` bytes, `0` disables it; SQLite build limits apply |
| `tempStore`, `secureDelete` | Temporary storage: `default` / `file` / `memory`; `secureDelete` is a boolean that controls overwriting deleted database content |
| `pageSizeBytes` | A power of two from `512` to `65536`; can initialize a fresh database. An existing database with a different size fails startup rather than migrating online |

Except for the lock timeout, omitted settings preserve SQLite's current or connection defaults. Arbitrary PRAGMAs and SQL are not accepted. Run one writer instance per file. Keep a WAL database and its sidecar files on the same local persistent volume.

## Upgrade and restore

Start the new release with the same Compose project name `tidu-self-host` and existing configuration to retain its volumes. Before upgrading, use SQLite backup tooling to make a consistent snapshot, or stop the service and back up the entire team volume. Do not copy only the main file during WAL writes. In full mode, separately back up PostgreSQL and the existing Tidu volume. Check backup and version compatibility before rolling back, and do not use `down -v` on a production instance. After recreation, use the same task ID to verify that planning resumes, the trace is retained, and independent verification still works.
