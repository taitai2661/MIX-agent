"""Helpers for the run-event SSE stream.

Split out of ``routes_runs.py`` to keep the router within its architecture
budget; these functions are only used by ``GET /runs/{key}/events``.
"""

from fastapi import HTTPException
from mix_agent.auth.security import authenticate
from mix_agent.db.models import Event, Run
from mix_agent.db.session import SessionLocal
from sqlalchemy import select


def poll_run_events(run_id: str, cursor: int):
    """Read one SSE page off the event loop.

    The stream polls while a run is live; a synchronous SQLAlchemy session in
    an ``async def`` generator would block every other request on the single
    uvicorn worker for the duration of the query.
    """
    with SessionLocal() as session:
        rows = session.execute(
            select(Event.sequence, Event.kind, Event.data)
            .where(Event.run_id == run_id, Event.sequence > cursor)
            .order_by(Event.sequence)
            .limit(200)
        ).all()
        run = session.get(Run, run_id)
        status = run.status if run else None
    return [(sequence, kind, data) for sequence, kind, data in rows], status


def session_still_valid(request) -> bool:
    """Re-check an already-authenticated session for a long-lived stream.

    Logout, "revoke all sessions", password change, and expiry delete or age
    out the ``Session`` row; an open SSE connection must observe that instead
    of streaming the rest of the run.
    """
    try:
        with SessionLocal() as auth_db:
            authenticate(request, auth_db)
    except HTTPException:
        return False
    return True
