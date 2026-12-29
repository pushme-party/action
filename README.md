# pushme.party for GitHub Actions

Get a push when a workflow is done, or have it wait for your tap before it goes on.

## Set up

1. Make a source at [pushme.party/app/sources](https://pushme.party/app/sources) and copy its token.
2. In your repository, go to Settings, Secrets and variables, Actions, and add it as a secret named `PUSHME_TOKEN`.

## Know how a job went

Make it the last step. `if: always()` makes it run after a failure too; `if: failure()` pushes only then.

```yaml
- uses: pushme-party/action@v1
  if: always()
  with:
    token: ${{ secrets.PUSHME_TOKEN }}
```

You get "CI failed on main", with a link to the run.

## Approve a deploy from your phone

With `buttons`, the step waits until you tap one, and `answer` is what you tapped. When nobody does in time, the step
fails.

```yaml
- name: Ask before deploying
  id: ask
  uses: pushme-party/action@v1
  with:
    token: ${{ secrets.PUSHME_TOKEN }}
    message: Deploy to production?
    buttons: Ship it, Not yet
    wait: 1800

- name: Deploy
  if: steps.ask.outputs.answer == 'Ship it'
  run: npm run deploy
```

The whole workflow is in [examples/approve-deploy.yml](examples/approve-deploy.yml).

## Inputs

| Input       |                                                                                                                                        | Default               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `token`     | The source's token, from a secret                                                                                                      | Required              |
| `message`   | What it says                                                                                                                           | How the job is doing  |
| `title`     |                                                                                                                                        | The repository's name |
| `buttons`   | Up to 4, separated by commas or on lines of their own, or [as JSON](https://pushme.party/docs/api#what-comes-back) with values and links | None                  |
| `wait`      | Seconds to wait for an answer when there are buttons. `0` asks and moves on                                                            | `300`                 |
| `no-answer` | When nobody answers in time: `fail` the step, or `continue` with an empty `answer`                                                     | `fail`                |
| `priority`  | `inbox`, `quiet`, `normal`, `loud` or `emergency`                                                                                      | The source's own      |
| `url`       | A link to open                                                                                                                         | The run               |

## Outputs

| Output   |                                                                |
| -------- | -------------------------------------------------------------- |
| `answer` | The button that was tapped. Empty when nobody answered         |
| `id`     | The push's id                                                  |

## Good to know

- **Only a tap counts as a yes.** The step fails when nobody answers in time, when the question could not be sent, and
  when its buttons cannot be read, so nothing after it runs. The question is taken off your phone then. A tap on any
  button lets the step pass, also on "Not yet": check for the button you want, as above.
- **The log does not say what you tapped,** only that you did. In a public repository, anyone can read it.
- **A plain push never fails a build.** If it cannot be sent, you get a warning on the run and the job goes on.
- **Waiting uses runner minutes,** which GitHub bills in private repositories.
- **Everyone who gets the push can answer it.** For approvals, use a source that points to you, not to a party.
- Pull requests from forks cannot read secrets, so nothing is sent for them.

MIT licence. No dependencies: the action is the one file, `index.mjs`.
