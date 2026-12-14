import logger from '@adonisjs/core/services/logger'
import db from '@adonisjs/lucid/services/db'
import transmit from '@adonisjs/transmit/services/main'
import {
  canAddGroupMembers,
  canEditChatGroup,
  canSendGroupMessages,
  canShareGroupInvite,
  getChatGroupParticipantSuids,
  getChatGroupSettings,
  isChatGroupAdmin,
  type ChatGroupRecord,
} from '#services/chat_group_access_service'

export async function broadcastGroupUpdated(
  groupId: number,
  reason: string,
  recipients: string[]
): Promise<void> {
  const targets = Array.from(new Set(recipients))
  const results = await Promise.allSettled(
    targets.map((suid) =>
      transmit.broadcast(`chat/${suid}`, {
        event: 'group.updated',
        group_id: groupId,
        reason,
      })
    )
  )

  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') {
      logger.warn(
        { err: result.reason, recipientSuid: targets[index], groupId, reason },
        'Group update broadcast failed'
      )
    }
  }
}

export async function serializeChatGroup(
  group: ChatGroupRecord,
  currentSuid: string,
  roleCode: string
) {
  const membersSuids = getChatGroupParticipantSuids(group)
  const memberResult = membersSuids.length
    ? await db.rawQuery<{
        rows: Array<{
          suid: number | string
          name: string
          avatar: string | null
          role_code: string
        }>
      }>(
        `SELECT suid, name, avatar, role_code
         FROM users
         WHERE suid = ANY(:suids::bigint[])
         ORDER BY array_position(:suids::bigint[], suid)`,
        { suids: membersSuids }
      )
    : { rows: [] }

  const admins = new Set((group.admin_ids ?? []).map(String))
  if (!group.creator_left && group.created_by !== null) admins.add(String(group.created_by))

  const pendingResult = await db.rawQuery<{ rows: Array<{ count: number | string }> }>(
    `SELECT COUNT(*)::int AS count
     FROM group_join_requests
     WHERE group_id = :groupId AND status = 'pending'`,
    { groupId: group.group_id }
  )

  return {
    id: Number(group.group_id),
    name: group.group_name,
    description: group.description ?? null,
    avatar_url: group.avatar ?? null,
    created_by: group.created_by === null ? null : String(group.created_by),
    my_role: isChatGroupAdmin(group, currentSuid, roleCode) ? 'admin' : 'member',
    settings: getChatGroupSettings(group),
    ttl_ms: group.ttl_ms === null ? null : Number(group.ttl_ms),
    advanced_privacy: Boolean(group.advanced_privacy),
    admin_suids: Array.from(admins),
    members: memberResult.rows.map((member) => ({
      suid: String(member.suid),
      name: member.name,
      avatar: member.avatar,
      role_code: member.role_code,
      is_admin: admins.has(String(member.suid)),
    })),
    pending_count: Number(pendingResult.rows[0]?.count ?? 0),
    can: {
      add_members: canAddGroupMembers(group, currentSuid, roleCode),
      share_invite: canShareGroupInvite(group, currentSuid, roleCode),
      send_messages: canSendGroupMessages(group, currentSuid, roleCode),
      edit_settings: canEditChatGroup(group, currentSuid, roleCode),
    },
  }
}

export function groupHistoryFrom(group: ChatGroupRecord, addedByAdmin: boolean): string {
  const settings = getChatGroupSettings(group)
  return settings.send_history === 'everyone' || addedByAdmin
    ? '-infinity'
    : new Date().toISOString()
}

export function canViewGroupHistory(group: ChatGroupRecord, addedByAdmin: boolean): boolean {
  return getChatGroupSettings(group).send_history === 'everyone' || addedByAdmin
}
