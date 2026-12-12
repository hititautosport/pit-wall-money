-- New Amazon store charges from the bank come in with no category, so they land in Review → Amazon.
-- Sync Amazon (or you) then sorts each one by what was bought. Prime, Prime Video, Kindle, Audible and AWS are left alone.
create or replace function public.money_amazon_uncat() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.source = 'plaid' and not coalesce(new.manual_category, false)
     and coalesce(new.kind, 'regular') <> 'transfer'
     and (coalesce(new.merchant, '') || ' ' || coalesce(new.raw_description, '')) ~* '(amazon|amzn)'
     and (coalesce(new.merchant, '') || ' ' || coalesce(new.raw_description, '')) !~* '(prime video|amazon prime|prime member|kindle unlimited|audible|amazon tips|\maws\M|amazon web|amazon grocery subscri)'
  then
    new.category_id := null;
  end if;
  return new;
end $$;

drop trigger if exists money_amazon_uncat on public.money_transactions;
create trigger money_amazon_uncat before insert on public.money_transactions
  for each row execute function public.money_amazon_uncat();

-- The old "merchant starts with Amazon → Amazon" rule is no longer used.
update public.money_rules set enabled = false
  where actions->>'cat' = 'amazon' and conditions::text ilike '%amazon%';
