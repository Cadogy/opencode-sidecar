# Changelog

## 0.2.8 (2026-12-23)

- **The count on Sidecar's icon goes away once you answer.** It stayed after the last question or permission request was answered, because VS Code ignores the usual way to clear it. It also updates as soon as you answer, not with the agent's next step.

## 0.2.7 (2026-12-22)

- **A reply that keeps hitting the output limit is no longer reported as a full context window.** When a model's replies were cut off at its output limit three times in a row, OpenCode stopped and Sidecar said the conversation was too long for the context window, although it was not full. It now says what happened: ask for smaller pieces of work, or use a model that allows longer replies. ([#9](https://github.com/Cadogy/opencode-sidecar/issues/9))

## 0.2.6 (2026-12-21)

Safer permission requests, and fixes from a review of the whole extension.

**Permissions**

- **Typing can no longer answer a permission request.** A request that appeared while you were typing took the message box's place with **Yes** focused, so the next Space, Enter or `1` allowed it, and pressing `1` twice also allowed the next request. A request now takes keys only after a short pause, ignores a click right as it appears, and what you type meanwhile goes to your draft.
- **Long commands can be read before you allow them.** They ran off the top of the panel; now the request scrolls under its title, and a cut-off command says how long it is.
- **No** and **Escape** send what you typed in **Tell the agent what to do instead**; it was thrown away.
- **Auto blocks more spellings of destructive commands**: `rm -r -f`, `rm -Recurse -Force`, `sudo rm -rf`, `rmdir /q /s`, `git reset -q --hard`, `git -C … push --force`, `git push origin +main` and others. Patterns cannot cover every way to write a command, so it now says "common destructive commands". Sessions already in Auto get the new list when you pick Auto again or switch the agent.
- **The permission rules editor** no longer replaces the wrong rule after one was removed, or drops one added quickly after another, and it says what is missing when it cannot save. The approval menu's **Pick a mode for** (this session or this folder) sits above the modes.

**Budget Guard and tasks**

- **The budget survives a reconnect.** The count started again from 0 after the connection dropped or with **Load earlier messages**, and the task could then end at the agent's own step limit again. **Continue once** and **Retry** stay too.
- **Subagents count toward the cost limit**, and are stopped with the task. Their steps do not count.
- **Slash commands** such as `/review` also continue past the agent's own step limit.
- A task that finished on its last allowed step is no longer reported as stopped by the budget.
- **Retry** repeats what failed, also a command, and never a message that is still waiting. **Stop** works right after sending. No "seems stuck" card while a subagent runs a long build.

**Questions and answers**

- **Submit answers sends what you typed.** After typing an answer the button lit up but did nothing, and an optional text answer was sent empty. **Enter** submits or goes to the next question, and questions with several choices offer **Other** too.
- **Copy, Insert and links work while a reply is still streaming.** Selecting text in an output or a prompt no longer opens or folds it.
- **Code in numbered lists** shows whole, also with blank lines or tabs. `C#` headings, `x ** 2`, `<br>`, task boxes and links such as `main.ts:10` show as they should.
- **Send feedback** on a plan includes the comment you are still writing, and **Steer…** on the stuck card no longer selects your own draft.
- A scrolled-up chat keeps its place after a reconnect.

**Messages and sessions**

- **A message that could not be sent goes back to the message box**, also `/commands` and `!commands`, instead of being lost.
- Switching the session or folder while a message is being sent or a session loads no longer mixes the two.
- `!commands` longer than 15 seconds no longer show an error while they run.
- When OpenCode stops, the panel offers **Start OpenCode** instead of "Connecting…" forever, and follows a server that moved.
- A prompt recalled with **↑** keeps its `@` mentions, and the arrow keys stay with the history. Copied spreadsheet cells paste as text, not as a picture.
- Clicking away from a session rename saves it, and titles stay as you typed them. **Escape** closes History and Bookmarks before it stops the agent.
- **Enter** in an empty search picks nothing (in the model menu it keeps the model in use).
- The agent form asks before throwing away what you typed, and confirmations of something destructive start on **Cancel**.
- `/compact` and `/export` are never sent to the model as a message.

**Reviewing changes**

- **Long sessions are reviewed whole.** With more than 400 messages, files changed earlier were missing from the review and their Keep and Undo decisions were lost.
- **Undo all leaves your own files alone.** A file you made or changed between prompts was undone (or deleted) as the agent's; it is now marked as changed outside the agent's steps.
- Undo works on the first line of files with a UTF-8 byte order mark, puts back line endings the agent changed, and restores deleted files exactly.
- Agent files and AGENTS.md that are not UTF-8 are left alone with a message instead of being damaged. A comment inside an agent's rule list no longer keeps an old rule in force.
- **Write commit message** leaves out the diff of files that look sensitive, such as `.env`.
- **Attach file** skips `node_modules` and your excluded folders, and says when its list is cut.

## 0.2.5 (2026-12-21)

- **Budget Guard's step limit is the one that counts.** With a `steps` limit on the agent in OpenCode's config, a task ended there (after 30 steps, say) even with Budget Guard at 500 or off. Sidecar now continues the task until Budget Guard's own limit, or with no step limit when it is off, counting all of it as one task, and a line in the chat says so. It continues only runs you started in the open session. `opencodeSidecar.budget.continuePastAgentSteps` turns it off; the line then says why the agent stopped.

## 0.2.4 (2026-12-21)

- **Sending a message no longer jumps up the chat.** After a long answer, sending the next message could leave the chat scrolled far up with **Jump to latest** showing, and the reply streamed out of view. The chat now stays at the end until you scroll up yourself.
- **Scrolling up during a fast reply works at once.** Small trackpad steps were pulled back to the end by the next words; now any scroll up stops following, and scrolling back down to the end (or **Jump to latest**) follows again. Thanks to [@hussain](https://github.com/hussain) of ACP Patchbay for sharing their notes on this. ([#8](https://github.com/Cadogy/opencode-sidecar/issues/8))

## 0.2.3 (2026-12-21)

- **Menus stay on the message box while you search.** Searching the model or `/` menu shrank it from the bottom, leaving it floating in the middle of the panel; it now keeps its place and size, with the variant, Budget Guard and **Manage providers…** always in reach, and says **No matches** when nothing fits. Menus open above the workspace changes line instead of over it. Enter on an empty model search keeps the model in use instead of switching to the first favorite, and Tab closes the menu.

## 0.2.2 (2026-12-04)

- **Starred models are saved.** In 0.2.1 a star in the model menu lit up but was never stored, so the model was unstarred and **Favorites** missing the next time the menu opened. Stars now stay, across restarts and with Settings Sync. ([#5](https://github.com/Cadogy/opencode-sidecar/issues/5))

## 0.2.1 (2026-12-03)

Plan review with comments, model search and favorites, and a password for a remote OpenCode server.

- **Review a plan before it is built.** Select a passage of a Plan agent's answer and click **Comment**, or comment on the whole plan from the speech bubble under it. Commented passages stay highlighted with your notes under the plan (edit or delete them), and **Send feedback** in the bar above the message box sends every comment as one message, each passage quoted above its note, plus anything typed in the box, asking the agent to revise the plan without implementing it yet. Comments are kept per session until sent or discarded. ([#4](https://github.com/Cadogy/opencode-sidecar/issues/4))
- **Search and star models.** The model menu has a search field matching names, providers and ids (every word, in any order), and a star on each row: starred models sit under **Favorites** at the top, kept across restarts and synced with Settings Sync. Arrow Down from the empty search goes to the model in use; Arrow Right reaches a row's star. ([#5](https://github.com/Cadogy/opencode-sidecar/issues/5))
- **A password for a remote OpenCode server.** **Sidecar: Set Server Password…** stores the password of the server in `opencodeSidecar.serverUrl` (OpenCode's `OPENCODE_SERVER_PASSWORD`) in VS Code's secret storage for that server's address only, and sends it as HTTP Basic auth like OpenCode's own clients. When the server answers that it needs a password, the setup screen says so and offers **Set password…**; a wrong one reads "rejected the password". **Sidecar: Forget Server Password** removes it, `opencodeSidecar.serverUsername` changes the username for a proxy that expects another, `OPENCODE_PASSWORD` is read like `OPENCODE_SERVER_PASSWORD`, and Sign in passes the password on to OpenCode's CLI. ([#6](https://github.com/Cadogy/opencode-sidecar/issues/6))

## 0.2.0 (2026-11-27)

Review the agent's changes hunk by hunk, approval modes, several sessions at once, side questions, goals, and panels for providers, agents, MCP servers and project instructions.

**Review and approvals**

- **Review the agent's changes hunk by hunk.** Each change the agent made shows **Keep | Undo** above it in the editor, with **Keep file | Undo file** at the top and shading on what is left to review. **Undo** puts back exactly that change with an ordinary editor edit (Ctrl+Z restores it), also after you edited other parts of the file; a change you edited since says _You edited this since — compare_ instead of guessing, and your own changes are never touched. New files are deleted after asking, deleted ones restored; binary, incomplete and very large files are reviewed as a whole.
- **Review all.** The agent changes strip's **Review all** (with the count left) and **Sidecar: Review Agent Changes** list every file with its changes to review, kept and undone, with **Keep all** and **Undo all** (both ask first), **Next change** and **Open all diffs**. Each file row shows what is left. **Alt+]** / **Alt+[** go to the next and previous change while a review is active, leaving the keys to inline suggestions while one shows.
- **Decisions that stay.** Keep and Undo are saved per session and change in the workspace, so switching sessions, reloading the window or restarting VS Code keeps them; changes the agent later rewrote are dropped, and a new edit to a reviewed file adds only the new changes.
- **Stage kept changes.** Stages exactly the hunks you kept with `git apply --cached` (VS Code's Git API cannot stage part of a file), against the staged version, with CRLF files, autocrlf and Windows paths handled; a hunk the staged version already has or that differs there is reported, not forced.
- **Rewind says what it reverts.** _Rewind conversation and code_ lists the files that revert, from the agent's step snapshots, and warns when shell commands ran since, which files no edit tool reported, and which changed files stay (commands run with `!` and edits between prompts are not part of any step, so OpenCode does not revert them).
- **Approval modes: Ask, Balanced and Auto.** A badge in the header shows the open session's mode as OpenCode reports it (just a shield until you pick one) and opens a menu to switch, with what each mode does. Ask asks before every edit, command and web request; Balanced lets reads, searches and edits in the folder run and asks for commands, the web and files outside the folder; Auto lets everything run except destructive commands (`rm -rf`, force pushes, `git reset --hard`, `Remove-Item -Recurse`, `rmdir /s` and the like), and asks once before switching, with _Don't ask again_. Apply a mode to this session or to the folder (new sessions start in it). Modes are OpenCode's own session rules, fitted to the agent so Plan still never edits; rules changed in OpenCode's terminal UI or another window show on the badge. OpenCode's config is never changed.
- **A permission rules editor.** **Permission rules…** lists the session's rules (the mode's, and your own to add, edit or remove as action, pattern and Allow, Ask or Deny) and the folder's always-allowed rules, which you can now edit as well as remove. It replaces **Always-allowed actions…**.
- **Always allow commands like this…** in a permission request suggests a pattern you can edit before saving (`npm test -- --grep foo` becomes `npm test *`; PowerShell and Windows commands too), says whether it covers the request, and saves it for this session or the folder, so near-identical commands stop asking. Sensitive-path warnings stay on the request.

**Sessions**

- **Session strip: watch several sessions at once.** The sessions you opened lately in the folder, and any that are working or waiting for you, sit as tabs under the header, each with a status dot: working, waiting for your answer, finished or failed since you last looked. Click to switch, or use the arrow keys (the strip is one Tab stop); × only takes a session off the strip. It shows once two or more sessions are on it, remembers its tabs per folder, and `opencodeSidecar.sessionStrip` hides it.
- **Notifications for sessions you're not looking at.** When one finishes, fails or asks for a permission or an answer, a notification says so (following your notification settings, even while the chat is on screen) with **Open** to switch to it. The count on Sidecar's icon and the Status Bar include its waiting requests. Side questions and subagents are never notified on their own, and reconnecting or reopening never repeats a notice.
- **Ask aside with `/btw`.** Ask a quick question while the agent works, without derailing it or adding to its context. It runs in a hidden copy of the session with the Plan agent and streams into a card above the chat; follow up in the same side thread, **Add to session** to queue the answer into the session you asked from (if it was deleted meanwhile, the card says so), or **Close** to delete the copy. The card folds to one line, by hand or once the answer is done and you go on in the session. Copies never appear in History and are cleaned up if VS Code closes with one open. Also in the `/` list and palette (**Ask aside…**).
- **A header for the session's goal.** With `/goal` running, one line above the conversation shows the objective and how it stands (in progress, achieved or stopped), read from OpenCode's goal plugin and kept up to date by its events, also for a goal set in another client. Click it for OpenCode's reason, the round, **Rounds** (jumps through the goal's notices), **Pause** / **Resume** / **End goal** (OpenCode's own `/goal` command; ending asks first) and **Clear** for an achieved goal.
- **Says when the agent seems stuck.** The same tool call with the same input and result three times in a row, two calls taking turns, or a running task that sends nothing for 3 minutes (`opencodeSidecar.stuckMinutes`; not while a shell command runs or a request waits for you) brings up a card in the timeline naming the call, with **Stop**, **Steer…** (the message box in steer mode with a suggested message) and **Dismiss**. It never stops the agent by itself and goes away once the agent moves on. Re-reading files that changed, reading different files and polling a background job do not count. A subagent shows it on its row. `opencodeSidecar.stuckDetection` turns it off.
- **Long conversations stay fast.** A 2,000-entry session with large diffs and outputs drew its first screen in about 16 s and now in about 0.4 s: the newest turns show at once and older ones are built in the background (Find, bookmarks and Rounds build the rest first), turns out of view skip layout, and a large output or diff keeps only the lines that show, with **Show all N lines** to see the rest in place. 2,000 streamed words took 3 s with dozens of frames blocked up to 150 ms; now about 0.3 s with none over 50 ms. Find no longer slows the page while it has thousands of matches.
- **Long and damaged sessions open safely.** A session opens with its newest 400 messages, with **Load earlier messages** above them (400 more at a time, up to 2,000, keeping your place); a 1,200-message session opens in about 0.2 s. A stored message Sidecar cannot read, or an entry the chat cannot draw, becomes one row, _This part couldn't be shown — Open raw JSON_, logged in the output, and the rest of the session shows. When OpenCode cannot return a session's messages, the session stays open read-only with the reason and **Retry** instead of a blank panel.
- **Long pastes become a chip.** Pasting more than 8 lines or 800 characters of text into the message box no longer floods it: you get **Pasted text #1 · 120 lines · ~3.1k tokens**, with `[Pasted text #1]` where you pasted. Open the chip to read the text, use the pencil to put it back in the box, or × to remove it. The text is sent exactly as pasted, in its place, also when you steer or queue; the prompt in the chat shows it folded, and ↑ brings it back as a chip. Short pastes and pasted images work as before.
- **More of the TUI's commands in the `/` list.** OpenCode's server doesn't list the terminal UI's own commands, so `/models`, `/new`, `/sessions` and `/export` were missing; picking one, or typing it and pressing Enter, opens the model menu, starts a session, opens History or exports the session. `/agents`, `/providers`, `/mcp` and `/permissions` open Sidecar's panels. An OpenCode command of the same name still wins. A new session's page points to **/** for commands and settings and **@** for mentions. ([#1](https://github.com/Cadogy/opencode-sidecar/issues/1#issuecomment-7212265904))
- **More room for the conversation when much is open.** The aside card, the goal header and the agent changes strip take one line each (**Commit message** becomes an icon in a narrow panel, and the workspace line sits in the strip's opened list), so with everything open a 760 px tall panel shows about 320 px of conversation instead of 120 to 230.

**Usage and providers**

- **What a session costs, by model and by agent.** The usage menu (click the context ring) adds tables of the session's cost, steps and tokens by model and by agent, with subagents nested under the agent that started them and their own subagents' costs added ("$0.01 ($0.03)"). A free model shows $0.00 and a step with no reported cost shows —; cost OpenCode spent on titles and compaction is named, and today's cost in the project is underneath.
- **What fills the context.** The same menu splits the context in use into your messages, replies and thinking, tool calls and results, attached files and the summary of earlier messages, estimated from their text, and shows the rest of OpenCode's total as the system prompt, tools and instructions, which OpenCode adds but does not list.
- **Tokens a second, and the model per turn.** While a reply streams, the Working line shows an estimate of its speed. Each turn ends with a quiet line naming the model it ran on, its steps, tokens, speed and cost.
- **OpenCode Go and Console limits.** When OpenCode is signed in to an OpenCode workspace, the usage menu shows its Go allowance (rolling, weekly, monthly) and budgets as meters with when each resets, and a warning chip appears beside the ring once one is 80% used. Nothing is shown when OpenCode reports no limits.
- **A Providers panel.** **Providers…** in the `/` menu, **Manage providers…** under the model list and the setup card's provider buttons open one place for model providers: each connected one with its state (connected, needs sign-in, or the last error in plain English), how it is connected (OAuth, API key, an environment variable or OpenCode's config, never the secret) and its model count. **Connect** searches every provider OpenCode knows (over 300); **Sign in again** runs OpenCode's own sign-in again (the browser page OpenCode returns, a masked key box whose key goes straight to OpenCode, or OpenCode's terminal flow); **Disconnect** asks first and removes the stored sign-in; **Reload config** has OpenCode read its config again after you edit it. MCP sign-ins, which OpenCode lists among its integrations, are left to the MCP panel.
- **Error cards that say what to do.** When a run fails because the provider rejected the key, a sign-in expired, the model is gone or the provider is not set up, the card offers **Sign in to _Provider_ again** and **Choose another model** instead of only explaining. OpenCode's error tags (`provider.auth`, `provider.no-route`, `provider.free-limit`, …) decide, so it also works when providers word their errors differently.
- **Sidecar: Check OpenCode Setup.** One Markdown report, with **Copy Report**: whether `opencode` is found and its version, the background service (registered, reachable, the same process, the same version), sign-in, whether the default model is offered, providers that need a sign-in or failed, and on Windows whether `opencode` is on PATH and the folder's drive letter is sent the way OpenCode records it. A local server (Ollama, LM Studio) gets a warning when a model's context is below 16k tokens, where OpenCode's instructions and tools no longer fit, with how to raise it. Also in the `/` menu, the Providers panel and the setup card.

**Editor**

- **Fix with OpenCode.** Errors and warnings get **Fix with OpenCode** in the light bulb and in the Problems view's quick fixes, in every language. The problem lands in the message box as a chip (with _Fix these problems._ typed into an empty box): the file relative to the folder, line and column, severity, source and code such as `ts(2322)`, the message and the code around it. **Fix problems in this file** and **Fix all problems in the workspace** (in **+**, **/** and the palette) take a whole file's or the folder's problems, grouped by file, errors first and at most 50, saying so when there were more.
- **Follow the editor (opt-in).** `opencodeSidecar.autoContext`, off by default, keeps the active editor's selection, or its file, as a dashed _editor_ chip in the message box that follows you. It is sent only if the chip is still there when you send; remove it to leave it out. Other open tabs are never included.
- **Write commit message with OpenCode.** In the Source Control title bar and the agent changes strip: a message for the staged changes (or the agent's, when nothing is staged) in your repository's style, written into the Git commit box with the chat's model through OpenCode's one-off generation, so the conversation is untouched. It never commits, asks before replacing a message you typed, says plainly when the free limit is reached, and asks once more when OpenCode answers "Model not found" while its default folder is still loading.
- **No VS Code shortcut is taken.** Sidecar's only keybinding stays Focus Chat on macOS (Cmd+Alt+O); every other key works inside the chat only, and a test keeps Ctrl+P, Ctrl+K, Ctrl+Escape and the other core bindings free.

**Agents, instructions and MCP**

- **Custom agents.** **Agents…** in the `/` menu, **Manage agents…** under the agent switcher and **Sidecar: Manage Agents** open an Agents panel: every agent OpenCode has for the folder, built-in ones read-only, your own with their mode, model and file, and a note for a file OpenCode did not load. **New agent** and **Edit** fill in the name (checked so it works as a file name and an `@mention` everywhere), description, mode, a model from the catalog with its variant, temperature, permission switches and the system prompt, and save OpenCode's own Markdown file in the project's `.opencode/agents/` or, after asking, OpenCode's global config. Edits change only the fields that changed, keeping comments, unknown keys and line endings; an OpenCode 1 file (tools, permission) is converted only when a permission or the temperature changes. OpenCode picks the file up without a restart, a new primary agent is selected, and **Delete** asks first. Nothing is ever overwritten without asking.
- **Override a built-in agent.** Naming an agent `build`, `plan`, `general` or `explore` overrides that built-in after a warning that says what it does: OpenCode 2.4.2 applies the file on top of the built-in (the description, mode, model, temperature and prompt it sets win, its permissions come after the built-in's rules), for the folder or, saved globally, every folder. Such a row reads **Built-in, overridden by** the file, with **Remove override**.
- **Import Roo Code and Kilo Code modes.** A banner in the Agents panel and **Sidecar: Import Roo Code Modes as Agents** find `.roomodes` and `.kilocodemodes` (JSON or YAML) and the global custom modes of Roo Code and Kilo Code (VS Code, Insiders, Cursor, VSCodium), and preview each mode as an agent: its role and instructions (plus `.roo/rules-<slug>/`) become the prompt, its tool groups permissions, its edit `fileRegex` globs when they can express it (otherwise edits ask), and an orchestrator a primary agent that may start the others as subagents. Modes that would replace an agent start unchecked; one named after a built-in agent shows the override warning once checked, and the import asks once for every override. What does not carry over exactly is listed in the preview, the summary and as comments in each file.
- **Project instructions.** **/ → Project instructions…** and the Agents panel show which instruction files OpenCode reads for the folder (the global AGENTS.md or Claude's, each folder's AGENTS.md or CLAUDE.md up to your home folder, the config's `instructions`), worked out the way OpenCode 2.4.2 does, marked **In use**, **Not used** (a CLAUDE.md beside an AGENTS.md) or **Not created**. **Open** any of them, **Create AGENTS.md** from a short template (a global one only after asking), or **Set up with /init**.
- **Remember this.** Under a reply, it adds the text you selected (or the reply's first line) to the project's AGENTS.md as one line: you edit it first, see the change as a diff and confirm. Line endings and a BOM are kept. While the project only has a CLAUDE.md, Remember this and Create first warn that a new AGENTS.md makes OpenCode stop reading CLAUDE.md, and offer to create AGENTS.md from a copy of CLAUDE.md, with the template only, or to cancel.
- **MCP servers you can manage.** **/ → MCP servers…** is now a panel: each server's state (connected, connecting, disabled, failed with OpenCode's reason, needs sign-in), **Disconnect**, **Connect** and **Retry** for this OpenCode run, and **Sign in** for a remote server that needs OAuth, which opens OpenCode's sign-in page, waits for it and reconnects the server. It follows OpenCode's MCP events, so a server connecting or failing in another client shows too.
- **Add an MCP server for this run.** A name and a command line (quotes and Windows paths work) or an `http(s)://` URL add a server through OpenCode's runtime API, labelled _added for this OpenCode run_; OpenCode's config is never changed, and a reload or restart drops it. **Remove** asks first. **Reload config** in the panel has OpenCode read `opencode.json`, MCP servers and skills again.

**Reliability and fixes**

- **Stop right after sending keeps your message.** OpenCode accepts a prompt a moment before it stores it, and an interrupt in between dropped it: the message showed in the chat but was gone from the session (also a `/goal` kickoff or a command). Stop now waits for OpenCode to take the message (up to 3 s) before it interrupts.
- **A model or variant you pick is no longer undone a moment later.** OpenCode confirms each model or agent switch with an event, and a late or out-of-order confirmation of an earlier switch, or the model's echo arriving while a variant picked right after it was being saved, could put the variant back to the default for the session and the next new one. A reload of the open session still under way (for example after the connection came back) could also restore the session's old model. Your latest choice now wins, and goes to the session.
- **Budget Guard never stops mid-edit.** When the budget runs out while the agent writes a file, it finishes that file and then stops ("Stopped after finishing src/a.ts"). It also stops before the step that would go over the cost limit, judged by the task's average step, instead of after it.
- **Agent-only diffs of files with several changes.** OpenCode 2.4.2 sends a whole-file hunk per change when a session diff has no context, which is not a valid patch once a file has two changes, so those files fell back to the workspace diff. Sidecar now asks for full-file context.
- **No sign-in offer to a signed-in user in a new folder.** A folder OpenCode has not loaded yet lists no connections for a moment, which read as signed out: Sidecar showed the optional sign-in note (or, with no models yet, the sign-in screen). The account is read again once the folder has loaded.
- **Send stays on its line.** With a long model name (or the new limits chip), Send no longer wraps onto a line of its own: the model pill moves down beside it.
- **Start OpenCode works with npm's `opencode.cmd` on Windows.** Node cannot start a `.cmd` script directly, so Start OpenCode failed for npm installs; it now runs through `cmd.exe`.
- **A question pattern such as `\S` now means "not only spaces"**, as in OpenCode, instead of "exactly one character".

## 0.1.7 (2026-11-26)

- **Type `/` for commands.** A `/` at the start of the message opens OpenCode's commands above the box, filtered as you type. Tab or Enter completes one; a command typed out in full still runs on Enter. ([#1](https://github.com/Cadogy/opencode-sidecar/issues/1))
- **Session history shows which sessions are working**, with a small spinner, including sessions started from OpenCode's terminal UI. ([#1](https://github.com/Cadogy/opencode-sidecar/issues/1))
- **Windows: sessions from OpenCode's CLI and TUI appear in the history.** VS Code reports the drive letter as `c:` and OpenCode records `C:`, and OpenCode's filter is case-sensitive, so they were missing. Sidecar now uses `C:`, and still lists sessions it created under `c:`. ([#3](https://github.com/Cadogy/opencode-sidecar/issues/3))
- **Connects to a service bound to every interface** (`opencode service set hostname 0.0.0.0`). Its registered `0.0.0.0` (or `::`) address is reached at loopback instead of being refused as remote. ([#2](https://github.com/Cadogy/opencode-sidecar/issues/2))

## 0.1.6 (2026-11-24)

**OpenCode 2.4**

- **Subagent reports arrive live** again. OpenCode 2.4 hands them back through the session's inbox in a new wrapper; Sidecar reads both, so the one-line **Report from …** shows as soon as a subagent finishes.
- **Background notices** get their own row instead of being dropped: a shell command that went to the background reports its result, and a finished image or video job names the file it saved.
- **Goals** (`/goal`, which keeps OpenCode working until a reviewer confirms the objective) show as **Goal · set:** and the objective, then each round's reason and next step, without OpenCode's instructions to the model.
- **Todo lists** (OpenCode's experimental todo tool, `experimental.todo`) show as a checklist with what is done, in progress, to do and cancelled, instead of looking like a file edit.
- **Generated images and videos** show their prompt and link the file OpenCode saves.
- The **count on Sidecar's icon** no longer waits on a request OpenCode already dropped (such as one a subagent was still asking when it ended): when a turn or a subagent ends, Sidecar checks which requests are really open.

**Diffs and changes**

- In a wide panel (700px and up), inline diffs show **old beside new**, with a divider you can drag (or move with ←/→) to share the width. Narrower panels keep the stacked view.
- An inline diff says **Click to open in the diff editor** when you point at it.
- Edits say what they did: **Changed 1 line**, **Added 3, removed 1 line**, instead of a net count or just "Modified".
- The **Agent changes** strip: each file is one row that opens its diff (an icon at the end opens the file), the name first and its folder muted, no zero counts, and **new** or **deleted** as a small tag. **Review all** opens every change.

**Look and feel**

- The timeline is evenly spaced: a reply's text no longer carries extra space above and below, so its dot sits on its first line.
- The streaming caret sits right after the last word, not on a line of its own.
- A working step's dot breathes (a slow fade) instead of blinking.
- **Steering** and **Queued** badges are readable in every theme.
- A search's pattern shows as code, so `refreshToken(` reads as the text searched.
- No stray dot for a reply part that holds only whitespace.

## 0.1.5 (2026-11-24)

- The README (and so the Marketplace and Open VSX pages) opens with an animated demo of the timeline, the diff and live subagents. No change to the extension itself.

## 0.1.4 (2026-11-24)

- The listing says what Sidecar is in the words people search for: **Sidecar for OpenCode: Chat Sidebar & GUI**, an OpenCode chat sidebar and GUI for VS Code, Cursor and VSCodium. The extension ID and the panel's title are unchanged.
- The README compares Sidecar with the official OpenCode extension and answers more questions: Cursor, Windsurf and VSCodium, supported OpenCode versions, and local models.
- Open VSX releases are published with trusted publishing, so no access token is stored anywhere.

## 0.1.3 (2026-11-23)

**New**

- **Find in the conversation** with Ctrl/Cmd+F: matches highlighted in place, Enter / Shift+Enter to step, Esc to close.
- **Code blocks** can be inserted at the editor's cursor or opened in a new editor, besides Copy code.
- **Export to Markdown** (in the / palette and the Command Palette) opens the session as a readable Markdown document.
- **Delete** a session permanently, from the Archived view of History or the / palette, after a confirmation.
- The **Git branch** shows beside the session title (from VS Code's Git; a detached HEAD shows its commit).
- **MCP servers…** in the / palette lists the folder's MCP servers and their state as OpenCode reports them.
- **Always-allowed actions**: **/ → Always-allowed actions…** lists the rules OpenCode saved for the folder when you chose _Yes, always allow_, and removes one after a confirmation, so OpenCode asks again.
- A **count on Sidecar's icon** while permission requests or questions wait, so a hidden panel still says it needs you.
- **↑/↓ in an empty message box** recall this session's earlier prompts, as in a terminal.
- **Jump to latest**: scrolled up while the agent works, a pill above the box shows how many steps are new and takes you back to the end.
- New commands: **Sidecar: Show History** and **Sidecar: Export Session to Markdown**, ready to bind to keys.

**Message box**

- **Steer or queue** moved from the agent menu to a two-way switch in the message box's footer, shown while the agent works: steer (blue) or queue (purple, and the box border follows). Under 360px only the chosen mode shows, and a click flips it. **Alt+Enter** sends one message the other way, and each waiting message can be switched between the two before it is delivered.
- The **variant and Budget Guard sliders** take a click anywhere along the track and follow a drag, picking the nearest step; the choice is sent once, on release. The chosen dot grows in place, so no dot moves under the pointer.
- A new **permission request or question** closes any open menu, the @ list, Bookmarks and History, so nothing covers it.
- The message box is a little wider in a wide panel (up to **670px**).

**Look and feel**

- Every action in the **/ palette** has an icon and a line saying what it does, OpenCode's own commands included; the switches sit under **Display** and MCP servers, always-allowed actions and Sidecar's settings under **Settings**.
- The **Working line** moves to a new word every 8 seconds, a block cursor sweeping across to turn the old word into the new one in about a second, and the mark orbits faster; it sits a little further below the last step. With reduced motion the cursor stays off.
- **Build** and **Plan** have their own icons (a hammer and a clipboard), in the message box and the agent menu; other agents show a person.

**Notifications**

- **Notifications** for a request now say what is asked (a question, or the permission and what it is for, with credentials redacted), and no longer pop up while you are watching the chat, where the request is already in front of you.

## 0.1.2 (2026-11-23)

- **Context ring** in the message box: it fills with the context in use (from the tokens OpenCode reports and the model's limit), in the theme's warning colour from 70% and error colour from 90%. Hover for the numbers; click for context, cost, steps, the task budget and Compact.
- The **prompt cache clock** shows only when the last step reported prompt-cache tokens, so models without a prompt cache (such as most local ones) no longer show a countdown that means nothing.
- The **/** button is a drawn icon matching the others in the message box.
- The chat **dims across the whole box area**, as it passes beside and below the message box, instead of only at the bottom edge.
- The message box stops growing at **640px**, centred under the chat, so in a wide panel it no longer stretches across it, and it starts one line tall.
- The **status strip** above the message box is as wide as the box and joins it as one unit, and its workspace line stays on one row ("HEAD ↔ working tree" moves to the tooltip in a narrow panel).
- In a **narrow panel** (420px or less) the model pill moves to a row of its own under the tools instead of being squeezed; just above that width the model's variant gives way to its name (it stays in the tooltip and the model menu).

## 0.1.1 (2026-11-23)

**Look and feel**

- The chat scrolls behind the message box all the way to the panel's bottom edge and stays visible around it; a soft halo fades text near the box, and the chat fades out at the bottom edge. In a wide panel the box sits slightly inside the chat's column.
- The working mark is drawn true: the ring stays still and the disc orbits its centre, cutting the ring's gap as it goes (no more wobble). The gap is a real cut-out, so the mark looks right on any background, and the mark no longer restarts its orbit each time the agent's state changes.
- The status strip no longer covers the top border of the message box.
- One background wherever the view is docked, so fades never show as bands in themes whose panel and side bar colours differ.

**Fixes**

- No "Agent-only diff unavailable" strip when OpenCode recorded no snapshots (for example in a folder that is not a git repository): there was nothing to open. When workspace changes are shown instead, their line explains why on hover.

**Project**

- Releases are published by GitHub Actions with trusted publishing to the Visual Studio Marketplace (and Open VSX), from a clean install with no shared cache; CI actions updated to their Node 24 versions; the packaging tool's `minimatch` moved to a patched version (no change to the extension itself).

## 0.1.0 (2026-11-23)

First release of Sidecar for OpenCode.

**Chat**

- A timeline of the agent's work: each prompt starts a turn, with a dot per step for text, thinking ("Thought for 9s"), tool calls and subagents; times on prompts and answers, and a divider for each day.
- Prompts in bubbles that stay pinned while you read their turn (`opencodeSidecar.stickyPrompt`), with **Rewind ↺** to just before a prompt, with or without undoing the agent's file changes.
- Tool calls you can read, with syntax colors from your theme in diffs and code: Shell IN/OUT boxes, file links for reads, changed lines inline for edits (click for VS Code's diff editor), and the full command, output or prompt in a read-only editor tab. Optional grouped view (`opencodeSidecar.activity`).
- Live subagents: their task, exact prompt, current activity, counts and time, with **Stop** and **Open ›** into their own conversation, and the report each one hands back.
- Copy and Bookmark under each turn's final answer; bookmarks per workspace.

**Message box**

- `@` mentions of files, folders, subagents and skills, picked from a list above the box and sent to OpenCode as mentions.
- Images: paste or drop a screenshot, or attach image files; large screenshots are scaled down, and models without image input are pointed out.
- Floats over the chat in the same column, which fades out beneath it, with + context, the / action palette (OpenCode's commands, `/compact`, `!command`, model, session and settings), a prompt-cache clock with usage, the agents pill, the model pill with variant and Budget Guard sliders, the agent switch (Shift+Tab), steer or queue, and send/stop.
- Permission requests and questions take the message box's place until answered; a rejection can tell the agent what to do instead.
- Budget Guard: a local per-task limit on cost and steps.

**Sessions and setup**

- Header with the session title (click to rename), Bookmarks, History with search, and New session.
- Fork a conversation from any prompt (or all of it) into a new session; archive sessions and restore them from History.
- A first-run setup card for installing, starting and signing in to OpenCode, and native notifications when a task completes, needs input, fails or is stopped.
- Agent changes kept apart from workspace changes, both in VS Code's diff editor.
- Follows changes made in other OpenCode clients: rewinds (a staged one can be restored or applied), agent and model choices, and the session list.
- While the agent works, Sidecar's mark turns beside a word for the run, such as _Riding along…_ (`opencodeSidecar.statusWords`), with the elapsed time and Esc to stop.
- Actions appear on hover (Fork and Rewind on prompts, Copy and Bookmark under answers, Copy on IN/OUT lines); destructive ones are confirmed in a dialog over the chat.
- Responsive from 300 px, VS Code theme colors only, high-contrast and reduced-motion support.
