"""ChatGPT-style public view: id / content / timestamps + spec §1 taxonomy."""

from __future__ import annotations

from typing import Any

from mix_agent.db.models import Memory
from mix_agent.memory.service import lifecycle_value, role_value, scope_value, source_kind_value


def _content(row: Memory) -> str:
    if getattr(row, "content", None):
        return row.content
    data = row.data or {}
    return data.get("content") or data.get("gist", "")


def render(
    row: Memory, evidence_rows=None, *, trace=None, score=None, selection_reason=None, link_count=None
) -> dict:
    data = dict(row.data or {})
    view: dict[str, Any] = {
        "id": row.id,
        "content": _content(row),
        "gist": _content(row)[:300],
        "pinned": bool(data.get("pinned", False)),
        "source": data.get("source", "user"),
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat()
        if getattr(row, "updated_at", None) and row.updated_at
        else None,
    }
    if score is not None:
        view["relevance"] = round(float(score), 4)
    if selection_reason:
        view["selection_reason"] = selection_reason
    if link_count is not None:
        # Spec §4: how many edges touch this row, counted by the caller in one
        # batched query. Present only when asked for, so a direct render()
        # keeps producing exactly the shape it did before links existed.
        view["link_count"] = int(link_count)
    # Spec §1 / §7.2 MemoryHit: real values read off the row's columns (0024),
    # falling back to §1's own defaults for a row written before them. `role`
    # also keeps the `data.role` mirror, which §6's extractor wrote first.
    lifecycle = lifecycle_value(getattr(row, "lifecycle_state", None)) or "established"
    view.update(
        {
            "role": role_value(getattr(row, "role", None)) or role_value(data.get("role")) or "fact",
            "scope": scope_value(getattr(row, "scope", None)) or "user",
            # legacy key + the §7.2 name: same value, no more `lifecycle: "active"`
            # constants (that was a lie for anything the transition graph retired).
            "lifecycle": lifecycle,
            "lifecycle_state": lifecycle,
            "source_kind": source_kind_value(getattr(row, "source_kind", None)) or "agent",
        }
    )
    return view


def render_compact(row: Memory | dict[str, object]) -> dict[str, object]:
    # Accepts either a Memory row or an already-rendered dict.
    if isinstance(row, dict):
        content_obj = row.get("content", "") or row.get("gist", "")
        content = content_obj if isinstance(content_obj, str) else str(content_obj)
        id_value = row.get("id")
        return {"id": id_value, "content": content, "gist": content[:300]}
    return {"id": row.id, "content": _content(row), "gist": _content(row)[:300]}


# Deprecated taxonomy label helpers kept so old imports don't crash.
def role_label(role=None) -> str:
    return "記憶"


def scope_label(scope=None) -> str:
    return "User"


def lifecycle_label(state=None) -> str:
    return "Active"


def role_group_key(role=None) -> str:
    return "all"
