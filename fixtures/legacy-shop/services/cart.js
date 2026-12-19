const { createProduct } = require('../models/product');
const { isValidEmail, isValidQuantity } = require('../utils/validator.js');

function createCart(customerEmail) {
  if (!isValidEmail(customerEmail)) {
    throw new Error(`Invalid customer email: ${customerEmail}`);
  }

  const items = [];

  return {
    customerEmail: customerEmail.trim(),
    addItem(productOrInput, quantity) {
      if (!isValidQuantity(quantity)) {
        throw new Error(`Invalid quantity: ${quantity}. Must be a positive integer.`);
      }

      const product =
        productOrInput && typeof productOrInput.getFormattedPrice === 'function'
          ? productOrInput
          : createProduct(productOrInput);

      const existing = items.find((entry) => entry.product.id === product.id);
      if (existing) {
        existing.quantity += quantity;
      } else {
        items.push({ product, quantity });
      }
    },
    getItems() {
      return items.map((entry) => ({
        product: entry.product,
        quantity: entry.quantity,
      }));
    },
    getSubtotal() {
      return items.reduce((sum, entry) => sum + entry.product.price * entry.quantity, 0);
    },
  };
}

module.exports = {
  createCart,
};
