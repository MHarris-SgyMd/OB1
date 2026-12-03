// What a reader can see of a text. This module imports nothing, so the listing's row (part-listing.ts) and any
// build that must stay light can take it alone.

/**
 * Whether a text holds anything a reader can see: a character that is no control, no format character and no
 * separator. A text of white space, zero-width characters or direction marks alone shows nothing.
 * The replies' line cleaner (consolidate.ts's oneLine) drops and folds only such characters, so a text shows
 * something exactly when its cleaned line does (held by a row over every code point of the Basic Multilingual
 * Plane, test-server [38]).
 */
export const visibleIn = (line: string): boolean => /[^\p{C}\p{Z}]/u.test(line);
