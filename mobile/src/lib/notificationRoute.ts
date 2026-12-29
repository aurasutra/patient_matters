import type { Href } from 'expo-router';

/**
 * Maps notification payloads (URLs or data types) to their matching patient mobile screens.
 */
export function toMobileNotificationHref(
  url?: string | null,
  data?: Record<string, any> | null,
): Href | null {
  const rawUrl = (typeof url === 'string' && url.trim())
    ? url.trim()
    : (typeof data?.url === 'string' && data.url.trim())
      ? data.url.trim()
      : (typeof data?.action_url === 'string' && data.action_url.trim())
        ? data.action_url.trim()
        : '';
  const type = String(data?.type || '').toLowerCase();
  const kind = String(data?.kind || '').toLowerCase();
  const event = String(data?.event || '').toLowerCase();

  // Chat deep links must win over generic type routing: mode-change requests
  // are `appointment` notifications whose confirmation UI lives in chat.
  const chatAidFromUrl = rawUrl.match(/\/chat\/([^/?#]+)/)?.[1] || null;
  if (chatAidFromUrl || kind === 'chat' || kind === 'mode_change_request' || type === 'chat') {
    const rawAid = chatAidFromUrl || data?.aid || data?.appointment_id || data?.appointmentId;
    if (rawAid) {
      let decodedAid = String(rawAid);
      try { decodedAid = decodeURIComponent(String(rawAid)); } catch {}
      return `/(dashboard)/chat/${encodeURIComponent(decodedAid)}` as Href;
    }
    return '/(dashboard)/notifications' as Href;
  }

  // Video-call payloads often carry type `appointment` and an `/dashboard/video-call/<aid>` URL.
  const videoAidFromUrl = rawUrl.match(/\/video-call\/([^/?#]+)/)?.[1] || null;
  const isCallSignal =
    type === 'video_call' ||
    kind === 'video_call' ||
    event === 'ringing' ||
    event === 'active' ||
    Boolean(videoAidFromUrl);
  if (isCallSignal) {
    const rawAid = videoAidFromUrl || data?.aid || data?.appointment_id || data?.appointmentId;
    if (rawAid) {
      let decodedAid = String(rawAid);
      try { decodedAid = decodeURIComponent(String(rawAid)); } catch {}
      return `/(dashboard)/video-call/${encodeURIComponent(decodedAid)}` as Href;
    }
    return '/(dashboard)/appointments' as Href;
  }

  if (type === 'prescription') {
    return '/(dashboard)/prescriptions' as Href;
  }

  if (type === 'medication' || type === 'dose') {
    return '/(dashboard)/medications' as Href;
  }

  if (type === 'payment' || type === 'wallet' || type === 'payout' || type === 'refund') {
    return '/(dashboard)/transactions' as Href;
  }

  if (!rawUrl) {
    if (type === 'appointment') return '/(dashboard)/appointments' as Href;
    return '/(dashboard)' as Href;
  }

  if (rawUrl === '/dashboard' || rawUrl === '/dashboard/' || rawUrl === '/') {
    return '/(dashboard)' as Href;
  }

  const withoutDashboard = rawUrl.startsWith('/dashboard')
    ? rawUrl.slice('/dashboard'.length)
    : rawUrl;

  const path = withoutDashboard.startsWith('/')
    ? withoutDashboard
    : `/${withoutDashboard}`;

  if (path === '/notifications' || path.startsWith('/notifications/')) {
    if (type === 'appointment' && (data?.aid || data?.appointment_id)) {
      return '/(dashboard)/appointments' as Href;
    }
    return '/(dashboard)/notifications' as Href;
  }

  if (path === '/appointments' || path.startsWith('/appointments/')) {
    return '/(dashboard)/appointments' as Href;
  }

  if (path === '/prescriptions' || path.startsWith('/prescriptions/')) {
    return '/(dashboard)/prescriptions' as Href;
  }

  if (path === '/medications' || path.startsWith('/medications/')) {
    return '/(dashboard)/medications' as Href;
  }

  if (
    path === '/finance' ||
    path.startsWith('/finance/') ||
    path === '/transactions' ||
    path.startsWith('/transactions/')
  ) {
    return '/(dashboard)/transactions' as Href;
  }

  if (path === '/profile' || path.startsWith('/profile/')) {
    return '/(dashboard)/profile' as Href;
  }

  const knownRoot = path.split('/').filter(Boolean)[0];
  const allowedRoots = new Set([
    'appointments',
    'book-appointment',
    'doctors',
    'find-doctors',
    'medications',
    'notifications',
    'prescriptions',
    'profile',
    'rate-doctor',
    'transactions',
  ]);
  if (knownRoot && allowedRoots.has(knownRoot)) {
    return `/(dashboard)${path}` as Href;
  }

  if (type === 'appointment') return '/(dashboard)/appointments' as Href;
  return '/(dashboard)' as Href;
}
