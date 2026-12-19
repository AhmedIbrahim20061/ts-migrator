const { createProduct } = require('./models/product');
const { processOrder, formatReceipt } = require('./services/checkout');

const keyboard = createProduct({
  id: 'prod-001',
  name: 'Mechanical Keyboard',
  price: 129.99,
  category: 'peripherals',
});

const mouse = createProduct({
  id: 'prod-002',
  name: 'Ergonomic Mouse',
  price: 59.5,
  category: 'peripherals',
});

const usbHub = createProduct({
  id: 'prod-003',
  name: 'USB-C Hub',
  price: 39.0,
  category: 'accessories',
});

const receipt = processOrder({
  customerEmail: 'alice@example.com',
  items: [
    { product: keyboard, quantity: 1 },
    { product: mouse, quantity: 2 },
    { product: usbHub, quantity: 1 },
  ],
  taxRate: 0.08,
  discountRate: 0.1,
});

console.log(formatReceipt(receipt));
