-- Post-deploy half of the staff invitation email (Milestone 2 task 3;
-- database design D20; pre-deploy half 20270113500000): the two checks added
-- NOT VALID before the deploy are validated here. Rows made before it have
-- no address and token_attempt 0, so the validation finds nothing to refuse.

ALTER TABLE core.invitations VALIDATE CONSTRAINT invitations_token_attempt_nonnegative;
ALTER TABLE core.invitations VALIDATE CONSTRAINT invitations_email_enc_key;
