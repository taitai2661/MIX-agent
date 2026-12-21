"""DNS security filtering is opt-in and shared through the policy document."""

import json

import pytest
from mix_agent.tools import network


@pytest.fixture(autouse=True)
def isolated_policy(tmp_path, monkeypatch):
    path = tmp_path / "policy.json"
    monkeypatch.setenv("MIX_DNS_POLICY_FILE", str(path))
    monkeypatch.delenv("MIX_EGRESS_PROXY", raising=False)
    with network._DNS_LOCK:
        network._DNS_CACHE.clear()
    with network._DNS_CONFIG_LOCK:
        network._DNS_CONFIG_CACHE.clear()
    yield path
    with network._DNS_LOCK:
        network._DNS_CACHE.clear()
    with network._DNS_CONFIG_LOCK:
        network._DNS_CONFIG_CACHE.clear()


def enable(path, name):
    path.write_text(json.dumps({"dns": {"filter": name}}), encoding="utf-8")
    with network._DNS_CONFIG_LOCK:
        network._DNS_CONFIG_CACHE.clear()


def test_absent_policy_keeps_the_system_resolver(isolated_policy):
    assert network.dns_filter() == network.DNS_FILTER_OFF


def test_proxied_resolution_delegates_the_filter_to_the_proxy(isolated_policy, monkeypatch):
    enable(isolated_policy, "cloudflare_malware")
    monkeypatch.setenv("MIX_EGRESS_PROXY", "http://egress-proxy:3128")
    assert network.dns_filter() == network.DNS_FILTER_OFF


def test_filter_is_read_from_the_policy(isolated_policy):
    enable(isolated_policy, "cloudflare_malware")
    assert network.dns_filter() == "cloudflare_malware"
    enable(isolated_policy, "cloudflare_family")
    assert network.dns_filter() == "cloudflare_family"


def test_corrupt_or_unknown_policy_falls_back_to_system(isolated_policy):
    isolated_policy.write_text("{not json", encoding="utf-8")
    assert network.dns_filter() == network.DNS_FILTER_OFF
    enable(isolated_policy, "cloudflare_unknown")
    assert network.dns_filter() == network.DNS_FILTER_OFF


def test_doh_parser_keeps_only_the_requested_address_family():
    payload = {
        "Status": 0,
        "Answer": [
            {"type": 5, "data": "edge.example."},
            {"type": 1, "data": "93.184.216.34"},
            {"type": 1, "data": "93.184.216.34"},
        ],
    }
    assert network._doh_answers(payload, 1) == ["93.184.216.34"]


def test_filtered_answer_is_reported_as_a_policy_block():
    for value in ("0.0.0.0", "::"):  # noqa: S104 - DNS answer, not a bind address
        with pytest.raises(network.DNSFilteredError):
            network._doh_answers({"Status": 0, "Answer": [{"type": 1, "data": value}]}, 1)
    # Some filtered responses only carry the extended DNS error, with no answer.
    with pytest.raises(network.DNSFilteredError):
        network._doh_answers({"Status": 0, "Comment": ["EDE(17): Filtered"]}, 1)


def test_non_success_status_is_not_treated_as_an_empty_answer():
    with pytest.raises(ValueError):
        network._doh_answers({"Status": 2}, 1)


async def test_configured_filter_is_used_by_public_address(isolated_policy, monkeypatch):
    enable(isolated_policy, "cloudflare_malware")
    calls = []

    async def resolve(host, endpoint):
        calls.append((host, endpoint))
        return ["93.184.216.34"]

    monkeypatch.setattr(network, "_doh_ips_async", resolve)
    assert await network.public_address("Example.COM.", 443) == "93.184.216.34"
    assert calls == [("example.com", "cloudflare_malware")]


def test_configured_filter_is_used_by_public_address_sync(isolated_policy, monkeypatch):
    enable(isolated_policy, "cloudflare_family")
    calls = []

    def resolve(host, endpoint):
        calls.append((host, endpoint))
        return ["93.184.216.34"]

    monkeypatch.setattr(network, "_doh_ips_sync", resolve)
    assert network.public_address_sync("example.com", 443) == "93.184.216.34"
    assert calls == [("example.com", "cloudflare_family")]


async def test_public_ip_literals_bypass_the_filter(isolated_policy, monkeypatch):
    enable(isolated_policy, "cloudflare_malware")

    async def should_not_run(*_args):
        raise AssertionError("IP literals must not be sent to the DoH resolver")

    monkeypatch.setattr(network, "_doh_ips_async", should_not_run)
    assert await network.public_address("93.184.216.34", 443) == "93.184.216.34"
    assert await network.public_address("2606:4700:4700::1111", 443) == "2606:4700:4700::1111"


def test_unicode_hosts_are_queried_as_punycode():
    assert network._idna("例え.テスト") == "xn--r8jz45g.xn--zckzah"


def test_block_exception_carries_the_domain_and_filter():
    error = network.DNSFilteredError("phishing.example", "cloudflare_malware")
    assert error.host == "phishing.example"
    assert error.filter == "cloudflare_malware"
    assert "phishing.example" in str(error)
    assert "cloudflare_malware" in str(error)


async def test_doh_resolution_attaches_block_context(monkeypatch):
    async def blocked(_client, _endpoint, _host, _qtype):
        raise network.DNSFilteredError()

    monkeypatch.setattr(network, "_doh_query_async", blocked)
    with pytest.raises(network.DNSFilteredError) as excinfo:
        await network._doh_ips_async("phishing.example", "cloudflare_family")
    assert excinfo.value.host == "phishing.example"
    assert excinfo.value.filter == "cloudflare_family"


def test_model_tool_result_explains_the_dns_block():
    from mix_agent.runs.engine_support import model_tool_result

    envelope = model_tool_result(
        {
            "error": "Domain 'phishing.example' was blocked by the configured DNS security filter",
            "code": "dns_blocked",
            "type": "dns_blocked",
            "domain": "phishing.example",
            "filter": "cloudflare_malware",
        }
    )
    assert envelope["status"] == "failed"
    assert envelope["error"]["code"] == "dns_blocked"
    assert "phishing.example" in envelope["error"]["message"]
    assert "cloudflare_malware" in envelope["error"]["message"]
    assert "Do not retry" in envelope["error"]["message"]
