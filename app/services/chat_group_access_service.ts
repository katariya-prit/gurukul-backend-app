import db from '@adonisjs/lucid/services/db'

export type ChatGroupRecord = {
  group_id: number | string
  group_name: string
  description?: string | null
  member_ids: Array<number | string> | null
  created_by: number | string | null
  admin_ids: Array<number | string> | null
  settings: ChatGroupSettings | string | null
  avatar: string | null
  ttl_ms: number | string | null
  ttl_since: string | Date | null
  advanced_privacy: boolean
  invite_token: string | null
  invite_created_by: number | string | null
  invite_created_by_admin: boolean
  creator_left: boolean
  created_at: string | Date | null
}

export type ChatGroupSettings = {
  add_members: 'everyone' | 'admins'
  share_invite: 'everyone' | 'admins'
  approve_new: boolean
  send_messages: 'everyone' | 'admins'
  send_history: 'everyone' | 'admins'
  edit_settings: 'everyone' | 'admins'
}

export const defaultChatGroupSettings: ChatGroupSettings = {
  add_members: 'everyone',
  share_invite: 'admins',
  approve_new: false,
  send_messages: 'everyone',
  send_history: 'everyone',
  edit_settings: 'everyone',
}

export function getChatGroupSettings(group: ChatGroupRecord): ChatGroupSettings {
  const value =
    typeof group.settings === 'string'
      ? (JSON.parse(group.settings) as Partial<ChatGroupSettings>)
      : group.settings

  return { ...defaultChatGroupSettings, ...value }
}

export async function findChatGroup(groupId: number): Promise<ChatGroupRecord | undefined> {
  const result = await db.rawQuery<{ rows: ChatGroupRecord[] }>(
    `SELECT group_id, group_name, description, member_ids, created_by, admin_ids, settings, avatar,
            ttl_ms, ttl_since, advanced_privacy, invite_token, invite_created_by,
            invite_created_by_admin, creator_left, created_at
     FROM groups
     WHERE group_id = :groupId
     LIMIT 1`,
    { groupId }
  )

  return result.rows[0]
}

export function getChatGroupParticipantSuids(group: ChatGroupRecord): string[] {
  return Array.from(
    new Set([
      ...(Array.isArray(group.member_ids) ? group.member_ids.map(String) : []),
      ...(group.created_by === null || group.creator_left ? [] : [String(group.created_by)]),
    ])
  )
}

export function isChatGroupMember(group: ChatGroupRecord, userSuid: string): boolean {
  return (
    (!group.creator_left && String(group.created_by ?? '') === userSuid) ||
    Boolean(group.member_ids?.some((suid) => String(suid) === userSuid))
  )
}

export function isChatGroupAdmin(
  group: ChatGroupRecord,
  userSuid: string,
  roleCode: string
): boolean {
  return (
    roleCode === 'SUPER_ADMIN' ||
    (!group.creator_left && String(group.created_by ?? '') === userSuid) ||
    Boolean(group.admin_ids?.some((suid) => String(suid) === userSuid))
  )
}

export function canAccessChatGroup(
  group: ChatGroupRecord,
  userSuid: string,
  roleCode: string
): boolean {
  return roleCode === 'SUPER_ADMIN' || isChatGroupMember(group, userSuid)
}

export function canSendGroupMessages(
  group: ChatGroupRecord,
  userSuid: string,
  roleCode: string
): boolean {
  if (!canAccessChatGroup(group, userSuid, roleCode)) return false
  const settings = getChatGroupSettings(group)
  return settings.send_messages === 'everyone' || isChatGroupAdmin(group, userSuid, roleCode)
}

export function canAddGroupMembers(
  group: ChatGroupRecord,
  userSuid: string,
  roleCode: string
): boolean {
  if (roleCode === 'STUDENT' || !canAccessChatGroup(group, userSuid, roleCode)) return false
  const settings = getChatGroupSettings(group)
  return settings.add_members === 'everyone' || isChatGroupAdmin(group, userSuid, roleCode)
}

export function canShareGroupInvite(
  group: ChatGroupRecord,
  userSuid: string,
  roleCode: string
): boolean {
  if (roleCode === 'STUDENT' || !canAccessChatGroup(group, userSuid, roleCode)) return false
  const settings = getChatGroupSettings(group)
  return settings.share_invite === 'everyone' || isChatGroupAdmin(group, userSuid, roleCode)
}

export function canEditChatGroup(
  group: ChatGroupRecord,
  userSuid: string,
  roleCode: string
): boolean {
  if (!canAccessChatGroup(group, userSuid, roleCode)) return false
  const settings = getChatGroupSettings(group)
  return settings.edit_settings === 'everyone' || isChatGroupAdmin(group, userSuid, roleCode)
}
