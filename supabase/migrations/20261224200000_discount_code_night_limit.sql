-- Optional night limit on discount codes. Blank means the code covers the
-- whole stay, as before. With a limit, the code takes its % off the first
-- that many nights and any extra nights are at the normal price.
alter table public.discount_codes add column if not exists max_nights integer;
alter table public.discount_codes drop constraint if exists discount_codes_max_nights_check;
alter table public.discount_codes add constraint discount_codes_max_nights_check
  check (max_nights is null or max_nights between 1 and 28);

-- The limit is copied onto the booking, so if the owner later changes its
-- dates it's repriced the same way.
alter table public.bookings add column if not exists discount_max_nights integer;
