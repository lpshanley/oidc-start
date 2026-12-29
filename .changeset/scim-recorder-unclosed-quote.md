---
"@lpshanley/scim-core": patch
---

`recordTraffic` scrubs a filter value whose quote is never closed, such as `userName eq "alice@x.test`. Such a value was written to the recording as it was sent.
