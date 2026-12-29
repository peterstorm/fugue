# PR #194 review remediation (run.pr194-r1)

No critical findings. Nine advisory findings, all accepted.

| Finding | Fix |
|---|---|
| The boot warning, its docstring, ADR-0133, CONTEXT.md and the CHANGELOG said every run needing a delegated capability gets `delegation-unconfigured` | Narrowed to a user's new run; the docstring names what other callers get |
| They did not say that a waiting run fails for good if it is approved while delegation is off | Added to the warning, the ADR, CONTEXT.md, `auth.md` and the CHANGELOG |
| A refused refresh lost Entra's AADSTS code | `requestRefresh` logs `entra-refresh-refused` with the status and codes, never text |
| ADR-0133: "an incomplete Entra leg" was ambiguous | Says both presence keys are set |
| `auth.md`: the second warning seemed to follow from a dark Keycloak leg | Says the Entra or the delegation leg |
| `CLIENT_FAULT_ERRORS` docstring contradicted the 7000110 row | States the exception |
