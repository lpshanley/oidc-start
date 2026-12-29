---
"@lpshanley/scim-core": patch
---

A filter value keeps an escaped quote that follows the word `and`, such as `userName eq "x and \"y"`. Such a filter was refused as unsupported. The filter is now split in one pass, so a filter padded with many spaces no longer takes quadratic time.
