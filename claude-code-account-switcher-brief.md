# Build Brief: Unattended Multi-Account Switcher for Claude Code (CLI)

**Audience:** This document is written for *you* — the Claude Code instance running on the user's machine — as a complete build brief. Read it fully before writing code. It contains (1) the goal, (2) the exact technical facts another Claude already verified by disassembling the Claude Code binary (so you don't have to rediscover them), (3) the required behavior, and (4) per-OS implementation guidance for both macOS and Windows.

---

## 1. Goal (what the user wants)

The user runs Claude Code (the `claude` CLI) with **multiple separate, individually-paid Claude subscriptions**, each tied to a different email account. Each subscription has its own rolling **5-hour usage window**. Today the user switches between accounts **by hand** every time one window fills up. They want this fully **unattended** — no human touch mid-session.

**Important framing:** The user has confirmed with Anthropic that using their own multiple paid subscriptions this way is permitted. This is **not** an attempt to bypass or exceed any single account's entitlements — it is about *continuity without manual intervention*. Build it as a continuity/automation tool. Keep credential handling secure and conservative.

Concretely, the user wants a tool that:

1. **Detects Claude Code's own built-in "approaching your limit / limit reached" notification** and uses that as the trigger to switch accounts **immediately**.
2. **Parses the reset time** out of that notification (the message typically states when the window resets) and **stores it against the specific account that just got exhausted**.
3. **Tracks the reset time per account** and supports **N accounts** (2, 3, 4, or more) in parallel — not just two. The scheduler must always know, for each subscription, when its 5-hour window will free up again.
4. **Chooses the next account intelligently.** Example the user gave: Account A is exhausted 2 hours into its window (so it won't reset for ~3 more hours). Switch to Account B. An hour later B is exhausted. At that point you should **not** blindly go back to A (A still hasn't reset). Pick another account whose window is actually available. Only fall back to a still-recovering account if there is genuinely nothing better. With 4 accounts, you always route to whichever one currently has an available window.
5. **Persists authentication** so the user only logs in via the browser **once per account**, and afterward the tool keeps everything working for as long as possible without any browser re-login.
6. Works on **both** of the user's machines: one **Windows** and one **macOS**. Both use Claude Code via the **CLI**.

---

## 2. Verified technical findings (already confirmed — trust these, re-verify only if needed)

Another Claude installed Claude Code and inspected it. Findings below are from **Claude Code v2.1.201**. The version on this machine may differ slightly; where it matters, re-verify with the reproduction steps given.

### 2.1 Distribution / shape of the binary
- The npm package `@anthropic-ai/claude-code` is a **thin wrapper**. The real CLI is a **single large native compiled binary** shipped per-platform via npm `optionalDependencies` (e.g. `@anthropic-ai/claude-code-darwin-arm64`, `-win32-x64`, `-linux-x64`, etc.). The bundled JS/logic is embedded inside that binary.
- **How to reproduce / re-verify:** `npm install @anthropic-ai/claude-code` in a temp dir, locate the platform binary under `node_modules/@anthropic-ai/claude-code-<platform>/claude`, then run `strings -n 6 claude > out.txt` and grep it. All credential/auth logic lives in that binary.

### 2.2 Where credentials are stored (this is the core of the tool)
Claude Code stores subscription (OAuth) credentials as a JSON blob. **Storage location differs by OS:**

- **macOS → system Keychain**, as a *generic password* item:
  - **Service name:** `Claude Code-credentials`
  - **Account:** the current username — `process.env.USER` (falls back to `os.userInfo().username`).
  - Read path observed: `security find-generic-password -a "<USER>" -w -s "Claude Code-credentials"` (returns the JSON blob on stdout).
  - Write path: `security add-generic-password` (use `-U` to update/overwrite an existing item).
  - The code also handles a locked keychain (it can prompt / suggests `security unlock-keychain`) and has a **file fallback** if keychain access fails.

- **Windows and Linux → plaintext JSON file:**
  - Path: `~/.claude/.credentials.json`
    - Windows resolves to `%USERPROFILE%\.claude\.credentials.json`.
    - On Linux/WSL it's `$HOME/.claude/.credentials.json`.
  - Written with restrictive permissions (owner-only, i.e. `0600` on POSIX).
  - **There is no use of the Windows Credential Manager / DPAPI** in the paths observed — on Windows it is simply this file. If the user runs Claude Code inside WSL, treat it as Linux (file lives inside the WSL home).

- **Config-dir override:** the config directory (default `~/.claude`) can be relocated via the `CLAUDE_CONFIG_DIR` environment variable. Respect it: resolve the config dir from `CLAUDE_CONFIG_DIR` if set, else default to `~/.claude`. (You can also read the resolved paths from `claude doctor`.)

### 2.3 Structure of the credential blob
The JSON has a top-level key **`claudeAiOauth`** containing:
- `accessToken` — short-lived bearer token used for API calls.
- `refreshToken` — **long-lived**; used to mint new access tokens. **This is what makes "log in once, stay logged in" work.**
- `expiresAt` — expiry of the access token (epoch **milliseconds**).
- `scopes` — array of granted OAuth scopes.
- `subscriptionType` — e.g. `"max"`, `"pro"`.

Treat the entire `claudeAiOauth` object as the atomic unit you capture and restore.

### 2.4 Account identity file
- `~/.claude.json` holds the signed-in **account identity** (email / account UUID, under an `oauthAccount`-style field) plus other config. The **token** is what authenticates API calls; `~/.claude.json` mainly drives which account is *displayed* and some behavior. When you swap accounts, update this too so the UI/state matches the active token, but the credential blob is the thing that actually matters for auth.

### 2.5 Token auto-refresh (why persistence is easy)
- Claude Code **auto-refreshes** the access token in the background using the `refreshToken` (observed logic re-checks/refreshes, including a periodic ~30s re-check in some flows). The `refreshToken` itself is valid for a long time.
- **Implication for you:** persistence is essentially free — preserve the blob (including `refreshToken`) and the account keeps working for weeks/months with no browser login.
- **Correctness caveat you must handle:** refresh may **rotate** the stored blob (new access token, possibly new refresh token). So:
  - After activating an account and letting it run, **re-capture the live blob** back into your vault so your stored copy stays current.
  - Before switching *away* from an account, **capture its latest live blob first**, so you never overwrite/lose a rotated `refreshToken`.

### 2.6 Usage / rate-limit data — what's available and what's NOT
- Claude Code learns the current usage/limit state from **API response headers**: `anthropic-ratelimit-unified-*` (observed: `-reset`, `-status`, `-overage-status`, `-overage-in-use`, `-overage-reset`, `-overage-period-*-utilization`, `-fallback`, etc.). There is a **`five_hour` window** concept plus a **`utilization`** figure and a **`resetsAt`** timestamp. The `/usage` command surfaces this.
- **There is NO documented external endpoint you can poll every minute** to read the exact 5-hour utilization %. That data is consumed internally by Claude Code. Do **not** design around polling a nonexistent API.
- **Session transcripts with token counts** are written to `~/.claude/projects/**/*.jsonl`. Community tools (e.g. `ccusage`) estimate usage by parsing these. This is an **approximation** and does not perfectly match server-side accounting.

**Because of the above, the trigger the user chose — detecting Claude Code's own limit notification — is the right and reliable approach.** See §3.1.

### 2.7 Other files under the config dir (context, not required)
Observed: `~/.claude/settings.json`, `settings.local.json`, `~/.claude.json`, `~/.claude/projects/`, `scheduled_tasks.json`, plus agents/skills/commands dirs. You generally only need `.credentials.json` (or Keychain) + `~/.claude.json`.

---

## 3. Required behavior (build to this)

### 3.1 Trigger: detect the limit notification
Since utilization isn't externally pollable, the tool must **watch Claude Code's output** for the "approaching limit / limit reached" notification and act on it.

Recommended design: run `claude` **inside a PTY wrapper** that your tool owns, so it can:
- Read `claude`'s stdout/stderr in real time (pass through to the user's terminal unchanged),
- Match the limit notification,
- Extract the **reset time** from the message,
- Perform the account swap,
- Restart the `claude` session on the new account.

Matcher requirements:
- Use a **configurable list of regexes** (the exact wording can change between Claude Code versions). Match both "approaching / about to reach" and "reached / limit hit" phrasings.
- **Log any limit-looking lines that don't match** so the user can tune the patterns.
- **Parse the reset time** from the message when present (it usually states when the window resets — could be an absolute clock time or a relative duration). Normalize it to an epoch-ms timestamp.
- **Fallback if no reset time is in the message:** approximate the reset as `now + 5h` and mark it clearly as an estimate. (The real window is a rolling 5h from first use, so this is conservative-ish but imperfect — prefer the parsed value whenever available.)

Optional secondary signal (nice-to-have, off by default): also estimate utilization from `~/.claude/projects/**/*.jsonl` (ccusage-style) as an early-warning backup. Make it clearly approximate and non-authoritative.

### 3.2 Account registry + per-account reset tracking (the scheduler)
Maintain persistent state for **N accounts**. Suggested schema (store as a `0600` JSON file, or OS secure storage — see §3.4):

```jsonc
{
  "activeId": "work",
  "accounts": [
    {
      "id": "work",                 // user-chosen label
      "credentials": { /* the claudeAiOauth blob */ },
      "exhaustedUntil": 1730000000000,  // epoch ms when THIS account's 5h window frees; null if believed available
      "lastActivatedAt": 1729990000000,
      "lastCapturedAt": 1729995000000   // when we last refreshed the stored blob from the live source
    }
    // ... more accounts
  ]
}
```

Rules:
- When the active account hits its limit: set that account's `exhaustedUntil` = parsed reset time (from §3.1), then pick the next account.
- **Selection among available accounts:** an account is *available* if `exhaustedUntil` is null or `<= now`. Exclude the account that was just exhausted. Among available accounts, pick one by a clear policy — default suggestion: the one whose window freed up **earliest** (most likely to have a full window), i.e. smallest past `exhaustedUntil` / longest-idle; round-robin is an acceptable alternative. Make the policy easy to change.
- **Do NOT force a return to account #1.** Route purely by availability, exactly like the user's example (A exhausted at t+2h → B; B exhausted at t+3h → some *other* available account, not A which hasn't reset).
- **If no account is currently available:** sleep until `min(exhaustedUntil)` across all accounts, then switch to that account. (This is the only case where you wait; with enough accounts it rarely happens.)
- Optionally clear an account's `exhaustedUntil` back to null once `now >= exhaustedUntil` (it's available again).

### 3.3 The swap operation (per OS)
To switch to account X:
1. **Capture the current (outgoing) account's live blob first** and write it into that account's vault entry (protects against rotated refresh tokens — see §2.5).
2. **Stop the running `claude` process** cleanly (the PTY wrapper owns its lifecycle).
3. **Write account X's stored blob into the live credential store:**
   - **macOS (Keychain):** overwrite the item:
     `security add-generic-password -U -a "$USER" -s "Claude Code-credentials" -w '<json-blob>'`
     (If the keychain is locked, surface a clear message; `security unlock-keychain` may be needed.)
   - **Windows / Linux (file):** overwrite `<config-dir>/.credentials.json` with the blob and set permissions to owner-only (`0600` on POSIX; on Windows restrict the ACL to the current user).
   - Resolve `<config-dir>` from `CLAUDE_CONFIG_DIR` or default `~/.claude`.
4. **Update `~/.claude.json`** so the displayed/active account matches X.
5. **Relaunch `claude`** on account X (resume the user's workflow / session as appropriate).
6. Set `activeId = X`, update `lastActivatedAt`.

### 3.4 Persistence & first-run setup
- **Seeding accounts (one-time per account):** for each account, the user logs into `claude` normally (browser once); then the tool runs a **capture** command that reads the *current live* blob (Keychain on macOS, file on Windows/Linux) and stores it under a chosen label. Repeat for each account. Provide a simple CLI like:
  - `switcher add <label>` → captures the currently-active live blob into the vault under `<label>`.
  - `switcher list` / `switcher remove <label>` / `switcher use <label>` (manual override).
  - `switcher run` → starts the PTY wrapper + scheduler (the unattended mode).
- **Keeping tokens fresh:** periodically (and always right before switching away) re-capture the live blob into the active account's vault entry so rotated refresh tokens are never lost.
- **Vault security:** the vault holds multiple long-lived refresh tokens — treat it as highly sensitive. Minimum: a `0600` file in a user-only directory (e.g. `~/.claude-account-switcher/vault.json`), never logged. Better (optional, can be a follow-up): store each blob in the OS Keychain (macOS) / an encrypted store, rather than one plaintext file.

### 3.5 Cross-platform
- Detect OS at runtime and branch the read/write/swap logic (Keychain vs file).
- Handle the WSL-on-Windows case (Linux file semantics inside WSL) if relevant to this user.
- Keep the trigger/scheduler logic OS-agnostic; only the credential I/O and process control differ.

---

## 4. Validation you should perform before declaring it done
1. **Round-trip test:** capture the live blob, wipe/replace the live store, restore it, and confirm `claude` still authenticates.
2. **Auth-after-swap test:** after swapping to another account, run a lightweight non-interactive check (e.g. `claude -p "hello"` or `claude doctor`) and confirm it works as the new account.
3. **Refresh-rotation test:** let an account run long enough to refresh, confirm the tool re-captures the updated blob, and that a later restore still works.
4. **Scheduler tests:**
   - 2 accounts: exhaust A → lands on B; exhaust B while A not yet reset → correct wait/behavior.
   - 4 accounts: exhaust in sequence and confirm routing always goes to an *available* window, never prematurely back to a still-recovering one.
   - "All exhausted" path: confirm it sleeps until the soonest `exhaustedUntil` and then switches to that account.
5. **Trigger-matcher test:** feed sample limit-notification strings and confirm detection + reset-time parsing; confirm unmatched limit-like lines are logged.
6. **Permissions:** confirm the vault and any written `.credentials.json` are owner-only.

---

## 5. Caveats to keep in mind (and surface to the user)
- The credential storage format is **internal/undocumented** — a future Claude Code update could change the Keychain service name, the file path, or the blob shape and break this. Keep those values in **config constants** and make the tool fail loudly (not silently) if it can't find/parse them.
- Keep the **notification matcher configurable**; wording may change between versions.
- The **JSONL-based utilization estimate is approximate** — only use it as a secondary early warning, never as the source of truth. The primary trigger is the real notification.
- Treat the **vault as secret material**; never print tokens to logs or terminal.

---

## 6. Choices to confirm with the user before/while building
1. **Selection policy** among multiple available accounts (earliest-freed vs round-robin vs "least recently used"). Default proposed: earliest-freed.
2. **On switch:** auto-relaunch the `claude` session automatically, or pause and prompt the user to continue? (User wants unattended, so default = auto-relaunch, but confirm how their sessions are structured — interactive REPL vs scripted runs.)
3. **Vault storage:** plaintext `0600` file (simple, cross-platform) vs OS secure storage (more secure, more work). Default proposed: `0600` file now, secure-store as a follow-up.
4. **Whether to enable** the optional JSONL early-warning estimator.

---

### One-line summary of the end state the user wants
A single background tool, running on macOS and on Windows, that keeps `claude` working across several of the user's own paid subscriptions indefinitely and hands-free: it watches for Claude Code's limit notification, records **per-account** when each 5-hour window resets, and instantly swaps to whichever account currently has an available window — logging in via browser only once per account, ever.
