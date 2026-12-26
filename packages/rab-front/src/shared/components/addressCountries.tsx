import flags from 'react-phone-number-input/flags';
import { getCountries } from 'react-phone-number-input';
import countryNames from 'react-phone-number-input/locale/en.json';

/**
 * The Country options of `AddressInput`, with their flags. Its own chunk (W2, web speed): the flag set and the country
 * list come from react-phone-number-input / libphonenumber-js, which must not be in the first download
 * (`LazyPhoneInput` split them out on 2026-11-11; AddressInput's static import had brought them back).
 */
export const countryOptions = getCountries().map(code => {
  const Flag = flags[code];
  return { value: countryNames[code], label: countryNames[code], icon: Flag ? <span className="staff-country-flag" aria-hidden="true"><Flag title={countryNames[code]} /></span> : undefined };
}).sort((a, b) => a.label.localeCompare(b.label));
