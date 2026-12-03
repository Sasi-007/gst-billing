import { supabase } from '@/lib/supabase'

// A purchase whose supplier has not filed their return cannot give the buyer
// input tax credit. The flag lives in the purchase's notes as a tag (no schema
// change needed) and is hidden from every notes field the user sees or edits.
export const ITC_NOT_FILED_TAG = '[ITC:NOT_FILED]'

export function isItcBlocked(bill) {
  return String(bill?.notes || '').includes(ITC_NOT_FILED_TAG)
}

export function stripItcTag(notes) {
  return String(notes || '').split(ITC_NOT_FILED_TAG).join('').trim()
}

export function withItcTag(notes, blocked) {
  const clean = stripItcTag(notes)
  if (!blocked) return clean || null
  return clean ? `${clean} ${ITC_NOT_FILED_TAG}` : ITC_NOT_FILED_TAG
}

export async function setPurchaseItcBlocked(shopId, bill, blocked) {
  const notes = withItcTag(bill?.notes, blocked)
  const { error } = await supabase
    .from('purchase_bills')
    .update({ notes })
    .eq('id', bill.id)
    .eq('shop_id', shopId)
  if (error) throw error
  return notes
}
