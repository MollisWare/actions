import assert from "node:assert/strict";
import { test } from "node:test";
import { isBotAuthor, plan } from "./project-board-sync.mjs";

const issue = (id) => ({ id, kind: "Issue", author: { __typename: "User", login: "a" }, label: id });
const pr = (id, author = { __typename: "User", login: "a" }) => ({ id, kind: "PullRequest", author, label: id });
const board = (contentId, state, status, archived = false) => ({
  itemId: `item-${contentId}`, contentId, state, status, archived, label: contentId,
});

test("new issue goes to To triage, new PR to In review", () => {
  const { add, setStatus } = plan([issue("i1"), pr("p1")], []);
  assert.deepEqual(add.map((a) => [a.contentId, a.status]), [["i1", "To triage"], ["p1", "In review"]]);
  assert.equal(setStatus.length, 0);
});

test("bot PRs are skipped, bot detection covers both signals", () => {
  const dependabot = { __typename: "Bot", login: "dependabot" };
  assert.equal(plan([pr("p1", dependabot)], []).add.length, 0);
  assert.equal(isBotAuthor({ __typename: "User", login: "renovate[bot]" }), true);
  assert.equal(isBotAuthor(null), false);
});

test("manual Status on an open item is never overwritten", () => {
  for (const status of ["Backlog", "Ready", "In progress", "To triage", "In review", "Done"]) {
    const { add, setStatus } = plan([issue("i1"), pr("p1")], [board("i1", "OPEN", status), board("p1", "OPEN", status)]);
    assert.equal(add.length, 0);
    assert.equal(setStatus.length, 0, status);
  }
});

test("open item on the board without a Status gets one", () => {
  const { setStatus } = plan([issue("i1")], [board("i1", "OPEN", null)]);
  assert.deepEqual(setStatus.map((s) => [s.itemId, s.status]), [["item-i1", "To triage"]]);
});

test("closed and merged board items move to Done, once", () => {
  const { setStatus } = plan([], [
    board("i1", "CLOSED", "In progress"),
    board("p1", "MERGED", "In review"),
    board("p2", "MERGED", "Done"),
  ]);
  assert.deepEqual(setStatus.map((s) => [s.itemId, s.status]), [["item-i1", "Done"], ["item-p1", "Done"]]);
});

test("closed items not on the board are not backfilled; archived items are left alone", () => {
  const { add, setStatus } = plan([], [board("i1", "CLOSED", "Backlog", true)]);
  assert.equal(add.length, 0);
  assert.equal(setStatus.length, 0);
});
