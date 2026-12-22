---
type: security
---

`install`, `update`, `lock restore`, and `prepare` now also refuse a Git skill that has a bundled `node_modules` folder, a compiled program, an encoded payload that a script runs, or an instruction to run a script on installation. Local directories get a warning for the first two. Run `margrave update` to check installed Git sources.
