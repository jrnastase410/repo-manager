const day = 86400000;

export function calendarDay(value: string) {
  const local = new Date(value);
  return Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()) / day;
}

export function age(date: string, now: string) {
  return Math.max(0, calendarDay(now) - calendarDay(date));
}

export const traceDays = 84;
