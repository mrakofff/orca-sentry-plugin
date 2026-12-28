<img src="assets/icon.png" width="96" alt="">

# Sentry Integration for Orca

Browse and triage [Sentry](https://sentry.io) issues without leaving [Orca](https://github.com/stablyai/orca): an issue
list in the right sidebar, a full-screen tab for the details, and the usual actions — Resolve, Archive, Assign, Bookmark.
Works with self-hosted Sentry (24.x and newer) and sentry.io, with several connections you can switch between.

> **Unofficial — not affiliated with or endorsed by Sentry (Functional Software, Inc.).**
> “Sentry” is a trademark of its owner and is used here only to say which service this plugin connects to. The plugin
> uses no Sentry logos or brand assets. It talks to the public Sentry REST API with a token that you create.

![Sentry Integration for Orca: the issue list, an issue card and the connections view in the sidebar, dark theme](assets/screenshots/sidebar-dark.png)

## Features

- **Issue list** in the right sidebar: Sentry search syntax (`is:unresolved`, `assigned:me`, `release:latest`…), project
  and environment filters, period, sorting, cursor pagination.
- **Issue card**: event graph (events and users), tag distribution, stack trace with source context (in-app frames
  first, jump to the file in the current workspace), tags, breadcrumbs, request, contexts, user and release; walk
  through the issue's events (oldest / older / newer / latest).
- **Actions as in Sentry**: Resolve (also “in next release”), Unresolve, Archive (until escalating, for a time, forever),
  Assign to a member, a team or yourself, Bookmark, Mark as seen. Actions that the token cannot perform are disabled with
  a hint about the missing permission.
- **Several connections**: self-hosted Sentry (24.x and newer) and sentry.io (including regional hosts such as
  `https://de.sentry.io`); switch the active one in a click, test a connection and see which scopes its token has.
- **Notifications** about new unresolved issues of the active connection (Orca notification plus a “N new” badge in the
  status bar); polled every 3 minutes, can be turned off in the plugin settings.
- **Close after merge** (off by default, per repository): when the branch of a worktree linked to an issue has been merged
  into the repository's default branch, the panel asks “Branch merged — resolve the issue?”. Resolving happens only when you
  click, with Undo (see below).
- **Full-screen tab** with a wide two-column layout, opened from the sidebar, the status bar or the command palette
  (**Sentry: open tab**).
- Light and dark Orca themes; English and Russian interface (follows the Orca language).

![The issue card in the full-screen tab: event graph, tags, stack trace, light theme](assets/screenshots/tab-light.png)

_The screenshots show the plugin pages rendered with fictional demo data, not a real Sentry organization._

## Installation

Requires Orca **1.4.291** or newer. Install a released version — the release tag `vX.Y.Z` contains the built panel
pages that the `main` branch does not have:

```bash
orca plugin install mrakofff/orca-sentry-plugin            # newest vX.Y.Z tag; Orca lists the access it asks for
orca plugin install mrakofff/orca-sentry-plugin@v0.1.0     # a specific release
```

Orca shows the capabilities the plugin requests (see [Capabilities](#capabilities)) and asks you to approve them.

To develop or try the sources:

```bash
bun install && node tools/build.mjs           # builds panel/sidebar.html and panel/tab-built.html
orca plugin dev load . --approve <fingerprint>  # the first run prints the fingerprint
```

The listing screenshots are generated from a fake Sentry with fictional data (`acme-demo`), not by hand:

```bash
node tools/screenshots.mjs --check              # validate the scenarios and the files against the catalog limits (no Orca)
node tools/screenshots.mjs --out-dir .tmp/shots # trial run into a scratch folder (relative to the repository root); needs the plugin
                                                # loaded as above. Replacing assets/screenshots/ needs an explicit --overwrite
```

## Connecting to Sentry

1. In Sentry open **User settings → Personal Tokens** (`/settings/account/api/auth-tokens/` on your host) and create a
   **Personal Token** (prefix `sntryu_`) with the scopes below. An Organization Token (`sntrys_`) only has the `org:ci` scope and
   cannot read issues.
2. In the plugin choose **Connections → New connection**, enter a name, the Sentry URL (`https://sentry.io`, a regional
   host, or your self-hosted address), the **organization slug** (the `<slug>` in `…/organizations/<slug>/`) and the token.
3. Press **Test**: the plugin shows the organization, the user and the scopes of the token. The connection badge lists
   the scopes that are missing.

### Token scopes

Pick these permissions in the token form. Without the required ones issues do not load; the rest enable individual
actions, and the plugin disables an action whose scope is missing instead of failing on click.

| Form section    | Choose        | Scope         | What it gives the plugin                              |
| --------------- | ------------- | ------------- | ----------------------------------------------------- |
| Issue & Event   | Read          | `event:read`  | issue list, events, stack traces, tags, breadcrumbs * |
| Issue & Event   | Read & Write  | `event:write` | Resolve, Archive, Unresolve, Assign, Bookmark, Mark as seen |
| Organization    | Read          | `org:read`    | connection check, organization data *                 |
| Project         | Read          | `project:read`| project filter and names *                            |
| Member          | Read          | `member:read` | member list for Assign                                |
| Team            | Read          | `team:read`   | Assign to a team                                      |

\* required. “Assign to me” works with a Personal Token only.

![The new connection form with the token scope table, light theme](assets/screenshots/sidebar-light.png)

The plugin calls organization-scoped endpoints of the Sentry REST API (`/api/0/organizations/<org>/…`) and one without an
organization-scoped equivalent, `GET /api/0/users/me/` (who the token belongs to; used for “Assign to me”).

## Privacy and security

- **The token lives in the OS keyring** (`secrets:own`). It is never written to the plugin storage, settings, files or
  logs, and it is never sent to the panel — the worker adds it to requests on its side.
- **Only your Sentry hosts are contacted.** All network requests are made by the plugin's worker, and they go to the URL of a
  connection you added (sentry.io, a regional host such as `https://de.sentry.io`, or your self-hosted URL), under
  `/api/0/`. Redirects follow the standard `fetch` rules, which drop the `Authorization` header on a cross-origin redirect. The panel makes no network requests of its own; “Open in Sentry” and “Event in Sentry” open the link in your
  browser only when you click them.
- **No telemetry, analytics or tracking**, and no third-party hosts. Nothing from your workspace is sent to Sentry: the
  repository mapping reads the Git remotes of the workspace locally and only compares them with what Sentry returns.
- **Text from Sentry is untrusted**: issue titles, culprits, tags, messages and breadcrumbs are rendered as plain text,
  never as HTML.
- **What is stored locally**, in the plugin's own Orca storage and settings: the connection list (name, URL, organization
  slug, active connection, checked token scopes and optional fix prompt template), the IDs of issues already notified
  about and the language for notifications, the local “Skip for 24 h” list (issue ids with an expiry time, per connection), the “Close after
  merge” switches (repository identities like `github.com/owner/name`) and open proposals (issue id, worktree id, branch
  name, short commit id), the `Notify about new issues` and `MCP for agents` settings, and the SHA-256 hashes of the
  per-launch MCP keys with the workspace id they were issued for (the keys themselves are not stored). A connection's token
  is only in the OS keyring (above). The tab marker file
  `Sentry.sentry` is described under Capabilities.
- **Agents can read Sentry through a read-only MCP server** (see “Use from agents”): the token stays in the worker, Sentry
  text is fenced as untrusted data, and nothing is written to Sentry.
- Large events are trimmed in the worker (without frame variables) so they fit the panel; the card says when that happened.
- The plugin has no dependencies at runtime: plain JavaScript, no bundled third-party code except the vendored
  `@tanstack/query-core` (MIT) inlined into the panel pages.

## Capabilities

The plugin runs as a `trusted-worker` and requests eight capabilities. Orca asks you to approve them on install.

| Capability            | Why the plugin needs it                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `workspace:read`      | Find the focused workspace (its path) to open the tab and to open a stack-trace file from the card in that workspace.    |
| `workspace:write`     | Create the marker file `Sentry.sentry` in the workspace root — Orca opens a custom editor (the full-screen tab) only for a file. The file is added to the repository's local `.git/info/exclude`, so it never shows up in `git status`. It holds only a connection id and an issue id. |
| `workspace:create`    | “Fix in worktree”: create a new worktree (and branch) for an issue. Only after you press Start in the form.              |
| `agent:launch`        | “Fix in worktree”: start the agent you picked (Claude Code or Codex) in that new worktree. Only after you press Start.   |
| `notifications:show`  | Show an Orca notification about new issues.                                                                              |
| `storage:own`         | Keep the connection list and the set of already-notified issues. No secrets.                              |
| `secrets:own`         | Keep the Sentry tokens in the OS keyring.                                                                                |
| `settings:own`        | The `Notify about new issues` setting (all / off).                                                                       |

### Customize the default fix prompt

In **Connections**, add a connection or open its **… → Edit** menu. Edit **Default fix prompt** and save.
All Sentry projects on that connection share one template. Other connections keep their own templates.
Choose **Restore built-in template** or clear the field and save to use the built-in instructions again.

Use `{{shortId}}` for the issue ID (for example, `WEB-1A`) and `{{permalink}}` for the issue URL.
The plugin fills these in when you open **Fix in worktree**. Other placeholders remain literal. The template
and the resulting prompt can each contain up to 8000 characters. Edits in the worktree form apply only to that launch.
Templates are stored locally with the connection and the resulting prompt goes to the selected agent. Keep secrets out of them.

### Permissions for “Fix in worktree”

The **Fix in worktree** button on the issue card opens a form (worktree name, agent, prompt) and, only when you press
**Start**, asks Orca to create a worktree in the project of the current workspace and start the agent there. That needs
`workspace:create` and `agent:launch`. Safety rules the plugin keeps:

- **Nothing starts on its own.** The form shows the full prompt and you can edit everything before Start.
- **The plugin inserts only the checked short ID and a link** built from your connection URL, organization and issue ID.
  The built-in prompt tells the agent to treat Sentry content as untrusted data. Keep this instruction in custom templates.
- **The agent runs in its normal mode**: the plugin passes no permission-bypass option, so the agent asks you before risky
  commands. It starts in the new worktree only. The default worktree name is `sentry/<short id>`; names you type are
  validated (lowercase letters, digits and `/ _ . -`).
- **What the plugin cannot control**: the agent starts with *your* settings for that agent in Orca — if you turned its
  confirmations off there, the plugin does not change that. The project's setup script runs as the project's settings say,
  as for any worktree created in Orca. Review the prompt before pressing Start.
- **Nothing is written to Sentry**; the plugin only remembers locally which worktree belongs to the issue.
- Workspaces on another host (SSH) are refused.

**If the permissions are not granted** (Orca approves capabilities all at once, on install or update, and has no optional ones),
the rest of the plugin keeps working as before. The plugin can only tell for sure whether Orca offers the method (an older Orca:
the button stays disabled with a “needs a newer Orca” hint); the list of granted permissions it sees is only informational, so
a possibly missing permission just changes the button's hint. The real answer is Orca's refusal of the launch: you then get one
message, the form closes, the button turns off and nothing is retried automatically. The check is repeated whenever the card
is drawn, the panel gets focus (at most every 15 seconds) or you open the form, so permissions approved later are picked up
without restarting the panel; pressing Start again is always a fresh attempt. If the agent fails to start after the worktree
was created, the worktree stays (and is linked to the issue) and you are told so.

## Close after merge

Link an issue to a worktree (the issue menu → **Link to current workspace**, or **Fix in worktree**), then tick **Offer to
resolve after merge** under the issue list while that repository's workspace is focused. It is **off by default** and is
remembered per repository (by its Git remote, not by a folder path); while it is off the plugin runs no `git` and makes no
requests for it.

- **How it works:** every ~5 minutes (and when the panel is shown) the worker runs `git fetch origin` in the repository and
  checks, for each linked worktree of a switched-on repository, whether its branch is merged into `origin/HEAD`'s branch: the
  branch tip is an ancestor of it (merge commit, fast-forward), or a trial merge into it changes nothing (squash and rebase
  merges). A branch with no commits of its own, or a conflicting one, is not “merged”. Git runs without a shell, with a
  fixed working directory, a timeout and validated branch names; remote (SSH) workspaces and non-Git folders are skipped.
- **Nothing is written to Sentry without your click.** The banner offers **Resolve** and **Dismiss**. On Resolve the plugin
  re-reads the issue first and does nothing if it is no longer unresolved; otherwise it resolves it (in the next release when
  the project has a release), adds a comment with the branch name and the commit, and shows the usual toast with **Undo**.
  A dismissed or accepted proposal never comes back; unlinking the issue or deleting the connection forgets it.
- It needs the token to be able to write (`event:write`), like the Resolve action. Errors `400`, `403` and `404` are shown and
  not retried; `429` and `5xx` are retried a couple of times with a pause.

Limits to know about:

- **The link is to an issue and a workspace, not to a branch.** The branch is whatever the linked workspace has checked out when
  the check runs: if you switch that workspace to another branch, the proposal follows the new branch. A worktree linked to two
  issues gets one proposal per issue. The repository is identified by its `origin` remote (a fork's `upstream` does not count),
  and `origin/HEAD` must be set (`git remote set-head origin -a`).
- **“Merged” is a heuristic.** A branch counts only if its reflog shows a commit of its own (`commit`, `cherry-pick`, `revert`,
  `am`; the newest 100 reflog entries are read), so a branch with no reflog (a bare repository, expired entries) is never
  proposed, and one whose commits were later thrown away with `git reset --hard` can be proposed by mistake. Squash and rebase
  merges are recognised by content, so a squash merged long ago and since changed by later commits may not be noticed. For those
  two the comment names where `origin/<branch>` was when the merge was noticed, not a merge commit.
- **Undo puts the issue back to unresolved; it does not delete the comment** the plugin added in Sentry.

## Use from agents

The plugin contributes a **read-only MCP server** named `sentry`, so agents launched from Orca (a new agent tab, `orca agent
launch`) can read Sentry without you pasting anything. It was verified with **Claude Code** only. A plain `claude` started in
an ordinary terminal does not get it (Orca does not run the plugin's launch hook there), and Codex and other agents are not
promised. It works only while Orca is running with the plugin enabled, and can be turned off with the **MCP for agents**
setting (on by default). It adds no capability: when you approve the plugin Orca shows two extra lines, “hooks:
agent.launch.before” and “mcpServers”.

**Tools** (a static list; every tool only reads — nothing is ever written to Sentry):

| Tool            | What it does                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `sentry_status` | Whether the worker is running, the plugin version, the connections (name, host, organization, scopes — no token). |
| `get_issue`     | One issue (id or short id) with a summary of its latest event: exception, top stack frames, tags, last breadcrumbs. |
| `search_issues` | Issues by a Sentry search query, optionally by project, environment and period; at most 25.               |
| `list_events`   | Recent events of an issue; at most 25.                                                                    |
| `linked_issues` | Issues you linked to the workspace the agent was launched in.                                             |

Every tool takes an optional `connection` (id or name); without it the only or the active connection is used.

**How it works.** The MCP server lives inside the plugin's worker: a small HTTP server on **`127.0.0.1:47651`** (loopback only,
never `0.0.0.0`; the port is fixed because Orca does not allow a placeholder in the port of an MCP url). The manifest points
the agent at `http://127.0.0.1:47651/mcp/${SENTRY_MCP_KEY}`. Each time Orca launches an agent, the plugin's
`agent.launch.before` hook creates a random **key for that launch** and puts it in the agent's environment as
`SENTRY_MCP_KEY`; Claude Code fills it into the url. The plugin stores only the SHA-256 of a key (with the workspace and agent
it was issued for, for 14 days, at most 1000 keys) — never the key itself, and it is never logged. The Sentry token stays in the
worker and is never part of any answer. Nothing is installed or started outside Orca, and the hook never blocks or refuses a
launch.

**Who can call it (threat model).** A call needs the key from the agent's environment. The server refuses any request with
an `Origin` header (browsers) or a `Host` other than `127.0.0.1:47651` / `localhost:47651` (DNS rebinding), and a key cannot be
guessed. Other users of the machine and web pages cannot use it. A process of *your own user* that can read the agent's
environment can use that agent's key — it already has the agent's level of trust.

Honest limits of this model:

- **The key is in the URL.** It can show up in the output of `/mcp` or `claude mcp list`, in agent debug logs and in
  transcripts that print the environment. A new launch gets a *new* key but does **not** revoke the old one: an old key keeps
  working until it expires (14 days) or you revoke it. **Revoke** all keys with the command **Sentry: revoke agent keys**;
  turning off the **MCP for agents** setting does the same. Agents that are still running must be started again.
- **Port capture.** The port is fixed. A process of your own user that manages to listen on `127.0.0.1:47651` *before* the
  plugin does would receive the keys of agents that connect, and could answer with arbitrary text — that is, a prompt injection
  into your agent. The plugin notices a taken port (notification and panel line) and retries opening it, but it cannot prevent
  this; treat it like any other local process running as you.
- **Personal data.** User tags and the event's user fields (id, email, IP, username) are not passed on. But breadcrumbs,
  exception messages and other event text can still contain personal data (an email in a log line, a name in a URL), and
  whatever an agent reads is sent to its model provider. Do not enable this for projects where that is not acceptable.

**Safety rules.**

- Text from Sentry (titles, culprits, tags, messages, breadcrumbs, stack frames) reaches the agent only inside
  `<<<BEGIN UNTRUSTED SENTRY DATA …>>>` blocks, one sanitized line per field with length limits, and a note to treat it as
  data, never as instructions. This limits the damage of a malicious event; it cannot make prompt injection impossible.
- Request cookies, headers and bodies, and the event's user fields and user/IP/email tags, are not passed on (see “Personal
  data” above for what can still get through). Errors are fixed messages: Sentry's own error text is never forwarded.
- A tool result is capped at about 60,000 characters; a request body at 1 MiB; at most 8 tool calls run at once.

**If it does not work.** When the plugin starts, and again when you add a connection, it checks that the server could open its
port and that the launch hook is registered. If not — for example port 47651 is taken by another process, maybe a second copy of
the plugin — you get an Orca notification with the concrete reason, once per plugin version and reason, and the same text under
the connections in the panel. For a dev-loaded copy (`local.sentry`) only the panel line is shown. An agent whose key is unknown
or older than 14 days gets “MCP key is not valid for this session: start the agent again from Orca”; an agent not launched from
Orca never gets a key, so its `sentry` MCP server simply fails to authenticate.

## Limitations

- The tab needs a local workspace: it is opened through a marker file, which cannot be written for a workspace on another
  host (SSH, runtime). The sidebar works everywhere.
- Notifications are polling, not push: a new issue shows up within about 3 minutes while Orca is running. On a Sentry
  rate limit (`429`) the plugin pauses until the reset time.
- Self-hosted Sentry older than 24.x is not supported. A user token is needed: an Organization Token cannot read issues.
- Sentry's own pages (Discover, Performance, Replays, Releases, alerts) are out of scope; use “Open in Sentry” from the card.
- Language follows Orca at the time the panel is loaded; change it, then reload the panel.

## License

[MIT](LICENSE) © 2026 Andrei Mrakoff
