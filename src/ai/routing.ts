import type { AiProfile } from '@/ai/profiles.js';
import type { ModelKey } from '@/ai/providers/openai.provider.js';

/** Anything that hints at reasoning, recommendations or a change goes to the capable model. */
const COMPLEX =
  /\b(gift|present|idea|recommend|suggest|compare|plan|why|explain|change|update|set|move|cancel|remove|add|budget|price)\b|საჩუქ|იდეა|შეცვალ|რატომ|ბიუჯეტ|ფას|დაამატ|წაშალ/iu;

/** Short questions only; long or multi-part messages usually need more reasoning. */
const MAX_SIMPLE_LENGTH = 160;

/**
 * Model routing (PLAN.md §27): the capable model is the default; short,
 * simple questions in general chat ("when is the exchange?") go to the
 * economical model. Organizer conversations (which may change an event)
 * and anything with a complexity hint never get downgraded.
 */
export function routeModel(
  profile: Pick<AiProfile, 'id' | 'model'>,
  text: string,
  options: { enabled: boolean },
): ModelKey {
  if (!options.enabled) return profile.model;
  if (profile.id !== 'GENERAL' && profile.id !== 'PUBLIC_GROUP') return profile.model;
  const clean = text.trim();
  const questions = (clean.match(/\?/g) ?? []).length;
  if (clean.length > MAX_SIMPLE_LENGTH || questions > 1 || COMPLEX.test(clean)) {
    return profile.model;
  }
  return 'structured';
}
