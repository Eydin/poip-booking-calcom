# kysely

The web app and API v2 use the same PostgreSQL connection retry for Prisma and Kysely. A transient network or database-startup error during checkout gets one retry after 1 to 1.25 seconds. If checkout fails again, the caller receives the second error.

The retry stops at checkout: statements and transaction commits are never replayed, since PostgreSQL may have executed them even if the response was lost.
