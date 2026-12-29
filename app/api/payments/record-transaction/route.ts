import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { verifyClerkUser } from '@/lib/clerk-verify';
import sql from '@/lib/db';
import { computePaymentSplit } from '@/lib/paymentPolicy';
import { notifyOnce, NOTIFICATION_URLS, DOCTOR_PUSH_CHANNEL, PATIENT_PUSH_CHANNEL } from '@/lib/shared/notifications/inApp';
import { sendEmail } from '@/lib/shared/notifications/email';
import { recordConsultationWalletEntries } from '@/lib/wallet';

export async function POST(request: NextRequest) {
  try {
    const kindeUser = await verifyClerkUser();

    if (!kindeUser) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const {
      aid,
      did,
      common_payment_id,
      promo_code,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      payment_method,
      razorpay_response,
      status = 'paid',
      amount,
    } = body;

    if (!did || !aid || !razorpay_payment_id || !razorpay_order_id) {
      return NextResponse.json({ error: 'Missing required payment fields' }, { status: 400 });
    }

    // Get user's UID & name
    const [userData] = await sql`
      SELECT uid, name FROM users WHERE auth_id = ${kindeUser.id}
    `;

    if (!userData) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // Get patient ID
    const [patientData] = await sql`
      SELECT pid FROM patients WHERE uid = ${userData.uid}
    `;

    if (!patientData) {
      return NextResponse.json({ error: 'Patient record not found' }, { status: 404 });
    }

    const pid = patientData.pid;

    const [ownedAppointment] = await sql`
      SELECT aid FROM appointments WHERE aid = ${aid} AND pid = ${pid} LIMIT 1
    `;
    if (!ownedAppointment) {
      return NextResponse.json({ error: 'Appointment not found for this patient' }, { status: 403 });
    }

    const isMockOrder = String(razorpay_order_id).startsWith('order_mock_');
    if (isMockOrder && process.env.NODE_ENV === 'production') {
      return NextResponse.json({ error: 'Mock payment orders are disabled in production' }, { status: 400 });
    }

    const effectiveStatus = status === 'failed' ? 'failed' : status === 'pending' ? 'pending' : 'paid';
    if (effectiveStatus === 'paid' && !isMockOrder) {
      const cleanSecret = (process.env.RAZORPAY_KEY_SECRET || '').split(' ')[0].trim();
      if (!cleanSecret) {
        return NextResponse.json({ error: 'Payment gateway secret not configured' }, { status: 500 });
      }
      if (!razorpay_signature) {
        return NextResponse.json({ error: 'Missing payment signature' }, { status: 400 });
      }
      const expected = crypto
        .createHmac('sha256', cleanSecret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');
      const sigBuf = Buffer.from(String(razorpay_signature), 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return NextResponse.json({ error: 'Invalid payment signature' }, { status: 400 });
      }
    }

    // Idempotency guard for duplicate callbacks/retries.
    const [existing] = await sql`
      SELECT transaction_id, aid, pid, did, amount, status, common_payment_id, razorpay_order_id, razorpay_payment_id, created_at
      FROM finance_transactions
      WHERE razorpay_payment_id = ${razorpay_payment_id}
      LIMIT 1
    `;

    if (existing) {
      const linkedRows = await sql`
        SELECT transaction_id, aid, pid, did, amount, status, common_payment_id, razorpay_order_id, razorpay_payment_id, created_at
        FROM finance_transactions
        WHERE common_payment_id = ${existing.common_payment_id || razorpay_order_id}
        ORDER BY created_at ASC
      `;

      return NextResponse.json({
        success: true,
        transaction: existing,
        linked_transactions: linkedRows,
        message: 'Transaction already recorded',
      });
    }

    const [doctorData] = await sql`
      SELECT
        d.did,
        d.uid as doctor_uid,
        d.consultation_fee,
        u.name as doctor_name
      FROM doctors d
      LEFT JOIN users u ON u.uid = d.uid
      WHERE d.did = ${did}
    `;

    if (!doctorData) {
      return NextResponse.json({ error: 'Doctor not found' }, { status: 404 });
    }

    const baseFee = Number(doctorData.consultationFee || doctorData.consultation_fee || 0);

    const promoCodeInput = typeof promo_code === 'string' ? promo_code.trim().toUpperCase() : '';
    let couponDetails: { discountType: 'percentage' | 'fixed'; discountValue: number; couponSystemActive?: boolean } | undefined;

    // Fetch live settings and coupons dynamically
    let dbPlatformFee = 0;
    let couponSystemActive = true;

    try {
      const settings = await sql`
        SELECT key, value FROM global_settings WHERE key IN ('platform_fee', 'coupon_system_active')
      `;
      const feeSetting = settings.find(s => s.key === 'platform_fee');
      const couponSetting = settings.find(s => s.key === 'coupon_system_active');

      if (feeSetting) dbPlatformFee = Number(feeSetting.value);
      if (couponSetting) couponSystemActive = couponSetting.value === 'true';
    } catch (dbErr) {
      console.error('Failed to fetch platform fee/system activation in record-transaction:', dbErr);
    }

    if (promoCodeInput && couponSystemActive) {
      try {
        const [coupon] = await sql`
          SELECT code, discount_type, discount_value, is_active
          FROM coupons
          WHERE UPPER(code) = ${promoCodeInput}
        `;

        if (coupon && coupon.is_active) {
          couponDetails = {
            discountType: coupon.discount_type as 'percentage' | 'fixed',
            discountValue: Number(coupon.discount_value),
            couponSystemActive: true,
          };
        }
      } catch (couponErr) {
        console.error('Failed to resolve coupon during transaction recording:', couponErr);
      }
    }

    const pricing = computePaymentSplit(baseFee, new Date(), promoCodeInput, dbPlatformFee, couponDetails);
    const linkId = common_payment_id || razorpay_order_id;
    const nowIso = new Date().toISOString();
    const doctorNetAmount = Number(pricing.doctorNetAmount || 0);

    const transferStatus = status === 'paid' ? 'manual_pending' : 'pending';

    const consultationTx = await sql.begin(async (tx) => {
      const query = tx as unknown as typeof sql;
      const [row] = await query`
        INSERT INTO finance_transactions (
          aid, pid, did, transaction_type, amount, currency, status,
          razorpay_order_id, razorpay_payment_id, razorpay_signature,
          payment_method, razorpay_response, description,
          initiated_at, paid_at,
          common_payment_id, doctor_net_amount, platform_fee_applied, payout_fee_amount, transfer_status, final_net_amount
        )
        VALUES (
          ${aid}, ${pid}, ${did}, 'consultation', ${pricing.totalPayable}, 'INR', ${status},
          ${razorpay_order_id}, ${razorpay_payment_id}, ${razorpay_signature},
          ${payment_method || 'card'}, ${JSON.stringify(razorpay_response || {})},
          ${'Consultation payment for appointment ' + aid},
          ${nowIso},
          ${status === 'paid' ? nowIso : null},
          ${linkId}, ${doctorNetAmount}, ${pricing.platformFee}, ${0}, ${transferStatus}, ${doctorNetAmount}
        )
        RETURNING *
      `;

      if (status === 'paid' && row) {
        await recordConsultationWalletEntries(tx, {
          aid,
          did,
          pid,
          transactionId: row.transaction_id,
          doctorNetAmount,
          totalPayable: Number(pricing.totalPayable || 0),
        });
      }

      return row;
    });

    if (status === 'paid' || status === 'failed') {
      try {
        const doctorName = doctorData.doctor_name
          ? `Dr. ${String(doctorData.doctor_name).replace(/^Dr\.?\s+/i, '')}`
          : 'your doctor';
        const patientName = userData.name || 'A patient';
        const usedPromo = Boolean(pricing.promoCodeValid && promoCodeInput && pricing.promoDiscount > 0);
        const promoSuffix = usedPromo
          ? ` Promo code ${promoCodeInput} applied (saved INR ${Number(pricing.promoDiscount).toFixed(2)}).`
          : '';

        await notifyOnce({
          uid: userData.uid,
          title: status === 'paid' ? 'Payment Successful' : 'Payment Failed',
          body: status === 'paid'
            ? `INR ${Number(pricing.totalPayable || 0).toFixed(2)} paid for your consultation with ${doctorName}.${promoSuffix}`
            : `Your payment of INR ${Number(pricing.totalPayable || 0).toFixed(2)} for ${doctorName} could not be completed.`,
          type: 'payment',
          actionUrl: NOTIFICATION_URLS.appointments,
          eventKey: `payment:${razorpay_payment_id}:${status}`,
          pushChannelId: PATIENT_PUSH_CHANNEL,
          metadata: {
            transaction_id: consultationTx.transaction_id,
            razorpay_payment_id,
            appointment_id: aid,
            aid,
            doctor_name: doctorName,
            ...(usedPromo ? { promo_code: promoCodeInput, promo_discount: pricing.promoDiscount } : {}),
          },
        });

        if (status === 'paid' && usedPromo) {
          if (doctorData.doctor_uid) {
            await notifyOnce({
              uid: String(doctorData.doctor_uid),
              title: 'Promo Code Used on Booking',
              body: `${patientName} used promo code ${promoCodeInput} (-INR ${Number(pricing.promoDiscount).toFixed(2)}). Your consultation fee remains INR ${doctorNetAmount.toFixed(2)}.`,
              type: 'payment',
              actionUrl: '/dashboard',
              eventKey: `promo:${razorpay_payment_id}:doctor`,
              pushChannelId: DOCTOR_PUSH_CHANNEL,
              metadata: {
                appointment_id: aid,
                aid,
                promo_code: promoCodeInput,
                promo_discount: pricing.promoDiscount,
              },
            });
          }

          const adminEmails = (process.env.ADMIN_EMAILS || process.env.ADMIN_ALERT_EMAILS || '')
            .split(',')
            .map((e) => e.trim())
            .filter(Boolean);
          if (adminEmails.length > 0) {
            await Promise.allSettled(
              adminEmails.map((to) =>
                sendEmail({
                  to,
                  subject: `Promo Code ${promoCodeInput} Used — Appointment ${aid.slice(0, 8)}`,
                  html: `<p><strong>${patientName}</strong> used promo code <strong>${promoCodeInput}</strong> (-₹${Number(pricing.promoDiscount).toFixed(2)}) for an appointment with <strong>${doctorName}</strong>.</p><p>Total Paid: ₹${Number(pricing.totalPayable || 0).toFixed(2)} | Doctor Net: ₹${doctorNetAmount.toFixed(2)}</p>`,
                })
              )
            );
          }
        }
      } catch (notifErr) {
        console.error('Payment notification failed:', notifErr);
      }
    }

    return NextResponse.json({
      success: true,
      common_payment_id: linkId,
      transaction: consultationTx,
      pricing,
      message: 'Payment recorded. Doctor payout will be processed manually.',
    });
  } catch (error) {
    console.error('Transaction recording error:', error);
    return NextResponse.json({ error: 'Failed to record transaction' }, { status: 500 });
  }
}
