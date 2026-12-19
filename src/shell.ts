// Shell words: quoting a word for `sh`, and splitting a command line into words the way
// Python's `shlex.split` does in POSIX mode, which the transcript scan was first written with.

const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** One word, quoted so that `sh` reads it back unchanged. */
export function quote(word: string): string {
  if (word === "") return "''";
  if (SAFE.test(word)) return word;
  return `'${word.replaceAll("'", `'"'"'`)}'`;
}

/** Words, quoted and joined by spaces into one command line. */
export function quoteAll(words: readonly string[]): string {
  return words.map(quote).join(" ");
}

export class SplitError extends Error {}

/**
 * The words of a command line, as `shlex.split` reads it: whitespace separates words, single
 * quotes keep everything, double quotes keep everything but `\"` and `\\`, and a backslash
 * outside quotes keeps the next character. `#` is an ordinary character. Throws `SplitError`
 * on an unclosed quote or a trailing backslash.
 */
export function split(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let i = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      i += 1;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new SplitError("No closing quotation");
      word += line.slice(i + 1, end);
      inWord = true;
      i = end + 1;
    } else if (c === '"') {
      i += 1;
      for (;;) {
        if (i >= line.length) throw new SplitError("No closing quotation");
        const d = line[i]!;
        if (d === '"') break;
        if (d === "\\" && i + 1 < line.length && (line[i + 1] === '"' || line[i + 1] === "\\")) {
          word += line[i + 1];
          i += 2;
        } else {
          word += d;
          i += 1;
        }
      }
      inWord = true;
      i += 1;
    } else if (c === "\\") {
      if (i + 1 >= line.length) throw new SplitError("No escaped character");
      word += line[i + 1];
      inWord = true;
      i += 2;
    } else {
      word += c;
      inWord = true;
      i += 1;
    }
  }
  if (inWord) words.push(word);
  return words;
}
