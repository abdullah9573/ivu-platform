---
paths:
  - '**/*.spec.*'
  - '**/*.test.*'
  - '**/test_*.py'
  - '**/*_test.go'
---

# Test rules

- **Name tests by behaviour** and cite requirement IDs where the project uses them, for example `it('refuses a second settlement of the same payment (FR-PAY-012)')`.
- **Only clearly fake data:** `+10000000000`, "Example Seller", `example.com` emails. Never real names, numbers or IDs.
- **No mocks of our own database code in database tests.** Use a real database (for example through Testcontainers). Fake only outside companies, through fake providers.
- **Each test sets up its own data** and does not depend on another test's order.
- **Money, statuses, permissions and approvals** get their tests written before the code.
- **Time:** inject a clock. Never depend on the real current time or time zone; store and compare in UTC.
