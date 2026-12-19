function roundCents(amount) {
  return Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
}

function applyTax(amount, taxRate = 0.08) {
  if (typeof amount !== 'number' || Number.isNaN(amount) || amount < 0) {
    throw new Error('Amount must be a non-negative number');
  }
  if (typeof taxRate !== 'number' || Number.isNaN(taxRate) || taxRate < 0) {
    throw new Error('Tax rate must be a non-negative number');
  }
  return roundCents(amount * (1 + taxRate));
}

function formatPrice(amount, currency = 'USD') {
  const rounded = roundCents(amount);
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
  }).format(rounded);
}

module.exports = {
  roundCents,
  applyTax,
  formatPrice,
};
