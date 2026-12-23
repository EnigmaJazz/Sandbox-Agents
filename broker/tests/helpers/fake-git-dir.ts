import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Make the smallest `.git` directory that Git accepts as a repository with a detached HEAD (Q204). */
export function makeFakeGitDir(clonePath: string): void {
  for (const name of ["objects", "refs"]) mkdirSync(join(clonePath, ".git", name), { recursive: true, mode: 0o700 });
  writeFileSync(join(clonePath, ".git", "HEAD"), `${"a".repeat(40)}\n`);
}
