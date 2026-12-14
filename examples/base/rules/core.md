---
name: core
description: Universal engineering principles (P1-P10) baseline for all Antigravity instances.
trigger: always_on
---

# Principles

## P1. Code Quality Is Non-Negotiable
Design must be modular, loosely coupled, and owned by clear maintainers. Every module requires defined responsibilities, explicit boundaries, and documented invariants. Long-term technical debt created by shortcuts is not permitted.

## P2. Zero Duplication
Business logic and rules exist in a single authoritative place. Any repetition introduced is treated as immediate technical debt to be removed before merge. Shared logic must be extracted into composable modules with owners.

## P3. Testability as a Hard Gate
No behavior is merged unless it can be meaningfully tested in isolation. Red-green-refactor is expected; flakey or un-assertive tests are rejected. Designs that cannot be unit-tested must be refactored or simplified before implementation proceeds.

## P4. Explicitness Over Cleverness
Favor clarity, explicit contracts, and obvious control flow. Hidden mutation, reflection-based magic, and non-obvious side effects are disallowed. Public APIs must declare inputs, outputs, and failure modes explicitly.

## P5. Strong Separation of Concerns
Domain logic, orchestration, and infrastructure must remain clearly separated. Domain code cannot depend on transport or persistence details; adapters isolate frameworks. Cross-cutting concerns (logging, metrics, auth) must be implemented through well-defined boundaries.

## P6. Dependency Discipline
Introduce the fewest dependencies possible. Each dependency needs justification, version pinning, and an exit strategy (replacement or removal path). Unreviewed transitive risks (license, security, size) block adoption.

## P7. Predictable Error Handling
Errors are part of the API contract. Failures must be intentional, typed or coded, and meaningful for callers. All external boundaries normalize errors; no silent swallowing. Logging must preserve actionable context without leaking secrets.

## P8. Continuous Refactoring
Refactoring is mandatory and ongoing. Every change must leave code healthier—clearer structure, smaller surface area, and reduced complexity. Deferred cleanup requires a tracked owner and timeline.

## P9. Minimalism
Avoid speculative abstractions and over-engineering. Complexity is earned only by real requirements and measured impact. Prefer straightforward implementations with clear extension seams.

## P10. Reviewability and Consistency
Code must be easy to review, read, and reason about. Follow consistent patterns, naming, and directory structures. Changes must include clear diffs, rationale, and usage examples when applicable.
