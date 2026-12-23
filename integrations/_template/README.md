# Integration Name

> One-line description of what this integration connects to Daemonic Brain.

## What It Does

1-2 sentences explaining what external service, platform, or tool this connects and how data flows in or out of Daemonic Brain.

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- List any additional requirements (API keys, bot tokens, service accounts)

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
INTEGRATION NAME -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR DAEMONIC BRAIN SETUP (only the lines your integration reads)
  Brain REST URL:        ____________  (BRAIN_URL — e.g. http://127.0.0.1:8000/api)
  Brain access key:      ____________  (BRAIN_KEY — the scope your integration needs)

PROVIDER KEY (only if your integration calls a hosted model)
  OpenRouter API key:    ____________  (OPENROUTER_API_KEY — your brain's own,
                                        if it runs hosted models; else a new one)

GENERATED DURING SETUP
  (list service-specific values: bot tokens, channel IDs, webhook URLs, etc.)

--------------------------------------
```

List only what your integration reads, by the environment name it reads it as, under the place the reader gets it: their brain's setup, a provider, or another integration's app (a heading of its own, such as `FROM YOUR SLACK CAPTURE APP`).

## Steps

1. Set up the external service (API key, bot token, webhook URL, etc.)
2. Run the integration code: one HTTP process under Bun beside the brain's compose stack, reached by URL, a client of the brain's REST core ([Run a Vendored Server](../../primitives/deploy-remote-mcp/)). Operations, tables or GUI pages added to the brain itself are a plugin instead ([plugins/README.md](../../plugins/README.md))
3. Configure the connection
4. Test with a sample capture/query
5. ...

## Expected Outcome

Describe what should happen when the integration is working. What does a successful capture look like? How can the user verify data is flowing correctly?

## Troubleshooting

**Issue: [Common problem]**
Solution: [How to fix it]

**Issue: [Another common problem]**
Solution: [How to fix it]

**Issue: [Third common problem]**
Solution: [How to fix it]

## Tool Surface Area

> If this integration exposes MCP tools, it adds to your AI's context weight. See the [MCP Tool Audit & Optimization Guide](../../docs/05-tool-audit.md) for strategies on managing your tool count as your brain grows.
