import { expect, test } from "bun:test";
import { ghIssueWrites, issueRefs, shellCommands } from "./ghwrites";

test("shellCommands: quotes, escapes, operators", () => {
  expect(shellCommands(`cd ~/Source/x && gh issue comment 5 --body "a; b && c" | tee /tmp/o; echo 'x|y'`)).toEqual([
    ["cd", "~/Source/x"],
    ["gh", "issue", "comment", "5", "--body", "a; b && c"],
    ["tee", "/tmp/o"],
    ["echo", "x|y"],
  ]);
  expect(shellCommands(`gh issue edit 3 \\\n  --title "say \\"hi\\""`)).toEqual([["gh", "issue", "edit", "3", "--title", 'say "hi"']]);
});

test("create: refs from the printed URL, none printed = plain refresh", () => {
  expect(ghIssueWrites(`gh issue create -R Rutger505/someclaw --title "T" --body "B"`, "https://github.com/Rutger505/someclaw/issues/42\n")).toEqual([
    { action: "create", repo: "Rutger505/someclaw", number: 42 },
  ]);
  expect(ghIssueWrites(`gh issue create --title T`, "")).toEqual([{ action: "create" }]);
});

test("edit/close/comment: number + -R, URL arg, bare number resolved from output", () => {
  expect(ghIssueWrites(`gh issue edit 7 -R Rutger505-Org/finance --add-label bug`)).toEqual([{ action: "edit", repo: "Rutger505-Org/finance", number: 7 }]);
  expect(ghIssueWrites(`gh issue edit --title "x" --repo=Rutger505/a 9`)).toEqual([{ action: "edit", repo: "Rutger505/a", number: 9 }]);
  expect(ghIssueWrites(`gh issue close https://github.com/Rutger505/someclaw/issues/15 --reason "not planned"`)).toEqual([
    { action: "close", repo: "Rutger505/someclaw", number: 15 },
  ]);
  expect(ghIssueWrites(`gh issue close 5`, "✓ Closed issue Rutger505/someclaw#5 (Some title)")).toEqual([{ action: "close", repo: "Rutger505/someclaw", number: 5 }]);
  expect(ghIssueWrites(`gh issue comment 5 -b hi`, "https://github.com/Rutger505/a/issues/5#issuecomment-123")).toEqual([{ action: "comment", repo: "Rutger505/a", number: 5 }]);
  expect(ghIssueWrites(`gh issue comment 5 -b hi`, "")).toEqual([{ action: "comment", number: 5 }]);
  expect(ghIssueWrites(`gh issue reopen '#8' -RRutger505/a`)).toEqual([{ action: "reopen", repo: "Rutger505/a", number: 8 }]);
});

test("chained commands: every gh write found, env/wrappers before gh ok", () => {
  expect(ghIssueWrites(`cd ~/Source/a && GH_PAGER= gh issue close 1 -R Rutger505/a; timeout 20 gh issue edit 2 -R Rutger505/a --title x && echo done`)).toEqual([
    { action: "close", repo: "Rutger505/a", number: 1 },
    { action: "edit", repo: "Rutger505/a", number: 2 },
  ]);
  expect(ghIssueWrites(`echo start\n/usr/bin/gh issue delete 3 -R Rutger505/a --yes`)).toEqual([{ action: "delete", repo: "Rutger505/a", number: 3 }]);
});

test("non-matching: reads, other gh commands, gh in quotes", () => {
  expect(ghIssueWrites(`gh issue list -R Rutger505/a`)).toEqual([]);
  expect(ghIssueWrites(`gh issue view 5 -R Rutger505/a --json title`)).toEqual([]);
  expect(ghIssueWrites(`gh pr create --title x`)).toEqual([]);
  expect(ghIssueWrites(`git commit -m "gh issue close 5"`)).toEqual([]);
  expect(ghIssueWrites(`echo gh issue close 5`)).toEqual([]);
  expect(ghIssueWrites(`gh search issues --owner Rutger505`)).toEqual([]);
});

test("gh api: writes on issues match, reads don't", () => {
  expect(ghIssueWrites(`gh api -X PATCH repos/Rutger505/a/issues/4 -f state=closed`)).toEqual([{ action: "api", repo: "Rutger505/a", number: 4 }]);
  expect(ghIssueWrites(`gh api repos/Rutger505/a/issues/4/comments -f body=hi`)).toEqual([{ action: "api", repo: "Rutger505/a", number: 4 }]);
  expect(ghIssueWrites(`gh api --method=DELETE /repos/Rutger505/a/issues/4/labels/bug`)).toEqual([{ action: "api", repo: "Rutger505/a", number: 4 }]);
  expect(ghIssueWrites(`gh api repos/Rutger505/a/issues --input /tmp/i.json`, `{"html_url":"https://github.com/Rutger505/a/issues/12","comments_url":"https://api.github.com/repos/Rutger505/a/issues/12/comments"}`)).toEqual([
    { action: "api", repo: "Rutger505/a", number: 12 },
  ]);
  expect(ghIssueWrites(`gh api graphql -f query='mutation { closeIssue(input: {issueId: "X"}) { clientMutationId } }'`)).toEqual([{ action: "api" }]);
  expect(ghIssueWrites(`gh api repos/Rutger505/a/issues/4`)).toEqual([]);
  expect(ghIssueWrites(`gh api repos/Rutger505/a/issues -X GET -f state=open`)).toEqual([]);
  expect(ghIssueWrites(`gh api graphql -f query='query { repository(owner: "a", name: "b") { issues(first: 5) { totalCount } } }'`)).toEqual([]);
  expect(ghIssueWrites(`gh api -X POST repos/Rutger505/a/pulls -f title=x`)).toEqual([]);
});

test("issueRefs: URLs and owner/repo#n, deduplicated", () => {
  expect(issueRefs("see https://github.com/Rutger505/a/issues/3 and Rutger505/a#3, rutger505/b#4; x/y/z#5")).toEqual([
    { repo: "Rutger505/a", number: 3 },
    { repo: "rutger505/b", number: 4 },
  ]);
});

test("heredoc bodies are skipped, the command after them is not", () => {
  const cmd = "cat > /tmp/t.ts <<'EOF'\ngh issue close 5 -R Rutger505/a\nEOF\ngh issue edit 6 -R Rutger505/a --title x";
  expect(ghIssueWrites(cmd)).toEqual([{ action: "edit", repo: "Rutger505/a", number: 6 }]);
  expect(ghIssueWrites("python3 - <<-PY && gh issue reopen 2 -R Rutger505/a\n\tgh issue close 1 -R Rutger505/a\n\tPY\n")).toEqual([
    { action: "reopen", repo: "Rutger505/a", number: 2 },
  ]);
  expect(ghIssueWrites("cat <<< x\ngh issue comment 3 -R Rutger505/a -b hi")).toEqual([{ action: "comment", repo: "Rutger505/a", number: 3 }]);
});
