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
  console.error('[voice-room]', err);
  return jsonResponse({ error: message, code: err?.code || 'VOICE_ROOM_ERROR' }, status);
}

function requireEnv(key: string): string {
  const value = Deno.env.get(key);
  if (!value) throw new Error(`Missing secret ${key}`);
  return value;
}

function cleanText(value: unknown, maxLen: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.trim().replace(/\s+/g, ' ');
  return (cleaned || fallback).slice(0, maxLen);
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

async function createDailyRoom(name: string, maxParticipants = 50) {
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
  canPublish = false,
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

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  try {
    const { user, admin } = await requireUser(req);
    const body = await readBody(req);
    const action = String(body.action || '');
    const displayName = userDisplayName(user, body.display_name);

    if (action === 'health') {
      const { error: dbError } = await admin.from('voice_rooms').select('id', { count: 'exact', head: true });
      if (dbError) throw dbError;
      return jsonResponse({
        ok: true,
        function: 'voice-room',
        authenticated: true,
        database_ready: true,
        daily_configured: Boolean(Deno.env.get('DAILY_API_KEY')),
      });
    }

    if (action === 'create') {
      const title = cleanText(body.title, 80);
      const topic = cleanText(body.topic, 240);
      if (!title) return jsonResponse({ error: 'اكتب اسم الغرفة.' }, 422);
      const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const { count, error: rateError } = await admin.from('voice_rooms')
        .select('id', { count: 'exact', head: true }).eq('created_by', user.id).gte('created_at', since);
      if (rateError) throw rateError;
      if ((count || 0) >= 5) return jsonResponse({ error: 'وصلت إلى الحد المؤقت لإنشاء الغرف. حاول بعد قليل.' }, 429);

      const roomName = `nc-room-${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`;
      const dailyRoom = await createDailyRoom(roomName, 50);
      let room: Record<string, unknown> | null = null;
      try {
        const { data, error } = await admin.from('voice_rooms').insert({
          title, topic, created_by: user.id,
          daily_room_name: dailyRoom.name, daily_room_url: dailyRoom.url,
          is_active: true,
        }).select('*').single();
        if (error) throw error;
        room = data;
        const { error: participantError } = await admin.from('voice_room_participants').upsert({
          room_id: data.id, user_id: user.id, role: 'host', seat_number: null,
          display_name: displayName, avatar_url: user.user_metadata?.avatar_url || null,
          is_muted: true, is_speaking: false, hand_raised: false, last_seen_at: new Date().toISOString(),
        }, { onConflict: 'room_id,user_id' });
        if (participantError) throw participantError;
        const token = await createDailyMeetingToken(dailyRoom.name, user, displayName, false, true);
        return jsonResponse({ room: data, participant: { user_id: user.id, role: 'host', seat_number: null, display_name: displayName }, token });
      } catch (error) {
        if (room && typeof room.id === 'string') await admin.from('voice_rooms').delete().eq('id', room.id);
        await deleteDailyRoom(dailyRoom.name);
        throw error;
      }
    }

    const roomId = String(body.room_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(roomId)) return jsonResponse({ error: 'معرّف الغرفة غير صالح.' }, 422);
    const { data: room, error: roomError } = await admin.from('voice_rooms')
      .select('id,title,topic,created_by,daily_room_name,daily_room_url,is_active,is_locked,allow_hand_raise,created_at')
      .eq('id', roomId).maybeSingle();
    if (roomError) throw roomError;
    if (!room || !room.is_active) return jsonResponse({ error: 'هذه الغرفة لم تعد متاحة.' }, 404);

    if (action === 'join') {
      await admin.from('voice_room_participants').delete()
        .eq('room_id', roomId)
        .lt('last_seen_at', new Date(Date.now() - 90_000).toISOString());

      const { data: existing, error: existingError } = await admin.from('voice_room_participants')
        .select('id,role,seat_number,display_name,avatar_url,is_muted,hand_raised')
        .eq('room_id', roomId).eq('user_id', user.id).maybeSingle();
      if (existingError) throw existingError;
      const role = existing?.role || (room.created_by === user.id ? 'host' : 'listener');
      const participantPayload = {
        room_id: roomId, user_id: user.id, role,
        seat_number: existing?.seat_number ?? null,
        display_name: existing?.display_name || displayName,
        avatar_url: user.user_metadata?.avatar_url || existing?.avatar_url || null,
        is_muted: true, is_speaking: false,
        hand_raised: existing?.hand_raised || false,
        last_seen_at: new Date().toISOString(),
      };
      const { data: participant, error: participantError } = await admin.from('voice_room_participants')
        .upsert(participantPayload, { onConflict: 'room_id,user_id' })
        .select('id,room_id,user_id,role,seat_number,display_name,avatar_url,is_muted,is_speaking,hand_raised,joined_at,last_seen_at').single();
      if (participantError) throw participantError;
      const canSendAudio = Boolean(participant.seat_number) && ['host', 'speaker'].includes(role);
      const token = await createDailyMeetingToken(room.daily_room_name, user, participant.display_name, canSendAudio, role === 'host');
      return jsonResponse({ room, participant, token });
    }

    if (action === 'claim-seat') {
      if (room.is_locked && room.created_by !== user.id) return jsonResponse({ error: 'المقاعد مقفلة حالياً من إدارة الغرفة.' }, 403);
      const { data: participant, error: participantError } = await admin.from('voice_room_participants')
        .select('id,role,seat_number').eq('room_id', roomId).eq('user_id', user.id).maybeSingle();
      if (participantError) throw participantError;
      if (!participant) return jsonResponse({ error: 'انضم إلى الغرفة أولاً قبل أخذ مقعد.' }, 409);
      if (participant.seat_number) return jsonResponse({ error: 'أنت تشغل مقعداً بالفعل.' }, 409);

      const { data: seats, error: seatsError } = await admin.from('voice_room_participants')
        .select('seat_number').eq('room_id', roomId).not('seat_number', 'is', null);
      if (seatsError) throw seatsError;
      const used = new Set((seats || []).map((x: { seat_number: number | null }) => x.seat_number));
      const choices = room.created_by === user.id ? [1, 2, 3, 4] : [2, 3, 4];
      const seatNumber = choices.find((n) => !used.has(n));
      if (!seatNumber) return jsonResponse({ error: 'اكتملت المقاعد الصوتية الأربعة. يمكنك البقاء مستمعاً.' }, 409);

      const name = cleanText(body.display_name, 48, displayName);
      const { data: updated, error: updateError } = await admin.from('voice_room_participants')
        .update({
          role: room.created_by === user.id ? 'host' : 'speaker',
          seat_number: seatNumber,
          display_name: name,
          is_muted: true,
          is_speaking: false,
          last_seen_at: new Date().toISOString(),
        })
        .eq('id', participant.id).is('seat_number', null)
        .select('id,room_id,user_id,role,seat_number,display_name,avatar_url,is_muted,is_speaking,hand_raised,joined_at,last_seen_at').maybeSingle();
      if (updateError) throw updateError;
      if (!updated) return jsonResponse({ error: 'تم حجز هذا المقعد للتو. اختر مقعداً آخر.' }, 409);
      const token = await createDailyMeetingToken(room.daily_room_name, user, name, true, updated.role === 'host');
      return jsonResponse({ participant: updated, token, requires_rejoin: true });
    }

    if (action === 'release-seat') {
      const { data: participant, error: participantError } = await admin.from('voice_room_participants')
        .select('id,role').eq('room_id', roomId).eq('user_id', user.id).maybeSingle();
      if (participantError) throw participantError;
      if (!participant) return jsonResponse({ error: 'أنت لست مشاركاً في هذه الغرفة.' }, 404);
      const nextRole = participant.role === 'host' ? 'host' : 'listener';
      const { data: updated, error } = await admin.from('voice_room_participants')
        .update({ role: nextRole, seat_number: null, is_muted: true, is_speaking: false, hand_raised: false, last_seen_at: new Date().toISOString() })
        .eq('id', participant.id)
        .select('id,room_id,user_id,role,seat_number,display_name,avatar_url,is_muted,is_speaking,hand_raised,joined_at,last_seen_at').single();
      if (error) throw error;
      const token = await createDailyMeetingToken(room.daily_room_name, user, updated.display_name, false, nextRole === 'host');
      return jsonResponse({ participant: updated, token, requires_rejoin: true });
    }

    if (action === 'heartbeat') {
      const staleBefore = new Date(Date.now() - 90_000).toISOString();
      const { error: cleanupError } = await admin.from('voice_room_participants').delete()
        .eq('room_id', roomId).lt('last_seen_at', staleBefore);
      if (cleanupError) throw cleanupError;
      const { data, error } = await admin.from('voice_room_participants').update({ last_seen_at: new Date().toISOString() })
        .eq('room_id', roomId).eq('user_id', user.id).select('id').maybeSingle();
      if (error) throw error;
      if (!data) return jsonResponse({ error: 'انتهت عضويتك في هذه الغرفة. أعد الانضمام للمتابعة.' }, 409);
      return jsonResponse({ ok: true });
    }

    if (action === 'set-muted') {
      const muted = body.is_muted !== false;
      const { data, error } = await admin.from('voice_room_participants')
        .update({ is_muted: muted, is_speaking: false, last_seen_at: new Date().toISOString() })
        .eq('room_id', roomId).eq('user_id', user.id).in('role', ['host', 'speaker']).not('seat_number', 'is', null)
        .select('id').maybeSingle();
      if (error) throw error;
      if (!data) return jsonResponse({ error: 'يجب أخذ مقعد متحدث قبل استخدام الميكروفون.' }, 403);
      return jsonResponse({ ok: true, is_muted: muted });
    }

    if (action === 'raise-hand') {
      const raised = body.hand_raised === true;
      if (!room.allow_hand_raise) return jsonResponse({ error: 'رفع اليد غير متاح في إعدادات الغرفة.' }, 403);
      const { data, error } = await admin.from('voice_room_participants')
        .update({ hand_raised: raised, last_seen_at: new Date().toISOString() })
        .eq('room_id', roomId).eq('user_id', user.id)
        .select('id').maybeSingle();
      if (error) throw error;
      if (!data) return jsonResponse({ error: 'انضم إلى الغرفة أولاً.' }, 409);
      return jsonResponse({ ok: true, hand_raised: raised });
    }

    if (action === 'report') {
      const details = cleanText(body.details, 300);
      if (!details) return jsonResponse({ error: 'اكتب سبباً مختصراً للإبلاغ.' }, 422);
      const { data: participant, error: participantError } = await admin.from('voice_room_participants')
        .select('id').eq('room_id', roomId).eq('user_id', user.id).maybeSingle();
      if (participantError) throw participantError;
      if (!participant) return jsonResponse({ error: 'يجب أن تكون قد انضممت إلى الغرفة حتى ترسل بلاغاً عنها.' }, 403);
      const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const { count, error: countError } = await admin.from('voice_room_reports')
        .select('id', { count: 'exact', head: true }).eq('reporter_id', user.id).gte('created_at', since);
      if (countError) throw countError;
      if ((count || 0) >= 5) return jsonResponse({ error: 'وصلت إلى الحد المؤقت للبلاغات. حاول لاحقاً.' }, 429);
      const { error } = await admin.from('voice_room_reports').insert({ room_id: roomId, reporter_id: user.id, details });
      if (error) throw error;
      return jsonResponse({ ok: true });
    }

    if (action === 'settings') {
      if (room.created_by !== user.id) return jsonResponse({ error: 'إعدادات الغرفة متاحة للمضيف فقط.' }, 403);
      const title = cleanText(body.title, 80);
      if (!title) return jsonResponse({ error: 'اسم الغرفة مطلوب.' }, 422);
      const { data, error } = await admin.from('voice_rooms').update({
        title,
        topic: cleanText(body.topic, 240),
        is_locked: body.is_locked === true,
        allow_hand_raise: body.allow_hand_raise !== false,
        updated_at: new Date().toISOString(),
      }).eq('id', roomId).select('*').single();
      if (error) throw error;
      return jsonResponse({ room: data });
    }

    if (action === 'close') {
      if (room.created_by !== user.id) return jsonResponse({ error: 'إغلاق الغرفة متاح للمضيف فقط.' }, 403);
      await admin.from('voice_rooms').update({ is_active: false, closed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', roomId);
      await admin.from('voice_room_participants').delete().eq('room_id', roomId);
      await deleteDailyRoom(room.daily_room_name);
      return jsonResponse({ ok: true });
    }

    if (action === 'leave') {
      const { data: participant, error: participantError } = await admin.from('voice_room_participants')
        .select('role').eq('room_id', roomId).eq('user_id', user.id).maybeSingle();
      if (participantError) throw participantError;
      if (participant?.role === 'host' || room.created_by === user.id) {
        await admin.from('voice_rooms').update({ is_active: false, closed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', roomId);
        await admin.from('voice_room_participants').delete().eq('room_id', roomId);
        await deleteDailyRoom(room.daily_room_name);
        return jsonResponse({ ok: true, room_closed: true });
      }
      const { error } = await admin.from('voice_room_participants').delete().eq('room_id', roomId).eq('user_id', user.id);
      if (error) throw error;
      return jsonResponse({ ok: true, room_closed: false });
    }

    return jsonResponse({ error: 'إجراء غير معروف.' }, 422);
  } catch (error) {
    return errorResponse(error);
  }
});
