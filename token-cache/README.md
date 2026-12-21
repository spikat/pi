# token-cache

A Pi extension that caches API keys produced by shell commands (`"apiKey": "!..."` in `models.json`) across model requests and across concurrent Pi processes.

## Why

Pi resolves `"apiKey": "!command"` via `resolveConfigValueUncached` (`execSync` with a 10 s timeout) on every model request. When the command invokes an authentication CLI backed by a keychain or `gpg-agent`, every request pays the command's latency, blocks the Node.js event loop, and risks timing out and leaving orphan child processes behind.

`token-cache` automatically discovers `!command` providers in `models.json`, groups providers that share the exact same command, and overlays them with an in-memory environment variable (`pi.registerProvider(id, { apiKey: "$PI_TOKEN_CACHE_..." })`).

- **Zero `execSync` on the hot path**: Pi resolves `$PI_TOKEN_CACHE_...` from memory in nanoseconds.
- **JWT-aware expiration**: decodes the JWT `exp` claim and proactively refreshes 5 minutes before expiry (and refreshes in the background every minute).
- **Cross-process cache & lock**: persists tokens atomically (`0600`) in `$XDG_RUNTIME_DIR/pi-token-cache` (RAM-backed tmpfs on Linux, falling back to a `0700` per-UID temp directory) with atomic `O_EXCL` lockfiles and double-checked locking so only one Pi process refreshes at a time.
- **No orphan processes**: runs commands asynchronously in a detached process group (`detached: true`) and terminates the full process tree on timeout or shutdown.
- **Survives `models.json` regeneration**: does not edit `models.json`; overlays are applied at runtime and updated automatically when `models.json` changes.
- **Stale-while-error fallback**: if a proactive refresh fails while the cached token has not actually expired yet, the still-valid token continues to be used.

## Usage

Install from npm:

```bash
pi install npm:@spikat/pi-token-cache
```

Or test from a local checkout:

```bash
pi -e ./token-cache
```

No configuration is required. Once loaded, any provider in `~/.pi/agent/models.json` whose `apiKey` starts with `!` is cached automatically.

### Command

```text
/token-cache [status|refresh|clear]
```

- `/token-cache` / `/token-cache status` — show cache directory, tracked providers, token type (`jwt` / `opaque`), time until refresh/expiration, and hit/refresh counters.
- `/token-cache refresh` — force an immediate asynchronous refresh of all tracked command groups.
- `/token-cache clear` — remove cached token files and unset overlays so tokens refresh on the next request.

## Configuration (optional environment variables)

| Variable | Default | Description |
| --- | --- | --- |
| `PI_TOKEN_CACHE_DIR` | `$XDG_RUNTIME_DIR/pi-token-cache` | Override the cache directory (must be private `0700`, owned by the current user, and not a symlink). |
| `PI_TOKEN_CACHE_MARGIN_SEC` | `300` | Seconds before JWT `exp` to trigger a proactive refresh. |
| `PI_TOKEN_CACHE_TIMEOUT_MS` | `30000` | Asynchronous timeout in milliseconds for executing a token command. |
| `PI_TOKEN_CACHE_FALLBACK_TTL_SEC` | `300` | Cache TTL in seconds for non-JWT (opaque) tokens. Set to `0` to disable caching non-JWT tokens. |
| `PI_TOKEN_CACHE_FAILURE_COOLDOWN_MS` | `15000` | Cross-process cooldown in milliseconds after a failed token refresh before automatic retries run again (bypassed by `/token-cache refresh`). Set to `0` to disable. |

## Security model

- Cache directories are created with mode `0700` and validated with `lstat` to reject symlinks and foreign ownership.
- Cache files are written atomically via unique `O_EXCL` temp files in mode `0600` and refused on read if group/world-accessible or symlinked.
- Child token commands receive an environment stripped of `PI_TOKEN_CACHE_*` variables.
