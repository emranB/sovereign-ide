import assert from "node:assert/strict"
import { test } from "node:test"
import { quoteOrder } from "../dist/pricing.js"

test("adds shipping below $50 for non-members", () => {
  assert.deepEqual(quoteOrder([1999, 1000]), {
    subtotalCents: 2999,
    discountCents: 0,
    shippingCents: 499,
    totalCents: 3498,
  })
})

test("waives shipping at $50 for non-members", () => {
  assert.equal(quoteOrder([2500, 2500]).shippingCents, 0)
})

test("applies the member discount and reports the original subtotal", () => {
  assert.deepEqual(quoteOrder([1999, 1000], true), {
    subtotalCents: 2999,
    discountCents: 300,
    shippingCents: 499,
    totalCents: 3198,
  })
})

test("rounds a half-cent member discount up to the next cent", () => {
  assert.equal(quoteOrder([1005], true).discountCents, 101)
})

test("uses the original subtotal for the member shipping threshold", () => {
  assert.deepEqual(quoteOrder([5000], true), {
    subtotalCents: 5000,
    discountCents: 500,
    shippingCents: 0,
    totalCents: 4500,
  })
})
