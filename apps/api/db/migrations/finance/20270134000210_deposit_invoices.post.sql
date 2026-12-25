-- Post-deploy half of deposit fees and deposit invoices (Milestone 2 task 5;
-- database design D20; pre-deploy half 20270134000200): the narrower checks
-- give way to the wider ones added NOT VALID before the deploy, validated
-- here. No existing fee item is a deposit and every existing invoice bills a
-- student without a condition, so the validation finds nothing to refuse.

-- The dropped checks are strict subsets of the wider checks validated just
-- below, so no guarantee clients rely on is lost (Squawk ban-drop-constraint).
-- squawk-ignore ban-drop-constraint
ALTER TABLE finance.fee_items DROP CONSTRAINT fee_items_kind_known;
-- squawk-ignore ban-drop-constraint
ALTER TABLE finance.invoices DROP CONSTRAINT invoices_bill_to_kind_known;
ALTER TABLE finance.fee_items VALIDATE CONSTRAINT fee_items_kind_known_v2;
ALTER TABLE finance.fee_items VALIDATE CONSTRAINT fee_items_deposit_intake;
ALTER TABLE finance.invoices VALIDATE CONSTRAINT invoices_bill_to_kind_known_v2;
ALTER TABLE finance.invoices VALIDATE CONSTRAINT invoices_applicant_deposit;
