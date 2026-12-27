-- Emergency reverse of the one reconciled display query, not data.
DO $reverse$
DECLARE fn regprocedure := 'public.get_kitchen_queue(text,uuid)'::regprocedure;
 body text := (SELECT prosrc FROM pg_proc WHERE oid=fn);
 def text := pg_get_functiondef(fn);
BEGIN
 IF md5(body)<>'2236c83066982a54977484adf52bbe2f' THEN RAISE EXCEPTION 'JONAS_KDS_QUEUE_ROLLBACK_DRIFT'; END IF;
 def:=replace(def,'COALESCE(oks.sent_at, o.kitchen_sent_at, o.created_at)',
   'COALESCE(o.kitchen_sent_at, MIN(oks.sent_at) OVER (PARTITION BY o.id), o.created_at)');
 def:=replace(def,'MAX(ai.queue_at)','MIN(ai.queue_at)');
 EXECUTE def;
 IF (SELECT md5(prosrc) FROM pg_proc WHERE oid=fn)<>'47cc3bad107851d6b2a0719515ee44bf' THEN
  RAISE EXCEPTION 'JONAS_KDS_QUEUE_ROLLBACK_MISMATCH';
 END IF;
END
$reverse$;
NOTIFY pgrst,'reload schema';
