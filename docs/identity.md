# Agent identity (KYA)

Phoenix can check that an agent is registered with the same wallet the vault pays through. It reads the ERC-8004 identity registry on the active network.

## The check

An agent is **verified** for a vault when the registry's verified wallet for that agent is the vault's operator. Everything else is **not verified**, with a plain reason:

- no agent with that id is registered
- the agent has no verified wallet (the registry clears it whenever the agent is transferred)
- the registry lists a different wallet

The registry only accepts a wallet other than the registrant after that wallet signs a message proving it controls the key. That signed proof is what gives the check its meaning. The registries are upgradeable (they have admin keys), so the check trusts whoever holds those keys.

Agent ids start at 0. The registry cannot be searched by wallet, so the lookup always starts from an agent id. Set `PHOENIX_AGENT_ID` to your own agent's id and the dashboard checks it on load.

## The passport

`GET /agents/<agentId>` on the API returns:

- the registry, owner, wallet, and registration address
- the verified or not-verified answer and its reason
- what the agent says about itself (name, description, services), when its registration file loads

A registration file that is refused or does not load never changes the verified answer. If the registry itself cannot be read, the API answers 502 instead of guessing "not registered".

## Registration files are untrusted

The address in the registry is chosen by whoever registered the agent. Phoenix:

- accepts only `https`, `ipfs` (through a gateway) and `data` addresses
- refuses addresses with a login, a non-standard port, a bare IP number, or an internal-looking host name
- looks up the host name first and refuses it if any address is private, loopback, link-local or otherwise internal, and checks every redirect the same way
- stops after 5 seconds, 64 KB or 3 redirects
- keeps only a few known fields as short plain text. Nothing from the file is opened, run, or shown as HTML

The lookup is checked just before the request, so a host that changes its answer in between could still slip through. Run the API without access to internal networks if that matters to you.

Public IPFS gateways may refuse the API's requests when they are busy. Set `IPFS_GATEWAY_URL` to a gateway you trust (an `https` address ending in `/ipfs/`).

## Environment variables

- `PHOENIX_AGENT_ID` optional: the agent id for this vault's operator.
- `IPFS_GATEWAY_URL` optional: gateway for `ipfs://` registration files. Defaults to `https://ipfs.io/ipfs/`.

## Networks

Arc testnet and Hedera testnet both use the same registry addresses (see `docs/unverified-values.md`). Both were read live on 2026-12-06. A network with no registry in `config/` answers "unavailable".
