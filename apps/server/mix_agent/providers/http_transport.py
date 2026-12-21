"""Pinned HTTP transport for provider traffic.

A provider base URL is checked when it is saved, but DNS is not stable: a
hostname that answered with a public address can later answer with loopback,
link-local, or a Docker-internal address. This transport resolves through
``public_address`` (which validates *every* answer and pins one public IP) and
dials that IP while keeping the original host for ``Host`` and TLS SNI, closing
the rebinding window instead of letting the SDK re-resolve the name.
"""

from urllib.parse import urlsplit

import httpx
from mix_agent.tools.network import public_address


class PinnedPublicTransport(httpx.AsyncHTTPTransport):
    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        parsed = urlsplit(str(request.url))
        host = parsed.hostname
        if not host:
            raise httpx.UnsupportedProtocol(str(request.url))
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        ip = await public_address(host, port)
        if ip != host:
            # `Host` was already set from the original URL by httpx, so only
            # the dial target and TLS SNI need to change.
            request.url = request.url.copy_with(host=ip)
            request.extensions["sni_hostname"] = host
        return await super().handle_async_request(request)


def provider_http_client(allow_private: bool, **kwargs) -> httpx.AsyncClient:
    """An httpx client that pins provider traffic to a validated public IP.

    ``allow_private`` is the explicit owner opt-in for LAN-only providers
    (Ollama, LM Studio, a custom endpoint); those bypass the pin because the
    point is to reach a private address.
    """
    if allow_private:
        return httpx.AsyncClient(**kwargs)
    return httpx.AsyncClient(transport=PinnedPublicTransport(), **kwargs)
