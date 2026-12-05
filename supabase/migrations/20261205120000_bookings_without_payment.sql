-- Remove the simulated payment step from new bookings.
-- book_departure no longer needs a payment provider, and a new booking is stored unpaid:
-- payment_provider and payment_status stay null until a real payment system sets them.
-- p_provider stays in the signature so existing callers and grants still match; it is ignored.
-- This is the 20261114130000 version of the function with only those two changes.
-- No grant or revoke lines: "create or replace" keeps the live grants.

create or replace function public.book_departure(
  p_departure_id uuid,
  p_tour_id text,
  p_passenger_name text,
  p_phone text,
  p_adults integer,
  p_children integer,
  p_use_points boolean,
  p_provider text,
  p_idempotency_key text,
  p_guest_proof text,
  p_expected_date date,
  p_expected_price integer,
  p_expected_seats integer,
  p_expected_cashback integer
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_departure public.departures%rowtype;
  v_price integer;
  v_cashback integer;
  v_title text;
  v_departure_time text;
  v_starts_at timestamptz;
  v_seats integer;
  v_phone text;
  v_user uuid;
  v_role text;
  v_confirmation public.booking_confirmations%rowtype;
  v_booking public.bookings%rowtype;
  v_first integer;
  v_ticket text;
  v_numbers jsonb;
  v_attempt integer := 0;
  v_fingerprint text;
  v_proof_hash text;
  v_payable integer;
  v_result jsonb;
  v_loyalty_phone text;
  v_loyalty_name text;
  v_loyalty jsonb;
  v_earned integer := 0;
  v_points integer := 0;
  v_total integer;
  v_redeem integer := 0;
  v_balance integer;
begin
  if p_idempotency_key is null or p_idempotency_key !~ '^[A-Za-z0-9_-]{16,80}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Հաստատման բանալին սխալ է։');
  end if;
  if auth.uid() is null and (p_guest_proof is null or p_guest_proof !~ '^[A-Za-z0-9_-]{16,80}$') then
    return jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Հյուրի հաստատման ապացույցը սխալ է։');
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_idempotency_key, 0));

  v_phone := regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_fingerprint := concat_ws(
    '|',
    p_departure_id::text,
    coalesce(p_adults, 0)::text,
    coalesce(p_children, 0)::text,
    v_phone,
    lower(trim(coalesce(p_passenger_name, ''))),
    case when coalesce(p_use_points, false) then '1' else '0' end
  );
  v_proof_hash := case when auth.uid() is null then md5(p_guest_proof) else '' end;

  select * into v_confirmation
  from public.booking_confirmations
  where idempotency_key = p_idempotency_key;

  if found then
    if v_confirmation.booker_id is distinct from auth.uid()
      or v_confirmation.guest_proof_hash is distinct from v_proof_hash
      or v_confirmation.order_fingerprint is distinct from v_fingerprint
      or v_confirmation.stored_result is null then
      return jsonb_build_object(
        'ok', false,
        'code', 'confirmation_mismatch',
        'message', 'Այս հաստատումը չի համընկնում պատվերի հետ։'
      );
    end if;
    return v_confirmation.stored_result || jsonb_build_object('repeated', true);
  end if;

  v_seats := coalesce(p_adults, 0) + coalesce(p_children, 0);
  if length(trim(coalesce(p_passenger_name, ''))) < 2
    or length(v_phone) < 8
    or p_adults is null or p_adults < 1
    or p_children is null or p_children < 0
    or v_seats < 1 then
    return jsonb_build_object('ok', false, 'code', 'invalid', 'message', 'Ամրագրման տվյալները թերի են։');
  end if;

  select * into v_departure
  from public.departures
  where id = p_departure_id
  for update;

  if not found or v_departure.tour_id is distinct from p_tour_id or v_departure.departure_date < current_date then
    return jsonb_build_object('ok', false, 'code', 'unavailable', 'message', 'Այս մեկնումը ամրագրման համար հասանելի չէ։');
  end if;

  select price, title, departure_time
  into v_price, v_title, v_departure_time
  from public.tours
  where id = v_departure.tour_id
  for share;

  v_price := coalesce(v_price, 0);
  select cashback_percent into v_cashback from public.site_settings where id = 1;
  v_cashback := coalesce(v_cashback, 0);

  v_departure_time := nullif(btrim(v_departure_time), '');
  if v_departure_time is null
    or v_departure_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$' then
    return jsonb_build_object(
      'ok', false,
      'code', 'closed',
      'message', 'Այս մեկնման ամրագրումն արդեն փակ է'
    );
  end if;
  v_starts_at := (v_departure.departure_date + v_departure_time::time) at time zone 'Asia/Yerevan';
  if clock_timestamp() >= v_starts_at then
    return jsonb_build_object(
      'ok', false,
      'code', 'closed',
      'message', 'Այս մեկնման ամրագրումն արդեն փակ է'
    );
  end if;

  if v_departure.departure_date is distinct from p_expected_date
    or v_price is distinct from p_expected_price
    or v_cashback is distinct from p_expected_cashback then
    return jsonb_build_object(
      'ok', false,
      'code', 'stale',
      'message', 'Մեկնման տվյալները փոխվել են։ Ստուգեք և հաստատեք նորից։',
      'departure_date', v_departure.departure_date,
      'price', v_price,
      'available_seats', v_departure.available_seats,
      'cashback_percent', v_cashback
    );
  end if;

  if v_departure.available_seats < v_seats then
    return jsonb_build_object(
      'ok', false,
      'code', 'sold_out',
      'message', 'Ազատ տեղերը չեն բավարարում։',
      'departure_date', v_departure.departure_date,
      'price', v_price,
      'available_seats', v_departure.available_seats,
      'cashback_percent', v_cashback
    );
  end if;

  if v_departure.available_seats is distinct from p_expected_seats then
    return jsonb_build_object(
      'ok', false,
      'code', 'stale',
      'message', 'Ազատ տեղերը փոխվել են։ Ստուգեք և հաստատեք նորից։',
      'departure_date', v_departure.departure_date,
      'price', v_price,
      'available_seats', v_departure.available_seats,
      'cashback_percent', v_cashback
    );
  end if;

  select role into v_role from public.profiles where id = auth.uid();
  if v_role = 'tourist' then
    v_user := auth.uid();
  end if;

  -- Points can be spent only from the signed-in tourist's own account (1 point = 1 AMD).
  -- The balance row is locked so two bookings at once cannot spend the same points.
  v_total := v_price * v_seats;
  if coalesce(p_use_points, false) then
    if v_user is null then
      return jsonb_build_object(
        'ok', false,
        'code', 'points_signin',
        'message', 'Միավորներ օգտագործելու համար մուտք գործեք ձեր հաշիվ։'
      );
    end if;
    v_loyalty_phone := public.loyalty_key(v_user);
    select points into v_balance
    from public.loyalty_accounts
    where phone = v_loyalty_phone
    for update;
    v_redeem := least(greatest(coalesce(v_balance, 0), 0), v_total);
  end if;
  v_payable := v_total - v_redeem;


  select coalesce(max(seat_number + seats_count - 1), 0) + 1 into v_first
  from public.bookings
  where departure_id = v_departure.id;
  select jsonb_agg(gs.seat_number order by gs.seat_number) into v_numbers
  from generate_series(v_first, v_first + v_seats - 1) as gs(seat_number);

  loop
    v_attempt := v_attempt + 1;
    v_ticket := 'AG-' || upper(substr(md5(gen_random_uuid()::text), 1, 8));
    begin
      insert into public.bookings (
        user_id, departure_id, tour_id, passenger_name, phone, seat_number, seats_count,
        ticket_code, status, adults, children, total_price, used_points, amount,
        payment_provider, payment_status, attendance
      ) values (
        v_user, v_departure.id, v_departure.tour_id, trim(p_passenger_name), trim(p_phone), v_first, v_seats,
        v_ticket, 'booked', p_adults, p_children, v_total, v_redeem, v_payable,
        null,
        null,
        null
      )
      returning * into v_booking;
      exit;
    exception
      when unique_violation then
        if v_attempt >= 3 then
          raise;
        end if;
    end;
  end loop;

  update public.departures
  set available_seats = available_seats - v_seats
  where id = v_departure.id;

  -- Points move only on a signed-in tourist's own account, never on a phone number.
  -- Cashback is earned on the money actually paid, not on the part covered by points.
  if v_user is not null then
    if v_payable > 0 and v_cashback > 0 then
      v_earned := floor(v_payable * v_cashback / 100.0)::integer;
    end if;
    if v_redeem > 0 or v_earned > 0 then
      v_loyalty_phone := public.loyalty_key(v_user);
      select coalesce(nullif(trim(full_name), ''), trim(p_passenger_name))
      into v_loyalty_name
      from public.profiles
      where id = v_user;
      v_loyalty := public.apply_loyalty(
        v_loyalty_phone,
        v_loyalty_name,
        v_redeem,
        v_earned,
        v_departure.tour_id,
        coalesce(v_title, v_departure.tour_id),
        v_cashback
      );
      v_points := coalesce((v_loyalty ->> 'points')::integer, 0);
    end if;
  end if;

  v_result := jsonb_build_object(
    'ok', true,
    'repeated', false,
    'booking_id', v_booking.id,
    'ticket_code', v_booking.ticket_code,
    'seat_number', v_first,
    'seat_numbers', v_numbers,
    'seats_count', v_seats,
    'total', v_total,
    'payable', v_payable,
    'redeemed', v_redeem,
    'earned', v_earned,
    'points', v_points,
    'departure_date', v_departure.departure_date,
    'available_seats', v_departure.available_seats - v_seats
  );

  insert into public.booking_confirmations (
    idempotency_key, booking_id, booker_id, guest_proof_hash, order_fingerprint, stored_result
  ) values (
    p_idempotency_key, v_booking.id, auth.uid(), v_proof_hash, v_fingerprint, v_result
  );

  return v_result;
end;
$$;
