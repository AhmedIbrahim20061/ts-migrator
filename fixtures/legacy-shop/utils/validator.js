const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email) {
  if (typeof email !== 'string') {
    return false;
  }
  const trimmed = email.trim();
  return trimmed.length > 0 && EMAIL_PATTERN.test(trimmed);
}

function isValidQuantity(quantity) {
  return Number.isInteger(quantity) && quantity > 0;
}

module.exports = {
  isValidEmail,
  isValidQuantity,
};
