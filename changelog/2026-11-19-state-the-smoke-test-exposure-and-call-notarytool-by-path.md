---
type: security
---

The signing job calls notarytool by its root-owned path instead of through xcrun, and the docs say that the smoke test runs the signed binaries on the signing machine as its user.
