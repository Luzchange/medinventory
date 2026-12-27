// Records are stored in UTC. People see East Africa Time (UTC+3, no daylight saving), whatever the device clock is set to.
const OFFSET_MS = 3 * 3600000;

/** Stored "YYYY-MM-DD HH:MM:SS" in UTC, as "YYYY-MM-DD HH:MM:SS EAT" */
export function toLocalTime(utc) {
  const ms = Date.parse(`${String(utc || '').replace(' ', 'T')}Z`);
  return Number.isNaN(ms) ? utc : `${new Date(ms + OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ')} EAT`;
}

/** The calendar date in East Africa, "YYYY-MM-DD" */
export const localDate = (ms = Date.now()) => new Date(ms + OFFSET_MS).toISOString().slice(0, 10);
