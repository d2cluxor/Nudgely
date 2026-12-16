import type { TemplateDraft } from '@nudgely/core/templates';

/** Ready-made drafts for the first playbooks (FR-TPL-005, English first). Edited before submission. */
export const TEMPLATE_STARTERS: Array<{
  key: string;
  title: string;
  description: string;
  draft: TemplateDraft;
}> = [
  {
    key: 'cod_confirmation',
    title: 'COD order confirmation',
    description: 'Ask cash-on-delivery customers to confirm before you ship.',
    draft: {
      name: 'cod_order_confirmation',
      category: 'utility',
      language: 'en',
      header: { type: 'text', text: 'Please confirm your order' },
      body: 'Hi {{1}}, thank you for shopping with {{2}}.\n\nYour cash on delivery order *{{3}}* for ₹{{4}} is ready. Please confirm so we can ship it.',
      footer: '',
      buttons: [
        { type: 'quick_reply', text: 'Confirm order' },
        { type: 'quick_reply', text: 'Cancel order' },
        { type: 'quick_reply', text: 'Change address' },
      ],
      variables: {
        'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
        'body.2': { sample: 'Chai Co', binding: 'shop.name' },
        'body.3': { sample: '#1042', binding: 'order.name' },
        'body.4': { sample: '1,299', binding: 'order.total' },
      },
    },
  },
  {
    key: 'cart_reminder',
    title: 'Abandoned cart reminder',
    description: 'Bring shoppers back to the cart they left.',
    draft: {
      name: 'cart_reminder_1',
      category: 'marketing',
      language: 'en',
      header: { type: 'none' },
      body: 'Hi {{1}}, you left *{{2}}* in your cart at {{3}}.\n\nIt is still saved for you. Tap below to finish your order.',
      footer: 'Reply STOP to unsubscribe',
      buttons: [
        { type: 'url', text: 'Complete my order', url: 'https://your-store.in/cart/{{1}}' },
      ],
      variables: {
        'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
        'body.2': { sample: 'Masala chai 250g', binding: 'checkout.first_item' },
        'body.3': { sample: 'Chai Co', binding: 'shop.name' },
        'button.0.1': { sample: 'c1a2b3', binding: 'checkout.recovery_url' },
      },
    },
  },
  {
    key: 'order_shipped',
    title: 'Order shipped',
    description: 'Tell customers their order is on the way, with tracking.',
    draft: {
      name: 'order_shipped',
      category: 'utility',
      language: 'en',
      header: { type: 'none' },
      body: 'Good news {{1}}! Your order {{2}} has shipped and is on its way.\n\nTrack it any time with the button below.',
      footer: '',
      buttons: [{ type: 'url', text: 'Track order', url: 'https://your-store.in/track/{{1}}' }],
      variables: {
        'body.1': { sample: 'Asha', binding: 'contact.first_name', fallback: 'there' },
        'body.2': { sample: '#1042', binding: 'order.name' },
        'button.0.1': { sample: 'AWB123456', binding: 'order.tracking_url' },
      },
    },
  },
];
