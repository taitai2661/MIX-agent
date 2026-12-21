"""Public egress helpers shared by the app, the MCP runner and the proxy.

Trust boundary: this module reads exactly one proxy setting, the explicit
``MIX_EGRESS_PROXY``. Generic ``HTTPS_PROXY``/``http_proxy`` variables are
*not* consulted here: a deployment that wants the shared egress proxy must opt
in (the internal-only MCP runner maps its Compose-provided ``HTTPS_PROXY`` into
``MIX_EGRESS_PROXY`` at startup). The proxy container remains the authoritative
policy enforcer. When a local policy file is available the same
``mode``/``allowed_domains`` rules are also checked here (defence in depth, and
it lets app-originated requests honour ``restricted``/``none`` even before they
reach the proxy).

The optional DNS security filter is also read from the egress policy document
(``dns.filter``). It is deliberately separate from the allow-list: the proxy
and the app resolve through the same filtered resolver, while the policy file
remains the single runtime switch the settings API writes.
"""

import asyncio
import ipaddress
import json
import os
import socket
import threading
import time as _time
from pathlib import Path
from urllib.parse import urlsplit

import httpx

# A DNS answer is pinned for a short window; every refresh re-validates *all*
# resolved addresses before any of them may be used. Failures are never cached
# so a transient resolver error cannot keep traffic blocked after it clears.
DNS_CACHE_TTL_SECONDS = float(os.getenv("MIX_DNS_CACHE_TTL", "30"))
_DNS_CACHE: dict[tuple[str, int, str], tuple[float, str]] = {}
_DNS_LOCK = threading.Lock()

# Cloudflare's filtering resolvers are also reachable as DNS-over-HTTPS
# endpoints. DoH avoids leaking plaintext queries and keeps working when a
# deployment blocks outbound UDP/53 but allows HTTPS (the normal case for this
# app). The endpoint names are the canonical identities for 1.1.1.2 and
# 1.1.1.3 respectively.
DNS_FILTER_OFF = "off"
DNS_FILTER_ENDPOINTS = {
    # 1.1.1.2: malware and phishing.
    "cloudflare_malware": "https://security.cloudflare-dns.com/dns-query",
    # 1.1.1.3: malware, phishing and adult content.
    "cloudflare_family": "https://family.cloudflare-dns.com/dns-query",
}
_DOH_TIMEOUT_SECONDS = 5.0
_DNS_CONFIG_CACHE: dict[str, tuple[tuple[int, int, int], str]] = {}
_DNS_CONFIG_LOCK = threading.Lock()

LABEL_CHARS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789-")

# Well-known and local-use NAT64 prefixes embed an IPv4 destination in an IPv6
# address. ``ipaddress.is_global`` reports those as global, but dialing one can
# reach a private IPv4 service on a NAT64-enabled host, so reject the prefixes
# outright instead of trusting the address class.
_BLOCKED_IPV6_NETWORKS = (
    ipaddress.ip_network("64:ff9b::/96"),
    ipaddress.ip_network("64:ff9b:1::/48"),
)


def _is_public_ip(value) -> bool:
    ip = ipaddress.ip_address(value)
    if not ip.is_global:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and any(ip in network for network in _BLOCKED_IPV6_NETWORKS):
        return False
    return True


def validate_domain(value) -> str:
    """Normalise a DNS name for an allow-list, rejecting malformed entries.

    An allow-list names hosts, not IP literals: a numeric entry such as
    ``1.2.3.4`` would silently bypass the proxy's hostname ACL, so it is
    rejected here along with empty labels and labels starting/ending in '-'.
    """
    host = str(value).lower().rstrip(".")
    if not host or len(host) > 253:
        raise ValueError("Invalid allowed domain")
    # Keep the historical requirement that an allow-list entry names a real
    # DNS name, not a bare internal host like `localhost` or `metadata`.
    if "." not in host:
        raise ValueError("Invalid allowed domain")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise ValueError("Invalid allowed domain")
    for label in host.split("."):
        if not 1 <= len(label) <= 63 or label[0] == "-" or label[-1] == "-" or not set(label) <= LABEL_CHARS:
            raise ValueError("Invalid allowed domain")
    return host


def _domain_set(values) -> set[str]:
    return {validate_domain(value) for value in values or []}


def _local_policy():
    """Return ``(mode, domains)`` when a readable local policy exists.

    ``None`` means "no local policy file", which is the normal case for the
    internal-only MCP runner where the (separate) proxy container owns policy.
    A corrupt or unknown-mode file instead fails closed with ``none``.
    """
    path = Path(
        os.getenv(
            "MIX_EGRESS_POLICY_FILE",
            str(Path(os.getenv("MIX_DATA", "/data")) / "egress" / "policy.json"),
        )
    )
    try:
        value = json.loads(path.read_text())
    except FileNotFoundError:
        # No policy file is the normal case for the internal-only MCP runner,
        # where the proxy container owns policy. Absence is not an error.
        return None
    except OSError:
        # The file exists (or its mount does) but cannot be read. The proxy
        # treats this as ``unreadable`` and fails closed; match it so a broken
        # mount cannot silently disable ``mode: none`` / ``restricted``.
        return "none", set()
    except ValueError:
        return "none", set()
    if not isinstance(value, dict) or value.get("unreadable"):
        return "none", set()
    mode = value.get("mode")
    if mode not in ("public_web", "restricted", "none"):
        return "none", set()
    try:
        domains = _domain_set(value.get("allowed_domains", []))
    except ValueError:
        return "none", set()
    return mode, domains


def _enforce_domain_policy(host: str, allowed_domains) -> None:
    """Apply the explicit allow-list and the local global policy, if any."""
    host = host.lower().rstrip(".")
    if allowed_domains and host not in _domain_set(allowed_domains):
        raise ValueError("Domain is not in the allowed list")
    policy = _local_policy()
    if policy is None:
        return
    mode, domains = policy
    if mode == "none":
        raise ValueError("Egress is disabled by policy")
    if mode == "restricted" and host not in domains:
        raise ValueError("Domain is not in the allowed list")


def _egress_proxy_url() -> str:
    """The explicitly configured egress proxy, if any.

    Only ``MIX_EGRESS_PROXY`` is read on purpose; generic proxy environment
    variables must not silently turn app-originated traffic into proxied
    traffic (they may point at a proxy that does not enforce policy).
    """
    return os.getenv("MIX_EGRESS_PROXY", "").strip()


class DNSFilteredError(ValueError):
    """The configured security resolver deliberately blocked ``host``.

    ``host``/``filter`` travel with the exception so the tool runner can tell
    the model exactly why the action failed instead of reporting a generic
    "tool failed" with no actionable detail.
    """

    def __init__(self, host=None, filter_name=None):
        self.host = host
        self.filter = filter_name
        target = f"Domain {host!r}" if host else "The requested domain"
        source = f" ({filter_name})" if filter_name else ""
        super().__init__(f"{target} was blocked by the configured DNS security filter{source}")


def _dns_policy_path() -> Path:
    """Path to the policy document that carries ``dns.filter``.

    The app reads its data volume; the egress proxy points
    ``MIX_DNS_POLICY_FILE`` at the read-only policy mount because it does not
    need (or want) the rest of the app's data directory.
    """
    return Path(
        os.getenv(
            "MIX_DNS_POLICY_FILE",
            str(Path(os.getenv("MIX_DATA", "/data")) / "egress" / "policy.json"),
        )
    )


def dns_filter() -> str:
    """Return the configured DNS filter, defaulting to ``off``.

    The file is read as part of every resolution, but the small parsed result
    is cached against ``(mtime, size, inode)`` so a settings change takes effect
    on the next lookup without restarting the app or the proxy. An unreadable
    file falls back to the system resolver: the egress policy itself already
    fails closed, and breaking DNS entirely would make that failure harder to
    diagnose.
    """
    if _egress_proxy_url():
        # The proxy resolves and pins on its side; doing DoH here would be
        # redundant and can fail in internal-only runners that cannot reach
        # Cloudflare directly.
        return DNS_FILTER_OFF
    path = _dns_policy_path()
    try:
        stat = path.stat()
    except OSError:
        return DNS_FILTER_OFF
    key = str(path)
    fingerprint = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
    with _DNS_CONFIG_LOCK:
        cached = _DNS_CONFIG_CACHE.get(key)
    if cached and cached[0] == fingerprint:
        return cached[1]
    try:
        value = json.loads(path.read_text())
    except (OSError, ValueError):
        return DNS_FILTER_OFF
    dns = value.get("dns") if isinstance(value, dict) else None
    name = dns.get("filter") if isinstance(dns, dict) else DNS_FILTER_OFF
    if name not in DNS_FILTER_ENDPOINTS:
        name = DNS_FILTER_OFF
    with _DNS_CONFIG_LOCK:
        _DNS_CONFIG_CACHE[key] = (fingerprint, name)
    return name


def _doh_answers(payload, qtype: int) -> list[str]:
    """Extract addresses of ``qtype`` from a Cloudflare DoH JSON response.

    Cloudflare signals a filtered domain with ``0.0.0.0`` (or ``::``) rather
    than NXDOMAIN, so an unspecified address is rejected before it can reach
    the SSRF gate and is reported as a policy block instead of a generic DNS
    failure.
    """
    if not isinstance(payload, dict) or payload.get("Status") not in (0, 3):
        raise ValueError("DNS resolver returned an invalid response")
    comments = payload.get("Comment")
    if isinstance(comments, list) and any(
        isinstance(comment, str) and ("EDE(16)" in comment or "EDE(17)" in comment) for comment in comments
    ):
        raise DNSFilteredError()
    answers = payload.get("Answer")
    if not isinstance(answers, list):
        return []
    resolved = []
    for answer in answers:
        if not isinstance(answer, dict) or answer.get("type") != qtype:
            continue
        data = answer.get("data")
        if not isinstance(data, str):
            continue
        try:
            address = ipaddress.ip_address(data.strip())
        except ValueError:
            continue
        if address.is_unspecified:
            raise DNSFilteredError()
        resolved.append(str(address))
    return list(dict.fromkeys(resolved))


def _merge_doh_results(results) -> list[str]:
    """Combine A/AAAA results, preferring a deliberate policy block."""
    resolved = []
    errors = []
    for result in results:
        if isinstance(result, BaseException):
            errors.append(result)
        else:
            resolved.extend(result)
    for error in errors:
        if isinstance(error, DNSFilteredError):
            raise error
    if resolved:
        return list(dict.fromkeys(resolved))
    raise ValueError("DNS resolution failed") from (errors[0] if errors else None)


async def _doh_query_async(client, endpoint: str, host: str, qtype: int) -> list[str]:
    response = await client.get(
        endpoint,
        params={"name": host, "type": str(qtype)},
        headers={"accept": "application/dns-json"},
    )
    response.raise_for_status()
    try:
        payload = response.json()
    except ValueError as exc:
        raise ValueError("DNS resolver returned an invalid response") from exc
    return _doh_answers(payload, qtype)


def _doh_query_sync(client, endpoint: str, host: str, qtype: int) -> list[str]:
    response = client.get(
        endpoint,
        params={"name": host, "type": str(qtype)},
        headers={"accept": "application/dns-json"},
    )
    response.raise_for_status()
    try:
        payload = response.json()
    except ValueError as exc:
        raise ValueError("DNS resolver returned an invalid response") from exc
    return _doh_answers(payload, qtype)


async def _doh_ips_async(host: str, filter_name: str) -> list[str]:
    endpoint = DNS_FILTER_ENDPOINTS[filter_name]
    async with httpx.AsyncClient(
        timeout=_DOH_TIMEOUT_SECONDS,
        trust_env=False,
        follow_redirects=False,
    ) as client:
        results = await asyncio.gather(
            *(_doh_query_async(client, endpoint, host, qtype) for qtype in (1, 28)),
            return_exceptions=True,
        )
    try:
        return _merge_doh_results(results)
    except DNSFilteredError as exc:
        raise DNSFilteredError(host, filter_name) from exc


def _doh_ips_sync(host: str, filter_name: str) -> list[str]:
    endpoint = DNS_FILTER_ENDPOINTS[filter_name]
    results = []
    with httpx.Client(
        timeout=_DOH_TIMEOUT_SECONDS,
        trust_env=False,
        follow_redirects=False,
    ) as client:
        for qtype in (1, 28):
            try:
                results.append(_doh_query_sync(client, endpoint, host, qtype))
            except (httpx.HTTPError, ValueError, OSError) as exc:
                results.append(exc)
    try:
        return _merge_doh_results(results)
    except DNSFilteredError as exc:
        raise DNSFilteredError(host, filter_name) from exc


def _sockaddrs(ips, port) -> list[tuple]:
    """Build getaddrinfo-shaped records so the SSRF checks stay unchanged."""
    addresses = []
    for value in ips:
        address = ipaddress.ip_address(value)
        if isinstance(address, ipaddress.IPv6Address):
            sockaddr = (str(address), int(port), 0, 0)
            addresses.append((socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", sockaddr))
        else:
            sockaddr = (str(address), int(port))
            addresses.append((socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", sockaddr))
    return addresses


def _idna(host: str) -> str:
    """Encode a Unicode host for the DNS wire/JSON API, keeping ASCII as-is."""
    try:
        return host.encode("idna").decode("ascii")
    except UnicodeError:
        return host


def _global_ips(addresses) -> str:
    ips = list(dict.fromkeys(address[4][0] for address in addresses))
    if not ips or any(not _is_public_ip(ip) for ip in ips):
        raise ValueError("Private, loopback and metadata addresses are blocked")
    return ips[0]


def _cached_address(key: tuple[str, int, str]) -> str | None:
    with _DNS_LOCK:
        entry = _DNS_CACHE.get(key)
    if not entry:
        return None
    stamped, ip = entry
    if _time.monotonic() - stamped >= DNS_CACHE_TTL_SECONDS:
        with _DNS_LOCK:
            _DNS_CACHE.pop(key, None)
        return None
    # A cached answer is re-checked too: cheap, and it keeps fail-closed
    # behaviour even if an entry was populated by an older code path.
    if not _is_public_ip(ip):
        raise ValueError("Private, loopback and metadata addresses are blocked")
    return ip


def _remember_address(key: tuple[str, int, str], addresses) -> str:
    ip = _global_ips(addresses)
    with _DNS_LOCK:
        # Bounded cache: drop fully expired entries before adding a new one.
        now = _time.monotonic()
        for old_key, (stamped, _) in list(_DNS_CACHE.items()):
            if now - stamped >= DNS_CACHE_TTL_SECONDS:
                _DNS_CACHE.pop(old_key, None)
        _DNS_CACHE[key] = (now, ip)
    return ip


async def public_address(host, port):
    """Resolve once per TTL, validating every address on each refresh."""
    normalized = str(host).lower().rstrip(".")
    query_host = _idna(normalized)
    filter_name = dns_filter()
    key = (query_host, int(port), filter_name)
    cached = _cached_address(key)
    if cached:
        return cached
    try:
        ipaddress.ip_address(normalized)
    except ValueError:
        is_literal = False
    else:
        # An IP literal needs no resolver; filtering it through DoH would turn
        # a valid public address into NXDOMAIN. The SSRF gate still runs below.
        is_literal = True
    if is_literal:
        addresses = _sockaddrs([normalized], port)
    elif filter_name == DNS_FILTER_OFF:
        addresses = await asyncio.get_running_loop().getaddrinfo(query_host, port, type=socket.SOCK_STREAM)
    else:
        ips = await _doh_ips_async(query_host, filter_name)
        addresses = _sockaddrs(ips, port)
    return _remember_address(key, addresses)


def public_address_sync(host, port):
    """Synchronous variant for sync FastAPI routes (run in a threadpool)."""
    normalized = str(host).lower().rstrip(".")
    query_host = _idna(normalized)
    filter_name = dns_filter()
    key = (query_host, int(port), filter_name)
    cached = _cached_address(key)
    if cached:
        return cached
    try:
        ipaddress.ip_address(normalized)
    except ValueError:
        is_literal = False
    else:
        is_literal = True
    if is_literal:
        addresses = _sockaddrs([normalized], port)
    elif filter_name == DNS_FILTER_OFF:
        addresses = socket.getaddrinfo(query_host, port, type=socket.SOCK_STREAM)
    else:
        ips = _doh_ips_sync(query_host, filter_name)
        addresses = _sockaddrs(ips, port)
    return _remember_address(key, addresses)


async def fetch_public_bytes(url, max_bytes=2_000_000, *, allowed_domains=None):
    """Fetch raw bytes from a public HTTP(S) URL with SSRF protections.

    Like ``request_public``, an explicitly configured egress proxy keeps the
    real hostname in the URL (the proxy pins DNS); without one the legacy
    IP-pinned path with an explicit SNI hostname is used.
    """
    proxy = _egress_proxy_url()
    for _ in range(5):
        parsed = urlsplit(url)
        if (
            parsed.scheme not in ("http", "https")
            or not parsed.hostname
            or parsed.username
            or parsed.password
        ):
            raise ValueError("Only public HTTP(S) URLs are allowed")
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if port not in (80, 443):
            raise ValueError("Only ports 80 and 443 are allowed")
        _enforce_domain_policy(parsed.hostname, allowed_domains)
        ip = await public_address(parsed.hostname, port)
        request_headers = {}
        extensions = {}
        if proxy:
            target = url
        else:
            target = httpx.URL(url).copy_with(host=ip)
            request_headers["Host"] = parsed.netloc
            # httpcore passes this value through to the TLS backend, which
            # expects a hostname string. Bytes fail there with an
            # AttributeError before the page can be opened.
            extensions = {"sni_hostname": parsed.hostname}
        async with (
            httpx.AsyncClient(timeout=20, trust_env=False, proxy=proxy or None) as client,
            client.stream(
                "GET",
                target,
                headers=request_headers,
                extensions=extensions,
            ) as response,
        ):
            if response.is_redirect:
                from urllib.parse import urljoin

                url = urljoin(url, response.headers["location"])
                continue
            response.raise_for_status()
            content = bytearray()
            async for block in response.aiter_bytes():
                content.extend(block)
                if len(content) > max_bytes:
                    raise ValueError("Page exceeds size limit")
            return bytes(content), _content_type(response)
    raise ValueError("Too many redirects")


def _content_type(response):
    headers = getattr(response, "headers", None)
    get = getattr(headers, "get", None)
    return str(get("content-type", "") if callable(get) else "")


async def fetch_public(url, max_bytes=2_000_000, *, allowed_domains=None):
    content, _ = await fetch_public_bytes(url, max_bytes, allowed_domains=allowed_domains)
    return content.decode("utf-8", errors="replace")


async def request_public(
    method,
    url,
    *,
    headers=None,
    data=None,
    json=None,
    max_bytes=2_000_000,
    timeout=20,
    allowed_domains=None,
):
    """Issue one pinned public HTTP(S) request without following redirects.

    With an egress proxy configured the URL keeps its hostname (the proxy does
    the DNS pinning); otherwise the legacy IP-pinned path with an explicit SNI
    hostname is used. Both paths enforce the same allow-list/policy first.
    """
    parsed = urlsplit(url)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.port not in (None, 443)
    ):
        raise ValueError("Only public HTTPS endpoints are allowed")
    host = parsed.hostname.lower().rstrip(".")
    _enforce_domain_policy(host, allowed_domains)
    ip = await public_address(host, 443)
    proxy = _egress_proxy_url()
    request_headers = {key: value for key, value in (headers or {}).items() if key.lower() != "host"}
    extensions = {}
    if proxy:
        target = url
    else:
        request_headers["Host"] = parsed.netloc
        target = httpx.URL(url).copy_with(host=ip)
        extensions = {"sni_hostname": host}
    async with (
        httpx.AsyncClient(
            timeout=timeout, trust_env=False, follow_redirects=False, proxy=proxy or None
        ) as client,
        client.stream(
            method,
            target,
            headers=request_headers,
            data=data,
            json=json,
            extensions=extensions,
        ) as response,
    ):
        content = bytearray()
        async for block in response.aiter_bytes():
            content.extend(block)
            if len(content) > max_bytes:
                raise ValueError("Response exceeds size limit")
        return response.status_code, dict(response.headers), bytes(content)
