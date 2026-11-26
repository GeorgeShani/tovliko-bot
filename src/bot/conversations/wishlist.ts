import { renderMyWishlist } from '@/modules/topics/private-views.js';
import type { Actor } from '@/modules/events/events.service.js';
import { toKeyboard } from '@/integrations/telegram/gateway.js';
import { AppError } from '@/shared/errors.js';
import type { Services } from '@/services.js';
import type { BotConversation, ConvContext } from '@/bot/context.js';
import { ask, parsers } from '@/bot/conversations/ask.js';

export const WISHLIST_ADD_CONVERSATION = 'wishlistAdd';
export const WISHLIST_TEXT_CONVERSATION = 'wishlistText';
export type WishlistTextField = 'pref' | 'restr' | 'int';

/** Run a wishlist mutation outside the replayed conversation body and return the refreshed menu. */
async function mutate(
  conversation: BotConversation,
  services: Services,
  eventId: string,
  userId: string,
  op: () => Promise<unknown>,
) {
  return conversation.external(async () => {
    try {
      await op();
      const view = await services.wishlists.getMine(eventId, userId);
      return { ok: true as const, view: renderMyWishlist(eventId, view, services.ai.isEnabled()) };
    } catch (err) {
      if (err instanceof AppError) return { ok: false as const, error: err.message };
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
  ): Promise<void> {
    const title = (await ask(
      conversation,
      ctx,
      'What would you like? (item name)',
      parsers.title,
    ))!;
    const description = await ask(
      conversation,
      ctx,
      'A short description? (size, color, edition…)',
      parsers.text(300),
      { skippable: true },
    );
    const link = await ask(conversation, ctx, 'A link to the item?', parsers.url, {
      skippable: true,
    });
    const price = await ask(
      conversation,
      ctx,
      'Approximate price? (just the number)',
      parsers.amount,
      {
        skippable: true,
      },
    );

    const result = await mutate(conversation, services, eventId, actor.userId, () =>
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
      await ctx.reply(`☃️ I couldn't add that: ${result.error}`);
      return;
    }
    await ctx.reply('✅ Added to your wishlist.');
    await ctx.reply(result.view.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.view),
    });
  };
}

const TEXT_PROMPTS: Record<WishlistTextField, string> = {
  pref: 'Describe what you like (preferred gifts, styles, favorite colors…).',
  restr: 'Anything you do NOT want? (allergies, things you already have…)',
  int: 'List your interests, separated by commas.',
};

/** Edit preferences, restrictions or interests. */
export function wishlistTextWizard(services: Services) {
  return async function wishlistText(
    conversation: BotConversation,
    ctx: ConvContext,
    eventId: string,
    field: WishlistTextField,
    actor: Actor,
  ): Promise<void> {
    const prompt = `${TEXT_PROMPTS[field]}\n(/skip to clear it)`;
    const patch =
      field === 'int'
        ? {
            interests:
              (await ask(conversation, ctx, prompt, parsers.interests, { skippable: true })) ?? [],
          }
        : field === 'pref'
          ? {
              preferences:
                (await ask(conversation, ctx, prompt, parsers.text(500), { skippable: true })) ??
                null,
            }
          : {
              restrictions:
                (await ask(conversation, ctx, prompt, parsers.text(500), { skippable: true })) ??
                null,
            };

    const result = await mutate(conversation, services, eventId, actor.userId, () =>
      services.wishlists.updateTexts({ eventId, userId: actor.userId, patch }),
    );
    if (!result.ok) {
      await ctx.reply(`☃️ I couldn't save that: ${result.error}`);
      return;
    }
    await ctx.reply('✅ Saved.');
    await ctx.reply(result.view.text, {
      parse_mode: 'HTML',
      reply_markup: toKeyboard(result.view),
    });
  };
}
