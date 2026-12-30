/**
 * Ready-made WhatsApp templates (the template library). Every entry passes lintTemplate with no
 * errors (see template-library.test.ts); the brand edits the wording and submits it to Meta.
 *
 * Website buttons on campaign templates point at `https://LINK_DOMAIN/l/{{1}}` and are filled with
 * a tracked link; libraryDraft() swaps LINK_DOMAIN for the workspace's link address.
 */
import type { TemplateDraft, VariableSpec } from './templates';

export const LIBRARY_GROUPS = [
  { key: 'offers', title: 'Sales and offers' },
  { key: 'festive', title: 'Festive' },
  { key: 'cart', title: 'Cart and browse' },
  { key: 'orders', title: 'Orders and shipping' },
  { key: 'cod', title: 'COD and payments' },
  { key: 'retention', title: 'Loyalty and win-back' },
  { key: 'feedback', title: 'Reviews and feedback' },
  { key: 'support', title: 'Support and service' },
  { key: 'account', title: 'Login codes' },
] as const;
export type LibraryGroup = (typeof LIBRARY_GROUPS)[number]['key'];

/** Where the template is meant to be used. */
export type LibraryUse = 'campaign' | 'journey' | 'reply';

export interface LibraryTemplate {
  key: string;
  title: string;
  description: string;
  group: LibraryGroup;
  use: LibraryUse;
  draft: TemplateDraft;
}

export const LINK_PLACEHOLDER = 'https://LINK_DOMAIN';
const TRACKED = `${LINK_PLACEHOLDER}/l/{{1}}`;

const name1: VariableSpec = { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' };
const shop: VariableSpec = { sample: 'Glow Naturals', binding: 'shop.name' };
const link: VariableSpec = { sample: 'a1b2c3', binding: 'link.tracked' };
const orderNo: VariableSpec = { sample: '#1042', binding: 'order.name' };
const orderTotal: VariableSpec = { sample: '1,299', binding: 'order.total' };
const tracking: VariableSpec = { sample: 'AWB123456', binding: 'order.tracking_url' };
const STOP = 'Reply STOP to unsubscribe';

interface Extras {
  header?: TemplateDraft['header'];
  footer?: string;
  buttons?: TemplateDraft['buttons'];
  variables?: TemplateDraft['variables'];
  language?: string;
}
type DraftInput = Omit<TemplateDraft, 'header' | 'footer' | 'buttons' | 'variables'> & Extras;

function t(
  key: string,
  title: string,
  description: string,
  group: LibraryGroup,
  use: LibraryUse,
  d: DraftInput,
): LibraryTemplate {
  return {
    key,
    title,
    description,
    group,
    use,
    draft: {
      header: { type: 'none' },
      footer: d.category === 'marketing' ? STOP : '',
      buttons: [],
      variables: {},
      ...d,
    },
  };
}

/** Marketing campaign template: name + shop in the body and a tracked "shop" button. */
function promo(
  key: string,
  title: string,
  description: string,
  group: LibraryGroup,
  body: string,
  button: string,
  extra: Extras = {},
): LibraryTemplate {
  return t(key, title, description, group, 'campaign', {
    name: key,
    category: 'marketing',
    language: 'en',
    body,
    buttons: [{ type: 'url', text: button, url: TRACKED }],
    ...extra,
    variables: { 'body.1': name1, 'body.2': shop, 'button.0.1': link, ...extra.variables },
  });
}

export const TEMPLATE_LIBRARY: LibraryTemplate[] = [
  // ---- Sales and offers -----------------------------------------------------
  promo(
    'flash_sale',
    'Flash sale',
    'A short sale with a deadline. Good for clearing stock fast.',
    'offers',
    'Hi {{1}}, our *flash sale* is live at {{2}}! ⚡\n\nUp to 40% off bestsellers for the next 24 hours only. Grab yours before it ends.',
    'Shop the sale',
    { header: { type: 'text', text: 'Flash sale: 24 hours only' } },
  ),
  promo(
    'new_launch',
    'New product launch',
    'Announce a new product or collection to your customers.',
    'offers',
    'Hi {{1}}, something new just landed at {{2}} ✨\n\nMeet our latest collection, made with the same care you love. Be among the first to try it.',
    'See what is new',
    { header: { type: 'image' } },
  ),
  t(
    'coupon_code',
    'Coupon code',
    'Send a discount code customers can copy with one tap.',
    'offers',
    'campaign',
    {
      name: 'coupon_code',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, here is a little treat from {{2}} 🎁\n\nUse the code below for 15% off your next order. Valid for 7 days.',
      buttons: [
        { type: 'copy_code', example: 'GLOW15' },
        { type: 'url', text: 'Shop now', url: TRACKED },
      ],
      variables: { 'body.1': name1, 'body.2': shop, 'button.1.1': link },
    },
  ),
  promo(
    'free_shipping',
    'Free shipping weekend',
    'Remove the shipping barrier for a few days.',
    'offers',
    'Hi {{1}}, this weekend shipping is on us at {{2}} 🚚\n\nFree delivery on every order, no minimum. Offer ends Sunday midnight.',
    'Start shopping',
  ),
  promo(
    'bogo_offer',
    'Buy one get one',
    'A BOGO offer on selected products.',
    'offers',
    'Hi {{1}}, it is *Buy 1 Get 1* time at {{2}}! 🛍️\n\nPick any two from the offer range and pay for one. While stocks last.',
    'Pick my two',
  ),
  promo(
    'end_of_season_sale',
    'End of season sale',
    'Big seasonal clearance.',
    'offers',
    'Hi {{1}}, the *End of Season Sale* is here at {{2}}.\n\nFlat 30–50% off across the store. Best sizes go first, so shop early.',
    'Shop EOSS',
  ),
  promo(
    'vip_early_access',
    'VIP early access',
    'Let your best customers shop a sale before everyone else.',
    'retention',
    'Hi {{1}}, as one of our favourite customers you get *early access* to the {{2}} sale 💎\n\nShop 24 hours before everyone else.',
    'Shop early',
  ),
  // ---- Festive --------------------------------------------------------------
  promo(
    'festive_diwali',
    'Diwali sale',
    'Festive greeting with a Diwali offer.',
    'festive',
    'Hi {{1}}, Happy Diwali from all of us at {{2}}! 🪔\n\nLight up the festival with our Diwali gifting range and up to 30% off.',
    'Shop Diwali gifts',
    { header: { type: 'image' } },
  ),
  promo(
    'festive_holi',
    'Holi offer',
    'Colourful Holi greeting and offer.',
    'festive',
    'Hi {{1}}, Happy Holi from {{2}}! 🎨\n\nCelebrate with our Holi specials and 20% off sitewide this week.',
    'Celebrate with us',
  ),
  promo(
    'festive_rakhi',
    'Raksha Bandhan gifting',
    'Rakhi gifting reminder with delivery cut-off.',
    'festive',
    'Hi {{1}}, Raksha Bandhan is almost here 🎀\n\nFind the perfect gift at {{2}}. Order by Friday for delivery before Rakhi.',
    'Find a gift',
  ),
  promo(
    'festive_new_year',
    'New Year sale',
    'Start the year with an offer.',
    'festive',
    'Hi {{1}}, Happy New Year from {{2}}! 🎉\n\nStart the year fresh with 25% off our new arrivals, this week only.',
    'Shop new arrivals',
  ),
  promo(
    'festive_mothers_day',
    "Mother's Day gifting",
    "Gift ideas for Mother's Day.",
    'festive',
    "Hi {{1}}, Mother's Day is on Sunday 💐\n\nShow her some love with a gift from {{2}}. Gift wrapping is free this week.",
    'See gift ideas',
  ),
  promo(
    'festive_diwali_hi',
    'Diwali sale (Hindi)',
    'Diwali greeting and offer in Hindi.',
    'festive',
    'नमस्ते {{1}}, {{2}} की ओर से दीपावली की शुभकामनाएँ! 🪔\n\nहमारे दिवाली गिफ्ट कलेक्शन पर पाएँ 30% तक की छूट।',
    'अभी खरीदें',
    { language: 'hi', footer: 'बंद करने के लिए STOP लिखें' },
  ),
  // ---- Cart and browse ------------------------------------------------------
  t(
    'cart_reminder',
    'Abandoned cart reminder',
    'Bring shoppers back to the cart they left.',
    'cart',
    'journey',
    {
      name: 'cart_reminder_1',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, you left *{{2}}* in your cart at {{3}}.\n\nIt is still saved for you. Tap below to finish your order.',
      buttons: [
        { type: 'url', text: 'Complete my order', url: 'https://your-store.in/cart/{{1}}' },
      ],
      variables: {
        'body.1': name1,
        'body.2': { sample: 'Masala chai 250g', binding: 'checkout.first_item' },
        'body.3': { sample: 'Chai Co', binding: 'shop.name' },
        'button.0.1': { sample: 'c1a2b3', binding: 'checkout.recovery_url' },
      },
    },
  ),
  t(
    'cart_reminder_offer',
    'Cart reminder with code',
    'Second cart reminder with a small discount code.',
    'cart',
    'journey',
    {
      name: 'cart_reminder_2_offer',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, your cart worth ₹{{2}} is waiting 🛒\n\nHere is 10% off to help you decide. Use the code below at checkout.',
      buttons: [
        { type: 'copy_code', example: 'CART10' },
        { type: 'url', text: 'Return to cart', url: 'https://your-store.in/cart/{{1}}' },
      ],
      variables: {
        'body.1': name1,
        'body.2': { sample: '1,499', binding: 'checkout.total' },
        'button.1.1': { sample: 'c1a2b3', binding: 'checkout.recovery_url' },
      },
    },
  ),
  t(
    'cart_reminder_hinglish',
    'Cart reminder (Hinglish)',
    'Friendly Hinglish cart reminder.',
    'cart',
    'journey',
    {
      name: 'cart_reminder_hinglish',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, aapka cart abhi bhi wait kar raha hai 😊\n\n*{{2}}* ab bhi stock mein hai. Order complete karne ke liye neeche tap karein.',
      buttons: [
        { type: 'url', text: 'Order complete karein', url: 'https://your-store.in/cart/{{1}}' },
      ],
      variables: {
        'body.1': name1,
        'body.2': { sample: 'Rose Glow Serum', binding: 'checkout.first_item' },
        'button.0.1': { sample: 'c1a2b3', binding: 'checkout.recovery_url' },
      },
    },
  ),
  t(
    'browse_reminder',
    'Viewed product reminder',
    'Remind shoppers about a product they looked at.',
    'cart',
    'journey',
    {
      name: 'browse_reminder',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, still thinking about *{{2}}*? 👀\n\nIt is one of our most loved picks. Take another look before it sells out.',
      buttons: [{ type: 'url', text: 'View product', url: 'https://your-store.in/products/{{1}}' }],
      variables: {
        'body.1': name1,
        'body.2': { sample: 'Rose Glow Serum', binding: 'product.title' },
        'button.0.1': { sample: 'rose-glow-serum', binding: 'product.url' },
      },
    },
  ),
  // ---- Orders and shipping --------------------------------------------------
  t(
    'order_confirmed',
    'Order confirmed',
    'Thank the customer and confirm the order.',
    'orders',
    'journey',
    {
      name: 'order_confirmed',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, thank you for your order {{2}} of ₹{{3}}.\n\nWe are packing it now and will message you when it ships.',
      variables: { 'body.1': name1, 'body.2': orderNo, 'body.3': orderTotal },
    },
  ),
  t(
    'order_shipped',
    'Order shipped',
    'Tell customers their order is on the way, with tracking.',
    'orders',
    'journey',
    {
      name: 'order_shipped',
      category: 'utility',
      language: 'en',
      body: 'Good news {{1}}! Your order {{2}} has shipped and is on its way.\n\nTrack it any time with the button below.',
      buttons: [{ type: 'url', text: 'Track order', url: 'https://your-store.in/track/{{1}}' }],
      variables: { 'body.1': name1, 'body.2': orderNo, 'button.0.1': tracking },
    },
  ),
  t(
    'out_for_delivery',
    'Out for delivery',
    'Delivery is today; ask them to keep the phone handy.',
    'orders',
    'journey',
    {
      name: 'out_for_delivery',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, your order {{2}} is *out for delivery* today with {{3}}.\n\nPlease keep your phone handy for the delivery partner.',
      variables: {
        'body.1': name1,
        'body.2': orderNo,
        'body.3': { sample: 'Delhivery', binding: 'order.courier', fallback: 'our courier' },
      },
    },
  ),
  t('order_delivered', 'Order delivered', 'Confirm delivery and offer help.', 'orders', 'journey', {
    name: 'order_delivered',
    category: 'utility',
    language: 'en',
    body: 'Hi {{1}}, your order {{2}} has been delivered.\n\nIf anything is not right, just reply to this message and we will help.',
    buttons: [
      { type: 'quick_reply', text: 'All good' },
      { type: 'quick_reply', text: 'I need help' },
    ],
    variables: { 'body.1': name1, 'body.2': orderNo },
  }),
  t(
    'delivery_failed',
    'Delivery attempt failed',
    'Ask the customer to reschedule a failed delivery.',
    'orders',
    'journey',
    {
      name: 'delivery_attempt_failed',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, the courier could not deliver your order {{2}} today.\n\nPlease tell us how to proceed so it reaches you.',
      buttons: [
        { type: 'quick_reply', text: 'Try again tomorrow' },
        { type: 'quick_reply', text: 'Change address' },
        { type: 'quick_reply', text: 'Talk to support' },
      ],
      variables: { 'body.1': name1, 'body.2': orderNo },
    },
  ),
  t('order_cancelled', 'Order cancelled', 'Confirm a cancellation.', 'orders', 'journey', {
    name: 'order_cancelled',
    category: 'utility',
    language: 'en',
    body: 'Hi {{1}}, your order {{2}} has been cancelled as requested.\n\nIf you paid online, the refund will reach your account in 5–7 working days.',
    variables: { 'body.1': name1, 'body.2': orderNo },
  }),
  t(
    'refund_processed',
    'Refund processed',
    'Let the customer know their refund is on the way.',
    'orders',
    'journey',
    {
      name: 'refund_processed',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, the refund of ₹{{2}} for order {{3}} has been processed.\n\nIt usually reaches your account in 5–7 working days.',
      variables: { 'body.1': name1, 'body.2': orderTotal, 'body.3': orderNo },
    },
  ),
  t('return_pickup', 'Return pickup scheduled', 'Confirm a return pickup.', 'orders', 'journey', {
    name: 'return_pickup_scheduled',
    category: 'utility',
    language: 'en',
    body: 'Hi {{1}}, a pickup for your return of order {{2}} is scheduled.\n\nPlease keep the item packed with its tags. We will update you once it is picked up.',
    variables: { 'body.1': name1, 'body.2': orderNo },
  }),
  t('order_shipped_hi', 'Order shipped (Hindi)', 'Shipping update in Hindi.', 'orders', 'journey', {
    name: 'order_shipped_hi',
    category: 'utility',
    language: 'hi',
    body: 'नमस्ते {{1}}, आपका ऑर्डर {{2}} भेज दिया गया है।\n\nनीचे दिए बटन से इसे कभी भी ट्रैक करें।',
    buttons: [{ type: 'url', text: 'ऑर्डर ट्रैक करें', url: 'https://your-store.in/track/{{1}}' }],
    variables: { 'body.1': name1, 'body.2': orderNo, 'button.0.1': tracking },
  }),
  // ---- COD and payments -----------------------------------------------------
  t(
    'cod_confirmation',
    'COD order confirmation',
    'Ask cash-on-delivery customers to confirm before you ship.',
    'cod',
    'journey',
    {
      name: 'cod_order_confirmation',
      category: 'utility',
      language: 'en',
      header: { type: 'text', text: 'Please confirm your order' },
      body: 'Hi {{1}}, thank you for shopping with {{2}}.\n\nYour cash on delivery order *{{3}}* for ₹{{4}} is ready. Please confirm so we can ship it.',
      buttons: [
        { type: 'quick_reply', text: 'Confirm order' },
        { type: 'quick_reply', text: 'Cancel order' },
        { type: 'quick_reply', text: 'Change address' },
      ],
      variables: {
        'body.1': name1,
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': orderNo,
        'body.4': orderTotal,
      },
    },
  ),
  t(
    'cod_confirmation_hi',
    'COD confirmation (Hindi)',
    'COD confirmation in Hindi.',
    'cod',
    'journey',
    {
      name: 'cod_order_confirmation_hi',
      category: 'utility',
      language: 'hi',
      body: 'नमस्ते {{1}}, {{2}} से खरीदारी के लिए धन्यवाद।\n\nआपका कैश ऑन डिलीवरी ऑर्डर *{{3}}* (₹{{4}}) तैयार है। कृपया पुष्टि करें ताकि हम इसे भेज सकें।',
      buttons: [
        { type: 'quick_reply', text: 'ऑर्डर कन्फर्म करें' },
        { type: 'quick_reply', text: 'ऑर्डर रद्द करें' },
      ],
      variables: { 'body.1': name1, 'body.2': shop, 'body.3': orderNo, 'body.4': orderTotal },
    },
  ),
  t(
    'cod_to_prepaid',
    'Pay online and save',
    'Offer COD customers a saving for paying online.',
    'cod',
    'journey',
    {
      name: 'cod_to_prepaid',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, your order {{2}} is confirmed.\n\nPay ₹{{3}} online now and we will ship it faster. Skip the cash at the door.',
      buttons: [{ type: 'url', text: 'Pay online', url: 'https://your-store.in/pay/{{1}}' }],
      variables: {
        'body.1': name1,
        'body.2': orderNo,
        'body.3': { sample: '1,249', binding: 'payment.amount' },
        'button.0.1': { sample: 'p1q2r3', binding: 'payment.url' },
      },
    },
  ),
  t(
    'payment_reminder',
    'Payment pending',
    'Remind about an unpaid online order.',
    'cod',
    'journey',
    {
      name: 'payment_pending',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, the payment for your order {{2}} of ₹{{3}} did not go through.\n\nYou can complete it with the button below. The order is held for 24 hours.',
      buttons: [{ type: 'url', text: 'Complete payment', url: 'https://your-store.in/pay/{{1}}' }],
      variables: {
        'body.1': name1,
        'body.2': orderNo,
        'body.3': orderTotal,
        'button.0.1': { sample: 'p1q2r3', binding: 'payment.url' },
      },
    },
  ),
  t(
    'review_and_pay',
    'Review and pay (in WhatsApp)',
    'Send an order card the customer pays inside WhatsApp, from the inbox after 24 hours.',
    'cod',
    'reply',
    {
      name: 'review_and_pay',
      category: 'utility',
      language: 'en',
      body: 'Your order is ready. Tap the button to see the items and pay securely inside WhatsApp.',
      footer: 'Payments by UPI, card or netbanking',
      buttons: [{ type: 'order_details' }],
      variables: {},
    },
  ),
  // ---- Loyalty and win-back -------------------------------------------------
  t(
    'welcome_offer',
    'Welcome offer',
    'Welcome a new subscriber with their first-order code.',
    'retention',
    'journey',
    {
      name: 'welcome_offer',
      category: 'marketing',
      language: 'en',
      body: 'Welcome to {{1}}, {{2}}! 👋\n\nAs a thank you for joining, here is a code for your first order: *{{3}}*. Happy shopping!',
      variables: {
        'body.1': shop,
        'body.2': name1,
        'body.3': { sample: 'WELCOME10', binding: 'shop.welcome_code', fallback: 'WELCOME10' },
      },
    },
  ),
  promo(
    'win_back',
    'Win-back: we miss you',
    'Bring back customers who have not ordered in a while.',
    'retention',
    'Hi {{1}}, it has been a while! We miss you at {{2}} 💛\n\nCome back and enjoy 20% off your next order this week.',
    'Come back',
  ),
  promo(
    'replenishment',
    'Time to restock',
    'Remind customers to reorder a product that runs out.',
    'retention',
    'Hi {{1}}, running low on your favourites from {{2}}?\n\nReorder in one tap so you never run out.',
    'Reorder now',
  ),
  promo(
    'back_in_stock',
    'Back in stock',
    'Tell customers a sold-out product is available again.',
    'retention',
    'Good news {{1}}! A customer favourite is *back in stock* at {{2}} 🎉\n\nIt sold out fast last time, so grab yours soon.',
    'Shop now',
  ),
  promo(
    'price_drop',
    'Price drop',
    'Tell interested customers a price has gone down.',
    'retention',
    'Hi {{1}}, a product you liked at {{2}} just got cheaper 📉\n\nThe new price is live for a limited time.',
    'See the new price',
  ),
  promo(
    'birthday_offer',
    'Birthday wish',
    'A birthday greeting with a gift.',
    'retention',
    'Happy birthday {{1}}! 🎂\n\nEveryone at {{2}} wishes you a wonderful year. Enjoy a birthday gift of 20% off, all week.',
    'Claim my gift',
  ),
  promo(
    'loyalty_points',
    'Loyalty points reminder',
    'Remind customers to use their reward points.',
    'retention',
    'Hi {{1}}, you have reward points waiting at {{2}} ⭐\n\nUse them on your next order before they expire at the end of the month.',
    'Use my points',
  ),
  promo(
    'referral',
    'Refer a friend',
    'Ask happy customers to refer friends.',
    'retention',
    'Hi {{1}}, love {{2}}? Share the love 💌\n\nRefer a friend and you both get ₹200 off your next order.',
    'Refer now',
  ),
  promo(
    'cross_sell',
    'Goes well with',
    'Suggest a product that pairs with their last order.',
    'retention',
    'Hi {{1}}, hope you are loving your last order from {{2}}!\n\nCustomers who bought it also love these picks. Take a look.',
    'See suggestions',
  ),
  // ---- Reviews and feedback -------------------------------------------------
  t(
    'review_request',
    'Review request',
    'Ask for a product review after delivery.',
    'feedback',
    'journey',
    {
      name: 'review_request',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, how are you liking your order {{2}}?\n\nA quick review helps other shoppers and means a lot to our small team. It takes 30 seconds.',
      buttons: [
        { type: 'quick_reply', text: 'Loved it' },
        { type: 'quick_reply', text: 'It was okay' },
        { type: 'quick_reply', text: 'Not happy' },
      ],
      variables: { 'body.1': name1, 'body.2': orderNo },
    },
  ),
  t(
    'nps_survey',
    'How likely to recommend',
    'A one-tap satisfaction survey.',
    'feedback',
    'journey',
    {
      name: 'nps_survey',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, how likely are you to recommend {{2}} to a friend?\n\nTap one option below. Your answer helps us improve.',
      buttons: [
        { type: 'quick_reply', text: 'Very likely' },
        { type: 'quick_reply', text: 'Maybe' },
        { type: 'quick_reply', text: 'Not likely' },
      ],
      variables: { 'body.1': name1, 'body.2': shop },
    },
  ),
  // ---- Support and service --------------------------------------------------
  t(
    'support_followup',
    'Support follow-up',
    'Reopen a conversation after the 24-hour window.',
    'support',
    'reply',
    {
      name: 'support_followup',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, this is {{2}} following up on your recent question.\n\nReply to this message and our team will pick it up right away.',
      variables: { 'body.1': name1, 'body.2': shop },
    },
  ),
  t(
    'address_confirmation',
    'Confirm delivery address',
    'Check an address before shipping.',
    'support',
    'journey',
    {
      name: 'address_confirmation',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, before we ship order {{2}}, please confirm your delivery address is correct.\n\nReply with any changes.',
      buttons: [
        { type: 'quick_reply', text: 'Address is correct' },
        { type: 'quick_reply', text: 'Change address' },
      ],
      variables: { 'body.1': name1, 'body.2': orderNo },
    },
  ),
  t(
    'opt_in_confirmation',
    'Opt-in thank you',
    'Confirm a customer subscribed to WhatsApp updates.',
    'support',
    'reply',
    {
      name: 'opt_in_confirmation',
      category: 'utility',
      language: 'en',
      body: 'Hi {{1}}, thank you for subscribing to updates from {{2}}.\n\nYou can reply STOP at any time to stop receiving messages.',
      variables: { 'body.1': name1, 'body.2': shop },
    },
  ),
  // ---- Login codes ----------------------------------------------------------
  t(
    'login_code',
    'Login code (OTP)',
    'One-time code for login or checkout verification.',
    'account',
    'reply',
    {
      name: 'login_code',
      category: 'authentication',
      language: 'en',
      body: 'Your verification code is *{{1}}*. Do not share it with anyone.',
      buttons: [{ type: 'copy_code', example: '482913' }],
      variables: { 'body.1': { sample: '482913', binding: 'static', fallback: '000000' } },
    },
  ),
  // ---- Replenishment and recommendations (G3, G4) -----------------------------
  t(
    'product_reorder',
    'Time to reorder (one tap)',
    'Sent a few days before a product they bought runs out. The button opens checkout with the product in the cart (and their code applied, if you chose a code pool).',
    'retention',
    'journey',
    {
      name: 'product_reorder',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, your {{2}} from {{3}} should be running low soon 🛒\n\nReorder in one tap: your cart is ready.',
      buttons: [{ type: 'url', text: 'Reorder now', url: TRACKED }],
      variables: {
        'body.1': name1,
        'body.2': {
          sample: 'Rosemary Hair Oil',
          binding: 'reorder.product',
          fallback: 'favourite product',
        },
        'body.3': shop,
        'button.0.1': { sample: 'a1b2c3', binding: 'reorder.url' },
      },
    },
  ),
  t(
    'picked_for_you',
    'Picked for you (recommendations)',
    'Three products picked for each person: often bought with what they bought, what they looked at, or bestsellers.',
    'retention',
    'journey',
    {
      name: 'picked_for_you',
      category: 'marketing',
      language: 'en',
      body: 'Hi {{1}}, picked for you at {{2}} ✨\n\n1. {{3}}\n2. {{4}}\n3. {{5}}\n\nReply with a number and we will send you the link.',
      variables: {
        'body.1': name1,
        'body.2': shop,
        'body.3': { sample: 'Aloe Face Gel', binding: 'rec.1.title', fallback: 'our bestsellers' },
        'body.4': { sample: 'Vitamin C Serum', binding: 'rec.2.title', fallback: 'new arrivals' },
        'body.5': { sample: 'Lip Balm Duo', binding: 'rec.3.title', fallback: 'gift sets' },
      },
    },
  ),
];

export function libraryTemplate(key: string): LibraryTemplate | undefined {
  return TEMPLATE_LIBRARY.find((x) => x.key === key);
}

/** A copy of the library draft with the tracked-link placeholder swapped for the real address. */
export function libraryDraft(key: string, linkBase: string): TemplateDraft | null {
  const tpl = libraryTemplate(key);
  if (!tpl) return null;
  const base = linkBase.replace(/\/+$/, '');
  const d: TemplateDraft = structuredClone(tpl.draft);
  d.buttons = d.buttons.map((b) =>
    b.type === 'url' ? { ...b, url: b.url.replace(LINK_PLACEHOLDER, base) } : b,
  );
  return d;
}
