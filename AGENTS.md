This repository is **public**: keep credentials and tokens (even truncated), personal emails, user-home paths, machine names, usage figures and screen captures out of every commit and PR. Report a published leak to the lead; history rewrites are the operator's call.

**Where work is tracked.** A GitHub issue states the need in neutral words and closes when the fix is on main. The task on the private project dashboard links to it and holds the rest: the operator's words, host details, attempts and evidence. It closes once the fix is installed and checked where it runs. Work that concerns only one host gets a task and no issue; without dashboard access, the issue is the whole record.

**Reviews.** Someone who did not write a change reviews it, in a pull request comment that starts "Reviewed at `<commit>`: ready" or "needs changes". The dashboard's State page names the reviewers.

Before running tests, read [Tests](README.md#tests) for isolation and required checks.
