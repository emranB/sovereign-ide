const FREE_SHIPPING_AT_CENTS = 5000
const STANDARD_SHIPPING_CENTS = 499

export function quoteOrder(itemPricesCents: readonly number[], member = false) {
  const subtotalCents = itemPricesCents.reduce((total, price) => total + price, 0)
  const discountCents = member ? Math.round(subtotalCents / 10) : 0
  const shippingCents = subtotalCents >= FREE_SHIPPING_AT_CENTS ? 0 : STANDARD_SHIPPING_CENTS

  return {
    subtotalCents,
    discountCents,
    shippingCents,
    totalCents: subtotalCents - discountCents + shippingCents,
  }
}
