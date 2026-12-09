import { describe, expect, it } from 'vitest';
import { userFacingErrorMessage, userFacingErrorCategory } from '../../src/lib/userFacingError';

describe('userFacingErrorMessage', () => {
  it('explains role assignment permission failures to Arabic users', () => {
    const msg = userFacingErrorMessage(
      'PERMISSION_DENIED: cannot assign role containing permission pos.payment.take',
      'ar',
    );
    expect(msg).toContain('لا يمكنك تعيين هذا الدور');
    expect(msg).toContain('تحصيل المدفوعات');
    expect(msg).not.toContain('pos.payment.take');
  });

  it('explains explicit required permissions', () => {
    expect(userFacingErrorMessage('PERMISSION_DENIED:users.create', 'ar'))
      .toContain('إنشاء المستخدمين');
  });
  it('keeps the permission name from structured RPC errors', () => {
    const msg = userFacingErrorMessage(
      { error: 'PERMISSION_DENIED', permission: 'pos.payment.take' },
      'ar',
    );
    expect(msg).toContain('تحصيل المدفوعات');
    expect(msg).not.toContain('pos.payment.take');
  });

  it('translates common POS/KDS operational codes instead of exposing raw codes', () => {
    expect(userFacingErrorMessage('POS_KDS_VIEW_REQUIRED', 'ar')).toContain('شاشة المطبخ');
    expect(userFacingErrorMessage('POS_KDS_UPDATE_REQUIRED', 'ar')).toContain('تحديث حالة المطبخ');
    expect(userFacingErrorMessage('TABLE_BUSY', 'ar')).toContain('الطاولة');
    expect(userFacingErrorMessage('ORDER_NOT_FOUND', 'ar')).toContain('الطلب');
    expect(userFacingErrorMessage('BRANCH_REQUIRED', 'ar')).toContain('الفرع');
    expect(userFacingErrorMessage('RAW_MATERIAL_NOT_IN_BRANCH', 'ar')).toContain('خامات');
  });


  it('prefers sent-item approval codes over the generic approval substring', () => {
    const msg = userFacingErrorMessage(
      'SENT_ITEM_APPROVAL_REQUIRED: use the controlled void path',
      'ar',
    );
    expect(msg).toContain('أُرسل للمطبخ');
    expect(msg).not.toBe('هذه العملية تحتاج موافقة قبل تنفيذها.');
  });

  it('explains branch scope errors', () => {
    expect(userFacingErrorMessage('TARGET_OUT_OF_SCOPE', 'ar')).toContain('فرع');
    expect(userFacingErrorMessage('BRANCH_ACCESS_DENIED', 'ar')).toContain('الفروع المسموح');
  });

  it('explains work authorization revocation without exposing a technical code', () => {
    const ar = userFacingErrorMessage('WORK_AUTHORIZATION_REQUIRED', 'ar');
    const en = userFacingErrorMessage('WORK_AUTHORIZATION_REQUIRED', 'en');
    expect(ar).toContain('تصريح العمل');
    expect(ar).toContain('موافقة المسؤول');
    expect(ar).not.toContain('WORK_AUTHORIZATION_REQUIRED');
    expect(en).toContain('Work authorization');
  });

  it('explains sent-item ownership void failures instead of showing a generic system error', () => {
    expect(userFacingErrorMessage('ORDER_OPERATOR_REQUIRED', 'ar')).toContain('مستخدم آخر');
    expect(userFacingErrorMessage('SENT_ITEM_NOT_FOUND', 'ar')).toContain('الصنف المرسل');
    expect(userFacingErrorMessage('VOID_QUANTITY_EXCEEDS_SENT', 'ar')).toContain('كمية الإلغاء');
  });

  it('explains transfer and controlled cancellation failures instead of falling back to the generic system error', () => {
    expect(userFacingErrorMessage('REASON_REQUIRED', 'ar')).toContain('سبب');
    expect(userFacingErrorMessage('SENT_ORDER_CANCEL_REQUIRES_CONTROLLED_VOID', 'ar')).toContain('Void');
    expect(userFacingErrorMessage('TARGET_ORDER_OPERATOR_REQUIRED', 'ar')).toContain('مستخدم آخر');
    expect(userFacingErrorMessage('TARGET_ORDER_NOT_FOUND', 'ar')).toContain('الطلب الهدف');
    expect(userFacingErrorMessage('CROSS_BRANCH_ORDER_ITEM_MOVE', 'ar')).toContain('فرعين');
    expect(userFacingErrorMessage('ORDER_TRANSFER_RPC_REQUIRED', 'ar')).toContain('زر النقل');
    expect(userFacingErrorMessage('TRANSACTION_FAILED', 'ar')).toContain('لم يتم اعتماد تغيير جزئي');
  });

  it('explains inventory and purchase relationship errors', () => {
    expect(userFacingErrorMessage('INSUFFICIENT_STOCK', 'ar')).toContain('المخزون');
    expect(userFacingErrorMessage('WAREHOUSE_BRANCH_MISMATCH', 'ar')).toContain('المستودع');
    expect(userFacingErrorMessage('SUPPLIER_BRANCH_MISMATCH', 'ar')).toContain('المورد');
  });

  it('explains common database constraint errors without exposing SQL', () => {
    const duplicate = userFacingErrorMessage(
      'duplicate key value violates unique constraint "users_username_key" (SQLSTATE 23505)',
      'ar',
    );
    expect(duplicate).toContain('سجل بنفس البيانات');
    expect(duplicate).not.toContain('SQLSTATE');

    const foreignKey = userFacingErrorMessage(
      'update or delete violates foreign key constraint (23503)',
      'ar',
    );
    expect(foreignKey).toContain('مرتبط ببيانات أخرى');
  });

  it('explains RLS and network errors', () => {
    expect(userFacingErrorMessage('new row violates row-level security policy', 'ar'))
      .toContain('صلاحية الوصول');
    expect(userFacingErrorMessage('Failed to fetch', 'ar')).toContain('الاتصال بالخادم');
  });

  it('preserves already-friendly Arabic messages', () => {
    const friendly = 'لا يمكن إغلاق الشفت قبل إنهاء الطلبات المفتوحة.';
    expect(userFacingErrorMessage(friendly, 'ar')).toBe(friendly);
  });

  it('returns a safe generic message for unknown technical errors', () => {
    const msg = userFacingErrorMessage('PostgREST PGRST999 internal parser failure', 'ar');
    expect(msg).toContain('خطأ في النظام');
    expect(msg).not.toContain('PGRST999');
  });
  it('does not expose unknown uppercase technical codes in English', () => {
    const msg = userFacingErrorMessage('SOME_NEW_INTERNAL_CODE', 'en');
    expect(msg).toContain('system error');
    expect(msg).not.toContain('SOME_NEW_INTERNAL_CODE');
  });

  it('keeps ownership errors action-neutral instead of demanding unrelated permissions', () => {
    const msg = userFacingErrorMessage('ORDER_OPERATOR_REQUIRED', 'ar');
    expect(msg).toContain('مستخدم آخر');
    expect(msg).toContain('الإجراء الحالي');
    expect(msg).not.toContain('إدارة ونقل');
  });


  it('provides English messages when the UI is English', () => {
    expect(userFacingErrorMessage('EMAIL_TAKEN', 'en')).toContain('already used');
    expect(userFacingErrorMessage('TARGET_OUT_OF_SCOPE', 'en')).toContain('branch');
  });
});

describe('operational error clarity', () => {
  it('explains an unconfigured preparation station in both languages', () => {
    expect(userFacingErrorMessage('KITCHEN_STATION_NOT_CONFIGURED', 'ar')).toContain('محطة تجهيز');
    expect(userFacingErrorMessage('KITCHEN_STATION_NOT_CONFIGURED', 'en')).toContain('preparation station');
    expect(userFacingErrorCategory('KITCHEN_STATION_NOT_CONFIGURED', 'ar')).toBe('إعدادات التشغيل');
  });
  it('retains a specific response code despite an unrelated human detail', () => {
    expect(userFacingErrorMessage({error:'ORDER_CANCELLED',detail:'not editable'}, 'ar')).toContain('ملغى');
  });
  it('unwraps an actionable transaction cause without leaking database details', () => {
    const error = {error:'TRANSACTION_FAILED',detail:'PERMISSION_DENIED:pos.order.transfer'};
    expect(userFacingErrorMessage(error, 'ar')).toContain('نقل الطلبات');
    expect(userFacingErrorCategory(error, 'en')).toBe('Permissions');
    const sql = userFacingErrorMessage({error:'TRANSACTION_FAILED',detail:'duplicate key value violates unique constraint "private_secret" (23505)'}, 'ar');
    expect(sql).toContain('سجل بنفس البيانات');
    expect(sql).not.toContain('private_secret');
  });
  it('does not promise a rollback or safe blind retry for unknown/network outcomes', () => {
    for (const error of ['MYSTERY_FAILURE', 'Failed to fetch', '57014 statement cancelled']) {
      const msg = userFacingErrorMessage(error, 'ar');
      expect(msg).not.toContain('لم يتم تنفيذ');
      expect(msg).not.toContain('لم يتم اعتماد');
      expect(msg).toContain('راجع حالة');
    }
  });
  it('does not match a known error as a substring of an unknown code', () => {
    expect(userFacingErrorMessage('NOT_ORDER_CLOSED_EXTRA', 'en')).not.toContain('already closed');
  });
});


describe('read failures and distinct error categories', () => {
  it('does not tell a report reader to check an order or blame the internet for a database timeout', () => {
    const error = { code: '57014', message: 'canceling statement due to statement timeout' };
    const message = userFacingErrorMessage(error, 'ar', { operation: 'read' });
    expect(message).toContain('تحميل البيانات');
    expect(message).not.toContain('راجع حالة');
    expect(message).not.toContain('الإنترنت');
    expect(message).not.toContain('57014');
    expect(userFacingErrorCategory(error, 'ar')).toBe('تأخر استجابة الخادم');
    expect(userFacingErrorCategory('55P03 lock timeout', 'ar')).toBe('البيانات مشغولة');
    expect(userFacingErrorCategory('Failed to fetch', 'ar')).toBe('تعذر الاتصال');
  });
  it('keeps validation and safe write-outcome guidance while hiding unknown permission codes', () => {
    expect(userFacingErrorMessage('INVALID_AMOUNT', 'ar', { operation: 'read' })).toContain('مبلغ');
    expect(userFacingErrorMessage('57014 timeout', 'ar')).toContain('راجع حالة العملية');
    expect(userFacingErrorMessage('PERMISSION_DENIED:private.internal', 'ar')).not.toContain('private.internal');
    expect(userFacingErrorMessage('Failed to fetch', 'en', { operation: 'read' })).toContain('Data could not be loaded');
  });
});


describe('daily report errors', () => {
  it('explains the invalid business-day period without blaming the cashier', () => {
    const error = 'DAY_REPORT_RAW_COST_LOAD_FAILED: INVALID_RANGE';
    const ar = userFacingErrorMessage(error, 'ar', { operation: 'read' });
    expect(ar).toContain('بداية فترة يوم العمل بعد نهايتها');
    expect(ar).toContain('لا تعدّل مبالغ الوردية');
    expect(ar).not.toContain('INVALID_RANGE');
    expect(userFacingErrorMessage(error, 'en')).toContain('starts after it ends');
    expect(userFacingErrorCategory(error, 'ar')).toBe('تقرير اليومية');
  });
  it('identifies a raw cost read failure and gives report-specific next steps', () => {
    const error = 'DAY_REPORT_RAW_COST_LOAD_FAILED: unrecognized cause';
    expect(userFacingErrorMessage(error, 'ar')).toContain('تكلفة الخامات');
    expect(userFacingErrorMessage(error, 'ar')).not.toContain('راجع حالة العملية');
  });
});

describe('actionable setup and business day errors', () => {
  it.each([
    ['USER_BRANCH_MISMATCH', 'غير نشط', 'inactive'],
    ['CATEGORY_BRANCH_MISMATCH', 'الفئات', 'category'],
    ['STATION_BRANCH_MISMATCH', 'المحطة', 'station'],
    ['ASSIGNMENTS_LOAD_FAILED', 'تعيينات', 'assignments'],
    ['EDITOR_CONTEXT_LOAD_FAILED', 'المستخدمين', 'users'],
    ['ASSIGNMENT_SAVE_FAILED', 'قبل إعادة المحاولة', 'before retrying'],
    ['BUSINESS_DAY_NOT_FINISHED', 'موعد إغلاق', 'cutoff'],
    ['STAFF_ONLY_PRODUCT', 'للموظفين فقط', 'employees only'],
    ['STAFF_ONLY_PRODUCT_ACTIVE_ORDER', 'طلب عادي مفتوح', 'open or held'],
    ['NO_BASE_UNIT', 'وحدة أساسية', 'base unit'],
    ['DUPLICATE_UNIT_LINK', 'المكرر', 'duplicate'],
  ])('explains %s in both languages without exposing the raw code', (code, ar, en) => {
    expect(userFacingErrorMessage({ error: code, detail: 'private database detail' }, 'ar')).toContain(ar);
    expect(userFacingErrorMessage({ error: code, detail: 'private database detail' }, 'en')).toContain(en);
    expect(userFacingErrorMessage(code, 'ar')).not.toContain(code);
  });
  it('classifies setup issues and admits unknown outcomes', () => {
    expect(userFacingErrorCategory('USER_BRANCH_MISMATCH', 'ar')).toBe('تعيينات محطات المطبخ');
    expect(userFacingErrorCategory('BUSINESS_DAY_NOT_FINISHED', 'en')).toBe('Business-day close');
    expect(userFacingErrorMessage('UNKNOWN_INTERNAL_FAILURE', 'ar')).toContain('لم يحدد');
    expect(userFacingErrorMessage('', 'ar')).toContain('راجع حالة العملية');
  });
});
