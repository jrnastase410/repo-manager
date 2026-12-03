# Repo Manager

Repo Manager helps you decide which local projects need attention based on Git status, Pi activity, and skill drift.

## Language

**Last activity**:
The newer of the last recorded Pi activity and the date of the current Git commit in a checkout. Neither signal proves that a person used the checkout on that date.
_Avoid_: Last used

**Pi activity**:
Work recorded in a Pi session associated with a local repository. It is separate from Git commit activity.
_Avoid_: Last used

**Skill drift**:
A difference between an installed project skill and its counterpart in the skill bank. A local-only skill has no counterpart, and an uninstalled bank skill is not drift.

**Last known upstream**:
The state of the current branch's upstream as recorded by local Git. It does not establish the branch's current state on the remote.
_Avoid_: Live remote status
