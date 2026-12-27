-- How the harness changed a command before sending it ("took action 5, the
-- one these fields fit", "filled in the missing field"); NULL when it went as
-- the model chose. Without it, a corrected command reads as the model's own.
ALTER TABLE actions ADD COLUMN adjusted TEXT;
