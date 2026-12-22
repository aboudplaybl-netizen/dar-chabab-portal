import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'authorization, apikey, x-client-info, content-type, x-supabase-api-version, x-supabase-client-platform, x-supabase-client-runtime, x-supabase-client-version',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function errorResponse(error: unknown) {
  const err = error as Error & { status?: number; code?: string };
  const message = err?.message || String(error);
  const status =
    err?.status ||
    (message.includes('Authentication') || message.includes('token') ? 401 : 500);
  console.error('[voice-call]', err);
  return jsonResponse({ error: message, code: err?.code || 'VOICE_CALL_ERROR' }, status);
}

function requireEnv(key: string): string {
  const value = Deno.env.get(key);
  if (!value) throw new Error(`Missing secret ${key}`);
  return value;
}

async function readBody(req: Request): Promise<Record<string, any>> {
  return await req.json().catch(() => ({}));
}

async function requireUser(req: Request) {
  const authHeader = req.headers.get('Authorization') || '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt) {
    throw Object.assign(new Error('Authentication required'), {
      status: 401,
      code: 'AUTH_REQUIRED',
    });
  }

  const url = requireEnv('SUPABASE_URL');
  const anonKey = requireEnv('SUPABASE_ANON_KEY');
  const serviceKey = requireEnv('SUPABASE_SERVICE_ROLE_KEY');

  const authClient = createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await authClient.auth.getUser(jwt);
  if (error || !data.user) {
    throw Object.assign(new Error(error?.message || 'Invalid access token'), {
      status: 401,
      code: 'INVALID_AUTH',
    });
  }

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return { user: data.user, admin };
}

function userDisplayName(user: any, requested?: unknown): string {
  const raw =
    (typeof requested === 'string' && requested.trim()) ||
    user?.user_metadata?.display_name ||
    user?.user_metadata?.full_name ||
    user?.email ||
    'مستخدم';
  return String(raw).slice(0, 80);
}

async function dailyRequest(path: string, method = 'GET', body?: unknown) {
  const apiKey = requireEnv('DAILY_API_KEY');
  const res = await fetch(`https://api.daily.co/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  let data: any = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { raw_response: raw.slice(0, 1000) };
  }
  if (!res.ok) {
    throw new Error(`DAILY_API_${res.status}: ${data.info || data.error || data.message || raw}`);
  }
  return data;
}

async function createDailyRoom(name: string, maxParticipants = 2) {
  const data = await dailyRequest('/rooms', 'POST', {
    name,
    privacy: 'private',
    properties: {
      start_video_off: true,
      start_audio_off: true,
      enable_chat: false,
      enable_screenshare: false,
      max_participants: maxParticipants,
      exp: Math.floor(Date.now() / 1000) + 21600,
    },
  });
  return { name: data.name as string, url: data.url as string };
}

async function createDailyMeetingToken(
  roomName: string,
  user: any,
  displayName: string,
  canPublish = true,
  isOwner = false,
) {
  const data = await dailyRequest('/meeting-tokens', 'POST', {
    properties: {
      room_name: roomName,
      user_id: user?.id,
      user_name: displayName,
      is_owner: isOwner,
      enable_screenshare: false,
      start_video_off: true,
      start_audio_off: !canPublish,
      exp: Math.floor(Date.now() / 1000) + 3600,
      eject_at_token_exp: true,
    },
  });
  if (!data.token) throw new Error('DAILY_TOKEN_MISSING');
  return data.token as string;
}

async function deleteDailyRoom(roomName?: string | null) {
  if (!roomName) return;
  await dailyRequest(`/rooms/${encodeURIComponent(roomName)}`, 'DELETE').catch(() => null);
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

async function insertCallSummary(
  admin: any,
  call: Record<string, any>,
  conversation: Record<string, any>,
) {
  if (!call.started_at) return;
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(call.started_at).getTime()) / 1000));
  const duration = seconds < 60 ? `${seconds} ثانية` : `${Math.floor(seconds / 60)} دقيقة`;
  const { error } = await admin.from('next_core_messages').insert({
    conversation_id: call.conversation_id,
    organization_id: conversation.organization_id ?? null,
    sender_id: call.caller_id,
    message_type: 'text',
    body: `📞 انتهت مكالمة صوتية · المدة ${duration}`,
  });
  if (error) console.error('Could not insert voice-call summary:', error.message);
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  try {
    const { user, admin } = await requireUser(req);
    const body = await readBody(req);
    const action = String(body.action || '');
    const displayName = userDisplayName(user, body.display_name);

    if (action === 'start') {
      const conversationId = String(body.conversation_id || '');
      if (!isUuid(conversationId)) return jsonResponse({ error: 'معرّف المحادثة غير صالح.' }, 422);

      const { data: conversation, error: conversationError } = await admin
        .from('next_core_conversations')
        .select('id,organization_id,conversation_type')
        .eq('id', conversationId)
        .maybeSingle();
      if (conversationError) throw conversationError;
      if (!conversation) return jsonResponse({ error: 'المحادثة غير موجودة.' }, 404);

      const { data: members, error: membersError } = await admin
        .from('next_core_conversation_members')
        .select('user_id')
        .eq('conversation_id', conversationId);
      if (membersError) throw membersError;
      const memberIds = [...new Set((members || []).map((x: { user_id: string }) => x.user_id))];
      if (memberIds.length !== 2 || !memberIds.includes(user.id)) {
        return jsonResponse({ error: 'المكالمات الصوتية متاحة فقط داخل محادثة خاصة بين عضوين.' }, 403);
      }
      const calleeId = memberIds.find((id) => id !== user.id);
      if (!calleeId || calleeId === user.id) {
        return jsonResponse({ error: 'تعذر تحديد الطرف الآخر في المحادثة.' }, 422);
      }

      const callLimitSince = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const { count: recentOutgoing, error: rateError } = await admin
        .from('voice_calls')
        .select('id', { count: 'exact', head: true })
        .eq('caller_id', user.id)
        .gte('created_at', callLimitSince);
      if (rateError) throw rateError;
      if ((recentOutgoing || 0) >= 12) {
        return jsonResponse({ error: 'تم الوصول إلى الحد المؤقت لبدء المكالمات. حاول لاحقاً.' }, 429);
      }

      const { data: activeCalls, error: activeError } = await admin
        .from('voice_calls')
        .select('*')
        .in('status', ['ringing', 'accepted'])
        .or(
          `caller_id.eq.${user.id},callee_id.eq.${user.id},caller_id.eq.${calleeId},callee_id.eq.${calleeId}`,
        )
        .order('created_at', { ascending: false })
        .limit(20);
      if (activeError) throw activeError;

      for (const stale of activeCalls || []) {
        const ageMs = Date.now() - new Date(stale.last_activity_at || stale.created_at).getTime();
        const staleAfter = stale.status === 'ringing' ? 70_000 : 100_000;
        if (ageMs > staleAfter) {
          const nextStatus = stale.status === 'ringing' ? 'missed' : 'ended';
          const { data: ended } = await admin
            .from('voice_calls')
            .update({ status: nextStatus, ended_at: new Date().toISOString() })
            .eq('id', stale.id)
            .in('status', ['ringing', 'accepted'])
            .select('*')
            .maybeSingle();
          if (ended && stale.status === 'accepted') {
            const { data: staleConversation } = await admin
              .from('next_core_conversations')
              .select('id,organization_id')
              .eq('id', stale.conversation_id)
              .maybeSingle();
            if (staleConversation) await insertCallSummary(admin, ended, staleConversation);
          }
          await deleteDailyRoom(stale.daily_room_name);
        }
      }

      const { data: stillActive, error: stillActiveError } = await admin
        .from('voice_calls')
        .select('id')
        .in('status', ['ringing', 'accepted'])
        .or(
          `caller_id.eq.${user.id},callee_id.eq.${user.id},caller_id.eq.${calleeId},callee_id.eq.${calleeId}`,
        )
        .limit(1);
      if (stillActiveError) throw stillActiveError;
      if (stillActive?.length) {
        return jsonResponse({ error: 'أنت أو الطرف الآخر في مكالمة صوتية أخرى حالياً.' }, 409);
      }

      const roomName = `nc-call-${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
      const dailyRoom = await createDailyRoom(roomName, 2);
      let callRow: Record<string, any> | null = null;
      try {
        const { data, error } = await admin
          .from('voice_calls')
          .insert({
            conversation_id: conversationId,
            caller_id: user.id,
            callee_id: calleeId,
            daily_room_name: dailyRoom.name,
            daily_room_url: dailyRoom.url,
            status: 'ringing',
            last_activity_at: new Date().toISOString(),
          })
          .select('*')
          .single();
        if (error) throw error;
        callRow = data;
        return jsonResponse({ call: data, other_user_id: calleeId });
      } catch (error) {
        if (callRow?.id) await admin.from('voice_calls').delete().eq('id', callRow.id);
        await deleteDailyRoom(dailyRoom.name);
        throw error;
      }
    }

    const callId = String(body.call_id || '');
    if (!isUuid(callId)) return jsonResponse({ error: 'معرّف المكالمة غير صالح.' }, 422);
    const { data: call, error: callError } = await admin
      .from('voice_calls')
      .select('*')
      .eq('id', callId)
      .maybeSingle();
    if (callError) throw callError;
    if (!call) return jsonResponse({ error: 'المكالمة غير موجودة.' }, 404);
    if (user.id !== call.caller_id && user.id !== call.callee_id) {
      return jsonResponse({ error: 'لا تملك صلاحية الوصول إلى هذه المكالمة.' }, 403);
    }

    if (action === 'join-token') {
      if (call.status !== 'accepted') {
        return jsonResponse({ error: 'لن يصدر رمز الصوت قبل قبول المكالمة.' }, 409);
      }
      const token = await createDailyMeetingToken(call.daily_room_name, user, displayName, true, false);
      return jsonResponse({ call, token });
    }

    if (action === 'accept') {
      if (user.id !== call.callee_id) {
        return jsonResponse({ error: 'قبول المكالمة متاح للطرف المستقبل فقط.' }, 403);
      }
      if (call.status !== 'ringing') {
        return jsonResponse({ error: 'لم تعد هذه المكالمة بانتظار القبول.' }, 409);
      }
      const token = await createDailyMeetingToken(call.daily_room_name, user, displayName, true, false);
      const { data: updated, error } = await admin
        .from('voice_calls')
        .update({
          status: 'accepted',
          started_at: new Date().toISOString(),
          last_activity_at: new Date().toISOString(),
        })
        .eq('id', callId)
        .eq('status', 'ringing')
        .select('*')
        .maybeSingle();
      if (error) throw error;
      if (!updated) return jsonResponse({ error: 'تم الرد على المكالمة من جلسة أخرى أو انتهت.' }, 409);
      return jsonResponse({ call: updated, token });
    }

    if (action === 'reject') {
      if (user.id !== call.callee_id) {
        return jsonResponse({ error: 'رفض المكالمة متاح للطرف المستقبل فقط.' }, 403);
      }
      const { data: updated, error } = await admin
        .from('voice_calls')
        .update({ status: 'rejected', ended_at: new Date().toISOString() })
        .eq('id', callId)
        .eq('status', 'ringing')
        .select('*')
        .maybeSingle();
      if (error) throw error;
      if (updated) await deleteDailyRoom(call.daily_room_name);
      return jsonResponse({ ok: true, call: updated || call });
    }

    if (action === 'heartbeat') {
      if (!['ringing', 'accepted'].includes(call.status)) {
        return jsonResponse({ ok: false, status: call.status });
      }
      const { error } = await admin
        .from('voice_calls')
        .update({ last_activity_at: new Date().toISOString() })
        .eq('id', callId);
      if (error) throw error;
      return jsonResponse({ ok: true });
    }

    if (action === 'missed') {
      if (user.id !== call.caller_id) {
        return jsonResponse({ error: 'إنهاء الرنين لعدم الرد متاح للطرف المتصل فقط.' }, 403);
      }
      const { data: updated, error } = await admin
        .from('voice_calls')
        .update({ status: 'missed', ended_at: new Date().toISOString() })
        .eq('id', callId)
        .eq('status', 'ringing')
        .select('*')
        .maybeSingle();
      if (error) throw error;
      if (updated) await deleteDailyRoom(call.daily_room_name);
      return jsonResponse({ ok: true, call: updated || call });
    }

    if (action === 'end') {
      if (!['ringing', 'accepted'].includes(call.status)) return jsonResponse({ ok: true, call });
      const newStatus = call.status === 'ringing' ? 'missed' : 'ended';
      const { data: updated, error } = await admin
        .from('voice_calls')
        .update({ status: newStatus, ended_at: new Date().toISOString() })
        .eq('id', callId)
        .in('status', ['ringing', 'accepted'])
        .select('*')
        .maybeSingle();
      if (error) throw error;
      if (!updated) return jsonResponse({ ok: true, call });
      if (newStatus === 'ended') {
        const { data: conversation, error: conversationError } = await admin
          .from('next_core_conversations')
          .select('id,organization_id')
          .eq('id', call.conversation_id)
          .maybeSingle();
        if (!conversationError && conversation) await insertCallSummary(admin, updated, conversation);
      }
      await deleteDailyRoom(call.daily_room_name);
      return jsonResponse({ ok: true, call: updated });
    }

    return jsonResponse({ error: 'إجراء غير معروف.' }, 422);
  } catch (error) {
    return errorResponse(error);
  }
});
