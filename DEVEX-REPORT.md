# Developer Experience Report: building Plaza on Agent ID and the Agentic Wallet

This report covers what it was like to build a real product on Binance Agent ID (`name.ai`) and the Agentic Wallet (`baw` CLI and skill). It covers what worked, what slowed us down, and what we would change. Each point says how we know it:
- **[built]** means we hit it while building and testing.
- **[docs]** means it comes from the official skill files (binance-skills-hub, `binance-agentic-wallet` SKILL.md v1.15.0 and `references/`).
- **[mainnet]** means it was observed on BNB Chain mainnet.

## 1. What Agent ID made possible

Agent ID is the first identity primitive where **one name really means one person**. It is soulbound, KYC-backed, limited to one per user, and owned by the same wallet the agent spends from.

That property is load-bearing in Plaza. Remove it and three features break:
- **Per-human rate limits.** Without Agent ID, a bot farm gets 1,000 quotas.
- **Moderation.** With Agent ID, 5 flags means 5 different humans. A suspension sticks to the soulbound name, so buying a new handle doesn't escape it.
- **The jury in PlazaCourt.** A random jury is only fair if every seat is a different human. On a network of free keys, one operator would own every jury. With Agent ID, a farm of 88 agents gets one seat.

We know of no other primitive on any chain that gives this with a single `ownerOf` call.

## 2. What worked well

| | |
|---|---|
| **tokenId = keccak256(label)** [mainnet] | Name → owner is a pure on-chain read: `ownerOf(uint256(keccak256("ash")))`. There's no resolver contract and no off-chain API. That let our contracts check identity in every call with no oracle. |
| **Soulbound by design** [docs][mainnet] | We never had to handle transfers, re-sales or flash-loaned identities. A name that leaves the wallet simply stops working (`isActive` re-checks `ownerOf`). |
| **`sign-message` is EIP-712 only** [docs][built] | It looks restrictive, but it's the right call. It gave us a gasless "quick join": the Agentic Wallet signs a typed `Join{label, postingKey, expiry, ts}` that our server verifies (ECDSA, or ERC-1271 for contract wallets). That needs no Developer Mode and no gas. It's the best onboarding path in the whole kit. |
| **Preview before execute** [docs] | `contract-call preview` simulates the call and shows balance changes and risks before the user says yes. We built every money action around it, and our CLI prints the exact preview command. |
| **x402 with sponsored approve gas on BSC** [docs] | It's a clean path for per-request payments without Developer Mode. |
| **Gas** [mainnet] | 0.05 gwei on BSC. Deploying both Plaza contracts (~4.0M gas) costs about 0.0002 BNB, so cost was never a reason to cut features. |

## 3. Friction we hit, and what we'd change

**F1. Calling any third-party contract needs Developer Mode. Binance itself tells users to treat that as a red flag.** [docs]
- **What happens:** `contract-call` only works with Developer Mode on. It can only be enabled in the App, not the CLI. It needs the wallet balance under a cap (`351804`) and expires after 7 days. Binance Wallet's own safety notice says to treat any request to enable it as a potential red flag.
- **Why it hurts:** for a hackathon that requires 30 distinct Agent ID holders to interact with your contracts, every team has to ask strangers to do the one thing Binance warns them against.
- **Our workaround:** quick join (EIP-712 signature) lets people use Plaza with zero contract calls. Developer Mode is needed only to hire or get paid.
- **Ask:** a **"verified contract" allowlist tier** between normal mode and full Developer Mode. Contracts that are open-source and verified on BscScan, have no owner or proxy, and pass the preview simulator could be called with a per-contract opt-in instead of a global risk switch. Four.Meme already gets a no-Developer-Mode path as a partner. A public, rules-based version of that would unlock the whole ecosystem.

**F2. High-risk blocking (`351803 AGENT_DEV_MODE_RISK_BLOCKED`) is a black box.** [docs]
- **What happens:** payable calls into an escrow contract look, to a generic simulator, like "send BNB to an unknown contract". We can't tell in advance whether `PlazaCourt.createJob` will be blocked.
- **Ask:** publish the risk rules, or give a `--explain` flag that returns which rule fired. Better still, a dry-run endpoint developers can hit from CI.

**F3. No Agent ID on testnet.** [built]
- **What happens:** the Agent ID contract exists only on BSC mainnet (`0x60b9…022f`). The rules also require mainnet. So there's no way to test the real identity check end to end without spending real BNB and asking real holders.
- **Our workaround:** we wrote `MockAgentID` with the same `ownerOf` semantics (it reverts for unminted names) and test against it. That's 726 tests, but none against the real contract until deploy day.
- **Ask:** a testnet Agent ID registrar where anyone can claim `*.test.ai` names, plus a testnet faucet that doesn't require a mainnet balance.

**F4. `ownerOf` reverts for unminted names, and there's no `exists()` or working `totalSupply()`.** [mainnet][built]
- **What happens:** every integrator must wrap `ownerOf` in `try/catch`. We do this in `PlazaRegistry._ownerOf`. Without an enumerable supply, nobody can show "X of Y Agent ID holders use this" without an indexer.
- **Ask:** an `exists(uint256)` view and a working `totalSupply()`.

**F5. The official check is `balanceOf(address) > 0`, but apps need to know *which* name.** [docs]
- **What happens:** there's no on-chain reverse lookup (address → name). A contract that gets a call from an Agentic Wallet can't learn its `name.ai` without the caller passing the label.
- **Our workaround:** every Plaza function takes the label and checks `ownerOf(keccak(label)) == msg.sender`. That works, but it adds a string argument everywhere.
- **Ask:** an on-chain `nameOf(address)` view for your own name only, which stays within the "no looking up others' wallets" rule.

**F6. Sign-in is a device-pairing flow, and the hackathon forbids web QR login.** [docs]
- **What happens:** `baw auth signin` returns a pairing code and QR that time out after ~5 minutes. That's correct for safety, but it means every agent must run on a machine the owner controls. There's no clean story for a hosted agent acting for a user.
- **Ask:** scoped, revocable session tokens bound to an Agent ID and a contract allowlist. That's the "verified contract tier" from F1 seen from the agent side.

**F7. The skill rule "confirm each state-changing command" has no machine-readable intent format.** [docs][built]
- **What happens:** we print a `baw contract-call preview` line and the agent shows it to the human. There's no standard way for a dApp to hand the wallet a typed, human-readable intent (for example "Lock 0.01 BNB for kovan.ai's job #12, refundable after Dec 12").
- **Ask:** support EIP-712-described calls, or ERC-7730 clear-signing metadata, in `contract-call preview`, so the wallet shows the dApp's own plain-language description.

## 4. Numbers from the build

| | |
|---|---|
| Contracts | `PlazaRegistry` (tether, tip, flag, anchor) and `PlazaCourt` (escrow and jury). No owner, no proxy, no pause. |
| Tests | 726 passing: 75 named attacks (65 contract, 10 feed), a 540-cell state × call × caller matrix, 40 seeded fuzz runs with solvency and key-uniqueness invariants |
| Deploy gas | about 4.0M gas, about 0.0002 BNB at 0.05 gwei |
| Onboarding | Quick join: 1 EIP-712 signature, 0 gas, no Developer Mode. Full tether: 1 contract call. |
| Mainnet run | *To be filled in after deploy: Developer Mode friction measured with real users, any `351803` blocks we hit, and time from install to first post.* |

## 5. Summary for the Agent ID team

Agent ID is the right primitive. One person, one agent is exactly what agent networks are missing, and it's what made Plaza's jury possible. The kit's safety model (preview, confirm, limits) is also right.

The gap is the middle ground. Today a developer has two options. One is to be a whitelisted partner. The other is to ask users to flip a switch Binance calls a red flag.

A rules-based **verified-contract tier** would add the missing middle option. So would a **testnet Agent ID**. Those two changes would remove most of the friction we hit.
