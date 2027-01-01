import { isDynamicImportError } from './chunkRecovery';

export type ErrorLanguage = 'ar' | 'en';
export type ErrorContext = { operation?: 'read' | 'write' };

const ARABIC_RE = /[\u0600-\u06FF]/;
const TECHNICAL_MARKERS = [
  'permission_denied',
  'target_out_of_scope',
  'branch_access_denied',
  'role_not_assignable',
  'unknown_role',
  'violates row-level security',
  'duplicate key',
  'foreign key',
  'invalid input syntax',
  'postgres',
  'postgrest',
  'jwt',
  'fetch failed',
  'failed to fetch',
  'networkerror',
  'timeout',
  'relation "',
  'column "',
  'sqlstate',
  'pgrst',
  '42p01',
  '42703',
  '23505',
  '23503',
  '23514',
  'syntax error',
  'constraint',
  'stack trace',
  'cannot read properties',
  'is not defined',
  'typeerror',
  'referenceerror',
  'syntaxerror',
];

const permissionLabels: Record<string, { ar: string; en: string }> = {
  'users.create': { ar: 'إنشاء المستخدمين', en: 'Create users' },
  'users.manage': { ar: 'إدارة المستخدمين', en: 'Manage users' },
  'users.branches.manage': { ar: 'إدارة فروع المستخدمين', en: 'Manage user branch access' },
  'pos.payment.take': { ar: 'تحصيل المدفوعات', en: 'Take payments' },
  'pos.view': { ar: 'عرض نقطة البيع', en: 'View POS' },
  'pos.order.create': { ar: 'إنشاء الطلبات', en: 'Create orders' },
  'pos.order.type': { ar: 'إنشاء وإرسال نوع الطلب المحدد', en: 'Create and send this order type' },
  'pos.order.dine_in': { ar: 'طلبات الطاولات', en: 'Table orders' },
  'pos.order.takeaway': { ar: 'الطلبات السريعة', en: 'Quick orders' },
  'pos.order.staff': { ar: 'إنشاء وإرسال طلبات الموظفين', en: 'Create and send staff orders' },
  'pos.order.drive_thru': { ar: 'طلبات السيارة', en: 'Car orders' },
  'pos.order.delivery': { ar: 'طلبات التوصيل', en: 'Delivery orders' },
  'pos.order.edit': { ar: 'تعديل الطلبات', en: 'Edit orders' },
  'pos.order.transfer': { ar: 'نقل الطلبات والأصناف بين الطاولات', en: 'Transfer orders and items between tables' },
  'pos.cancel_order': { ar: 'إلغاء الطلبات', en: 'Cancel orders' },
  'pos.void': { ar: 'إلغاء الأصناف', en: 'Void order items' },
  'pos.send_kitchen': { ar: 'إرسال الطلب للمطبخ', en: 'Send orders to kitchen' },
  'pos.receipt.print': { ar: 'طباعة الإيصالات', en: 'Print receipts' },
  'pos.kds_view': { ar: 'عرض شاشة المطبخ', en: 'View kitchen display' },
  'pos.kds_update': { ar: 'تحديث حالة المطبخ', en: 'Update kitchen status' },
  'approvals.review': { ar: 'مراجعة واعتماد الطلبات', en: 'Review approvals' },
  'settings.manage': { ar: 'إدارة الإعدادات', en: 'Manage settings' },
  'recipes.manage': { ar: 'إدارة الوصفات', en: 'Manage recipes' },
  'products.create': { ar: 'إنشاء المنتجات', en: 'Create products' },
  'products.edit': { ar: 'تعديل المنتجات', en: 'Edit products' },
  'inventory.adjust': { ar: 'تعديل المخزون', en: 'Adjust inventory' },
  'shifts.open': { ar: 'فتح الشفت', en: 'Open shift' },
  'shifts.close': { ar: 'إغلاق الشفت', en: 'Close shift' },
};

const messages: Record<string, { ar: string; en: string }> = {
  FISCAL_ONLINE_ORIGINAL_WORKDAY_REQUIRED:{
    ar:'رقم الفاتورة غير مرتبط بيوم العمل الأصلي. لم يُسجل بيع جديد. راجع العملية السابقة ثم حدّث شاشة البيع.',
    en:'This invoice is not bound to its original workday. No new sale was posted. Review the previous attempt, then reload the POS.',
  },
  FISCAL_ONLINE_RELOAD_WORKDAY:{
    ar:'انتهى يوم العمل الذي بدأت عليه الفاتورة. لم يُسجل بيع جديد؛ راجع المحاولة السابقة ثم حدّث الشاشة.',
    en:'The original business day ended. No new sale was posted; review the previous attempt, then reload the POS.',
  },
  FISCAL_ONLINE_ORIGINAL_ATTEMPT_REQUIRED:{
    ar:'تغيرت بيانات المحاولة الأصلية. راجع الفاتورة قبل إنشاء محاولة جديدة.',
    en:'The original attempt has changed. Review the invoice before starting a new attempt.',
  },
  FISCAL_ONLINE_NUMBER_CONFLICT:{
    ar:'رقم الفاتورة مستخدم بالفعل في هذا الفرع. لم يُسجل بيع جديد؛ اطلب رقمًا جديدًا قبل التحصيل.',
    en:'This invoice number is already used in the selected branch. No new sale was posted; request a new number before payment.',
  },
  FISCAL_ONLINE_BOUNDARY_BUSY:{
    ar:'يُراجع النظام حد يوم العمل الآن. حاول مرة أخرى بنفس الفاتورة؛ لم يتم تأكيد البيع.',
    en:'The business-day boundary is busy. Retry the same invoice; the sale was not confirmed.',
  },

  STAFF_ONLY_PRODUCT_ACTIVE_ORDER: {
    ar: "الصنف موجود في طلب عادي مفتوح أو معلق. أكمل الطلب أو أزل الصنف منه قبل تخصيصه للموظفين.",
    en: "This product is in an open or held regular order. Complete that order or remove the product before marking it employees-only.",
  },
  INVALID_PRODUCT_TYPE: {
    ar: "نوع المنتج غير صالح. اختر منتجًا بمكونات أو بدون مكونات.",
    en: "Invalid product type. Choose a product with or without ingredients.",
  },
  CATEGORY_NOT_FOUND: {
    ar: "الفئة المحددة غير موجودة. حدّث قائمة الفئات واختر فئة متاحة.",
    en: "The selected category no longer exists. Reload categories and choose an available category.",
  },
  INVALID_UNITS: {
    ar: "وحدات المنتج غير صحيحة. راجع الوحدات ومعاملات التحويل قبل الحفظ.",
    en: "Product units are invalid. Review units and conversion factors before saving.",
  },
  INVALID_UNIT_LINK: {
    ar: "ربط وحدات المنتج غير صحيح. راجع الوحدة ومعامل التحويل.",
    en: "The product unit link is invalid. Check the unit and conversion factor.",
  },
  NO_BASE_UNIT: {
    ar: "لم تحدد وحدة أساسية للمنتج. اختر الوحدة الأساسية قبل الحفظ.",
    en: "The product has no base unit. Select a base unit before saving.",
  },
  UNIT_NOT_FOUND: {
    ar: "الوحدة المحددة غير موجودة. حدّث قائمة الوحدات واختر وحدة متاحة.",
    en: "The selected unit no longer exists. Reload units and choose an available unit.",
  },
  DUPLICATE_UNIT_LINK: {
    ar: "تم اختيار الوحدة أكثر من مرة. احذف الربط المكرر ثم احفظ.",
    en: "A unit is selected more than once. Remove the duplicate unit link before saving.",
  },
  DUPLICATE_ROW: {
    ar: "توجد بيانات مكررة. راجع اسم المنتج أو الكود أو الوحدات قبل الحفظ.",
    en: "Duplicate data exists. Review the product name, code or units before saving.",
  },
  REFERENCED_ROW_MISSING: {
    ar: "إحدى البيانات المرتبطة لم تعد موجودة. حدّث الصفحة وأعد اختيار الفئة والوحدات والفرع.",
    en: "A linked record no longer exists. Reload the page and reselect the category, units and branch.",
  },
  USER_NOT_FOUND: {
    ar: "حساب المستخدم غير موجود. سجّل الدخول مجددًا أو اطلب مراجعة حسابك من المسؤول.",
    en: "The user account could not be found. Sign in again or ask an administrator to review your account.",
  },
  INVALID_INPUT: {
    ar: "إحدى البيانات المدخلة غير صحيحة أو ناقصة. راجع الحقول المطلوبة قبل الحفظ.",
    en: "An input is missing or invalid. Check required fields before saving.",
  },
  USER_BRANCH_MISMATCH: {
    ar: "يوجد مستخدم غير نشط أو غير مسموح له بالفرع المحدد. أعد فتح تعيينات المحطة واختر المستخدمين المتاحين ثم احفظ.",
    en: "A user is inactive or no longer has branch access. Reopen station assignments, select available users, then save.",
  },
  CATEGORY_BRANCH_MISMATCH: {
    ar: "إحدى الفئات لا تتبع الفرع المحدد. أعد فتح التعيينات واختر فئات الفرع نفسه.",
    en: "A category does not belong to the selected branch. Reopen assignments and choose categories in this branch.",
  },
  STATION_BRANCH_MISMATCH: {
    ar: "المحطة غير نشطة أو لا تتبع الفرع المحدد. راجع الفرع وحالة المحطة قبل الحفظ.",
    en: "The station is inactive or outside the selected branch. Check the branch and station status before saving.",
  },
  ASSIGNMENTS_LOAD_FAILED: {
    ar: "تعذر تحميل تعيينات محطات المطبخ. تأكد من اختيار الفرع وأعد فتح الصفحة؛ إذا تكرر الخطأ أبلغ المسؤول باسم الفرع.",
    en: "Kitchen assignments could not be loaded. Check the branch and reopen the page; if it persists, report the branch to an administrator.",
  },
  EDITOR_CONTEXT_LOAD_FAILED: {
    ar: "تعذر تحميل المستخدمين والفئات المتاحة للمحطة. أعد فتح نافذة التعيينات قبل تعديلها.",
    en: "Available users and categories could not be loaded. Reopen the assignments dialog before editing.",
  },
  ASSIGNMENT_SAVE_FAILED: {
    ar: "تعذر تأكيد حفظ تعيينات المحطة. أعد فتح التعيينات للتحقق مما تم حفظه قبل إعادة المحاولة.",
    en: "Station assignment saving could not be confirmed. Reopen assignments to check what was saved before retrying.",
  },
  BUSINESS_DAY_NOT_FINISHED: {
    ar: "لم يحن موعد إغلاق يوم العمل حسب إعدادات الفرع. راجع تاريخ اليومية وموعد الإغلاق التلقائي؛ لا تغلق الوردية لتقديم الموعد.",
    en: "The configured business-day cutoff has not arrived. Check the business date and automatic closing time; do not close the shift to force it.",
  },
  STAFF_ONLY_PRODUCT: {
    ar: "هذا الصنف مخصص للموظفين فقط. اختر طلب الموظفين أو استبدل الصنف بصنف عادي.",
    en: "This product is for employees only. Select an employee order or replace it with a regular product.",
  },
  MAIN_TREASURY_PAYMENT_PERMISSION_REQUIRED: {
    ar: 'لا تملك صلاحية «السداد من الخزنة الرئيسية». اختر مصدرًا مسموحًا أو راجع المسؤول.',
    en: 'You do not have Pay from Main Treasury permission. Choose an authorized source or contact an administrator.',
  },
  INSUFFICIENT_TREASURY_BALANCE: {
    ar: 'رصيد مصدر السداد لا يكفي للمبلغ المطلوب. لم تُعتمد العملية. راجع الرصيد المحدّث أو اختر مصدرًا آخر مسموحًا.',
    en: 'The funding account balance is insufficient. The operation was rejected. Review the updated balance or choose another authorized source.',
  },
  PAYMENT_EXCEEDS_INVOICE: {
    ar: 'المبلغ أكبر من المتبقي على الفاتورة المختارة. عدّل المبلغ أو اختر السداد على جميع الفواتير.',
    en: 'The amount exceeds the selected invoice balance. Adjust it or choose all invoices.',
  },
  PAYMENT_EXCEEDS_AR: {
    ar: 'المبلغ أكبر من إجمالي المستحق على العميل. راجع المبلغ وكشف الحساب المحدّث.',
    en: 'The amount exceeds the customer balance. Review the amount and updated statement.',
  },
  SALE_NOT_FOUND: {
    ar: 'الفاتورة المختارة غير متاحة لهذا العميل والفرع. أعد تحميل الفواتير قبل السداد.',
    en: 'The selected invoice is unavailable for this customer and branch. Reload invoices before paying.',
  },
  INVALID_AMOUNT: {
    ar: 'أدخل مبلغًا صحيحًا أكبر من صفر.',
    en: 'Enter a valid amount greater than zero.',
  },
  PAYMENT_EXCEEDS_AP: {
    ar: 'المبلغ أكبر من إجمالي المستحق للمورد. راجع المبلغ والمديونية المحدّثة.',
    en: 'The amount exceeds the supplier balance. Review the amount and updated outstanding balance.',
  },
  FINANCE_INVOICES_UNAVAILABLE: {
    ar: 'تعذر تحميل الفواتير المستحقة. أعد فتح نافذة السداد لتحميلها؛ لم تُعرض قائمة ناقصة.',
    en: 'Outstanding invoices could not be loaded. Reopen the payment dialog to reload; no incomplete list was shown.',
  },
  FINANCE_INVOICE_LIMIT: {
    ar: 'تاريخ هذا الحساب يتجاوز حد القراءة الآمنة. لم تُعرض قائمة فواتير جزئية؛ راجع كشف الحساب مع المسؤول.',
    en: 'This account history exceeds the safe read limit. No partial invoice list was shown; review the statement with an administrator.',
  },
  FINANCE_RESULT_UNCONFIRMED: {
    ar: 'تعذر تأكيد نتيجة العملية بسبب مشكلة اتصال. راجع سجل المدفوعات أو التحويلات قبل إعادة المحاولة لتجنب تكرارها.',
    en: 'The operation outcome could not be confirmed. Review payment or transfer history before retrying to avoid duplication.',
  },
  FINANCE_BALANCE_UNAVAILABLE: {
    ar: 'تعذر تحميل رصيد الخزينة. أعد تحميل البيانات قبل السداد؛ الرصيد غير معروف وليس صفرًا.',
    en: 'The treasury balance could not be loaded. Reload before paying; the balance is unknown, not zero.',
  },
  KITCHEN_WAREHOUSE_MISMATCH: {
    ar: 'تغيّر مخزن الطلب. لم يتم التحصيل؛ راجع المعاينة المحدّثة ثم أكّد مرة أخرى. لا تغيّر المخزن يدويًا.',
    en: 'The order warehouse changed. Payment was not taken; review the refreshed preview and confirm again. Do not switch warehouses manually.',
  },
  REPORT_SOURCE_LIMIT: {
    ar: 'حجم التقرير يتجاوز حد القراءة الآمنة. قلّل الفترة أو حدّد الفرع والفلاتر؛ لم تُعرض نتائج جزئية.',
    en: 'The report exceeds the safe read limit. Narrow the period, branch or filters; partial results are not displayed.',
  },
  EMPTY_KDS_ADMIN_REQUIRED: {
    ar: 'إنهاء الطلب الملغي الخالي من الأصناف يحتاج صلاحية إدارة الإعدادات وتحديث المطبخ.',
    en: 'Finishing an empty voided order requires settings management and kitchen update permissions.',
  },
  EMPTY_KDS_ORDER_NOT_FINAL: {
    ar: 'هذا الطلب غير مغلق أو لا يوجد به إلغاء مسجل. راجع الطلب في شاشة البيع أولًا.',
    en: 'This order is not closed or has no recorded void. Review it in POS first.',
  },
  EMPTY_KDS_ORDER_HAS_ITEMS: {
    ar: 'ما زالت هناك أصناف أو إرسالات مرتبطة بالطلب. لا يمكن إنهاؤه كطلب خالٍ من الأصناف.',
    en: 'This order still has items or kitchen sends and cannot be finished as an empty order.',
  },
  KDS_STATION_ACCESS_DENIED: {
    ar: 'لا يمكنك تغيير حالة هذا الطلب لأنه خارج نطاق محطات المطبخ المرتبطة بحسابك. راجع إسناد المحطات مع المسؤول.',
    en: 'You cannot change this order status because it is outside your assigned kitchen stations. Ask an administrator to review station assignments.',
  },
  AUTH_REQUIRED: {
    ar: 'انتهت جلسة الدخول أو لم يتم تسجيل الدخول. سجّل الدخول مرة أخرى ثم حاول.',
    en: 'Your session is missing or expired. Sign in again and retry.',
  },
  WORK_AUTHORIZATION_REQUIRED: {
    ar: 'تم إيقاف تصريح العمل لهذا الفرع. انتظر موافقة المسؤول قبل متابعة العمل.',
    en: 'Work authorization for this branch is not active. Wait for an authorized reviewer before continuing.',
  },
  PERMISSION_DENIED: {
    ar: 'لا تملك الصلاحية المطلوبة لتنفيذ هذه العملية.',
    en: 'You do not have the required permission for this action.',
  },
  TARGET_OUT_OF_SCOPE: {
    ar: 'لا يمكنك إدارة هذا السجل لأنه يتبع فرعًا خارج الفروع المسموح لك بها.',
    en: 'You cannot manage this record because it belongs to a branch outside your allowed scope.',
  },
  BRANCH_ACCESS_DENIED: {
    ar: 'هذا الفرع غير موجود ضمن الفروع المسموح لك بإدارتها.',
    en: 'This branch is outside the branches you are allowed to manage.',
  },
  ROLE_NOT_ASSIGNABLE: {
    ar: 'لا يمكن تعيين هذا الدور في الفرع المحدد. اختر دورًا صالحًا لهذا الفرع.',
    en: 'This role cannot be assigned in the selected branch. Choose a role valid for that branch.',
  },
  UNKNOWN_ROLE: {
    ar: 'الدور المحدد غير موجود أو غير نشط.',
    en: 'The selected role does not exist or is inactive.',
  },
  EMAIL_TAKEN: {
    ar: 'البريد الإلكتروني مستخدم بالفعل لمستخدم آخر.',
    en: 'This email address is already used by another user.',
  },
  USERNAME_TAKEN: {
    ar: 'اسم المستخدم مستخدم بالفعل. اختر اسمًا مختلفًا.',
    en: 'This username is already in use. Choose a different one.',
  },
  EMAIL_REQUIRED: {
    ar: 'أدخل البريد الإلكتروني أولًا.',
    en: 'Enter an email address first.',
  },
  USER_CREATION_DISABLED: {
    ar: 'إنشاء مستخدمين جدد متوقف حاليًا من إعدادات النظام.',
    en: 'Creating new users is currently disabled in system settings.',
  },
  LAST_ADMIN: {
    ar: 'لا يمكن حذف أو تعطيل آخر Super Admin في النظام.',
    en: 'The last Super Admin cannot be deleted or disabled.',
  },
  AT_LEAST_ONE_BRANCH: {
    ar: 'يجب اختيار فرع واحد على الأقل للمستخدم.',
    en: 'Select at least one branch for the user.',
  },
  WAREHOUSE_BRANCH_MISMATCH: {
    ar: 'المستودع المحدد لا يتبع الفرع المختار. اختر مستودعًا من نفس الفرع.',
    en: 'The selected warehouse does not belong to the selected branch.',
  },
  SUPPLIER_BRANCH_MISMATCH: {
    ar: 'المورد المحدد لا يتبع الفرع المختار. اختر موردًا من نفس الفرع.',
    en: 'The selected supplier does not belong to the selected branch.',
  },
  PURCHASE_BRANCH_REQUIRED: {
    ar: 'يجب تحديد الفرع قبل حفظ فاتورة المشتريات.',
    en: 'Select a branch before saving the purchase invoice.',
  },
  INSUFFICIENT_STOCK: {
    ar: 'الكمية المطلوبة غير متاحة في المخزون الحالي.',
    en: 'The requested quantity is not available in current stock.',
  },
  MANAGER_APPROVAL_REQUIRED: {
    ar: 'هذه العملية تحتاج موافقة مدير. تم إيقاف التنفيذ حتى تتم الموافقة.',
    en: 'This action requires manager approval. Execution is paused until approval.',
  },
  APPROVAL_REQUIRED: {
    ar: 'هذه العملية تحتاج موافقة قبل تنفيذها.',
    en: 'This action requires approval before it can be completed.',
  },
  SHIFT_NOT_OPEN: {
    ar: 'لا يوجد شفت مفتوح لهذا المستخدم أو المحطة. افتح الشفت أولًا.',
    en: 'There is no open shift for this user or station. Open a shift first.',
  },
  NO_OPEN_SHIFT: {
    ar: 'لا يوجد شفت مفتوح حاليًا.',
    en: 'There is no open shift right now.',
  },
  SHIFT_ALREADY_CLOSED: {
    ar: 'هذا الشفت مغلق بالفعل ولا يمكن تنفيذ العملية عليه.',
    en: 'This shift is already closed.',
  },
  OPEN_ORDERS_EXIST: {
    ar: 'لا يمكن الإغلاق لأن هناك طلبات مفتوحة. أغلق أو عالج الطلبات أولًا.',
    en: 'Closing is blocked because there are open orders. Resolve them first.',
  },
  SENT_ITEM_APPROVAL_REQUIRED: {
    ar: 'هذا الصنف أُرسل للمطبخ بالفعل، وتعديله يحتاج مسار الموافقة.',
    en: 'This item was already sent to kitchen and changing it requires approval.',
  },
  SENT_ITEM_CHANGE_REQUIRES_VOID: {
    ar: 'هذا الصنف أُرسل للمطبخ بالفعل. استخدم إلغاء الصنف (Void) بدل تعديل الكمية مباشرة.',
    en: 'This item was already sent to kitchen. Use Void instead of changing the sent quantity directly.',
  },
  SENT_ITEM_VOID_INCOMPLETE: {
    ar: 'تعذر إكمال إلغاء الصنف المرسل. حدّث الطلب وحاول مرة أخرى.',
    en: 'The sent-item void could not be completed. Refresh the order and retry.',
  },
  PAID_ITEM_REFUND_REQUIRED: {
    ar: 'لا يمكن عمل Void لصنف تم تحصيله بالفعل. استخدم المرتجع (Refund) لعكس العملية المالية.',
    en: 'This item has already been settled. Use Refund to reverse the financial sale.',
  },
  ORDER_OPERATOR_REQUIRED: {
    ar: 'الطلب مسجل على مستخدم آخر، والإجراء الحالي غير مسموح بصلاحياتك على هذا الطلب. استخدم الإجراء المخصص أو اطلب الصلاحية المناسبة.',
    en: 'This order belongs to another operator, and your current permission does not allow this action. Use the dedicated action or request the appropriate permission.',
  },
  SENT_ITEM_NOT_FOUND: {
    ar: 'تعذر العثور على الصنف المرسل داخل الطلب. حدّث الطلب ثم حاول مرة أخرى.',
    en: 'The sent kitchen item could not be found in this order. Refresh and retry.',
  },
  VOID_QUANTITY_EXCEEDS_SENT: {
    ar: 'كمية الإلغاء أكبر من الكمية المتاحة للصنف المرسل.',
    en: 'The void quantity exceeds the available sent quantity.',
  },
  KITCHEN_EVENT_OVERAGE_REPAIR_FAILED: {
    ar: 'تعذر مزامنة سجل إرسال المطبخ مع المخزون. حدّث الطلب وحاول مرة أخرى.',
    en: 'Kitchen dispatch and inventory could not be reconciled. Refresh and retry.',
  },
  ITEM_ALREADY_SENT: {
    ar: 'لا يمكن تنفيذ هذه العملية لأن الصنف أُرسل للمطبخ بالفعل.',
    en: 'This action cannot be completed because the item was already sent to kitchen.',
  },
  REASON_REQUIRED: {
    ar: 'اكتب سبب الإلغاء أو التعديل قبل تنفيذ العملية.',
    en: 'Enter a reason before completing this cancellation or change.',
  },
  SENT_ORDER_CANCEL_REQUIRES_CONTROLLED_VOID: {
    ar: 'الطلب يحتوي أصنافًا أُرسلت للمطبخ. ألغِ الأصناف المرسلة من خلال إلغاء الصنف (Void) أولًا ثم ألغِ الطلب.',
    en: 'This order contains items already sent to kitchen. Void the sent items first, then cancel the order.',
  },
  TARGET_ORDER_OPERATOR_REQUIRED: {
    ar: 'الطلب الموجود على الطاولة الهدف مسجل على مستخدم آخر ولا تسمح صلاحياتك الحالية بتعديله.',
    en: 'The target table order belongs to another operator and your current permissions do not allow changing it.',
  },
  TARGET_ORDER_NOT_FOUND: {
    ar: 'تعذر العثور على الطلب الهدف. حدّث شاشة الطاولات ثم حاول مرة أخرى.',
    en: 'The target order could not be found. Refresh the tables screen and retry.',
  },
  CROSS_BRANCH_ORDER_ITEM_MOVE: {
    ar: 'لا يمكن نقل صنف طلب بين فرعين مختلفين.',
    en: 'An order item cannot be moved between different branches.',
  },
  ORDER_TRANSFER_RPC_REQUIRED: {
    ar: 'يجب تنفيذ نقل الطلب من زر النقل المخصص بدل تعديل المستخدم أو الطاولة مباشرة.',
    en: 'Use the dedicated transfer action instead of changing the order operator or table directly.',
  },
  POS_ADMIN_PERMISSION_REQUIRED: {
    ar: 'هذه العملية تحتاج صلاحية إدارة طلبات المستخدمين الآخرين.',
    en: 'This action requires permission to manage other operators’ POS orders.',
  },
  TRANSACTION_FAILED: {
    ar: 'تعذر إكمال العملية بالكامل، ولم يتم اعتماد تغيير جزئي. حدّث الطلب ثم حاول مرة أخرى.',
    en: 'The transaction could not be completed and no partial change was committed. Refresh the order and retry.',
  },
  TRANSFER_PAID_ORDER_REQUIRES_SETTLEMENT: {
    ar: 'لا يمكن نقل الكميات من أو إلى طلب تم تحصيل جزء منه. استخدم طاولة بطلب غير محصّل للحفاظ على حساب الفاتورة.',
    en: 'Quantity transfer requires unpaid source and destination orders. Partly paid orders retain their existing invoice allocation.',
  },
  TRANSFER_SOURCE_CHANGED: {
    ar: 'تغيّر الصنف بعد فتح النقل. أغلق النافذة وراجع الكمية ثم أعد الاختيار.',
    en: 'This line changed. Close this dialog, review its quantity and select it again.',
  },
  TRANSFER_QUANTITY_UNAVAILABLE: {
    ar: 'الكمية المطلوبة غير متاحة للنقل أو تم تحصيل جزء منها. راجع الطلب.',
    en: 'The quantity is unavailable or partly paid. Review the order.',
  },
  INVALID_TRANSFER_QUANTITY: {
    ar: 'حدد كمية أكبر من صفر ولا تتجاوز الكمية المتاحة، بحد أقصى أربع خانات عشرية.',
    en: 'Enter a positive available quantity with at most four decimal places.',
  },
  TRANSFER_BUSY: {
    ar: 'تجري عملية نقل أخرى الآن. انتظر لحظة ثم أعد المحاولة.',
    en: 'Another transfer is running. Wait a moment and retry.',
  },
  TRANSFER_OPERATION_CONFLICT: {
    ar: 'رقم العملية مرتبط بنقل سابق مختلف. حدّث الطلب وراجع النتيجة قبل إعادة النقل.',
    en: 'This operation number belongs to a different transfer. Refresh and review the result.',
  },
  PARTIAL_TRANSFER_DISABLED: {
    ar: 'نقل الكميات الجزئية متوقف مؤقتًا. لم يتم نقل أي كمية.',
    en: 'Quantity transfer is temporarily disabled. Nothing was moved.',
  },
  SAME_TABLE: {
    ar: 'لا يمكن النقل إلى نفس الطاولة الحالية.',
    en: 'The item is already on the selected table.',
  },
  TARGET_TABLE_NOT_FOUND: {
    ar: 'الطاولة الهدف غير موجودة أو لا تتبع الفرع الحالي.',
    en: 'The target table was not found or does not belong to the current branch.',
  },
  ORDER_ITEMS_REQUIRED: {
    ar: 'اختر صنفًا واحدًا على الأقل لنقله.',
    en: 'Select at least one item to transfer.',
  },
  MODIFIER_GROUP_HAS_OPEN_ORDERS: {
    ar: 'لا يمكن تعديل أو حذف مجموعة الإضافات لأنها مستخدمة في طلبات مفتوحة.',
    en: 'This modifier group cannot be changed or deleted while it is used by open orders.',
  },
  ROLE_IN_USE: {
    ar: 'لا يمكن حذف هذا الدور لأنه مستخدم بواسطة مستخدمين حاليين.',
    en: 'This role cannot be deleted because users are currently assigned to it.',
  },
  SYSTEM_ROLE: {
    ar: 'هذا دور أساسي في النظام ولا يمكن حذفه.',
    en: 'This is a system role and cannot be deleted.',
  },
  KITCHEN_STATION_NOT_CONFIGURED: {
    ar: 'تعذر إرسال الطلب: يوجد صنف بلا فئة مرتبطة بمحطة تجهيز فعّالة. اطلب من المسؤول مراجعة فئات أصناف الطلب وربطها بالمطبخ أو البار، ثم أعد الإرسال.',
    en: 'The order could not be sent: an item has no category linked to an active preparation station. Ask an administrator to check item categories and kitchen/bar routing before sending again.',
  },
  ORDER_CANCELLED: {
    ar: 'هذا الطلب ملغى بالفعل. ارجع إلى الطلبات الحالية؛ لا يمكن استئنافه أو تعديله.',
    en: 'This order has already been cancelled. Return to active orders; it cannot be resumed or edited.',
  },
  ORDER_LOAD_FAILED: {
    ar: 'تعذر تحميل بيانات الطلب. ارجع إلى الطلبات الحالية وأعد فتحه. إذا تكرر الخطأ أبلغ المسؤول بالرقم المرجعي.',
    en: 'Order details could not be loaded. Return to active orders and reopen it. If the error repeats, report the reference to an administrator.',
  },
  ORDER_NOT_FOUND: {
    ar: 'الطلب غير متاح في الشاشة الحالية. قد يكون منتهيًا أو خارج نطاق الوصول؛ ارجع إلى الطلبات الحالية.',
    en: 'The order is unavailable in this workspace. It may have ended or be outside your access; return to active orders.',
  },
  ORDER_NOT_EDITABLE: {
    ar: 'لا يمكن تعديل هذا الطلب في حالته الحالية.',
    en: 'This order cannot be edited in its current state.',
  },
  ORDER_CLOSED: {
    ar: 'هذا الطلب مغلق بالفعل ولا يقبل تعديلات جديدة.',
    en: 'This order is already closed and cannot be changed.',
  },
  TABLE_BUSY: {
    ar: 'الطاولة مستخدمة حاليًا بطلب نشط. افتح الطلب الحالي أو اختر طاولة أخرى.',
    en: 'This table already has an active order. Open it or choose another table.',
  },
  TABLE_NOT_FOUND: {
    ar: 'تعذر العثور على الطاولة. حدّث شاشة الطاولات ثم حاول مرة أخرى.',
    en: 'The table could not be found. Refresh the tables screen and retry.',
  },
  STAFF_ORDER_TABLE_FORBIDDEN: {
    ar: 'طلبات الالموظفين لا ترتبط بطاولة. اختر الالموظفين كطلب مباشر دون تحديد طاولة.',
    en: 'Staff orders cannot be linked to a table. Start Staff as a direct order without selecting a table.',
  },
  BRANCH_REQUIRED: {
    ar: 'اختر الفرع أولًا ثم أعد المحاولة.',
    en: 'Select a branch first, then retry.',
  },
  BRANCH_MISMATCH: {
    ar: 'البيانات المحددة لا تتبع الفرع الحالي.',
    en: 'The selected data does not belong to the current branch.',
  },
  TABLE_BRANCH_MISMATCH: {
    ar: 'الطاولة المحددة لا تتبع الفرع الحالي.',
    en: 'The selected table does not belong to the current branch.',
  },
  ORDER_NOT_FULLY_SENT: {
    ar: 'لا يمكن التحصيل أو طباعة الحساب قبل إرسال جميع الأصناف للمطبخ أو حذف غير المرسل.',
    en: 'Send all items to the kitchen or remove unsent items before payment or printing.',
  },
  NO_SENT_ITEMS_TO_SETTLE: {
    ar: 'لا توجد أصناف مرسلة للمطبخ جاهزة للتحصيل في هذا الطلب.',
    en: 'There are no sent kitchen items ready to settle on this order.',
  },
  EMPTY_CART: {
    ar: 'الطلب فارغ. أضف صنفًا واحدًا على الأقل قبل المتابعة.',
    en: 'The order is empty. Add at least one item before continuing.',
  },
  INVALID_PRODUCT: {
    ar: 'المنتج المحدد غير صالح أو لم يعد متاحًا.',
    en: 'The selected product is invalid or no longer available.',
  },
  INVALID_QUANTITY: {
    ar: 'الكمية المدخلة غير صحيحة. أدخل كمية أكبر من صفر.',
    en: 'The quantity is invalid. Enter a quantity greater than zero.',
  },
  PRODUCT_NOT_IN_BRANCH: {
    ar: 'هذا المنتج غير متاح في الفرع الحالي.',
    en: 'This product is not available in the current branch.',
  },
  RAW_MATERIAL_NOT_IN_BRANCH: {
    ar: 'إحدى خامات الوصفة غير مضافة إلى الفرع الحالي.',
    en: 'A recipe raw material is not assigned to the current branch.',
  },
  WAREHOUSE_NOT_IN_BRANCH: {
    ar: 'المستودع المحدد لا يتبع الفرع الحالي.',
    en: 'The selected warehouse does not belong to the current branch.',
  },
  FULL_PAYMENT_REQUIRED_FOR_SENT_ITEMS: {
    ar: 'الأصناف المرسلة للمطبخ تحتاج سداد قيمتها بالكامل قبل إكمال الطلب.',
    en: 'Sent kitchen items must be fully paid before completing the order.',
  },
  COMPLETION_REQUIRES_PAYMENT: {
    ar: 'لا يمكن إكمال الطلب قبل تسجيل الدفع المطلوب.',
    en: 'The order cannot be completed until the required payment is recorded.',
  },
  SAME_OPERATOR: {
    ar: 'المستخدم الهدف هو نفس المستخدم الحالي للطلب.',
    en: 'The target operator is already assigned to this order.',
  },
  SOURCE_OPERATOR_NOT_IN_BRANCH: {
    ar: 'مستخدم الطلب الحالي غير تابع للفرع المحدد.',
    en: 'The current order operator is not assigned to the selected branch.',
  },
  TARGET_USER_NOT_IN_BRANCH: {
    ar: 'المستخدم الهدف غير تابع للفرع المحدد.',
    en: 'The target user is not assigned to the selected branch.',
  },
  TARGET_USER_NOT_BRANCH_CAPTAIN: {
    ar: 'المستخدم الهدف غير مسموح له باستلام طلبات هذا الفرع.',
    en: 'The target user is not allowed to receive orders for this branch.',
  },
  INVALID_PAYLOAD: {
    ar: 'بيانات العملية غير مكتملة أو غير صحيحة. حدّث الشاشة ثم حاول مرة أخرى.',
    en: 'The action data is incomplete or invalid. Refresh and retry.',
  },
  IDEMPOTENCY_KEY_REQUIRED: {
    ar: 'تعذر تأكيد العملية بأمان. أعد المحاولة من الشاشة الحالية.',
    en: 'The action could not be safely confirmed. Retry from the current screen.',
  },
  POS_KDS_VIEW_REQUIRED: {
    ar: 'تحتاج صلاحية عرض شاشة المطبخ لرؤية هذه الصفحة.',
    en: 'You need kitchen display view permission to access this page.',
  },
  POS_KDS_UPDATE_REQUIRED: {
    ar: 'تحتاج صلاحية تحديث حالة المطبخ لتنفيذ هذا الإجراء.',
    en: 'You need kitchen status update permission for this action.',
  },
};

function currentLanguage(): ErrorLanguage {
  if (typeof document !== 'undefined' && document.documentElement.lang?.toLowerCase().startsWith('en')) return 'en';
  return 'ar';
}

function extractMessage(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input.trim();
  if (input instanceof Error) return input.message.trim();
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    const permission = typeof obj.permission === 'string' ? obj.permission.trim() : '';
    const error = typeof obj.error === 'string' ? obj.error.trim() : '';
    const code = typeof obj.code === 'string' ? obj.code.trim() : '';
    if (permission && /PERMISSION_DENIED/i.test(error || code)) {
      return `PERMISSION_DENIED:${permission}`;
    }
    if (error && error !== 'TRANSACTION_FAILED' && mappedCode(error)) return error;
    if (/^(57014|55P03|40P01|40001|23505|23503|23514|42501|42P01|42703)$/.test(code)) return `${code} ${typeof obj.message === 'string' ? obj.message : ''}`.trim();
    for (const key of ['detail', 'message', 'error', 'code']) {
      if (typeof obj[key] === 'string' && obj[key]) return String(obj[key]).trim();
    }
  }
  return String(input).trim();
}

function permissionLabel(code: string, lang: ErrorLanguage): string {
  return permissionLabels[code]?.[lang] || (lang === 'ar' ? 'الصلاحية اللازمة لهذا الإجراء' : 'the permission for this action');
}

function mappedCode(text: string): string | null {
  const upper = text.toUpperCase();
  // Match the most specific code first. This prevents APPROVAL_REQUIRED from
  // swallowing SENT_ITEM_APPROVAL_REQUIRED / MANAGER_APPROVAL_REQUIRED.
  const codes = Object.keys(messages).sort((a, b) => b.length - a.length);
  for (const code of codes) {
    if (new RegExp(`(^|[^A-Z0-9_])${code}($|[^A-Z0-9_])`).test(upper)) return code;
  }
  return null;
}

function looksTechnical(text: string): boolean {
  const lower = text.toLowerCase();
  return TECHNICAL_MARKERS.some((marker) => lower.includes(marker))
    || /\b(?:SQLSTATE|PGRST|PostgREST|PostgreSQL)\b/i.test(text)
    || /\b(?:23505|23503|23514|42501|42P01|42703)\b/i.test(text)
    || /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/.test(text)
    || /^[A-Z][A-Z0-9_]{2,}$/.test(text.trim());
}

export function userFacingErrorMessage(input: unknown, lang: ErrorLanguage = currentLanguage(), context: ErrorContext = {}): string {
  const text = extractMessage(input);
  if (!text) {
    return lang === 'ar'
      ? 'لم يصل سبب الخطأ من النظام. راجع حالة العملية في الشاشة الحالية قبل تكرارها، وإذا لم تتضح النتيجة أبلغ المسؤول باسم الشاشة والإجراء.'
      : 'The system did not provide a reason. Check the action status on the current screen before repeating it; if unclear, report the screen and action to an administrator.';
  }

  if (isDynamicImportError(text) || text === 'CHUNK_LOAD_ERROR') {
    return lang === 'ar'
      ? 'تعذر تحميل جزء من الشاشة. تحقق من الاتصال وحاول مجددًا. احفظ التعديلات قبل تحديث الصفحة.'
      : 'Part of the screen could not be loaded. Check your connection and retry. Save changes before refreshing the page.';
  }

  const assignPermission = text.match(/cannot assign role containing permission\s+([a-z0-9_.-]+)/i);
  if (assignPermission) {
    const permission = assignPermission[1];
    return lang === 'ar'
      ? `لا يمكنك تعيين هذا الدور لأنه يحتوي على صلاحية لا تملكها: ${permissionLabel(permission, lang)}. اطلب إضافة الصلاحية لك أو اختر دورًا بصلاحيات ضمن نطاقك.`
      : `You cannot assign this role because it contains a permission you do not have: ${permissionLabel(permission, lang)}. Ask for that permission or choose a role within your permissions.`;
  }

  const requiredPermission = text.match(/PERMISSION_DENIED:\s*([a-z0-9_.-]+)/i)
    || text.match(/permission\s+([a-z0-9_.-]+)\s+required/i);
  if (requiredPermission && requiredPermission[1].includes('.')) {
    const permission = requiredPermission[1];
    return lang === 'ar'
      ? `لا تملك الصلاحية المطلوبة لتنفيذ العملية: ${permissionLabel(permission, lang)}.`
      : `You do not have the required permission: ${permissionLabel(permission, lang)}.`;
  }

  if (/\bDAY_REPORT_RAW_COST_LOAD_FAILED\b/i.test(text)) {
    if (/\bINVALID_RANGE\b/i.test(text)) {
      return lang === 'ar'
        ? 'تعذر عرض تقرير اليومية: بداية فترة يوم العمل بعد نهايتها. لا تعدّل مبالغ الوردية؛ اطلب من مسؤول النظام مراجعة توقيت يوم العمل والإغلاق السابق.'
        : 'The daily report cannot be displayed: the business-day period starts after it ends. Do not change shift amounts; ask an administrator to review the business-day timing and previous close.';
    }
    return lang === 'ar'
      ? 'تعذر تحميل تكلفة الخامات في تقرير اليومية. أعد فتح التقرير؛ إذا تكرر الخطأ أبلغ المسؤول باسم الفرع وتاريخ اليومية والرقم المرجعي.'
      : 'Raw material costs could not be loaded for the daily report. Reopen the report; if the error persists, give the administrator the branch, business date and reference number.';
  }

  const code = mappedCode(text);
  if (code) return messages[code][lang];

  if (/row-level security|violates.*policy|42501/i.test(text)) {
    return lang === 'ar'
      ? 'لا تملك صلاحية الوصول إلى هذه البيانات في الفرع الحالي.'
      : 'You do not have permission to access this data in the current branch.';
  }
  if (/duplicate key|23505|already exists/i.test(text)) {
    return lang === 'ar'
      ? 'يوجد سجل بنفس البيانات بالفعل. راجع الاسم أو الكود أو الرقم ثم حاول مرة أخرى.'
      : 'A record with the same identifying data already exists. Check the name, code, or number and retry.';
  }
  if (/foreign key|23503|still referenced|is referenced by/i.test(text)) {
    return lang === 'ar'
      ? 'لا يمكن تنفيذ العملية لأن هذا السجل مرتبط ببيانات أخرى مستخدمة في النظام.'
      : 'This action cannot be completed because the record is linked to other data in the system.';
  }
  if (/check constraint|23514/i.test(text)) {
    return lang === 'ar'
      ? 'إحدى القيم المدخلة غير مسموح بها. راجع البيانات المطلوبة ثم حاول مرة أخرى.'
      : 'One of the entered values is not allowed. Review the required data and retry.';
  }
  if (context.operation === 'read' && /failed to fetch|fetch failed|networkerror|network request failed|connection/i.test(text)) {
    return lang === 'ar'
      ? 'تعذر تحميل البيانات لعدم الاتصال بالخادم. تحقق من اتصال الإنترنت ثم اضغط إعادة المحاولة.'
      : 'Data could not be loaded because the server could not be reached. Check your internet connection, then retry.';
  }
  if (/failed to fetch|fetch failed|networkerror|network request failed|connection/i.test(text)) {
    return lang === 'ar'
      ? 'تعذر الاتصال بالخادم. تحقق من الإنترنت وراجع حالة العملية قبل إعادة المحاولة لتجنب تكرارها.'
      : 'Could not reach the server. Check your connection and the operation state before retrying to avoid duplication.';
  }
  if (/jwt.*expired|token.*expired|session.*expired/i.test(text)) {
    return lang === 'ar'
      ? 'انتهت جلسة الدخول. سجّل الدخول مرة أخرى ثم أعد المحاولة.'
      : 'Your session has expired. Sign in again and retry.';
  }
  if (/55P03|40P01|40001|deadlock|lock timeout/i.test(text)) {
    return lang === 'ar'
      ? (context.operation === 'read' ? 'البيانات مشغولة بعملية أخرى. انتظر قليلًا ثم أعد تحميل التقرير.' : 'توجد عملية أخرى تعدّل البيانات الآن. راجع حالة العملية ثم حاول مجددًا.')
      : (context.operation === 'read' ? 'Another operation is using this data. Wait briefly, then reload the report.' : 'Another operation is changing this data. Check the operation state, then retry.');
  }
  if (/timeout|timed out|57014/i.test(text)) {
    return lang === 'ar'
      ? (context.operation === 'read' ? 'استغرق تحميل البيانات وقتًا أطول من المسموح. أعد المحاولة، وإذا تكرر التأخير أبلغ المسؤول باسم التقرير والفترة المختارة.' : 'تأخر رد الخادم ولم نتمكن من تأكيد نتيجة العملية. راجع حالة العملية قبل تكرارها، وإذا استمر التأخير أبلغ المسؤول بالرقم المرجعي.')
      : (context.operation === 'read' ? 'Loading data took longer than allowed. Retry; if the delay continues, give the report name and selected dates to an administrator.' : 'The server response was delayed and the outcome could not be confirmed. Check the operation state before repeating it; report persistent delays with the reference number.');
  }
  if (/invalid input syntax|invalid uuid|malformed/i.test(text)) {
    return lang === 'ar'
      ? 'إحدى القيم المدخلة غير صحيحة. راجع البيانات ثم حاول مرة أخرى.'
      : 'One of the entered values is invalid. Review the data and retry.';
  }
  if (/relation .* does not exist|column .* does not exist|42p01|42703/i.test(text)) {
    return lang === 'ar'
      ? 'يوجد عدم توافق في إعدادات النظام أو قاعدة البيانات. لم يتم تنفيذ العملية؛ تواصل مع مسؤول النظام.'
      : 'There is a system/database configuration mismatch. The action was not completed; contact the system administrator.';
  }

  if (ARABIC_RE.test(text) && !looksTechnical(text)) return text;
  if (lang === 'en' && !looksTechnical(text) && text.length <= 220) return text;

  if (context.operation === 'read') return lang === 'ar'
    ? 'تعذر تحميل البيانات بسبب مشكلة في النظام. أعد المحاولة، وإذا استمرت المشكلة أبلغ المسؤول باسم الشاشة والفترة المختارة.'
    : 'Data could not be loaded because of a system error. Retry; if it persists, report the screen name and selected dates to an administrator.';

  return lang === 'ar'
    ? 'لم يحدد الخادم سبب الخطأ في النظام ولم نتمكن من تأكيد النتيجة. راجع حالة العملية قبل تكرارها، وأبلغ المسؤول باسم الشاشة والإجراء والرقم المرجعي.'
    : 'The server did not identify the cause of the system error, and the result could not be confirmed. Check the operation before repeating it; report the screen, action and reference number to an administrator.';
}

/** User-visible classification only: no SQL, raw server detail or stack is rendered. */
export function userFacingErrorCategory(input: unknown, lang: ErrorLanguage = currentLanguage()): string {
  const text = extractMessage(input);
  let category: [string, string];
  if (/\bDAY_REPORT_RAW_COST_LOAD_FAILED\b/i.test(text)) category = ['تقرير اليومية', 'Daily report'];
  else if (/USER_BRANCH_MISMATCH|CATEGORY_BRANCH_MISMATCH|STATION_BRANCH_MISMATCH|ASSIGNMENTS_LOAD_FAILED|EDITOR_CONTEXT_LOAD_FAILED|ASSIGNMENT_SAVE_FAILED/i.test(text)) category = ['تعيينات محطات المطبخ', 'Kitchen station assignments'];
  else if (/BUSINESS_DAY_NOT_FINISHED/i.test(text)) category = ['إغلاق يوم العمل', 'Business-day close'];
  else if (/STAFF_ONLY_PRODUCT/i.test(text)) category = ['إتاحة الصنف', 'Product availability'];
  else if (/KITCHEN_STATION_NOT_CONFIGURED|WAREHOUSE.*MISMATCH|إعدادات|محطة تجهيز/i.test(text)) category = ['إعدادات التشغيل', 'Operation setup'];
  else if (/PERMISSION|AUTH_REQUIRED|DENIED|صلاحية|صلاحيات/i.test(text)) category = ['الصلاحيات', 'Permissions'];
  else if (/55P03|40P01|40001|deadlock|lock timeout/i.test(text)) category = ['البيانات مشغولة', 'Data busy'];
  else if (/timeout|timed out|57014|مهلة|تأخر رد|استغرق تحميل/i.test(text)) category = ['تأخر استجابة الخادم', 'Server response delayed'];
  else if (/network|fetch|connection|الاتصال/i.test(text)) category = ['تعذر الاتصال', 'Connection unavailable'];
  else if (/ORDER_(CLOSED|CANCELLED|NOT_FOUND|NOT_EDITABLE)|TABLE_BUSY|STALE_|TRANSFER_SOURCE_CHANGED|طلب.*(مغلق|ملغى|منتهي)/i.test(text)) category = ['حالة الطلب', 'Order status'];
  else if (/REQUIRED|INVALID|EMPTY|EXCEEDS|2350[35]|23514|أدخل|اختر|اكتب|يجب|لا يمكن إغلاق|تعذر إغلاق/i.test(text)) category = ['مراجعة البيانات', 'Check input'];
  else if (/TRANSACTION_FAILED|SQLSTATE|PGRST|postgres|constraint|syntax|relation|column|TypeError|ReferenceError|SyntaxError|RangeError/i.test(text) || !ARABIC_RE.test(text)) category = ['خطأ بالنظام', 'System error'];
  else category = ['تعذر تنفيذ الإجراء', 'Action unavailable'];
  return category[lang === 'ar' ? 0 : 1];
}
