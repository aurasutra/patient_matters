import { NextRequest, NextResponse } from 'next/server';
import sql from '@/lib/db';
import { requirePatient } from '@/lib/authz';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(
    _request: NextRequest,
    context: { params: { aid: string } },
) {
    const auth = await requirePatient();
    if (!auth.ok) return auth.response;

    const aid = context.params?.aid;
    if (!aid) {
        return NextResponse.json({ error: 'Appointment ID required' }, { status: 400 });
    }

    try {
        const [row] = await sql`
            SELECT
                a.aid,
                a.pid,
                a.did,
                a.mode,
                a.status,
                a.scheduled_date,
                a.scheduled_time,
                a.token_number,
                a.queue_status,
                a.estimated_start_at,
                a.payment_method,
                a.payment_status,
                COALESCE(dqs.current_token, 0)::int AS now_serving_token,
                COALESCE(dqs.avg_consult_minutes, 15)::int AS avg_consult_minutes,
                COALESCE(dqs.is_paused, false) AS is_paused,
                CASE
                    WHEN a.mode = 'offline' AND a.token_number IS NOT NULL AND a.status NOT IN ('completed', 'cancelled')
                    THEN (
                        SELECT COUNT(*)::int
                        FROM appointments a2
                        WHERE a2.did = a.did
                          AND a2.scheduled_date = a.scheduled_date
                          AND a2.mode = 'offline'
                          AND a2.status NOT IN ('completed', 'cancelled')
                          AND COALESCE(a2.queue_status, 'waiting') IN ('waiting', 'called')
                          AND a2.token_number IS NOT NULL
                          AND a2.token_number < a.token_number
                    )
                    ELSE 0
                END AS patients_ahead
            FROM appointments a
            LEFT JOIN doctor_queue_state dqs
              ON dqs.did = a.did AND dqs.queue_date = a.scheduled_date
            WHERE a.aid = ${aid} AND a.pid = ${auth.data.pid}
            LIMIT 1
        `;

        if (!row) {
            return NextResponse.json({ error: 'Appointment not found' }, { status: 404 });
        }

        const ahead = Number(row.patients_ahead || 0);
        const avgMins = Math.max(5, Number(row.avg_consult_minutes || 15));
        const estimatedWaitMinutes = ahead * avgMins;

        return NextResponse.json({
            success: true,
            queue: {
                aid: row.aid,
                tokenNumber: row.token_number,
                queueStatus: row.queue_status || 'waiting',
                nowServingToken: Number(row.now_serving_token || 0),
                patientsAhead: ahead,
                estimatedWaitMinutes,
                estimatedStartAt: row.estimated_start_at,
                isPaused: Boolean(row.is_paused),
                paymentMethod: row.payment_method || 'online',
                paymentStatus: row.payment_status,
            },
        });
    } catch (error) {
        console.error('[patient queue GET] error:', error);
        return NextResponse.json({ error: 'Failed to load queue status' }, { status: 500 });
    }
}
