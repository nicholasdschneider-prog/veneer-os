/**
 * Choosing a native <select> option from a stored secret.
 *
 * A checkout's expiration month and year are usually two native drop-downs.
 * fill_secret types into text fields only, and the ordinary select step needs
 * the option in its own arguments, so a card expiration kept in Doppler had no
 * path onto the page that kept the value out of the model's hands. These pure
 * helpers let the runner read the option list, pick the one option the secret
 * names, and hand back only that option's value for the select command.
 *
 * PRIVACY: nothing here may put an option's text or value, or the secret, into
 * a thrown message. Callers return fixed strings only.
 */

export interface SelectOption {
  /** The DOM `value` the select command targets (the text when no attribute). */
  value: string;
  /** Visible text, whitespace collapsed. */
  text: string;
  disabled: boolean;
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, code: string) => {
    const lower = code.toLowerCase();
    if (lower.startsWith('#x')) {
      const n = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    if (lower.startsWith('#')) {
      const n = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[lower] ?? whole;
  });
}

function collapse(text: string): string {
  return text.replace(/[\s\u00a0]+/g, ' ').trim();
}

function attribute(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+)))?(?=\\s|$|/)`, 'i');
  const match = re.exec(attrs);
  if (!match) return null;
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '');
}

/**
 * Reads the option list out of a <select>'s innerHTML.
 *
 * Returns null unless the markup is nothing but <option> and <optgroup>
 * elements (plus whitespace and comments) with at least one option: that shape
 * is what tells a native drop-down apart from every other element, since the
 * CLI has no tag read. A text input's innerHTML is empty; a div's holds other
 * markup.
 */
export function parseSelectOptions(html: string): SelectOption[] | null {
  const rest = html.replace(/<!--[\s\S]*?-->/g, '');
  const options: SelectOption[] = [];
  const optionRe = /<option\b([^>]*)>([\s\S]*?)(?:<\/option>|(?=<option\b|<\/?optgroup\b|$))/gi;
  const stripped = rest
    .replace(optionRe, (_whole, attrs: string, body: string) => {
      const text = collapse(decodeEntities(body.replace(/<[^>]*>/g, '')));
      const valueAttr = attribute(attrs, 'value');
      options.push({
        value: valueAttr ?? text,
        text,
        disabled: attribute(attrs, 'disabled') !== null,
      });
      return '';
    })
    .replace(/<optgroup\b[^>]*>|<\/optgroup>/gi, '');
  if (stripped.trim() !== '' || !options.length) return null;
  return options;
}

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/** Month numbers (1–12) a piece of text can stand for: "1", "01", "Jan", "January", "01 - Jan". */
function monthsIn(text: string): Set<number> {
  const found = new Set<number>();
  const lower = text.toLowerCase();
  const lead = /^\s*(\d{1,2})(?!\d)/.exec(lower);
  if (lead) {
    const n = Number(lead[1]);
    if (n >= 1 && n <= 12) found.add(n);
  }
  for (const word of lower.match(/[a-z]+/g) ?? []) {
    if (word.length < 3) continue;
    const index = MONTHS.findIndex((month) => month.startsWith(word));
    if (index >= 0) found.add(index + 1);
  }
  return found;
}

/** A four-digit year a piece of text stands for exactly: "2028" or "28". */
function yearOf(text: string): number | null {
  const trimmed = text.trim();
  if (/^\d{4}$/.test(trimmed)) return Number(trimmed);
  if (/^\d{2}$/.test(trimmed)) return 2000 + Number(trimmed);
  return null;
}

export type OptionMatch =
  | { ok: true; value: string }
  | { ok: false; reason: 'no_match' | 'ambiguous' };

/**
 * Picks the one enabled, non-placeholder option the secret names.
 *
 * First an exact, case-insensitive match against the option's value or text.
 * Failing that, a calendar match: the secret read as a month (1/01/Jan/January)
 * or a year (28/2028), against each option's value and text read the same way.
 * Exactly one option must match at the deciding tier.
 */
export function matchSecretOption(options: SelectOption[], secret: string): OptionMatch {
  const wanted = collapse(secret).toLowerCase();
  if (!wanted) return { ok: false, reason: 'no_match' };
  const usable = options.filter((option) => !option.disabled && option.value.trim() !== '');
  const pick = (hits: SelectOption[]): OptionMatch | null => {
    const values = [...new Set(hits.map((option) => option.value))];
    if (values.length === 1) return { ok: true, value: values[0]! };
    if (values.length > 1) return { ok: false, reason: 'ambiguous' };
    return null;
  };
  const exact = pick(usable.filter((option) => collapse(option.value).toLowerCase() === wanted
    || option.text.toLowerCase() === wanted));
  if (exact) return exact;

  const wantedYear = yearOf(wanted);
  if (wantedYear !== null) {
    const byYear = pick(usable.filter((option) => yearOf(option.value) === wantedYear || yearOf(option.text) === wantedYear));
    if (byYear) return byYear;
  }
  const wantedMonths = /^\d{4}$/.test(wanted) ? new Set<number>() : monthsIn(wanted);
  if (wantedMonths.size === 1) {
    const [month] = [...wantedMonths];
    const byMonth = pick(usable.filter((option) => {
      if (yearOf(option.value) !== null && /^\d{4}$/.test(option.value.trim())) return false;
      return monthsIn(option.value).has(month!) || monthsIn(option.text).has(month!);
    }));
    if (byMonth) return byMonth;
  }
  return { ok: false, reason: 'no_match' };
}
