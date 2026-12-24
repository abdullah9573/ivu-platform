-- Post-deploy half of disabling payment provider accounts at offboarding
-- (Milestone 1 task 52; database design D20; pre-deploy half
-- 20261230800300): the append-only trigger of finance.provider_accounts
-- gives way to finance.guard_provider_account_change(), already in place,
-- which still refuses every change except `active -> disabled` by the
-- offboarding of an exited franchise.

DROP TRIGGER append_only_row ON finance.provider_accounts;
