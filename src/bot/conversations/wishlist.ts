import { renderMyWishlist } from '@/modules/topics/private-views.js';
import type { Actor } from '@/modules/events/events.service.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { AppError } from '@/shared/errors.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { ask, parsersFor } from '@/bot/conversations/ask.js';
import { t, translateError, type Locale } from '@/i18n/index.js';

export const WISHLIST_ADD_CONVERSATION = 'wishlistAdd';
export const WISHLIST_TEXT_CONVERSATION = 'wishlistText';
export type WishlistTextField = 'pref' | 'restr' | 'int';

/** Run a wishlist mutation outside the replayed conversation body and return the refreshed menu. */
async function mutate(
  conversation: BotConversation,
  services: Services,
  eventId: string,
  userId: string,
  locale: Locale,
  op: () => Promise<unknown>,
) {
  return conversation.external(async () => {
    try {
      await op();
      const view = await services.wishlists.getMine(eventId, userId);
      return {
        ok: true as const,
        view: renderMyWishlist(eventId, view, services.ai.isEnabled(), locale),
      };
    } catch (err) {
      if (err instanceof AppError) {
        return { ok: false as const, error: translateError(err.message, locale) };
      }
      throw err;
    }
  });
}

/** Traditional wishlist editing: add one item (title, optional details). */
export function wishlistAddWizard(services: Services) {
  return async function wishlistAdd(
    conversation: BotConversation,
    ctx: ConvContext,
    eventId: string,
    actor: Actor,
    locale: Locale = 'en',
  ): Promise<void> {
    const w = t(locale).wishlist;
    const parsers = parsersFor(locale);
    const opt = { locale };
    const skip = { locale, skippable: true };
    const title = (await ask(conversation, ctx, w.askTitle, parsers.title, opt))!;
    const description = await ask(conversation, ctx, w.askDescription, parsers.text(300), skip);
    const link = await ask(conversation, ctx, w.askLink, parsers.url, skip);
    const price = await ask(conversation, ctx, w.askPrice, parsers.amount, skip);

    const result = await mutate(conversation, services, eventId, actor.userId, locale, () =>
      services.wishlists.addItem({
        eventId,
        userId: actor.userId,
        item: {
          title,
          description: description ?? null,
          productUrl: link ?? null,
          estimatedPriceMinor: price ?? null,
        },
      }),
    );
    if (!result.ok) {
      await ctx.reply(w.addFailed(result.error));
      return;
    }
    await ctx.reply(w.added);
    await ctx.reply(result.view.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.view),
    });
  };
}

/** Edit preferences, restrictions or interests. */
export function wishlistTextWizard(services: Services) {
  return async function wishlistText(
    conversation: BotConversation,
    ctx: ConvContext,
    eventId: string,
    field: WishlistTextField,
    actor: Actor,
    locale: Locale = 'en',
  ): Promise<void> {
    const m = t(locale);
    const w = m.wishlist;
    const parsers = parsersFor(locale);
    const skip = { locale, skippable: true };
    const base = field === 'pref' ? w.promptPref : field === 'restr' ? w.promptRestr : w.promptInt;
    const prompt = `${base}\n${m.common.skipToClear}`;
    const patch =
      field === 'int'
        ? {
            interests: (await ask(conversation, ctx, prompt, parsers.interests, skip)) ?? [],
          }
        : field === 'pref'
          ? {
              preferences: (await ask(conversation, ctx, prompt, parsers.text(500), skip)) ?? null,
            }
          : {
              restrictions: (await ask(conversation, ctx, prompt, parsers.text(500), skip)) ?? null,
            };

    const result = await mutate(conversation, services, eventId, actor.userId, locale, () =>
      services.wishlists.updateTexts({ eventId, userId: actor.userId, patch }),
    );
    if (!result.ok) {
      await ctx.reply(w.saveFailed(result.error));
      return;
    }
    await ctx.reply(w.saved);
    await ctx.reply(result.view.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.view),
    });
  };
}
