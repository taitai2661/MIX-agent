#!/usr/bin/env python3
"""Fail when a production compose service weakens its security posture.

Guards the residual risks documented in compose.yaml:

* ``trust`` Postgres auth must only appear in throwaway ``test``/``preview``
  profile services *and* keep its data on tmpfs behind the internal-only
  ``database`` network. A ``trust`` entry in a default (non-profile) service,
  or one backed by persistent/routable storage, would expose the database.
* ``docker-socket-proxy`` must stay isolated on the ``docker-proxy`` network
  with EXEC/BUILD/SYSTEM/SWARM/SECRETS/CONFIGS denied and ALL caps dropped.
  POST is intentionally broad (create-only cannot be scoped), so any drift
  here re-opens the Docker API to more peers.
* ``MIX_METRICS_PUBLIC=1`` must never be the committed default; metrics stay
  loopback/private-only unless the operator opts in.

Usage:
    python3 scripts/check-compose-prod.py

Exit code 1 lists every violation.
"""

from __future__ import annotations

import sys

from _contract import ROOT

COMPOSE = ROOT / "compose.yaml"


def load_compose() -> dict:
    try:
        import yaml  # type: ignore
    except ImportError:
        print("PyYAML is required: python -m pip install PyYAML==6.0.2", file=sys.stderr)
        return {}
    return yaml.safe_load(COMPOSE.read_text())


def main() -> int:
    violations: list[str] = []
    try:
        doc = load_compose()
    except Exception as exc:  # noqa: BLE001 - gate reports the parse failure
        print(f"compose.yaml is unreadable: {exc}")
        return 1
    if not doc:
        print("compose.yaml could not be parsed (missing PyYAML?)")
        return 1
    services = doc.get("services", {})

    for name, svc in services.items():
        profiles = svc.get("profiles", [])
        env = svc.get("environment", {})
        if isinstance(env, list):
            env = dict(item.split("=", 1) for item in env if "=" in item)
        # 1. trust auth only in throwaway profiles, with disposable storage
        #    and no route from the host or the internet.
        if env.get("POSTGRES_HOST_AUTH_METHOD") == "trust":
            if not profiles or not set(profiles) <= {"test", "preview"}:
                violations.append(
                    f"{name}: POSTGRES_HOST_AUTH_METHOD=trust must be limited "
                    f"to profiles [test]/[preview] (got {profiles!r})"
                )
            tmpfs = svc.get("tmpfs") or []
            if isinstance(tmpfs, str):
                tmpfs = [tmpfs]
            if "/var/lib/postgresql/data" not in tmpfs:
                violations.append(
                    f"{name}: trust auth requires tmpfs on /var/lib/postgresql/data (got {tmpfs!r})"
                )
            if svc.get("networks") != ["database"]:
                violations.append(
                    f"{name}: trust auth requires internal-only networks [database] "
                    f"(got {svc.get('networks')!r})"
                )
        # 2. Metrics must not be public by default.
        if str(env.get("MIX_METRICS_PUBLIC", "")).strip().lower() in ("1", "true", "yes"):
            violations.append(f"{name}: MIX_METRICS_PUBLIC must not be enabled by default")

    # The database network must stay internal: a trust-auth service on a
    # routable network would be reachable from the host or the internet.
    database_network = (doc.get("networks") or {}).get("database")
    if not isinstance(database_network, dict) or database_network.get("internal") is not True:
        violations.append("networks.database must be internal for the trust-auth test/preview DBs")

    proxy = services.get("docker-socket-proxy", {})
    if proxy:
        penv = proxy.get("environment", {})
        for key in ("EXEC", "BUILD", "SYSTEM", "SWARM", "SECRETS", "CONFIGS"):
            if str(penv.get(key, "0")).strip() != "0":
                violations.append(f"docker-socket-proxy: {key} must stay 0")
        if proxy.get("networks") != ["docker-proxy"]:
            violations.append(
                f"docker-socket-proxy: networks must stay [docker-proxy] (got {proxy.get('networks')!r})"
            )
        if "ALL" not in (proxy.get("cap_drop") or []):
            violations.append("docker-socket-proxy: cap_drop must include ALL")
        if "no-new-privileges:true" not in (proxy.get("security_opt") or []):
            violations.append("docker-socket-proxy: security_opt must include no-new-privileges")

    # 3. Production DB must use password-file auth, not trust.
    db = services.get("db", {})
    db_env = db.get("environment", {})
    if "POSTGRES_HOST_AUTH_METHOD" in db_env:
        violations.append("db: production database must not set POSTGRES_HOST_AUTH_METHOD")
    if db_env.get("POSTGRES_PASSWORD_FILE") != "/db-secret/password":
        violations.append("db: production database must use POSTGRES_PASSWORD_FILE")

    for v in violations:
        print(v)
    if violations:
        print(f"\n{len(violations)} compose production-guard violation(s).", file=sys.stderr)
        return 1
    print("Compose production guards passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
