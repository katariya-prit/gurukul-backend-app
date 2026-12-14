import vine from '@vinejs/vine'

const uniqueTypingRecipientsRule = vine.createRule((value, _, field) => {
  if (!Array.isArray(value)) return

  const recipients = value as string[]
  if (new Set(recipients).size !== recipients.length) {
    field.report('Recipients must be unique', 'unique_recipients', field)
  }
})

const reactionIdentifierRule = vine.createRule((value, _, field) => {
  const payload = value as { message_id?: string; client_id?: string }
  if (!payload.message_id && !payload.client_id) {
    field.report('message_id or client_id is required', 'reaction_identifier_required', field)
  }
})

const reactionEmojiRule = vine.createRule((value, _, field) => {
  if (value === null || value === undefined || value === '') return

  const emoji = value as string
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  const graphemes = Array.from(segmenter.segment(emoji))
  if (graphemes.length !== 1 || !/[\p{Extended_Pictographic}\p{Emoji_Presentation}]/u.test(emoji)) {
    field.report('emoji must be a single emoji', 'invalid_reaction_emoji', field)
  }
})

export const uploadedChatAttachmentValidator = vine.object({
  public_id: vine.string().trim().minLength(1).maxLength(500),
  version: vine.number().positive().withoutDecimals(),
  signature: vine.string().trim().minLength(1).maxLength(256),
  resource_type: vine.string().trim().minLength(1).maxLength(20),
  format: vine.string().trim().minLength(1).maxLength(20).nullable().optional(),
  bytes: vine.number().positive().withoutDecimals(),
  width: vine.number().positive().withoutDecimals().optional(),
  height: vine.number().positive().withoutDecimals().optional(),
  duration: vine.number().positive().optional(),
  original_filename: vine.string().maxLength(200).nullable().optional(),
})

export const lookupUserValidator = vine.compile(
  vine.object({
    suid: vine.string().trim().regex(/^\d+$/),
  })
)

export const createContactValidator = vine.compile(
  vine.object({
    user_id: vine.string().trim().regex(/^\d+$/),
    nickname: vine.string().trim().maxLength(60).optional(),
  })
)

export const updateContactValidator = vine.compile(
  vine.object({
    nickname: vine.string().trim().maxLength(60).nullable().optional(),
  })
)

export const sendMessageValidator = vine.compile(
  vine.object({
    to_user_id: vine.string().trim().regex(/^\d+$/),
    body: vine.string().trim().maxLength(2000).nullable().optional(),
    client_id: vine.string().trim().optional(),
    attachment: uploadedChatAttachmentValidator.nullable().optional(),
  })
)

export const groupMessageValidator = vine.compile(
  vine.object({
    text: vine.string().trim().maxLength(2000).nullable().optional(),
    body: vine.string().trim().maxLength(2000).nullable().optional(),
    client_id: vine.string().trim().maxLength(120).optional(),
    attachment: uploadedChatAttachmentValidator.nullable().optional(),
  })
)

export const chatUploadSignValidator = vine.compile(
  vine.object({
    kind: vine.enum(['image', 'video', 'audio', 'document'] as const),
    name: vine.string().trim().minLength(1).maxLength(200),
    size: vine.number().positive().withoutDecimals(),
    group_id: vine.number().positive().withoutDecimals().optional(),
  })
)

const groupSettingsFields = {
  add_members: vine.enum(['everyone', 'admins'] as const).optional(),
  share_invite: vine.enum(['everyone', 'admins'] as const).optional(),
  approve_new: vine.boolean().optional(),
  send_messages: vine.enum(['everyone', 'admins'] as const).optional(),
  send_history: vine.enum(['everyone', 'admins'] as const).optional(),
  edit_settings: vine.enum(['everyone', 'admins'] as const).optional(),
}

const atLeastOneGroupSettingRule = vine.createRule((value, _, field) => {
  if (!Object.values(value as Record<string, unknown>).some((item) => item !== undefined)) {
    field.report('At least one setting is required.', 'setting_required', field)
  }
})

const atLeastOneDmSettingRule = vine.createRule((value, _, field) => {
  if (!Object.values(value as Record<string, unknown>).some((item) => item !== undefined)) {
    field.report('At least one setting is required.', 'setting_required', field)
  }
})

const uniqueSuidsRule = vine.createRule((value, _, field) => {
  if (!Array.isArray(value)) return
  const suids = value as string[]
  if (new Set(suids).size !== suids.length) {
    field.report('SUIDs must be unique.', 'unique_suids', field)
  }
})

export const chatGroupDetailsValidator = vine.compile(
  vine
    .object({
      name: vine.string().trim().minLength(1).maxLength(255).optional(),
      description: vine.string().trim().nullable().optional(),
      avatar: uploadedChatAttachmentValidator.nullable().optional(),
      ttl_ms: vine.number().positive().withoutDecimals().nullable().optional(),
      advanced_privacy: vine.boolean().optional(),
    })
    .use(atLeastOneDmSettingRule())
)

export const chatGroupSettingsValidator = vine.compile(
  vine.object(groupSettingsFields).use(atLeastOneGroupSettingRule())
)

export const chatGroupAdminValidator = vine.compile(
  vine.object({
    is_admin: vine.boolean(),
  })
)

export const chatGroupMembersValidator = vine.compile(
  vine.object({
    suids: vine
      .array(vine.string().trim().regex(/^\d+$/))
      .minLength(1)
      .use(uniqueSuidsRule()),
  })
)

export const chatDmSettingsValidator = vine.compile(
  vine
    .object({
      ttl_ms: vine.number().positive().withoutDecimals().nullable().optional(),
      advanced_privacy: vine.boolean().optional(),
    })
    .use(atLeastOneDmSettingRule())
)

export const markReadValidator = vine.compile(
  vine.object({
    up_to_message_id: vine.string().trim().regex(/^\d+$/),
  })
)

export const blockUserValidator = vine.compile(
  vine.object({
    user_id: vine.string().trim().regex(/^\d+$/),
  })
)

export const typingValidator = vine.compile(
  vine.object({
    conv_key: vine
      .string()
      .trim()
      .maxLength(100)
      .regex(/^(group_\d+|dm_.+)$/),
    to_suids: vine
      .array(vine.string().trim().minLength(1))
      .minLength(1)
      .maxLength(100)
      .use(uniqueTypingRecipientsRule()),
    typing: vine.boolean(),
  })
)

export const reactionValidator = vine.compile(
  vine
    .object({
      conv_key: vine
        .string()
        .trim()
        .regex(/^(dm_\d+__\d+|group_\d+)$/),
      message_id: vine.string().trim().regex(/^\d+$/).optional(),
      client_id: vine.string().trim().maxLength(120).optional(),
      emoji: vine.string().trim().maxLength(32).nullable().optional().use(reactionEmojiRule()),
    })
    .use(reactionIdentifierRule())
)
