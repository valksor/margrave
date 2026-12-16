---
type: fix
---

A retried lock restore makes its snapshot durable before the catalog is published, so an interrupted sync leaves the catalog unpublished until the retry succeeds.
