"""Stream fragments are batched without reordering the durable event trail."""

from mix_agent.runs.engine_support import buffer_stream_fragment, flush_stream_events


class FakeDB:
    def __init__(self):
        self.info = {}
        self.events = []
        self.commits = 0

    def execute(self, *_args, **_kwargs):
        return None

    def scalar(self, *_args, **_kwargs):
        return len(self.events)

    def add(self, event):
        self.events.append(event)

    def flush(self):
        return None

    def commit(self):
        self.commits += 1


def test_buffer_groups_consecutive_fragments_of_the_same_kind():
    pending = []
    buffer_stream_fragment(pending, "text", "a")
    buffer_stream_fragment(pending, "text", "b")
    buffer_stream_fragment(pending, "reasoning", "r1")
    buffer_stream_fragment(pending, "reasoning", "r2")
    buffer_stream_fragment(pending, "text", "c")
    buffer_stream_fragment(pending, "reasoning", "")

    assert pending == [("text", ["a", "b"]), ("reasoning", ["r1", "r2"]), ("text", ["c"])]


def test_flush_emits_groups_in_order_with_one_commit():
    db = FakeDB()
    pending = [("text", ["a", "b"]), ("reasoning", ["r1", "r2"]), ("text", ["c"])]

    assert flush_stream_events(db, "run-1", pending) is True

    assert [(event.kind, event.data["text"]) for event in db.events] == [
        ("text", "ab"),
        ("reasoning", "r1r2"),
        ("text", "c"),
    ]
    assert [event.sequence for event in db.events] == [1, 2, 3]
    assert db.commits == 1
    assert pending == []


def test_flush_with_nothing_buffered_does_not_commit():
    db = FakeDB()
    assert flush_stream_events(db, "run-1", []) is False
    assert db.events == []
    assert db.commits == 0
