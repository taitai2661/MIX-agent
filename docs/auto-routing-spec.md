# Auto routing contract

Both editions expose the same Auto model-selection behaviour. The
implementations stay language-native (`apps/server/mix_agent/routing.py` and
`apps/desktop/core/src/auto.rs`), but they share this contract:

- no provider call is made to choose a model;
- selection is deterministic for the same request key and inputs;
- every provider request is one routing decision;
- the hard filters below run before any score is compared.

## Request kinds

| Kind | When | Policy |
| :--- | :--- | :--- |
| `initial` | first provider call of a Run | quality + reliability + speed + cost |
| `tool_continue` | after a tool result | same, weaker continuity so a specialist can take over |
| `retry` | provider failure before visible output | exclude failed model, prefer another provider |
| `summary` | history compression | cost-first, quality ceiling, never frontier unless nothing else fits |
| `verification` | read-back / verification turn | cost-first |

Retries and summary turns are ordinary API requests: they are routed through
the same filters and produce the same audit record. A model switch is allowed
mid-tool-loop, but only when the current model is no longer viable or the
challenger wins by a margin (`0.05` on Docker, a tier score on Desktop).

## Demand features

Only the user's intent is classified:

- `intent_text`: latest user instruction, steering correction, plan;
- `system_text`: system prompt, used for token accounting only;
- `evidence_text`: tool output / errors, used for switch gating and audit, not
  for the task profile.

Task intent is a weighted score (`coding`, `reasoning`, `math`, `translation`,
`summarize`, `extraction`, `general`), not a first-match regex. Capabilities
(vision, tools, long context) remain hard filters.

## Score

All components are bounded before they are combined:

```text
utility =
  quality(demand, model)
+ reliability(model, profile)
+ speed(model, profile)
+ cost_efficiency(model)
+ continuity
+ exploration
- context_pressure
- outage / provider_penalty
```

- **Quality** starts from a task-aware prior (known families, parameter size,
  coder/reasoner specialisation) and is gradually replaced by feedback.
- **Reliability** is a decayed hierarchical Beta success rate; cooldowns are an
  additional hard signal.
- **Cost** treats local runtimes as zero-cost at the margin.
- **Exploration** is bounded and never takes over a high-stakes write turn.
- **Continuity** keeps a stable tool loop from flapping.

## Learning and data

`auto_reliability_events` stores privacy-minimal outcomes (success, failure,
classification, timing, profile). `message_feedback` stores explicit ratings;
implicit signals (edit, regenerate, steer) stay separate. `auto_decisions`
stores one row per provider request with the candidate score breakdown, the
selected model, runner-up and margin. It contains no prompt text and is used
for the diagnostics panel and offline replay.

Retention is bounded: reliability 30 days, feedback 180 days with a 60-day
half-life, decisions 90 days.

## Tiers (Desktop)

Desktop keeps its cost-aware `local` / `cheap` / `strong` tier policy. Auto
fills up to two models per tier with their task-quality priors; at each turn
the tier policy chooses the tier and Auto picks the best model for the turn's
task inside it. Summary turns use the cheapest tier only.

## UI contract

Selection details carry `policy_version`, `request_kind`, `task`, `score`,
`runner_up`, `margin`, `candidate_scores` and `reason_codes`. The human-readable
`reason` remains a compatibility field; new UI should localise `reason_codes`.
