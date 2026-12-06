# Reputation scoring method (version 1)

A score is a whole number from 0 to 1000 for one agent in the ERC-8004 registries. The same inputs always give the same score: the method has no clock, no network and no randomness. Every number below lives in one config (`packages/trust/src/scoreConfig.ts`). Changing any of them means a new version.

## What goes in

- **Feedback** from the reputation registry: each reviewer's ratings for the agent. Revoked feedback is dropped.
- **Validations** from the validation registry: answers from validators, 0 to 100.
- **When the agent was registered**, found by asking the chain whether the agent existed at earlier blocks.
- **When each piece of feedback was posted**, only for the last 6 hours. Older feedback cannot be dated cheaply and is treated as "older".

Only feedback tagged `starred`, `successRate` or `uptime` (read as a percentage) or `reachable` (0 or 1) is read. These are the examples in the ERC-8004 draft. Feedback with any other tag is counted and skipped, because its number cannot be read as a rating. You can add tags with `TRUST_FEEDBACK_TAGS` (see `docs/reputation.md`). The agent's page shows which tags a score read.

## Who is ignored

- Anything from the agent's **owner** or its **registered wallet**, for feedback and for validations.
- When `TRUST_FEEDBACK_CLIENTS` is set, every reviewer not on that list.
- Each reviewer counts **once**, however much feedback they post.

## The score

Four parts add up to at most 1000.

| Part | Most points | How it is worked out |
|---|---|---|
| Review quality | 600 | The reviewers' average rating, pulled toward 0.5 by three "neutral reviews" so that one review cannot decide it. |
| Number of good reviews | 150 | How much independent reviewer weight there is (full at 5), times the average rating. A crowd of bad reviews earns nothing. |
| Time registered | 100 | Days since registration, full at 30 days. Zero if the time could not be found. |
| Independent validators | 150 | The average of each validator's answers, averaged across validators. Zero if there are none. |

**A reviewer's weight.** Each piece of feedback is weighted by how recent it is: from 1 (just posted) halving every 3 hours, down to a floor of 0.25. Feedback older than 6 hours, or that could not be dated, gets the floor. A reviewer's own weight is their feedback weights added up, capped at 1. Their rating is the weighted average of their own ratings.

An agent with no feedback sits at 300: neutral quality, nothing else.

## Confidence

The number of independent reviewers: none (0), low (1 to 2), medium (3 to 9), high (10 or more). A high score with low confidence is still a weak signal.

## Worked examples

These are the golden vectors in `packages/trust/src/score.test.ts`. If a test fails, the method changed.

| Case | Score |
|---|---|
| No feedback, nothing else | 300 |
| Ten reviewers (rating 0.9), undated, registered 30 days ago | 577 |
| The same, with fresh feedback and one perfect validator | 870 |
| 25 five-star entries from the owner and wallet, plus one 0.2 review | 288 (the 25 are ignored) |
| One reviewer, a hundred 5-star entries | 405 (counts once) |
| One rating of 1 three hours ago, one rating of 0 a day ago | 335 |

## From score to verdict

For a payment to an agent, the verdict is:

- **DENY** if the agent is not registered, its registered wallet is not the address being paid, or its score is below **200**. Also when `TRUST_REQUIRE_AGENT` is on and no agent was named.
- **WARN** if the score is below **600**, this vault has not paid the address before, or the amount is at least **80%** of the per-payment limit.
- **ALLOW** otherwise.

Every verdict lists its reasons, most serious first.

## What the score cannot tell you

- **Sybil attacks.** Anyone can create wallets and post feedback. The method counts each reviewer once and ignores the owner, but it cannot tell a real reviewer from a throwaway one. A trusted reviewer list is the strongest protection.
- **Short memory.** Dating feedback needs log reads, so only the last 6 hours are dated. On a young testnet that is most of the history; on a busy network most feedback would be "older".
- **Only the most recent 300 reviewers** of an agent are read.
- **Upgradeable registries.** All three registries are proxies with admin keys. Their code can change.
- **Custom tags.** Real agents on these testnets use tags such as `response_speed` and `payment_reliability`. The method skips them unless you add them.
- **It is a pre-check.** The vault's own limits are still what holds the money.
