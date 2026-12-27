-- Johna-s only: reconcile the deployed queue with the already-reviewed
-- 20261102113000 display-age semantics. The deployed function still had
-- the older per-order window and oldest timestamp, so later kitchen sends
-- could be auto-hidden by the UI. No order, payment, stock or role mutation.
DO $reconcile$
DECLARE
  fn regprocedure := 'public.get_kitchen_queue(text,uuid)'::regprocedure;
  before_body text := (SELECT prosrc FROM pg_proc WHERE oid=fn);
  before_definition text := pg_get_functiondef(fn);
  patched text;
BEGIN
  IF md5(before_body)='2236c83066982a54977484adf52bbe2f' THEN
    -- Fresh canonical replays already have exactly the desired body.
    RETURN;
  END IF;
  IF md5(before_body)<>'47cc3bad107851d6b2a0719515ee44bf' THEN
    RAISE EXCEPTION 'JONAS_KDS_QUEUE_BASELINE_DRIFT';
  END IF;
  patched:=replace(before_definition,
    'COALESCE(o.kitchen_sent_at, MIN(oks.sent_at) OVER (PARTITION BY o.id), o.created_at)',
    'COALESCE(oks.sent_at, o.kitchen_sent_at, o.created_at)');
  patched:=replace(patched,'MIN(ai.queue_at)','MAX(ai.queue_at)');
  EXECUTE patched;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid=fn)<>'2236c83066982a54977484adf52bbe2f' THEN
    RAISE EXCEPTION 'JONAS_KDS_QUEUE_RECONCILE_MISMATCH';
  END IF;
END
$reconcile$;
NOTIFY pgrst,'reload schema';
