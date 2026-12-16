---
type: improvement
---

The skill index is a SQLite database instead of a JSON file that every call parsed in full, so a search stays fast as the store grows: about 8 ms instead of 1.8 s on a store of 8,180 skills.
