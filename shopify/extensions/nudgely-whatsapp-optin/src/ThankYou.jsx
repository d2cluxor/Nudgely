import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { OptInBlock } from './OptInBlock.jsx';

export default async () => {
  render(<ThankYou />, document.body);
};

function ThankYou() {
  // Order confirmation API: the order id (gid://shopify/OrderIdentity/… on some versions:
  // [EXT-VERIFY] the server accepts gid://shopify/Order/<id> or the numeric id).
  const order = shopify.orderConfirmation?.value?.order;
  const phone = shopify.shippingAddress?.value?.phone ?? shopify.buyerIdentity?.phone?.value ?? '';
  return (
    <OptInBlock
      orderId={order?.id?.replace('OrderIdentity', 'Order')}
      phone={phone}
      target="purchase.thank-you.block.render"
    />
  );
}
