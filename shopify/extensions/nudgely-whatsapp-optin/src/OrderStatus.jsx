import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { OptInBlock } from './OptInBlock.jsx';

export default async () => {
  render(<OrderStatus />, document.body);
};

function OrderStatus() {
  const order = shopify.order?.value;
  const phone = shopify.shippingAddress?.value?.phone ?? '';
  return (
    <OptInBlock
      orderId={order?.id}
      phone={phone}
      target="customer-account.order-status.block.render"
    />
  );
}
