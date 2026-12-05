import { rememberGuestBooking } from "@/lib/guest-claims";
import { peekNextSeat, registerBooking } from "@/lib/guide-api";
import { partySize, shouldDeliverTicket } from "@/lib/departure-booking";
import { supabase } from "@/lib/supabase";
import {
  accountForPhone,
  activeCreditTotal,
  commitLoyalty,
  loadLoyalty,
  quoteCheckout,
  revertLoyalty,
  takePromoCredits,
} from "@/lib/loyalty";
import {
  formatSeatNumbers,
  sendBookingSMS,
  sendBookingWhatsApp,
  type DeliveryMode,
  type TicketDetails,
} from "@/lib/notifications";

export type BookingNotice = {
  phone: string;
  customerName: string;
  tourName: string;
  tourId: string;
  ticketCode: string;
  seatNumbers: string;
  departureTime: string;
};

export type CheckoutSuccess = {
  ok: true;
  status: "SUCCESS";
  ticketCode: string;
  seatNumber: number;
  seatNumbers: string;
  payable: number;
  redeemed: number;
  creditApplied: number;
  earned: number;
  points: number;
  pointsSaved: boolean;
  /** A real SMS or WhatsApp left. Test mode does not count. */
  notified: boolean;
  /** Messages were only simulated, so the passenger received nothing. */
  notifyTestMode: boolean;
  coveredByPoints: boolean;
};

/** "live" means a message really left; "mock" is test mode and reaches nobody. */
export function deliveryOutcome(modes: DeliveryMode[]) {
  return {
    notified: modes.includes("live"),
    notifyTestMode: !modes.includes("live") && modes.includes("mock"),
  };
}

export type CheckoutFailure = {
  ok: false;
  status: "FAILED";
  message: string;
  stale?: {
    departureDate: string;
    price: number;
    availableSeats: number;
    cashbackPercent: number;
  };
};

/**
 * Books seats without taking payment. The booking is stored unpaid
 * (payment_provider and payment_status stay null) until a real payment system is added.
 */
export async function completeCheckout(input: {
  tourId: string;
  tourTitle: string;
  passengerName: string;
  phone: string;
  adults: number;
  children: number;
  total: number;
  usePoints: boolean;
  balance: number;
  credit: number;
  notify: boolean;
  departureTime: string;
  departureId?: string;
  expectedDate?: string;
  expectedPrice?: number;
  expectedSeats?: number;
  expectedCashback?: number;
  idempotencyKey?: string;
  guestProof?: string;
}): Promise<CheckoutSuccess | CheckoutFailure> {
  if (input.departureId && supabase) return confirmDepartureBooking(input);
  let balance = input.balance;
  try {
    const account = await loadLoyalty(input.phone);
    balance = account.points;
  } catch {
    balance = input.balance;
  }
  const creditApplied = Math.min(
    Math.max(0, Math.round(input.credit)),
    activeCreditTotal(input.phone),
    Math.max(0, Math.round(input.total)),
  );
  const quote = quoteCheckout(balance, input.total - creditApplied, input.usePoints);
  if (input.usePoints && quote.redeem < 1) {
    return { ok: false, status: "FAILED", message: "Միավորները բավարար չեն։" };
  }
  let points = balance;
  let undo: (() => Promise<void>) | null = null;
  let restoreCredits: (() => void) | null = null;
  const fail = async (status: "FAILED", message: string): Promise<CheckoutFailure> => {
    const restore = restoreCredits;
    restoreCredits = null;
    restore?.();
    if (!undo) return { ok: false, status, message };
    try {
      await undo();
    } catch (reason) {
      return {
        ok: false,
        status: "FAILED",
        message: reason instanceof Error ? reason.message : "Միավորները չվերականգնվեցին։",
      };
    }
    return { ok: false, status, message };
  };

  if (quote.redeem > 0 || quote.earn > 0) {
    const previous = accountForPhone(input.phone);
    try {
      const account = await commitLoyalty({
        phone: input.phone,
        fullName: input.passengerName,
        redeem: quote.redeem,
        earn: quote.earn,
        tourId: input.tourId,
        tourTitle: input.tourTitle,
        cashbackPercent: quote.cashbackPercent,
      });
      points = account.points;
    } catch (reason) {
      return {
        ok: false,
        status: "FAILED",
        message:
          reason instanceof Error
            ? reason.message
            : "Միավորները չգրանցվեցին։ Ամրագրումը չի ստեղծվել։",
      };
    }
    undo = () =>
      revertLoyalty({
        phone: input.phone,
        previous,
        redeem: quote.redeem,
        earn: quote.earn,
        tourId: input.tourId,
      });
  }

  if (creditApplied > 0) {
    const taken = takePromoCredits(input.phone, creditApplied);
    restoreCredits = taken.restore;
    if (taken.applied !== creditApplied) {
      return fail("FAILED", "Զեղչի կտրոնը չկիրառվեց։ Ամրագրումը չի ստեղծվել։");
    }
  }

  const prefix = input.tourId.slice(0, 3).toUpperCase();
  const ticketCode = `AG-${prefix}-${Math.floor(100000 + Math.random() * 900000)}`;
  const seatNumbers = formatSeatNumbers(peekNextSeat(input.tourId), input.adults + input.children);
  const notice: BookingNotice = {
    phone: input.phone.trim(),
    customerName: input.passengerName.trim(),
    tourName: input.tourTitle,
    tourId: input.tourId,
    ticketCode,
    seatNumbers,
    departureTime: input.departureTime,
  };

  let booking;
  try {
    booking = await registerBooking({
      tourId: input.tourId,
      passengerName: input.passengerName,
      phone: input.phone,
      adults: input.adults,
      children: input.children,
      ticketCode,
      amount: quote.payable,
    });
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : "Ամրագրումը չպահպանվեց։";
    return fail("FAILED", undo ? `${message} Միավորները վերականգնվեցին։` : message);
  }

  let notified = false;
  let notifyTestMode = false;
  if (input.notify) {
    const details: TicketDetails = {
      customerName: notice.customerName,
      tourName: notice.tourName,
      tourId: notice.tourId,
      ticketCode: booking.ticketCode,
      seatNumbers: formatSeatNumbers(booking.seatNumber, input.adults + input.children),
      departureTime: input.departureTime,
    };
    try {
      const sms = await sendBookingSMS(input.phone, details);
      const whatsapp = await sendBookingWhatsApp(input.phone, details);
      ({ notified, notifyTestMode } = deliveryOutcome([sms.mode, whatsapp.mode]));
    } catch {
      /* The passenger still has the ticket on screen. */
    }
  }

  return {
    ok: true,
    status: "SUCCESS",
    ticketCode: booking.ticketCode,
    seatNumber: booking.seatNumber,
    seatNumbers: formatSeatNumbers(booking.seatNumber, input.adults + input.children),
    payable: quote.payable,
    redeemed: quote.redeem,
    creditApplied,
    earned: quote.earn,
    points,
    pointsSaved: true,
    notified,
    notifyTestMode,
    coveredByPoints: quote.payable === 0 && quote.redeem > 0,
  };
}

async function confirmDepartureBooking(input: {
  tourId: string;
  tourTitle: string;
  passengerName: string;
  phone: string;
  adults: number;
  children: number;
  usePoints: boolean;
  balance: number;
  notify: boolean;
  departureTime: string;
  departureId?: string;
  expectedDate?: string;
  expectedPrice?: number;
  expectedSeats?: number;
  expectedCashback?: number;
  idempotencyKey?: string;
  guestProof?: string;
}): Promise<CheckoutSuccess | CheckoutFailure> {
  if (
    !supabase ||
    !input.departureId ||
    !input.idempotencyKey ||
    !input.guestProof ||
    !input.expectedDate
  ) {
    return { ok: false, status: "FAILED", message: "Մեկնումը ընտրված չէ։" };
  }
  const seats = partySize(input.adults, input.children);
  if (
    !seats ||
    !Number.isInteger(input.expectedPrice) ||
    !Number.isInteger(input.expectedSeats) ||
    !Number.isInteger(input.expectedCashback)
  ) {
    return { ok: false, status: "FAILED", message: "Ամրագրման տվյալները թերի են։" };
  }
  const unitPrice = input.expectedPrice ?? 0;
  const cashback = input.expectedCashback ?? 0;
  const { data, error } = await supabase.rpc("book_departure", {
    p_departure_id: input.departureId,
    p_tour_id: input.tourId,
    p_passenger_name: input.passengerName,
    p_phone: input.phone,
    p_adults: input.adults,
    p_children: input.children,
    p_use_points: input.usePoints,
    p_provider: null,
    p_idempotency_key: input.idempotencyKey,
    p_guest_proof: input.guestProof,
    p_expected_date: input.expectedDate,
    p_expected_price: unitPrice,
    p_expected_seats: input.expectedSeats ?? 0,
    p_expected_cashback: cashback,
  });
  if (error || !data) {
    // Keep the database's reason visible: without it a failed booking cannot be diagnosed.
    if (error) console.error("book_departure failed", error);
    const detail = error?.message ? ` (${error.message.slice(0, 160)})` : "";
    return { ok: false, status: "FAILED", message: `Ամրագրումը չպահպանվեց։${detail}` };
  }
  if (!data.ok) {
    if (
      data.code === "stale" &&
      data.departure_date &&
      data.price !== undefined &&
      data.available_seats !== undefined
    ) {
      return {
        ok: false,
        status: "FAILED",
        message: data.message || "Մեկնման տվյալները փոխվել են։ Ստուգեք և հաստատեք նորից։",
        stale: {
          departureDate: data.departure_date,
          price: data.price,
          availableSeats: data.available_seats,
          cashbackPercent: data.cashback_percent ?? cashback,
        },
      };
    }
    return { ok: false, status: "FAILED", message: data.message || "Ամրագրումը չպահպանվեց։" };
  }

  // Kept on this device so the booking can join the account after the person signs in.
  rememberGuestBooking(input.idempotencyKey, input.guestProof);

  const seatNumbers = Array.isArray(data.seat_numbers)
    ? data.seat_numbers.join(", ")
    : formatSeatNumbers(data.seat_number ?? 1, data.seats_count ?? seats);
  const payable = data.payable ?? 0;
  let notified = false;
  let notifyTestMode = false;
  if (shouldDeliverTicket(data.repeated === true, input.notify) && data.ticket_code) {
    const details: TicketDetails = {
      customerName: input.passengerName.trim(),
      tourName: input.tourTitle,
      tourId: input.tourId,
      ticketCode: data.ticket_code,
      seatNumbers,
      departureTime: input.departureTime,
    };
    try {
      const sms = await sendBookingSMS(input.phone, details);
      const whatsapp = await sendBookingWhatsApp(input.phone, details);
      ({ notified, notifyTestMode } = deliveryOutcome([sms.mode, whatsapp.mode]));
    } catch {
      notified = false;
      notifyTestMode = false;
    }
  }
  return {
    ok: true,
    status: "SUCCESS",
    ticketCode: data.ticket_code ?? "",
    seatNumber: data.seat_number ?? 1,
    seatNumbers,
    payable,
    redeemed: data.redeemed ?? 0,
    creditApplied: 0,
    earned: data.repeated ? 0 : (data.earned ?? 0),
    points: data.points ?? 0,
    pointsSaved: (data.redeemed ?? 0) > 0 || (!data.repeated && (data.earned ?? 0) > 0),
    notified,
    notifyTestMode,
    coveredByPoints: payable === 0 && (data.redeemed ?? 0) > 0,
  };
}
