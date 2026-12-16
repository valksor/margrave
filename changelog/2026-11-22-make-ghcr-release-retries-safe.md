---
type: fix
---

A retried container publish verifies the release bundles that it reads and keeps the version tag of the previous latest image, so a rebuild cannot replace the tag that matches it.
