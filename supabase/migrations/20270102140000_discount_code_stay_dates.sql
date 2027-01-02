-- Optional stay dates on discount codes: the first and last night the code
-- covers. Blank means any dates, as before. Nights outside the dates are at
-- the normal price.
alter table public.discount_codes add column if not exists stay_from date;
alter table public.discount_codes add column if not exists stay_to date;
alter table public.discount_codes drop constraint if exists discount_codes_stay_dates_check;
alter table public.discount_codes add constraint discount_codes_stay_dates_check
  check ((stay_from is null) = (stay_to is null) and (stay_from is null or stay_to >= stay_from));

-- Copied onto the booking, so if the owner later changes its dates it's
-- repriced the same way.
alter table public.bookings add column if not exists discount_stay_from date;
alter table public.bookings add column if not exists discount_stay_to date;
