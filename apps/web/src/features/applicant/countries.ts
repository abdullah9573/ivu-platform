/** One choice of the country field. */
export interface CountryChoice {
  value: string;
  label: string;
}

/** The name of a country code in English, or the code itself for a code with no name. */
function nameOf(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * The country choices for one programme (REG-01): the programme's own market first, since a
 * catalog entry is open to students in its market country, then the general list, so every
 * applicant still reaches the server's answer. The server decides whether IVU may enrol there;
 * the screen never filters by it. A market already in the list moves to the front, never twice.
 */
export function countryChoices(market: string, general: readonly CountryChoice[]): CountryChoice[] {
  if (!/^[A-Z]{2}$/.test(market)) return [...general];
  const listed = general.find((c) => c.value === market);
  return [
    listed ?? { value: market, label: nameOf(market) },
    ...general.filter((c) => c !== listed),
  ];
}
