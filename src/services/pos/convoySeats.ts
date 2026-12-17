/**
 * Seats of a convoy's departure: the convoy takes the first seats of the bus, the seats left are the
 * last ones (59 seats, 55 passengers: 56 to 59). Without a number of passengers, or with a full bus,
 * nothing is left to sell.
 */
export function convoySeatRange(busFirstSeat: number, busCapacity: number, passengers: number): { seats_from: number; seats_total: number; seats_capacity: number } {
  const first = Math.max(1, busFirstSeat || 1);
  const last = first + Math.max(0, busCapacity) - 1;
  const left = passengers > 0 ? Math.max(0, busCapacity - passengers) : 0;
  return { seats_from: last - left + 1, seats_total: last, seats_capacity: left };
}
