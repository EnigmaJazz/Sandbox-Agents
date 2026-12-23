# host_git_commit: a file replaced by a directory (item 90)

Outcome: `host_git_commit` commits an installed result that replaces the file `a` with the directory `a/`.

Facts (tested, git on this host): `git commit -- a a/b` stops with `'a' does not have a commit checked out`. `git add -- a/b` and then `git commit -- a/b` records `D a` and `A a/b`, and leaves other staged paths staged. The opposite change (a directory replaced by a file) works today with all paths.

Threat model: in scope: a commit that takes a file that the result does not hold; a commit that loses a deletion. Out of scope: a hostile local user.
Risk: medium (host commit path). Review: Gemini.

- **S1** `assertWorktreeMatchesResult` accepts a deleted path that is now a directory only if the directory is not empty and each entry in it, at any depth, is a path of the result. Use `directoryHoldsOther`. Else it refuses and names the path, as now. A symlink at the deleted path is not a directory.
- **S2** `buildGitCommitArgv` leaves a deleted path out of `git commit -- <paths>` if a present path is below it. All other deleted paths stay in the list.
- **S3** The commit holds exactly the changed paths of the result: the deletion of `a` and each new file. Other staged and changed files are not in the commit.
- **S4** The opposite change, an ordinary deletion, and a retry after a failed commit continue to work.
