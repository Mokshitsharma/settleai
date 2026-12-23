# Data and models

Author: Mokshit Sharma

## Data

`eval/scenarios.json` defines the scenarios. Demo history comes from `src/core/db/seed-history.ts`. All money is sandbox or mock.

## Models

Scoping, verification and arbiter agents in `src/core/agents`, selected by `LLM_PROVIDER` and `LLM_MODEL`, with offline stubs. Inputs and outputs follow the schemas in that folder.

## Evaluation

The README reports results from run `20261223-052746-settleai-eval` (`pnpm eval`, offline stub, 30 of 30 scenarios passed).

## Limitations

Sample sizes are small: for example, 2 prompt-injection attempts and 6 bad proofs.
