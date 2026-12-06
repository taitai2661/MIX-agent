import os
import socket
import threading
import time
from datetime import timedelta
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urlsplit

DATA = Path(os.getenv("MIX_DATA", ".data")).resolve()
KEYS = Path(os.getenv("MIX_KEYS", str(DATA / "keys"))).resolve()
# Version written into newly encrypted secrets. To rotate, place the old key at
# master.key.v<N> and set MIX_KEY_VERSION=<new> after replacing master.key;
# decrypt() keeps reading every version from the keyring.
KEY_VERSION = int(os.getenv("MIX_KEY_VERSION", "1"))
ARTIFACTS = DATA / "artifacts"
# Directory scanned for Agent Skills (``*/SKILL.md``). Inside the data volume
# by default; point MIX_SKILLS_DIR at a host folder to author them there.
SKILLS_DIR = Path(os.getenv("MIX_SKILLS_DIR", str(DATA / "skills"))).resolve()
# Read-only mount of the folder the user works on (compose sets the path).
# AGENTS.md / CLAUDE.md and the project's own skills are read from here; when
# the directory is absent — no bind mount, or the unit tests — both simply
# contribute nothing.
PROJECT_DIR = Path(os.getenv("MIX_PROJECT_MOUNT", "/project"))
DATABASE_URL = os.getenv("DATABASE_URL")
if not DATABASE_URL:
    if not os.getenv("DB_PASSWORD_FILE"):
        raise RuntimeError("PostgreSQL DATABASE_URL or DB_PASSWORD_FILE is required")
    from urllib.parse import quote

    DATABASE_URL = (
        "postgresql+psycopg://mix:"
        + quote(Path(os.environ["DB_PASSWORD_FILE"]).read_text().strip())
        + "@db/mix"
    )
if not DATABASE_URL.startswith("postgresql+psycopg://"):
    raise RuntimeError("MIX agent requires a postgresql+psycopg DATABASE_URL")
RUNNER_URL = os.getenv("RUNNER_URL", "http://execution-runner:8001")
MCP_URL = os.getenv("MCP_URL", "http://mcp-runner:8002")
MCP_MANAGER_URL = os.getenv("MCP_MANAGER_URL", "http://mcp-manager:8003")
BROWSER_URL = os.getenv("BROWSER_URL", "http://browser-runner:8005")
BROWSER_PROVISIONER_URL = os.getenv("BROWSER_PROVISIONER_URL", "http://browser-provisioner:8006")
PUBLIC_ORIGIN = os.getenv("PUBLIC_ORIGIN", "http://localhost:8080").rstrip("/")
COOKIE_SECURE = PUBLIC_ORIGIN.startswith("https://")
# Where the models.dev catalog lives: the published ``api.json`` or a local
# file.  ``MIX_MODEL_INFO_URL`` is a deprecated read-only alias; pointing it at
# the old ``v1/`` layout simply yields no catalog.
MODELS_DEV_URL = (
    os.getenv("MIX_MODELS_DEV_URL") or os.getenv("MIX_MODEL_INFO_URL") or "https://models.dev/api.json"
).rstrip("/")
MAX_UPLOAD = 20 * 1024 * 1024
# Upper bound for a normal JSON request (attachments are base64, so this is
# larger than MAX_UPLOAD). Backup uploads have their own, larger limit.
MAX_REQUEST_BODY = 64 * 1024 * 1024
# Bump when the capability-probe semantics change so previously stored
# "unsupported"/"unknown" verdicts are not treated as authoritative.
TOOL_PROBE_VERSION = 3
# A confirmed capability is re-checked after this age so provider updates are
# noticed without probing on every request.
PROBE_MAX_AGE = timedelta(days=14)
# An inconclusive probe is retried sooner, but never on every scheduler tick.
PROBE_UNKNOWN_RETRY = timedelta(hours=6)
# Bound the provider calls a single scheduler tick and a single Auto request
# may spend on capability confirmation.
PROBE_BATCH = 2
PROBE_SELECT_BATCH = 3
# Never let an unresponsive provider stall the scheduler loop.
PROBE_TICK_TIMEOUT_SECONDS = 45
# Model catalogues are refreshed in the background so a failed or stale fetch
# never needs a user-triggered retry. Failed fetches back off exponentially.
MODEL_SYNC_REFRESH_SECONDS = 6 * 3600
MODEL_SYNC_RETRY_BASE_SECONDS = 5 * 60
MODEL_SYNC_RETRY_MAX_SECONDS = 60 * 60
MODEL_SYNC_BATCH = 2
MODEL_SYNC_TICK_TIMEOUT_SECONDS = 60


_ORIGIN_DNS_CACHE: dict[str, tuple[float, frozenset]] = {}
_ORIGIN_DNS_LOCK = threading.Lock()
_ORIGIN_DNS_TTL_SECONDS = 60.0


def _origin_ips(hostname):
    """Resolve a hostname back to the set of IP addresses it may use.

    Accepts literal IPs too.  ``localhost`` resolves to its loopback
    address(es) instead of being rejected by ``ip_address`` only accepting
    literals.  Returns an empty set when nothing resolves.

    ``getaddrinfo`` is blocking, and this runs inside the async Origin
    middleware for every non-GET request.  A short process-local cache keeps a
    slow or hostile resolver from stalling the event loop on every request.
    """
    if not hostname:
        return set()
    key = hostname.lower().rstrip(".")
    now = time.monotonic()
    with _ORIGIN_DNS_LOCK:
        cached = _ORIGIN_DNS_CACHE.get(key)
    if cached and now - cached[0] < _ORIGIN_DNS_TTL_SECONDS:
        return set(cached[1])
    resolved = set()
    try:
        resolved.add(ip_address(hostname))
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(hostname, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror:
        infos = ()
    for _family, _type, _proto, _canonname, sockaddr in infos:
        ip = str(sockaddr[0])
        if ":" in ip:
            ip = ip.split("%")[0]
        try:
            resolved.add(ip_address(ip))
        except ValueError:
            continue
    with _ORIGIN_DNS_LOCK:
        _ORIGIN_DNS_CACHE[key] = (now, frozenset(resolved))
    return resolved


def allowed_origin(origin: str, *, scheme: str, host: str, forwarded: bool = False) -> bool:
    """Allow the configured public origin, plus a direct private/loopback origin.

    The private-IP exception supports opening the Docker-published port from a
    LAN browser before PUBLIC_ORIGIN has been configured.  Hostnames (``localhost``,
    a ``.local`` name, ...) are resolved to their addresses so they work exactly
    like the literal IP would.  It intentionally requires the browser origin and
    the request destination to resolve to the same address and port, rather than
    trusting arbitrary private-network origins.
    """
    if origin == PUBLIC_ORIGIN:
        return True
    if forwarded:
        return False
    try:
        source = urlsplit(origin)
        target = urlsplit("//" + host)
        if (
            source.scheme != scheme
            or source.path
            or source.query
            or source.fragment
            or source.username
            or source.password
            or target.username
            or target.password
        ):
            return False
        source_ips = _origin_ips(source.hostname or "")
        target_ips = _origin_ips(target.hostname or "")
        source_port = source.port or (443 if source.scheme == "https" else 80)
        target_port = target.port or (443 if scheme == "https" else 80)
    except ValueError:
        return False
    if source_port != target_port:
        return False
    for ip in source_ips & target_ips:
        if ip.is_private or ip.is_loopback:
            return True
    return False


def initialize():
    import logging

    logger = logging.getLogger(__name__)
    for path in (DATA, KEYS, ARTIFACTS, SKILLS_DIR):
        path.mkdir(parents=True, exist_ok=True)
    if os.getenv("MIX_MODEL_INFO_URL") and not os.getenv("MIX_MODELS_DEV_URL"):
        # Kept for existing deployments, but say so: the alias silently kept
        # working long after the catalog moved, so nobody migrated.
        logger.warning("MIX_MODEL_INFO_URL is deprecated; use MIX_MODELS_DEV_URL instead.")
    if not COOKIE_SECURE:
        # Without https the session cookie cannot carry the Secure flag, so a
        # network observer can steal it. Supported only behind a
        # TLS-terminating proxy that sets PUBLIC_ORIGIN=https://....
        logger.warning(
            "PUBLIC_ORIGIN is %r: session cookie Secure flag is off. "
            "Serve behind a TLS-terminating proxy with PUBLIC_ORIGIN=https://... in production.",
            PUBLIC_ORIGIN,
        )
    if os.getenv("MIX_METRICS_PUBLIC", "").strip().lower() in ("1", "true", "yes"):
        # /metrics without token or network restriction publishes request
        # counters to the internet. Keep the default (loopback/private only
        # or METRICS_TOKEN) unless Prometheus cannot use either.
        logger.warning(
            "MIX_METRICS_PUBLIC is enabled: /metrics answers any client. "
            "Prefer METRICS_TOKEN or a private network in production."
        )
    key = KEYS / "master.key"
    try:
        with key.open("xb") as f:
            os.chmod(key, 0o600)
            f.write(os.urandom(32))
    except FileExistsError:
        pass


def runner_token(kind="execution"):
    path = Path(os.getenv("RUNNER_KEYS", str(KEYS))) / (kind + ".token")
    return path.read_text().strip() if path.exists() else ""
