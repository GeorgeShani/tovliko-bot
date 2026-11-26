import type { Locale } from '@/i18n/locale.js';

/*
 * Services raise errors in English (they are also logged and used by the
 * AI tools). This catalog translates them for the person who sees them.
 * Unknown messages fall back to English, never to silence.
 */

const KA_EXACT: Record<string, string> = {
  // events, participation, draw
  'Event not found.': 'ღონისძიება ვერ მოიძებნა.',
  'Only the event organizer can do that.': 'ამის გაკეთება მხოლოდ ორგანიზატორს შეუძლია.',
  'Only group administrators can create events.':
    'ღონისძიების შექმნა მხოლოდ ჯგუფის ადმინებს შეუძლიათ.',
  'Only administrators of that group can create events.':
    'ღონისძიების შექმნა მხოლოდ იმ ჯგუფის ადმინებს შეუძლიათ.',
  'Only group administrators can run setup.': 'ამის გაშვება მხოლოდ ჯგუფის ადმინებს შეუძლიათ.',
  'This group already has an active Secret Santa event.':
    'ამ ჯგუფს უკვე აქვს აქტიური საიდუმლო სანტა.',
  'This group already has an active event.': 'ამ ჯგუფს უკვე აქვს აქტიური ღონისძიება.',
  'This group already has an active event. Use /santa to see it.':
    'ამ ჯგუფს უკვე აქვს აქტიური ღონისძიება. სანახავად გამოიყენე /santa.',
  'That group already has an active event.': 'იმ ჯგუფს უკვე აქვს აქტიური ღონისძიება.',
  'Tovliko is not active in that group.': 'თოვლიკო იმ ჯგუფში აქტიური არ არის.',
  'Tovliko is not active in that group anymore.': 'თოვლიკო იმ ჯგუფში აღარ არის აქტიური.',
  "I'm not active in that group.": 'იმ ჯგუფში აქტიური არ ვარ.',
  "I'm not active in this group.": 'ამ ჯგუფში აქტიური არ ვარ.',
  'I am not active in that group.': 'იმ ჯგუფში აქტიური არ ვარ.',
  'I am no longer in that group.': 'იმ ჯგუფში აღარ ვარ.',
  'This group has no active event yet.': 'ამ ჯგუფს ჯერ აქტიური ღონისძიება არ აქვს.',
  'No active event here. An admin can start one with /create.':
    'აქ აქტიური ღონისძიება არ არის. ადმინს შეუძლია დაიწყოს ბრძანებით /create.',
  'This event belongs to another group.': 'ეს ღონისძიება სხვა ჯგუფს ეკუთვნის.',
  'This event has ended.': 'ეს ღონისძიება დასრულდა.',
  'This event is full.': 'ღონისძიება შევსებულია.',
  'Registration is not open.': 'რეგისტრაცია ღია არ არის.',
  'The registration deadline has passed.': 'რეგისტრაციის ვადა გავიდა.',
  'The registration deadline has passed. Edit the deadline first.':
    'რეგისტრაციის ვადა გავიდა. ჯერ ვადა შეცვალე.',
  'Only members of the group can join.': 'შემოერთება მხოლოდ ჯგუფის წევრებს შეუძლიათ.',
  'The organizer removed you from this event.': 'ორგანიზატორმა ამ ღონისძიებიდან ამოგშალა.',
  'Join the event first.': 'ჯერ შემოუერთდი ღონისძიებას.',
  'Settings can no longer be changed.': 'პარამეტრების შეცვლა აღარ შეიძლება.',
  'This panel is out of date.': 'ეს პანელი მოძველებულია.',
  'This panel is out of date. Please reopen it.': 'ეს პანელი მოძველებულია. გახსენი თავიდან.',
  'The names were already distributed.': 'სახელები უკვე გადანაწილდა.',
  'The draw is not available in the current state.': 'ახლა წილისყრა შეუძლებელია.',
  'The participant list changed. Please review it and try again.':
    'მონაწილეების სია შეიცვალა. გადახედე და სცადე თავიდან.',
  'The names were already drawn. Cancelling needs an explicit confirmation.':
    'სახელები უკვე გადანაწილდა. გაუქმებას ცალსახა დადასტურება სჭირდება.',
  'The names were already drawn, so participants can no longer change.':
    'სახელები უკვე გადანაწილდა, ამიტომ მონაწილეები აღარ იცვლება.',
  'Participants cannot change right now.': 'მონაწილეების შეცვლა ახლა შეუძლებელია.',
  "The names haven't been distributed yet.": 'სახელები ჯერ არ გადანაწილებულა.',
  'You are not participating in this event.': 'ამ ღონისძიებაში არ მონაწილეობ.',
  'You are not participating in that event.': 'იმ ღონისძიებაში არ მონაწილეობ.',
  "You're not part of any running event.": 'არცერთ აქტიურ ღონისძიებაში არ მონაწილეობ.',
  "You don't organize a running event.": 'აქტიურ ღონისძიებას არ ხელმძღვანელობ.',
  'Participant not found.': 'მონაწილე ვერ მოიძებნა.',
  'Gift status can only change after the draw.':
    'საჩუქრის სტატუსი მხოლოდ წილისყრის შემდეგ იცვლება.',
  'You have no gift to update in this event.': 'ამ ღონისძიებაში განსაახლებელი საჩუქარი არ გაქვს.',
  'Only finished events can be archived.': 'დაარქივება მხოლოდ დასრულებულ ღონისძიებას შეიძლება.',
  'Only a finished event can be repeated.': 'გამეორება მხოლოდ დასრულებულ ღონისძიებას შეიძლება.',
  "Next year's edition already exists.": 'მომავალი წლის ღონისძიება უკვე არსებობს.',
  'This can only change before the draw.': 'ეს მხოლოდ წილისყრამდე იცვლება.',
  'Exclusions can only change before the draw.': 'გამონაკლისები მხოლოდ წილისყრამდე იცვლება.',
  'Both people must be participants.': 'ორივე ადამიანი მონაწილე უნდა იყოს.',
  'Pick two different people.': 'აირჩიე ორი სხვადასხვა ადამიანი.',
  'That rule would make the draw impossible with the current participants.':
    'ამ წესით მიმდინარე მონაწილეებთან წილისყრა შეუძლებელი გახდება.',
  'The exclusions make a fair draw impossible.':
    'გამონაკლისების გამო სამართლიანი წილისყრა შეუძლებელია.',
  'Remove an exclusion, then try again.': 'წაშალე რომელიმე გამონაკლისი და სცადე თავიდან.',
  "Remove an exclusion or allow last year's pairs again, then try again.":
    'წაშალე გამონაკლისი ან დაუშვი შარშანდელი წყვილები და სცადე თავიდან.',
  'Unknown action.': 'უცნობი მოქმედება.',
  'That is not a valid event id.': 'ღონისძიების არასწორი იდენტიფიკატორი.',
  'This link is no longer valid.': 'ეს ბმული აღარ მოქმედებს.',
  'Start a private chat with me first.': 'ჯერ ჩემთან პირადი ჩატი დაიწყე.',
  'I could not identify you.': 'ვერ დაგადგინე.',
  'Please act as yourself, not as an anonymous admin.':
    'იმოქმედე საკუთარი სახელით და არა როგორც ანონიმური ადმინი.',
  'Please send this as yourself, not as an anonymous admin.':
    'გაგზავნე საკუთარი სახელით და არა როგორც ანონიმური ადმინი.',
  'Invalid budget.': 'არასწორი ბიუჯეტი.',
  'Dates must be YYYY-MM-DD.': 'თარიღები უნდა იყოს ფორმატით წწწწ-თთ-დდ.',
  'Maximum budget must not be below the minimum':
    'მაქსიმალური ბიუჯეტი მინიმალურზე ნაკლები ვერ იქნება',
  'The gift exchange must be after the registration deadline':
    'საჩუქრების გაცვლა რეგისტრაციის დასრულების შემდეგ უნდა იყოს',
  'The registration deadline must be in the future': 'რეგისტრაციის ვადა მომავალში უნდა იყოს',
  'Participant limit is below the minimum number of participants':
    'მონაწილეების ლიმიტი მინიმალურ რაოდენობაზე ნაკლებია',
  'Name is required': 'სახელი აუცილებელია',
  'Name is too long (max 80)': 'სახელი ძალიან გრძელია (მაქს. 80)',
  // wishlists
  'That item was not found.': 'ნივთი ვერ მოიძებნა.',
  'There is nothing to add.': 'დასამატებელი არაფერია.',
  'There is nothing to change.': 'შესაცვლელი არაფერია.',
  "I couldn't find anything to add. Try describing what you like.":
    'დასამატებელი ვერაფერი ვიპოვე. სცადე აღწერო, რა მოგწონს.',
  // anonymous messages
  'Anonymous messages are available after the draw.':
    'ანონიმური შეტყობინებები წილისყრის შემდეგ ხელმისაწვდომია.',
  'The organizer turned anonymous messages off for this event.':
    'ორგანიზატორმა ამ ღონისძიებაში ანონიმური შეტყობინებები გამორთო.',
  'They are not accepting anonymous messages right now.': 'ახლა ანონიმურ შეტყობინებებს არ იღებს.',
  'Your anonymous messaging is paused because of reports.':
    'საჩივრების გამო შენი ანონიმური შეტყობინებები შეჩერებულია.',
  "You've reached today's message limit.": 'დღევანდელი შეტყობინებების ლიმიტი ამოიწურა.',
  "You've sent a lot of messages. Please wait a bit.": 'ბევრი შეტყობინება გააგზავნე. ცოტა დაიცადე.',
  'You have nobody to message in this event yet.': 'ამ ღონისძიებაში ჯერ არავის მისწერ.',
  'The message is empty.': 'შეტყობინება ცარიელია.',
  'Message not found.': 'შეტყობინება ვერ მოიძებნა.',
  'The announcement is empty.': 'განცხადება ცარიელია.',
  // disclosure hints (anonymous messages)
  'It mentions your own name.': 'შენს სახელს ახსენებს.',
  'It contains your Telegram username.': 'შენს Telegram იუზერნეიმს შეიცავს.',
  'It contains an @username.': '@იუზერნეიმს შეიცავს.',
  'It contains an e-mail address.': 'ელფოსტის მისამართს შეიცავს.',
  'It contains what looks like a phone number.': 'ტელეფონის ნომრის მსგავს რამეს შეიცავს.',
  'It contains a link.': 'ბმულს შეიცავს.',
  'It sounds like you are revealing who you are.': 'ისე ჟღერს, თითქოს ამხელ, ვინ ხარ.',
  // AI
  'AI features are not available right now.': 'AI ფუნქციები ახლა მიუწვდომელია.',
  "I couldn't come up with questions right now.": 'ახლა კითხვები ვერ მოვიფიქრე.',
  "I couldn't translate that.": 'ვერ ვთარგმნე.',
  "I couldn't write that one. Try describing it differently.":
    'ვერ დავწერე. სცადე სხვანაირად აღწერო.',
  'That proposal was already handled.': 'ეს შეთავაზება უკვე დამუშავდა.',
  'That proposal was cancelled.': 'ეს შეთავაზება გაუქმდა.',
  'This proposal expired. Please ask me again.': 'შეთავაზებას ვადა გაუვიდა. მკითხე თავიდან.',
  'This proposal is no longer available.': 'ეს შეთავაზება აღარ არის ხელმისაწვდომი.',
  'This proposal is out of date.': 'ეს შეთავაზება მოძველებულია.',
  [[
    '☃️ My AI magic is taking a little break.',
    '',
    'You can still view your recipient, manage your wishlist, and participate in Secret Santa.',
    '',
    'Please try the AI assistant again later.',
  ].join('\n')]: [
    '☃️ ჩემი AI ჯადოქრობა ცოტა ხნით ისვენებს.',
    '',
    'ადრესატის ნახვა, სურვილების სიის მართვა და საიდუმლო სანტაში მონაწილეობა ისევ შეგიძლია.',
    '',
    'AI ასისტენტი მოგვიანებით სცადე.',
  ].join('\n'),
  'Please review and accept the AI privacy notice first.':
    'ჯერ გაეცანი და დაეთანხმე AI-ის კონფიდენციალურობის შეტყობინებას.',
  'AI features are turned off for you. You can turn them on in /settings.':
    'AI ფუნქციები შენთვის გამორთულია. ჩართვა შეგიძლია /settings-ში.',
  'The organizer turned AI features off for this event.':
    'ორგანიზატორმა ამ ღონისძიებაში AI ფუნქციები გამორთო.',
  "☃️ You've reached today's AI limit. Please try again tomorrow.":
    '☃️ დღევანდელი AI ლიმიტი ამოიწურა. სცადე ხვალ.',
  "☃️ This event has reached today's AI limit. Please try again tomorrow.":
    '☃️ ამ ღონისძიებამ დღევანდელი AI ლიმიტი ამოწურა. სცადე ხვალ.',
  "☃️ You've used today's product searches. Please try again tomorrow.":
    '☃️ დღევანდელი პროდუქტების ძებნა ამოიწურა. სცადე ხვალ.',
  '☃️ I am a little busy right now. Please try again in a moment.':
    '☃️ ახლა ცოტა დაკავებული ვარ. სცადე ცოტა ხანში.',
  '☃️ That message is too long for me. Could you shorten it?':
    '☃️ ეს შეტყობინება ჩემთვის ძალიან გრძელია. შეამოკლებ?',
  '☃️ I am getting too many requests. Please try again in a minute.':
    '☃️ ძალიან ბევრი მოთხოვნა მაქვს. სცადე ერთ წუთში.',
  '☃️ That took too long. Please try again.': '☃️ ძალიან დიდხანს გაგრძელდა. სცადე თავიდან.',
  "☃️ I couldn't put together a good answer. Please try again.":
    '☃️ კარგი პასუხი ვერ შევადგინე. სცადე თავიდან.',
  "☃️ I can't help with that one.": '☃️ ამაში ვერ დაგეხმარები.',
  'Cancelled.': 'გაუქმდა.',
  "I've prepared a proposal. Please check it below and confirm if it looks right. ☃️":
    'შეთავაზება მოვამზადე. გადახედე ქვემოთ და დაადასტურე, თუ სწორია. ☃️',
};

/** Messages with values in them: [English pattern, Georgian template using $1, $2…]. */
const KA_PATTERNS: [RegExp, string][] = [
  [
    /^At least (\d+) participants are needed \(currently (\d+)\)\.$/,
    'საჭიროა მინიმუმ $1 მონაწილე (ახლა $2-ია).',
  ],
  [/^Nobody is left for: (.+)\.$/, 'ვეღარავის ჩუქნიან: $1.'],
  [
    /^The limit is below the current number of participants \((\d+)\)\.$/,
    'ლიმიტი მიმდინარე მონაწილეების რაოდენობაზე ($1) ნაკლებია.',
  ],
  [/^A wishlist can hold up to (\d+) items\.$/, 'სურვილების სიაში მაქსიმუმ $1 ნივთი ეტევა.'],
  [/^Please keep it under (\d+) characters\.$/, 'გთხოვ, $1 სიმბოლოზე ნაკლები.'],
  [/^Unknown time zone "(.+)"\.$/, 'უცნობი დროის სარტყელი „$1“.'],
  [/^"(.+)" is not a valid amount\.$/, '„$1“ არასწორი თანხაა.'],
  [
    /^"(.+)" is not a valid date \(use YYYY-MM-DD\)\.$/,
    '„$1“ არასწორი თარიღია (ფორმატი: წწწწ-თთ-დდ).',
  ],
  [/^Cannot change a gift from (.+) to (.+)\.$/, 'საჩუქრის სტატუსი ვერ შეიცვლება: $1 → $2.'],
  [/^Cannot change status from (.+) to (.+)\.$/, 'სტატუსი ვერ შეიცვლება: $1 → $2.'],
];

function translateKa(message: string): string | undefined {
  const exact = KA_EXACT[message];
  if (exact) return exact;
  for (const [pattern, template] of KA_PATTERNS) {
    const m = pattern.exec(message);
    if (m) return template.replace(/\$(\d)/g, (_, i: string) => m[Number(i)] ?? '');
  }
  return undefined;
}

/**
 * Translate a user-facing service/AI error. Composite messages (several
 * sentences, or "a; b" validation lists) are translated piece by piece.
 */
export function translateError(message: string, locale: Locale): string {
  if (locale === 'en') return message;
  const whole = translateKa(message);
  if (whole) return whole;
  const parts = message.split(/(?<=\.)\s+|;\s+/);
  if (parts.length > 1) {
    const translated = parts.map((p) => translateKa(p));
    if (translated.every(Boolean)) return translated.join(' ');
  }
  return message;
}
