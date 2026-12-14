import type { HttpContext } from '@adonisjs/core/http'
import db from '@adonisjs/lucid/services/db'
import {
  findChatGroup,
  getChatGroupParticipantSuids,
  getChatGroupSettings,
  isChatGroupAdmin,
} from '#services/chat_group_access_service'
import { broadcastGroupUpdated } from '#services/chat_group_service'
import { createGroupValidator, updateGroupValidator } from '#validators/group'

async function getMembersForGroup(memberIds: number[]) {
  if (!memberIds || memberIds.length === 0) return []

  const result = await db.rawQuery(
    `SELECT suid, name, role_code, avatar
     FROM users
     WHERE suid = ANY(?::bigint[])
     ORDER BY array_position(?::bigint[], suid)`,
    [memberIds, memberIds]
  )
  return result.rows as any[]
}

async function getCreatedByName(createdBy: number | null) {
  if (!createdBy) return null
  const result = await db.rawQuery(`SELECT name FROM users WHERE suid = ?`, [createdBy])
  return result.rows[0]?.name ?? null
}

export default class GroupsController {
  async members({ response }: HttpContext) {
    try {
      const users = await db
        .from('users')
        .select('suid', 'name', 'role_code')
        .where('status', 'APPROVED')
        .orderBy('name', 'asc')

      return response.ok({ success: true, data: users })
    } catch (error: any) {
      return response.internalServerError({
        success: false,
        message: error.message || 'Failed to fetch group members',
      })
    }
  }

  async index({ response }: HttpContext) {
    try {
      const groupsRes = await db.rawQuery(
        `SELECT group_id, group_name, description, member_ids, created_by, created_at
         FROM groups
         ORDER BY created_at DESC`
      )

      const data = await Promise.all(
        (groupsRes.rows as any[]).map(async (g) => {
          const [members, createdByName] = await Promise.all([
            getMembersForGroup(g.member_ids),
            getCreatedByName(g.created_by),
          ])

          return {
            group_id: g.group_id,
            group_name: g.group_name,
            description: g.description,
            created_by: g.created_by,
            created_by_name: createdByName,
            members,
            created_at: g.created_at,
          }
        })
      )

      return response.ok({ success: true, data })
    } catch (error: any) {
      return response.internalServerError({
        success: false,
        message: error.message || 'Failed to fetch groups',
      })
    }
  }

  async show({ params, response }: HttpContext) {
    try {
      const groupRes = await db.rawQuery(
        `SELECT group_id, group_name, description, member_ids, created_by, created_at
         FROM groups
         WHERE group_id = ?`,
        [params.id]
      )

      if (groupRes.rows.length === 0) {
        return response.notFound({ success: false, message: 'Group મળ્યું નથી.' })
      }

      const g = groupRes.rows[0]
      const [members, createdByName] = await Promise.all([
        getMembersForGroup(g.member_ids),
        getCreatedByName(g.created_by),
      ])

      const data = {
        group_id: g.group_id,
        group_name: g.group_name,
        description: g.description,
        created_by: g.created_by,
        created_by_name: createdByName,
        members,
        created_at: g.created_at,
      }

      return response.ok({ success: true, data })
    } catch (error: any) {
      return response.internalServerError({
        success: false,
        message: error.message || 'Failed to fetch group',
      })
    }
  }

  async byMember({ params, auth, response }: HttpContext) {
    try {
      const suid = Number(params.suid)
      const currentUser = auth.getUserOrFail()

      if (currentUser.roleCode !== 'SUPER_ADMIN' && suid !== Number(currentUser.suid)) {
        return response.forbidden({ success: false, message: 'You can only view your own groups.' })
      }

      if (!Number.isSafeInteger(suid) || suid <= 0) {
        return response.badRequest({ success: false, message: 'Invalid user ID.' })
      }

      const groupsRes = await db.rawQuery(
        `SELECT group_id, group_name, description, member_ids, created_by, created_at
         FROM groups
         WHERE ?::bigint = ANY(member_ids)
            OR (created_by = ?::bigint AND creator_left = false)
         ORDER BY created_at DESC`,
        [suid, suid]
      )

      const data = await Promise.all(
        (groupsRes.rows as any[]).map(async (g) => {
          const [members, createdByName] = await Promise.all([
            getMembersForGroup(g.member_ids),
            getCreatedByName(g.created_by),
          ])

          return {
            group_id: g.group_id,
            group_name: g.group_name,
            description: g.description,
            created_by: g.created_by,
            created_by_name: createdByName,
            member_ids: g.member_ids,
            members,
            created_at: g.created_at,
            is_leader: Array.isArray(g.member_ids) && Number(g.member_ids[0]) === suid,
          }
        })
      )

      return response.ok({ success: true, data })
    } catch (error: any) {
      return response.internalServerError({
        success: false,
        message: error.message || 'Failed to fetch your groups',
      })
    }
  }

  async store({ request, auth, response }: HttpContext) {
    try {
      const payload = await request.validateUsing(createGroupValidator)
      const createdBy = auth.user!.suid

      const g = await db.transaction(async (trx) => {
        const bindings: (string | string[])[] = [payload.group_name]
        const descriptionValue = payload.description
        const descriptionPlaceholder =
          descriptionValue === undefined || descriptionValue === null ? 'NULL' : '?'
        if (descriptionValue !== undefined && descriptionValue !== null) {
          bindings.push(descriptionValue)
        }
        bindings.push(payload.member_ids.map(String), String(createdBy))
        const result = await trx.rawQuery(
          `INSERT INTO groups (group_name, description, member_ids, created_by, created_at, updated_at)
           VALUES (?, ${descriptionPlaceholder}, ?::bigint[], ?, NOW(), NOW())
           RETURNING group_id, group_name, description, member_ids, created_by, created_at`,
          bindings
        )
        const row = result.rows[0]
        const members = new Set([
          ...payload.member_ids.map(String),
          String(createdBy),
        ])
        for (const suid of members) {
          await trx.rawQuery(
            `INSERT INTO group_member_history (group_id, suid, history_from, joined_at, left_at)
             VALUES (:groupId, :suid, '-infinity'::timestamptz, NOW(), NULL)
             ON CONFLICT (group_id, suid) DO NOTHING`,
            { groupId: row.group_id, suid }
          )
        }
        return row
      })

      const members = await getMembersForGroup(g.member_ids)
      const createdGroup = await findChatGroup(Number(g.group_id))
      if (createdGroup) {
        await broadcastGroupUpdated(
          Number(g.group_id),
          'created',
          getChatGroupParticipantSuids(createdGroup)
        )
      }

      return response.created({
        success: true,
        message: 'Group created successfully',
        data: {
          group_id: g.group_id,
          group_name: g.group_name,
          description: g.description,
          created_by: g.created_by,
          members,
          created_at: g.created_at,
        },
      })
    } catch (error: any) {
      if (error.messages) {
        return response.badRequest({
          success: false,
          message: 'Validation failure',
          errors: error.messages,
        })
      }
      return response.badRequest({
        success: false,
        message: error.message || 'Failed to create group',
      })
    }
  }

  async update({ params, request, auth, response }: HttpContext) {
    try {
      const payload = await request.validateUsing(updateGroupValidator)

      const groupId = Number(params.id)
      const previousGroup = Number.isSafeInteger(groupId) ? await findChatGroup(groupId) : undefined
      if (!previousGroup) {
        return response.notFound({ success: false, message: 'Group મળ્યું નથી.' })
      }
      const currentUser = auth.getUserOrFail()
      const g = await db.transaction(async (trx) => {
        const lockedResult = await trx.rawQuery(
          `SELECT group_id, group_name, description, member_ids, created_by, admin_ids, settings,
                  avatar, ttl_ms, ttl_since, advanced_privacy, invite_token, invite_created_by,
                  invite_created_by_admin, creator_left, created_at
           FROM groups
           WHERE group_id = ?
           FOR UPDATE`,
          [groupId]
        )
        const locked = lockedResult.rows[0] as typeof previousGroup
        if (!locked) throw new Error('Group not found.')

        const fields: string[] = []
        const values: any[] = []
        if (payload.group_name !== undefined) {
          fields.push(`group_name = ?`)
          values.push(payload.group_name)
        }
        if (payload.description !== undefined) {
          fields.push(`description = ?`)
          values.push(payload.description)
        }
        if (payload.member_ids !== undefined) {
          const nextMemberIds = Array.from(new Set(payload.member_ids.map(String)))
          const previousMemberIds = new Set((locked.member_ids ?? []).map(String))
          const nextMemberSet = new Set(nextMemberIds)
          const addedMembers = nextMemberIds.filter((suid) => !previousMemberIds.has(suid))
          const removedMembers = [...previousMemberIds].filter((suid) => !nextMemberSet.has(suid))
          const seeHistory =
            getChatGroupSettings(locked).send_history === 'everyone' ||
            isChatGroupAdmin(locked, String(currentUser.suid), currentUser.roleCode)

          for (const suid of addedMembers) {
            await trx.rawQuery(
              `INSERT INTO group_member_history (group_id, suid, history_from, joined_at, left_at)
               VALUES (
                 :groupId,
                 :suid,
                 CASE WHEN :seeHistory THEN '-infinity'::timestamptz ELSE NOW() END,
                 NOW(),
                 NULL
               )
               ON CONFLICT (group_id, suid)
               DO UPDATE SET history_from = EXCLUDED.history_from, joined_at = NOW(), left_at = NULL`,
              { groupId, suid, seeHistory }
            )
          }
          if (removedMembers.length > 0) {
            await trx.rawQuery(
              `UPDATE group_member_history
               SET left_at = NOW()
               WHERE group_id = :groupId AND suid = ANY(:suids::bigint[]) AND left_at IS NULL`,
              { groupId, suids: removedMembers }
            )
          }

          const nextAdminIds = (locked.admin_ids ?? [])
            .map(String)
            .filter(
              (suid) =>
                nextMemberSet.has(suid) ||
                (String(locked.created_by) === suid && !locked.creator_left)
            )
          const activeCreatorIsAdmin = locked.created_by !== null && !locked.creator_left
          if (!activeCreatorIsAdmin && nextAdminIds.length === 0) {
            const oldest = await trx.rawQuery<{ rows: Array<{ suid: number | string }> }>(
              `SELECT suid
               FROM group_member_history
               WHERE group_id = :groupId
                 AND suid = ANY(:suids::bigint[])
                 AND left_at IS NULL
               ORDER BY joined_at ASC, suid ASC
               LIMIT 1`,
              { groupId, suids: nextMemberIds }
            )
            const promotedSuid = oldest.rows[0] ? String(oldest.rows[0].suid) : null
            if (!promotedSuid) throw new Error('A group must have at least one admin.')
            nextAdminIds.push(promotedSuid)
          }
          fields.push(`member_ids = ?::bigint[]`)
          values.push(nextMemberIds)
          fields.push(`admin_ids = ?::bigint[]`)
          values.push(nextAdminIds)
        }
        fields.push(`updated_at = NOW()`)
        values.push(groupId)
        const result = await trx.rawQuery(
          `UPDATE groups SET ${fields.join(', ')} WHERE group_id = ?
           RETURNING group_id, group_name, description, member_ids, created_by, created_at`,
          values
        )
        return result.rows[0]
      })

      const members = await getMembersForGroup(g.member_ids)
      const updatedGroup = await findChatGroup(groupId)
      await broadcastGroupUpdated(
        groupId,
        payload.member_ids === undefined ? 'management_updated' : 'members_updated',
        [
          ...getChatGroupParticipantSuids(previousGroup),
          ...(updatedGroup ? getChatGroupParticipantSuids(updatedGroup) : []),
        ]
      )

      return response.ok({
        success: true,
        message: 'Group updated successfully',
        data: {
          group_id: g.group_id,
          group_name: g.group_name,
          description: g.description,
          created_by: g.created_by,
          members,
          created_at: g.created_at,
        },
      })
    } catch (error: any) {
      if (error.message === 'A group must have at least one admin.') {
        return response.unprocessableEntity({ success: false, message: error.message })
      }
      if (error.messages) {
        return response.badRequest({
          success: false,
          message: 'Validation failure',
          errors: error.messages,
        })
      }
      return response.badRequest({
        success: false,
        message: error.message || 'Failed to update group',
      })
    }
  }

  async destroy({ params, response }: HttpContext) {
    try {
      const groupId = Number(params.id)
      const group = Number.isSafeInteger(groupId) ? await findChatGroup(groupId) : undefined
      if (!group) {
        return response.notFound({ success: false, message: 'Group મળ્યું નથી.' })
      }
      await broadcastGroupUpdated(
        groupId,
        'deleted',
        getChatGroupParticipantSuids(group)
      )
      const result = await db.rawQuery(`DELETE FROM groups WHERE group_id = ? RETURNING group_id`, [
        params.id,
      ])
      if (result.rows.length === 0) {
        return response.notFound({ success: false, message: 'Group મળ્યું નથી.' })
      }
      return response.ok({ success: true, message: 'Group deleted successfully' })
    } catch (error: any) {
      return response.internalServerError({
        success: false,
        message: error.message || 'Failed to delete group',
      })
    }
  }
}
