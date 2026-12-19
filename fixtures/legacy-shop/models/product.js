const { formatPrice, applyTax } = require('../utils/currency');

function createProduct({ id, name, price, category }) {
  if (!id || !name) {
    throw new Error('Product id and name are required');
  }
  if (typeof price !== 'number' || Number.isNaN(price) || price < 0) {
    throw new Error('Product price must be a non-negative number');
  }

  return {
    id,
    name,
    price,
    category: category || 'general',
    getFormattedPrice() {
      return formatPrice(this.price);
    },
    getPriceWithTax(taxRate = 0.08) {
      return applyTax(this.price, taxRate);
    },
  };
}

module.exports = {
  createProduct,
};
