import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import limiter from '@adonisjs/limiter/services/main'
import { errors } from '@vinejs/vine'
import { getPolicy, kindOf, signUpload } from '#services/chat_attachment_service'
import { canSendGroupMessages, findChatGroup } from '#services/chat_group_access_service'
import { chatUploadSignValidator } from '#validators/chat'

type UploadSignPayload = {
  kind: 'image' | 'video' | 'audio' | 'document'
  name: string
  size: number
  group_id?: number
}

function validationMessage(error: unknown): string {
  if (error instanceof errors.E_VALIDATION_ERROR) {
    return error.messages.map((item: { message: string }) => item.message).join(' ')
  }
  return 'Invalid upload request.'
}

function megabytes(bytes: number): string {
  const value = bytes / 1_048_576
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

export default class ChatUploadsController {
  async config({ response }: HttpContext) {
    try {
      const policy = getPolicy()
      response.header('Cache-Control', 'public, max-age=300')
      return response.ok({ success: true, data: policy })
    } catch (error) {
      logger.error({ err: error }, 'Could not load chat upload policy')
      return response.internalServerError({
        success: false,
        message: 'Chat upload policy is unavailable.',
      })
    }
  }

  async sign({ auth, request, response }: HttpContext) {
    const user = auth.getUserOrFail()
    const allowed = await limiter
      .use({ requests: 30, duration: '1 minute' })
      .attempt(`chat-upload-sign:${String(user.suid)}`, () => true)

    if (allowed === undefined) {
      return response.tooManyRequests({
        success: false,
        message: 'Too many upload signatures requested. Try again in a minute.',
      })
    }

    let payload: UploadSignPayload
    try {
      payload = await request.validateUsing(chatUploadSignValidator)
    } catch (error) {
      if (error instanceof errors.E_VALIDATION_ERROR) {
        return response.unprocessableEntity({
          success: false,
          message: validationMessage(error),
        })
      }
      throw error
    }

    if (payload.group_id !== undefined) {
      const group = await findChatGroup(payload.group_id)
      if (!group) {
        return response.notFound({ success: false, message: 'Group not found.' })
      }
      if (!canSendGroupMessages(group, String(user.suid), user.roleCode)) {
        return response.forbidden({
          success: false,
          message: 'You cannot upload attachments to this group.',
        })
      }
    }

    const extension = payload.name.replace(/\\/g, '/').split('.').pop() ?? ''
    const kind = kindOf(extension)
    if (!kind || kind !== payload.kind) {
      return response.unprocessableEntity({
        success: false,
        message: 'File extension is not allowed for this attachment type.',
      })
    }

    const limit = getPolicy().limits[payload.kind]
    if (payload.size > limit) {
      return response.unprocessableEntity({
        success: false,
        message: `${payload.kind[0].toUpperCase()}${payload.kind.slice(1)} is too large (max ${megabytes(limit)} MB).`,
      })
    }

    try {
      return response.ok({
        success: true,
        data: signUpload({
          suid: String(user.suid),
          kind: payload.kind,
          name: payload.name,
          groupId: payload.group_id,
        }),
      })
    } catch (error) {
      logger.error(
        { message: error instanceof Error ? error.message : 'Unknown signing error' },
        'Could not sign chat upload'
      )
      return response.internalServerError({
        success: false,
        message: 'Could not create upload signature.',
      })
    }
  }
}
