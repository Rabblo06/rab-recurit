-- down: defaults only. The function stays, because the bootstrap owns it and leaving it is harmless.
ALTER TABLE core.audit_log       ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.login_history   ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.refresh_token   ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.notification    ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.push_delivery   ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.email_outbox    ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.realtime_event  ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.worker_event    ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.stored_file     ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.ai_message      ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.ai_usage        ALTER COLUMN id SET DEFAULT gen_random_uuid();
