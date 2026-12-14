import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import db from '@adonisjs/lucid/services/db'
import transmit from '@adonisjs/transmit/services/main'
import { errors } from '@vinejs/vine'
import { DateTime } from 'luxon'
import { randomUUID } from 'node:crypto'
import User from '#models/user'
import ChatConversation from '#models/chat_conversation'
import ChatMessage from '#models/chat_message'
import UserBlock from '#models/user_block'
import { loadReactionMap } from '#services/chat_reaction_service'
import {
  canAccessChatGroup,
  canSendGroupMessages,
  findChatGroup,
  getChatGroupParticipantSuids,
} from '#services/chat_group_access_service'
import {
  buildStoredAttachment,
  previewText,
  serializeAttachment,
  type SerializedChatMessage,
  type StoredChatAttachment,
} from '#services/chat_attachment_service'
import {
  groupMessageValidator,
  sendMessageValidator,
  markReadValidator,
  typingValidator,
} from '#validators/chat'

const typingRateLimits = new Map<string, number>()
const maxBigIntId = 9_223_372_036_854_775_807n
type ConversationListRow = {
  id: string | number
  other_user_id: string | number
  other_user_name: string | null
  other_user_avatar: string | null
  other_user_role_code: string | null
  last_message_preview: string
  last_message_at: string | Date
  unread_count: number | string
  my_last_read_message_id: string | null
  other_last_read_message_id: string | null
}

const typingRateLimitCleanup = setInterval(() => {
  const expiredBefore = Date.now() - 60_000
  for (const [key, sentAt] of typingRateLimits) {
    if (sentAt < expiredBefore) typingRateLimits.delete(key)
  }
}, 60_000)

typingRateLimitCleanup.unref()

function serializeMsg(m: any): SerializedChatMessage {
  const createdAtIso = m.created_at
    ? typeof m.created_at === 'string'
      ? m.created_at
      : new Date(m.created_at).toISOString()
    : m.createdAt && typeof m.createdAt.toISO === 'function'
      ? m.createdAt.toISO()
      : new Date().toISOString()

  if (m.deleted_at || m.deletedAt) {
    return {
      id: String(m.id),
      conversation_id: String(m.conversation_id || m.conversationId),
      sender_id: String(m.sender_id || m.senderId),
      body: '',
      client_id: String(m.client_id || m.clientId || ''),
      deleted: true,
      created_at: createdAtIso,
    }
  }

  return {
    id: String(m.id),
    conversation_id: String(m.conversation_id || m.conversationId),
    sender_id: String(m.sender_id || m.senderId),
    body: String(m.body || ''),
    client_id: String(m.client_id || m.clientId || ''),
    deleted: false,
    created_at: createdAtIso,
    attachment: serializeAttachment(m.attachment ?? null),
  }
}

let groupMessagesTableReady = false
export async function ensureGroupMessagesTable() {
  if (groupMessagesTableReady) return
  try {
    await db.rawQuery(`
      CREATE TABLE IF NOT EXISTS group_messages (
        id BIGSERIAL PRIMARY KEY,
        group_id INTEGER NOT NULL REFERENCES groups(group_id) ON DELETE CASCADE,
        sender_id BIGINT NOT NULL REFERENCES users(suid) ON DELETE CASCADE,
        body TEXT NOT NULL,
        client_id VARCHAR(120),
        attachment JSONB NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ
      );
      ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS attachment JSONB NULL;
      CREATE INDEX IF NOT EXISTS group_messages_group_id_id_idx ON group_messages (group_id, id);
      CREATE INDEX IF NOT EXISTS group_messages_sender_id_idx ON group_messages (sender_id);
    `)
    groupMessagesTableReady = true
  } catch (err) {
    console.warn('[CHAT] ensureGroupMessagesTable notice:', err)
  }
}

export default class ChatMessagesController {
  /**
   * GET /chat/conversations
   */
  async conversations({ auth, response }: HttpContext) {
    try {
      const me = auth.getUserOrFail()
      const mySuid = String(me.suid)
      const result = await db.rawQuery<{ rows: ConversationListRow[] }>(
          `SELECT 
              c.id,
              c.user_low_id,
              c.user_high_id,
              latest.id AS last_message_id,
              latest.created_at AS last_message_at,
              CASE
                WHEN latest.attachment IS NOT NULL THEN
                  CASE latest.attachment->>'kind'
                    WHEN 'image' THEN '📷 Photo'
                    WHEN 'video' THEN '🎬 Video'
                    WHEN 'audio' THEN '🎵 Audio'
                    ELSE '📄 ' || COALESCE(latest.attachment->>'name', 'attachment')
                  END
                WHEN LENGTH(COALESCE(latest.body, '')) > 120
                  THEN LEFT(latest.body, 117) || '...'
                ELSE COALESCE(latest.body, '')
              END AS last_message_preview,
              c.created_at,
              CASE 
                WHEN c.user_low_id = :mySuid::bigint THEN c.user_high_id 
                ELSE c.user_low_id 
              END AS other_user_id,
              u.name AS other_user_name,
              u.avatar AS other_user_avatar,
              u.role_code AS other_user_role_code,
              my_read.last_read_message_id::text AS my_last_read_message_id,
              other_read.last_read_message_id::text AS other_last_read_message_id,
              COALESCE(
                (SELECT COUNT(*) 
                 FROM chat_messages cm 
                 WHERE cm.conversation_id = c.id
                   AND cm.sender_id != :mySuid::bigint 
                   AND cm.deleted_at IS NULL
                   AND cm.id > COALESCE(my_read.last_read_message_id, 0)
                   AND (
                     cs.ttl_ms IS NULL
                     OR cs.ttl_since IS NULL
                     OR cm.created_at < cs.ttl_since
                     OR cm.created_at + (cs.ttl_ms * INTERVAL '1 millisecond') > NOW()
                   )
                ), 0
              )::int AS unread_count
           FROM chat_conversations c
           JOIN users u ON u.suid = (
             CASE WHEN c.user_low_id = :mySuid::bigint THEN c.user_high_id ELSE c.user_low_id END
           )
           LEFT JOIN chat_conversation_settings cs ON cs.conversation_id = c.id
           JOIN LATERAL (
             SELECT cm.id, cm.created_at, cm.body, cm.attachment
             FROM chat_messages cm
             WHERE cm.conversation_id = c.id
               AND cm.deleted_at IS NULL
               AND (
                 cs.ttl_ms IS NULL
                 OR cs.ttl_since IS NULL
                 OR cm.created_at < cs.ttl_since
                 OR cm.created_at + (cs.ttl_ms * INTERVAL '1 millisecond') > NOW()
               )
             ORDER BY cm.id DESC
             LIMIT 1
           ) latest ON true
           LEFT JOIN chat_reads my_read
             ON my_read.conversation_id = c.id
            AND my_read.user_id = :mySuid::bigint
           LEFT JOIN chat_reads other_read
             ON other_read.conversation_id = c.id
            AND other_read.user_id = CASE
              WHEN c.user_low_id = :mySuid::bigint THEN c.user_high_id
              ELSE c.user_low_id
            END
           WHERE (c.user_low_id = :mySuid::bigint OR c.user_high_id = :mySuid::bigint)
             AND c.last_message_id IS NOT NULL
           ORDER BY latest.created_at DESC NULLS LAST`,
          { mySuid }
        )

      return response.ok({
        success: true,
        data: result.rows.map((row) => ({
          id: String(row.id),
          other_user: {
            suid: String(row.other_user_id),
            name: row.other_user_name || `User #${row.other_user_id}`,
            avatar: row.other_user_avatar || null,
            role_code: row.other_user_role_code || 'User',
            nickname: null,
          },
          last_message_preview: row.last_message_preview,
          last_message_at: row.last_message_at ? new Date(row.last_message_at).toISOString() : null,
          unread_count: Number(row.unread_count || 0),
          my_last_read_message_id:
            row.my_last_read_message_id === null || row.my_last_read_message_id === undefined
              ? null
              : String(row.my_last_read_message_id),
          other_last_read_message_id:
            row.other_last_read_message_id === null || row.other_last_read_message_id === undefined
              ? null
              : String(row.other_last_read_message_id),
        })),
      })
    } catch (err) {
      logger.error({ err }, 'Could not load chat conversations')
      return response.internalServerError({
        success: false,
        message: 'Could not load chat conversations.',
      })
    }
  }

  /**
   * GET /chat/conversations/:id/messages?before=<id>&limit=30
   */
  async messages({ auth, params, request, response }: HttpContext) {
    const me = auth.getUserOrFail()
    const mySuid = String(me.suid)
    const convId = params.id

    const conversation = await ChatConversation.find(convId)
    if (!conversation) {
      return response.notFound({ success: false, message: 'Conversation not found.' })
    }

    if (String(conversation.userLowId) !== mySuid && String(conversation.userHighId) !== mySuid) {
      return response.notFound({ success: false, message: 'Conversation not found.' })
    }

    const before = request.input('before')
    const limit = Math.min(Number(request.input('limit', 30)) || 30, 100)

    const query = ChatMessage.query()
      .where('conversation_id', convId)
      .orderBy('id', 'desc')
      .limit(limit)

    const settingsResult = await db.rawQuery<{
      rows: Array<{ ttl_ms: number | string | null; ttl_since: string | Date | null }>
    }>(
      `SELECT ttl_ms, ttl_since
       FROM chat_conversation_settings
       WHERE conversation_id = :conversationId`,
      { conversationId: convId }
    )
    const dmSettings = settingsResult.rows[0]
    if (dmSettings?.ttl_ms && dmSettings.ttl_since) {
      query.where((builder) => {
        builder
          .where('created_at', '<', dmSettings.ttl_since!)
          .orWhereRaw(`created_at + (? * INTERVAL '1 millisecond') > NOW()`, [
            Number(dmSettings.ttl_ms),
          ])
      })
    }

    if (before && /^\d+$/.test(String(before))) {
      query.where('id', '<', String(before))
    }

    const list = await query
    const reactionMap = await loadReactionMap(
      'dm',
      list.filter((message) => !message.deletedAt).map((message) => String(message.id))
    )
    return response.ok({
      success: true,
      data: list.map((message) => {
        const serialized = serializeMsg(message)
        if (serialized.deleted) return serialized
        return {
          ...serialized,
          reactions: reactionMap.get(String(message.id)) ?? {},
        }
      }),
    })
  }

  /**
   * GET /chat/peer/:peerId/messages
   * Returns all messages for the direct conversation between current user and peerId
   */
  async peerMessages({ auth, params, response }: HttpContext) {
    const me = auth.getUserOrFail()
    const mySuid = String(me.suid)
    const peerSuid = String(params.peerId || '').trim()

    if (!peerSuid) {
      return response.badRequest({ success: false, message: 'Peer SUID is required.' })
    }

    try {
      const meBig = BigInt(mySuid)
      const peerBig = BigInt(peerSuid)
      const lowId = meBig < peerBig ? mySuid : peerSuid
      const highId = meBig < peerBig ? peerSuid : mySuid

      const conv = await ChatConversation.query()
        .where('user_low_id', lowId)
        .where('user_high_id', highId)
        .first()

      if (!conv) {
        return response.ok({ success: true, data: [], meta: null })
      }

      const list = await db.rawQuery(
        `SELECT m.id, m.conversation_id, m.sender_id, m.body, m.client_id, m.attachment, m.created_at, m.deleted_at,
                u.name AS sender_name, u.avatar AS sender_avatar
         FROM chat_messages m
         JOIN users u ON u.suid = m.sender_id
         LEFT JOIN chat_conversation_settings cs ON cs.conversation_id = m.conversation_id
         WHERE m.conversation_id = ?
           AND m.deleted_at IS NULL
           AND (
             cs.ttl_ms IS NULL
             OR cs.ttl_since IS NULL
             OR m.created_at < cs.ttl_since
             OR m.created_at + (cs.ttl_ms * INTERVAL '1 millisecond') > NOW()
           )
         ORDER BY m.id ASC`,
        [conv.id]
      )

      const reactionMap = await loadReactionMap(
        'dm',
        list.rows.map((row: { id: string | number }) => row.id)
      )
      const readState = await db.rawQuery<{
        rows: Array<{
          user_id: string
          last_read_message_id: string | null
          updated_at: string | Date
        }>
      }>(
        `SELECT user_id::text AS user_id,
                last_read_message_id::text AS last_read_message_id,
                updated_at
         FROM chat_reads
         WHERE conversation_id = ?
           AND user_id IN (?, ?)`,
        [String(conv.id), mySuid, peerSuid]
      )
      const myRead = readState.rows.find((row) => row.user_id === mySuid)
      const peerRead = readState.rows.find((row) => row.user_id === peerSuid)
      console.log(
        `[CHAT 200] Loaded ${list.rows.length} messages for peer ${peerSuid} (conv: ${conv.id})`
      )
      return response.ok({
        success: true,
        data: list.rows.map((row: any) => ({
          id: String(row.id),
          conversation_id: String(row.conversation_id),
          sender_id: String(row.sender_id),
          sender_name: row.sender_name || `User #${row.sender_id}`,
          sender_avatar: row.sender_avatar || null,
          body: row.body,
          client_id: row.client_id,
          deleted: false,
          attachment: serializeAttachment(row.attachment),
          reactions: reactionMap.get(String(row.id)) ?? {},
          created_at: new Date(row.created_at).toISOString(),
        })),
        meta: {
          conversation_id: String(conv.id),
          my_last_read_message_id: myRead?.last_read_message_id ?? null,
          peer_last_read_message_id: peerRead?.last_read_message_id ?? null,
          peer_last_read_at: peerRead ? new Date(peerRead.updated_at).toISOString() : null,
        },
      })
    } catch (err) {
      logger.error({ err, peerSuid }, 'Could not load direct chat messages')
      return response.internalServerError({
        success: false,
        message: 'Could not load direct chat messages.',
      })
    }
  }

  /**
   * POST /chat/messages
   */
  async store({ auth, request, response }: HttpContext) {
    try {
      const me = auth.getUserOrFail()
      const mySuid = String(me.suid)

      // Students are restricted to group chat only, no 1-to-1 direct messaging
      if (me.roleCode === 'STUDENT') {
        return response.forbidden({
          success: false,
          message: 'Students are only permitted to chat inside assigned groups.',
        })
      }

      const payload = await request.validateUsing(sendMessageValidator)
      let storedAttachment: StoredChatAttachment | null = null
      if (payload.attachment) {
        const result = buildStoredAttachment(payload.attachment, mySuid)
        if ('error' in result) {
          if (result.error === 'Cloudinary upload configuration is unavailable.') {
            return response.serviceUnavailable({ success: false, message: result.error })
          }
          return response.unprocessableEntity({ success: false, message: result.error })
        }
        storedAttachment = result.attachment
      }

      const body = payload.body?.trim() ?? ''
      if (!body && !storedAttachment) {
        return response.unprocessableEntity({
          success: false,
          message: 'A message body or attachment is required.',
        })
      }

      if (payload.to_user_id === mySuid) {
        return response.badRequest({ success: false, message: 'You cannot message yourself.' })
      }

      const recipient = await User.query()
        .where('suid', payload.to_user_id)
        .where('status', 'APPROVED')
        .first()

      if (!recipient) {
        console.warn(`[CHAT 404] Recipient not found for SUID ${payload.to_user_id}`)
        return response.notFound({ success: false, message: 'Recipient not found.' })
      }

      const isBlocked = await this.hasBlockBetween(mySuid, payload.to_user_id)

      if (isBlocked) {
        return response.forbidden({ success: false, message: 'Message could not be delivered.' })
      }

      // Ensure client_id is a valid UUID for PostgreSQL uuid column
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      const effectiveClientId =
        payload.client_id && uuidRegex.test(payload.client_id) ? payload.client_id : randomUUID()

      // Determine low and high suid
      const meBig = BigInt(mySuid)
      const toBig = BigInt(payload.to_user_id)
      const lowId = meBig < toBig ? mySuid : payload.to_user_id
      const highId = meBig < toBig ? payload.to_user_id : mySuid

      // Check idempotency with client_id
      try {
        const existingMsg = await ChatMessage.query()
          .where('sender_id', mySuid)
          .where('client_id', effectiveClientId)
          .first()

        if (existingMsg) {
          return response.ok({ success: true, data: serializeMsg(existingMsg) })
        }
      } catch (e) {
        console.warn('[CHAT] Idempotency check error:', e)
      }

      // Find or create conversation
      let conv = await ChatConversation.query()
        .where('user_low_id', lowId)
        .where('user_high_id', highId)
        .first()

      if (!conv) {
        conv = await ChatConversation.create({
          userLowId: lowId as any,
          userHighId: highId as any,
        })
      }

      const preview = storedAttachment
        ? previewText(storedAttachment.kind, storedAttachment.name, body)
        : body.length > 120
          ? body.slice(0, 117) + '...'
          : body
      const now = DateTime.now()

      // Create message and update conversation
      const msg = await ChatMessage.create({
        conversationId: conv.id,
        senderId: mySuid as any,
        body,
        clientId: effectiveClientId,
        attachment: storedAttachment ?? null,
      })

      conv.lastMessageId = msg.id
      conv.lastMessageAt = now
      conv.lastMessagePreview = preview
      await conv.save()

      const serialized = serializeMsg(msg)

      let notifId = Number(msg.id)
      try {
        const [inserted] = await db
          .table('notifications')
          .insert({
            user_id: payload.to_user_id,
            actor_id: mySuid,
            type: 'chat',
            title: `New message from ${me.name}`,
            message: preview,
            link: `/dashboard/community?peerId=${mySuid}`,
            is_read: false,
            created_at: now.toISO(),
          })
          .returning('id')
        if (inserted && inserted.id) {
          notifId = Number(inserted.id)
        }
      } catch (dbErr) {
        console.error('[CHAT ERROR] Error persisting chat notification to database:', dbErr)
      }

      // Broadcast in real-time via Transmit to both participants and notification stream
      try {
        await Promise.all([
          transmit.broadcast(`chat/${mySuid}`, {
            event: 'message.created',
            conversation_id: String(conv.id),
            peer_suid: payload.to_user_id,
            message: serialized,
          }),
          transmit.broadcast(`chat/${payload.to_user_id}`, {
            event: 'message.created',
            conversation_id: String(conv.id),
            peer_suid: mySuid,
            message: serialized,
            from_user: {
              suid: mySuid,
              name: me.name,
              avatar: me.avatar,
            },
          }),
          transmit.broadcast(`notifications/${payload.to_user_id}`, {
            id: notifId,
            type: 'chat',
            title: `New message from ${me.name}`,
            message: preview,
            link: `/dashboard/community?peerId=${mySuid}`,
            is_read: false,
            created_at: now.toISO(),
            data: {
              peer_id: mySuid,
              conversation_id: String(conv.id),
            },
          }),
        ])
        console.log(
          `[CHAT SUCCESS] Message id ${msg.id} sent: "${preview}" from ${me.name} (${mySuid}) -> ${recipient.name} (${payload.to_user_id})`
        )
        console.log(
          `[CHAT BROADCAST] Emitted to chat/${mySuid}, chat/${payload.to_user_id}, and notifications/${payload.to_user_id}`
        )
      } catch (err) {
        console.error('[CHAT ERROR] Transmit broadcast error for chat message:', err)
      }

      return response.ok({ success: true, data: serialized })
    } catch (err: any) {
      if (err instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({
          success: false,
          message: err.messages.map((item: { message: string }) => item.message).join(' '),
        })
      }
      console.error('[CHAT ERROR] store failed:', err)
      return response.badRequest({
        success: false,
        message: err.message || 'Failed to send message',
      })
    }
  }

  /**
   * GET /chat/:convKey/messages
   */
  async convMessages({ auth, params, response }: HttpContext) {
    try {
      const me = auth.getUserOrFail()
      const mySuid = String(me.suid)
      const convKey = String(params.convKey || '').trim()

      if (convKey.startsWith('dm_')) {
        const parts = convKey.replace(/^dm_/, '').split('__')
        const peerSuid = parts.find((p) => p !== mySuid) || parts[0]
        if (peerSuid) {
          return this.peerMessages({ auth, params: { peerId: peerSuid }, response } as any)
        }
      }

      if (convKey.startsWith('group_')) {
        const groupId = Number(convKey.replace(/^group_/, ''))
        if (!Number.isSafeInteger(groupId) || groupId < 1) {
          return response.badRequest({ success: false, message: 'Invalid group ID.' })
        }

        const group = await findChatGroup(groupId)
        if (!group) {
          return response.notFound({ success: false, message: 'Group not found.' })
        }
        if (!canAccessChatGroup(group, mySuid, me.roleCode)) {
          return response.forbidden({
            success: false,
            message: 'You are not a member of this group.',
          })
        }

        await ensureGroupMessagesTable()
        const rows = await db.rawQuery(
          `SELECT gm.id, gm.group_id, gm.sender_id, gm.body, gm.client_id, gm.attachment, gm.created_at,
                  u.name AS sender_name, u.avatar AS sender_avatar
           FROM group_messages gm
           JOIN users u ON u.suid = gm.sender_id
           WHERE gm.group_id = :groupId
             AND gm.deleted_at IS NULL
             AND gm.created_at >= COALESCE(
               (
                 SELECT history_from
                 FROM group_member_history
                 WHERE group_id = :groupId AND suid = :mySuid::bigint
               ),
               '-infinity'::timestamptz
             )
             AND (
               :ttlMs::bigint IS NULL
               OR :ttlSince::timestamptz IS NULL
               OR gm.created_at < :ttlSince::timestamptz
               OR gm.created_at + (:ttlMs::bigint * INTERVAL '1 millisecond') > NOW()
             )
           ORDER BY gm.id ASC`,
          {
            groupId,
            mySuid,
            ttlMs: group.ttl_ms === null ? null : String(group.ttl_ms),
            ttlSince: group.ttl_since,
          }
        )

        const reactionMap = await loadReactionMap(
          'group',
          (rows.rows || []).map((row: { id: string | number }) => row.id)
        )
        return response.ok({
          success: true,
          data: (rows.rows || []).map((row: any) => ({
            id: String(row.id),
            group_id: row.group_id,
            conversation_id: convKey,
            sender_id: String(row.sender_id),
            sender_suid: String(row.sender_id),
            sender_name: row.sender_name || `User #${row.sender_id}`,
            sender_avatar: row.sender_avatar || null,
            body: row.body,
            text: row.body,
            client_id: row.client_id || '',
            reactions: reactionMap.get(String(row.id)) ?? {},
            created_at: new Date(row.created_at).toISOString(),
            time: new Date(row.created_at).toISOString(),
            deleted: false,
            attachment: serializeAttachment(row.attachment),
          })),
        })
      }

      return response.ok({ success: true, data: [] })
    } catch (err) {
      logger.error({ err }, 'Could not load chat messages')
      return response.internalServerError({
        success: false,
        message: 'Could not load chat messages.',
      })
    }
  }

  /**
   * POST /chat/:convKey/messages
   */
  async convPostMessage({ auth, params, request, response }: HttpContext) {
    try {
      const me = auth.getUserOrFail()
      const mySuid = String(me.suid)
      const convKey = String(params.convKey || '').trim()

      if (convKey.startsWith('dm_')) {
        const parts = convKey.replace(/^dm_/, '').split('__')
        const peerSuid = parts.find((p) => p !== mySuid) || parts[0]
        if (peerSuid) {
          const body = request.input('text') || request.input('body')
          const clientId = request.input('client_id')
          const attachment = request.input('attachment')
          request.updateBody({ to_user_id: peerSuid, body, client_id: clientId, attachment })
          return this.store({ auth, request, response } as any)
        }
      }

      if (convKey.startsWith('group_')) {
        const groupId = Number(convKey.replace(/^group_/, ''))
        if (!Number.isSafeInteger(groupId) || groupId < 1) {
          return response.badRequest({ success: false, message: 'Invalid group ID.' })
        }

        const group = await findChatGroup(groupId)
        if (!group) {
          return response.notFound({ success: false, message: 'Group not found.' })
        }

        if (!canAccessChatGroup(group, mySuid, me.roleCode)) {
          return response.forbidden({
            success: false,
            message: 'You are not a member of this group.',
          })
        }
        if (!canSendGroupMessages(group, mySuid, me.roleCode)) {
          return response.forbidden({
            success: false,
            message: 'Only group admins can send messages.',
          })
        }

        await ensureGroupMessagesTable()
        const payload = await request.validateUsing(groupMessageValidator)
        const body = (payload.text || payload.body || '').trim()
        let storedAttachment: StoredChatAttachment | null = null
        if (payload.attachment) {
          const result = buildStoredAttachment(payload.attachment, mySuid, groupId)
          if ('error' in result) {
            if (result.error === 'Cloudinary upload configuration is unavailable.') {
              return response.serviceUnavailable({ success: false, message: result.error })
            }
            return response.unprocessableEntity({ success: false, message: result.error })
          }
          storedAttachment = result.attachment
        }
        if (!body && !storedAttachment) {
          return response.unprocessableEntity({
            success: false,
            message: 'A message body or attachment is required.',
          })
        }
        const clientId = payload.client_id?.trim() || null

        const insertRes = await db.rawQuery(
          `INSERT INTO group_messages (group_id, sender_id, body, client_id, attachment, created_at)
           VALUES (:groupId, :senderId, :body, :clientId, :attachment::jsonb, NOW())
           RETURNING id, group_id, sender_id, body, client_id, attachment, created_at`,
          {
            groupId,
            senderId: mySuid,
            body,
            clientId,
            attachment: storedAttachment ? JSON.stringify(storedAttachment) : null,
          }
        )
        const row = insertRes.rows[0]
        const serializedGroupMsg = {
          id: String(row.id),
          group_id: groupId,
          conversation_id: convKey,
          sender_id: String(row.sender_id),
          sender_suid: String(row.sender_id),
          sender_name: me.name,
          sender_avatar: me.avatar || null,
          body: row.body,
          text: row.body,
          client_id: row.client_id || clientId || '',
          created_at: new Date(row.created_at).toISOString(),
          time: new Date(row.created_at).toISOString(),
          deleted: false,
          reactions: {},
          attachment: serializeAttachment(row.attachment),
        }

        const preview = storedAttachment
          ? previewText(storedAttachment.kind, storedAttachment.name, body)
          : body.length > 120
            ? body.slice(0, 117) + '...'
            : body
        const broadcastTargets = Array.from(
          new Set([...getChatGroupParticipantSuids(group), mySuid])
        )

        const broadcastResults = await Promise.allSettled(
          broadcastTargets.map((targetSuid) =>
            transmit.broadcast(`chat/${targetSuid}`, {
              event: 'group.message.created',
              group_id: groupId,
              group_name: group.group_name,
              message: serializedGroupMsg,
              from_user: {
                suid: mySuid,
                name: me.name,
                avatar: me.avatar ?? null,
              },
            })
          )
        )
        for (const [index, result] of broadcastResults.entries()) {
          if (result.status === 'rejected') {
            logger.error(
              { err: result.reason, recipientSuid: broadcastTargets[index], groupId },
              'Group message broadcast failed'
            )
          }
        }

        for (const targetSuid of broadcastTargets) {
          if (targetSuid !== mySuid) {
            try {
              await transmit.broadcast(`notifications/${targetSuid}`, {
                type: 'group_chat',
                title: `${group.group_name}: ${me.name}`,
                message: preview,
                link: `/dashboard/community?groupId=${groupId}`,
                is_read: false,
                created_at: serializedGroupMsg.created_at,
                data: {
                  group_id: groupId,
                },
              })
              await db.table('notifications').insert({
                user_id: targetSuid,
                actor_id: mySuid,
                type: 'group_chat',
                title: `${group.group_name}: ${me.name}`,
                message: preview,
                link: `/dashboard/community?groupId=${groupId}`,
                is_read: false,
                created_at: serializedGroupMsg.created_at,
              })
            } catch (err) {
              logger.warn(
                { err, recipientSuid: targetSuid, groupId },
                'Group message notification failed'
              )
            }
          }
        }

        return response.ok({ success: true, data: serializedGroupMsg })
      }

      return response.ok({ success: true })
    } catch (err) {
      if (err instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({
          success: false,
          message: err.messages.map((item: { message: string }) => item.message).join(' '),
        })
      }
      console.warn('[CHAT] convPostMessage error:', err)
      return response.badRequest({ success: false, message: 'Failed to send message.' })
    }
  }

  /**
   * POST /chat/conversations/:id/read
   */
  async read({ auth, params, request, response }: HttpContext) {
    const me = auth.getUserOrFail()
    const mySuid = String(me.suid)
    const convId = params.id
    const payload = await request.validateUsing(markReadValidator)

    const conv = await ChatConversation.find(convId)
    if (!conv) {
      return response.notFound({ success: false, message: 'Conversation not found.' })
    }

    if (String(conv.userLowId) !== mySuid && String(conv.userHighId) !== mySuid) {
      return response.notFound({ success: false, message: 'Conversation not found.' })
    }

    const otherSuid =
      String(conv.userLowId) === mySuid ? String(conv.userHighId) : String(conv.userLowId)
    await this.markConversationRead(conv, mySuid, otherSuid, payload.up_to_message_id)

    return response.ok({ success: true })
  }

  async readPeer({ auth, params, request, response }: HttpContext) {
    const me = auth.getUserOrFail()
    const mySuid = String(me.suid)
    const rawPeerSuid = String(params.peerId || '').trim()
    if (!/^\d+$/.test(rawPeerSuid)) {
      return response.unprocessableEntity({
        success: false,
        message: 'Peer SUID must contain only digits.',
      })
    }

    const mySuidBigInt = BigInt(mySuid)
    const peerSuidBigInt = BigInt(rawPeerSuid)
    if (peerSuidBigInt === mySuidBigInt) {
      return response.unprocessableEntity({
        success: false,
        message: 'Peer SUID must be different from the current user.',
      })
    }
    if (peerSuidBigInt > maxBigIntId) {
      return response.notFound({ success: false, message: 'Conversation not found.' })
    }

    const payload = await request.validateUsing(markReadValidator)
    const peerSuid = peerSuidBigInt.toString()
    const lowId = mySuidBigInt < peerSuidBigInt ? mySuidBigInt.toString() : peerSuid
    const highId = mySuidBigInt < peerSuidBigInt ? peerSuid : mySuidBigInt.toString()
    const conv = await ChatConversation.query()
      .where('user_low_id', lowId)
      .where('user_high_id', highId)
      .first()

    if (!conv) {
      return response.notFound({ success: false, message: 'Conversation not found.' })
    }

    const result = await this.markConversationRead(conv, mySuid, peerSuid, payload.up_to_message_id)
    if (!result.changed) {
      return response.ok({ success: true, data: { changed: false } })
    }

    return response.ok({
      success: true,
      data: {
        changed: true,
        conversation_id: result.conversationId,
        up_to_message_id: result.upToMessageId,
        read_at: result.readAt,
      },
    })
  }

  /**
   * DELETE /chat/messages/:id
   */
  async destroy({ auth, params, response }: HttpContext) {
    const me = auth.getUserOrFail()
    const mySuid = String(me.suid)

    const msg = await ChatMessage.find(params.id)
    if (!msg || String(msg.senderId) !== mySuid) {
      return response.notFound({ success: false, message: 'Message not found.' })
    }

    msg.deletedAt = DateTime.now()
    await msg.save()

    const conv = await ChatConversation.find(msg.conversationId)
    if (conv) {
      const otherSuid =
        String(conv.userLowId) === mySuid ? String(conv.userHighId) : String(conv.userLowId)
      try {
        await Promise.all([
          transmit.broadcast(`chat/${mySuid}`, {
            event: 'message.deleted',
            message_id: String(msg.id),
            conversation_id: String(conv.id),
          }),
          transmit.broadcast(`chat/${otherSuid}`, {
            event: 'message.deleted',
            message_id: String(msg.id),
            conversation_id: String(conv.id),
          }),
        ])
      } catch (err) {
        console.error('Broadcast message.deleted error:', err)
      }
    }

    return response.ok({ success: true, message: 'Message deleted.' })
  }

  private async markConversationRead(
    conv: ChatConversation,
    readerSuid: string,
    peerSuid: string,
    requestedUpToMessageId: string
  ): Promise<{
    changed: boolean
    conversationId: string
    upToMessageId: string | null
    readAt: string | null
  }> {
    const effectiveResult = await db.rawQuery<{
      rows: Array<{ effective_id: string | null }>
    }>(
      `SELECT MAX(id)::text AS effective_id
       FROM chat_messages
       WHERE conversation_id = ?
         AND sender_id = ?
         AND id <= LEAST(?::numeric, 9223372036854775807)::bigint`,
      [String(conv.id), peerSuid, requestedUpToMessageId]
    )
    const effectiveMessageId = effectiveResult.rows[0]?.effective_id ?? null
    const conversationId = String(conv.id)

    if (!effectiveMessageId) {
      return {
        changed: false,
        conversationId,
        upToMessageId: null,
        readAt: null,
      }
    }

    const upsertResult = await db.rawQuery<{
      rows: Array<{ last_read_message_id: string; updated_at: string | Date }>
    }>(
      `INSERT INTO chat_reads (conversation_id, user_id, last_read_message_id, updated_at)
       VALUES (?, ?, ?, NOW())
       ON CONFLICT (conversation_id, user_id)
       DO UPDATE SET
         last_read_message_id = EXCLUDED.last_read_message_id,
         updated_at = NOW()
       WHERE chat_reads.last_read_message_id IS NULL
          OR chat_reads.last_read_message_id < EXCLUDED.last_read_message_id
       RETURNING last_read_message_id::text AS last_read_message_id, updated_at`,
      [conversationId, readerSuid, effectiveMessageId]
    )
    const updatedRead = upsertResult.rows[0]

    if (!updatedRead) {
      return {
        changed: false,
        conversationId,
        upToMessageId: effectiveMessageId,
        readAt: null,
      }
    }

    const readAt =
      updatedRead.updated_at instanceof Date
        ? updatedRead.updated_at.toISOString()
        : new Date(updatedRead.updated_at).toISOString()
    const convKey = `dm_${[readerSuid, peerSuid].sort().join('__')}`
    const payload = {
      event: 'conversation.read',
      conversation_id: conversationId,
      conv_key: convKey,
      reader_id: readerSuid,
      up_to_message_id: effectiveMessageId,
      read_at: readAt,
    }
    const isBlocked = await this.hasBlockBetween(readerSuid, peerSuid)
    const broadcasts = [
      ...(!isBlocked
        ? [
            () =>
              transmit.broadcast(`chat/${peerSuid}`, {
                ...payload,
                peer_suid: readerSuid,
              }),
          ]
        : []),
      () =>
        transmit.broadcast(`chat/${readerSuid}`, {
          ...payload,
          peer_suid: peerSuid,
        }),
    ]
    const results = await Promise.allSettled(
      broadcasts.map((broadcast) => Promise.resolve().then(broadcast))
    )
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.warn({ err: result.reason }, 'Conversation read broadcast failed')
      }
    }

    return {
      changed: true,
      conversationId,
      upToMessageId: effectiveMessageId,
      readAt,
    }
  }

  private async hasBlockBetween(firstSuid: string, secondSuid: string): Promise<boolean> {
    try {
      const block = await UserBlock.query()
        .where((query) => {
          query.where('blocker_id', firstSuid as any).where('blocked_id', secondSuid as any)
        })
        .orWhere((query) => {
          query.where('blocker_id', secondSuid as any).where('blocked_id', firstSuid as any)
        })
        .first()

      return Boolean(block)
    } catch (err) {
      console.warn('[CHAT] UserBlock check skipped (table may be pending migration):', err)
      return false
    }
  }

  /**
   * POST /chat/typing
   */
  async typing({ auth, request, response }: HttpContext) {
    const me = auth.getUserOrFail()
    try {
      const payload = await request.validateUsing(typingValidator)
      const senderSuid = String(me.suid)
      let recipients = payload.to_suids.filter((suid) => suid !== senderSuid)

      if (payload.conv_key.startsWith('group_')) {
        const groupId = Number(payload.conv_key.slice('group_'.length))
        if (!Number.isSafeInteger(groupId) || groupId < 1) {
          return response.badRequest({ success: false, message: 'Invalid group ID.' })
        }
        const group = await findChatGroup(groupId)
        if (!group) {
          return response.notFound({ success: false, message: 'Group not found.' })
        }
        if (!canAccessChatGroup(group, senderSuid, me.roleCode)) {
          return response.forbidden({
            success: false,
            message: 'You are not a member of this group.',
          })
        }
        if (!canSendGroupMessages(group, senderSuid, me.roleCode)) {
          return response.forbidden({
            success: false,
            message: 'Only group admins can send messages.',
          })
        }
        const participants = new Set(getChatGroupParticipantSuids(group))
        recipients = recipients.filter((suid) => participants.has(suid))
      } else if (payload.conv_key.startsWith('dm_')) {
        if (recipients.length === 0) return response.ok({ success: true })
        if (me.roleCode === 'STUDENT' || recipients.length !== 1) {
          return response.ok({ success: true })
        }

        const expectedConvKey = `dm_${[senderSuid, recipients[0]].sort().join('__')}`
        if (payload.conv_key !== expectedConvKey) return response.ok({ success: true })
      }

      if (recipients.length === 0) return response.ok({ success: true })

      const rateLimitKey = `${senderSuid}:${payload.conv_key}`
      if (payload.typing) {
        const now = Date.now()
        const lastSentAt = typingRateLimits.get(rateLimitKey)
        if (lastSentAt !== undefined && now - lastSentAt < 1_000) {
          return response.ok({ success: true })
        }
        typingRateLimits.set(rateLimitKey, now)
      }

      const activeUsers = await User.query()
        .whereIn('suid', recipients)
        .where('status', 'APPROVED')
        .select('suid')
      const activeRecipientSuids = activeUsers.map((user) => String(user.suid))
      if (activeRecipientSuids.length === 0) return response.ok({ success: true })

      const blockedRecipients = await UserBlock.query()
        .whereIn('blocker_id', activeRecipientSuids)
        .where('blocked_id', senderSuid)
        .select('blocker_id')
      const blockedRecipientSuids = new Set(
        blockedRecipients.map((block) => String(block.blockerId))
      )
      const deliverTo = activeRecipientSuids.filter((suid) => !blockedRecipientSuids.has(suid))

      const payloadToBroadcast = {
        event: 'typing',
        conv_key: payload.conv_key,
        typing: payload.typing,
        from_user: {
          suid: senderSuid,
          name: me.name,
          avatar: me.avatar ?? null,
        },
        to_suids: recipients,
      }

      const results = await Promise.allSettled(
        deliverTo.map((recipientSuid) =>
          transmit.broadcast(`chat/${recipientSuid}`, payloadToBroadcast)
        )
      )
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.warn({ err: result.reason }, 'Typing broadcast failed')
        }
      }
    } catch (err) {
      if (err instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({
          success: false,
          message: err.messages.map((item: { message: string }) => item.message).join(' '),
        })
      }
      logger.warn({ err }, 'Typing endpoint failed')
      return response.internalServerError({ success: false, message: 'Typing update failed.' })
    }

    return response.ok({ success: true })
  }
}
