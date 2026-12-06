from typing import Any, cast

from fastapi import APIRouter, Depends, HTTPException
from mix_agent import pricing
from mix_agent.api.common import (
    audit,
    context,
    own,
    public,
    set_title_placeholder,
)
from mix_agent.api.schemas import (
    AgentInput,
    ConversationInput,
    Input,
    ModelInput,
    PermissionRuleView,
    ProjectInput,
    RecordView,
)
from mix_agent.db.models import (
    Agent,
    Conversation,
    Memory,
    Model,
    Permission,
    Project,
    Provider,
    Run,
    Secret,
    Skill,
    now,
)
from mix_agent.memory import service as memory
from mix_agent.providers.reasoning import reasoning_control
from mix_agent.runs.state import NON_TERMINAL_STATES
from mix_agent.skills import service as skills
from mix_agent.tools.registry import registry
from pydantic import BaseModel, ValidationError
from sqlalchemy import select

router = APIRouter(prefix="/api/v1")


COLLECTIONS = {
    "models": (Model, ModelInput),
    "agents": (Agent, AgentInput),
    "conversations": (Conversation, ConversationInput),
    "projects": (Project, ProjectInput),
    "permission-rules": (Permission, None),
}


def list_collection(collection: str, ctx=Depends(context)):
    db, s = ctx
    if collection not in COLLECTIONS:
        raise HTTPException(404)
    cls, _ = COLLECTIONS[collection]
    rows = [
        public(r)
        for r in db.scalars(select(cls).where(cls.owner_id == s.owner_id).order_by(cls.created_at.desc()))
    ]
    if collection == "models":
        providers = {
            p.id: p.data for p in db.scalars(select(Provider).where(Provider.owner_id == s.owner_id))
        }
        for row in rows:
            data = row["data"]
            provider = providers.get(data["provider_id"], {})
            data["reasoning_control"] = reasoning_control(provider.get("kind", ""), data["model_id"])
            data["pricing"], data["pricing_source"] = pricing.resolve(data)
    return rows


def validate_entity(collection, value, db, owner):
    if collection == "models":
        own(db, Provider, value["provider_id"], owner)
    elif collection == "agents":
        if value["model_id"] and value["model_id"] != "auto":
            own(db, Model, value["model_id"], owner)
        # `registry()` runs a SELECT, so it has to be resolved once. Writing it
        # inside the generator expression re-queried the whole tool table for
        # every id in `tool_ids`.
        available = registry(db, owner)
        if any(t not in available for t in value["tool_ids"]):
            raise HTTPException(422, "未登録Toolがあります")
        if any(
            not db.get(Skill, skill_id) or db.get(Skill, skill_id).owner_id != owner
            for skill_id in value["skill_ids"]
        ):
            raise HTTPException(422, "未登録Skillがあります")
        effort = (value.get("model_settings") or {}).get("reasoning_effort")
        if effort is not None and effort not in ("low", "medium", "high", "xhigh", "max"):
            raise HTTPException(422, "Thinkingの推論の深さはlow/medium/high/xhigh/maxから選択してください")
    elif collection == "conversations" and value.get("project_id"):
        own(db, Project, value["project_id"], owner)
    elif collection == "projects" and (
        any(len(source) > 20000 for source in value["sources"]) or sum(map(len, value["sources"])) > 50000
    ):
        raise HTTPException(422, "資料テキストは合計5万文字以内にしてください")


def apply_context_override(value, previous=None):
    """Set the effective context limit while retaining provider metadata."""
    if value.get("context_window_override") is not None:
        value["context_window"] = value["context_window_override"]
        value["context_source"] = "manual"
        value["context_confidence"] = "runtime"
        value["metadata"] = {
            **(previous or {}).get("metadata", {}),
            "context_window": {
                "value": value["context_window_override"],
                "source": "manual",
                "confidence": "runtime",
                "resolved_at": now().isoformat(),
            },
        }
        return value
    if previous and previous.get("provider_context_window"):
        value["context_window"] = previous["provider_context_window"]
        value["context_source"] = previous.get("provider_context_source") or "provider_api"
        evidence = previous.get("metadata", {}).get("context_window")
        if evidence:
            value["context_confidence"] = evidence.get("confidence")
    return value


def create_entity(collection: str, payload: dict, explicit: set[str], ctx=Depends(context)):
    db, s = ctx
    if collection not in COLLECTIONS or COLLECTIONS[collection][1] is None:
        raise HTTPException(404)
    cls, schema = COLLECTIONS[collection]
    value = schema.model_validate(payload).model_dump()
    if collection == "conversations":
        set_title_placeholder(value, explicit="title" in explicit)
    validate_entity(collection, value, db, s.owner_id)
    if collection == "models":
        value = apply_context_override(value)
    row = cls(owner_id=s.owner_id, data=value)
    db.add(row)
    db.commit()
    return public(row)


def edit_entity(collection: str, key: str, payload: dict, ctx=Depends(context)):
    db, s = ctx
    if collection not in COLLECTIONS or COLLECTIONS[collection][1] is None:
        raise HTTPException(404)
    cls, schema = COLLECTIONS[collection]
    row = own(db, cls, key, s.owner_id)

    try:
        value = schema.model_validate(
            {**{k: v for k, v in row.data.items() if k in schema.model_fields}, **payload}
        ).model_dump()
    except ValidationError:
        raise HTTPException(422, "入力項目を確認してください")
    validate_entity(collection, value, db, s.owner_id)
    if collection == "models":
        value = apply_context_override(value, row.data)
        # Omitted pricing keeps the saved override; an explicit null clears it.
        if "pricing_override" not in payload:
            value["pricing_override"] = row.data.get("pricing_override")
    if collection == "conversations" and "title" in payload:
        set_title_placeholder(value, explicit=True)
    # Probe results are system-managed state, not part of the public model
    # editor schema. Keep them when the user edits a model.
    row.data = {**row.data, **value}
    db.commit()
    return public(row)


@router.delete("/{collection}/{key}")
def delete_entity(collection: str, key: str, ctx=Depends(context)):
    db, s = ctx
    if collection == "memories":
        own(db, Memory, key, s.owner_id)
        memory.change(db, s.owner_id, memory_id=key, delete=True)
    elif collection == "skills":
        row = own(db, Skill, key, s.owner_id)
        skills.change(db, s.owner_id, skill_id=key, delete=True, enabled=False)
    elif collection in ("providers", "models", "agents", "permission-rules"):
        cls = {"providers": Provider, "models": Model, "agents": Agent, "permission-rules": Permission}[
            collection
        ]
        row = own(db, cls, key, s.owner_id)
        if db.scalar(
            select(Run.id).where(
                Run.owner_id == s.owner_id,
                Run.status.in_(NON_TERMINAL_STATES),
            )
        ):
            raise HTTPException(409, "実行を停止してから削除してください")
        if collection == "providers" and any(
            model.data.get("provider_id") == key
            for model in db.scalars(select(Model).where(Model.owner_id == s.owner_id))
        ):
            raise HTTPException(409, "先に関連モデルを削除してください")
        # The explicit /providers/{key} route is registered first, so this is
        # normally unreachable. Keep the same anti-orphan guarantee anyway:
        # deleting a Provider must never leave its encrypted Secret behind.
        if collection == "providers":
            secret_id = row.data.get("secret_id")
            if secret_id:
                secret = db.get(Secret, secret_id)
                if secret and secret.owner_id == s.owner_id:
                    db.delete(secret)
        db.delete(row)
    else:
        raise HTTPException(404)
    audit(db, s.owner_id, "delete." + collection, key)
    db.commit()
    return {"ok": True}


# Concrete routes expose request/response schemas to generated TypeScript clients.
def register_collection(name, schema, view_schema: type[BaseModel] = RecordView, include_list=True):
    def listing(ctx=Depends(context)):
        return list_collection(name, ctx)

    if include_list:
        router.add_api_route(
            "/" + name, listing, methods=["GET"], response_model=list[view_schema], name="list_" + name
        )
    if schema is None:
        return

    def creating(body, ctx=Depends(context)):
        return create_entity(name, body.model_dump(), set(body.model_fields_set), ctx)

    creating.__annotations__["body"] = schema
    router.add_api_route(
        "/" + name, creating, methods=["POST"], response_model=view_schema, name="create_" + name
    )
    from pydantic import create_model

    # Pydantic's `**field_definitions` is `Any`; an inferred tuple-only dict
    # otherwise looks like a bad match for every named create_model parameter.
    patch_fields = cast(
        dict[str, Any], {k: (v.annotation | None, None) for k, v in schema.model_fields.items()}
    )
    partial = create_model(schema.__name__ + "Patch", __base__=Input, **patch_fields)

    def editing(key: str, body, ctx=Depends(context)):
        return edit_entity(name, key, body.model_dump(exclude_unset=True), ctx)

    editing.__annotations__["body"] = partial
    router.add_api_route(
        "/" + name + "/{key}", editing, methods=["PATCH"], response_model=view_schema, name="edit_" + name
    )


for collection_name, (_, collection_schema) in COLLECTIONS.items():
    register_collection(
        collection_name,
        collection_schema,
        PermissionRuleView if collection_name == "permission-rules" else RecordView,
        include_list=collection_name != "conversations",
    )
