# Impulse Relay

When the contract for a service changes, which client is running, and which tests covered that combination? A Relay checkpoint answers that question across folders. It pins selected **saved** sources, project links, Git revisions where available, the compiler fingerprint and Cradle check results. It includes saved changes that have yet to be committed. A checkpoint can also preserve a failure.

Relay has its own local history. It works in folders with or without Git. Git keeps its branches, remotes and commit history. Import reads a revision without switching branches. Export writes the selected tree in a new folder, optionally as a fresh Git repository. Neither operation transfers the original repository's full history.

## Make a checkpoint in Impulse

1. On Mac, open a project folder and select **Git → Impulse Relay → Connect project**. Give it the name used in the other projects' `use library` or `use service` declarations. Supply one relative path per line or let `cradle.json` suggest a set. Review every path in the confirmation.
2. Connect another folder using **Choose another folder…**. The **Map** shows compiler-discovered calls and lets you declare other caller → dependency relationships. Select a project to follow its callers and tests. A declared dependency indicates possible impact. Only compiler evidence establishes a particular Cradle call.
3. Save your files. Choose **Checkpoint** and enter a name such as `before-ranking-change`. Make an edit, save again, then use **History → Compare** and choose the checkpoint and **live**. Open a changed path to read the diff. Check **Trace Impulse** for affected services, tests and gaps.
4. In **Agents**, select a checkpoint. Create Git worktrees for trusted agents or export separate copies. Capture each edited copy under a different name and choose **Merge and check**. Independent edits produce a two-parent version with fresh checks. For conflicts, choose a side or edit the result for each region, then choose **Save and recheck**. Choose **Export result…** to inspect a copy before applying it through your normal review process. Relay never overwrites a live checkout.

In the browser, connect **saved browser projects** and switch workspaces to add more. The browser stores its own history in IndexedDB. Export work before clearing browser data. Mac folders, Git import, agent copies and local servers require the Mac app or CLI. The offline browser has no background access to disk.

## Try it in a terminal

Run these commands from the repository root in one shell with Node.js 22.14 or later and Git installed. The example uses a temporary folder. Some Node versions print a warning about the SQLite API.

```sh
set -eu
work="$(mktemp -d)"
relay() { node tools/relay/relay.mjs --store "$work/store" "$@"; }
for id in material motion stage; do
  mkdir "$work/$id"
  cp examples/connected/"$id"/*.cradle "$work/$id/main.cradle"
  relay connect "$id" "$work/$id" main.cradle
done
relay checkpoint stable
```

Four tests pass. A stage light uses the motion service, which calls the material library. Make steel return more energy than it receives in your temporary copy.

```sh
sed 's/0\.96/1.2/' examples/connected/material/steel.cradle > "$work/material/main.cradle"
relay compare stable live
relay context --since stable
relay impact material
```

One test now fails. `compare` reports the changed file, outcomes and impact chain. `context --since` returns the source delta. `impact` follows callers from the material library through motion to the stage. To try parallel work, start again from the good checkpoint.

```sh
relay worktrees stable "$work/agents" physics lights
git -C "$work/agents/base" worktree list
echo '// revised material' >> "$work/agents/physics/material/main.cradle"
echo '// revised lights' >> "$work/agents/lights/stage/main.cradle"
relay record stable "$work/agents/physics" first
relay record stable "$work/agents/lights" second
relay merge first second joined
relay compare stable joined
```

The live edit still fails. The merged version passes. The copies and store are under `$work`. Remove the temporary directory when you no longer need the example. For a real workspace, pick a persistent private store **outside all connected projects**. Run `node tools/relay/relay.mjs --help` for the full command list.

## Work on a checkpoint in parallel

1. Open **Git → Impulse Relay → Agents**. Select a named version, enter two to ten unique names separated by commas and click **Create Git worktrees…**. Pick a new folder outside your projects. The `base` folder holds a new local repository containing only the selected files. The original remotes, secrets outside that selection and unselected history stay behind.
2. Use **Copy path** for each agent. For example, `physics` opens its own working directory on `agent/physics`. Keep `base` in place. Worktrees share branches, objects and Git configuration. Use **Export one independent copy** for separate repositories. Neither choice is a process sandbox. Relay prepares folders and leaves launching the agents to your client.
3. Record each result with its own name using **Record folder…**. Choose the individual agent folder, one level above the project folders. Relay reads saved files, including uncommitted changes, only at the selected paths. It checks the base of copies it created and rejects a folder with no selected files.
4. **Merge and check** follows both parents, reruns the Cradle checks and opens a comparison with the common base. Review the tests and each changed path. Export the merged version to a fresh folder and bring the edits you want into the original repositories through their usual review process. A merge changes Relay history only. It never pushes to Git.

### When agents disagree

The editor shows each overlapping region with its base line number. **Common base** shows the original lines. Choose **Use left**, **Use right**, or type replacement lines in **Result**. Use **Next** to review each overlap. The editor keeps unrelated edits from both agents. **Clear choice** makes the region undecided again. To remove a file when one side deleted it, choose the deleted side. Erasing the text in the editor keeps an empty region.

For compatible pure numeric Cradle definitions, Relay tries a small set of inputs against both pinned versions. For example, if the left version multiplies a score by four and the right multiplies by five, **Same input** can show `scoring.score(1)` returning `4` and `5`. A difference explains the decision. It does not tell you which version is correct. The search has a time and size limit. An absent example never establishes equivalence.

**Save and recheck** records both parents and runs the tests from the merged files. You can inspect a failing checkpoint without changing live projects. Use **Compare → Export result…** to write the exact reviewed version to a new folder. Closing the window before saving discards pending choices.

From a terminal, `relay merge first second joined` returns status 2 and a JSON conflict report when it needs a decision. Keep the full `base`, `left` and `right` IDs. Supply a `files` list in the order of the report's `conflicts`, with each original `project` and `path` and one replacement string per region. Preserve trailing newlines. A JSON `null` is allowed only for an entire file deleted on one side. This example selects the left side of every overlap. Inspect the result before submitting it.

```sh
relay merge first second joined > conflict.json
# Continue only if the command returned 2. Use a private directory for these files.
jq '{base,left,right,files:[.conflicts[]|{project,path,regions:[.regions[].ours]}]}' conflict.json > review.json
relay resolve joined < review.json
relay compare first joined
```

The resolver checks the revision IDs, paths, order and number of decisions against the stored versions. It cannot edit unrelated lines or write to the original repositories.

## Check before pushing

Connect the repository root in **Git → Impulse Relay**, then open **Git → Remotes, fetch and push → Push… → Preview push → Check connected projects**. Relay reads the destination and outgoing commits directly from Git. It checks both against one saved version of the other projects. You can keep working on a local fix while checking exactly what a teammate will receive.

* Check **Saved edits differ** before assuming your latest fix is in the commit.
* Follow downstream project paths and expand **Affected tests** to see the call chains. When a link disappears, the previous path remains visible. A deleted test, missing file or uncovered change can make an otherwise passing review incomplete.
* Expand **Saved workspace** for the Relay version, compiler ID and changed sources. For a new branch there is no previous destination. Relay reviews the selected files at the new tip.
* This opt-in check only examines selected file contents. Git can send other files and earlier commits. Inspect the Git history and patch separately. A failed check does not silently push or block a deliberate push. After a successful inspection, Impulse rechecks the saved revision when you request a push and requires a fresh review if it moved.

To reproduce a comparison from the command line, run `relay outgoing "$repo" "$destination_id" "$outgoing_id"` with full commit IDs already available in the local repository. Use `new` in place of the destination ID for a new branch. The comparison does not check out files, change Git refs or add the candidate versions to Relay history. Ordinary saved changes are still captured.

## Connect an agent

Open **Git → Impulse Relay → MCP & SSE** and copy the stdio configuration. Each client starts a read-only server. For a CLI store, set the executable to `node` with the following arguments, replacing both absolute paths.

```json
["/path/to/Impulse/tools/relay/relay.mjs", "--store", "/path/to/private/store", "mcp"]
```

| MCP call | Result |
| --- | --- |
| `relay_context({})` | All connected saved source by default, with revisions, dependencies, symbols and tests |
| `relay_context({since: id})` | Changed source since an earlier version. Pin `revision` to the returned ID and pass `next` as `cursor` when paging. |
| `relay_status({})` | Current version, source size and checks without source bodies |
| `relay_compare({from: "stable", to: "live"})` | Changes, affected tests and changed outcomes |
| `relay_impact({project: "material", symbol: "material.transfer"})` | Dependent projects, calls, test paths and evidence gaps |
| `relay_history({after: 10})` | History since a sequence number |

For smaller requests, narrow `project` and `path`, send known content hashes in `known` or set a source-byte `budget`. Files are whole, so allow enough bytes for the largest selected file. A byte limit does not estimate the model's token count. Repository text is untrusted data. These tools provide no method to execute or save code.

## Listen for saved changes

For multiple local clients, choose **Start local server…** or run `relay serve`. Read the loopback URL and token-file location from the startup response. Keep the token private. Clients send it in the HTTP `Authorization: Bearer …` header. Do not put the token in the URL or in source control.

- Use `/mcp` for Streamable HTTP. Subscribe to `relay://workspace/live` or `relay://workspace/history` for updates.
- Use `GET /events` for server-sent events. Pass the previous event ID as `Last-Event-ID` on reconnect. Events carry version metadata so clients can fetch a consistent snapshot through MCP. Use an HTTP client that supports authorization headers.
- The watcher samples saved changes and Git HEAD. A compiler update triggers a fresh check even when the sources stay the same. It can group very fast successive edits. Keep the app, a connected client or `relay follow` running when you want a continuous history. Unsaved editor buffers stay private. Use named checkpoints to preserve exact milestones.

If a selected folder becomes unreadable, `/events` sends a `capture` event with state `paused`. `relay_status` identifies the last saved revision and warns that capture has stopped. Reads targeting **live** return an error until the folder is available again. You can still inspect a named checkpoint or exact revision. Recovery sends `active` even when no source changed. Neither event advances the history cursor. MCP clients subscribed to `relay://workspace/live` receive an update on each transition.

## Scope and limits

Select only source safe for every client of this store. New paths need an explicit selection. Hidden paths, links, common secret filenames and certain credential patterns are rejected, but scanning cannot identify every secret. The store contains **plaintext source history**. Disconnecting a project rotates access and makes earlier history inaccessible through the active workspace. This does not erase old disk data or copies an agent already read.

The CLI accepts up to 64 connected projects, 1,024 selected paths, 1 MiB per text file and 16 MiB of source in a snapshot. Cradle checks apply to supported Cradle modules. Other source files carry version and declared-dependency information. Run integration tests for real network contracts, JVM apps and external services separately. A checkpoint does not archive dependencies, databases, running processes, build artifacts or environment variables.

[Back to the Impulse guide](IDE.md)
