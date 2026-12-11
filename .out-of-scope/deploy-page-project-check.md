# Checking that the Pages project exists before a deploy

`scripts/deploy-page.sh` does not check that its Cloudflare Pages project exists before it builds,
and it does not print the command that creates a missing project.

## Why this is out of scope

Each Pages project (`juicebox-view-dev`, `juicebot-web`, `juicebox-view`) is created once, ever,
when its stack is first brought up, and all of them exist. The check would almost never fire
again, yet it would add a network call to every deploy and another code path to maintain.

When a project is missing, the deploy fails at the upload with wrangler's own clear error
(`The Pages project "…" does not exist.`). The cost is one page build, once. The setup steps
live where someone bringing up a stack reads them: `docs/test-deployment.md` ("Creating the dev
stack") and the header comment of `scripts/deploy-view-prod.sh`.

The part of the request that mattered is kept in those setup instructions: the create command
must carry `--force`. With wrangler 4.15x, `wrangler pages project create` without `--force`
creates a Worker with that name instead of a Pages project.

## Prior requests

- #25: "deploy-page.sh: check the Pages project exists before building, and print the create command"
