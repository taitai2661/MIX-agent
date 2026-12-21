"""DNS answers are pinned briefly and re-validated on every refresh."""

import socket

import pytest
from mix_agent.tools import network


def _addresses(*ips):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]


@pytest.fixture(autouse=True)
def clean_cache(monkeypatch, tmp_path):
    # Keep these unit tests on the system resolver regardless of any policy
    # file left by an integration test in the shared MIX_DATA root.
    monkeypatch.setenv("MIX_DNS_POLICY_FILE", str(tmp_path / "absent-policy.json"))
    with network._DNS_LOCK:
        network._DNS_CACHE.clear()
    with network._DNS_CONFIG_LOCK:
        network._DNS_CONFIG_CACHE.clear()
    clock = {"now": 1000.0}
    monkeypatch.setattr(network._time, "monotonic", lambda: clock["now"])
    yield clock
    with network._DNS_LOCK:
        network._DNS_CACHE.clear()
    with network._DNS_CONFIG_LOCK:
        network._DNS_CONFIG_CACHE.clear()


def test_resolution_is_cached_within_ttl(clean_cache, monkeypatch):
    calls = []

    def resolve(host, port, **_kwargs):
        calls.append((host, port))
        return _addresses("93.184.216.34")

    monkeypatch.setattr(network.socket, "getaddrinfo", resolve)
    assert network.public_address_sync("cache-hit.example", 443) == "93.184.216.34"
    assert network.public_address_sync("cache-hit.example", 443) == "93.184.216.34"
    assert calls == [("cache-hit.example", 443)]


def test_nat64_embedded_private_addresses_are_blocked():
    """`is_global` says a NAT64-mapped private IPv4 is global; we must not."""
    for ip in ["64:ff9b::127.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::a00:1"]:
        with pytest.raises(ValueError, match="Private"):
            network._global_ips([(socket.AF_INET6, socket.SOCK_STREAM, 6, "", (ip, 443, 0, 0))])
    # A genuinely public IPv6 address still passes.
    assert (
        network._global_ips(
            [
                (
                    socket.AF_INET6,
                    socket.SOCK_STREAM,
                    6,
                    "",
                    ("2606:4700:4700::1111", 443, 0, 0),
                )
            ]
        )
        == "2606:4700:4700::1111"
    )


def test_missing_policy_file_is_not_a_policy(tmp_path, monkeypatch):
    monkeypatch.setenv("MIX_EGRESS_POLICY_FILE", str(tmp_path / "absent.json"))
    assert network._local_policy() is None


def test_unreadable_or_corrupt_policy_fails_closed(tmp_path, monkeypatch):
    path = tmp_path / "policy.json"
    monkeypatch.setenv("MIX_EGRESS_POLICY_FILE", str(path))

    path.write_text("{not json", encoding="utf-8")
    assert network._local_policy() == ("none", set())

    path.write_text('{"mode": "public_web"}', encoding="utf-8")

    def denied(_self):
        raise PermissionError("denied")

    monkeypatch.setattr(network.Path, "read_text", denied)
    assert network._local_policy() == ("none", set())


def test_refresh_validates_every_address_and_fails_closed(clean_cache, monkeypatch):
    answers = [
        _addresses("93.184.216.34"),
        _addresses("93.184.216.34", "10.0.0.5"),
    ]

    def resolve(*_args, **_kwargs):
        return answers.pop(0)

    monkeypatch.setattr(network.socket, "getaddrinfo", resolve)
    assert network.public_address_sync("refresh.example", 443) == "93.184.216.34"
    clean_cache["now"] += network.DNS_CACHE_TTL_SECONDS + 1
    with pytest.raises(ValueError, match="Private"):
        network.public_address_sync("refresh.example", 443)
    # A failed refresh is not cached: the next one can succeed again.
    answers.append(_addresses("93.184.216.35"))
    assert network.public_address_sync("refresh.example", 443) == "93.184.216.35"
