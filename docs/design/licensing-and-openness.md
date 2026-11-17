---
title: "Licensing and Openness"
---
# Licensing and Openness

Status: **source-available, custom license**. Whale is not open source and is
not licensed under Apache-2.0, MIT, GPL, or any OSI-approved license.

## Current license

The repository is governed by the [Whale Source-Available License v1.0](../../LICENSE)
(WSAL-1.0). Source is published for study, evaluation, and licensed development.
The license is modeled on the structure of an engine EULA but is intentionally
**stricter than the Unreal Engine EULA**:

| Term | Whale WSAL-1.0 |
|---|---|
| Free commercial use | At ANY scale — no revenue threshold, no royalty, no runtime/seat fee |
| Revenue share | None; selling a product never creates a payment obligation |
| Competing engine | Express prohibition on using Whale Source to build or contribute to a competing engine |
| Hosted service | Prohibited without a written commercial license |
| ML/data training | Prohibited without a separate written license |
| Forks | Allowed only as renamed Altered Versions under WSAL-1.0, with change notices |
| Patent grant | None |
| Trademark | No use of "Whale" name/logo for forks or implied endorsement |
| Audit | Annual records audit permitted |
| Warranty/support | None promised |

These are licensing terms, not a claim that the terms are universally
enforceable in every jurisdiction. They are a project policy choice.

## Why the change

The previous Apache-2.0 position treated Whale as an open-source project and
allowed unrestricted forks, including competing engines and hosted services.
The project owner decided to move to a source-available model with a custom
license. The repository must therefore stop describing itself as open source;
the README, this document, and package metadata now reflect WSAL-1.0.

## General-purpose core

Licensing does not change the engine's technical scope:

- Default renderer and materials are PBR/neutral; toon is an optional path/sample.
- No anime assumptions in ECS, navigation, physics, audio, networking, or asset formats.
- Samples: courtyard slice (stylized), plus neutral PBR and technical samples.
- Plugins can define genre stacks (toon, cel, hair, gacha UI) without forking the core.

## Contributions

Contributions to the official project are licensed under WSAL-1.0. Contributors
retain copyright in their work but grant Whale the right to distribute it under
WSAL-1.0. A DCO sign-off may be requested for provenance; a CLA that blocks
contributors is not required.

## Third-party components

Bundled and referenced third-party components remain under their own licenses;
see `THIRD_PARTY_NOTICES.txt`. Those licenses apply only to those components
and do not grant any additional rights in Whale Source. In particular, a
third-party MIT/Apache component does not make Whale itself MIT/Apache.

## Free-at-scale statement (revised)

Free use never ends because of revenue. There is no royalty, revenue share,
runtime fee, seat fee, or revenue threshold — not at $1 and not at $1 billion.
No mandatory telemetry, account, or license server. Offline build and ship
remain supported. Paid support, hosted CI/cook, and the content marketplace
remain optional services, never a condition of shipping.
