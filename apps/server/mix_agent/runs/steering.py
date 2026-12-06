"""Mid-run guidance ("steering") queued on a Run.

The Desktop engine keeps a per-Run in-memory steering queue: text typed while
the model is streaming waits until the next turn boundary, where it is folded
into the conversation as a user turn. The web edition stores the same queue on
``run.data`` so it can be listed/edited/removed over REST with the Run's normal
ownership check, and so a restart cannot leave orphaned instructions in memory.

``drive`` calls :func:`take` at each turn boundary; the API routes use the
other helpers. Keeping all queue mutations here avoids divergent seq handling.
"""

MAX_ITEMS = 50


def _items(run) -> list[dict]:
    raw = run.data.get("steering")
    if not isinstance(raw, list):
        return []
    return [item for item in raw if isinstance(item, dict) and isinstance(item.get("seq"), int)]


def list_items(run) -> list[dict]:
    return [{"seq": int(item["seq"]), "content": str(item.get("content") or "")} for item in _items(run)]


def queue(run, content: str) -> int:
    """Append one instruction; returns its sequence number."""
    seq = int(run.data.get("steering_seq", 0)) + 1
    items = [*_items(run), {"seq": seq, "content": content}][-MAX_ITEMS:]
    run.data = {**run.data, "steering": items, "steering_seq": seq}
    return seq


def update(run, seq: int, content: str) -> bool:
    changed = False
    items = []
    for item in _items(run):
        if int(item["seq"]) == seq:
            items.append({"seq": seq, "content": content})
            changed = True
        else:
            items.append(item)
    if changed:
        run.data = {**run.data, "steering": items}
    return changed


def remove(run, seq: int) -> bool:
    items = _items(run)
    remaining = [item for item in items if int(item["seq"]) != seq]
    if len(remaining) == len(items):
        return False
    run.data = {**run.data, "steering": remaining}
    return True


def take(run) -> list[str]:
    """Drain the queue into user-role turns at the next model boundary."""
    items = _items(run)
    if not items:
        return []
    run.data = {**run.data, "steering": []}
    return [text for item in items if (text := str(item.get("content") or "").strip())]
