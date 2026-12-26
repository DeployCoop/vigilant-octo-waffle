/**
 * Assert a fixture value is present and return it narrowed.
 *
 * For tests only: under noUncheckedIndexedAccess, indexed fixture
 * access (saved[0], sessions?.[0], ...) is `T | undefined` even when
 * the test just proved the length. `must` turns that proof into a
 * runtime check with a clear failure instead of a non-null assertion
 * that would silently pass undefined through.
 */
export function must<T>(value: T | undefined, what = 'expected value'): T {
  if (value === undefined) {
    throw new Error(`must: ${what} is undefined`);
  }
  return value;
}
