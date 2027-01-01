export function fiscalWasteMessage(code:string,ar:boolean):string {
 const messages:Record<string,string>={
  FISCAL_PRODUCT_WASTE_NOT_READY:ar?'مسار الهالك للفترة الحالية غير جاهز بعد.':'Waste posting for this period is not ready.',
  FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED:ar?'المتاح في هذه المرحلة هالك منتج جاهز له مخزون محدد. الخامات والمجموعات غير مدعومة بعد.':'This period currently supports stocked ready-product waste only; raw materials and component groups are not yet supported.',
  FISCAL_PRODUCT_WASTE_DATE_UNVERIFIED:ar?'تاريخ يوم العمل غير متحقق. لم يتم حفظ الحركة.':'The business date is not verified. No movement was saved.',
  FISCAL_PRODUCT_WASTE_SOURCE_UNVERIFIED:ar?'مصدر تسجيل الهالك غير مثبت للفترة الحالية.':'The original waste document is not verified for this period.',
  FISCAL_PRODUCT_WASTE_SOURCE_CHANGED:ar?'تغيرت بيانات الهالك. أعد فتح المستند قبل الاعتماد.':'The waste document changed. Reopen it before approval.',
  FISCAL_PRODUCT_WASTE_STOCK_UNVERIFIED:ar?'رصيد المخزن لا يطابق الدفعات، أو الكمية غير كافية. لم يتم الخصم.':'Warehouse balance does not match the lots, or quantity is insufficient. No stock was deducted.',
  FISCAL_PRODUCT_WASTE_FIFO_PRICE_UNVERIFIED:ar?'تكلفة إحدى الدفعات غير مؤكدة. لم يتم خصم الهالك.':'A stock lot has an unverified unit cost. Waste was not deducted.',
  FISCAL_PRODUCT_WASTE_OPERATION_ID_REQUIRED:ar?'تعذر حفظ هوية العملية الآمنة. لم يتم إرسال الحركة.':'The safe operation identity could not be retained. No movement was sent.',
 };
 return messages[code]||code;
}
