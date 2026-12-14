// Splits text into words. A word is a run of letters, digits and apostrophes.
// Words are compared in lower case.

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu;

export function* words(text) {
  for (const match of text.matchAll(WORD)) {
    yield match[0].toLowerCase().replace('’', "'");
  }
}
