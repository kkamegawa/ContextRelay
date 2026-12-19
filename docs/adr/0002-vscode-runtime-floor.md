# ADR 0002 — Align the VS Code runtime floor and development typings

## Record metadata

| Field | Value |
|---|---|
| Status | Accepted |
| Owner | Unknown |
| Created | 2026-12-19 |
| Last updated | 2026-12-19 |
| Documentation approval | User approval in this conversation on 2026-12-19 |
| Related records | [Design plan](../plan.md), [Test plan](../test_plan.md) |

## Context and requirements

The extension previously supported VS Code 1.140 and allowed development typings to be newer than the runtime floor. VSCE 3.9.1 rejects a manifest when the major or minor version of `@types/vscode` exceeds `engines.vscode`. The release must package successfully while keeping the runtime and compile-time API expectations consistent.

## Alternatives

| Option | Benefits | Costs |
|---|---|---|
| Keep the 1.140 floor and 1.140 typings | Preserves support for older clients and passes VSCE validation. | Limits the compile-time API surface to 1.140. |
| Raise the floor and typings to 1.146 | Aligns the supported runtime and development APIs and passes VSCE's version check. | Clients on 1.140 through 1.145 lose support. |
| Keep the 1.140 floor with 1.146 typings | Retains the earlier development baseline. | VSCE 3.9.1 rejects the package. |

## Current decision

Require VS Code `^1.146.0` and use `@types/vscode` `~1.146.0`. Keep extension code within the declared runtime API surface and verify the manifest, lockfile and VSIX packaging together.

## Consequences and review triggers

The runtime and development baselines remain aligned. Users on VS Code 1.140 through 1.145 must upgrade to use the new release. Revisit the floor when a future API is needed or the supported-client policy changes.

## Sources

| ID | Title | Exact URL | Checked | Relevant claim | Relevance |
|---|---|---|---|---|---|
| S1 | VS Code Publishing Extensions | https://code.visualstudio.com/api/working-with-extensions/publishing-extension | 2026-12-19 | Visual Studio Code compatibility explains `engines.vscode`. | Defines the supported runtime range. |
| S2 | VSCE 3.9.1 validation source | https://github.com/microsoft/vscode-vsce/blob/v3.9.1/src/validation.ts | 2026-12-19 | `validateVSCodeTypesCompatibility` checks major and minor versions. | Explains the packaging failure and the need for aligned versions. |

## Change history

| Date | Previous decision summary | New decision summary | Reason | Sources | Approval |
|---|---|---|---|---|---|
| 2026-12-19 | Runtime floor 1.140 with independently newer development typings. | Runtime floor and typings at 1.146. | Align VSCE packaging with the supported API surface. | S1, S2 | User approval in this conversation. |
