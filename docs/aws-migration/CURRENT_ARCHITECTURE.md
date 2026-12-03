# Current architecture (before AWS)

The verified, detailed description is [docs/audit/PROJECT_ARCHITECTURE.md](../audit/PROJECT_ARCHITECTURE.md) (21 Nov 2026). The Manager re-checked it against the code on 30 Nov 2026 and found it accurate, with one update: there are 13 migrations (001–013; 012 and 013, the waiter orders, were added during this project), not 10.

The runtime diagram, in-process state and the integration list are summarised in [PROJECT_DISCOVERY.md](PROJECT_DISCOVERY.md) § Runtime architecture. The target architecture is in [AWS_MIGRATION_PLAN.md](AWS_MIGRATION_PLAN.md) and [AWS_ARCHITECTURE.md](AWS_ARCHITECTURE.md).
