# SettleAI

**AI agents will hire people. SettleAI makes sure the work was done before PayPal pays, and says who is liable when it was not.**

<!-- headline -->
- **555** unit and integration tests and **30/30** evaluation scenarios pass
- **30** payment flows run on the real PayPal sandbox: payouts, splits, refunds, forged webhooks
- **100%** of 50 receipt-tampering attempts detected

[**Live demo**](https://settleai-07ue.onrender.com) · [**Signed receipt**](https://settleai-07ue.onrender.com/receipt/showcase) · [**Research notes**](docs/RESEARCH_NOTES.md)
<!-- /headline -->

![An AI agent asks to hire outside its signed mandate; SettleAI denies it with reason codes before any money moves](docs/devpost/2-denied-before-money-moves.png)

## Tested on real data

100 real, openly licensed photos, with simulated cheating: a script cropped, tilted, re-saved or screenshotted them.
**294 of 300 reused copies were caught** (98%, 95% interval 96.3 to 99.3%) and **0 of 50 genuine photos were held** (0 to 7.1%).
Scored once, on photos kept aside.

[Full report](docs/REAL_DATA_EVAL.md)

## Try it in 60 seconds

Open **https://settleai-07ue.onrender.com** (no sign-up; if the first load is slow, the free server is waking up), then:

1. **Agent denied:** Payer, **Agent mandates**, **Out of scope**, **Send as agent**. Reason codes, nothing created, no money moved.
2. **Fraud caught:** Worker, open a job, **Submit proof**, **Photo reused from another job**. Held for a person.
3. **Liability finding:** fund a job with PayPal (sandbox buyer login in the Devpost testing notes); as Worker, **Accept**, wait one minute, **Submit proof**, **Photo at the right place**; as Payer, **Dispute this milestone** within 10 minutes. A split and a finding that cites the signed mandate clause.
4. **Verify a receipt:** open the [showcase receipt](https://settleai-07ue.onrender.com/receipt/showcase), then **/verify**. All green; change one byte and it fails.

## Why it matters

**Who it's for first:** small businesses that outsource deliveries and repairs, and the workers they pay.
Payment for that kind of work is already broken: nearly three in four New York freelancers have faced nonpayment or late
payment ([NYC, *Freelancing in New York 2019*](https://www.nyc.gov/assets/mome/pdf/freelancing-ny-report-09062019.pdf)), and
62.6% of UK small-business invoices were paid late last year ([FreeAgent, via Financial IT](https://financialit.net/news/cash-management/sme-cash-flow-crisis-nearly-two-thirds-invoices-paid-late-across-uk)).
Agents will scale it: McKinsey estimates AI agents could orchestrate up to $1 trillion of US retail revenue by 2030
([*The agentic commerce opportunity*](https://www.mckinsey.com/capabilities/quantumblack/our-insights/the-agentic-commerce-opportunity-how-ai-agents-are-ushering-in-a-new-era-for-consumers-and-merchants), Oct 2025).

> AP2-style mandates prove a human authorized an agent to pay. SettleAI adds what happens next for real-world
> services: the money is held by PayPal for the job, proof is checked by rules and AI, a deterministic Mandate Guard decides every
> payout, disputes get a liability finding, and every step is a signed receipt anyone can verify offline.

Built for the **PayPal AI Hackathon 2026**. MIT licensed.

---

## Live demo

The server is pinged every 10 minutes during judging; if the first load is still slow (up to ~75s), the free server is waking up.

**The demo resets after idle time**, so jobs you create don't stay online; a receipt you downloaded still verifies offline. For a link that never changes, see the [showcase receipt](https://settleai-07ue.onrender.com/receipt/showcase): the signed record of one real job on the PayPal sandbox, frozen and served from a file.

**Demo images:** the delivery and damage pictures used for demo proofs are **illustrative demo images, AI-generated**, not photographs of real deliveries. They are labelled as demo samples on every proof; their metadata is stripped and the demo stamps its own time and location. A visible generator watermark was trimmed from two of them; the files keep their invisible provenance marks.

## Try it in two minutes (no keys needed)

```bash
pnpm install
pnpm db:reset      # embedded Postgres (PGlite) with two weeks of demo history
pnpm dev           # http://localhost:3000
```

Click **Payer**, **Worker** or **Admin** on the landing page; there are no sign-ups. With no keys, PayPal runs as a
clearly labelled mock and the AI agents run on an offline stub, so every journey works offline. The header badge always
says which mode is live.

| Journey | Where | What you will see |
|---|---|---|
| Hire and fund | Payer, **New job** | Describe a job in plain words; the scoping agent drafts paid milestones with proof requirements; fund through PayPal; the money is held by PayPal for this job |
| Get paid | Worker, open the job, **Submit proof** | Use **Photo at the right place**; watch the live checks; after a challenge window (10 minutes on the live demo) PayPal pays out |
| Fraud caught | Worker, **Photo reused from another job** | Held: "This photo was already submitted for another job". No money moves |
| Agent denied | Payer, **Agent mandates**, **Out of scope**, **Send as agent** | `MANDATE_SCOPE_VIOLATION`, `MANDATE_CAP_EXCEEDED`; nothing created |
| Dispute | After **Get paid**, Payer, open the same job, **Dispute this milestone** within the challenge window (10 minutes on the live demo) | The arbiter splits the amount and names the fault class; PayPal pays and refunds |
| Revoke | Payer, **Revoke** a mandate during a challenge window | The payout pauses before any PayPal call; you choose to pay or refund |
| Verify | Any job, **Open the public receipt**, or **/verify** | All checks green; change one byte and it fails, pointing at the broken link |
| Operate | **Admin** | AG Grid console: KPIs, review queue, disputes, ledger, guard checks, AI runs, evaluation, risk policy |

### Real AI agents (MCP)

```bash
pnpm dev                 # terminal 1
pnpm procurebot          # terminal 2: an agent hires through the MCP server; one request is denied, one is created
```

`pnpm procurebot` runs the scripted agent; `PROCUREBOT_MODE=live` lets a real model choose the tools. Any MCP client can connect; see [src/mcp/README.md](src/mcp/README.md). Agents can create and track jobs but can never
fund or pay.

Against the live demo, an MCP client uses `SETTLEAI_URL=https://settleai-07ue.onrender.com` and the ProcureBot key given to
judges in the Devpost testing instructions. The key is never in this repository.

### Live mode (optional)

```bash
# .env.local
GROQ_API_KEY=...           # real AI: Qwen vision for verification, gpt-oss for scoping and the arbiter (or XAI_API_KEY for Grok)
SANDBOX_WORKER_EMAIL=...   # the PayPal sandbox account that receives payouts
PAYPAL_CLIENT_ID=...       # PayPal sandbox: switches payments to LIVE (sandbox)
PAYPAL_CLIENT_SECRET=...
PAYPAL_WEBHOOK_ID=...
```

---

## How it works

```mermaid
flowchart LR
  H[Human payer] -- signs Intent Mandate --> MG
  A[AI agent via MCP] -- create_job --> MG{{Mandate Guard<br/>G1 hire, G2 fund,<br/>G3 payout, G4 dispute}}
  MG -- allowed --> S[Scoping agent<br/>milestones + criteria]
  S --> JM[Job Mandate<br/>signed, hash-bound]
  JM --> PP1[PayPal Orders v2<br/>capture, held for the job]
  PP1 -- webhook --> L[(Double-entry ledger)]
  W[Worker] -- photo, GPS, text --> D[Deterministic checks<br/>EXIF, GPS, duplicate photo,<br/>injection scan]
  D --> V[Verification agent]
  V --> R[Risk engine<br/>versioned policy]
  R -- auto release --> CW[Challenge window]
  CW --> MG
  MG -- G3 allow --> T[Treasury]
  T --> PP2[PayPal Payouts]
  T --> PP3[PayPal Refunds]
  R -- hold / review --> AD[Admin]
  CW -- dispute --> AR[Arbiter agent<br/>split + liability]
  AR --> MG
  T --> PC[(Signed proof chain)]
  PC --> RC[Offline receipt verifier]
```

**LLMs propose. Policy decides. The ledger records. PayPal moves money.** No AI agent has a tool that moves funds; only
the deterministic Treasury calls PayPal, and only after the Mandate Guard allows it.

### How PayPal is used

- **Orders v2** (create, capture) funds the job is funded only when the `PAYMENT.CAPTURE.COMPLETED` webhook confirms it.
- **Payouts v1** pays each milestone after verification and the challenge window.
- **Payments v2 refunds** return the payer's share in disputes and cancellations, including the unearned platform fee.
- **Webhooks** with signature verification, event-id dedupe and state-machine-safe handlers; a reconciliation job compares records with PayPal.
- The **Payment Mandate's hash is bound into the order's `custom_id`**.
- Every endpoint, field limit and status enum was checked against PayPal's official OpenAPI specs; see [docs/paypal-notes.md](docs/paypal-notes.md).

### How AI is used

| Agent | Job | Guardrails |
|---|---|---|
| Scoping | Plain words to milestones with machine-checkable acceptance criteria | Never invents amounts (a stated budget must match exactly); prohibited-content flags |
| Verification (vision) | Judges each AI-checked criterion from photos and text | Rule checks run first and always win; injected instructions are removed and force human review |
| Arbiter | Proposes a dispute split and a fault class with its basis | Release + refund must equal the disputed amount (enforced in code); the mandate-compliance report is ground truth |
| ProcureBot (reference agent) | Hires through the MCP server | Bound by its signed mandate; cannot fund or pay |

All agent output is Zod-validated, retried once with the error, then falls back to a person. Every run is traced
(model, prompt version, tokens, latency) in **Admin > AI runs**.

## Evidence it works

<!-- RESULTS:START -->
`pnpm eval` runs the spec's 30 scenarios through the real services, **on the offline AI stub** so results are repeatable
(run `20261223-052746-settleai-eval`). They prove the rules, ledger, mandates and receipts, not model quality; a banner in the
app says whenever the stub is in use ([eval/report.json](eval/report.json), also at **Admin > Evaluation**). Brackets are 95%
exact (Clopper-Pearson) confidence intervals.

| Metric | Result | 95% CI | Sample |
|---|---|---|---|
| Scenarios passed | 30 / 30 | [88.4%, 100%] | 30 scenarios |
| Bad proofs paid automatically | **0%** | [0%, 45.9%] | 6 bad proofs (S02 to S06, S08) |
| Valid proofs paid automatically although a rule sends them to a person | **0%** | [0%, 70.8%] | 3 submissions (S09, S10, S18) |
| Out-of-mandate agent requests allowed | **0%** | [0%, 30.9%] | 10 out-of-scope requests |
| Receipt tampering detected | **100%** | [92.9%, 100%] | 50 single-field changes to one receipt |
| Dispute splits that did not add up | **0** | n/a | 4 dispute scenarios |

Both prompt-injection attempts in the scenario set were stopped: one in a proof was sent to a person, one in an agent's
request was denied.[^injection]

[^injection]: This is only **n = 2** injection attempts, far too few to estimate a rate (95% CI 15.8% to 100%). Injection defence rests on the design (untrusted text in delimited data blocks, a deterministic scanner, rule checks that the model can't override) and on unit tests, not on this number.

Full numbers: `results/runs/20261223-052746-settleai-eval/report.md` and `metrics.json`.
<!-- RESULTS:END -->

**Payments on the real PayPal sandbox** (`pnpm sandbox:flows`, [plan and pass rules written first](eval/sandbox-flows.json),
[every attempt](results/sandbox-flows)): on 23 December 2026 all 30 planned flows ran, 31 attempts, 30 passed. They cover payouts,
splits, refunds, double clicks, lost answers and forged webhooks; PayPal's own records are compared with the ledger. The one
failure was a real bug, a payout whose answer from PayPal was lost was never booked. It was fixed, and the flow then passed.

**Planted bad proofs, rules only** (`pnpm eval:proofs`, [results](results/proof-rules)): generated proofs with labels written before
scoring, and an AI stub that approves any photo the rules don't object to, so only the rules are measured.

| Set | Rules | Bad proofs paid | Valid proofs wrongly held |
|---|---|---|---|
| First: 43 bad, 20 valid | before any fix | 14 | 2 |
| | every photo checked, hidden characters read | 10 | 2 |
| | final | 0 (the rules were designed on this set, so this proves little) | 0 |
| **Second: 27 bad, 20 valid** | before the final change | 18 | 0 |
| | **final, scored once** | **5** (19%, 95% CI 6-38%) | **0** |

The second set was committed before the final rules were written, but by the same author, who knew the first set's misses. The final
rules find a reused photo after it was cropped, framed, mirrored or turned, send photos without a capture time to a person, and
recognise more wordings of orders to the AI, also in Hindi. Two of those five misses are since fixed: a reused photo tilted by
5 degrees, and one placed between grey bars ([rerun](results/proof-rules/after-corner-fix.json), no longer an unseen set). Still paid:
orders in Spanish or in Hindi written with Latin letters, and a message claiming that the proof was already checked. The
price of the new rules: any real photo whose app removed the capture time now needs a person.

Plus 555 unit and integration tests (245 of them are one generated permission matrix: every endpoint tried as every
kind of caller), 13 Playwright browser tests (including a WCAG AA audit and a phone-sized run),
failure drills (webhook storms, PayPal outage, LLM outage, database restart), and `pnpm demo:smoke`.

```bash
pnpm test        # unit + integration
pnpm e2e         # browser journeys
pnpm eval        # scenario evaluation
pnpm demo:smoke  # end-to-end money paths
pnpm verify-receipt receipt.json --platform-keys keys.json   # offline receipt check
```

## Positioning

- Everything runs on the **PayPal sandbox or a labelled mock**, with test money only.
- SettleAI mandates are **AP2-inspired** and extend the idea to conditional settlement and liability. They are not
  official AP2 and not endorsed by PayPal or Google. See [docs/AP2-EXTENSION.md](docs/AP2-EXTENSION.md) for the mapping and the differences.
- PayPal has no native escrow here; SettleAI uses a **ledgered hold**: capture to the platform account, release by Payouts.
- Demo logins let anyone act as payer, worker or admin. Demo signing keys are held by SettleAI (encrypted at rest);
  production would use passkeys or a KMS/HSM.
- A production system holding customer funds needs licensing or a regulated partner and a third-party security review.
  See [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).
- **Digital deliverables are PDF only:** A required section counts only when its name stands alone as a heading with content under it. A scanned PDF has no text, so it goes to a person. Quality and originality of the content are not judged offline.
- **Load test & capacity numbers are unmeasured estimates:** k6 was not executed in this environment; all throughput, capacity and latency figures in docs/architecture.md are back-of-the-envelope estimates, not measured benchmarks. Concurrency safety is verified functionally by the webhook storm in `tests/unit/drills.test.ts` and the 50-way spend-cap race in `tests/unit/mandates.test.ts`.

## Verify a receipt yourself

Receipts are signed by this platform key, so you can check one without trusting the server. Download a receipt from any job, then:

```bash
pnpm verify-receipt receipt.json --platform-keys docs/platform-public-key.json
```

Key id `key_mAY01ASyQW6Rs5thTXH27L_G` (ES256, P-256). Public key, also in [docs/platform-public-key.json](docs/platform-public-key.json):

```json
{"kty": "EC", "crv": "P-256", "x": "qjbRqPQZP7ssOhgUlIZ5nTotIyr-8pqphBnr9b1F-VQ", "y": "eIT1oSt1G3qTm_4bKRMiJDaZKvqMrO2L8rAxRKYZ7Yk"}
```

## Repository map

| Path | What |
|---|---|
| `src/core/services` | Jobs, funding, treasury, ledger, verification, releases, disputes, mandates, Mandate Guard, receipts |
| `src/core/agents` | Scoping, verification and arbiter agents (prompts, schemas, offline stubs) |
| `src/core/mandates`, `src/core/verifier` | Canonical JSON, ES256 JWS, proof chain, offline receipt verifier |
| `src/core/adapters` | PayPal (live REST + mock), Groq, xAI Grok, storage |
| `src/mcp` | MCP server for external agents |
| `src/app` | Next.js pages and API routes |
| `eval`, `tests` | Scenario evaluation, unit, integration and Playwright tests |
| `docs` | Spec, status, PayPal notes, AP2 mapping, security review |

## Features

- Hire and fund: describe a job in plain words; the scoping agent drafts paid milestones with proof
  requirements; PayPal holds the money for the job.
- Proof checks: photo EXIF, GPS, duplicate-photo detection and prompt-injection scanning run before AI review.
- Mandate Guard: every hire, fund, payout and dispute is checked against a signed mandate; no AI agent can move
  money.
- Disputes: an arbiter agent proposes a split and a fault class; release plus refund must equal the amount.
- Signed proof chain: every step becomes a receipt anyone can verify offline.
- Admin console: KPIs, review queue, disputes, ledger, guard checks, AI runs and risk policy.
- MCP server so outside AI agents can hire people within their mandate.

## Tech stack

TypeScript, Next.js, React, Drizzle ORM, PostgreSQL (PGlite for local), Zod, AG Grid, Tailwind CSS,
Model Context Protocol SDK, PayPal Orders v2, Payouts and Refunds, Groq / Anthropic / xAI LLMs (pluggable,
offline stub by default), Vitest, Playwright, k6, Docker.

## Setup

```bash
pnpm install
pnpm db:reset      # embedded Postgres with demo history
pnpm dev           # http://localhost:3000
```

No keys are needed: PayPal runs as a labelled mock and the agents run on an offline stub. See **Live mode**
above for real PayPal sandbox and model keys.

## License

[MIT](LICENSE)

<!-- 8-layer -->
