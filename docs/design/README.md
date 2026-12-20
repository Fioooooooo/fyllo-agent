# Fyllo: technical design

Fyllo is a runtime-agnostic Node.js framework for building "super-agent" systems. A thin **router** and many isolated **workers** act on events from any system that implements the framework's interfaces. The design takes the ideas in DeepSeek's Super-agent research ([the original article](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg), in Chinese) and generalizes them into a library. Applications are built on top of it.

**Scope:** these documents define Fyllo's vocabulary, architecture and target behavior. They are not a list of features in the current release. For supported APIs, examples and limitations, start with [Using Fyllo](../usage/README.md). **Open** marks an unresolved question. Git history records changes.

## Read in order

Each document uses only concepts from the ones before it.

| # | Document | Contents |
|---|---|---|
| 00 | [Overview](00-overview.md) | Goals, principles, example scenarios, architecture at a glance |
| 01 | [Domain model](01-domain-model.md) | Concepts, the rules each one keeps, state machines |
| 02 | [SPI](02-spi.md) | The interfaces applications implement, and package layout |
| 03 | [Playbooks](03-playbooks.md) | How applications define work: matching, stages, evidence, approvals, hooks |
| 04 | [Engine](04-engine.md) | How the framework runs: event flow, router, workers, durability, recovery, context |
| 05 | [Safety](05-safety.md) | Authority, action risk levels, approvals, credentials, isolation, budgets |
| 06 | [Scenario: bug fix](06-scenario-bugfix.md) | GitHub issue → reproduce → fix → PR |
| 07 | [Scenario: incident](07-scenario-incident.md) | Monitoring alert → investigate → remediate → incident log |
| 08 | [Testing](08-testing.md) | How Fyllo itself is tested: test levels, fakes, live checks |

## Naming

The framework is called **Fyllo**. Packages are published under the `@fyllo-agent/*` scope (`@fyllo-agent/core`, `@fyllo-agent/testing`, adapters as `@fyllo-agent/<kind>-<name>`); see [02](02-spi.md#packages). The name is invented and has no meaning of its own.
