"""Persist one auditable Auto routing decision per provider request.

The row stores the candidate score breakdown and the selected/runner-up model
ids, never prompt text.  It is the input to the offline replay harness and the
Auto diagnostics panel.  Fresh databases already own the table because 0001
seeds ``Base.metadata``; this migration is deliberately idempotent.
"""

import sqlalchemy as sa
from alembic import op

revision = "0030"
down_revision = "0029"


def upgrade():
    if sa.inspect(op.get_bind()).has_table("auto_decisions"):
        return
    op.create_table(
        "auto_decisions",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("owner_id", sa.String(length=36), nullable=False),
        sa.Column("run_id", sa.String(length=36), sa.ForeignKey("runs.id"), nullable=True),
        sa.Column("data", sa.JSON(), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.text("now()"),
        ),
    )
    op.create_index("auto_decisions_owner_created", "auto_decisions", ["owner_id", "created_at"])
    op.create_index("auto_decisions_run", "auto_decisions", ["run_id"])


def downgrade():
    # Telemetry only, no user content: dropping it is safe.
    op.drop_index("auto_decisions_run", table_name="auto_decisions")
    op.drop_index("auto_decisions_owner_created", table_name="auto_decisions")
    op.drop_table("auto_decisions")
