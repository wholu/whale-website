---
title: "Ability system (lite)"
---
# Ability system (lite)

`engine/game/include/whale/game/ability/` implements the gameplay slice behind the G1
gameplay API: hierarchical tags, attributes, cooldowns, gameplay effects, ability
activation/cancel, and local prediction rollback. It is intentionally an
owner-scoped C++ API rather than a networked actor framework, so it builds and
tests headlessly with no scene, RHI, or scripting dependency.

## Model

- **Tags** (`AbilityTags.h`) are dotted names registered in a `TagRegistry`. A
  tag id is assigned in registration order; children reference their parent id.
  Queries are hierarchical (`Status.Burning` satisfies `Status`) but owning a
  parent never satisfies a child. `TagContainer` is ref-counted, so an ability
  and an effect can grant the same tag without one removal clearing the other.
- **Attributes** (`AbilityAttributes.h`) keep a clamped base value per attribute.
  Current values are recomputed from `base + active effect modifiers`, so
  expiring an effect cannot leave drift. Aggregation is deliberately simpler
  than UE's evaluation channels: `Add` is summed, `Multiply` compounds, the last
  `Override` wins, then the range clamp applies.
- **Effects** (`AbilityEffects.h`, `AbilitySystem::register_effect`) are
  `Instant`, `Duration`, or `Infinite`. Persistent modifiers scale with stack
  count (capped by `max_stacks`) and refresh duration/period on reapplication.
  `periodic_modifiers` are applied immediately when `execute_on_apply` is set
  and once per `period_ticks` thereafter. `granted_tags` live as long as the
  effect.
- **Abilities** are definitions plus granted handles. Activation gates, in
  order: granted/definition, `AlreadyActive` (unless `can_retrigger`), cooldown,
  system-wide silence (`add_blocked_ability_tag`), `activation_blocked_tags`,
  `activation_required_tags`, then costs. Cooldowns are per ability definition
  and shared by all granted handles. Costs are checked against current values
  and spent from base values. Cancel removes `activation_owned_tags` and runs
  `effects_on_end`; cooldowns are never refunded. A zero `duration_ticks`
  ability activates and ends within the same call.

## Fixed-step determinism

All durations, cooldowns, and periods are integer ticks; `tick()` advances
exactly one step at the configured `fixed_rate`. The tick order is:

1. cooldowns,
2. active abilities (ending those that reach zero, which may apply end effects),
3. active effects (periodic executions, then expiry).

`tick(n)` is exactly `n` calls to `tick()`, and `state_hash()` covers every
mutable simulation value (attributes, owned tags, granted abilities, active
abilities/effects, cooldowns, next handles, tick count). The feature's tests run
two systems in lockstep and compare the hash every tick.

## Prediction

`new_prediction_key()` returns a deterministic counter-based key. On a
non-authoritative system, the first activation/effect application under a key
snapshots the simulation state. `confirm_prediction(key)` keeps the predicted
state; `reject_prediction(key)` restores the snapshot exactly and emits
`AbilityCancelled`/`EffectRemoved` events for the rolled-back entries.

This is local rollback only. It does not send RPCs or reconcile with a server;
N1 should carry keys over its transport and call confirm/reject when the
authority replies. Prediction scopes must not interleave with unrelated
mutations: reject restores the whole owner snapshot, including the next handle
counters.

## Integration notes

- Own one `AbilitySystem` per player/AI owner inside `GameWorld` (or a gameplay
  component); call `tick()` from the existing fixed-step loop after intents are
  sampled and before transforms are synced.
- Map `PlayerIntent` to granted handles (slot -> handle) in game code; the
  system deliberately has no input dependency.
- `events()`/`consume_events()` drive VFX, audio, animation montages, and
  projectile spawning. Fire currently only commits cost/cooldown/tags/effects;
  projectile or hitscan resolution belongs to gameplay code.
- `GameplayEffect` stacking in UE also has overflow/expiration policies; this
  lite version caps stacks and refreshes duration/period. Add policies only
  when a design needs them.
