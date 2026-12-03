begin;

-- Keep financial foreign keys on an anonymous user ID. Never reset a gift,
-- rewrite a receipt or credit a refund in the account-erasure transaction.
create table account_deletions (
  user_id bigint primary key references users(id),
  reference uuid not null unique default gen_random_uuid(),
  deleted_at timestamptz not null default clock_timestamp()
);
revoke all on account_deletions from public;

-- Narrow exceptions to immutable personal history are available only inside
-- the migrator-owned, authenticated command below. Setting a GUC as an API
-- or Worker role cannot confer table ownership.
create function citygo_erasing_account() returns bigint
language sql stable security invoker set search_path=pg_catalog as $$
  select case when current_user=pg_get_userbyid(c.relowner)
    then nullif(current_setting('citygo.erasing_account',true),'')::bigint end
  from pg_class c where c.oid='public.account_deletions'::regclass
$$;

-- Anonymise consent evidence while preserving when and what the user chose.
-- Consumed registration rows contain the old password hash. Once detached
-- from consent/verification evidence they can be physically erased as well.
alter table service_consent_events alter column subject_email drop not null;
do $$
declare constraint_name text;
begin
  select conname into strict constraint_name from pg_constraint
   where conrelid='public.service_consent_events'::regclass and contype='c'
     and pg_get_constraintdef(oid) like '%source%email-registration%registration_id%';
  execute format('alter table public.service_consent_events drop constraint %I', constraint_name);
end $$;
alter table service_consent_events add constraint service_consent_registration_evidence
  check ((subject_email is null and registration_id is null)
      or (subject_email is not null and ((source='email-registration')=(registration_id is not null))));
drop trigger service_consent_evidence_immutable on service_consent_events;
create trigger service_consent_no_delete before delete on service_consent_events
  for each row execute function citygo_guard_service_consent_evidence();
create trigger service_consent_evidence_immutable before update on service_consent_events
  for each row when (public.citygo_erasing_account() is distinct from old.user_id
    or new.subject_email is not null or new.registration_id is not null
    or (to_jsonb(new)-'subject_email'-'registration_id')<>(to_jsonb(old)-'subject_email'-'registration_id'))
  execute function citygo_guard_service_consent_evidence();
-- Normal inserts must continue to carry the original consent identity.
create function citygo_require_consent_subject() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
  if new.subject_email is null then raise exception 'Consent requires its subject' using errcode='23514'; end if;
  return new;
end $$;
create trigger service_consent_subject before insert on service_consent_events
  for each row execute function citygo_require_consent_subject();

-- The original support guards still cover every ordinary update/delete. Allow
-- only erasure of the signed-in owner's request, replies and read cursor.
create or replace function citygo_guard_human_support_reply() returns trigger
language plpgsql security invoker set search_path=pg_catalog as $$
begin
  if tg_op='DELETE' and exists(select from public.human_support_requests
    where id=old.request_id and user_id=public.citygo_erasing_account()) then return old; end if;
  raise exception 'Support replies are append-only' using errcode='23514';
end $$;
drop trigger human_support_reads_guard on human_support_reads;
create trigger human_support_reads_guard before insert or update on human_support_reads
  for each row execute function citygo_guard_support_read();
create trigger human_support_reads_no_delete before delete on human_support_reads
  for each row when (public.citygo_erasing_account() is distinct from old.user_id)
  execute function citygo_guard_support_read();

-- Preserve anti-abuse proof while discarding its encrypted contact value.
-- A transferred proof remains with its current owner until they unlink.
create function citygo_erasing_phone(proof uuid) returns boolean
language sql stable security invoker set search_path=pg_catalog as $$
  select public.citygo_erasing_account() is not null and
    current_setting('citygo.erasing_phone_proof',true)=proof::text
$$;
drop trigger phone_contact_binding_guard on phone_contact_bindings;
create trigger phone_contact_binding_guard before insert or delete on phone_contact_bindings
  for each row execute function citygo_guard_phone_contact_binding();
create trigger phone_contact_binding_change before update on phone_contact_bindings
  for each row when ((public.citygo_erasing_phone(old.id) is not true) or new.protected_phone is not null
    or (to_jsonb(new)-'protected_phone')<>(to_jsonb(old)-'protected_phone'))
  execute function citygo_guard_phone_contact_binding();
drop trigger phone_contact_protected_phone_guard on phone_contact_bindings;
create trigger phone_contact_protected_phone_guard before insert on phone_contact_bindings
  for each row execute function citygo_guard_protected_phone_contact();
create trigger phone_contact_protected_phone_change before update on phone_contact_bindings
  for each row when ((public.citygo_erasing_phone(old.id) is not true) or new.protected_phone is not null)
  execute function citygo_guard_protected_phone_contact();

create function citygo_delete_own_account(token_digest text, verified_hash text)
returns text language plpgsql security definer set search_path=pg_catalog,public,pg_temp as $$
declare
  owner_id bigint;
  account_role text;
  owner_email text;
  receipt uuid;
  change_id uuid;
  binding record;
  proof_id uuid;
begin
  if token_digest is null or token_digest !~ '^[a-f0-9]{64}$' or verified_hash is null
    then return 'unauthorized'; end if;
  -- Match existing login, recovery, phone and role-management lock order.
  perform 1 from account_security_state where id=1 for update;
  select s.user_id into owner_id from sessions s where s.token_hash=token_digest;
  if owner_id is null then return 'unauthorized'; end if;
  perform 1 from users where id=owner_id for update;
  select u.role,c.email into account_role,owner_email from sessions s
    join users u on u.id=s.user_id and u.status='active'
    join user_credentials c on c.user_id=u.id and c.password_hash=verified_hash
    where s.user_id=owner_id and s.token_hash=token_digest and s.expires_at>clock_timestamp() for update of s,c;
  if not found then return 'unauthorized'; end if;
  if account_role<>'user' then return 'protected'; end if;
  perform 1 from agent_threads where user_id=owner_id order by id for update;
  perform 1 from ai_credit_accounts where user_id=owner_id for update;
  if exists(select from agent_threads t join chat_requests r on r.thread_id=t.id
        where t.user_id=owner_id and r.status='running')
    or exists(select from ai_credit_accounts where user_id=owner_id and (held_micros>0 or billing_review_required))
    or exists(select from ai_postpay_attempts where user_id=owner_id and state in ('admitted','dispatched','pending'))
    or exists(select from payment_topup_orders where user_id=owner_id and status not in ('succeeded','canceled'))
    or exists(select from payment_refunds where user_id=owner_id and status not in ('succeeded','canceled'))
    then return 'pending'; end if;

  insert into account_deletions(user_id) values(owner_id) returning reference into receipt;
  perform set_config('citygo.erasing_account',owner_id::text,true);
  update users set status='deleted',username=null,must_change_password=false,
    auth_subject='deleted:'||receipt::text,updated_at=clock_timestamp() where id=owner_id;
  delete from sessions where user_id=owner_id;
  delete from password_recovery_challenges where target_user_id=owner_id;
  delete from account_email_verifications where user_id=owner_id;
  delete from account_email_confirmation_challenges where user_id=owner_id;
  update service_consent_events set subject_email=null,registration_id=null where user_id=owner_id;
  delete from email_registrations where consumed_user_id=owner_id or (email=owner_email and consumed_user_id is null);
  delete from user_credentials where user_id=owner_id;

  for binding in select * from phone_contact_bindings where user_id=owner_id and unlinked_at is null for update loop
    change_id:=gen_random_uuid();
    update phone_contact_bindings set unlinked_at=clock_timestamp(),unlink_operation_id=change_id where id=binding.id;
    insert into phone_contact_changes(operation_id,request_hash,from_user_id,source_binding_id,
      phone_key,policy_fingerprint,authority_sha256,reason)
      values(change_id,encode(sha256(convert_to(change_id::text,'UTF8')),'hex'),owner_id,binding.id,
        binding.phone_key,binding.policy_fingerprint,encode(sha256(convert_to(receipt::text,'UTF8')),'hex'),'owner-request');
  end loop;
  set constraints phone_contact_binding_completion immediate;
  for proof_id in select p.id from phone_contact_bindings p where p.protected_phone is not null and
    exists(select from phone_contact_bindings b where b.user_id=owner_id and b.source_claim_operation_id=p.id) and
    not exists(select from phone_contact_bindings b where b.source_claim_operation_id=p.id and b.unlinked_at is null)
    for update loop
    perform set_config('citygo.erasing_phone_proof',proof_id::text,true);
    update phone_contact_bindings set protected_phone=null where id=proof_id;
  end loop;
  set constraints phone_contact_binding_completion deferred;
  perform set_config('citygo.erasing_phone_proof','',true);
  delete from human_support_reads where user_id=owner_id;
  delete from human_support_replies r using human_support_requests q where r.request_id=q.id and q.user_id=owner_id;
  delete from human_support_requests where user_id=owner_id;
  delete from personal_plan_items where user_id=owner_id;
  delete from generated_artifacts where user_id=owner_id;
  delete from conversation_memory_fragments where user_id=owner_id;
  update conversation_titles set title=null,revision=revision+1 where user_id=owner_id and title is not null;
  delete from agent_handoffs h using agent_threads t where h.thread_id=t.id and t.user_id=owner_id;
  -- Settled responses can be referenced by immutable billing rows. Retain
  -- only their non-personal IDs; delete all other conversations' messages.
  delete from messages m using agent_threads t where t.user_id=owner_id and t.id=m.thread_id
    and not exists(select from ai_postpay_attempts a where a.response_message_id=m.id)
    and not exists(select from gigachat_request_fees f where f.response_message_id=m.id);
  update messages m set content='',metadata='{}' from agent_threads t where t.user_id=owner_id and t.id=m.thread_id;
  update agent_threads set context='{}',status='closed',busy_until=null,lease_token=null where user_id=owner_id;
  delete from r1_housing_briefs where user_id=owner_id;
  delete from xp_events where user_id=owner_id;
  delete from user_quests where user_id=owner_id;
  delete from relocation_plans where user_id=owner_id;
  delete from relocation_profiles where user_id=owner_id;
  delete from questionnaire_answers where user_id=owner_id;
  delete from ai_consents where user_id=owner_id;
  delete from user_acquisition where user_id=owner_id;
  delete from analytics_events where user_id=owner_id;
  insert into audit_log(actor_user_id,action,entity_type,entity_id) values(owner_id,'account.self_deleted','account',owner_id::text);
  perform set_config('citygo.erasing_account','',true);
  return receipt::text;
end $$;
revoke all on function citygo_delete_own_account(text,text) from public;

commit;
