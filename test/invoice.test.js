var assert = require('node:assert/strict');
var test = require('node:test');
var coupons = require('../lib/coupons');
var invoice = require('../lib/invoice');
var ledger = require('../lib/ledger');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function placeOrder(items, coupon, db) {
  var subtotal = pricing.subtotal(items);
  var validation = coupons.validate(coupon, subtotal);
  assert.equal(validation.valid, true);
  var totals = pricing.computeTotals(items, validation.code);

  if (db.customers) {
    assert.equal(ledger.chargeOrderToKhata(db, 1, totals.total).ok, true);
  }

  var order = orders.add(db, {
    date: '2026-01-15',
    customerId: db.customers ? 1 : null,
    paymentMode: db.customers ? 'khata' : 'cash',
    items: items,
    coupon: validation.code,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  });

  return { order: order, totals: totals };
}

test('an undiscounted 18% order agrees with its invoice', function () {
  var db = { nextOrderId: 1, orders: [] };
  var result = placeOrder([{ name: 'Tea', hsn: '0902', price: 125, qty: 2 }], '', db);
  var figures = invoice.computeInvoiceFigures(result.order);

  assert.equal(result.order.total, 295);
  assert.equal(figures.subtotal, 250);
  assert.equal(figures.discount, 0);
  assert.equal(figures.tax, 45);
  assert.equal(figures.cgst, 22.5);
  assert.equal(figures.sgst, 22.5);
  assert.equal(figures.total, 295);
  assert.doesNotMatch(invoice.render(result.order), /Accountant Reconciliation Notice/);
  assert.equal(reports.getGstReconciliation(db).mismatchCount, 0);
});

test('a mixed-slab SAVE10 invoice shows the billed total and line GST', function () {
  var db = { nextOrderId: 1001, orders: [] };
  var result = placeOrder([
    { id: 1, sku: 'TEST-RICE', name: 'Test Rice', hsn: '1006', price: 100, qty: 2 },
    { id: 2, sku: 'TEST-GHEE', name: 'Test Ghee', hsn: '0405', price: 300, qty: 1 }
  ], 'SAVE10', db);
  var figures = invoice.computeInvoiceFigures(result.order);

  assert.deepEqual(figures, {
    subtotal: 500, discount: 50, tax: 41.4, cgst: 20.7, sgst: 20.7, total: 491.4,
    rows: [
      { name: 'Test Rice', sku: 'TEST-RICE', hsn: '1006', qty: 2, price: 100, gstPercent: 5, line: 200, lineTax: 9 },
      { name: 'Test Ghee', sku: 'TEST-GHEE', hsn: '0405', qty: 1, price: 300, gstPercent: 12, line: 300, lineTax: 32.4 }
    ]
  });

  var html = invoice.render(result.order);
  assert.ok(html.includes('CGST + SGST (Total GST)</td><td class="r">₹41.40'));
  assert.ok(html.includes('Invoice Total</td><td class="r">₹491.40'));
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('mixed-slab coupon invoices reconcile with the amount charged to Khata', function () {
  var db = { nextOrderId: 1, orders: [], customers: [{ id: 1 }] };
  var result = placeOrder([
    { id: 1, name: 'Rice', hsn: '1006', price: 100, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 300, qty: 1 }
  ], ' save10 ', db);
  var order = result.order;

  assert.equal(order.coupon, 'SAVE10');
  assert.equal(order.subtotal, 500);
  assert.equal(order.discount, 50);
  assert.equal(order.tax, 41.4);
  assert.equal(order.total, 491.4);
  assert.equal(db.customers[0].totalBilled, 491.4);
  assert.equal(result.totals.cgst, 20.7);
  assert.equal(result.totals.sgst, 20.7);
  assert.deepEqual(result.totals.lines, [
    { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 200, discount: 20, taxable: 180, tax: 9, net: 189 },
    { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 300, discount: 30, taxable: 270, tax: 32.4, net: 302.4 }
  ]);

  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1,
    mismatchCount: 0,
    totalDelta: 0,
    rows: [{
      orderId: 1, date: '2026-01-15', customer: 'Walk-in', coupon: 'SAVE10',
      ledgerSubtotal: 500, ledgerDiscount: 50, ledgerTax: 41.4, ledgerTotal: 491.4,
      invoiceDiscount: 50, invoiceTax: 41.4, invoiceTotal: 491.4, delta: 0, matched: true
    }]
  });
});

test('invoice applies the same percentage coupon cap as checkout', function () {
  var db = { nextOrderId: 1, orders: [] };
  var result = placeOrder([{ name: 'Tea', hsn: '0902', price: 2000, qty: 1 }], 'SAVE10', db);
  var figures = invoice.computeInvoiceFigures(result.order);

  assert.equal(result.order.discount, 150);
  assert.equal(result.order.tax, 333);
  assert.equal(result.order.total, 2183);
  assert.equal(figures.discount, 150);
  assert.equal(figures.tax, 333);
  assert.equal(figures.total, 2183);
  assert.doesNotMatch(invoice.render(result.order), /Accountant Reconciliation Notice/);
});

test('invoice pricing honors coupon minimums and expiry', function () {
  var items = [{ name: 'Tea', hsn: '0902', price: 100, qty: 1 }];

  assert.equal(coupons.validate('FLAT50', 100).valid, false);
  assert.equal(invoice.computeInvoiceFigures({ items: items, coupon: 'FLAT50' }).total, 118);
  assert.equal(coupons.validate('DIWALI20', 1200).valid, false);
  assert.equal(invoice.computeInvoiceFigures({
    items: [{ name: 'Tea', hsn: '0902', price: 1200, qty: 1 }],
    coupon: 'DIWALI20'
  }).total, 1416);
});

test('reprinted invoice uses the billed discount after the coupon is deactivated', function (t) {
  var db = { nextOrderId: 1, orders: [] };
  var items = [{ name: 'Tea', hsn: '0902', price: 300, qty: 1 }];
  var result = placeOrder(items, 'FLAT50', db);
  t.mock.method(coupons, 'getCoupon', function () { return null; });

  assert.equal(pricing.computeTotals(items, 'FLAT50').discount, 0);
  var figures = invoice.computeInvoiceFigures(result.order);
  assert.equal(figures.discount, 50);
  assert.equal(figures.rows[0].lineTax, 45);
  assert.equal(figures.tax, 45);
  assert.equal(figures.total, 295);
  assert.equal(reports.getGstReconciliation(db).mismatchCount, 0);
});

test('invoice interprets explicit zero, decimal, and whole-percent GST rates like checkout', function () {
  var items = [
    { name: 'Zero-rated item', price: 100, qty: 1, gstRate: 0 },
    { name: 'Decimal-rate item', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Whole-percent item', price: 100, qty: 1, gstRate: 12 }
  ];
  var billed = pricing.computeTotals(items);
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billed.lines.map(function (line) { return line.tax; }), [0, 5, 12]);
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0, 5, 12]);
  assert.equal(billed.total, 317);
  assert.equal(figures.total, 317);
});

test('invoice sums the same rounded line GST amounts as checkout', function () {
  var db = { nextOrderId: 1, orders: [] };
  var result = placeOrder([
    { name: 'Tea sachet', hsn: '0902', price: 0.03, qty: 1 },
    { name: 'Coffee sachet', hsn: '0901', price: 0.03, qty: 1 }
  ], '', db);
  var figures = invoice.computeInvoiceFigures(result.order);

  assert.equal(result.order.tax, 0.02);
  assert.equal(result.order.total, 0.08);
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.equal(figures.tax, 0.02);
  assert.equal(figures.cgst, 0.01);
  assert.equal(figures.sgst, 0.01);
  assert.equal(figures.total, 0.08);
});
