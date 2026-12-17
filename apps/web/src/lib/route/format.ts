/**
 * Pure formatting helpers for route durations, copper fares and yard distances.
 */

/** Number of seconds in one minute. */
const SECONDS_PER_MINUTE = 60;

/** Number of seconds in one hour. */
const SECONDS_PER_HOUR = 3600;

/** Copper per silver coin. */
const COPPER_PER_SILVER = 100;

/** Copper per gold coin. */
const COPPER_PER_GOLD = 10_000;

/** Threshold in yards at which distances switch from whole yards to thousands of yards (`k yd`). */
const YARDS_PER_KILO = 1000;

/**
 * Format a duration in seconds for display in the active locale.
 *
 * Inputs are rounded to whole seconds: below 60 s renders as `"{s} s"`, below 1 h as `"{m} min {s} s"`, and 1 h or
 * more as `"{h} h {m} min"`.
 *
 * @param sec - Non-negative finite duration in seconds.
 * @param locale - BCP 47 locale tag (for example `"es"` or `"en"`).
 * @returns Formatted duration string.
 * @throws {RangeError} When `sec` is negative or not finite.
 */
export function formatDuration(sec: number, locale: string): string {
  if (!Number.isFinite(sec) || sec < 0) {
    throw new RangeError(`duration must be a non-negative finite number, got ${String(sec)}`);
  }
  const whole = Math.round(sec);
  const intFmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  if (whole < SECONDS_PER_MINUTE) {
    return `${intFmt.format(whole)} s`;
  }
  if (whole < SECONDS_PER_HOUR) {
    const minutes = Math.floor(whole / SECONDS_PER_MINUTE);
    const seconds = whole % SECONDS_PER_MINUTE;
    return `${intFmt.format(minutes)} min ${intFmt.format(seconds)} s`;
  }
  const hours = Math.floor(whole / SECONDS_PER_HOUR);
  const minutes = Math.floor((whole % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  return `${intFmt.format(hours)} h ${intFmt.format(minutes)} min`;
}

/**
 * Format a WoW fare in copper as `Ng Ns Nc`, omitting zero denominations, with `0` formatted as `"0c"`.
 *
 * @param copper - Non-negative integer amount in copper.
 * @returns Formatted currency string (for example `"1g 5c"` or `"0c"`).
 * @throws {RangeError} When `copper` is negative or not an integer.
 */
export function formatCopper(copper: number): string {
  if (!Number.isInteger(copper) || copper < 0) {
    throw new RangeError(`copper must be a non-negative integer, got ${String(copper)}`);
  }
  if (copper === 0) {
    return "0c";
  }
  const gold = Math.floor(copper / COPPER_PER_GOLD);
  const silver = Math.floor((copper % COPPER_PER_GOLD) / COPPER_PER_SILVER);
  const remCopper = copper % COPPER_PER_SILVER;
  const parts: string[] = [];
  if (gold > 0) {
    parts.push(`${String(gold)}g`);
  }
  if (silver > 0) {
    parts.push(`${String(silver)}s`);
  }
  if (remCopper > 0) {
    parts.push(`${String(remCopper)}c`);
  }
  return parts.join(" ");
}

/**
 * Format a distance in yards for display in the active locale.
 *
 * Values whose rounded integer is below 1,000 render as `"{n} yd"`; 1,000 yd and above render as `"{n.n} k yd"` with
 * one decimal place using `Intl.NumberFormat` for the active locale.
 *
 * @param yd - Non-negative finite distance in yards.
 * @param locale - BCP 47 locale tag (for example `"es"` or `"en"`).
 * @returns Formatted distance string.
 * @throws {RangeError} When `yd` is negative or not finite.
 */
export function formatYards(yd: number, locale: string): string {
  if (!Number.isFinite(yd) || yd < 0) {
    throw new RangeError(`yards must be a non-negative finite number, got ${String(yd)}`);
  }
  const rounded = Math.round(yd);
  if (rounded < YARDS_PER_KILO) {
    const intFmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    return `${intFmt.format(rounded)} yd`;
  }
  const kiloFmt = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return `${kiloFmt.format(yd / YARDS_PER_KILO)} k yd`;
}
