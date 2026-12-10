import { formatBookingStayForCsv } from './csvExport.js';

const sofiaHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Sofia',
  hour: '2-digit',
  hourCycle: 'h23'
});

function stayTime(booking, field, hour) {
  const raw = booking[field];
  if (!booking[`${field}DateOnly`] && (!raw || Number.isNaN(new Date(raw).getTime()))) return null;
  const [day, month, year] = formatBookingStayForCsv(booking, field).split('/');
  const candidate = new Date(`${year}-${month}-${day}T${String(hour).padStart(2, '0')}:00:00Z`);
  if (Number.isNaN(candidate.getTime())) return null;
  // Both event times are daytime hours. The corresponding UTC candidates
  // stay on the same Sofia calendar date and away from DST transitions.
  return new Date(candidate.getTime() - (Number(sofiaHour.format(candidate)) - hour) * 3600000);
}

export function getBookingCalendarDates(booking) {
  const checkIn = stayTime(booking, 'checkIn', 15);
  const checkOut = stayTime(booking, 'checkOut', 11);
  return checkIn && checkOut && checkOut > checkIn ? { checkIn, checkOut } : null;
}
