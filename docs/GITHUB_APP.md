# Posting as the `shadow-sama[bot]` GitHub App

`shadow` writes PR comments, reviews and the gating check run with whatever
token is in `GITHUB_TOKEN`. A workflow's built-in token is always
`github-actions[bot]`; to make the author read `shadow-sama-bot[bot]` the way
CodeRabbit reads `coderabbitai[bot]`, the workflow mints a GitHub App
installation token when the App secrets exist. This is decision **D24** in
[`PLAN.md`](PLAN.md).

The App is **single-user and private**: installed only on the account that owns
the repos it reviews. The "multi-tenant GitHub App" non-goal still holds.

## What the workflow does

1. `Check shadow App credentials` reads `SHADOW_APP_ID` and
   `SHADOW_APP_PRIVATE_KEY` through `env` and sets `available=true|false`.
2. `Mint a shadow App token` runs only when both secrets are present, using
   [`actions/create-github-app-token@v3`](https://github.com/actions/create-github-app-token).
   That action is CI-only (GitHub-maintained); it adds no runtime dependency to
   shadow. It currently warns that the `app-id` input is deprecated in favour of
   `client-id`: `SHADOW_APP_ID` holds the numeric App id, which `app-id`
   expects, so keep `app-id`. Switching to `client-id` would require storing the
   App's Client ID in the secret instead.
3. `Run shadow` gets
   `GITHUB_TOKEN: ${{ steps.app-token.outputs.token || github.token }}`. With
   the secrets absent the empty output falls through to `github.token` and the
   review still runs, authored by `github-actions[bot]`.
   When the App token was minted, it also gets
   `SHADOW_CHECK_APP_ID` (the numeric `SHADOW_APP_ID`); `CheckReporter` uses it
   to skip `shadow` check runs owned by another App and, if a PATCH still
   returns `403`, leaves that run untouched and creates a fresh App-owned run.

The `guard` job stays on `github.token`: the App token is for writes, not for
deciding whether a PR is reviewable. The App's own permissions govern the
installation token; the workflow `permissions` block is kept for the fallback
path. The guard also rejects commenters outside `OWNER`/`MEMBER`/`COLLABORATOR`
before the `review` job starts, so unauthorised `@shadow` commands do not
consume a review runner.

## One-time setup (browser + two secrets)

1. GitHub → **Settings** → **Developer settings** → **GitHub Apps** →
   **New GitHub App**.
2. Name it `shadow-sama[bot]` (GitHub derives the slug `shadow-sama-bot`).
   Homepage `https://github.com/Goutam-11/shadow`.
   **Uncheck** "Active" under Webhook — the App does not need webhooks.
   Install it only on your account.
3. Set the repository permissions exactly:

   | Permission | Access | Used for |
   | --- | --- | --- |
   | Contents | Read | reading the repo/diff |
   | Issues | Write | walkthrough and failure comments |
   | Pull requests | Write | reviews and inline comments |
   | Checks | Write | the `shadow` check run and annotations |
   | Commit statuses | Write | fallback status when checks are unavailable |
   | Metadata | Read | required by GitHub for every App |

4. **Create GitHub App**. Then **Generate a private key** and save the `.pem`
   outside the repository, mode 600:

   ```bash
   mv ~/Downloads/shadow.*.private-key.pem ~/shadow-app.private-key.pem
   chmod 600 ~/shadow-app.private-key.pem
   ```

   The key is a credential. Never print it, never commit it, never paste it
   into an issue or a model prompt. `.gitignore` does not need a rule for a
   file that lives outside the repo; keep it that way.

5. **Install App** → choose your account → install on `Goutam-11/shadow`
   (and any other repo shadow should review). Installation is what lets the
   token act on that repo.

6. Put the App id and key in repository secrets without echoing the key:

   ```bash
   gh secret set SHADOW_APP_ID --repo Goutam-11/shadow
   gh secret set SHADOW_APP_PRIVATE_KEY --repo Goutam-11/shadow < ~/shadow-app.private-key.pem
   ```

   `gh secret set SHADOW_APP_ID` prompts for the numeric App id shown on the
   App's settings page.

7. Upload the App avatar. In the App's settings open **Display information** →
   **Upload logo**, choose `assets/shadow-mark.png` (512 × 512, the hooded
   watcher), and **Save**. This is an owner action in the browser; the workflow
   never uploads it, and neither the App identity (`shadow-sama[bot]`, slug
   `shadow-sama-bot`) nor the `shadow` check-run name changes.

## Reusable-workflow callers

`review.yml` declares `SHADOW_APP_ID` and `SHADOW_APP_PRIVATE_KEY` as optional
`workflow_call` secrets. A caller that installed the App passes them in;
`secrets: inherit` already forwards them:

```yaml
jobs:
  shadow:
    uses: Goutam-11/shadow/.github/workflows/review.yml@v1
    secrets: inherit
```

If the caller does not install the App, omit the secrets. The same workflow
still reviews, as `github-actions[bot]`.

## Verification

Open (or push to) a test PR:

- the walkthrough and inline comments show **shadow-sama-bot[bot]** as the author;
- the `shadow` check run is **authored by the `shadow-sama[bot]` App**
  (slug `shadow-sama-bot`); the Checks tab run's "re-run" menu shows the App,
  not GitHub Actions;
- a blocker still fails the check, and the walkthrough still carries the
  collapsed findings list.

The check-run **name** stays `shadow` (the tool); the **App** that owns it is
`shadow-sama[bot]` (slug `shadow-sama-bot`), and the bot actor login is `shadow-sama-bot[bot]`.

## Switching an existing PR from the fallback to the App

Comment authorship is fixed when a comment is created. A walkthrough posted by
`github-actions[bot]` *before* the App existed stays authored by
`github-actions[bot]` even when the App edits it on a later review. That is
expected: only comments the App creates show `shadow-sama-bot[bot]`. To see
App-authored comments on an old PR, post a new walkthrough (for example, delete
the old marker comment and re-run, or open a fresh PR).

Check-run ownership is fixed without a new commit. A `shadow` run can only be
PATCHed by the App that created it. With the App secrets present on an existing
SHA, re-run the review (`@shadow review` or an Actions workflow re-run):
shadow filters out runs owned by a different App, or leaves a foreign run in
place when its PATCH returns `403`, and creates a fresh App-owned `shadow` run
that completes normally. The old fallback-owned run remains in the Checks tab
with its original conclusion, but the review no longer fails after posting.

Then unset one secret (or test from a fork-free branch in a repo without the
secrets) and confirm the fallback: the same PR reviews as
`github-actions[bot]` with no other change. On an existing SHA the fallback
also leaves App-owned check runs alone and creates its own run if a PATCH is
rejected.

## Rotation and removal

- To rotate: generate a new private key in the App settings, update the
  `SHADOW_APP_PRIVATE_KEY` secret, then delete the old key.
- To stop posting as the App: delete both repository secrets. The next run
  falls back to `github-actions[bot]` automatically.
- To revoke access entirely: uninstall the App and delete it. No shadow code
  changes are needed.
