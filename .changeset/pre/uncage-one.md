---
"@uncage/agent": major
"@uncage/cli": major
"@uncage/client": major
"@uncage/hub": major
"@uncage/protocol": major
"@uncage/react": major
"@uncage/react-ui": major
"@uncage/runtime-acp": major
"@uncage/runtime-claude": major
"@uncage/runtime-codex": major
---

Uncage 1.0 rebuilds the Hub, agent, CLI, runtime adapters and browser clients on the 1.0 protocol. The CLI supports Local Mode with `uncage serve` and connects to sites with `uncage connect`. A site can run on Node with PostgreSQL and Redis, or run the Hub over HTTP in a serverless environment.

This major version requires a fresh installation. Uninstall the 0.x agent and service, then pair each site again. Local agent state and the 0.x protocol do not carry over.
