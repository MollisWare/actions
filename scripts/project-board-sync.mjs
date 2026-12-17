#!/usr/bin/env node
// Keeps a GitHub organization project board in sync with the open issues and
// pull requests of the organization's public, non-fork, non-archived repos.
//
// - New open issues are added with Status "To triage".
// - New open pull requests (except bot PRs such as Dependabot) are added with
//   Status "In review".
// - Items already on the board are moved to "Done" once closed or merged.
// - A Status that is already set on an open item is never touched, so manual
//   moves to Backlog, Ready or In progress survive.
// - Closed and merged items that are not on the board are never backfilled.
//
// Environment:
//   PROJECT_BOARD_TOKEN  classic PAT with `project` and `public_repo` scopes
//   BOARD_ORG            organization login (default: skiptools)
//   BOARD_PROJECT_NUMBER project number (default: 2)
//   DRY_RUN              "true" to log the plan without writing anything

import { pathToFileURL } from "node:url";

const STATUS_FIELD = "Status";
const STATUS_NEW_ISSUE = "To triage";
const STATUS_NEW_PR = "In review";
const STATUS_DONE = "Done";

/** True for PRs opened by apps such as Dependabot or Renovate. */
export function isBotAuthor(author) {
  if (!author) return false;
  return author.__typename === "Bot" || /\[bot\]$/i.test(author.login ?? "");
}

/**
 * Decide what to do, without touching the network.
 *
 * @param {Array<{id: string, kind: "Issue"|"PullRequest", author: object|null}>} openItems
 *   open issues and PRs found in the eligible repos
 * @param {Array<{itemId: string, archived: boolean, contentId: string, state: string, status: string|null}>} boardItems
 *   items already on the board that are backed by an issue or PR
 * @returns {{add: Array, setStatus: Array}} `add` items need adding and a
 *   status, `setStatus` are existing board items that need a status
 */
export function plan(openItems, boardItems) {
  const onBoard = new Map(boardItems.map((b) => [b.contentId, b]));
  const add = [];
  const setStatus = [];

  for (const item of openItems) {
    if (item.kind === "PullRequest" && isBotAuthor(item.author)) continue;
    const wanted = item.kind === "PullRequest" ? STATUS_NEW_PR : STATUS_NEW_ISSUE;
    const existing = onBoard.get(item.id);
    if (!existing) {
      add.push({ contentId: item.id, status: wanted, label: item.label });
    } else if (!existing.archived && existing.status === null) {
      // Only fill in an empty Status; never overwrite one.
      setStatus.push({ itemId: existing.itemId, status: wanted, label: item.label });
    }
  }

  for (const b of boardItems) {
    if (b.archived || b.state === "OPEN" || b.status === STATUS_DONE) continue;
    setStatus.push({ itemId: b.itemId, status: STATUS_DONE, label: b.label });
  }

  return { add, setStatus };
}

// ---------------------------------------------------------------------------
// GitHub GraphQL plumbing
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient(token) {
  return async function gql(query, variables = {}) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "project-board-sync",
        },
        body: JSON.stringify({ query, variables }),
      });
      const retryable =
        res.status >= 500 || res.status === 429 || (res.status === 403 && res.headers.has("retry-after"));
      if (retryable && attempt < 5) {
        const wait = Number(res.headers.get("retry-after")) * 1000 || 2000 * attempt;
        console.warn(`GitHub returned ${res.status}, retrying in ${wait}ms`);
        await sleep(wait);
        continue;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`GitHub API ${res.status}: ${JSON.stringify(body)}`);
      const limited = body.errors?.some((e) => /rate limit/i.test(e.message ?? ""));
      if (limited && attempt < 5) {
        await sleep(30000 * attempt);
        continue;
      }
      if (body.errors?.length) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors)}`);
      return body.data;
    }
  };
}

async function paginate(gql, query, variables, pick) {
  const nodes = [];
  let after = null;
  for (;;) {
    const data = await gql(query, { ...variables, after });
    const conn = pick(data);
    nodes.push(...conn.nodes);
    if (!conn.pageInfo.hasNextPage) return nodes;
    after = conn.pageInfo.endCursor;
  }
}

const PROJECT_QUERY = `
query($org: String!, $number: Int!) {
  organization(login: $org) {
    projectV2(number: $number) {
      id
      field(name: "${STATUS_FIELD}") {
        ... on ProjectV2SingleSelectField { id options { id name } }
      }
    }
  }
}`;

const BOARD_ITEMS_QUERY = `
query($project: ID!, $after: String) {
  node(id: $project) {
    ... on ProjectV2 {
      items(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isArchived
          status: fieldValueByName(name: "${STATUS_FIELD}") {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
          content {
            __typename
            ... on Issue { id state number repository { nameWithOwner } }
            ... on PullRequest { id state number repository { nameWithOwner } }
          }
        }
      }
    }
  }
}`;

const REPOS_QUERY = `
query($org: String!, $after: String) {
  organization(login: $org) {
    repositories(first: 100, after: $after, privacy: PUBLIC, isFork: false) {
      pageInfo { hasNextPage endCursor }
      nodes { nameWithOwner isArchived }
    }
  }
}`;

const REPO_ISSUES_QUERY = `
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, after: $after, states: OPEN) {
      pageInfo { hasNextPage endCursor }
      nodes { id number }
    }
  }
}`;

const REPO_PRS_QUERY = `
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, states: OPEN) {
      pageInfo { hasNextPage endCursor }
      nodes { id number author { __typename login } }
    }
  }
}`;

const ADD_ITEM = `
mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
}`;

const SET_STATUS = `
mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: {
    projectId: $project, itemId: $item, fieldId: $field,
    value: { singleSelectOptionId: $option }
  }) { projectV2Item { id } }
}`;

async function loadOpenItems(gql, org) {
  const repos = await paginate(gql, REPOS_QUERY, { org }, (d) => d.organization.repositories);
  const eligible = repos.filter((r) => !r.isArchived);
  console.log(`Eligible repos (public, not fork, not archived): ${eligible.length}`);

  const items = [];
  for (const repo of eligible) {
    const [owner, name] = repo.nameWithOwner.split("/");
    const issues = await paginate(gql, REPO_ISSUES_QUERY, { owner, name }, (d) => d.repository.issues);
    const prs = await paginate(gql, REPO_PRS_QUERY, { owner, name }, (d) => d.repository.pullRequests);
    for (const i of issues) {
      items.push({ id: i.id, kind: "Issue", author: null, label: `${repo.nameWithOwner}#${i.number}` });
    }
    for (const p of prs) {
      items.push({ id: p.id, kind: "PullRequest", author: p.author, label: `${repo.nameWithOwner}#${p.number}` });
    }
  }
  return items;
}

async function loadBoardItems(gql, projectId) {
  const nodes = await paginate(gql, BOARD_ITEMS_QUERY, { project: projectId }, (d) => d.node.items);
  return nodes
    .filter((n) => n.content?.__typename === "Issue" || n.content?.__typename === "PullRequest")
    .map((n) => ({
      itemId: n.id,
      archived: n.isArchived,
      contentId: n.content.id,
      state: n.content.state,
      status: n.status?.name ?? null,
      label: `${n.content.repository.nameWithOwner}#${n.content.number}`,
    }));
}

export async function main(env = process.env) {
  const token = env.PROJECT_BOARD_TOKEN;
  if (!token) {
    throw new Error("PROJECT_BOARD_TOKEN is not set. Add a classic PAT with the `project` and `public_repo` scopes as a repository secret.");
  }
  const org = env.BOARD_ORG || "skiptools";
  const number = Number(env.BOARD_PROJECT_NUMBER || 2);
  const dryRun = String(env.DRY_RUN).toLowerCase() === "true";
  const gql = makeClient(token);

  const { organization } = await gql(PROJECT_QUERY, { org, number });
  const project = organization?.projectV2;
  if (!project) throw new Error(`Project ${org}/${number} not found or not visible to this token.`);
  if (!project.field?.options) throw new Error(`Project has no single-select field named "${STATUS_FIELD}".`);

  const optionId = (name) => {
    const opt = project.field.options.find((o) => o.name.toLowerCase() === name.toLowerCase());
    if (!opt) throw new Error(`Status option "${name}" not found. Have: ${project.field.options.map((o) => o.name).join(", ")}`);
    return opt.id;
  };
  // Fail early if the board was renamed out from under us.
  [STATUS_NEW_ISSUE, STATUS_NEW_PR, STATUS_DONE].forEach(optionId);

  const [openItems, boardItems] = await Promise.all([loadOpenItems(gql, org), loadBoardItems(gql, project.id)]);
  console.log(`Open issues/PRs found: ${openItems.length}; items already on board: ${boardItems.length}`);

  const { add, setStatus } = plan(openItems, boardItems);
  console.log(`To add: ${add.length}; status changes on existing items: ${setStatus.length}${dryRun ? " (dry run)" : ""}`);

  const setItemStatus = (itemId, status) =>
    gql(SET_STATUS, { project: project.id, item: itemId, field: project.field.id, option: optionId(status) });

  for (const a of add) {
    console.log(`+ ${a.label} -> ${a.status}`);
    if (dryRun) continue;
    const data = await gql(ADD_ITEM, { project: project.id, content: a.contentId });
    await setItemStatus(data.addProjectV2ItemById.item.id, a.status);
    await sleep(300); // stay clear of the secondary rate limit on writes
  }
  for (const s of setStatus) {
    console.log(`~ ${s.label} -> ${s.status}`);
    if (dryRun) continue;
    await setItemStatus(s.itemId, s.status);
    await sleep(300);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
