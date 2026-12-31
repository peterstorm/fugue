# BIND_ADDRESS: remediation

Source review: `run.ba-r1`. 0 criticals, all upheld by the verifiers and repaired. 9 of 9 advisories are accepted, the rest deferred. Policy: `run.ba-p1`. No Change Gate exceptions.

| Finding | Decision | Reason |
|---|---|---|
| silent-failure-hunter-1 | accepted | The links follow BIND_ADDRESS, and the boot log says who can use them. |
| pr-test-analyzer-1 | accepted | Tested for both kinds of address. |
| pr-test-analyzer-2 | accepted | The process test asserts the line. |
| pr-test-analyzer-3 | accepted | Tested with an address reserved for documentation. |
| type-design-analyzer-1 | accepted | The default link base is derived beside the listener options. |
| comment-analyzer-1 | accepted | Reworded, and the guide says that it does not decide who may connect. |
| comment-analyzer-2 | accepted | The comment names BIND_ADDRESS. |
| architecture-tech-lead-1 | accepted | tcpListenerOf gives the self URL too; it moved to domain/ since the transport selection uses it. |
| code-simplifier-1 | accepted | Renamed. |
