-- Post-deploy of Milestone 2 task 7 (database design D20): the all-or-none
-- check of an invoice's award text, added NOT VALID in 20270115000000, is
-- validated. Invoices issued before that migration carry none of the four
-- columns, so every row passes.
ALTER TABLE finance.invoices VALIDATE CONSTRAINT invoices_award_text;
