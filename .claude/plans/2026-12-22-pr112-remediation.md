# PR #112 remediation, round 1

- Branch: `feat/effect-keys-108`, reviewed at `4f4a8d23` against `main`, scope `all`.
- Review run: `.claude/reviews/review-and-fix-runs/standalone-review-20261222T090305Z-pr112`
- Policy run: `.claude/reviews/review-and-fix-runs/pr112-r1-policy`, digest `e0d1a10693b53b867e4810f2d13696c5fafc85dd038c8d255d94e35f89b239a0`
- Critical findings: none surviving, none refuted. No repair group is owed.

## Advisories

| Finding | Decision | Reason |
|---|---|---|
| `code-reviewer-1` | accepted | Confirmed by typecheck; the changelog names the types to use. |
| `code-reviewer-2` | accepted | Confirmed: the key is now possibly undefined when the profile type is too wide to tell. |
| `code-reviewer-3` | accepted | The claim in ADR-0118 was wider than the types; the ADR now says defineDag enforces this case. |
| `code-reviewer-4` | accepted | Both factory signatures in the guide are corrected. |
| `pr-test-analyzer-1` | accepted | A map test under two tenants is added. |
| `pr-test-analyzer-2` | accepted | A test with two maps over one child in one DAG is added. |
| `type-design-analyzer-1` | accepted | Confirmed; an inline DAG node now sees a possibly undefined key, pinned by a type test. |
| `type-design-analyzer-2` | accepted | Same as code-reviewer-3: the ADR states where the rule is enforced. |
| `type-design-analyzer-3` | accepted | Same as code-reviewer-1: documented in the changelog. |
| `type-design-analyzer-4` | accepted | Confirmed; both factories get an overload for a profile that may or may not declare a key. |
| `comment-analyzer-1` | accepted | Comment corrected. |
| `comment-analyzer-2` | accepted | checkMapProfile now requires safeToRepeat, with a test, so the comment is true. |
| `comment-analyzer-3` | accepted | The condition is stated in the comment, the guide and the ADR. |
| `comment-analyzer-4` | accepted | Changelog reworded to the factory-built types. |
| `comment-analyzer-5` | accepted | Same as code-reviewer-4. |
| `comment-analyzer-6` | accepted | Guide intro reworded to any external call that has an effect. |
| `comment-analyzer-7` | accepted | Reworded: the only exception is an LLM node's external-call. |
| `architecture-tech-lead-1` | dismissed | The overwrite is needed: a DAG that a map item runs with its own context would otherwise share keys between items. The field's contract now says so and a test pins it; moving the scope elsewhere would lose this. |
| `architecture-tech-lead-2` | accepted | Same as code-reviewer-2. |
| `architecture-tech-lead-3` | accepted | Same as code-reviewer-3. |
| `code-simplifier-1` | accepted | Same as comment-analyzer-2. |
| `code-simplifier-2` | accepted | Guard clause applied. |
| `code-simplifier-3` | accepted | Named Command type added. |
| `code-simplifier-4` | accepted | Same as comment-analyzer-1. |
| `code-simplifier-5` | accepted | Index entry moved into order. |

## Changes

1. A key that may be absent is typed so: `EffectNodeContext` for a wide profile, and nodes written inline in `defineDag`. The latter also see nullable capabilities.
2. The fetch and source factories accept a profile that may or may not declare a key.
3. `checkMapProfile` requires `safeToRepeat`. `validateDagShape` is split (`checkGraph`) to stay under the function limit.
4. Tests: two tenants in a map, two maps over one child, a DAG run by a map item, the types above.
5. ADR-0118, the authoring guide, the changelog and two comments say exactly what holds.

## Validation

Sharded full suite, typecheck of every package, project lint, docs checks, then the Change Gate without exceptions if it passes.
