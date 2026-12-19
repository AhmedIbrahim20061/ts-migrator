const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { roundCents, applyTax, formatPrice } = require('./utils/currency');
const { isValidEmail, isValidQuantity } = require('./utils/validator');
const { createProduct } = require('./models/product');
const { createCart } = require('./services/cart');
const { processOrder, formatReceipt } = require('./services/checkout');

describe('utils/currency', () => {
  it('roundCents rounds amounts to two decimal places', () => {
    assert.equal(roundCents(1.005), 1.01);
    assert.equal(roundCents(129.994), 129.99);
    assert.equal(roundCents(59.5), 59.5);
  });

  it('applyTax applies default and custom tax rates', () => {
    assert.equal(applyTax(100), 108);
    assert.equal(applyTax(259.19, 0.08), 279.93);
    assert.equal(applyTax(50, 0.1), 55);
  });

  it('applyTax rejects negative amounts and tax rates', () => {
    assert.throws(() => applyTax(-1), /non-negative number/i);
    assert.throws(() => applyTax(10, -0.05), /non-negative number/i);
  });

  it('formatPrice formats USD prices correctly', () => {
    assert.equal(formatPrice(129.99), '$129.99');
    assert.equal(formatPrice(59.5), '$59.50');
    assert.equal(formatPrice(0), '$0.00');
  });
});

describe('utils/validator', () => {
  it('isValidEmail accepts valid and trimmed emails', () => {
    assert.equal(isValidEmail('alice@example.com'), true);
    assert.equal(isValidEmail('  bob.smith@sub.domain.org  '), true);
  });

  it('isValidEmail rejects empty, malformed, and non-string values', () => {
    assert.equal(isValidEmail(''), false);
    assert.equal(isValidEmail('   '), false);
    assert.equal(isValidEmail('not-an-email'), false);
    assert.equal(isValidEmail('alice@'), false);
    assert.equal(isValidEmail(123), false);
    assert.equal(isValidEmail(null), false);
  });

  it('isValidQuantity accepts positive integers only', () => {
    assert.equal(isValidQuantity(1), true);
    assert.equal(isValidQuantity(10), true);
    assert.equal(isValidQuantity(0), false);
    assert.equal(isValidQuantity(-2), false);
    assert.equal(isValidQuantity(1.5), false);
    assert.equal(isValidQuantity('2'), false);
  });
});

describe('models/product', () => {
  it('createProduct sets defaults and formats price and tax', () => {
    const product = createProduct({
      id: 'prod-1',
      name: 'Notebook',
      price: 12.5,
    });

    assert.equal(product.category, 'general');
    assert.equal(product.getFormattedPrice(), '$12.50');
    assert.equal(product.getPriceWithTax(0.08), 13.5);
  });

  it('createProduct validates required fields and non-negative price', () => {
    assert.throws(() => createProduct({ name: 'No ID', price: 5 }), /required/i);
    assert.throws(() => createProduct({ id: 'p-1', price: 5 }), /required/i);
    assert.throws(() => createProduct({ id: 'p-1', name: 'Bad', price: -5 }), /non-negative/i);
  });
});

describe('services/cart', () => {
  it('createCart trims email and rejects invalid email', () => {
    const cart = createCart('  alice@example.com  ');
    assert.equal(cart.customerEmail, 'alice@example.com');
    assert.throws(() => createCart('bad-email'), /invalid customer email/i);
  });

  it('addItem adds products, merges duplicate IDs, normalizes plain inputs, and computes subtotal', () => {
    const cart = createCart('alice@example.com');
    const keyboard = createProduct({
      id: 'prod-001',
      name: 'Mechanical Keyboard',
      price: 129.99,
      category: 'peripherals',
    });

    cart.addItem(keyboard, 1);
    cart.addItem(keyboard, 2);
    cart.addItem({ id: 'prod-002', name: 'Mouse Pad', price: 15.0 }, 1);

    const items = cart.getItems();
    assert.equal(items.length, 2);
    assert.equal(items[0].quantity, 3);
    assert.equal(items[1].product.getFormattedPrice(), '$15.00');
    assert.equal(roundCents(cart.getSubtotal()), 404.97);
  });

  it('addItem rejects invalid quantities', () => {
    const cart = createCart('alice@example.com');
    assert.throws(
      () => cart.addItem({ id: 'p-1', name: 'Item', price: 10 }, 0),
      /invalid quantity/i,
    );
  });
});

describe('services/checkout', () => {
  it('processOrder calculates subtotal, discount, tax, and total accurately', () => {
    const receipt = processOrder({
      customerEmail: 'alice@example.com',
      items: [
        {
          product: createProduct({
            id: 'prod-001',
            name: 'Mechanical Keyboard',
            price: 129.99,
            category: 'peripherals',
          }),
          quantity: 1,
        },
        {
          product: createProduct({
            id: 'prod-002',
            name: 'Ergonomic Mouse',
            price: 59.5,
            category: 'peripherals',
          }),
          quantity: 2,
        },
        {
          product: createProduct({
            id: 'prod-003',
            name: 'USB-C Hub',
            price: 39.0,
            category: 'accessories',
          }),
          quantity: 1,
        },
      ],
      taxRate: 0.08,
      discountRate: 0.1,
    });

    assert.equal(receipt.subtotal, 287.99);
    assert.equal(receipt.discountAmount, 28.8);
    assert.equal(receipt.taxAmount, 20.74);
    assert.equal(receipt.total, 279.93);
    assert.equal(receipt.formatted.subtotal, '$287.99');
    assert.equal(receipt.formatted.discount, '$28.80');
    assert.equal(receipt.formatted.tax, '$20.74');
    assert.equal(receipt.formatted.total, '$279.93');

    const text = formatReceipt(receipt);
    assert.match(text, /alice@example\.com/);
    assert.match(text, /Mechanical Keyboard x1 @ \$129\.99 = \$129\.99/);
    assert.match(text, /Discount \(10%\): -\$28\.80/);
    assert.match(text, /Tax \(8%\): \$20\.74/);
    assert.match(text, /Total: \$279\.93/);
  });

  it('formatReceipt omits discount line when discountRate is 0', () => {
    const receipt = processOrder({
      customerEmail: 'bob@example.com',
      items: [
        {
          product: { id: 'p-1', name: 'Cable', price: 20.0 },
          quantity: 2,
        },
      ],
      taxRate: 0.08,
      discountRate: 0,
    });

    assert.equal(receipt.subtotal, 40);
    assert.equal(receipt.discountAmount, 0);
    assert.equal(receipt.taxAmount, 3.2);
    assert.equal(receipt.total, 43.2);

    const text = formatReceipt(receipt);
    assert.doesNotMatch(text, /Discount/);
    assert.match(text, /Total: \$43\.20/);
  });
});
