# Slack report

This action tells the release channel of a published Production release, one time.
It runs after the product publishes its notes, so production is already promoted when it runs.
The [release brief](https://github.com/digio-nz/digio-michelin/blob/main/briefs/release.md#gated-release-notes) names the channel. [`release-lib`](../release-lib/README.md) says how the actions get their secrets.

## Inputs

| Input | Required | What it is |
| --- | --- | --- |
| `tag` | yes | The tag of the published release, `production-<run id>-<sha>`. |
| `sha` | yes | The promoted commit. |
| `headline` | no | The first words of the message. The default is `Production release`. A rollback can use `Rollback`. |
| `summary` | no | Lines that the product adds under the commit. |
| `environments-file` | no | The map of 1Password Environments. See `release-lib`. |
| `github-token` | no | The default is `github.token`. The job needs `contents: read`. |

Secrets: `RELEASE_SLACK_TOKEN` and `RELEASE_SLACK_CHANNEL` from `<repo>-ci-maintenance`.
The Slack token needs the scope `chat:write`, and `channels:history` for a public channel or `groups:history` for a private one.
The bot must be a member of the channel, because the action reads the channel's history before it posts.

## What it does

1. It reads the release of `tag`. It refuses a draft or a missing release.
2. It reads the channel's history from the time of the release. If a message has the metadata `digio_release` with the identity `<owner/repo>:<tag>`, it posts nothing.
3. It posts `<headline>: <release URL>`, `Promoted SHA: <sha>` and the summary, with that metadata.

If a Slack value is missing or a Slack call fails, the step fails. The error names the release and says that production stays promoted.

## Proof

`slack-report.test.mjs` uses fake GitHub and Slack APIs. It does not prove live behaviour.

```sh
node --test .github/actions/slack-report/slack-report.test.mjs
```
