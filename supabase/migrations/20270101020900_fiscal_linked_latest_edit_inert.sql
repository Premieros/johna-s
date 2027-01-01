-- Compose verified order edit and linked settlement stages; still disabled.
BEGIN;
ALTER TABLE private.fiscal_linked_sale_source ADD COLUMN order_edit_seq bigint;
ALTER TABLE private.fiscal_linked_sale_source ADD CONSTRAINT fiscal_linked_sale_edit_fk
 FOREIGN KEY(order_id,order_edit_seq) REFERENCES private.fiscal_order_edit_source(order_id,edit_seq);
DO $bind$
DECLARE d text;t text;
 old_digest constant text:=$m$IF v_digest IS DISTINCT FROM v_created.initial_items_digest OR v_send IS DISTINCT FROM v_sent.sends_digest$m$;
 new_digest constant text:=$m$IF v_digest IS DISTINCT FROM private.fiscal_order_latest_items_digest(p_order,p_branch,p_shift,v_day,v_created.initial_items_digest)
 OR (EXISTS(SELECT 1 FROM private.fiscal_order_edit_source WHERE order_id=p_order)
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_order_edit_source q WHERE q.order_id=p_order
 AND q.edit_seq=(SELECT max(z.edit_seq) FROM private.fiscal_order_edit_source z WHERE z.order_id=p_order)
 AND q.branch_id=p_branch AND q.shift_id=p_shift AND q.effective_date=v_day AND q.actor_id=auth.uid()
 AND q.new_items_digest=v_digest))
 OR v_send IS DISTINCT FROM v_sent.sends_digest$m$;
 old_insert constant text:=$m$INSERT INTO private.fiscal_linked_sale_source(sale_id,order_id,branch_id,shift_id,effective_date,actor_id,operation_key,request_hash,journal_id,amount)
 VALUES(p_sale,p_order,p_branch,p_shift,p_day,auth.uid(),p_key,p_hash,v_journal,p_amount);$m$;
 new_insert constant text:=$m$INSERT INTO private.fiscal_linked_sale_source(sale_id,order_id,branch_id,shift_id,effective_date,actor_id,operation_key,request_hash,journal_id,amount,order_edit_seq)
 VALUES(p_sale,p_order,p_branch,p_shift,p_day,auth.uid(),p_key,p_hash,v_journal,p_amount,
  (SELECT max(edit_seq) FROM private.fiscal_order_edit_source WHERE order_id=p_order));$m$;
BEGIN
 d:=pg_get_functiondef('private.fiscal_linked_sale_enter(uuid,uuid,uuid,uuid,text,text,numeric,numeric,text)'::regprocedure);
 t:=pg_get_functiondef('private.fiscal_linked_sale_touch(uuid,uuid,uuid,date,text,text,uuid,numeric)'::regprocedure);
 IF cardinality(string_to_array(d,old_digest))<>2 OR cardinality(string_to_array(t,old_insert))<>2
 THEN RAISE EXCEPTION 'fiscal linked latest edit source drift'; END IF;
 EXECUTE replace(d,old_digest,new_digest);EXECUTE replace(t,old_insert,new_insert);
END $bind$;
COMMIT;
