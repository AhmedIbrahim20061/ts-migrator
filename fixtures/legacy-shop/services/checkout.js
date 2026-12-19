const { createCart } = require('./cart');
const { roundCents, applyTax, formatPrice } = require('../utils/currency');

function processOrder({ customerEmail, items, taxRate = 0.08, discountRate = 0 }) {
  const cart = createCart(customerEmail);

  for (const item of items) {
    cart.addItem(item.product, item.quantity);
  }

  const lineItems = cart.getItems().map(({ product, quantity }) => {
    const lineTotal = roundCents(product.price * quantity);
    return {
      id: product.id,
      name: product.name,
      unitPrice: formatPrice(product.price),
      quantity,
      lineTotal: formatPrice(lineTotal),
    };
  });

  const subtotal = roundCents(cart.getSubtotal());
  const discountAmount = roundCents(subtotal * discountRate);
  const discountedSubtotal = roundCents(subtotal - discountAmount);
  const total = applyTax(discountedSubtotal, taxRate);
  const taxAmount = roundCents(total - discountedSubtotal);

  return {
    orderId: `ORD-${Date.now().toString(36).toUpperCase()}`,
    customerEmail: cart.customerEmail,
    lineItems,
    subtotal,
    discountRate,
    discountAmount,
    taxRate,
    taxAmount,
    total,
    formatted: {
      subtotal: formatPrice(subtotal),
      discount: formatPrice(discountAmount),
      tax: formatPrice(taxAmount),
      total: formatPrice(total),
    },
  };
}

function formatReceipt(receipt) {
  const lines = [
    `=== Legacy Shop Receipt (${receipt.orderId}) ===`,
    `Customer: ${receipt.customerEmail}`,
    '--- Items ---',
  ];

  for (const item of receipt.lineItems) {
    lines.push(`- ${item.name} x${item.quantity} @ ${item.unitPrice} = ${item.lineTotal}`);
  }

  lines.push('--- Summary ---');
  lines.push(`Subtotal: ${receipt.formatted.subtotal}`);
  if (receipt.discountAmount > 0) {
    lines.push(`Discount (${Math.round(receipt.discountRate * 100)}%): -${receipt.formatted.discount}`);
  }
  lines.push(`Tax (${Math.round(receipt.taxRate * 100)}%): ${receipt.formatted.tax}`);
  lines.push(`Total: ${receipt.formatted.total}`);

  return lines.join('\n');
}

module.exports = {
  processOrder,
  formatReceipt,
};
