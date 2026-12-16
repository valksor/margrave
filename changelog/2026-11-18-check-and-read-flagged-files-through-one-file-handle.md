---
type: security
---

Files are checked and read through one file handle that never follows a symlink, so a path cannot be swapped between the check and the read.
