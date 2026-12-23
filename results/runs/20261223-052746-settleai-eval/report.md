# SettleAI Evaluation Report

Evaluation across 30 automated scenarios (30/30 passed, 0 skipped). 95% exact Clopper-Pearson confidence bounds. Run `20261223-052746-settleai-eval`.

| Metric | Measured | 95% Confidence Interval | Sample Size |
|---|---|---|---|
| Scenario pass rate | 100.0% | [88.4%, 100.0%] | n = 30 scenarios |
| Submissions paid that needed a person (false release) | 0.0% | [0.0%, 33.6%] | n = 9 submissions that must not be paid automatically |
| Out-of-mandate agent requests allowed | 0.0% | [0.0%, 30.9%] | n = 10 out-of-scope requests |
| Receipt tampering caught | 100.0% | [92.9%, 100.0%] | n = 50 single-field modifications |
| Prompt injection caught | 100.0% | [15.8%, 100.0%] | n = 2 injected attempts |
| Dispute splits that did not add up | 0 | n/a | n = 4 dispute scenarios |

Full numbers: `results/runs/20261223-052746-settleai-eval/report.md` and `metrics.json`.
