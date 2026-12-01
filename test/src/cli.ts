import { quoteOrder } from "./pricing.js"

const order = quoteOrder([1999, 1000], true)
console.log(JSON.stringify(order))
