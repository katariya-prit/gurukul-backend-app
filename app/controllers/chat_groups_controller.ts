import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import db from '@adonisjs/lucid/services/db'
import transmit from '@adonisjs/transmit/services/main'
import { errors } from '@vinejs/vine'
import { randomBytes } from 'node:crypto'
import User from '#models/user'
import {
  canAccessChatGroup,
  canAddGroupMembers,
  canEditChatGroup,
  canShareGroupInvite,
  defaultChatGroupSettings,
  findChatGroup,
  getChatGroupParticipantSuids,
  getChatGroupSettings,
  isChatGroupAdmin,
  isChatGroupMember,
  type ChatGroupRecord,
} from '#services/chat_group_access_service'
import { broadcastGroupUpdated, serializeChatGroup } from '#services/chat_group_service'
import { buildStoredAttachment } from '#services/chat_attachment_service'
import {
  chatDmSettingsValidator,
  chatGroupAdminValidator,
  chatGroupDetailsValidator,
  chatGroupMembersValidator,
  chatGroupSettingsValidator,
} from '#validators/chat'

type RawQueryExecutor = Pick<typeof db, 'rawQuery'>
const maxBigIntId = 9_223_372_036_854_775_807n

function parseId(value: unknown): number | null {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function isValidSuid(value: string): boolean {
  if (!/^\d+$/.test(value)) return false
  const parsed = BigInt(value)
  return parsed > 0n && parsed <= maxBigIntId
}

function validationMessage(error: unknown): string {
  if (error instanceof errors.E_VALIDATION_ERROR) {
    return error.messages.map((item: { message: string }) => item.message).join(' ')
  }
  return 'Invalid request.'
}

function groupRecord(rows: ChatGroupRecord[]): ChatGroupRecord | undefined {
  return rows[0]
}

function memberIds(group: ChatGroupRecord): string[] {
  return Array.from(new Set((group.member_ids ?? []).map(String)))
}

function adminIds(group: ChatGroupRecord): string[] {
  return Array.from(new Set((group.admin_ids ?? []).map(String)))
}

function createInviteToken(): string {
  return randomBytes(32).toString('base64url')
}

function canSeeHistory(group: ChatGroupRecord, addedByAdmin: boolean): boolean {
  return getChatGroupSettings(group).send_history === 'everyone' || addedByAdmin
}

function historyFrom(seeHistory: boolean): string {
  return seeHistory ? '-infinity' : new Date().toISOString()
}

async function loadGroupForTransaction(
  trx: RawQueryExecutor,
  groupId: number
): Promise<ChatGroupRecord | undefined> {
  const result = await trx.rawQuery<{ rows: ChatGroupRecord[] }>(
    `SELECT group_id, group_name, description, member_ids, created_by, admin_ids, settings, avatar,
            ttl_ms, ttl_since, advanced_privacy, invite_token, invite_created_by,
            invite_created_by_admin, creator_left, created_at
     FROM groups
     WHERE group_id = :groupId
     FOR UPDATE`,
    { groupId }
  )
  return groupRecord(result.rows)
}

async function loadApprovedUsers(suids: string[]): Promise<string[] | null> {
  if (suids.length === 0) return []
  if (suids.some((suid) => !isValidSuid(suid))) return null
  const result = await db.rawQuery<{ rows: Array<{ suid: number | string }> }>(
    `SELECT suid
     FROM users
     WHERE suid = ANY(:suids::bigint[]) AND status = 'APPROVED'`,
    { suids }
  )
  const found = result.rows.map((row) => String(row.suid))
  return found.length === suids.length ? found : null
}

async function selectLongestStandingMember(
  trx: RawQueryExecutor,
  groupId: number,
  suids: string[]
): Promise<string | null> {
  if (suids.length === 0) return null
  const result = await trx.rawQuery<{ rows: Array<{ suid: number | string }> }>(
    `SELECT suid
     FROM group_member_history
     WHERE group_id = :groupId AND suid = ANY(:suids::bigint[]) AND left_at IS NULL
     ORDER BY joined_at ASC, suid ASC
     LIMIT 1`,
    { groupId, suids }
  )
  return result.rows[0] ? String(result.rows[0].suid) : null
}

async function persistMembership(
  trx: RawQueryExecutor,
  groupId: number,
  nextMembers: string[],
  nextAdmins: string[],
  creatorLeft: boolean,
  removedSuid?: string
): Promise<void> {
  await trx.rawQuery(
    `UPDATE groups
     SET member_ids = :members::bigint[],
         admin_ids = :admins::bigint[],
         creator_left = :creatorLeft,
         updated_at = NOW()
     WHERE group_id = :groupId`,
    {
      groupId,
      members: nextMembers,
      admins: nextAdmins,
      creatorLeft,
    }
  )
  if (removedSuid) {
    await trx.rawQuery(
      `UPDATE group_member_history
       SET left_at = NOW()
       WHERE group_id = :groupId AND suid = :suid AND left_at IS NULL`,
      { groupId, suid: removedSuid }
    )
  }
}

async function addMemberHistory(
  trx: RawQueryExecutor,
  groupId: number,
  suids: string[],
  seeHistory: boolean
): Promise<void> {
  for (const suid of suids) {
    await trx.rawQuery(
      `INSERT INTO group_member_history (group_id, suid, history_from, joined_at, left_at)
       VALUES (:groupId, :suid, :historyFrom::timestamptz, NOW(), NULL)
       ON CONFLICT (group_id, suid)
       DO UPDATE SET history_from = EXCLUDED.history_from, joined_at = NOW(), left_at = NULL`,
      { groupId, suid, historyFrom: historyFrom(seeHistory) }
    )
  }
}

export default class ChatGroupsController {
  async show({ auth, params, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    if (!groupId) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group ID.' })
    }
    try {
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!canAccessChatGroup(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'You are not a member of this group.' })
      }
      return response.ok({
        success: true,
        data: await serializeChatGroup(group, String(user.suid), user.roleCode),
      })
    } catch (error) {
      logger.error({ err: error, groupId }, 'Could not load chat group')
      return response.internalServerError({ success: false, message: 'Could not load group.' })
    }
  }

  async update({ auth, params, request, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    if (!groupId) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group ID.' })
    }
    try {
      const payload = await request.validateUsing(chatGroupDetailsValidator)
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!canEditChatGroup(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'You cannot edit this group.' })
      }

      let avatarUrl: string | null | undefined
      if (payload.avatar) {
        const result = buildStoredAttachment(payload.avatar, String(user.suid))
        if ('error' in result) {
          if (result.error === 'Cloudinary upload configuration is unavailable.') {
            return response.serviceUnavailable({ success: false, message: result.error })
          }
          return response.unprocessableEntity({ success: false, message: result.error })
        }
        if (result.attachment.kind !== 'image') {
          return response.unprocessableEntity({
            success: false,
            message: 'Group avatar must be an image upload.',
          })
        }
        avatarUrl = result.attachment.url
      } else if (payload.avatar === null) {
        avatarUrl = null
      }

      const values: unknown[] = []
      const assignments: string[] = []
      if (payload.name !== undefined) {
        assignments.push(`group_name = ?`)
        values.push(payload.name)
      }
      if (payload.description !== undefined) {
        assignments.push(`description = ?`)
        values.push(payload.description)
      }
      if (avatarUrl !== undefined) {
        assignments.push(`avatar = ?`)
        values.push(avatarUrl)
      }
      if (payload.ttl_ms !== undefined) {
        assignments.push(`ttl_ms = ?`)
        assignments.push(`ttl_since = CASE WHEN ?::bigint IS NULL THEN NULL ELSE NOW() END`)
        values.push(payload.ttl_ms, payload.ttl_ms)
      }
      if (payload.advanced_privacy !== undefined) {
        assignments.push(`advanced_privacy = ?`)
        values.push(payload.advanced_privacy)
      }
      assignments.push(`updated_at = NOW()`)
      values.push(groupId)
      await db.rawQuery(
        `UPDATE groups SET ${assignments.join(', ')} WHERE group_id = ?`,
        values
      )

      await broadcastGroupUpdated(
        groupId,
        'details_updated',
        getChatGroupParticipantSuids(group)
      )
      const updated = await findChatGroup(groupId)
      if (!updated) return response.notFound({ success: false, message: 'Group not found.' })
      return response.ok({
        success: true,
        data: await serializeChatGroup(updated, String(user.suid), user.roleCode),
      })
    } catch (error) {
      if (error instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({ success: false, message: validationMessage(error) })
      }
      logger.error({ err: error, groupId }, 'Could not update chat group')
      return response.internalServerError({ success: false, message: 'Could not update group.' })
    }
  }

  async updateSettings({ auth, params, request, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    if (!groupId) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group ID.' })
    }
    try {
      const payload = await request.validateUsing(chatGroupSettingsValidator)
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!isChatGroupAdmin(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'Only group admins can edit settings.' })
      }

      const settings = { ...defaultChatGroupSettings, ...getChatGroupSettings(group), ...payload }
      await db.rawQuery(
        `UPDATE groups SET settings = :settings::jsonb, updated_at = NOW() WHERE group_id = :groupId`,
        { groupId, settings: JSON.stringify(settings) }
      )
      await broadcastGroupUpdated(groupId, 'settings_updated', getChatGroupParticipantSuids(group))
      const updated = await findChatGroup(groupId)
      if (!updated) return response.notFound({ success: false, message: 'Group not found.' })
      return response.ok({
        success: true,
        data: await serializeChatGroup(updated, String(user.suid), user.roleCode),
      })
    } catch (error) {
      if (error instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({ success: false, message: validationMessage(error) })
      }
      logger.error({ err: error, groupId }, 'Could not update chat group settings')
      return response.internalServerError({ success: false, message: 'Could not update settings.' })
    }
  }

  async updateAdmin({ auth, params, request, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    const targetSuid = String(params.suid ?? '')
    if (!groupId || !isValidSuid(targetSuid)) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group or user ID.' })
    }
    try {
      const payload = await request.validateUsing(chatGroupAdminValidator)
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!isChatGroupAdmin(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'Only group admins can manage admins.' })
      }
      const target = await User.query().where('suid', targetSuid).where('status', 'APPROVED').first()
      if (!target || !isChatGroupMember(group, targetSuid)) {
        return response.unprocessableEntity({
          success: false,
          message: 'Only an approved group member can be an admin.',
        })
      }
      if (
        targetSuid === String(group.created_by) &&
        !group.creator_left &&
        !payload.is_admin
      ) {
        return response.forbidden({ success: false, message: 'The active group creator cannot be demoted.' })
      }

      const admins = new Set(adminIds(group))
      if (payload.is_admin) admins.add(targetSuid)
      else {
        admins.delete(targetSuid)
        const activeCreatorIsAdmin =
          !group.creator_left && group.created_by !== null && String(group.created_by) !== targetSuid
        if (!activeCreatorIsAdmin && admins.size === 0) {
          const candidate = await selectLongestStandingMember(
            db,
            groupId,
            memberIds(group).filter((suid) => suid !== targetSuid)
          )
          if (!candidate) {
            return response.unprocessableEntity({
              success: false,
              message: 'A group must keep at least one admin.',
            })
          }
          admins.add(candidate)
        }
      }
      await db.rawQuery(
        `UPDATE groups SET admin_ids = :admins::bigint[], updated_at = NOW() WHERE group_id = :groupId`,
        { groupId, admins: Array.from(admins) }
      )
      await broadcastGroupUpdated(groupId, 'admins_updated', getChatGroupParticipantSuids(group))
      const updated = await findChatGroup(groupId)
      if (!updated) return response.notFound({ success: false, message: 'Group not found.' })
      return response.ok({
        success: true,
        data: await serializeChatGroup(updated, String(user.suid), user.roleCode),
      })
    } catch (error) {
      if (error instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({ success: false, message: validationMessage(error) })
      }
      logger.error({ err: error, groupId, targetSuid }, 'Could not update chat group admin')
      return response.internalServerError({ success: false, message: 'Could not update admin.' })
    }
  }

  async addMembers({ auth, params, request, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    if (!groupId) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group ID.' })
    }
    try {
      const payload = await request.validateUsing(chatGroupMembersValidator)
      if (payload.suids.some((suid) => !isValidSuid(suid))) {
        return response.unprocessableEntity({ success: false, message: 'Invalid member SUID.' })
      }
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!canAddGroupMembers(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'You cannot add members to this group.' })
      }
      const approved = await loadApprovedUsers(payload.suids)
      if (!approved) {
        return response.notFound({ success: false, message: 'One or more approved users were not found.' })
      }

      let recipients = getChatGroupParticipantSuids(group)
      let changed = false
      await db.transaction(async (trx) => {
        const locked = await loadGroupForTransaction(trx, groupId)
        if (!locked) throw new Error('Group not found.')
        const existing = new Set(memberIds(locked))
        const additions = approved.filter(
          (suid) => !existing.has(suid) && !(String(locked.created_by) === suid && !locked.creator_left)
        )
        if (additions.length === 0) return
        changed = true
        const nextMembers = Array.from(existing).concat(additions)
        await trx.rawQuery(
          `UPDATE groups SET member_ids = :members::bigint[], updated_at = NOW() WHERE group_id = :groupId`,
          { groupId, members: nextMembers }
        )
        await addMemberHistory(
          trx,
          groupId,
          additions,
          canSeeHistory(locked, isChatGroupAdmin(locked, String(user.suid), user.roleCode))
        )
        recipients = Array.from(
          new Set([...getChatGroupParticipantSuids(locked), ...additions])
        )
      })

      if (changed) await broadcastGroupUpdated(groupId, 'members_added', recipients)
      const updated = await findChatGroup(groupId)
      if (!updated) return response.notFound({ success: false, message: 'Group not found.' })
      return response.ok({
        success: true,
        data: await serializeChatGroup(updated, String(user.suid), user.roleCode),
      })
    } catch (error) {
      if (error instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({ success: false, message: validationMessage(error) })
      }
      logger.error({ err: error, groupId }, 'Could not add chat group members')
      return response.internalServerError({ success: false, message: 'Could not add members.' })
    }
  }

  async removeMember({ auth, params, response }: HttpContext) {
    return this.changeMembership(auth, params, response, false)
  }

  async leave({ auth, params, response }: HttpContext) {
    return this.changeMembership(auth, params, response, true)
  }

  private async changeMembership(
    auth: HttpContext['auth'],
    params: HttpContext['params'],
    response: HttpContext['response'],
    leaving: boolean
  ) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    const targetSuid = leaving ? String(user.suid) : String(params.suid ?? '')
    if (!groupId || !isValidSuid(targetSuid)) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group or user ID.' })
    }
    try {
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (leaving) {
        if (!isChatGroupMember(group, targetSuid)) {
          return response.forbidden({ success: false, message: 'You are not a member of this group.' })
        }
      } else if (!isChatGroupAdmin(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'Only group admins can remove members.' })
      }
      if (!leaving && targetSuid === String(group.created_by) && !group.creator_left) {
        return response.forbidden({ success: false, message: 'The active group creator cannot be removed.' })
      }

      const beforeRecipients = getChatGroupParticipantSuids(group)
      let nextRecipients = beforeRecipients
      await db.transaction(async (trx) => {
        const locked = await loadGroupForTransaction(trx, groupId)
        if (!locked) throw new Error('Group not found.')
        const currentMembers = memberIds(locked)
        if (!isChatGroupMember(locked, targetSuid)) {
          throw new Error('The target is not a group member.')
        }
        const removedCreator = targetSuid === String(locked.created_by)
        const nextMembers = currentMembers.filter((suid) => suid !== targetSuid)
        const nextAdmins = adminIds(locked).filter((suid) => suid !== targetSuid)
        const creatorLeft = locked.creator_left || (leaving && removedCreator)
        const creatorIsAdmin =
          !creatorLeft && locked.created_by !== null && String(locked.created_by) !== targetSuid

        if (!creatorIsAdmin && nextAdmins.length === 0) {
          const promoted = await selectLongestStandingMember(trx, groupId, nextMembers)
          if (!promoted) {
            throw new Error('A group cannot be left without another member to make an admin.')
          }
          nextAdmins.push(promoted)
        }

        await persistMembership(
          trx,
          groupId,
          nextMembers,
          nextAdmins,
          creatorLeft,
          targetSuid
        )
        const after = await loadGroupForTransaction(trx, groupId)
        nextRecipients = Array.from(
          new Set([...beforeRecipients, ...(after ? getChatGroupParticipantSuids(after) : []), targetSuid])
        )
      })

      await broadcastGroupUpdated(groupId, leaving ? 'member_left' : 'member_removed', nextRecipients)
      const updated = await findChatGroup(groupId)
      return response.ok({
        success: true,
        data: updated
          ? await serializeChatGroup(updated, String(user.suid), user.roleCode)
          : null,
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'The target is not a group member.') {
        return response.notFound({ success: false, message: error.message })
      }
      if (error instanceof Error && error.message === 'Group not found.') {
        return response.notFound({ success: false, message: error.message })
      }
      if (error instanceof Error && error.message.includes('cannot be left')) {
        return response.unprocessableEntity({ success: false, message: error.message })
      }
      logger.error({ err: error, groupId, targetSuid }, 'Could not change chat group membership')
      return response.internalServerError({
        success: false,
        message: 'Could not change group membership.',
      })
    }
  }

  async invite({ auth, params, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    if (!groupId) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group ID.' })
    }
    try {
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!canShareGroupInvite(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'You cannot share this group invite.' })
      }

      let token = group.invite_token
      let created = false
      if (!token) {
        await db.transaction(async (trx) => {
          const locked = await loadGroupForTransaction(trx, groupId)
          if (!locked) throw new Error('Group not found.')
          token = locked.invite_token || createInviteToken()
          if (!locked.invite_token) {
            created = true
            await trx.rawQuery(
              `UPDATE groups
               SET invite_token = :token,
                   invite_created_by = :suid,
                   invite_created_by_admin = :isAdmin,
                   updated_at = NOW()
               WHERE group_id = :groupId`,
              {
                groupId,
                token,
                suid: String(user.suid),
                isAdmin: isChatGroupAdmin(locked, String(user.suid), user.roleCode),
              }
            )
          }
        })
      }
      if (!token) throw new Error('Could not create an invite token.')
      if (created) {
        await broadcastGroupUpdated(groupId, 'invite_created', getChatGroupParticipantSuids(group))
      }
      return response.ok({ success: true, data: { token } })
    } catch (error) {
      logger.error({ err: error, groupId }, 'Could not create chat group invite')
      return response.internalServerError({ success: false, message: 'Could not create invite.' })
    }
  }

  async resetInvite({ auth, params, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    if (!groupId) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group ID.' })
    }
    try {
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!isChatGroupAdmin(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'Only group admins can reset invites.' })
      }
      await db.rawQuery(
        `UPDATE groups
         SET invite_token = NULL, invite_created_by = NULL,
             invite_created_by_admin = false, updated_at = NOW()
         WHERE group_id = :groupId`,
        { groupId }
      )
      await broadcastGroupUpdated(groupId, 'invite_reset', getChatGroupParticipantSuids(group))
      return response.ok({ success: true, data: null })
    } catch (error) {
      logger.error({ err: error, groupId }, 'Could not reset chat group invite')
      return response.internalServerError({ success: false, message: 'Could not reset invite.' })
    }
  }

  async joinInvite({ auth, params, response }: HttpContext) {
    const user = auth.getUserOrFail()
    if (user.status !== 'APPROVED') {
      return response.forbidden({ success: false, message: 'Only approved users can join groups.' })
    }
    const token = String(params.token ?? '')
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      return response.notFound({ success: false, message: 'Invite not found.' })
    }
    try {
      const result = await db.transaction(async (trx) => {
        const found = await trx.rawQuery<{ rows: ChatGroupRecord[] }>(
          `SELECT group_id, group_name, description, member_ids, created_by, admin_ids, settings, avatar,
                  ttl_ms, ttl_since, advanced_privacy, invite_token, invite_created_by,
                  invite_created_by_admin, creator_left, created_at
           FROM groups
           WHERE invite_token = :token
           FOR UPDATE`,
          { token }
        )
        const group = groupRecord(found.rows)
        if (!group) throw new Error('Invite not found.')
        const groupId = Number(group.group_id)
        const currentSuid = String(user.suid)
        if (isChatGroupMember(group, currentSuid)) {
          return {
            groupId,
            status: 'joined' as const,
            recipients: [] as string[],
            changed: false,
          }
        }
        const recipients = getChatGroupParticipantSuids(group)
        const settings = getChatGroupSettings(group)
        if (settings.approve_new) {
          const requestResult = await trx.rawQuery<{ rows: Array<{ inserted: boolean }> }>(
            `INSERT INTO group_join_requests (group_id, suid, status, requested_at)
             VALUES (:groupId, :suid, 'pending', NOW())
             ON CONFLICT (group_id, suid)
             DO UPDATE SET status = 'pending', requested_at = NOW(), resolved_at = NULL, resolved_by = NULL
             WHERE group_join_requests.status <> 'pending'
             RETURNING TRUE AS inserted`,
            { groupId, suid: currentSuid }
          )
          return {
            groupId,
            status: 'pending' as const,
            recipients,
            changed: requestResult.rows.length > 0,
          }
        }

        const nextMembers = Array.from(new Set([...memberIds(group), currentSuid]))
        await trx.rawQuery(
          `UPDATE groups SET member_ids = :members::bigint[], updated_at = NOW() WHERE group_id = :groupId`,
          { groupId, members: nextMembers }
        )
        await addMemberHistory(
          trx,
          groupId,
          [currentSuid],
          canSeeHistory(group, Boolean(group.invite_created_by_admin))
        )
        return {
          groupId,
          status: 'joined' as const,
          recipients: Array.from(new Set([...recipients, currentSuid])),
          changed: true,
        }
      })
      if (result.changed) {
        await broadcastGroupUpdated(
          result.groupId,
          result.status === 'pending' ? 'join_request_created' : 'member_joined',
          result.recipients
        )
      }
      return response.ok({
        success: true,
        data: { status: result.status, group_id: result.groupId },
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'Invite not found.') {
        return response.notFound({ success: false, message: error.message })
      }
      logger.error({ err: error }, 'Could not join chat group from invite')
      return response.internalServerError({ success: false, message: 'Could not join group.' })
    }
  }

  async requests({ auth, params, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    if (!groupId) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group ID.' })
    }
    try {
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!isChatGroupAdmin(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'Only group admins can view requests.' })
      }
      const result = await db.rawQuery(
        `SELECT r.suid::text AS suid, u.name, u.avatar, u.role_code,
                r.requested_at
         FROM group_join_requests r
         JOIN users u ON u.suid = r.suid
         WHERE r.group_id = :groupId AND r.status = 'pending'
         ORDER BY r.requested_at ASC`,
        { groupId }
      )
      return response.ok({
        success: true,
        data: result.rows.map((row: Record<string, unknown>) => ({
          suid: String(row['suid']),
          name: row['name'],
          avatar: row['avatar'],
          role_code: row['role_code'],
          requested_at: new Date(row['requested_at'] as string | Date).toISOString(),
        })),
      })
    } catch (error) {
      logger.error({ err: error, groupId }, 'Could not load chat join requests')
      return response.internalServerError({ success: false, message: 'Could not load requests.' })
    }
  }

  async approveRequest({ auth, params, response }: HttpContext) {
    return this.resolveRequest(auth, params, response, true)
  }

  async rejectRequest({ auth, params, response }: HttpContext) {
    return this.resolveRequest(auth, params, response, false)
  }

  private async resolveRequest(
    auth: HttpContext['auth'],
    params: HttpContext['params'],
    response: HttpContext['response'],
    approve: boolean
  ) {
    const user = auth.getUserOrFail()
    const groupId = parseId(params.id)
    const targetSuid = String(params.suid ?? '')
    if (!groupId || !isValidSuid(targetSuid)) {
      return response.unprocessableEntity({ success: false, message: 'Invalid group or user ID.' })
    }
    try {
      const group = await findChatGroup(groupId)
      if (!group) return response.notFound({ success: false, message: 'Group not found.' })
      if (!isChatGroupAdmin(group, String(user.suid), user.roleCode)) {
        return response.forbidden({ success: false, message: 'Only group admins can resolve requests.' })
      }
      const target = await User.query().where('suid', targetSuid).where('status', 'APPROVED').first()
      if (!target) return response.notFound({ success: false, message: 'Join request not found.' })

      await db.transaction(async (trx) => {
        const locked = await loadGroupForTransaction(trx, groupId)
        if (!locked) throw new Error('Group not found.')
        const requestRow = await trx.rawQuery<{ rows: Array<{ suid: number | string }> }>(
          `SELECT suid
           FROM group_join_requests
           WHERE group_id = :groupId AND suid = :suid AND status = 'pending'
           FOR UPDATE`,
          { groupId, suid: targetSuid }
        )
        if (requestRow.rows.length === 0) throw new Error('Join request not found.')
        await trx.rawQuery(
          `UPDATE group_join_requests
           SET status = :status, resolved_at = NOW(), resolved_by = :resolvedBy
           WHERE group_id = :groupId AND suid = :suid`,
          {
            groupId,
            suid: targetSuid,
            status: approve ? 'approved' : 'rejected',
            resolvedBy: String(user.suid),
          }
        )
        if (approve && !isChatGroupMember(locked, targetSuid)) {
          const nextMembers = Array.from(new Set([...memberIds(locked), targetSuid]))
          await trx.rawQuery(
            `UPDATE groups SET member_ids = :members::bigint[], updated_at = NOW() WHERE group_id = :groupId`,
            { groupId, members: nextMembers }
          )
          await addMemberHistory(trx, groupId, [targetSuid], true)
        }
      })
      await broadcastGroupUpdated(
        groupId,
        approve ? 'join_request_approved' : 'join_request_rejected',
        Array.from(new Set([...getChatGroupParticipantSuids(group), ...(approve ? [targetSuid] : [])]))
      )
      const updated = await findChatGroup(groupId)
      return response.ok({
        success: true,
        data: updated
          ? await serializeChatGroup(updated, String(user.suid), user.roleCode)
          : null,
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'Join request not found.') {
        return response.notFound({ success: false, message: error.message })
      }
      logger.error({ err: error, groupId, targetSuid }, 'Could not resolve chat join request')
      return response.internalServerError({ success: false, message: 'Could not resolve request.' })
    }
  }

  async dmSettings({ auth, params, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const peerSuid = String(params.suid ?? '')
    if (!isValidSuid(peerSuid) || peerSuid === String(user.suid)) {
      return response.unprocessableEntity({ success: false, message: 'Invalid peer SUID.' })
    }
    try {
      const conversation = await this.findDmConversation(String(user.suid), peerSuid)
      if (!conversation) {
        return response.notFound({ success: false, message: 'Direct conversation not found.' })
      }
      const result = await db.rawQuery<{
        rows: Array<{ ttl_ms: number | string | null; advanced_privacy: boolean }>
      }>(
        `SELECT ttl_ms, advanced_privacy
         FROM chat_conversation_settings
         WHERE conversation_id = :conversationId`,
        { conversationId: conversation.id }
      )
      const settings = result.rows[0]
      return response.ok({
        success: true,
        data: {
          ttl_ms: settings?.ttl_ms === null || settings?.ttl_ms === undefined
            ? null
            : Number(settings.ttl_ms),
          advanced_privacy: Boolean(settings?.advanced_privacy),
        },
      })
    } catch (error) {
      logger.error({ err: error, peerSuid }, 'Could not load direct chat settings')
      return response.internalServerError({ success: false, message: 'Could not load chat settings.' })
    }
  }

  async updateDmSettings({ auth, params, request, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const mySuid = String(user.suid)
    const peerSuid = String(params.suid ?? '')
    if (!isValidSuid(peerSuid) || peerSuid === mySuid) {
      return response.unprocessableEntity({ success: false, message: 'Invalid peer SUID.' })
    }
    try {
      const payload = await request.validateUsing(chatDmSettingsValidator)
      const conversation = await this.findDmConversation(mySuid, peerSuid)
      if (!conversation) {
        return response.notFound({ success: false, message: 'Direct conversation not found.' })
      }
      const current = await db.rawQuery<{
        rows: Array<{ ttl_ms: number | string | null; advanced_privacy: boolean }>
      }>(
        `SELECT ttl_ms, advanced_privacy FROM chat_conversation_settings WHERE conversation_id = :id`,
        { id: conversation.id }
      )
      const oldSettings = current.rows[0]
      const ttlMs =
        payload.ttl_ms === undefined
          ? oldSettings?.ttl_ms ?? null
          : payload.ttl_ms === null
            ? null
            : payload.ttl_ms
      const ttlSince =
        payload.ttl_ms === undefined
          ? undefined
          : payload.ttl_ms === null
            ? null
            : new Date().toISOString()
      const advancedPrivacy = payload.advanced_privacy ?? oldSettings?.advanced_privacy ?? false

      await db.rawQuery(
        `INSERT INTO chat_conversation_settings
           (conversation_id, ttl_ms, ttl_since, advanced_privacy, updated_at)
         VALUES (
           :conversationId,
           :ttlMs,
           CASE WHEN :ttlSinceProvided::boolean THEN :ttlSince::timestamptz ELSE NULL END,
           :advancedPrivacy,
           NOW()
         )
         ON CONFLICT (conversation_id)
         DO UPDATE SET
           ttl_ms = EXCLUDED.ttl_ms,
           ttl_since = CASE
             WHEN :ttlSinceProvided::boolean THEN EXCLUDED.ttl_since
             ELSE chat_conversation_settings.ttl_since
           END,
           advanced_privacy = EXCLUDED.advanced_privacy,
           updated_at = NOW()`,
        {
          conversationId: conversation.id,
          ttlMs,
          ttlSince: ttlSince ?? null,
          ttlSinceProvided: ttlSince !== undefined,
          advancedPrivacy,
        }
      )

      const broadcasts = [
        [mySuid, peerSuid],
        [peerSuid, mySuid],
      ] as const
      const results = await Promise.allSettled(
        broadcasts.map(([recipientSuid, otherSuid]) =>
          transmit.broadcast(`chat/${recipientSuid}`, {
            event: 'dm.settings.updated',
            peer_suid: otherSuid,
            ttl_ms: ttlMs === null ? null : Number(ttlMs),
            advanced_privacy: advancedPrivacy,
          })
        )
      )
      for (const result of results) {
        if (result.status === 'rejected') {
          logger.warn({ err: result.reason }, 'Direct chat settings broadcast failed')
        }
      }
      return response.ok({
        success: true,
        data: {
          ttl_ms: ttlMs === null ? null : Number(ttlMs),
          advanced_privacy: advancedPrivacy,
        },
      })
    } catch (error) {
      if (error instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({ success: false, message: validationMessage(error) })
      }
      logger.error({ err: error, peerSuid }, 'Could not update direct chat settings')
      return response.internalServerError({ success: false, message: 'Could not update chat settings.' })
    }
  }

  private async findDmConversation(mySuid: string, peerSuid: string) {
    if (!isValidSuid(peerSuid) || peerSuid === mySuid) return null
    const myId = BigInt(mySuid)
    const peerId = BigInt(peerSuid)
    const lowId = myId < peerId ? mySuid : peerSuid
    const highId = myId < peerId ? peerSuid : mySuid
    const result = await db.rawQuery<{ rows: Array<{ id: number | string }> }>(
      `SELECT id
       FROM chat_conversations
       WHERE user_low_id = :lowId AND user_high_id = :highId
       LIMIT 1`,
      { lowId, highId }
    )
    return result.rows[0] ?? null
  }
}
