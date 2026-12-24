# Recipe Name

> One-line description of what this recipe does.

## What It Does

1-2 sentences explaining the capability this adds to Daemonic Brain.

## Prerequisites

- Working Daemonic Brain setup ([guide](../../docs/01-getting-started.md))
- List any additional requirements (API keys, tools, services)
- If this recipe depends on a reusable skill from `skills/`, link it here and declare it in `metadata.json` via `requires_skills`

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
RECIPE NAME -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR DAEMONIC BRAIN SETUP (only the lines your recipe reads)
  Postgres URL:          ____________  (DATABASE_URL — for a schema or a db/ script)
  Brain REST URL:        ____________  (BRAIN_URL — e.g. http://127.0.0.1:8000/api)
  Brain access key:      ____________  (BRAIN_KEY — the scope your recipe needs)

PROVIDER KEY (only if your recipe calls a hosted model)
  OpenRouter API key:    ____________  (OPENROUTER_API_KEY — your brain's own,
                                        if it runs hosted models; else a new one)

GENERATED DURING SETUP
  (list recipe-specific values: API keys, file paths, etc.)

--------------------------------------
```

List only what your recipe reads, by the environment name it reads it as, under the place the reader gets it: their brain's setup, a provider, or another integration's app (a heading of its own, such as `FROM YOUR SLACK CAPTURE APP`). A recipe that works through the AI client's brain connector lists `Daemonic Brain MCP server connected: yes / no` in place of the brain's lines.

## Steps

1. First step — be specific and copy-paste ready
2. Second step
3. Third step
4. ...

## Expected Outcome

Describe what the user should see when this is working correctly. Be specific — what query should return results? What should appear in their database? What should the output look like?

## Troubleshooting

**Issue: [Common problem]**
Solution: [How to fix it]

**Issue: [Another common problem]**
Solution: [How to fix it]

**Issue: [Third common problem]**
Solution: [How to fix it]
