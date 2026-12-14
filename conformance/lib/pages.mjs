// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The `design` of a test is a section number of an internal document of this project. A person who reads a report has
// only the published specification, so each report names its pages.

const PAGES = Object.freeze({
  0: 'Specification', 2: 'Architecture', 3: 'Access', 4: 'The artifact', 5: 'Kinds', 6: 'Addresses and discovery', 7: 'Operations',
  8: 'How to show an artifact', 9: 'Page runtime', 10: 'The bundle', 17: 'How to show an artifact',
});

/** The titles of the published pages for a value such as '7.2' or '9 and 7.7'. Sections with no page of their own give none. */
export function pagesOf(design) {
  if (design === null || design === undefined) return [];
  const numbers = String(design).replace(/item [0-9]+/g, '').match(/[0-9]+(?:\.[0-9]+)*/g) ?? [];
  return [...new Set(numbers.map(number => PAGES[number.split('.')[0]]).filter(Boolean))];
}

/** For example: page "Access"   or ''. */
export function pageText(design) {
  const pages = pagesOf(design).map(title => `"${title}"`);
  if (pages.length === 0) return '';
  return pages.length === 1 ? `page ${pages[0]}` : `pages ${pages.slice(0, -1).join(', ')} and ${pages.at(-1)}`;
}
