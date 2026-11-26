export interface SenderProfile {
  firstName: string;
  lastName?: string | null | undefined;
  username?: string | null | undefined;
}

export interface DisclosureCheck {
  warnings: string[];
  /** A direct giveaway (own name, handle, phone, e-mail): ask for an explicit "send anyway". */
  severe: boolean;
}

const normalize = (s: string) => s.normalize('NFKC').toLowerCase();

/** Whole-word, case-insensitive match that also works for Georgian and other scripts. */
function containsWord(text: string, word: string): boolean {
  if (word.length < 3) return false;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`, 'u').test(text);
}

const SELF_REVEALING = [
  /\b(it'?s|this is) me\b/i,
  /\bi am your (secret )?santa\b/i,
  /\byour (secret )?santa is\b/i,
  /ეს მე ვარ/u,
];

/**
 * Advisory check for accidental identity disclosure (PLAN.md §24). It cannot
 * guarantee anonymity — writing style, inside jokes and context can still give
 * a sender away — so it only warns; the sender decides.
 */
export function checkDisclosure(text: string, sender: SenderProfile): DisclosureCheck {
  const t = normalize(text);
  const warnings: string[] = [];
  let severe = false;

  const names = [sender.firstName, sender.lastName ?? '']
    .flatMap((n) => normalize(n).split(/\s+/))
    .filter((n) => n.length >= 3);
  if (names.some((n) => containsWord(t, n))) {
    warnings.push('It mentions your own name.');
    severe = true;
  }
  if (sender.username && t.includes(normalize(sender.username))) {
    warnings.push('It contains your Telegram username.');
    severe = true;
  }
  if (/@[a-z0-9_]{4,}/i.test(text)) warnings.push('It contains an @username.');
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(text)) {
    warnings.push('It contains an e-mail address.');
    severe = true;
  }
  if (/(\+?\d[\d\s().-]{6,}\d)/.test(text)) {
    warnings.push('It contains what looks like a phone number.');
    severe = true;
  }
  if (/(https?:\/\/|t\.me\/|www\.)/i.test(text)) warnings.push('It contains a link.');
  if (SELF_REVEALING.some((re) => re.test(text)))
    warnings.push('It sounds like you are revealing who you are.');

  return { warnings, severe };
}
