'use client'

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import { calcPurchaseItem, calcBillTotals, fmt, basePrice, round2, GST_RATES } from '@/lib/gst'
import { todayStr } from '@/lib/finance'
import ProductSearch from '@/components/ProductSearch'
import BillScanner from '@/components/BillScanner'
import { useShop } from '@/context/ShopContext'
import {
  applyLocalProductStockDeltaMap,
  buildQuantityMap,
  invalidatePurchaseImpactCache,
  syncProductPricingFromLatestPurchases,
} from '@/lib/productStock'
import {
  enqueuePendingAction,
  listPendingActions,
  makeTempBillNo,
  removePendingAction,
  updatePendingAction,
} from '@/lib/offlineBilling'
import { syncPurchaseCreditEntry } from '@/lib/purchaseCredit'
import { planSalesRemovalForPurchases, describeSalesRemovalPlan, applySalesRemovalPlan } from '@/lib/purchaseSalesCascade'
import { isItcBlocked, stripItcTag, withItcTag } from '@/lib/itcStatus'
import { useConfirm } from '@/context/ConfirmDialogContext'

function isOnline() {
  return typeof navigator !== 'undefined' ? navigator.onLine : true
}

let _uid = 0
function uid() { return ++_uid }

function emptyItem() {
  return {
    _id: uid(), product_id: null, product_name: '', hsn_code: '',
    unit: 'pcs', quantity: '', rate: '', mrp: '', gst_rate: 0,
    sch_disc_pct: '', sch_disc_amount: 0, cash_disc_pct: '', cash_disc_amount: 0,
    taxable_override: '',
    base_amount: 0, taxable_amount: 0, gst_amount: 0,
    cgst_amount: 0, sgst_amount: 0, igst_amount: 0, total: 0,
  }
}

// When the supplier's printed Taxable Amt is entered, it — not the typed rate —
// is the authoritative figure for the line. Derive the GST-exclusive base rate
// back from it so the Base Rate column, the saved purchase line and the
// inventory cost all agree instead of keeping a stale typed rate.
function withRateFromTaxable(item) {
  const override = String(item.taxable_override ?? '').trim()
  if (!override) return item

  const taxable = parseFloat(override)
  const qty = parseFloat(item.quantity) || 0
  if (!Number.isFinite(taxable) || qty <= 0) return item

  const schDisc = parseFloat(item.sch_disc_amount) || 0
  const cashDisc = parseFloat(item.cash_disc_amount) || 0
  return { ...item, rate: round2((taxable + schDisc + cashDisc) / qty) }
}

function focusId(id) {
  setTimeout(() => { const el = document.getElementById(id); if (el) { el.focus(); el.select?.() } }, 30)
}

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    const next = text[i + 1]

    if (quoted) {
      if (char === '"' && next === '"') {
        field += '"'
        i += 1
      } else if (char === '"') {
        quoted = false
      } else {
        field += char
      }
      continue
    }

    if (char === '"') {
      quoted = true
    } else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (char !== '\r') {
      field += char
    }
  }

  row.push(field)
  if (row.some((value) => String(value || '').trim())) rows.push(row)
  return rows
}

function csvRowsToObjects(text) {
  const rows = parseCsv(text)
  const headers = (rows[0] || []).map((header) => String(header || '').trim().toLowerCase())
  return rows.slice(1).map((row) => Object.fromEntries(
    headers.map((header, index) => [header, String(row[index] || '').trim()])
  ))
}

function downloadCsv(filename, headers, rows) {
  const lines = [
    headers.map(csvEscape).join(','),
    ...rows.map((row) => headers.map((header) => csvEscape(row[header])).join(',')),
  ]
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

export default function NewPurchasePage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const importMode = searchParams.get('import') === '1'

  const [items,      setItems]     = useState([emptyItem()])
  const [suppId,     setSuppId]    = useState('')
  const [supplierAutoFilled, setSupplierAutoFilled] = useState(false)
  const [suppInv,    setSuppInv]   = useState('')
  const [date,       setDate]      = useState(todayStr())
  const [payMode,    setPayMode]   = useState('Cash')
  const [paidAmt,    setPaidAmt]   = useState('')
  const [paidAmtTouched, setPaidAmtTouched] = useState(false)
  const [notes,      setNotes]     = useState('')
  const [itcBlocked, setItcBlocked] = useState(false)
  const { confirm } = useConfirm()
  const [isInterstate, setIsInterstate] = useState(false)
  const [roundOff,   setRoundOff]  = useState('')
  const [suppliers,  setSuppliers] = useState([])
  const [settings,   setSettings]  = useState(null)

  const { shop } = useShop()

  const [searchOpen, setSearchOpen] = useState(false)
  const [activeRow,  setActiveRow]  = useState(0)
  const [saving,     setSaving]     = useState(false)
  const [toast,      setToast]      = useState(null)
  const [editPurchaseId, setEditPurchaseId] = useState(null)
  const [billNo, setBillNo] = useState('')
  const [offlineNotice, setOfflineNotice] = useState('')
  const [unmatchedCsvItems, setUnmatchedCsvItems] = useState([])
  const supplierIds = useMemo(() => new Set(suppliers.map((s) => s.id)), [suppliers])
  const syncInProgressRef = useRef(false)
  const importInputRef = useRef(null)

  useEffect(() => {
    if (!shop?.id) return
    if (!isOnline()) {
      setSuppliers([])
      setSettings(null)
      return
    }

    supabase.from('suppliers').select('id,name,phone').eq('shop_id', shop.id).eq('is_active', true).order('name')
      .then(({ data }) => setSuppliers(data || []))
      .catch(() => setSuppliers([]))
    supabase.from('shops').select('*').eq('id', shop?.id || '').single()
      .then(({ data }) => setSettings(data))
      .catch(() => setSettings(null))
  }, [shop?.id])

  useEffect(() => {
    const editId = searchParams.get('editId')
    if (!editId || !shop?.id) return

    let cancelled = false
    async function loadForEdit() {
      const [{ data: b, error: bErr }, { data: lines, error: lErr }] = await Promise.all([
        supabase
          .from('purchase_bills')
          .select('*')
          .eq('id', editId)
          .eq('shop_id', shop.id)
          .single(),
        supabase
          .from('purchase_bill_items')
          .select('id,product_id,product_name,hsn_code,unit,quantity,rate,mrp,gst_rate,sch_disc_pct,sch_disc_amount,cash_disc_pct,cash_disc_amount,taxable_amount,gst_amount,cgst_amount,sgst_amount,igst_amount,total,sl_no')
          .eq('purchase_bill_id', editId)
          .eq('shop_id', shop.id)
          .order('sl_no'),
      ])

      if (cancelled) return
      if (bErr) { showToast('Load failed: ' + bErr.message, 'error'); return }
      if (lErr) { showToast('Load failed: ' + lErr.message, 'error'); return }

      setEditPurchaseId(editId)
      setBillNo(b.bill_no || '')
      setSuppId(b.supplier_id || '')
      setSuppInv(b.supplier_invoice_no || '')
      setDate(b.date || todayStr())
      setPayMode(b.payment_mode ? b.payment_mode.charAt(0).toUpperCase() + b.payment_mode.slice(1) : 'Credit')
      setPaidAmt(String(b.paid_amount ?? ''))
      setPaidAmtTouched(true)
      setNotes(stripItcTag(b.notes))
      setItcBlocked(isItcBlocked(b))
      setIsInterstate(!!b.is_interstate)
      setRoundOff(b.round_off_amount ? String(b.round_off_amount) : '')

      const loaded = (lines || []).map((it) => {
        const qty = Number(it.quantity ?? 1)
        const schDisc = Number(it.sch_disc_amount || 0)
        const cashDisc = Number(it.cash_disc_amount || 0)
        const storedTaxable = Number(it.taxable_amount || 0)
        const computedTaxable = round2(round2(Number(it.rate || 0) * qty) - schDisc - cashDisc)
        return {
          _id: uid(),
          product_id: it.product_id || null,
          product_name: it.product_name || '',
          hsn_code: it.hsn_code || '',
          unit: it.unit || 'pcs',
          quantity: it.quantity ?? 1,
          rate: it.rate ?? 0,
          mrp: it.mrp ?? 0,
          gst_rate: it.gst_rate ?? 0,
          sch_disc_pct: it.sch_disc_pct ?? '',
          sch_disc_amount: it.sch_disc_amount ?? 0,
          cash_disc_pct: it.cash_disc_pct ?? '',
          cash_disc_amount: it.cash_disc_amount ?? 0,
          // Keep the supplier's printed taxable figure when the rounded rate
          // cannot reproduce it, so reopening a bill never shifts its total.
          taxable_override: storedTaxable > 0 && storedTaxable !== computedTaxable ? String(storedTaxable) : '',
          taxable_amount: it.taxable_amount ?? 0,
          base_amount: (Number(it.total || 0) - Number(it.gst_amount || 0)),
          gst_amount: it.gst_amount ?? 0,
          cgst_amount: it.cgst_amount ?? 0,
          sgst_amount: it.sgst_amount ?? 0,
          igst_amount: it.igst_amount ?? 0,
          total: it.total ?? 0,
        }
      })
      setItems(loaded.length ? loaded.map(withRateFromTaxable) : [emptyItem()])
      setActiveRow(0)
    }

    loadForEdit()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, shop?.id])

  function showToast(msg, type = 'success') {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 3000)
  }

  useEffect(() => {
    if (!shop?.id || !isOnline()) return

    let cancelled = false
    async function syncQueue() {
      if (syncInProgressRef.current) return
      syncInProgressRef.current = true
      try {
        const queue = await listPendingActions(shop.id, 'purchase-bill')
        for (const record of queue) {
          if (cancelled) return
          await updatePendingAction(record.id, { status: 'syncing' })
          try {
            const prefix = settings?.purchase_prefix || shop?.purchase_prefix || 'PUR'
            let billNo = record.purchaseRow?.bill_no || ''
            if (!billNo || String(billNo).startsWith('OFF-')) {
              try {
                const { data: generatedNo, error: noErr } = await supabase.rpc('get_next_purchase_no', {
                  p_shop_id: shop.id,
                  p_prefix: prefix,
                })
                if (noErr) throw noErr
                billNo = generatedNo || `${prefix}-${Date.now()}`
              } catch {
                billNo = billNo || `${prefix}-${Date.now()}`
              }
            }

            const purchaseRow = {
              ...record.purchaseRow,
              bill_no: billNo,
            }

            const { data: saved, error: billErr } = await supabase.from('purchase_bills').insert(purchaseRow).select().single()
            if (billErr) throw billErr

            const syncedLineItems = (record.lineItems || []).map((item, i) => ({
              shop_id: shop.id,
              purchase_bill_id: saved.id,
              product_id: item.product_id,
              sl_no: i + 1,
              product_name: item.product_name,
              hsn_code: item.hsn_code || null,
              unit: item.unit,
              quantity: parseFloat(item.quantity) || 1,
              rate: parseFloat(item.rate) || 0,
              mrp: parseFloat(item.mrp) || 0,
              base_rate: parseFloat(item.rate) || 0,
              gst_rate: item.gst_rate || 0,
              sch_disc_pct: parseFloat(item.sch_disc_pct) || 0,
              sch_disc_amount: item.sch_disc_amount || 0,
              cash_disc_pct: parseFloat(item.cash_disc_pct) || 0,
              cash_disc_amount: item.cash_disc_amount || 0,
              taxable_amount: item.taxable_amount || 0,
              gst_amount: item.gst_amount || 0,
              cgst_amount: item.cgst_amount || 0,
              sgst_amount: item.sgst_amount || 0,
              igst_amount: item.igst_amount || 0,
              total: item.total || 0,
            }))

            const { error: itemsErr } = await supabase.from('purchase_bill_items').insert(syncedLineItems)
            if (itemsErr) throw itemsErr

            const queuedStockDeltaMap = buildQuantityMap(record.lineItems || [])
            await syncProductPricingFromLatestPurchases(shop.id, Object.keys(queuedStockDeltaMap))
            invalidatePurchaseImpactCache(shop.id)
            try {
              await syncPurchaseCreditEntry({
                shopId: shop.id,
                purchaseId: saved.id,
                billNo,
                billDate: purchaseRow.date,
                supplierId: purchaseRow.supplier_id,
                payMode: purchaseRow.payment_mode,
                paidAmount: purchaseRow.paid_amount,
                totalAmount: purchaseRow.total,
              })
            } catch (syncErr) {
              console.warn('Purchase credit sync failed after queued purchase save:', syncErr)
            }

            await removePendingAction(record.id)
          } catch (error) {
            await updatePendingAction(record.id, {
              status: 'pending',
              attempts: Number(record.attempts || 0) + 1,
              lastError: error?.message || 'Purchase sync failed',
            })
            throw error
          }
        }
      } catch (error) {
        console.warn('Purchase queue sync failed:', error)
      } finally {
        syncInProgressRef.current = false
      }
    }

    syncQueue()
    window.addEventListener('online', syncQueue)
    return () => {
      cancelled = true
      window.removeEventListener('online', syncQueue)
    }
  }, [shop?.id, settings?.purchase_prefix])

  function recalc(item) {
    if (!item.product_id && !item.product_name) return item
    const source = withRateFromTaxable(item)
    const c = calcPurchaseItem(
      parseFloat(source.rate) || 0,
      parseFloat(source.quantity) || 0,
      parseFloat(source.gst_rate) || 0,
      parseFloat(source.sch_disc_amount) || 0,
      parseFloat(source.cash_disc_amount) || 0,
      isInterstate,
      source.taxable_override,
    )
    return { ...source, ...c }
  }

  function updateItem(i, field, value) {
    setItems(prev => {
      const n = [...prev]
      const next = { ...n[i], [field]: value }
      // Base Rate and Taxable Amt describe the same line two ways, so the field
      // the user just typed in wins: typing a rate drops an earlier override.
      if (field === 'rate') next.taxable_override = ''
      n[i] = recalc(next)
      return n
    })
  }

  const openSearch = useCallback((idx) => { setActiveRow(idx); setSearchOpen(true) }, [])

  function handleProductSelect(product) {
    const gstRate = product.gst_rate || 0
    // products.purchase_price is the GST-inclusive landing cost, but Base Rate
    // on a supplier invoice is GST-exclusive — prefilling it raw inflated the
    // line by the GST rate.
    const rate = basePrice(product.purchase_price || product.mrp || 0, gstRate)
    const mrp = product.mrp || product.purchase_price || 0
    setItems(prev => {
      const n = [...prev]
      n[activeRow] = recalc({
        ...n[activeRow],
        product_id: product.id, product_name: product.name,
        hsn_code: product.hsn_code || '', unit: product.unit || 'pcs',
        rate, mrp, gst_rate: gstRate, quantity: 1,
        taxable_override: '',
      })
      return n
    })
    setUnmatchedCsvItems((prev) => prev.filter((name) => name !== items[activeRow]?.product_name))
    if (product.supplier_id && !suppId && supplierIds.has(product.supplier_id)) {
      setSuppId(product.supplier_id)
      setSupplierAutoFilled(true)
    }
    setSearchOpen(false)
    focusId(`qty-${activeRow}`)
  }

  function handleFreeTextItem(name) {
    setItems(prev => {
      const n = [...prev]
      n[activeRow] = {
        ...n[activeRow],
        product_id:   null,
        product_name: name,
        unit:         'pcs',
        quantity:     1,
        rate:         '',
        mrp:          '',
        gst_rate:     0,
        base_amount:  0,
        gst_amount:   0,
        total:        0,
      }
      return n
    })
    setSearchOpen(false)
    focusId(`rate-${activeRow}`)
  }

  function addRow() {
    const idx = items.length
    setItems(prev => [...prev, emptyItem()])
    setActiveRow(idx)
    setTimeout(() => openSearch(idx), 60)
  }

  function deleteRow(i) {
    if (items.length === 1) { setItems([emptyItem()]); return }
    setItems(prev => prev.filter((_, j) => j !== i))
    setActiveRow(Math.max(0, i - 1))
  }

  function exportPurchaseTemplate() {
    const headers = ['product_name', 'hsn_code', 'unit', 'quantity', 'base_rate', 'mrp', 'gst_rate', 'scheme_discount', 'cash_discount', 'taxable_amount']
    downloadCsv('purchase-items-template.csv', headers, [{
      product_name: 'Sample Product',
      hsn_code: '100630',
      unit: 'pcs',
      quantity: 1,
      base_rate: 100,
      mrp: 120,
      gst_rate: 5,
      scheme_discount: 0,
      cash_discount: 0,
      taxable_amount: '',
    }])
  }

  function exportCurrentItems() {
    const headers = ['product_name', 'hsn_code', 'unit', 'quantity', 'base_rate', 'mrp', 'gst_rate', 'scheme_discount', 'cash_discount', 'taxable_amount', 'gst_amount', 'net_amount']
    const rows = filledItems.map((item) => ({
      product_name: item.product_name || '',
      hsn_code: item.hsn_code || '',
      unit: item.unit || 'pcs',
      quantity: item.quantity || '',
      base_rate: item.rate || '',
      mrp: item.mrp || '',
      gst_rate: item.gst_rate || 0,
      scheme_discount: item.sch_disc_amount || 0,
      cash_discount: item.cash_disc_amount || 0,
      taxable_amount: item.taxable_amount || '',
      gst_amount: item.gst_amount || 0,
      net_amount: item.total || 0,
    }))
    downloadCsv(`purchase-items-${date || todayStr()}.csv`, headers, rows)
  }

  async function handleImportItems(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    try {
      const text = await file.text()
      const rows = csvRowsToObjects(text)
      if (rows.length === 0) {
        showToast('CSV has no item rows', 'error')
        return
      }
      setUnmatchedCsvItems([])

      const names = [...new Set(rows.map((row) => row.product_name || row.name).filter(Boolean))]
      const hsnCodes = [...new Set(rows.map((row) => row.hsn_code || row.hsn).filter(Boolean))]
      const nameMap = {}
      const hsnGroups = {}
      if (shop?.id && (names.length > 0 || hsnCodes.length > 0) && isOnline()) {
        const [{ data: nameRows, error: nameErr }, { data: hsnRows, error: hsnErr }] = await Promise.all([
          names.length > 0
            ? supabase.from('products').select('id,name,hsn_code,unit,purchase_price,mrp,gst_rate,supplier_id')
              .eq('shop_id', shop.id).in('name', names)
            : Promise.resolve({ data: [] }),
          hsnCodes.length > 0
            ? supabase.from('products').select('id,name,hsn_code,unit,purchase_price,mrp,gst_rate,supplier_id')
              .eq('shop_id', shop.id).in('hsn_code', hsnCodes)
            : Promise.resolve({ data: [] }),
        ])
        if (nameErr) throw nameErr
        if (hsnErr) throw hsnErr

        for (const product of (nameRows || [])) {
          nameMap[String(product.name || '').trim().toLowerCase()] = product
        }
        // Fallback grouping by HSN — only used when a name doesn't match directly
        // and exactly one product shares that HSN code (avoids picking the wrong item).
        for (const product of (hsnRows || [])) {
          const key = String(product.hsn_code || '').trim().toLowerCase()
          if (!key) continue
          if (!hsnGroups[key]) hsnGroups[key] = []
          hsnGroups[key].push(product)
        }
      }

      let hsnFallbackCount = 0
      const imported = rows.map((row) => {
        const productName = row.product_name || row.name || ''
        const hsnCode = String(row.hsn_code || row.hsn || '').trim().toLowerCase()
        let product = nameMap[String(productName).trim().toLowerCase()] || null
        if (!product && hsnCode && hsnGroups[hsnCode]?.length === 1) {
          product = hsnGroups[hsnCode][0]
          hsnFallbackCount += 1
        }
        const quantity = parseFloat(row.quantity || row.qty || 1) || 1
        const gstRate = parseFloat(row.gst_rate || row.gst || product?.gst_rate || 0) || 0
        const csvRate = parseFloat(row.base_rate || row.rate || row.purchase_price || 0) || 0
        // The CSV already carries a GST-exclusive base rate; the product master
        // fallback is GST-inclusive and has to be converted.
        const rate = csvRate || basePrice(product?.purchase_price || 0, gstRate)
        const schDisc = parseFloat(row.scheme_discount || row.sch_disc_amount || 0) || 0
        const cashDisc = parseFloat(row.cash_discount || row.cash_disc_amount || 0) || 0
        const taxableOverride = row.taxable_amount || ''
        return recalc({
          ...emptyItem(),
          product_id: product?.id || null,
          supplier_id: product?.supplier_id || null,
          product_name: productName || product?.name || '',
          hsn_code: row.hsn_code || row.hsn || product?.hsn_code || '',
          unit: row.unit || product?.unit || 'pcs',
          quantity,
          rate,
          mrp: parseFloat(row.mrp || product?.mrp || rate) || 0,
          gst_rate: gstRate,
          sch_disc_amount: schDisc,
          cash_disc_amount: cashDisc,
          taxable_override: taxableOverride,
        })
      }).filter((item) => item.product_name && Number(item.quantity) > 0)

      if (imported.length === 0) {
        showToast('No valid purchase items found in CSV', 'error')
        return
      }

      setItems(imported)
      setActiveRow(0)
      if (!suppId) {
        const matchedSupplierId = imported.map((item) => item.supplier_id).find((id) => id && supplierIds.has(id))
        if (matchedSupplierId) {
          setSuppId(matchedSupplierId)
          setSupplierAutoFilled(true)
        }
      }
      const unmatched = imported.filter((item) => !item.product_id)
      const unmatchedCount = unmatched.length
      const hsnNote = hsnFallbackCount ? ` (${hsnFallbackCount} matched by HSN code)` : ''
      showToast(`Imported ${imported.length} item${imported.length === 1 ? '' : 's'}${unmatchedCount ? ` (${unmatchedCount} not matched to inventory)` : ''}${hsnNote}`)
      setUnmatchedCsvItems(unmatched.map((item) => item.product_name))
    } catch (error) {
      showToast('Import failed: ' + (error?.message || 'Invalid CSV'), 'error')
    }
  }

  // Normalise here rather than only in recalc(): rows loaded for editing (or
  // pushed in by an importer) never pass through recalc, so without this the
  // save would persist the stale typed rate alongside the printed Taxable Amt.
  const filledItems = items
    .map(withRateFromTaxable)
    .filter(i => i.product_id || (i.product_name && parseFloat(i.rate) > 0))
  const totals = calcBillTotals(filledItems)
  const roundOffAmount = parseFloat(roundOff) || 0
  const grandTotal = Math.round((totals.total + roundOffAmount) * 100) / 100

  // Default new purchases to fully paid in cash; stops auto-filling once edited manually
  useEffect(() => {
    if (paidAmtTouched) return
    if (payMode === 'Credit') {
      setPaidAmt('')
      return
    }
    setPaidAmt(grandTotal > 0 ? String(grandTotal) : '')
  }, [grandTotal, payMode, paidAmtTouched])

  // ── AI scan apply ─────────────────────────────────────────────────────────
  function handleScanApply(scanResult) {
    if (!scanResult?.items?.length) return
    const newItems = scanResult.items.map(item => {
      const base = emptyItem()
      const calc = calcPurchaseItem(item.rate || 0, item.quantity || 1, item.gst_rate || 0, 0, 0, isInterstate)
      return { ...base, product_name: item.name, hsn_code: item.hsn_code || '',
        unit: item.unit || 'pcs', quantity: item.quantity || 1,
        rate: item.rate || 0, mrp: item.mrp || item.rate || 0, gst_rate: item.gst_rate || 0, ...calc }
    })
    setItems(newItems)
    if (scanResult.invoice_number) setSuppInv(scanResult.invoice_number)
    if (scanResult.invoice_date)   setDate(scanResult.invoice_date)
    // Try to match supplier by GSTIN
    if (scanResult.supplier_gstin) {
      const matched = suppliers.find(s =>
        s.gstin?.toUpperCase() === scanResult.supplier_gstin?.toUpperCase())
      if (matched) setSuppId(matched.id)
    }
  }

  async function handleSave() {
    if (filledItems.length === 0) { showToast('Add at least one item', 'error'); return }
    setSaving(true)
    try {
      const prefix = settings?.purchase_prefix || shop?.purchase_prefix || 'PUR'
      const paid = parseFloat(paidAmt) || 0
      if (!isOnline()) {
        if (editPurchaseId) throw new Error('Editing purchases offline is not available yet')
        const tempNo = makeTempBillNo('OFF')
        const purchaseRow = {
          shop_id:            shop.id,
          bill_no:            tempNo,
          supplier_id:        suppId || null,
          supplier_invoice_no: suppInv || null,
          date,
          subtotal: totals.subtotal,
          gst_amount: totals.gstAmount,
          is_interstate: isInterstate,
          round_off_amount: roundOffAmount,
          total: grandTotal,
          paid_amount: paid,
          payment_mode: payMode.toLowerCase(),
          payment_status: paid >= grandTotal ? 'paid' : paid > 0 ? 'partial' : 'unpaid',
          notes: withItcTag(notes, itcBlocked),
        }
        await enqueuePendingAction(shop.id, {
          type: 'purchase-bill',
          purchaseRow,
          lineItems: filledItems.map((item) => ({
            product_id: item.product_id,
            product_name: item.product_name,
            hsn_code: item.hsn_code || null,
            unit: item.unit,
            quantity: parseFloat(item.quantity) || 1,
            rate: parseFloat(item.rate) || 0,
            mrp: parseFloat(item.mrp) || 0,
            gst_rate: item.gst_rate || 0,
            sch_disc_pct: parseFloat(item.sch_disc_pct) || 0,
            sch_disc_amount: item.sch_disc_amount || 0,
            cash_disc_pct: parseFloat(item.cash_disc_pct) || 0,
            cash_disc_amount: item.cash_disc_amount || 0,
            taxable_amount: item.taxable_amount || 0,
            gst_amount: item.gst_amount || 0,
            cgst_amount: item.cgst_amount || 0,
            sgst_amount: item.sgst_amount || 0,
            igst_amount: item.igst_amount || 0,
            total: item.total || 0,
          })),
        })
        const queuedStockDeltaMap = buildQuantityMap(filledItems)
        await applyLocalProductStockDeltaMap(shop.id, queuedStockDeltaMap)
        invalidatePurchaseImpactCache(shop.id)
        showToast(`✓ ${tempNo} saved offline. It will sync when internet returns.`)
        setOfflineNotice('Offline mode: purchase queued for sync')
        setItems([emptyItem()])
        setSuppId('')
        setSuppInv('')
        setNotes('')
        setPaidAmt('')
        setPayMode('Credit')
        setEditPurchaseId(null)
        setBillNo('')
        return
      }

      let no = ''
      if (!editPurchaseId) {
        const { data: generatedNo } = await supabase.rpc('get_next_purchase_no', {
          p_shop_id: shop.id,
          p_prefix: prefix,
        })
        no = generatedNo || `${prefix}-${Date.now()}`
      } else {
        const { data: current } = await supabase
          .from('purchase_bills')
          .select('bill_no')
          .eq('id', editPurchaseId)
          .eq('shop_id', shop.id)
          .single()
        no = current?.bill_no || no
      }
      if (!no) throw new Error('Purchase number could not be generated')
      setBillNo(no)
      let oldImpactMap = {}
      let salesPlan = null
      const previousMrpStamps = new Map()
      if (editPurchaseId) {
        const { data: oldItems, error: oldItemsErr } = await supabase
          .from('purchase_bill_items')
          .select('product_id,quantity,mrp,created_at')
          .eq('purchase_bill_id', editPurchaseId)
          .eq('shop_id', shop.id)
        if (oldItemsErr) throw oldItemsErr
        oldImpactMap = buildQuantityMap(oldItems || [])
        for (const row of oldItems || []) {
          if (row.product_id && !previousMrpStamps.has(row.product_id)) {
            previousMrpStamps.set(row.product_id, { mrp: Number(row.mrp || 0), created_at: row.created_at })
          }
        }
        const nextQtyMap = buildQuantityMap(filledItems)
        const reductions = Object.entries(oldImpactMap)
          .map(([productId, oldQty]) => ({
            purchaseBillId: editPurchaseId,
            productId,
            qty: Number(oldQty || 0) - Number(nextQtyMap[productId] || 0),
          }))
          .filter((r) => r.qty > 0.0005)
        if (reductions.length) {
          salesPlan = await planSalesRemovalForPurchases(shop.id, [], reductions)
          const impact = describeSalesRemovalPlan(salesPlan)
          if (impact) {
            const ok = await confirm({
              title: `Save changes to ${no}?`,
              message: 'Quantities were reduced, so some stock that was already sold no longer exists in this purchase.',
              details: `${impact}\n\nThis cannot be undone.`,
              confirmLabel: 'Save and update sales',
              tone: 'warning',
            })
            if (!ok) { setSaving(false); return }
          }
        }
      }

      const validSuppId = suppId && supplierIds.has(suppId) ? suppId : null
      const purchaseRow = {
        shop_id:            shop.id,
        bill_no:            no,
        supplier_id: validSuppId,
        supplier_invoice_no: suppInv || null,
        date,
        subtotal: totals.subtotal,
        gst_amount: totals.gstAmount,
        is_interstate: isInterstate,
        round_off_amount: roundOffAmount,
        total: grandTotal,
        paid_amount: paid,
        payment_mode: payMode.toLowerCase(),
        payment_status: paid >= grandTotal ? 'paid' : paid > 0 ? 'partial' : 'unpaid',
        notes: withItcTag(notes, itcBlocked),
      }
      const selectedSupplier = suppliers.find((supplier) => supplier.id === validSuppId) || null

      let purchaseId = editPurchaseId
      if (editPurchaseId) {
        const { error: updErr } = await supabase
          .from('purchase_bills')
          .update(purchaseRow)
          .eq('id', editPurchaseId)
          .eq('shop_id', shop.id)
        if (updErr) throw updErr
      } else {
        const { data: saved, error: err } = await supabase.from('purchase_bills').insert(purchaseRow).select().single()
        if (err) throw err
        purchaseId = saved.id
      }

      const newImpactMap = buildQuantityMap(filledItems)
      const productIds = new Set([...Object.keys(oldImpactMap), ...Object.keys(newImpactMap)])

      if (editPurchaseId) {
        const { error: delErr } = await supabase
          .from('purchase_bill_items')
          .delete()
          .eq('purchase_bill_id', editPurchaseId)
          .eq('shop_id', shop.id)
        if (delErr) throw delErr
      }

      const { error: itemErr } = await supabase.from('purchase_bill_items').insert(
        filledItems.map((item, i) => {
          const lineMrp = parseFloat(item.mrp) || 0
          // Editing a bill deletes and re-inserts its lines. Without this the new
          // row would look freshly priced, so an unrelated edit (fixing a rate)
          // would outrank — and silently revert — a newer manual MRP correction.
          const previous = previousMrpStamps.get(item.product_id)
          const keptStamp = previous && previous.mrp === lineMrp ? previous.created_at : null
          return {
          shop_id:         shop.id,
          purchase_bill_id: purchaseId,
          product_id: item.product_id,
          sl_no: i + 1,
          product_name: item.product_name,
          hsn_code: item.hsn_code || null,
          unit: item.unit,
          quantity: parseFloat(item.quantity) || 1,
          rate: parseFloat(item.rate) || 0,
          mrp: lineMrp,
          base_rate: parseFloat(item.rate) || 0,
          gst_rate: item.gst_rate || 0,
          sch_disc_pct: parseFloat(item.sch_disc_pct) || 0,
          sch_disc_amount: item.sch_disc_amount || 0,
          cash_disc_pct: parseFloat(item.cash_disc_pct) || 0,
          cash_disc_amount: item.cash_disc_amount || 0,
          taxable_amount: item.taxable_amount || 0,
          gst_amount: item.gst_amount || 0,
          cgst_amount: item.cgst_amount || 0,
          sgst_amount: item.sgst_amount || 0,
          igst_amount: item.igst_amount || 0,
          total: item.total || 0,
          ...(keptStamp ? { created_at: keptStamp } : {}),
          }
        })
      )
      if (itemErr) throw itemErr

      if (salesPlan?.bills?.length) await applySalesRemovalPlan(shop.id, salesPlan)

      await syncProductPricingFromLatestPurchases(shop.id, [...productIds])
      invalidatePurchaseImpactCache(shop.id)

      let creditSyncError = null
      try {
        await syncPurchaseCreditEntry({
          shopId: shop.id,
          purchaseId,
          billNo: no,
          billDate: purchaseRow.date,
          supplierId: purchaseRow.supplier_id,
          supplierName: selectedSupplier?.name || '',
          supplierPhone: selectedSupplier?.phone || '',
          payMode: purchaseRow.payment_mode,
          paidAmount: purchaseRow.paid_amount,
          totalAmount: purchaseRow.total,
        })
      } catch (syncErr) {
        creditSyncError = syncErr
      }

      showToast(
        creditSyncError
          ? `${editPurchaseId ? no + ' updated' : no + ' saved'}, but Credit Book sync will refresh on reopen`
          : editPurchaseId ? `✓ ${no} updated` : `✓ ${no} saved`,
        creditSyncError ? 'error' : 'success'
      )
      setTimeout(() => router.push(`/purchases/${purchaseId}`), 700)
    } catch (err) {
      showToast('Error: ' + err.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  // Keyboard shortcuts
  useEffect(() => {
    function onKey(e) {
      if (searchOpen) return
      if (e.key === 'F3' || (e.key === '/' && !['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName))) {
        e.preventDefault(); openSearch(activeRow)
      }
      if (e.key === 'F4') { e.preventDefault(); addRow() }
      if (e.key === 'F8') { e.preventDefault(); handleSave() }
      if (e.ctrlKey && e.key.toLowerCase() === 'd') { e.preventDefault(); deleteRow(activeRow) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchOpen, activeRow, items, settings, filledItems, totals])

  return (
    <>
      {searchOpen && <ProductSearch onSelect={handleProductSelect} onAddFreeText={handleFreeTextItem} onClose={() => setSearchOpen(false)} />}
      {toast && (
        <div className={`fixed top-4 left-4 right-4 z-50 px-4 py-2 rounded-lg shadow text-white text-sm font-medium sm:left-auto sm:max-w-sm ${
          toast.type === 'error' ? 'bg-red-600' : 'bg-green-600'
        }`}>{toast.msg}</div>
      )}

      <div className="flex flex-col min-h-full md:h-full">
        {/* Header */}
        <div className="bg-white border-b px-4 py-2 flex items-center justify-between flex-shrink-0">
          <div className="flex items-center gap-3">
            <button onClick={() => router.back()} className="text-gray-500 text-sm hover:text-gray-700">← Back</button>
            <h1 className="text-lg font-bold">{editPurchaseId ? 'Edit Purchase Entry' : 'New Purchase Entry'}</h1>
            <span className="rounded bg-gray-100 px-2 py-0.5 font-mono text-sm font-semibold text-gray-700">
              {billNo || 'Auto'}
            </span>
          </div>
          <div className="flex items-center gap-2 text-sm">
            <span className="text-gray-500">Date</span>
            <input type="date" value={date} onChange={e => setDate(e.target.value)}
              className="border rounded px-2 py-1 text-sm" />
          </div>
        </div>

        <div className="bg-blue-700 text-white text-xs px-4 py-1 flex gap-4 flex-shrink-0">
          <span><kbd>F3</kbd> or <kbd>/</kbd> Search</span>
          <span><kbd>F4</kbd> Add Row</span>
          <span><kbd>F8</kbd> Save</span>
          <span><kbd>Ctrl+D</kbd> Delete Row</span>
        </div>

        {offlineNotice && (
          <div className="mx-4 mt-3 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-700">
            {offlineNotice}
          </div>
        )}

        {unmatchedCsvItems.length > 0 && (
          <div className="mx-4 mt-3 rounded-lg border border-yellow-300 bg-yellow-50 px-3 py-2 text-sm text-yellow-800">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="font-medium">
                  ⚠ {unmatchedCsvItems.length} item{unmatchedCsvItems.length === 1 ? '' : 's'} from the CSV did not match an inventory product.
                </div>
                <div className="mt-1 text-xs">
                  Stock will NOT update for these until you link each row to a product (click the row, press F3 or tap the row, then pick the matching product):
                </div>
                <ul className="mt-1 list-disc pl-5 text-xs">
                  {unmatchedCsvItems.map((name, idx) => (
                    <li key={`${name}-${idx}`}>{name}</li>
                  ))}
                </ul>
              </div>
              <button
                type="button"
                onClick={() => setUnmatchedCsvItems([])}
                className="shrink-0 text-yellow-700 hover:text-yellow-900"
                aria-label="Dismiss unmatched items warning"
              >
                ✕
              </button>
            </div>
          </div>
        )}

        {/* Supplier row */}
        <div className="bg-white border-b px-4 py-2 flex flex-wrap gap-3 flex-shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-400">Supplier:</span>
            <select value={suppId}
              onChange={e => { setSuppId(e.target.value); setSupplierAutoFilled(false) }}
              className="border rounded px-2 py-1 text-sm w-48">
              <option value="">— Walk-in / Unknown —</option>
              {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            {supplierAutoFilled && (
              <span className="text-[11px] text-green-700 bg-green-50 border border-green-200 rounded px-1.5 py-0.5">
                Auto-filled from product
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-400">Supplier Invoice No:</span>
            <input value={suppInv} onChange={e => setSuppInv(e.target.value)}
              placeholder="e.g. SUP-1234"
              className="border rounded px-2 py-1 text-sm w-36" />
          </div>
          <label className="flex items-center gap-1.5 text-xs text-gray-600">
            <input
              type="checkbox"
              checked={isInterstate}
              onChange={e => {
                const next = e.target.checked
                setIsInterstate(next)
                setItems(prev => prev.map(item => {
                  if (!item.product_id && !item.product_name) return item
                  const source = withRateFromTaxable(item)
                  const c = calcPurchaseItem(
                    parseFloat(source.rate) || 0,
                    parseFloat(source.quantity) || 0,
                    parseFloat(source.gst_rate) || 0,
                    parseFloat(source.sch_disc_amount) || 0,
                    parseFloat(source.cash_disc_amount) || 0,
                    next,
                    source.taxable_override,
                  )
                  return { ...source, ...c }
                }))
              }}
            />
            Inter-state (IGST)
          </label>
        </div>

        {/* AI Bill Scanner */}
        <div className="px-4 pt-3 space-y-2">
          <BillScanner onApply={handleScanApply} />
          {importMode && (
            <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm text-blue-700">
              Select your purchase items CSV here. Use Download Template if you need the correct column format.
            </div>
          )}
          <div className={`flex flex-wrap gap-2 ${importMode ? 'rounded-lg border border-blue-200 bg-blue-50 p-2' : ''}`}>
            <input
              ref={importInputRef}
              type="file"
              accept=".csv,text/csv"
              onChange={handleImportItems}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => importInputRef.current?.click()}
              className="px-3 py-1.5 rounded-lg border bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
            >
              Import Items CSV
            </button>
            <button
              type="button"
              onClick={exportPurchaseTemplate}
              className="px-3 py-1.5 rounded-lg border bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
            >
              Download Template
            </button>
            <button
              type="button"
              onClick={exportCurrentItems}
              disabled={filledItems.length === 0}
              className="px-3 py-1.5 rounded-lg border bg-white text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
            >
              Export Items CSV
            </button>
          </div>
        </div>

        {/* Items table */}
        <div className="flex-1 md:overflow-y-auto px-4 pt-3 min-h-[45vh] md:min-h-0">
          <div className="table-scroll">
          <table className="w-full min-w-[1100px] bg-white border rounded-lg text-sm border-collapse">
            <thead>
              <tr className="bg-gray-100 text-gray-600 text-xs">
                <th className="px-2 py-2 text-left w-8">#</th>
                <th className="px-2 py-2 text-left">Product Name</th>
                <th className="px-2 py-2 text-center w-16">HSN</th>
                <th className="px-2 py-2 text-center w-20">Qty</th>
                <th className="px-2 py-2 text-center w-14">Unit</th>
                <th className="px-2 py-2 text-right w-24">Base Rate (₹)</th>
                <th className="px-2 py-2 text-right w-24">MRP (₹)</th>
                <th className="px-2 py-2 text-center w-16">Sch Disc (₹)</th>
                <th className="px-2 py-2 text-center w-16">Cash Disc (₹)</th>
                <th className="px-2 py-2 text-center w-16">GST%</th>
                <th className="px-2 py-2 text-right w-24">Taxable Amt (₹)</th>
                {isInterstate ? (
                  <th className="px-2 py-2 text-right w-24">IGST (₹)</th>
                ) : (
                  <>
                    <th className="px-2 py-2 text-right w-20">CGST (₹)</th>
                    <th className="px-2 py-2 text-right w-20">SGST (₹)</th>
                  </>
                )}
                <th className="px-2 py-2 text-right w-24">Net Amt (₹)</th>
                <th className="px-2 py-2 w-7"></th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, i) => (
                <tr key={item._id} onClick={() => setActiveRow(i)}
                  className={`border-t ${i === activeRow ? 'bg-blue-50' : 'hover:bg-gray-50'}`}>
                  <td className="px-2 py-1 text-gray-400 text-xs">{i + 1}</td>
                  <td className="px-2 py-1">
                    <button
                      className={`text-left w-full truncate ${item.product_name ? 'font-medium' : 'text-gray-400 italic text-xs'}`}
                      onClick={e => { e.stopPropagation(); openSearch(i) }}
                    >
                      {item.product_name || 'Tap to search product…'}
                    </button>
                  </td>
                  <td className="px-1 py-1">
                    <input value={item.hsn_code} onChange={e => updateItem(i, 'hsn_code', e.target.value)}
                      className="w-full border rounded px-1 py-0.5 text-xs text-center" placeholder="HSN" />
                  </td>
                  <td className="px-1 py-1">
                    <input id={`qty-${i}`} type="number" value={item.quantity}
                      onChange={e => updateItem(i, 'quantity', e.target.value)}
                      onFocus={e => { setActiveRow(i); e.target.select() }}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); focusId(`rate-${i}`) } }}
                      className="w-full border rounded px-1 py-0.5 text-center" min="0" step="1" inputMode="decimal" />
                  </td>
                  <td className="px-1 py-1 text-center text-xs text-gray-500">{item.unit}</td>
                  <td className="px-1 py-1">
                    <input id={`rate-${i}`} type="number" value={item.rate}
                      onChange={e => updateItem(i, 'rate', e.target.value)}
                      onFocus={e => { setActiveRow(i); e.target.select() }}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); focusId(`mrp-${i}`) } }}
                      className="w-full border rounded px-1 py-0.5 text-right" min="0" step="0.01" />
                  </td>
                  <td className="px-1 py-1">
                    <input id={`mrp-${i}`} type="number" value={item.mrp}
                      onChange={e => updateItem(i, 'mrp', e.target.value)}
                      onFocus={e => { setActiveRow(i); e.target.select() }}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); focusId(`schdisc-${i}`) } }}
                      className="w-full border rounded px-1 py-0.5 text-right" min="0" step="0.01" />
                  </td>
                  <td className="px-1 py-1">
                    <input id={`schdisc-${i}`} type="number" value={item.sch_disc_amount}
                      onChange={e => updateItem(i, 'sch_disc_amount', e.target.value)}
                      onFocus={e => { setActiveRow(i); e.target.select() }}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); focusId(`cashdisc-${i}`) } }}
                      className="w-full border rounded px-1 py-0.5 text-center" min="0" step="0.01" placeholder="0" />
                  </td>
                  <td className="px-1 py-1">
                    <input id={`cashdisc-${i}`} type="number" value={item.cash_disc_amount}
                      onChange={e => updateItem(i, 'cash_disc_amount', e.target.value)}
                      onFocus={e => { setActiveRow(i); e.target.select() }}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addRow() } }}
                      className="w-full border rounded px-1 py-0.5 text-center" min="0" step="0.01" placeholder="0" />
                  </td>
                  <td className="px-1 py-1">
                    <select value={item.gst_rate} onChange={e => updateItem(i, 'gst_rate', parseFloat(e.target.value))}
                      className="w-full border rounded px-1 py-0.5 text-center text-xs">
                      {GST_RATES.map(r => <option key={r} value={r}>{r}%</option>)}
                    </select>
                  </td>
                  <td className="px-1 py-1">
                    <input type="number" value={item.taxable_override}
                      onChange={e => updateItem(i, 'taxable_override', e.target.value)}
                      onFocus={e => { setActiveRow(i); e.target.select() }}
                      className="w-full border rounded px-1 py-0.5 text-right"
                      min="0" step="0.01"
                      placeholder={item.taxable_amount > 0 ? fmt(item.taxable_amount) : '0'}
                      title="Auto-calculated from Rate×Qty−Discounts. Type here only if the paper invoice's Taxable Amt differs (due to supplier's rounded rate)." />
                  </td>
                  {isInterstate ? (
                    <td className="px-2 py-1 text-right text-gray-600">{item.igst_amount > 0 ? fmt(item.igst_amount) : '—'}</td>
                  ) : (
                    <>
                      <td className="px-2 py-1 text-right text-gray-600">{item.cgst_amount > 0 ? fmt(item.cgst_amount) : '—'}</td>
                      <td className="px-2 py-1 text-right text-gray-600">{item.sgst_amount > 0 ? fmt(item.sgst_amount) : '—'}</td>
                    </>
                  )}
                  <td className="px-2 py-1 text-right font-medium">{item.total > 0 ? fmt(item.total) : '—'}</td>
                  <td className="px-1 py-1 text-center">
                    <button onClick={e => { e.stopPropagation(); deleteRow(i) }}
                      className="text-red-400 hover:text-red-600" tabIndex={-1}>✕</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>{/* end table-scroll */}
          <button onClick={addRow} className="mt-2 text-sm text-blue-600 hover:underline">
            + Add Row <kbd className="hidden md:inline text-xs">F4</kbd>
          </button>
        </div>

        {/* Footer */}
        <div className="flex-shrink-0 border-t bg-white px-4 py-3 flex flex-col md:flex-row gap-4">
          <div className="flex-1 space-y-2">
            <textarea value={notes} onChange={e => setNotes(e.target.value)}
              placeholder="Notes" rows={2}
              className="w-full border rounded px-2 py-1 text-sm resize-none" />
            <label className="flex items-center gap-2 text-xs text-gray-700">
              <input type="checkbox" checked={itcBlocked} onChange={e => setItcBlocked(e.target.checked)} />
              Supplier has not filed GST — exclude this purchase from ITC
            </label>
            <div className="flex flex-wrap gap-3 items-end">
              <div>
                <div className="text-xs text-gray-500 mb-0.5">Payment Mode</div>
                <select value={payMode} onChange={e => setPayMode(e.target.value)}
                  className="border rounded px-2 py-1 text-sm">
                  {['Credit','Cash','UPI','Card','Cheque'].map(m => <option key={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <div className="text-xs text-gray-500 mb-0.5">Paid Now ₹</div>
                <input type="number" value={paidAmt}
                  onChange={e => { setPaidAmtTouched(true); setPaidAmt(e.target.value) }}
                  placeholder="0" className="border rounded px-2 py-1 text-sm w-28" />
              </div>
              <button onClick={handleSave} disabled={saving}
                className="px-4 py-2 bg-blue-600 text-white rounded font-medium hover:bg-blue-700 disabled:opacity-50 text-sm">
                {saving ? 'Saving…' : editPurchaseId ? 'F8: Update Purchase' : 'F8: Save Purchase'}
              </button>
            </div>
          </div>
          <div className="w-56 bg-gray-50 border rounded-lg px-4 py-3 space-y-1 text-sm">
            <div className="flex justify-between text-gray-500">
              <span>Subtotal (Taxable)</span><span>{fmt(totals.subtotal)}</span>
            </div>
            {isInterstate ? (
              <div className="flex justify-between text-gray-500">
                <span>IGST</span><span>{fmt(totals.igstAmount || 0)}</span>
              </div>
            ) : (
              <>
                <div className="flex justify-between text-gray-500">
                  <span>CGST</span><span>{fmt(totals.cgstAmount || 0)}</span>
                </div>
                <div className="flex justify-between text-gray-500">
                  <span>SGST</span><span>{fmt(totals.sgstAmount || 0)}</span>
                </div>
              </>
            )}
            <div className="flex justify-between text-gray-500 items-center">
              <span>Round Off</span>
              <div className="flex items-center gap-1">
                <button type="button" title="Auto-fill to nearest rupee"
                  onClick={() => setRoundOff(String(Math.round(-(totals.total - Math.round(totals.total)) * 100) / 100))}
                  className="text-[10px] px-1 py-0.5 border rounded text-gray-400 hover:text-gray-600">auto</button>
                <input type="number" value={roundOff} onChange={e => setRoundOff(e.target.value)}
                  placeholder="0.00" step="0.01"
                  className="border rounded px-1 py-0.5 text-right w-16 text-sm" />
              </div>
            </div>
            <div className="flex justify-between font-bold text-base border-t pt-1">
              <span>Total</span><span className="text-blue-700">{fmt(grandTotal)}</span>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
