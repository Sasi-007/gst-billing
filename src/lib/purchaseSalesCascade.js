import { supabase } from '@/lib/supabase'
import { fmt, round2 } from '@/lib/gst'
import { fetchAllRows, fetchAllRowsByIds } from '@/lib/supabaseBatch'

// Sales carry no link to the purchase that supplied the stock, so the link is
// inferred first-in-first-out: the oldest purchased stock (after any opening
// stock) is assumed to be sold first. When purchases are deleted, the sold
// units that belong to them are removed from the invoices they were billed on.

const AUTO_INVOICE_TAG_PREFIX = '[AUTO-INVOICE:'
const EPS = 0.0005

const num = (v) => Number(v) || 0
const round3 = (n) => Math.round((n + Number.EPSILON) * 1000) / 1000
const compareBy = (...keys) => (a, b) => {
  for (const key of keys) {
    const av = typeof key === 'function' ? key(a) : a[key]
    const bv = typeof key === 'function' ? key(b) : b[key]
    if (av < bv) return -1
    if (av > bv) return 1
  }
  return 0
}

/**
 * Works out which sales rows (and how much of each) were supplied by the
 * given purchases. Returns { rows, bills } — empty arrays when nothing sold.
 */
export async function planSalesRemovalForPurchases(shopId, purchaseBillIds, reductions = []) {
  const deletedIds = new Set((purchaseBillIds || []).filter(Boolean))
  const empty = { rows: [], bills: [] }
  const cutPools = new Map()
  for (const r of reductions || []) {
    if (!r?.purchaseBillId || !r?.productId || !(num(r.qty) > EPS)) continue
    const key = `${r.purchaseBillId}:${r.productId}`
    cutPools.set(key, (cutPools.get(key) || 0) + num(r.qty))
  }
  if (!shopId || (!deletedIds.size && !cutPools.size)) return empty

  const targetItems = deletedIds.size
    ? await fetchAllRowsByIds(
      () => supabase.from('purchase_bill_items').select('product_id,quantity').eq('shop_id', shopId).order('id'),
      'purchase_bill_id',
      [...deletedIds],
    )
    : []
  const productIds = [...new Set([
    ...targetItems.map((r) => r.product_id),
    ...(reductions || []).map((r) => r.productId),
  ].filter(Boolean))]
  if (!productIds.length) return empty

  const [products, purchaseRows, saleRows] = await Promise.all([
    fetchAllRowsByIds(
      () => supabase.from('products').select('id,stock_qty').eq('shop_id', shopId).order('id'),
      'id',
      productIds,
    ),
    fetchAllRowsByIds(
      () => supabase.from('purchase_bill_items')
        .select('id,product_id,purchase_bill_id,quantity,sl_no,purchase_bills(date,created_at)')
        .eq('shop_id', shopId)
        .order('id'),
      'product_id',
      productIds,
    ),
    fetchAllRowsByIds(
      () => supabase.from('bill_items')
        .select('*,bills(date,created_at,bill_type,bill_no)')
        .eq('shop_id', shopId)
        .order('id'),
      'product_id',
      productIds,
    ),
  ])

  const stockByProduct = new Map(products.map((p) => [p.id, num(p.stock_qty)]))
  const removalByRowId = new Map()

  for (const productId of productIds) {
    const purchases = purchaseRows
      .filter((r) => r.product_id === productId)
      .sort(compareBy(
        (r) => r.purchase_bills?.date || '',
        (r) => r.purchase_bills?.created_at || '',
        (r) => num(r.sl_no),
        'id',
      ))
    const allSales = saleRows.filter((r) => r.product_id === productId)
    const invoiceSales = allSales
      .filter((r) => (r.bills?.bill_type || 'invoice') === 'invoice')
      .sort(compareBy(
        (r) => r.bills?.date || '',
        (r) => r.bills?.created_at || '',
        (r) => num(r.sl_no),
        'id',
      ))

    const purchasedTotal = purchases.reduce((s, r) => s + num(r.quantity), 0)
    const soldAll = allSales.reduce((s, r) => s + num(r.quantity), 0)
    const soldInvoices = invoiceSales.reduce((s, r) => s + num(r.quantity), 0)
    const opening = Math.max(0, (stockByProduct.get(productId) || 0) - purchasedTotal + soldAll)

    // Unit ranges [from, to) on the invoice-sales timeline that came from deleted purchases.
    const ranges = []
    const pools = new Map(cutPools)
    const cutByRow = new Map()
    for (let i = purchases.length - 1; i >= 0; i--) {
      const batch = purchases[i]
      const key = `${batch.purchase_bill_id}:${productId}`
      const pool = pools.get(key) || 0
      if (deletedIds.has(batch.purchase_bill_id) || pool <= EPS) continue
      const cut = Math.min(pool, num(batch.quantity))
      pools.set(key, pool - cut)
      cutByRow.set(batch.id, cut)
    }
    let cursor = opening
    for (const batch of purchases) {
      const start = cursor
      const end = cursor + num(batch.quantity)
      cursor = end
      let from = start
      if (!deletedIds.has(batch.purchase_bill_id)) {
        if (!cutByRow.has(batch.id)) continue
        from = Math.max(start, end - cutByRow.get(batch.id))
      }
      const to = Math.min(soldInvoices, end)
      if (to - from > EPS) ranges.push([from, to])
    }
    if (!ranges.length) continue

    let position = 0
    for (const sale of invoiceSales) {
      const qty = num(sale.quantity)
      const saleFrom = position
      const saleTo = position + qty
      position = saleTo
      let remove = 0
      for (const [from, to] of ranges) {
        const overlap = Math.min(saleTo, to) - Math.max(saleFrom, from)
        if (overlap > EPS) remove += overlap
      }
      remove = round3(Math.min(remove, qty))
      if (remove > EPS) removalByRowId.set(sale.id, { row: sale, removeQty: remove })
    }
  }

  if (!removalByRowId.size) return empty

  const affectedBillIds = [...new Set([...removalByRowId.values()].map((x) => x.row.bill_id))]
  const bills = await fetchAllRowsByIds(
    () => supabase.from('bills').select('*').eq('shop_id', shopId).order('id'),
    'id',
    affectedBillIds,
  )
  const allItems = await fetchAllRowsByIds(
    () => supabase.from('bill_items').select('*').eq('shop_id', shopId).order('id'),
    'bill_id',
    affectedBillIds,
  )

  const planBills = bills.map((bill) => {
    const items = allItems.filter((it) => it.bill_id === bill.id)
    const removals = items
      .filter((it) => removalByRowId.has(it.id))
      .map((it) => {
        const { removeQty } = removalByRowId.get(it.id)
        const qty = num(it.quantity)
        const remaining = round3(qty - removeQty)
        const factor = qty > 0 ? remaining / qty : 0
        return { item: it, removeQty, remaining, factor, deleteRow: remaining <= EPS }
      })
    const removedValue = removals.reduce(
      (s, r) => s + (r.deleteRow ? num(r.item.total) : num(r.item.total) - round2(num(r.item.total) * r.factor)),
      0,
    )
    const keptCount = items.length - removals.filter((r) => r.deleteRow).length
    return { bill, items, removals, removedValue: round2(removedValue), deleteBill: keptCount === 0 }
  }).sort(compareBy((p) => p.bill.date || '', (p) => p.bill.bill_no || ''))

  return { rows: [...removalByRowId.values()], bills: planBills }
}

/** Human-readable preview used in the delete confirmation dialogs. */
export function describeSalesRemovalPlan(plan, limit = 8) {
  if (!plan?.bills?.length) return ''
  const lines = plan.bills.slice(0, limit).map((p) => {
    const what = p.removals
      .map((r) => `${r.item.product_name} × ${r.removeQty}`)
      .join(', ')
    const tail = p.deleteBill ? ' (whole invoice removed)' : ''
    return `• ${p.bill.bill_no} (${p.bill.date}): ${what}${tail}`
  })
  if (plan.bills.length > limit) lines.push(`• …and ${plan.bills.length - limit} more invoice(s)`)
  const total = plan.bills.reduce((s, p) => s + p.removedValue, 0)
  return `Sold items from this stock will also be removed (oldest stock sold first), worth ${fmt(total)}:\n${lines.join('\n')}`
}

async function syncBillCreditAfterChange(shopId, bill, due) {
  const tag = `${AUTO_INVOICE_TAG_PREFIX}${bill.id}]`
  const { data: entries, error } = await supabase
    .from('credit_entries')
    .select('id')
    .eq('shop_id', shopId)
    .ilike('reference_note', `%${tag}%`)
  if (error) throw error
  const ids = (entries || []).map((e) => e.id)
  if (!ids.length) return

  if (due <= 0) {
    const { error: delErr } = await supabase.from('credit_entries').delete().eq('shop_id', shopId).in('id', ids)
    if (delErr) throw delErr
    return
  }
  const { error: updErr } = await supabase
    .from('credit_entries')
    .update({ amount: due, reference_note: `Invoice ${bill.bill_no || ''} due ${fmt(due)} ${tag}`.trim() })
    .eq('shop_id', shopId)
    .eq('id', ids[0])
  if (updErr) throw updErr
  if (ids.length > 1) {
    const { error: extraErr } = await supabase.from('credit_entries').delete().eq('shop_id', shopId).in('id', ids.slice(1))
    if (extraErr) throw extraErr
  }
}

/**
 * Applies a plan from planSalesRemovalForPurchases. Stock is restored by the
 * existing bill_items delete trigger; partial reductions insert the reduced
 * row before deleting the old one so stock stays correct throughout.
 */
export async function applySalesRemovalPlan(shopId, plan) {
  for (const entry of plan?.bills || []) {
    const { bill, items, removals, deleteBill } = entry

    if (deleteBill) {
      const tag = `${AUTO_INVOICE_TAG_PREFIX}${bill.id}]`
      const { error: creditErr } = await supabase
        .from('credit_entries').delete().eq('shop_id', shopId).ilike('reference_note', `%${tag}%`)
      if (creditErr) throw creditErr
      const { error: billErr } = await supabase.from('bills').delete().eq('shop_id', shopId).eq('id', bill.id)
      if (billErr) throw billErr
      continue
    }

    const removalById = new Map(removals.map((r) => [r.item.id, r]))
    const keptItems = []
    for (const item of items) {
      const removal = removalById.get(item.id)
      if (!removal) { keptItems.push(item); continue }
      if (removal.deleteRow) {
        const { error } = await supabase.from('bill_items').delete().eq('shop_id', shopId).eq('id', item.id)
        if (error) throw error
        continue
      }
      const { id, ...rest } = item
      const scaled = { ...rest, quantity: removal.remaining }
      for (const field of ['gst_amount', 'discount_amount', 'total', 'cgst_amount', 'sgst_amount', 'igst_amount']) {
        if (field in rest && rest[field] != null) scaled[field] = round2(num(rest[field]) * removal.factor)
      }
      const { data: inserted, error: insErr } = await supabase.from('bill_items').insert(scaled).select().single()
      if (insErr) throw insErr
      const { error: delErr } = await supabase.from('bill_items').delete().eq('shop_id', shopId).eq('id', id)
      if (delErr) throw delErr
      keptItems.push(inserted || { ...scaled, id })
    }

    const oldItemsTotal = items.reduce((s, it) => s + num(it.total), 0)
    let subtotal = 0
    let gst = 0
    let discount = 0
    let raw = 0
    for (const it of keptItems) {
      subtotal += num(it.total) - num(it.gst_amount)
      gst += num(it.gst_amount)
      discount += num(it.discount_amount)
      raw += num(it.total)
    }
    raw = round2(raw)
    // The old total being a whole rupee while its items are not means round-off was on.
    const wasRounded = Number.isInteger(round2(num(bill.total)))
      && Math.abs(round2(oldItemsTotal) - round2(num(bill.total))) > 0.001
    const newTotal = wasRounded ? Math.round(raw) : raw

    const oldTotal = num(bill.total)
    const oldPaid = num(bill.paid_amount)
    const newPaid = oldPaid >= oldTotal - 0.005 ? newTotal : Math.min(oldPaid, newTotal)
    const newStatus = newPaid >= newTotal - 0.005 ? 'paid' : newPaid > 0 ? 'partial' : 'unpaid'

    const { error: updErr } = await supabase
      .from('bills')
      .update({
        subtotal: round2(subtotal),
        gst_amount: round2(gst),
        cgst_amount: round2(gst / 2),
        sgst_amount: round2(gst) - round2(gst / 2),
        discount_amount: round2(discount),
        total: newTotal,
        paid_amount: newPaid,
        payment_status: newStatus,
      })
      .eq('shop_id', shopId)
      .eq('id', bill.id)
    if (updErr) throw updErr

    await syncBillCreditAfterChange(shopId, bill, round2(Math.max(0, newTotal - newPaid)))
  }
}
