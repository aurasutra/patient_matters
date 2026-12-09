import { NextRequest, NextResponse } from 'next/server';
import sql from '@/lib/db';
import { requirePatient } from '@/lib/authz';
import { DOCTOR_PUSH_CHANNEL, notifyMany, NOTIFICATION_URLS, type CreateNotificationInput } from '@/lib/shared/notifications/inApp';

function normalizeTime(timeStr: any): string {
    if (!timeStr) return '10:00:00';
    const match = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!match) return String(timeStr).trim();
    let h = parseInt(match[1], 10);
    const m = match[2];
    const s = match[3] || '00';
    const p = match[4]?.toUpperCase();
    if (p === 'PM' && h < 12) h += 12;
    if (p === 'AM' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${m}:${s}`;
}

export async function POST(request: NextRequest) {
    const identity = await requirePatient();
    if (!identity.ok) return identity.response;

    try {
        const body = await request.json();
        const {
            did,
            scheduled_date,
            scheduled_time,
            mode,
            chief_complaint,
            symptoms = [],
            payment_id,
            payment_status = 'pending',
            payment_method = 'online',
            razorpay_order_id,
            razorpay_payment_id,
            consent_given_at,
            consent_ip,
        } = body;

        const missingFields = [];
        if (!did) missingFields.push('did');
        if (!scheduled_date) missingFields.push('scheduled_date');
        if (!scheduled_time) missingFields.push('scheduled_time');

        if (missingFields.length > 0) {
            return NextResponse.json({
                error: 'Missing required fields',
                missingFields,
            }, { status: 400 });
        }

        // Verify doctor is approved and active
        const [doctorData] = await sql`
            SELECT d.did, d.consultation_fee
            FROM doctors d
            JOIN users u ON u.uid = d.uid
            WHERE d.did = ${did}
              AND COALESCE(d.is_verified, false) = true
              AND COALESCE(d.verification_rejected, false) = false
              AND COALESCE(u.is_active, false) = true
              AND u.role = 'doctor'
        `;

        if (!doctorData) {
            return NextResponse.json({ error: 'Doctor not found' }, { status: 404 });
        }

        // Normalize mode: DB constraint only allows ('online', 'offline', 'in_person')
        const normalizedMode = (mode === 'clinic' || mode === 'in_person' || mode === 'offline')
            ? 'offline'
            : 'online';

        const normalizedPaymentMethod = String(payment_method || 'online').toLowerCase() === 'cash'
            ? 'cash'
            : 'online';

        if (normalizedPaymentMethod === 'cash' && normalizedMode !== 'offline') {
            return NextResponse.json({
                error: 'Cash payment is only available for in-clinic (offline) appointments.',
            }, { status: 400 });
        }

        // Normalize scheduled time to HH:MM:SS
        const normalizedTime = normalizeTime(scheduled_time);

        // Normalize symptoms
        const symptomsArray = Array.isArray(symptoms)
            ? symptoms.map(s => String(s).trim()).filter(Boolean)
            : [];

        const complaint = String(chief_complaint || 'General consultation').trim();
        const effectivePaymentId = normalizedPaymentMethod === 'cash' ? null : (payment_id || razorpay_payment_id || null);
        const effectivePaymentStatus = normalizedPaymentMethod === 'cash'
            ? 'pay_at_clinic'
            : (payment_status || (effectivePaymentId ? 'paid' : 'pending'));

        // Create appointment atomically; issue sequential token + live ETA for offline visits
        const appointment = await sql.begin(async (tx: any) => {
            let tokenNumber: number | null = null;
            let queuePosition: number | null = null;
            let estimatedWaitMinutes: number | null = null;
            let estimatedStartAt: string | null = null;
            const queueStatus = normalizedMode === 'offline' ? 'waiting' : null;

            if (normalizedMode === 'offline') {
                const [existingMax] = await tx`
                    SELECT COALESCE(MAX(token_number), 0)::int AS max_token
                    FROM appointments
                    WHERE did = ${did} AND scheduled_date = ${scheduled_date}::date
                `;
                const seedToken = Number(existingMax?.max_token || 0) + 1;

                const [qState] = await tx`
                    INSERT INTO doctor_queue_state (did, queue_date, last_issued_token)
                    VALUES (${did}, ${scheduled_date}::date, ${seedToken})
                    ON CONFLICT (did, queue_date)
                    DO UPDATE SET
                        last_issued_token = GREATEST(doctor_queue_state.last_issued_token + 1, ${seedToken}),
                        updated_at = NOW()
                    RETURNING last_issued_token, avg_consult_minutes
                `;

                tokenNumber = Number(qState.last_issued_token);
                const avgMins = Math.max(5, Number(qState.avg_consult_minutes || 15));

                const [aheadRow] = await tx`
                    SELECT COUNT(*)::int AS ahead
                    FROM appointments
                    WHERE did = ${did}
                      AND scheduled_date = ${scheduled_date}::date
                      AND mode = 'offline'
                      AND status NOT IN ('completed', 'cancelled')
                      AND COALESCE(queue_status, 'waiting') IN ('waiting', 'called')
                      AND token_number IS NOT NULL
                      AND token_number < ${tokenNumber}
                `;

                const aheadCount = Number(aheadRow?.ahead || 0);
                queuePosition = aheadCount + 1;
                estimatedWaitMinutes = aheadCount * avgMins;

                const slotIso = `${String(scheduled_date).slice(0, 10)}T${normalizedTime}+05:30`;
                const slotMs = new Date(slotIso).getTime();
                const baseMs = Number.isFinite(slotMs) ? Math.max(Date.now(), slotMs) : Date.now();
                estimatedStartAt = new Date(baseMs + estimatedWaitMinutes * 60_000).toISOString();
            }

            const [created] = await tx`
                INSERT INTO appointments (
                    pid, did, mode, status, scheduled_date, scheduled_time,
                    chief_complaint, symptoms, payment_id, payment_status,
                    payment_method, razorpay_payment_id, razorpay_order_id,
                    token_number, queue_position, queue_status,
                    estimated_wait_minutes, estimated_start_at,
                    consent_given_at, consent_ip
                )
                VALUES (
                    ${identity.data.pid}, ${did}, ${normalizedMode}, 'scheduled', ${scheduled_date}, ${normalizedTime},
                    ${complaint}, ${symptomsArray.length > 0 ? symptomsArray : null}, ${effectivePaymentId}, ${effectivePaymentStatus},
                    ${normalizedPaymentMethod}, ${effectivePaymentId}, ${razorpay_order_id || null},
                    ${tokenNumber}, ${queuePosition}, ${queueStatus},
                    ${estimatedWaitMinutes}, ${estimatedStartAt},
                    ${consent_given_at || null}, ${consent_ip || null}
                )
                RETURNING *
            `;

            if (normalizedPaymentMethod === 'cash' && created?.aid) {
                const feeAmount = Number(doctorData?.consultation_fee || 0);
                await tx`
                    INSERT INTO finance_transactions (
                        aid, pid, did, transaction_type, amount,
                        doctor_net_amount, final_net_amount, platform_fee_applied, payout_fee_amount,
                        currency, status, payment_method, description, initiated_at
                    )
                    VALUES (
                        ${created.aid}, ${identity.data.pid}, ${did}, 'consultation', ${feeAmount},
                        ${feeAmount}, ${feeAmount}, 0, 0,
                        'INR', 'pending', 'cash', 'In-clinic cash consultation (pay at clinic)', NOW()
                    )
                `;
            }

            return created;
        });

        // Fetch doctor's user id/profile and patient's name/profile to generate rich notifications with profile images
        try {
            const [doctorUser] = await sql`
                SELECT d.uid, u.name, u.profile_image_url 
                FROM doctors d 
                JOIN users u ON d.uid = u.uid 
                WHERE d.did = ${did}
                LIMIT 1
            `;
            const [patientUser] = await sql`
                SELECT u.name, u.profile_image_url 
                FROM patients p 
                JOIN users u ON p.uid = u.uid 
                WHERE p.pid = ${identity.data.pid}
                LIMIT 1
            `;
            const patientName = patientUser?.name || 'A patient';
            const doctorName = doctorUser?.name ? `Dr. ${doctorUser.name.replace(/^Dr\.?\s+/i, '')}` : 'your doctor';
            const visitType = normalizedMode === 'online' ? 'Online Video Consultation' : 'In-Clinic Visit';
            const tokenTag = appointment?.token_number ? ` (Token #${appointment.token_number})` : '';
            const cashTag = normalizedPaymentMethod === 'cash' ? ' · Pay cash at clinic' : '';

            const doctorProfileImg = doctorUser?.profile_image_url || null;
            const patientProfileImg = patientUser?.profile_image_url || null;

            const notificationInputs: CreateNotificationInput[] = [
                {
                    uid: identity.data.uid,
                    title: appointment?.token_number ? `Appointment Booked · Token #${appointment.token_number}` : 'Appointment Booked',
                    body: `Your ${visitType}${tokenTag} with ${doctorName} has been scheduled for ${scheduled_date} at ${scheduled_time}${cashTag}.`,
                    type: 'appointment' as const,
                    actionUrl: NOTIFICATION_URLS.appointments,
                    eventKey: `appointment:${appointment?.aid}:booked`,
                    metadata: {
                        image_url: doctorProfileImg,
                        avatar_url: doctorProfileImg,
                        doctor_name: doctorName,
                        did: did,
                        appointment_id: appointment?.aid,
                        aid: appointment?.aid,
                    },
                },
            ];

            if (doctorUser?.uid) {
                notificationInputs.push({
                    uid: doctorUser.uid,
                    title: 'New Appointment Booked',
                    body: `${patientName} has booked a ${visitType} on ${scheduled_date} at ${scheduled_time}.`,
                    type: 'appointment' as const,
                    actionUrl: NOTIFICATION_URLS.appointments,
                    eventKey: `appointment:${appointment?.aid}:booked`,
                    pushChannelId: DOCTOR_PUSH_CHANNEL,
                    metadata: {
                        image_url: patientProfileImg,
                        avatar_url: patientProfileImg,
                        patient_name: patientName,
                        pid: identity.data.pid,
                        appointment_id: appointment?.aid,
                        aid: appointment?.aid,
                    },
                });
            }

            await notifyMany(notificationInputs);
        } catch (notifErr) {
            console.error('Failed to dispatch in-app notifications:', notifErr);
        }

        return NextResponse.json({
            success: true,
            appointment,
            message: 'Appointment booked successfully!',
        });
    } catch (error: any) {
        console.error('Appointment creation error:', error);
        return NextResponse.json({ error: 'Failed to create appointment: ' + (error?.message || error), details: error }, { status: 500 });
    }
}
